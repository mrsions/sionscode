export * as Nsfw from "./nsfw.js"

interface Options {
  readonly requests: boolean
  readonly replies: boolean
  readonly wholeBlock: boolean
  readonly mosaicImages?: boolean
  readonly mosaicVideos?: boolean
  readonly mosaicAll?: boolean
  readonly dictionary: string
  readonly replacement: string
}

interface Node {
  next?: Map<string, Node>
  replacement?: string
}

export interface Filter {
  readonly wholeBlock: boolean
  readonly mosaicImages?: boolean
  readonly mosaicVideos?: boolean
  readonly mosaicAll?: boolean
  readonly requests: boolean
  readonly replies: boolean
  readonly apply: (text: string) => string
  readonly stream: () => (chunk: string, final: boolean) => string
}

export const maxLength = 65_536

function entry(line: string) {
  const [term, ...rest] = line.split("=>")
  return { term: term.trim().toLowerCase(), value: rest.length ? rest.join("=>").trim() : undefined }
}

/** Import only missing entries. A local replacement always wins over a preset. */
export function append(dictionary: string, preset: string) {
  const terms = new Set(dictionary.split("\n").map((line) => entry(line).term))
  const missing = preset.split("\n").filter((word) => !terms.has(word.toLowerCase()))
  if (!missing.length) return dictionary
  return [dictionary.trimEnd(), ...missing].filter(Boolean).join("\n")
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

function reader(root: Node, options: Options) {
  let tail = ""
  let previous = ""
  let block = ""
  let hidden = false

  // Each reader belongs to one response part. Wait for a possible longer match
  // and its right boundary rather than publishing the start of a filtered word.
  return (chunk: string, final: boolean) => {
    if (hidden) return ""
    const text = tail + chunk
    let output = ""
    let offset = 0
    let i = 0
    for (; i < text.length; ) {
      const left = i ? text[i - 1] : previous
      const char = text[i]
      if ((ascii(char) && ascii(left)) || (hangul(char) && hangul(left))) {
        i++
        continue
      }

      let node = root
      let end = i
      let replacement: string | undefined
      let j = i
      while (j < text.length && node.next) {
        const child = node.next.get(text[j].toLowerCase())
        if (!child) break
        node = child
        j++
        if (node.replacement !== undefined && boundary(text[j - 1], text[j])) {
          replacement = node.replacement
          end = j
        }
      }
      if (!final && j === text.length && (node.next || node.replacement !== undefined)) break
      if (replacement === undefined) {
        i++
        continue
      }
      if (options.wholeBlock) {
        hidden = true
        block = tail = ""
        return options.replacement
      }
      output += text.slice(offset, i) + replacement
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
  | { error: "duplicate" | "entry"; line: number }
  | { filter: Filter; count: number }

export function compile(options: Options): Result {
  if (!options.requests && !options.replies && !options.mosaicImages && !options.mosaicVideos)
    return { error: "direction" }
  if (!options.replacement.trim() || options.replacement.length > 64 || /[\r\n]/.test(options.replacement))
    return { error: "replacement" }
  if (options.dictionary.length > maxLength) return { error: "limit" }
  const root: Node = {}
  let count = 0
  for (const [index, line] of options.dictionary.split("\n").entries()) {
    if (!line.trim()) continue
    const { term, value } = entry(line)
    if (!term || term.length > 128 || (value !== undefined && (!value || value.length > 64)))
      return { error: "entry", line: index + 1 }
    let node = root
    for (let i = 0; i < term.length; i++) {
      const next = (node.next ??= new Map<string, Node>())
      const child = next.get(term[i]) ?? {}
      next.set(term[i], child)
      node = child
    }
    if (node.replacement !== undefined) return { error: "duplicate", line: index + 1 }
    node.replacement = value ?? options.replacement
    count++
  }
  if (!count && (options.requests || options.replies)) return { error: "dictionary" }
  return {
    count,
    filter: {
      wholeBlock: options.wholeBlock,
      mosaicImages: options.mosaicImages,
      mosaicVideos: options.mosaicVideos,
      mosaicAll: options.mosaicAll,
      requests: options.requests,
      replies: options.replies,
      apply: (text) => reader(root, options)(text, true),
      stream: () => reader(root, options),
    },
  }
}
