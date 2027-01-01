import { expect, test } from "bun:test"
import {
  ai,
  AI,
  ImageResponse,
  Media,
  Message,
  StreamEvent,
  VideoResponse,
  type TranscriptionEvent,
  TranscriptionResponse,
} from "@opencode/ai/effect"
import { google } from "@opencode/ai/providers/google"
import { openai } from "@opencode/ai/providers/openai"
import { Nsfw } from "@opencode/util/nsfw"
import { TestAI, TestLLM } from "@opencode/ai/testing"
import { ModelMaskingClient } from "@opencode/core/model-masking/client"
import { compileRules, type Rule } from "@opencode/core/model-masking/codec"
import { decisions } from "@opencode/core/model-masking/text"
import { Effect, Stream } from "effect"
import { testEffect } from "./lib/effect"

const secret: Rule = {
  id: "key",
  name: "Access",
  enabled: true,
  mode: "literal",
  ignoreCase: false,
  pattern: 'a"secret\\value',
  replacement: "SecretKey-37",
}
const domain: Rule = {
  ...secret,
  id: "host",
  mode: "regex",
  pattern: String.raw`([a-z]+\.)?naver\.com`,
  replacement: "$1test.com",
}
const model = openai().model("test")
const create = compileRules([secret, domain])
const it = testEffect(TestLLM.testLayer())

it.effect("masks only the request copy, including system, tools, history and nested tool results", () =>
  Effect.gen(function* () {
    const raw = yield* AI.Service
    const provider = yield* TestLLM.Test
    const client = ModelMaskingClient.wrap(raw, Effect.sync(create))
    const input = ai.request({
      model,
      system: `Read ${secret.pattern}`,
      tools: [{ name: "read", description: "Visit sample.naver.com", inputSchema: { description: secret.pattern } }],
      messages: [
        { role: "user", content: "https://naver.com" },
        { role: "assistant", content: { type: "tool-call", id: "id", name: "read", input: { key: secret.pattern } } },
        {
          role: "tool",
          content: {
            type: "tool-result",
            id: "id",
            name: "read",
            result: { type: "json", value: [{ key: secret.pattern }] },
          },
        },
      ],
    })
    yield* provider.push(TestLLM.text("https://test.com SecretKey-37 sample.test.com", "answer"))
    const answer = yield* client.generate(input)
    const [sent] = yield* provider.requests()
    expect(sent.system[0].text).toBe("Read SecretKey-37")
    expect(sent.tools[0]).toMatchObject({
      description: "Visit sample.test.com",
      inputSchema: { description: "SecretKey-37" },
    })
    expect(sent.messages[0].content[0]).toMatchObject({ text: "https://test.com" })
    expect(sent.messages[1].content[0]).toMatchObject({ input: { key: "SecretKey-37" } })
    expect(sent.messages[2].content[0]).toMatchObject({ result: { value: [{ key: "SecretKey-37" }] } })
    expect(answer.message.content[0]).toMatchObject({ text: `https://naver.com ${secret.pattern} sample.naver.com` })
    expect(input.system[0].text).toBe(`Read ${secret.pattern}`)
    expect(input.messages[2].content[0]).toMatchObject({ result: { value: [{ key: secret.pattern }] } })
  }),
)

it.effect("restores interleaved stream fragments, escaped JSON, parsed arguments and trailing prefixes", () =>
  Effect.gen(function* () {
    const raw = yield* AI.Service
    const provider = yield* TestLLM.Test
    const client = ModelMaskingClient.wrap(raw, Effect.sync(create))
    const input = ai.request({ model, prompt: `sample.naver.com ${secret.pattern}` })
    const id = "part"
    const name = "read"
    const args = { nested: ["sample.test.com", "SecretKey-37"] }
    yield* provider.push(
      TestLLM.toolCalls(
        StreamEvent.textDelta({ id, text: "Visit sample.t" }),
        StreamEvent.reasoningDelta({ id, text: "Secret" }),
        StreamEvent.toolInputDelta({ id, name, text: '{"nested":["sample.test.' }),
        StreamEvent.textDelta({ id, text: "est.com Sec" }),
        StreamEvent.toolInputDelta({ id, name, text: 'com","SecretKey-' }),
        StreamEvent.reasoningDelta({ id, text: "Key-37" }),
        StreamEvent.textEnd({ id, text: "Visit sample.test.com Sec" }),
        StreamEvent.toolInputDelta({ id, name, text: '37"]}', input: args }),
        StreamEvent.toolCall({ id, name, input: args }),
      ),
    )
    const events = yield* Stream.runCollect(client.stream(input))
    const text = events.filter((item) => item.type === "text-delta")
    expect(text[0].text).toBe("Visit ")
    expect(text.map((item) => item.text).join("")).toBe("Visit sample.naver.com Sec")
    expect(events.find((item) => item.type === "text-end")?.text).toBe("Visit sample.naver.com Sec")
    expect(events.find((item) => item.type === "reasoning-delta")?.text).toBe(secret.pattern)
    const deltas = events.filter((item) => item.type === "tool-input-delta")
    const expected = { nested: ["sample.naver.com", secret.pattern] }
    expect(JSON.parse(deltas.map((item) => item.text).join(""))).toEqual(expected)
    expect(deltas.at(-1)?.input).toEqual(expected)
    expect(events.find((item) => item.type === "tool-call")?.input).toEqual(expected)
  }),
)

