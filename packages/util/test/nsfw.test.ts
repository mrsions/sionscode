import { expect, test } from "bun:test"
import { Nsfw } from "../src/nsfw.js"
import { english, korean } from "../src/nsfw-words.js"

const options = {
  requests: true,
  replies: true,
  replacement: "***",
  dictionary: "ash\nash tree => oak\n비속어 => 순화어",
  wholeBlock: false,
}

function compile(input: Parameters<typeof Nsfw.compile>[0] = options) {
  const result = Nsfw.compile(input)
  if ("error" in result) throw new Error(result.error)
  return result
}

test("bulk sentences keep local choices and handle partial matches within a compressed path", () => {
  const rows = Array.from({ length: 8000 }, (_, i) => ({ from: "long shared prefix " + i, to: "result " + i }))
  const dictionary = Nsfw.substitute("long shared prefix 1 => custom", [
    ...rows,
    { from: "long shared prefix 7999", to: "other" },
    { from: "long shared", to: "short" },
  ])
  const { filter, count } = compile({ ...options, dictionary })
  expect(count).toBe(8001)
  const stream = filter.stream()
  expect(stream("long shared pre", false)).toBe("")
  expect(stream("fix 7999, long shared prefix 1, long shared press", true)).toBe("result 7999, custom, short press")
})

test("bundled lists merge without losing per-term overrides or adding duplicates", () => {
  const ko = Nsfw.append("XXX => hidden", korean)
  const both = Nsfw.append(ko, english)
  expect(Nsfw.append(both, english)).toBe(both)
  expect(Nsfw.append(both, korean)).toBe(both)
  const { count, filter } = compile({ ...options, dictionary: both })
  expect(count).toBe(475)
  expect(filter.apply("xxx, class, 씨발은")).toBe("hidden, class, ***은")
})

test("word boundaries and longest phrase survive every stream split", () => {
  const { filter } = compile()
  const input = "ASH tree, ash! trash ASH_TREE Ashley 비속어를 비속어집 🫐 ash"
  const expected = "oak, ***! trash ASH_TREE Ashley 순화어를 비속어집 🫐 ***"
  expect(filter.apply(input)).toBe(expected)
  for (let split = 0; split <= input.length; split++) {
    const feed = filter.stream()
    expect(feed(input.slice(0, split), false) + feed(input.slice(split), true)).toBe(expected)
  }
  const feed = filter.stream()
  expect(feed("a", false)).toBe("")
  expect(feed("sh ", false)).toBe("")
  expect(feed("tree!", true)).toBe("oak!")
})

test("a late whole-block match does not expose the prefix or suppress parallel readers", () => {
  const { filter } = compile({ ...options, wholeBlock: true })
  const first = filter.stream()
  const second = filter.stream()
  expect(first("private start a", false)).toBe("")
  expect(second("other", false)).toBe("")
  expect(first("sh tree!", false)).toBe("***")
  expect(first("more", true)).toBe("")
  expect(second(" text", true)).toBe("other text")
})

test("invalid and duplicate entries report the line without echoing its contents", () => {
  expect(Nsfw.compile({ ...options, dictionary: "A\n\n a => replacement" })).toEqual({ error: "duplicate", line: 3 })
  expect(Nsfw.compile({ ...options, dictionary: "test => " })).toEqual({ error: "entry", line: 1 })
  expect(Nsfw.compile({ ...options, dictionary: "  \n" })).toEqual({ error: "dictionary" })
  expect(Nsfw.compile({ ...options, requests: false, replies: false })).toEqual({ error: "direction" })
  expect(Nsfw.compile({ ...options, replacement: "" })).toEqual({ error: "replacement" })
})

test("sentence imports upgrade plain terms, keep edits, and win over shorter phrases in streams", () => {
  const pairs = [
    { from: "steel", to: "metal" },
    { from: "steel balls", to: "courage" },
    { from: "he had steel balls too!", to: "he was brave too!" },
  ]
  const dictionary = Nsfw.substitute("steel\nSteel balls => confidence", pairs)
  expect(Nsfw.substitute(dictionary, pairs)).toBe(dictionary)
  const { filter } = compile({ ...options, dictionary })
  const read = filter.stream()
  expect(read("he had steel", false)).toBe("")
  expect(read(" balls too! Steel balls, steel", true)).toBe("he was brave too! confidence, metal")
})

