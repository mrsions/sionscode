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

function compile(input = options) {
  const result = Nsfw.compile(input)
  if ("error" in result) throw new Error(result.error)
  return result
}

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