it.effect("reads settings for each call, leaves unsolicited aliases alone and blocks ambiguity before dispatch", () =>
  Effect.gen(function* () {
    const raw = yield* AI.Service
    const provider = yield* TestLLM.Test
    let enabled = false
    const client = ModelMaskingClient.wrap(
      raw,
      Effect.sync(() => (enabled ? create() : undefined)),
    )
    yield* provider.always(TestLLM.text("SecretKey-37", "answer"))
    const invoke = client.generate(ai.request({ model, prompt: secret.pattern }))
    expect((yield* invoke).message.content[0]).toMatchObject({ text: "SecretKey-37" })
    enabled = true
    expect((yield* invoke).message.content[0]).toMatchObject({ text: secret.pattern })
    const noKey = yield* client.generate(ai.request({ model, prompt: "naver.com" }))
    expect(noKey.message.content[0]).toMatchObject({ text: "SecretKey-37" })
    const failed = yield* Effect.flip(
      client.generate(ai.request({ model, system: "SecretKey-37", prompt: secret.pattern })),
    )
    expect(failed.reason).toMatchObject({ parameter: "model_masking" })
    expect(failed.message).not.toContain(secret.pattern)
    expect(yield* provider.requests()).toHaveLength(3)
  }),
)

it.effect("masks transcription hints and restores transcript deltas and timed words without modifying audio", () =>
  Effect.gen(function* () {
    const raw = yield* AI.Service
    const audio = Media.bytes(Uint8Array.from([0x49, 0x44, 0x33, 4, 0, 0]), "audio/mpeg")
    const input = ai.transcription.request({ model: openai().transcription("test"), audio, prompt: secret.pattern })
    const word = { text: secret.replacement, startSeconds: 0, endSeconds: 1 }
    const response = new TranscriptionResponse({ text: word.text, words: [word] })
    const client = ModelMaskingClient.wrap(
      {
        ...raw,
        transcription: {
          ...raw.transcription,
          generate: (request) => {
            expect(request.audio).toBe(audio)
            expect(request.prompt).toBe(secret.replacement)
            return Effect.succeed(response)
          },
          stream: (request) =>
            Stream.fromIterable<TranscriptionEvent>([
              { type: "text-delta", text: request.prompt!.slice(0, 3) },
              { type: "text-delta", text: request.prompt!.slice(3) },
              { type: "finish", ...response },
            ]),
        },
      },
      Effect.sync(create),
    )
    const result = yield* client.transcription.generate(input)
    expect(result.words).toEqual([{ ...word, text: secret.pattern }])
    const events = yield* Stream.runCollect(client.transcription.stream(input))
    expect(events.map((event) => "text" in event && event.text)).toEqual([secret.pattern, secret.pattern])
  }),
)

test("keeps decision protocol tags intact even when they occur in user content", () => {
  const codec = compileRules([{ ...secret, pattern: "choice" }])()
  const question = {
    type: "choice" as const,
    name: "intent",
    instructions: "your choice",
    choices: [{ value: "choice" }],
  }
  expect(decisions([question], codec.mask)).toEqual([
    { ...question, instructions: "your SecretKey-37", choices: [{ value: "SecretKey-37" }] },
  ])
})

test("opaque aliases are stable only within one invocation, and fixed replacements must be reversible", () => {
  const make = compileRules([{ ...domain, replacement: "" }])
  const codec = make()
  const input = "sample.naver.com naver.com sample.naver.com"
  const masked = codec.mask(input)
  const [first, second, again] = masked.split(" ")
  expect(first).toMatch(/^secret_[A-Za-z0-9]{8}$/)
  expect(second).toMatch(/^secret_[A-Za-z0-9]{8}$/)
  expect(first).toBe(again)
  expect(first).not.toBe(second)
  expect(masked).not.toContain("naver.com")
  expect(codec.restore(masked)).toBe(input)
  expect(make().mask(input)).not.toBe(masked)
  expect(() => compileRules([{ ...domain, replacement: "test.com" }])().mask(input)).toThrow("collision")
  expect(() => compileRules([{ ...domain, pattern: ".*" }])).toThrow("pattern")
  expect(() => compileRules([{ ...domain, replacement: "$2" }])).toThrow("capture")
})