test("exceptions, capture references and literal priority are consistent in previews and split replies", () => {
  const dictionary = String.raw`ash
ash tree => $&
re:(\d+)\s+ash => $1 oak
re:a\s*s\s*h => tree
re:abc => ash
abc => literal`
  const { filter } = compile({ ...options, dictionary })
  const input = "ASH tree. abc, 42  ash, a s h, ash."
  const output = "ASH tree. literal, 42 oak, tree, ***."
  expect(filter.apply(input)).toBe(output)
  const read = filter.stream()
  expect(read("ASH tree. abc, 42 ", false)).toBe("")
  expect(read(" ash, a s h, ash.", true)).toBe(output)
  const { filter: block } = compile({ ...options, dictionary, wholeBlock: true })
  expect(block.apply("ASH tree.")).toBe("ASH tree.")
  expect(block.apply("42 ash.")).toBe("***")
})

test("a literal default marker or a capture cannot opt out of filtering", () => {
  const { filter } = compile({ ...options, dictionary: "ash\nre:foo(.+) => $1", replacement: "$&" })
  expect(filter.apply("ash foo$&")).toBe("$& $&")
})

test("patterns are non-recursive, bounded and validated without revealing them", () => {
  const { filter } = compile({ ...options, dictionary: "re:g\\s*p => ash\nash" })
  expect(filter.apply("G p and gp")).toBe("ash and ash")
  for (const invalid of ["(", "a*", "(?:x) => $1", "[abc"]) {
    expect(Nsfw.compile({ ...options, dictionary: `ash\nre:${invalid} => y` })).toEqual({ error: "regex", line: 2 })
  }
  expect(
    Nsfw.compile({ ...options, dictionary: Array.from({ length: 33 }, (_, i) => `re:${i} => z`).join("\n") }),
  ).toEqual({ error: "regex", line: 33 })
})

test("preview numbers outbound pairs only, retaining literal identifiers, exceptions and default markers", () => {
  const settings = {
    ...options,
    numbered: true,
    dictionary: "run => walk\nblack man => man\nskip => $&\nred\nre:fast (.+) => $1",
  }
  const { filter } = compile(settings)
  const sample = "run black man, walk man, run, man_1, red, skip, fast walk"
  expect(Nsfw.preview(filter, sample)).toBe("walk_1 man_2, walk man, walk_1, man_1, ***, skip, walk_2")
  expect(filter.apply(sample)).toBe("walk man, walk man, walk, man_1, ***, skip, walk")
  expect(Nsfw.preview(compile({ ...settings, requests: false }).filter, sample)).toBe(filter.apply(sample))
  expect(Nsfw.preview(compile({ ...settings, wholeBlock: true }).filter, sample)).toBe("***")
})

test("secret aliases affect bare outbound terms only, independently of numbering", () => {
  const settings = { ...options, dictionary: "ash\nash tree => oak\nskip => $&", secretAliases: true }
  const { filter } = compile(settings)
  const input = "ash ash tree skip ash trash"
  const preview = Nsfw.preview(filter, input)
  expect(preview).toMatch(/^(secret_[a-zA-Z0-9]{8}) oak skip \1 trash$/)
  expect(Nsfw.preview(filter, input)).not.toBe(preview)
  expect(filter.apply(input)).toBe("*** oak skip *** trash")
  expect(Nsfw.preview(compile({ ...settings, requests: false }).filter, input)).toBe(filter.apply(input))
  expect(Nsfw.preview(compile({ ...settings, wholeBlock: true }).filter, input)).toBe("***")
  expect(Nsfw.preview(compile({ ...settings, secretAliases: false }).filter, input)).toBe(filter.apply(input))
})
