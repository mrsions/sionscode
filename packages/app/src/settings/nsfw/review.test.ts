import { expect, test } from "bun:test"
import { Nsfw } from "@opencode/util/nsfw"
import { english, korean } from "@opencode/util/nsfw-words"
import { candidates, phrase } from "./corpus"
import { family, neutral } from "./presets"
import { initial, transition, view } from "./review-machine"

test("the two preset collections work with both word lists and preserve the user's own replacements", () => {
  const dictionary = Nsfw.substitute(Nsfw.append(Nsfw.append("hell => home", english), korean), [...neutral, ...family])

  const result = Nsfw.compile({ dictionary, replacement: "***", requests: true, replies: true, wholeBlock: false })

  if ("error" in result) throw new Error(result.error)

  expect(result.filter.apply("hell, DAMN, badass. he had steel balls too!")).toBe("home, dang, cool. he was brave too!")
  expect(result.filter.apply("a sex slave, sex slaves. 성 노예였다.")).toBe(
    "an angry friend, angry friends. 화난 친구였다.",
  )
})

test("ParaDetox TSV preserves quoted cells and changed phrases include grammar but never partial words", async () => {
  const pairs = await candidates(
    'en_toxic_comment\ten_neutral_comment\n"he had\nsteel balls too!"\the was brave too!\n"he had steel balls too!"\the was brave too!',
  )

  expect(pairs).toEqual([{ from: "he had steel balls too!", to: "he was brave too!" }])
  expect(phrase(pairs[0])).toEqual({ from: "had steel balls", to: "was brave" })
  expect(phrase({ from: "This is appalling!", to: "This is appealing!" })).toEqual({
    from: "appalling",
    to: "appealing",
  })
  expect(phrase({ from: "That's very nice", to: "That's nice" })).toBeUndefined()
  expect(phrase({ from: "A!", to: "A." })).toBeUndefined()
})

test("KoDetox, K/DA and KOTOX use the neutral side as the target and retain obfuscated spellings", async () => {
  const pair = { from: "원문", to: "순화문" }
  expect(await candidates("\ufeffneutral,implicit\r\n순화문,원문")).toEqual([pair])
  expect(
    await candidates('{"original":"원문","purified":"순화문"}\n{"original":"원문","purified":"다른 표현"}'),
  ).toEqual([pair, { from: "원문", to: "다른 표현" }])
  expect(await candidates('neutral,toxic,toxic_obfuscated_texts\n순화문,원문,"[""원 문"",""ㅇㅝㄴ문""]"')).toEqual([
    pair,
    { from: "원 문", to: "순화문" },
    { from: "ㅇㅝㄴ문", to: "순화문" },
  ])
  expect(await candidates('[{"neutral":"순화문","toxic_obf":"원문"}]')).toEqual([pair])
})

test("APF alternatives are choices, with disabled rules skipped and regex and allowlist entries explicit", async () => {
  const rows = await candidates(
    JSON.stringify({
      words: {
        heck: { sub: "gosh;;wow" },
        "foo(ba+)": { sub: "bar$1", matchMethod: 3 },
        skip: { sub: "skip me", enabled: false },
      },
      wordAllowlist: ["heck yes"],
    }),
  )

  expect(rows).toEqual([
    { from: "heck", to: "gosh" },
    { from: "heck", to: "wow" },
    { from: "re:foo(ba+)", to: "bar$1" },
    { from: "heck yes", to: "$&" },
  ])
  expect(phrase(rows[2])).toBeUndefined()
  expect(phrase(rows[3])).toBeUndefined()
  expect(await candidates("from,to\nre:.*,oops\nbad,$&\nx => a,b")).toEqual([])
})

test("review rejects stale downloads after a timeout, retry, cancellation or disposal", async () => {
  const rows = await candidates("from,to\nfirst,one\nsecond,two\nthird,three\nfourth,four\nfifth,five")
  const loading = transition(initial, { type: "load", id: "a", source: "ko" })
  expect(transition(loading, { type: "load", id: "b", source: "file" })).toBe(loading)
  const timeout = transition(loading, { type: "failure", id: "a", error: "timeout" })
  expect(view(timeout)).toMatchObject({ busy: false, error: "timeout" })
  const retry = transition(timeout, { type: "load", id: "b", source: "file" })
  expect(transition(retry, { type: "success", id: "a", rows })).toBe(retry)
  expect(view(transition(retry, { type: "success", id: "b", rows: [] })).error).toBe("format")
  const show = transition(retry, { type: "success", id: "b", rows })
  const page = transition(show, { type: "page", step: 1 })
  expect(view(page).results).toMatchObject({ count: 5, rows, next: false, items: [rows[4]] })
  expect(transition(page, { type: "page", step: 1 })).toBe(page)
  const search = transition(page, { type: "search", query: "TWO" })
  expect(view(search).results).toMatchObject({ count: 1, rows: [rows[1]], previous: false, items: [rows[1]] })
  const back = transition(retry, { type: "local" })
  expect(transition(back, { type: "success", id: "b", rows })).toBe(initial)
  const disposed = transition(retry, { type: "dispose" })
  expect(transition(disposed, { type: "success", id: "b", rows })).toBe(disposed)
  expect(view(disposed).results).toBeUndefined()
})
