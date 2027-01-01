import type { ModelMasking } from "@opencode/schema/model-masking"
import type { Nsfw } from "@opencode/util/nsfw"
import { NumberedAliases } from "@opencode/util/numbered-aliases"
import { RE2JS } from "re2js"

export type Rule = ModelMasking.Rule & { readonly pattern: string }

export class Invalid extends Error {
  constructor(readonly code: "conflict" | "pattern" | "capture" | "collision" | "limit" | "rule") {
    super(code)
  }
}

const capture = /\$(\$|[1-9]\d?)/g

function compile(rule: Rule) {
  if (!rule.pattern) throw new Invalid("pattern")
  if (rule.pattern.length > 4096 || rule.replacement.length > 2048) throw new Invalid("limit")
  if (rule.mode === "literal" && !rule.ignoreCase) return { rule }
  const source = rule.mode === "literal" ? RE2JS.quote(rule.pattern) : rule.pattern
  const regex = RE2JS.compile(source, rule.ignoreCase ? RE2JS.CASE_INSENSITIVE : 0)
  if (regex.matcher("").find()) throw new Invalid("pattern")
  if (rule.mode === "regex") {
    for (const [, index] of rule.replacement.matchAll(capture)) {
      if (index !== "$" && Number(index) > regex.groupCount()) throw new Invalid("capture")
    }
  }
  return { rule, regex }
}

export function compileRules(rules: readonly Rule[], filter?: Nsfw.Filter) {
  if (rules.length > 64) throw new Invalid("limit")
  const compiled = rules.map(compile).filter(({ rule }) => rule.enabled)
  return () => new Codec(compiled, filter)
}

type Compiled = ReturnType<typeof compile>
type Match = { start: number; end: number; alias: string; order: number }

interface Prefix {
  next?: Map<string, Prefix>
  original?: string
  numbered?: boolean
}

// Match longest aliases in one pass; a prefix at the end of a delta belongs to the next delta.
class Decoder {
  private root: Prefix = {}
  numbered = false

  add(alias: string, original: string, numbered = false) {
    let node = this.root
    for (let i = 0; i < alias.length; i++) {
      const next = (node.next ??= new Map<string, Prefix>())
      const child = next.get(alias[i]) ?? {}
      next.set(alias[i], child)
      node = child
    }
    if (node.original !== undefined && node.original !== original) throw new Invalid("collision")
    node.original = original
    node.numbered = numbered
    this.numbered ||= numbered
  }

  decode(text: string, partial = false, hits?: string[], previous = "") {
    if (!this.root.next) return { text, tail: "" }
    let result = ""
    let offset = 0
    for (let i = 0; i < text.length; ) {
      let node = this.root
      let hit: string | undefined
      let end = i
      let j = i
      while (node.next) {
        if (partial && j === text.length) return { text: result + text.slice(offset, i), tail: text.slice(i) }
        const child = node.next.get(text[j++])
        if (!child) break
        node = child
        if (node.original !== undefined) {
          // Wait for the right edge of a numbered token, even for a leaf. A
          // later delta may turn "man_1" into "man_10" or "man_1_backup".
          if (node.numbered) {
            if (partial && j === text.length) return { text: result + text.slice(offset, i), tail: text.slice(i) }
            if (
              (NumberedAliases.identifier(text[j - 1]) && NumberedAliases.identifier(text[j])) ||
              (NumberedAliases.identifier(text[i]) && NumberedAliases.identifier(i ? text[i - 1] : previous))
            )
              continue
          }
          hit = node.original
          end = j
        }
      }
      if (hit === undefined) {
        i++
        continue
      }
      hits?.push(hit)
      result += text.slice(offset, i) + hit
      offset = i = end
    }
    return { text: result + text.slice(offset), tail: "" }
  }
}

const escaped = (text: string) => JSON.stringify(text).slice(1, -1)

// One instance per invocation, never per session. Rewrites are simultaneous: a later
// rule cannot see a previous alias, and the reply cannot recursively expand an original.
export class Codec {
  private readonly aliases = new Map<string, string>()
  private readonly dictionary = new Map<string, string>()
  private numbers?: NumberedAliases
  private readonly fields = new Map<string, string>()
  private readonly filtered: [string, string][] = []
  private readonly matched = new Set<string>()
  private size = 0
  readonly plain = new Decoder()
  readonly json = new Decoder()

  constructor(
    private readonly rules: readonly Compiled[],
    readonly filter?: Nsfw.Filter,
  ) {
    if (filter?.numbered || rules.some(({ rule }) => rule.numbered && rule.replacement)) {
      this.numbers = new NumberedAliases()
      if (filter?.requests) this.numbers.reserve(filter.replacement)
      for (const { rule } of rules) if (!rule.numbered) this.numbers.reserve(rule.replacement)
    }
  }

  // Walk exactly the fields used by the real mapper so later messages, tool
  // schemas and stop strings can reserve literal names before the first match.
  prepare<T>(rewrite: (outgoing: Codec["outgoing"], control: Codec["mask"]) => T) {
    if (this.numbers) rewrite(this.numbers.reserve, this.numbers.reserve)
    return rewrite(this.outgoing, this.mask)
  }

  // Cover private values first: replacing part of a key with a dictionary entry
  // before masking would expose the rest of the key to the model.
  outgoing = (text: string) => {
    if (!this.filter?.requests) return this.mask(text)
    if (this.filter.wholeBlock) {
      const block = this.filter.apply(text)
      if (block !== text) return this.mask(block)
    }
    const masked = this.mask(text)
    const numbers = this.numbers
    const filtered =
      this.filter.numbered && numbers
        ? this.filter.numbered(masked, (original, base, left, right) => {
            const alias = numbers.assign(original, base, left, right)
            this.dictionary.set(alias, original)
            return alias
          })
        : this.filter.apply(masked)
    if (this.rules.length && masked !== filtered) {
      this.checkMasked(filtered)
      this.filtered.push([masked, filtered])
    }
    return filtered
  }