test("random aliases do not put a protected prefix back into private or dictionary replacements", () => {
  const rules = Nsfw.compile({
    requests: true,
    replies: false,
    secretAliases: true,
    wholeBlock: false,
    replacement: "***",
    dictionary: "red",
  })
  if ("error" in rules) throw new Error(rules.error)
  const codec = compileRules([{ ...secret, pattern: "secret", replacement: "" }], rules.filter)()
  const input = "secret red secret mask_a7K2p9Qx"
  const wire = codec.prepare((send) => send(input))
  codec.verify()
  expect(wire).not.toContain("secret")
  expect(wire).not.toContain(" red ")
  expect(codec.restore(wire)).toBe(input)
})

test("priority, literal dollar signs, case folding and optional regex groups preserve exact input", () => {
  const codec = compileRules([
    { ...domain, ignoreCase: true, replacement: "$1$$test.com" },
    { ...secret, pattern: "naver.com", replacement: "$1" },
    { ...secret, pattern: "disabled", enabled: false },
  ])()
  const input = "😀 naver.com Sample.NAVER.COM disabled"
  const masked = codec.mask(input)
  expect(masked).toBe("😀 $test.com Sample.$test.com disabled")
  expect(codec.restore(masked)).toBe(input)
})

test("blocks a capture that preserves a nested secret and collisions across adjacent aliases", () => {
  const leak = compileRules([domain, { ...secret, pattern: "account" }])()
  expect(leak.mask("account.naver.com")).toBe("account.test.com")
  expect(() => leak.verify()).toThrow("collision")
  const joined = compileRules([
    { ...secret, pattern: "xxx", replacement: "A" },
    { ...secret, pattern: "yyy", replacement: "B" },
    { ...secret, pattern: "zzz", replacement: "AB" },
  ])()
  joined.mask("xxxyyy")
  joined.mask("zzz")
  expect(() => joined.verify()).toThrow("collision")
})

function filtered(
  options: {
    requests?: boolean
    replies?: boolean
    wholeBlock?: boolean
    mosaicImages?: boolean
    mosaicVideos?: boolean
    mosaicAll?: boolean
  } = {},
) {
  const rules = Nsfw.compile({
    requests: true,
    replies: true,
    wholeBlock: false,
    replacement: "***",
    dictionary: "example term => phrase\nred\nsecret",
    ...options,
  })
  if ("error" in rules) throw new Error(rules.error)
  return Effect.sync(compileRules([secret], rules.filter))
}

it.effect("filters model text in both directions, without revealing part of a secret or rewriting schemas", () =>
  Effect.gen(function* () {
    const raw = yield* AI.Service
    const provider = yield* TestLLM.Test
    const client = ModelMaskingClient.wrap(raw, filtered())
    const input = ai.request({
      model,
      prompt: `${secret.pattern} RED`,
      tools: [{ name: "red", description: "red", inputSchema: { type: "string", enum: ["red"] } }],
    })
    yield* provider.push(TestLLM.text("RED SecretKey-37 example term", "reply"))
    const result = yield* client.generate(input)
    const [sent] = yield* provider.requests()
    expect(sent.messages[0].content[0]).toMatchObject({ text: "SecretKey-37 ***" })
    expect(sent.tools[0]).toMatchObject({ name: "red", inputSchema: { enum: ["red"] } })
    expect(input.messages[0].content[0]).toMatchObject({ text: `${secret.pattern} RED` })
    expect(result.message.content[0]).toMatchObject({ text: '*** a"***\\value phrase' })
  }),
)

