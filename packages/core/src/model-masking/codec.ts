import type { ModelMasking } from "@opencode/schema/model-masking"
import type { Nsfw } from "@opencode/util/nsfw"
import { RequestAliases } from "@opencode/util/request-aliases"
import { RE2JS } from "re2js"
import { toolInputReader } from "./tool-input.js"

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
  bounded?: boolean
}

// Match longest aliases in one pass; a prefix at the end of a delta belongs to the next delta.
class Decoder {
  private root: Prefix = {}
  bounded = false

  add(alias: string, original: string, bounded = false) {
    let node = this.root
    for (let i = 0; i < alias.length; i++) {
      const next = (node.next ??= new Map<string, Prefix>())
      const child = next.get(alias[i]) ?? {}
      next.set(alias[i], child)
      node = child
    }
    if (node.original !== undefined && node.original !== original) throw new Invalid("collision")
    node.original = original
    node.bounded = bounded
    this.bounded ||= bounded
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
          // Wait for the right edge of an alias token, even for a leaf. A
          // later delta may turn "man_1" into "man_10" or "man_1_backup".
          if (node.bounded) {
            if (partial && j === text.length) return { text: result + text.slice(offset, i), tail: text.slice(i) }
            if (
              (RequestAliases.identifier(text[j - 1]) && RequestAliases.identifier(text[j])) ||
              (RequestAliases.identifier(text[i]) && RequestAliases.identifier(i ? text[i - 1] : previous))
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

// One instance per invocation, never per session. Rewrites are simultaneous: a later
// rule cannot see a previous alias, and the reply cannot recursively expand an original.
export class Codec {
  private readonly aliases = new Map<string, string>()
  private readonly dictionary = new Map<string, string>()
  private names?: RequestAliases
  private readonly fields = new Map<string, { masked: string; spans: Nsfw.ProtectedSpan[] }>()
  private readonly filtered: [string, string][] = []
  private readonly matched = new Set<string>()
  private size = 0
  private readonly plain = new Decoder()

  constructor(
    private readonly rules: readonly Compiled[],
    readonly filter?: Nsfw.Filter,
  ) {
    if (filter?.aliases || rules.some(({ rule }) => rule.numbered || !rule.replacement)) {
      this.names = new RequestAliases((alias) => !this.containsProtected(alias) && this.restore(alias) === alias)
      if (filter?.requests) this.names.reserve(filter.replacement)
      for (const { rule } of rules) if (!rule.numbered) this.names.reserve(rule.replacement)
    }
  }

  // Walk exactly the fields used by the real mapper so later messages, tool
  // schemas and stop strings can reserve literal names before the first match.
  prepare<T>(rewrite: (outgoing: Codec["outgoing"], control: Codec["mask"]) => T) {
    if (this.names) rewrite(this.names.reserve, this.names.reserve)
    return rewrite(this.outgoing, this.mask)
  }

  // Cover private values first: replacing part of a key with a dictionary entry
  // before masking would expose the rest of the key to the model.
  outgoing = (text: string) => {
    const filter = this.filter
    if (!filter?.requests) return this.mask(text)
    // Match whole blocks against the original exactly once. A private alias
    // containing a dictionary word must not cause the entire field to disappear.
    if (filter.wholeBlock) return this.mask(filter.apply(text))
    const masked = this.mask(text)
    const spans = this.fields.get(text)?.spans
    const names = this.names
    const filtered =
      filter.aliases && names
        ? filter.aliases(
            masked,
            (original, base, left, right) => {
              const alias = names.assign(original, base, left, right)
              this.dictionary.set(alias, original)
              return alias
            },
            spans,
          )
        : filter.apply(masked, spans)
    if (this.rules.length && masked !== filtered) {
      if (this.containsProtected(filtered)) throw new Invalid("collision")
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
    if (json) return toolInputReader(() => this.readText())
    return this.readText(this.filter?.replies ? this.filter.stream() : undefined)
  }

  private readText(filter?: ReturnType<Nsfw.Filter["stream"]>) {
    const decoder = this.plain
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
        keep: decoder.bounded,
      }
    }
  }

  mask = (text: string) => {
    if (!this.rules.length) return text
    const saved = this.fields.get(text)
    if (saved || !text) return saved?.masked ?? text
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
    const spans: Nsfw.ProtectedSpan[] = []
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
      const bounded = !hit.alias || !!this.rules[hit.order].rule.numbered
      const alias = bounded && this.names ? this.names.assign(original, hit.alias || undefined) : hit.alias
      if (!alias || alias.includes(original) || (known && known !== alias)) throw new Invalid("collision")
      if (!known) {
        this.size += alias.length
        if (this.size > 262_144) throw new Invalid("limit")
        this.aliases.set(original, alias)
        this.plain.add(alias, original, bounded)
      }
      result += text.slice(offset, hit.start)
      const token = bounded ? RequestAliases.render(alias, result.at(-1), text[hit.end]) : alias
      if (token !== alias) this.plain.add(token, original, true)
      spans.push({ start: result.length, end: result.length + token.length })
      result += token
      offset = hit.end
    }
    result += text.slice(offset)
    this.fields.set(text, { masked: result, spans })
    return result
  }

  // A larger regex can win the overlap and still copy another rule's secret
  // through a capture. A successful round trip alone would not catch that.
  private containsProtected(text: string) {
    for (const { rule, regex } of this.rules) {
      if (!regex) {
        if (text.includes(rule.pattern)) return true
        continue
      }
      const match = regex.matcher(text)
      while (match.find()) {
        if (rule.mode === "literal" || this.matched.has(text.slice(match.start(), match.end()))) return true
      }
    }
    return false
  }

  // Include untouched fields. A literal alias already present elsewhere in the
  // request, or formed by two adjacent replacements, cannot be safely reversed.
  verify() {
    if (this.aliases.size) {
      for (const [original, { masked }] of this.fields) {
        if (original !== masked && this.containsProtected(masked)) throw new Invalid("collision")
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
    for (const [alias, original] of this.dictionary) this.plain.add(alias, original, true)
    this.dictionary.clear()
    this.names = undefined
    this.filtered.length = 0
    this.matched.clear()
    this.fields.clear()
    return this.aliases.size > 0 || !!this.filter
  }

  restore = (text: string) => this.plain.decode(text).text
}