  reply = (text: string) => {
    const original = this.restore(text)
    return this.filter?.replies ? this.filter.apply(original) : original
  }

  // Aliases and dictionary matches may both span several provider deltas.
  reader(json = false) {
    const decoder = json ? this.json : this.plain
    const filter = !json && this.filter?.replies ? this.filter.stream() : undefined
    let tail = ""
    let previous = ""
    return (chunk: string, final: boolean) => {
      const input = tail + chunk
      const decoded = decoder.decode(input, !final, undefined, previous)
      previous = input[input.length - decoded.tail.length - 1] ?? previous
      tail = decoded.tail
      return {
        text: filter ? filter(decoded.text, final) : decoded.text,
        pending: !!tail || !!filter,
        keep: decoder.numbered,
      }
    }
  }

  mask = (text: string) => {
    if (!this.rules.length) return text
    const saved = this.fields.get(text)
    if (saved !== undefined || !text) return saved ?? text
    const hits: Match[] = []
    const add = (start: number, end: number, alias: string, order: number) => {
      if (start === end) throw new Invalid("pattern")
      if (hits.length >= 100_000 || alias.length > 2048) throw new Invalid("limit")
      hits.push({ start, end, alias, order })
    }
    for (const [order, { rule, regex }] of this.rules.entries()) {
      if (!regex) {
        const length = rule.pattern.length
        for (let i = text.indexOf(rule.pattern); i !== -1; i = text.indexOf(rule.pattern, i + length))
          add(i, i + length, rule.replacement, order)
        continue
      }
      const match = regex.matcher(text)
      while (match.find()) {
        const alias =
          rule.mode === "literal"
            ? rule.replacement
            : rule.replacement.replace(capture, (_, index) =>
                index === "$" ? "$" : (match.group(Number(index)) ?? ""),
              )
        if (rule.replacement && !alias) throw new Invalid("collision")
        add(match.start(), match.end(), alias, order)
      }
    }
    hits.sort((a, b) => a.start - b.start || a.order - b.order)
    let offset = 0
    let result = ""
    for (const hit of hits) {
      const original = text.slice(hit.start, hit.end)
      if (!this.matched.has(original)) {
        this.matched.add(original)
        this.size += original.length
        if (this.size > 262_144) throw new Invalid("limit")
      }
      if (hit.start < offset) {
        if (hit.end > offset) throw new Invalid("collision")
        continue
      }
      const known = this.aliases.get(original)
      const numbered = !!(hit.alias && this.rules[hit.order].rule.numbered)
      const alias =
        numbered && this.numbers
          ? this.numbers.assign(original, hit.alias)
          : hit.alias || known || `Mask-${crypto.randomUUID()}`
      if (alias.includes(original) || (known && known !== alias)) throw new Invalid("collision")
      if (!known) {
        this.size += alias.length
        if (this.size > 262_144) throw new Invalid("limit")
        this.aliases.set(original, alias)
        this.register(alias, original, numbered)
      }
      result += text.slice(offset, hit.start)
      const token = numbered ? NumberedAliases.render(alias, result.at(-1), text[hit.end]) : alias
      if (token !== alias) this.register(token, original, true)
      result += token
      offset = hit.end
    }
    result += text.slice(offset)
    this.fields.set(text, result)
    return result
  }

  private register(alias: string, original: string, numbered: boolean) {
    this.plain.add(alias, original, numbered)
    this.json.add(escaped(alias), escaped(original), numbered)
  }

  // A larger regex can win the overlap and still copy another rule's secret
  // through a capture. A successful round trip alone would not catch that.
  private checkMasked(text: string) {
    for (const { rule, regex } of this.rules) {
      if (!regex) {
        if (text.includes(rule.pattern)) throw new Invalid("collision")
        continue
      }
      const match = regex.matcher(text)
      while (match.find()) {
        if (rule.mode === "literal" || this.matched.has(text.slice(match.start(), match.end()))) {
          throw new Invalid("collision")
        }
      }
    }
  }

  // Include untouched fields. A literal alias already present elsewhere in the
  // request, or formed by two adjacent replacements, cannot be safely reversed.
  verify() {
    if (this.aliases.size) {
      for (const [original, masked] of this.fields) {
        if (original !== masked) this.checkMasked(masked)
        if (this.restore(masked) !== original) throw new Invalid("collision")
      }
      // Only compare aliases. Filtering raw originals would also replace terms
      // inside protected values, which are intentionally opaque on the wire.
      for (const [masked, filtered] of this.filtered) {
        const before: string[] = []
        const after: string[] = []
        this.plain.decode(masked, false, before)
        this.plain.decode(filtered, false, after)
        if (before.length !== after.length || before.some((item, i) => item !== after[i]))
          throw new Invalid("collision")
      }
    }
    // Verify the private layer first. Dictionary substitutions intentionally
    // change the masked text; they are reversible only on the return path.
    for (const [alias, original] of this.dictionary) this.register(alias, original, true)
    this.dictionary.clear()
    this.numbers = undefined
    this.filtered.length = 0
    this.matched.clear()
    this.fields.clear()
    return this.aliases.size > 0 || !!this.filter
  }

  restore = (text: string) => this.plain.decode(text).text
}