it.effect("filters interleaved reply fragments and authoritative ends even without an outbound alias", () =>
  Effect.gen(function* () {
    const raw = yield* AI.Service
    const provider = yield* TestLLM.Test
    const client = ModelMaskingClient.wrap(raw, filtered({ requests: false }))
    const id = "part"
    yield* provider.push([
      StreamEvent.textDelta({ id, text: "start exa" }),
      StreamEvent.reasoningDelta({ id, text: "r" }),
      StreamEvent.textDelta({ id, text: "mple t" }),
      StreamEvent.reasoningDelta({ id, text: "ed!" }),
      StreamEvent.textDelta({ id, text: "erm" }),
      StreamEvent.textEnd({ id, text: "start example term" }),
      StreamEvent.finish({ reason: "stop" }),
    ])
    const events = yield* Stream.runCollect(client.stream(ai.request({ model, prompt: "red" })))
    const [sent] = yield* provider.requests()
    expect(sent.messages[0].content[0]).toMatchObject({ text: "red" })
    expect(
      events
        .filter((event) => event.type === "text-delta")
        .map((event) => event.text)
        .join(""),
    ).toBe("start phrase")
    expect(events.find((event) => event.type === "text-end")?.text).toBe("start phrase")
    expect(events.find((event) => event.type === "reasoning-delta")?.text).toBe("***!")
  }),
)

it.effect("preserves executable arguments and stream fragments while filtering text and subsequent requests", () =>
  Effect.gen(function* () {
    const raw = yield* AI.Service
    const provider = yield* TestLLM.Test
    const client = ModelMaskingClient.wrap(raw, filtered())
    const input = { command: "open red.txt", items: ["example term", secret.replacement, 1] }
    const original = { ...input, items: ["example term", secret.pattern, 1] }
    const tool = { id: "id", name: "run" }
    const call = StreamEvent.toolCall({ ...tool, input })
    const request = ai.request({ model, prompt: secret.pattern })
    yield* provider.push(
      TestLLM.toolCalls(StreamEvent.toolInputDelta({ ...tool, text: JSON.stringify(input), input }), call),
      TestLLM.toolCalls(call),
      TestLLM.text("red", "done"),
    )
    const events = yield* Stream.runCollect(client.stream(request))
    const deltas = events.filter((event) => event.type === "tool-input-delta")
    expect(JSON.parse(deltas.map((event) => event.text).join(""))).toEqual(original)
    expect(events.find((event) => event.type === "tool-call")?.input).toEqual(original)
    const answer = yield* client.generate(request)
    expect(answer.message.content[0]).toMatchObject({ type: "tool-call", input: original })

    const next = ai.request({
      model,
      messages: [
        ...request.messages,
        answer.message,
        { role: "tool", content: { type: "tool-result", ...tool, result: { type: "text", value: "opened red.txt" } } },
      ],
    })
    const reply = yield* client.generate(next)
    const sent = (yield* provider.requests())[2].messages
    expect(sent[1].content[0]).toMatchObject({
      input: { command: "open ***.txt", items: ["phrase", secret.replacement, 1] },
    })
    expect(sent[2].content[0]).toMatchObject({ result: { value: "opened ***.txt" } })
    expect(next.messages[1].content[0]).toMatchObject({ input: original })
    expect(next.messages[2].content[0]).toMatchObject({ result: { value: "opened red.txt" } })
    expect(reply.message.content[0]).toMatchObject({ text: "***" })
  }),
)

it.effect("restores bare exclusions from a split tool call only in the request that sent them", () =>
  Effect.gen(function* () {
    const raw = yield* AI.Service
    const provider = yield* TestLLM.Test
    const rules = Nsfw.compile({
      requests: true,
      replies: true,
      numbered: true,
      secretAliases: true,
      wholeBlock: false,
      replacement: "***",
      dictionary: "red\nrun => walk\n파랑",
    })
    if ("error" in rules) throw new Error(rules.error)
    const client = ModelMaskingClient.wrap(raw, Effect.sync(compileRules([], rules.filter)))
    const prompt = "RED run 파랑 red RED secret_Ab12Cd34"
    const tool = { id: "q", name: "search" }
    const request = ai.request({ model, prompt })
    let token = ""
    yield* provider.serve((sent) => {
      const content = sent.messages[0].content[0]
      if (content.type !== "text") throw new Error("Expected text")
      const [upper, verb, blue, lower, again, literal] = content.text.split(" ")
      for (const name of [upper, blue, lower]) expect(name).toMatch(/^secret_[A-Za-z0-9]{8}$/)
      expect(new Set([upper, blue, lower, literal]).size).toBe(4)
      expect(again).toBe(upper)
      expect(verb).toBe("walk_1")
      expect(literal).toBe("secret_Ab12Cd34")
      token = upper
      const input = { query: content.text, paths: [`${upper}.txt`, `x${upper}`, `${upper}_backup`] }
      return TestLLM.toolCalls(
        ...Array.from(JSON.stringify(input), (text) => StreamEvent.toolInputDelta({ ...tool, text })),
        StreamEvent.toolCall({ ...tool, input }),
      )
    })
    const events = yield* Stream.runCollect(client.stream(request))
    const expected = { query: prompt, paths: ["RED.txt", `x${token}`, `${token}_backup`] }
    expect(events.find((event) => event.type === "tool-call")?.input).toEqual(expected)
    const fragments = events.filter((event) => event.type === "tool-input-delta")
    expect(JSON.parse(fragments.map((event) => event.text).join(""))).toEqual(expected)
    const previous = token
    const answer = yield* client.generate(request)
    expect(token).not.toBe(previous)
    expect(answer.message.content[0]).toMatchObject({ type: "tool-call", input: { query: prompt } })
    yield* provider.push(TestLLM.toolCall("next", "search", { query: previous }))
    const next = yield* client.generate(ai.request({ model, prompt: "unrelated" }))
    expect(next.message.content[0]).toMatchObject({ input: { query: previous } })
  }),
)

