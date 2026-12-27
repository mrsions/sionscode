import { expect, test } from "bun:test"
import { ai, AI, Media, StreamEvent, type TranscriptionEvent, TranscriptionResponse } from "@opencode/ai/effect"
import { openai } from "@opencode/ai/providers/openai"
import { Nsfw } from "@opencode/util/nsfw"
import { TestLLM } from "@opencode/ai/testing"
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
  expect(first).toBe(again)
  expect(first).not.toBe(second)
  expect(masked).not.toContain("naver.com")
  expect(codec.restore(masked)).toBe(input)
  expect(make().mask(input)).not.toBe(masked)
  expect(() => compileRules([{ ...domain, replacement: "test.com" }])().mask(input)).toThrow("collision")
  expect(() => compileRules([{ ...domain, pattern: ".*" }])).toThrow("pattern")
  expect(() => compileRules([{ ...domain, replacement: "$2" }])).toThrow("capture")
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

function filtered(options: { requests?: boolean; replies?: boolean; wholeBlock?: boolean } = {}) {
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

it.effect("does not execute or preview an argument that reply filtering would change", () =>
  Effect.gen(function* () {
    const raw = yield* AI.Service
    const provider = yield* TestLLM.Test
    const client = ModelMaskingClient.wrap(raw, filtered())
    const input = { command: "open red" }
    const tool = { id: "id", name: "run" }
    yield* provider.push(
      TestLLM.toolCalls(
        StreamEvent.toolInputDelta({ ...tool, text: JSON.stringify(input), input }),
        StreamEvent.toolCall({ ...tool, input }),
      ),
    )
    const seen: string[] = []
    const failure = yield* client.stream(ai.request({ model, prompt: "safe" })).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          seen.push(event.type)
        }),
      ),
      Effect.flip,
    )
    expect(failure.reason._tag).toBe("ContentPolicy")
    expect(seen).not.toContain("tool-input-delta")
    expect(seen).not.toContain("tool-call")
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
