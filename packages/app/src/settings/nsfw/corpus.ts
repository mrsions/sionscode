import { Nsfw } from "@opencode/util/nsfw"
import { Option, Schema } from "effect"

export const sources = {
  para: "https://huggingface.co/datasets/s-nlp/paradetox/resolve/958b799a4c3a7c16463632465aaaa8ad083235a8/train.tsv",
  ko: "https://huggingface.co/datasets/Jaime-Choi/KoDetox/resolve/64881d8833996c996e8d906540c17bdff552dfa6/kodetox.json",
}

export type Source = keyof typeof sources | "both" | "file"

export const maxBytes = 12 * 1024 * 1024

const strings = Schema.Array(Schema.String)

const isString = Schema.is(Schema.String)

const decodeVariants = Schema.decodeUnknownOption(Schema.fromJsonString(strings))

const json = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

const field = Schema.optional(Schema.String)

const alternatives = Schema.optional(Schema.Union([Schema.String, strings]))

const isRow = Schema.is(
  Schema.Struct({
    en_toxic_comment: field,
    en_neutral_comment: field,
    original: field,
    purified: field,
    implicit: field,
    neutral: field,
    toxic: field,
    toxic_obfuscated_texts: alternatives,
    toxic_obf: alternatives,
    from: field,
    to: field,
  }),
)

const isSettings = Schema.is(
  Schema.Struct({
    words: Schema.Record(Schema.String, Schema.Json),
    wordSubSeparator: field,
    wordAllowlist: Schema.optional(strings),
  }),
)

const isRule = Schema.is(
  Schema.Struct({
    sub: Schema.String,
    enabled: Schema.optional(Schema.Boolean),
    matchMethod: Schema.optional(Schema.Number),
  }),
)

function clean(value = "") {
  return value.replace(/[\r\n\t]+/g, " ").trim()
}

function variants(value: readonly string[] | string = []) {
  if (!isString(value)) return value

  if (value.trimStart().startsWith("[")) {
    const items = decodeVariants(value)

    if (Option.isSome(items)) return items.value
  }

  return [value]
}

function collect(rows: Schema.Json) {
  const result: Nsfw.Pair[] = []
  const seen = new Set<string>()

  function add(input: string | undefined, output: string | undefined, kind?: "regex" | "allow") {
    const term = clean(input)
    const from = kind === "regex" ? `re:${term}` : term
    const to = kind === "allow" ? "$&" : clean(output)

    if (
      !term ||
      !to ||
      from === to ||
      from.includes("=>") ||
      from.length > Nsfw.maxPhrase ||
      to.length > Nsfw.maxPhrase
    )
      return

    // Only a reviewed APF regex or exception may introduce executable dictionary syntax.
    if ((kind !== "regex" && from.startsWith("re:")) || (kind !== "allow" && to === "$&")) return
    const key = JSON.stringify([from, to])

    if (seen.has(key)) return
    seen.add(key)
    result.push({ from, to })
  }

  if (isSettings(rows)) {
    const separator = clean(rows.wordSubSeparator) || ";;"

    for (const [term, rule] of Object.entries(rows.words)) {
      if (!isRule(rule) || rule.enabled === false) continue

      for (const choice of rule.sub.split(separator)) {
        add(term, choice, rule.matchMethod === 3 ? "regex" : undefined)
      }
    }

    for (const term of rows.wordAllowlist ?? []) add(term, undefined, "allow")
  } else {
    for (const row of Array.isArray(rows) ? rows : [rows]) {
      if (!isRow(row)) continue
      const target = row.en_neutral_comment ?? row.purified ?? row.neutral ?? row.to
      add(row.en_toxic_comment ?? row.original ?? row.implicit ?? row.toxic ?? row.from, target)

      for (const variant of variants(row.toxic_obfuscated_texts ?? row.toxic_obf)) {
        add(variant, target)
      }
    }
  }

  return result
}

/** Files stay in the browser. A corpus is a list of choices, never a set of active rules. */
export async function candidates(text: string) {
  const input = text.trim()

  if (input.startsWith("[") || input.startsWith("{")) {
    let rows: Schema.Json

    try {
      rows = json(input)
    } catch {
      rows = input
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .map((line) => json(line))
    }

    return collect(rows)
  }

  const { parse } = await import("csv-parse/browser/esm/sync")
  const header = input.split("\n", 1)[0]

  return collect(parse(input, { columns: true, delimiter: header.includes("\t") ? "\t" : ",", skip_empty_lines: true }))
}

// Strip only matching outer tokens. Never suggest a partial word or a deletion
// as a reusable rule. Preserve punctuation and internal whitespace in each span.
export function phrase(pair: Nsfw.Pair): Nsfw.Pair | undefined {
  if (pair.from.startsWith("re:") || pair.to === "$&") return
  const tokens = (s: string) => [...s.matchAll(/[\p{L}\p{M}\p{N}_]+|[^\s]/gu)]
  const a = tokens(pair.from)
  const b = tokens(pair.to)
  let start = 0
  let end = 0

  while (a[start] && a[start][0] === b[start]?.[0]) start++

  while (end + start < Math.min(a.length, b.length) && a[a.length - 1 - end][0] === b[b.length - 1 - end][0]) end++

  if (start + end === 0 || start + end >= Math.min(a.length, b.length)) return

  const span = (s: string, words: RegExpExecArray[]) => {
    const last = words[words.length - end - 1]

    return s.slice(words[start].index, last.index + last[0].length)
  }

  const from = span(pair.from, a)
  const to = span(pair.to, b)

  if (!/[\p{L}\p{N}]/u.test(from) || !/[\p{L}\p{N}]/u.test(to) || from.startsWith("re:") || to === "$&") return

  return { from, to }
}