it.effect("gives the search tool the exact original query while the provider sees numbered dictionary terms", () =>
  Effect.gen(function* () {
    const raw = yield* AI.Service
    const provider = yield* TestLLM.Test
    const rules = Nsfw.compile({
      requests: true,
      replies: true,
      numbered: true,
      wholeBlock: false,
      replacement: "***",
      dictionary: "run => walk\nblack man => man\nsprint => walk",
    })
    if ("error" in rules) throw new Error(rules.error)
    const client = ModelMaskingClient.wrap(raw, Effect.sync(compileRules([], rules.filter)))
    const request = ai.request({ model, prompt: "run black man, walk man, sprint, run" })
    const tool = { id: "q", name: "search" }
    const input = { query: "walk_1 man_1", extra: ["walk man", "walk_2", "man_10", "human_1", "man_1_backup"] }
    const expected = { query: "run black man", extra: ["walk man", "sprint", "man_10", "human_1", "man_1_backup"] }
    const call = StreamEvent.toolCall({ ...tool, input })
    yield* provider.push(
      TestLLM.toolCalls(
        ...Array.from(JSON.stringify(input), (text) => StreamEvent.toolInputDelta({ ...tool, text })),
        call,
      ),
      TestLLM.toolCalls(call),
      TestLLM.text("walk_1 man_1, walk man, walk_2", "reply"),
      TestLLM.toolCalls(call),
    )
    const events = yield* Stream.runCollect(client.stream(request))
    expect(events.find((event) => event.type === "tool-call")?.input).toEqual(expected)
    const fragments = events.filter((event) => event.type === "tool-input-delta")
    expect(JSON.parse(fragments.map((event) => event.text).join(""))).toEqual(expected)
    const answer = yield* client.generate(request)
    expect(answer.message.content[0]).toMatchObject({ type: "tool-call", input: expected })
    const next = ai.request({ model, messages: [...request.messages, answer.message] })
    const reply = yield* client.generate(next)
    expect(reply.message.content[0]).toMatchObject({ text: "walk man, walk man, walk" })
    const sent = yield* provider.requests()
    expect(sent[0].messages[0].content[0]).toMatchObject({ text: "walk_1 man_1, walk man, walk_2, walk_1" })
    expect(sent[2].messages[1].content[0]).toMatchObject({ input })
    // A later, unrelated request must never inherit a previous tool's lookup table.
    const unrelated = yield* client.generate(ai.request({ model, prompt: "walk man" }))
    expect(unrelated.message.content[0]).toMatchObject({ type: "tool-call", input })
  }),
)

it.effect("reserves numbered names in later fields and distinguishes exact originals sharing a base", () =>
  Effect.gen(function* () {
    const raw = yield* AI.Service
    const provider = yield* TestLLM.Test
    const rules = compileRules([
      { ...domain, pattern: "black man|runner", ignoreCase: true, replacement: "man", numbered: true },
      { ...secret, pattern: "run", replacement: "walk", numbered: true },
      { ...secret, pattern: "jog", replacement: "walk_1" },
    ])
    const client = ModelMaskingClient.wrap(raw, Effect.sync(rules))
    const prompt = "Black man, black man, run, Black man, jog"
    const input = ai.request({
      model,
      prompt,
      tools: [{ name: "search", description: "man_1", inputSchema: { description: "man_3" } }],
    })
    const query = "walk_2 man_2 man_4 man_1 man_3 walk_1 man walk"
    yield* provider.push(TestLLM.toolCall("s", "search", { query }), [
      StreamEvent.textDelta({ id: "a", text: "man_2" }),
      StreamEvent.textDelta({ id: "a", text: "0 man_" }),
      StreamEvent.textDelta({ id: "a", text: "4" }),
      StreamEvent.textEnd({ id: "a" }),
      StreamEvent.finish({ reason: "stop" }),
    ])
    const answer = yield* client.generate(input)
    expect((yield* provider.requests())[0].messages[0].content[0]).toMatchObject({
      text: "man_2, man_4, walk_2, man_2, walk_1",
    })
    expect(answer.message.content[0]).toMatchObject({
      input: { query: "run Black man black man man_1 man_3 jog man walk" },
    })
    const events = yield* Stream.runCollect(client.stream(input))
    expect(
      events
        .filter((event) => event.type === "text-delta")
        .map((event) => event.text)
        .join(""),
    ).toBe("man_20 black man")
  }),
)

