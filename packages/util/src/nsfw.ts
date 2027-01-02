export * as Nsfw from "./nsfw.js"

import { RE2JS } from "re2js"
import { RequestAliases } from "./request-aliases.js"

interface Options {
  readonly requests: boolean
  readonly replies: boolean
  readonly wholeBlock: boolean
  readonly mosaicImages?: boolean
  readonly mosaicVideos?: boolean
  readonly mosaicAll?: boolean
  readonly numbered?: boolean
  readonly secretAliases?: boolean
  readonly dictionary: string
  readonly replacement: string
}

interface Node {
  label: string
  next?: Map<string, Node>
  replacement?: Replacement
}

// Ordered, non-overlapping ranges already replaced by the private masking layer.
export interface ProtectedSpan {
  readonly start: number
  readonly end: number
}

export interface Filter {
  readonly wholeBlock: boolean
  readonly mosaicImages?: boolean
  readonly mosaicVideos?: boolean
  readonly mosaicAll?: boolean
  readonly requests: boolean
  readonly replies: boolean
  readonly replacement: string
  readonly apply: (text: string, spans?: readonly ProtectedSpan[]) => string
  readonly aliases?: (text: string, assign: RequestAliases["assign"], spans?: readonly ProtectedSpan[]) => string
  readonly stream: () => (chunk: string, final: boolean) => string
}

export const maxLength = 4_194_304
export const maxPhrase = 1024

export interface Pair {
  readonly from: string
  readonly to: string
}

const patternPrefix = "re:"
// Only an explicit rule can keep a match. A default marker or a capture
// containing the same characters must never turn off filtering.
const keep = Symbol("keep")
const fallback = Symbol("fallback")
type Replacement = string | typeof keep | typeof fallback
const capture = /\$(\$|[1-9]\d?)/g
type Pattern = { regex: RE2JS; replacement: string }

function entry(line: string) {
  const [first, ...rest] = line.split("=>")
  const text = first.trim()
  const value = rest.length ? rest.join("=>").trim() : undefined
  const pattern = value !== undefined && text.startsWith(patternPrefix)
  return { term: pattern ? text : text.toLowerCase(), value, pattern }
}

/** Import only missing entries. A local replacement always wins over a preset. */
export function append(dictionary: string, preset: string) {
  const terms = new Set(dictionary.split("\n").map((line) => entry(line).term))
  const missing = preset.split("\n").filter((word) => !terms.has(word.toLowerCase()))
  if (!missing.length) return dictionary
  return [dictionary.trimEnd(), ...missing].filter(Boolean).join("\n")
}

/** Upgrade bare words in place. Explicit edits win, even if another preset includes the same phrase. */
export function substitute(dictionary: string, pairs: readonly Pair[]) {
  const lines = dictionary ? dictionary.split("\n") : []
  const indices = new Map(lines.map((line, i) => [entry(line).term, i]))
  for (const { from, to } of pairs) {
    if (!from.trim() || !to.trim() || from.includes("=>") || /[\r\n]/.test(from + to)) continue
    const line = `${from.trim()} => ${to.trim()}`
    const key = entry(line).term
    const index = indices.get(key)
    if (index === undefined) {
      indices.set(key, lines.length)
      lines.push(line)
    } else if (entry(lines[index]).value === undefined) {
      lines[index] = line
    }
  }
  return lines.join("\n")
}

const ascii = (s: string) => !!s && /[a-z0-9_]/i.test(s)
const hangul = (s: string) => !!s && /[가-힣]/.test(s)

// Avoid substrings of identifiers and common Korean verbs. Allow Korean particles
// after a word, so an entry still matches when used as a subject or object.
function boundary(last: string, next: string) {
  if (ascii(last)) return !ascii(next)
  if (hangul(last) && hangul(next)) return "이가을를은는와과의에로도만이나으로부터처럼까지".includes(next)
  return true
}

// Match each unprotected interval independently: a greedy alternative must
// not consume an alias and hide another match on either side. Include the
// preceding character for ^ and word boundaries, and the following one for
// assertions that would otherwise see a false end of input.
function cursor({ regex, replacement }: Pattern, text: string, start: number, limit: number) {
  const base = Math.max(0, start - 1)
  const right = /\\[bBz]|\$/.test(regex.pattern()) ? limit + 1 : limit
  const matcher = regex.matcher(text.slice(base, right))
  let found = matcher.find(start - base)
  return (offset: number, end: number): { end: number; value: Replacement } | undefined => {
    while (found && base + matcher.start() < offset) found = matcher.find()
    if (!found || base + matcher.start() !== offset) return
    const next = base + matcher.end()
    if (next <= end || next > limit) return
    const value: Replacement =
      replacement === "$&"
        ? keep
        : replacement.replace(capture, (_, index: string) =>
            index === "$" ? "$" : (matcher.group(Number(index)) ?? ""),
          )
    return { end: next, value }
  }
}

// Compress single-child paths: full sentences otherwise allocate a Map for nearly every character.
function insert(root: Node, term: string, replacement: Replacement) {
  let node = root
  let rest = term
  while (rest.length) {
    const next = (node.next ??= new Map<string, Node>())
    const child = next.get(rest[0])
    if (!child) {
      next.set(rest[0], { label: rest, replacement })
      return
    }
    const label = child.label
    let length = 1
    while (length < label.length && rest[length] === label[length]) length++
    if (length < label.length) {
      const branch = { label: label.slice(0, length), next: new Map([[label[length], child]]) }
      child.label = label.slice(length)
      next.set(rest[0], branch)
      node = branch
    } else {
      node = child
    }
    rest = rest.slice(length)
  }
  node.replacement = replacement
}