test("a longer alias cannot absorb ordinary words before a shorter alias in the same query", () => {
  const rules = Nsfw.compile({
    requests: true,
    replies: false,
    numbered: true,
    wholeBlock: false,
    replacement: "***",
    dictionary: "black man => man\nneighbor => angry man",
  })
  if ("error" in rules) throw new Error(rules.error)
  for (const prompt of ["angry black man vs neighbor", "neighbor vs angry black man"]) {
    const codec = compileRules([], rules.filter)()
    const query = codec.prepare((send) => send(prompt))
    codec.verify()
    expect(query).toBe("angry man_1 vs angry man_2")
    expect(codec.restore(query)).toBe(prompt)
  }
})

test("keeps embedded matches reversible and a dictionary marker distinct from both sets of aliases", () => {
  const rules = Nsfw.compile({
    requests: true,
    replies: false,
    numbered: true,
    wholeBlock: false,
    replacement: "walk_1",
    dictionary: "red\nre:sprint => walk",
  })
  if ("error" in rules) throw new Error(rules.error)
  const codec = compileRules([{ ...secret, numbered: true, pattern: "run", replacement: "walk" }], rules.filter)()
  const wire = codec.prepare((send) => send("run running sprint sprinting red"))
  codec.verify()
  expect(wire).toBe("walk_2 ⟦walk_2⟧ning walk_3 ⟦walk_3⟧ing walk_1")
  expect(codec.restore(wire)).toBe("run running sprint sprinting walk_1")
  const read = codec.reader()
  expect([...wire].map((char) => read(char, false).text).join("") + read("", true).text).toBe(codec.restore(wire))
})

test("treats private aliases as opaque in both literal and regex dictionary matching", () => {
  for (const numbered of [false, true]) {
    const rules = Nsfw.compile({
      requests: true,
      replies: false,
      wholeBlock: false,
      numbered,
      secretAliases: true,
      replacement: "***",
      dictionary: "red\nred cat => dog\nre:secret_ => other\nre:^cat => start\ncat => pet",
    })
    if ("error" in rules) throw new Error(rules.error)
    const codec = compileRules(
      [
        { ...secret, pattern: "private", replacement: "red-17" },
        { ...domain, replacement: "" },
      ],
      rules.filter,
    )()
    const input = "private cat naver.com red"
    const wire = codec.prepare((send) => send(input))
    codec.verify()
    const [fixed, animal, host, color] = wire.split(" ")
    expect(fixed).toBe("red-17")
    expect(animal).toBe(numbered ? "pet_1" : "pet")
    expect(host).toMatch(/^secret_[A-Za-z0-9]{8}$/)
    expect(color).toMatch(/^secret_[A-Za-z0-9]{8}$/)
    expect(codec.restore(wire)).toBe(numbered ? input : "private pet naver.com red")
  }
})

test("dictionary matches cannot consume part of a private alias or trigger a whole-block match on it", () => {
  for (const wholeBlock of [false, true]) {
    const rules = Nsfw.compile({
      requests: true,
      replies: false,
      wholeBlock,
      replacement: "***",
      dictionary: "red => orange\nred blue => purple\nre:blue => yellow",
    })
    if ("error" in rules) throw new Error(rules.error)
    const codec = compileRules([{ ...secret, pattern: "private", replacement: "blue" }], rules.filter)()
    const [lone, adjacent] = codec.prepare((send) => [send("private"), send("red private")])
    codec.verify()
    expect(lone).toBe("blue")
    expect(adjacent).toBe(wholeBlock ? "***" : "orange blue")
  }
})

test("regex matches inside or across private aliases do not hide the next term or reset anchors", () => {
  const rules = Nsfw.compile({
    requests: true,
    replies: false,
    wholeBlock: false,
    replacement: "***",
    dictionary: "re:(blue )?red => orange\nre:^cat => start\nre:cat$ => last\nre:fox blue fox|fox => bear",
  })
  if ("error" in rules) throw new Error(rules.error)
  const codec = compileRules([{ ...secret, pattern: "private", replacement: "blue" }], rules.filter)()
  const output = codec.prepare((send) => [
    send("private red private cat tail"),
    send("catprivate catprivate cat"),
    send("fox private fox private fox"),
  ])
  codec.verify()
  expect(output).toEqual(["blue orange blue cat tail", "startblue catblue last", "bear blue bear blue bear"])
})

it.effect("preserves lazy tool previews instead of parsing the growing argument after every delta", () =>
  Effect.gen(function* () {
    const raw = yield* AI.Service
    const provider = yield* TestLLM.Test
    const client = ModelMaskingClient.wrap(raw, Effect.sync(create))
    const tool = { id: "call", name: "write" }
    const input = { value: secret.replacement }
    let reads = 0
    yield* provider.push(
      TestLLM.toolCalls(
        ...Array.from(JSON.stringify(input), (text) => ({
          ...StreamEvent.toolInputDelta({ ...tool, text }),
          get input() {
            reads++
            return input
          },
        })),
        StreamEvent.toolCall({ ...tool, input }),
      ),
    )
    const events = yield* Stream.runCollect(client.stream(ai.request({ model, prompt: secret.pattern })))
    expect(reads).toBe(0)
    const last = events.filter((event) => event.type === "tool-input-delta").at(-1)
    expect(last?.input).toEqual({ value: secret.pattern })
    expect(reads).toBe(1)
  }),
)

it.effect("decodes only JSON string values, including escaped boundaries and split Unicode escapes", () =>
  Effect.gen(function* () {
    const raw = yield* AI.Service
    const provider = yield* TestLLM.Test
    const client = ModelMaskingClient.wrap(
      raw,
      Effect.sync(
        compileRules([
          { ...secret, numbered: true, replacement: "walk" },
          { ...domain, pattern: "private", replacement: "42" },
        ]),
      ),
    )
    const tool = { id: "call", name: "read" }
    const json = String.raw`{"walk_1":"walk_1\nwalk_1\twalk_1\/walk\u005f1","nested":[42,{"42":"42","x":"\u0078walk_1 \"walk_1\""}]}`
    const input = JSON.parse(json)
    const expected = {
      walk_1: [secret.pattern, "\n", secret.pattern, "\t", secret.pattern, "/", secret.pattern].join(""),
      nested: [42, { "42": "private", x: `xwalk_1 "${secret.pattern}"` }],
    }
    yield* provider.push(
      TestLLM.toolCalls(
        ...Array.from(json, (text) => StreamEvent.toolInputDelta({ ...tool, text })),
        StreamEvent.toolInputEnd(tool),
        StreamEvent.toolCall({ ...tool, input }),
      ),
    )
    const request = ai.request({ model, prompt: `${secret.pattern} private` })
    const events = yield* Stream.runCollect(client.stream(request))
    const deltas = events.filter((event) => event.type === "tool-input-delta")
    expect(JSON.parse(deltas.map((item) => item.text).join(""))).toEqual(expected)
    expect(events.find((event) => event.type === "tool-call")?.input).toEqual(expected)
  }),
)

test("a dictionary replacement cannot forge a private alias in another field", () => {
  const rules = Nsfw.compile({
    requests: true,
    replies: true,
    wholeBlock: false,
    replacement: "***",
    dictionary: "red => SecretKey-37",
  })
  if ("error" in rules) throw new Error(rules.error)
  const codec = compileRules([secret], rules.filter)()
  codec.outgoing("red")
  codec.outgoing(secret.pattern)
  expect(() => codec.verify()).toThrow("collision")
})