function reader(root: Node, options: Options, patterns: readonly Pattern[], assign?: RequestAliases["assign"]) {
  let tail = ""
  let previous = ""
  let block = ""
  let hidden = false

  // Each reader belongs to one response part. Wait for a possible longer match
  // and its right boundary rather than publishing the start of a filtered word.
  return (chunk: string, final: boolean, spans?: readonly ProtectedSpan[]) => {
    if (hidden) return ""
    // An unbounded regex can depend on the final character of the part.
    if (patterns.length && !final) {
      tail += chunk
      return ""
    }
    const text = tail + chunk
    let cursors: ReturnType<typeof cursor>[] | undefined
    let output = ""
    let offset = 0
    let i = 0
    let range = 0
    scan: for (; i < text.length; ) {
      // Never match inside a private alias or across its boundary.
      const span = spans?.[range]
      if (span && i === span.start) {
        i = span.end
        cursors = undefined
        range++
        continue
      }
      const limit = span?.start ?? text.length
      const left = i ? text[i - 1] : previous
      const char = text[i]
      const inside = (ascii(char) && ascii(left)) || (hangul(char) && hangul(left))
      let node = root
      let end = i
      let replacement: Replacement | undefined
      let j = i
      while (!inside && j < limit && node.next) {
        const child = node.next.get(text[j].toLowerCase())
        if (!child) break
        if (span && j + child.label.length > limit) break
        let k = 1
        while (k < child.label.length && child.label[k] === text[j + k]?.toLowerCase()) k++
        if (k < child.label.length) {
          if (!final && j + k === text.length) break scan
          break
        }
        node = child
        j += k
        if (node.replacement !== undefined && boundary(text[j - 1], text[j])) {
          replacement = node.replacement
          end = j
        }
      }
      if (!final && j === text.length && (node.next || node.replacement !== undefined)) break
      cursors ??= patterns.map((pattern) => cursor(pattern, text, i, limit))
      for (const next of cursors) {
        const match = next(i, end)
        if (!match) continue
        end = match.end
        replacement = match.value
      }
      if (replacement === undefined) {
        i++
        continue
      }
      if (replacement === keep) {
        i = end
        continue
      }
      if (options.wholeBlock) {
        hidden = true
        block = tail = ""
        return options.replacement
      }
      output += text.slice(offset, i)
      if (replacement === fallback) {
        output +=
          assign && options.secretAliases
            ? assign(text.slice(i, end), undefined, output.at(-1), text[end])
            : options.replacement
      } else if (assign && options.numbered && replacement) {
        output += assign(text.slice(i, end), replacement, output.at(-1), text[end])
      } else output += replacement
      offset = i = end
    }
    if (i) previous = text[i - 1]
    tail = text.slice(i)
    output += text.slice(offset, i)
    if (!options.wholeBlock) return output
    // A match in the last chunk must also suppress the beginning of the block.
    block += output
    return final ? block : ""
  }
}

type Result =
  | { error: "direction" | "dictionary" | "replacement" | "limit" }
  | { error: "duplicate" | "entry" | "regex"; line: number }
  | { filter: Filter; count: number }

export function compile(options: Options): Result {
  if (!options.requests && !options.replies && !options.mosaicImages && !options.mosaicVideos)
    return { error: "direction" }
  if (!options.replacement.trim() || options.replacement.length > 64 || /[\r\n]/.test(options.replacement))
    return { error: "replacement" }
  if (options.dictionary.length > maxLength) return { error: "limit" }
  const root: Node = { label: "" }
  const patterns: Pattern[] = []
  const seen = new Set<string>()
  for (const [index, line] of options.dictionary.split("\n").entries()) {
    if (!line.trim()) continue
    const { term, value, pattern } = entry(line)
    if (!term || term.length > maxPhrase || (value !== undefined && (!value || value.length > maxPhrase)))
      return { error: "entry", line: index + 1 }
    if (seen.has(term)) return { error: "duplicate", line: index + 1 }
    seen.add(term)
    if (pattern && value) {
      const invalid = { error: "regex" as const, line: index + 1 }
      if (patterns.length >= 32 || term.length > 259) return invalid
      try {
        const regex = RE2JS.compile(term.slice(patternPrefix.length), RE2JS.CASE_INSENSITIVE)
        if (regex.matcher("").find()) return invalid
        for (const [, group] of value.matchAll(capture)) {
          if (group !== "$" && Number(group) > regex.groupCount()) return invalid
        }
        patterns.push({ regex, replacement: value })
      } catch {
        return invalid
      }
      continue
    }
    insert(root, term, value === "$&" ? keep : (value ?? fallback))
  }
  if (!seen.size && (options.requests || options.replies)) return { error: "dictionary" }
  return {
    count: seen.size,
    filter: {
      wholeBlock: options.wholeBlock,
      mosaicImages: options.mosaicImages,
      mosaicVideos: options.mosaicVideos,
      mosaicAll: options.mosaicAll,
      requests: options.requests,
      replies: options.replies,
      replacement: options.replacement,
      apply: (text, spans) => reader(root, options, patterns)(text, true, spans),
      aliases:
        (options.numbered || options.secretAliases) && options.requests && !options.wholeBlock
          ? (text, assign, spans) => reader(root, options, patterns, assign)(text, true, spans)
          : undefined,
      stream: () => reader(root, options, patterns),
    },
  }
}

export function preview(filter: Filter, text: string) {
  if (!filter.aliases) return filter.apply(text)
  const names = new RequestAliases()
  names.reserve(filter.replacement)
  names.reserve(text)
  return filter.aliases(text, names.assign)
}