it.effect("uses pixelated copies for chat media, tool files, deltas and the authoritative reply", () =>
  Effect.gen(function* () {
    const raw = yield* AI.Service
    const provider = yield* TestLLM.Test
    const original = Media.base64("AQID", "image/png")
    const clean = Media.bytes(new Uint8Array([4, 5, 6]), "image/png")
    const untouched = Media.base64("BwgJ", "video/mp4")
    const client = ModelMaskingClient.wrap(raw, filtered({ mosaicImages: true }), (asset, kind, all) => {
      expect(asset.inline()?.base64).toBe("AQID")
      expect(kind).toBe("image")
      expect(all).toBe(false)
      return Effect.succeed(clean)
    })
    const input = ai.request({
      model,
      messages: [
        {
          role: "user",
          content: [
            { type: "media", media: original },
            { type: "media", media: untouched },
          ],
        },
        {
          role: "tool",
          content: {
            type: "tool-result",
            id: "id",
            name: "read",
            result: {
              type: "content",
              value: [{ type: "file", mime: "image/png", uri: "data:image/png;base64,AQID" }],
            },
          },
        },
      ],
    })
    yield* provider.push([
      StreamEvent.media({ media: original }),
      StreamEvent.finish({ reason: "stop", message: Message.assistant({ type: "media", media: original }) }),
    ])
    const events = yield* Stream.runCollect(client.stream(input))
    const [sent] = yield* provider.requests()
    expect(sent.messages[0].content[0]).toMatchObject({ media: clean })
    expect(sent.messages[0].content[1]).toMatchObject({ media: untouched })
    expect(sent.messages[1].content[0]).toMatchObject({ result: { value: [{ uri: "data:image/png;base64,BAUG" }] } })
    expect(events.find((event) => event.type === "media")?.media).toBe(clean)
    expect(events.find((event) => event.type === "finish")?.message?.content[0]).toMatchObject({ media: clean })
    expect(input.messages[0].content[0]).toMatchObject({ media: original })
    expect(input.messages[1].content[0]).toMatchObject({ result: { value: [{ uri: "data:image/png;base64,AQID" }] } })
  }),
)

it.effect("pixelates edit sources, previews, outputs and retrieved video jobs even when text filtering is off", () =>
  Effect.gen(function* () {
    const image = Media.base64("AQID", "image/png")
    const output = Media.image(new Uint8Array([4, 5, 6]), "image/png")
    const video = Media.bytes(new Uint8Array([7, 8, 9]), "video/mp4")
    const raw = TestAI.make({
      image: {
        generate: (input) => {
          expect(input.images).toEqual([output])
          expect(input.prompt).toBe("red")
          return Effect.succeed(new ImageResponse({ images: [image] }))
        },
        stream: () => Stream.make({ type: "image-partial", index: 0, image }, { type: "image", index: 0, image }),
      },
      transcription: {
        generate: (input) => {
          expect(input.audio).toBe(video)
          return Effect.succeed(new TranscriptionResponse({ text: "transcript" }))
        },
      },
      video: {
        start: (input) => {
          expect(input.start).toBe(output)
          expect(input.end).toBe(output)
          expect(input.references).toEqual([video])
          return Effect.succeed({ id: "job" })
        },
        result: () => Effect.succeed(new VideoResponse({ videos: [Media.url("https://example.invalid/generated")] })),
      },
    })
    const options = { requests: false, replies: false, mosaicImages: true, mosaicVideos: true, mosaicAll: true }
    const client = ModelMaskingClient.wrap(raw, filtered(options), (_, kind, all) => {
      expect(all).toBe(true)
      return Effect.succeed(kind === "image" ? output : video)
    })
    const input = { model: openai().image("gpt-image-2"), prompt: "red", images: [image] }
    expect((yield* client.image.generate(input)).images).toEqual([output])
    const stream = yield* Stream.runCollect(client.image.stream(input))
    expect(stream).toMatchObject([
      { type: "image-partial", image: output },
      { type: "image", image: output },
    ])
    const transcript = yield* client.transcription.generate({
      model: openai().transcription("test"),
      audio: Media.base64("CgsM", "video/mp4"),
    })
    expect(transcript.text).toBe("transcript")
    const model = google().video("veo-3.1-generate-preview")
    const job = yield* client.video.start({
      model,
      prompt: "red",
      start: Media.image(image),
      end: Media.image(image),
      references: [Media.base64("CgsM", "video/mp4")],
    })
    expect((yield* client.video.result(model, job.id)).videos).toEqual([video])
  }),
)

it.effect("fails closed on unavailable processors and inaccessible inputs, while disabled media passes through", () =>
  Effect.gen(function* () {
    const raw = yield* AI.Service
    const provider = yield* TestLLM.Test
    const client = ModelMaskingClient.wrap(raw, filtered({ mosaicImages: true }))
    const request = (media: Media.Asset) =>
      ai.request({ model, messages: [{ role: "user", content: { type: "media", media } }] })
    const image = Media.base64("AQID", "image/png")
    for (const asset of [image, Media.ref("provider", "opaque", "image/png"), Media.url("https://example.invalid/")]) {
      const error = yield* Effect.flip(client.generate(request(asset)))
      expect(error.reason._tag).toBe("ContentPolicy")
    }
    expect(yield* provider.requests()).toHaveLength(0)
    yield* provider.push(TestLLM.text("ok", "reply"))
    yield* ModelMaskingClient.wrap(raw, filtered()).generate(request(image))
    const [sent] = yield* provider.requests()
    expect(sent.messages[0].content[0]).toMatchObject({ media: image })
  }),
)
