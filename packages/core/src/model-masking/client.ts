export * as ModelMaskingClient from "./client.js"

import {
  AI,
  ai,
  AIError,
  type AssistantMessage,
  ContentPolicyError,
  type StreamEvent,
  type CompactionCheckpointResponse,
  CompactionResponse,
  type GenerationAwaitOptions,
  InvalidRequestError,
  type LLMRequest,
  type StreamOptions,
} from "@opencode/ai/effect"
import { Effect, Layer, Stream } from "effect"
import { MaskingSettings } from "../masking-settings.js"
import type { Codec } from "./codec.js"
import { assistant, decisions, events, message, request, strings, transcription } from "./text.js"

function blocked() {
  return new AIError({
    reason: new InvalidRequestError({
      parameter: "model_masking",
      message: "Model masking blocked this request. Check the rules for invalid or ambiguous replacements.",
    }),
  })
}

function unsafeArgument(value: unknown, codec: Codec): boolean {
  if (!codec.filter?.replies) return false
  if (typeof value === "string") {
    const text = codec.restore(value)
    return codec.filter.apply(text) !== text
  }
  return !!value && typeof value === "object" && Object.values(value).some((part) => unsafeArgument(part, codec))
}

function toolBlocked() {
  return new AIError({
    reason: new ContentPolicyError({
      message: "The NSFW filter blocked a tool call. Check the dictionary in Settings.",
    }),
  })
}

function blockedCall(message: AssistantMessage, codec: Codec) {
  return message.content.some((part) => part.type === "tool-call" && unsafeArgument(part.input, codec))
}

// Never execute a silently rewritten command, path or URL. Check the decoded
// arguments before publishing the call; JSON fragments alone are not authoritative.
function guard(stream: Stream.Stream<StreamEvent, AIError>, codec: Codec) {
  return Stream.mapEffect(stream, (event) => {
    if (event.type === "tool-call" && unsafeArgument(event.input, codec)) return Effect.fail(toolBlocked())
    if (event.type === "finish" && event.message && blockedCall(event.message, codec)) return Effect.fail(toolBlocked())
    return Effect.succeed(event)
  })
}

type Open = Effect.Effect<Codec | undefined, MaskingSettings.Invalid>

// Read the switch and freeze a fresh mapping when the effect runs (including a retry).
// A response never consults the settings again, even if another tab edits the rules.
export function wrap(client: AI.Interface, open: Open): AI.Interface {
  function prepare<T>(input: T, rewrite: (input: T, mask: Codec["mask"], control: Codec["mask"]) => T) {
    return Effect.gen(function* () {
      const codec = yield* Effect.mapError(open, blocked)
      if (!codec) return { value: input, codec: undefined }
      return yield* Effect.try({
        try: () => {
          const value = rewrite(input, codec.outgoing, codec.mask)
          return codec.verify() ? { value, codec } : { value: input, codec: undefined }
        },
        catch: blocked,
      })
    })
  }

  type Trigger = StreamOptions & { mechanism: "trigger" }
  type Endpoint = Pick<StreamOptions, "http"> & { mechanism?: "endpoint" }
  function compact(input: LLMRequest, options: Trigger): Effect.Effect<CompactionCheckpointResponse, AIError>
  function compact(input: LLMRequest, options?: Endpoint): Effect.Effect<CompactionResponse, AIError>
  function compact(input: LLMRequest, options?: Trigger | Endpoint) {
    return Effect.gen(function* () {
      const { value, codec } = yield* prepare(input, request)
      if (options?.mechanism === "trigger" && ai.canCompact(value, options))
        return yield* client.compact(value, options)
      if (options?.mechanism === "trigger" || !ai.canCompact(value)) return yield* blocked()
      const response = yield* client.compact(value, options)
      if (!codec) return response
      return new CompactionResponse({
        ...response,
        replacement: response.replacement.map((item) => message(item, codec.reply, codec.restore)),
      })
    })
  }

  function media<T, E, R>(
    source: {
      generate: (input: T, options?: GenerationAwaitOptions) => Effect.Effect<R, AIError>
      start: (input: T) => Effect.Effect<{ readonly id: string }, AIError>
      stream: (input: T, options?: GenerationAwaitOptions) => Stream.Stream<E, AIError>
    },
    rewrite: (input: T, mask: Codec["mask"]) => T,
    restore?: {
      response: (response: R, codec: Codec) => R
      stream: (events: Stream.Stream<E, AIError>, codec: Codec) => Stream.Stream<E, AIError>
    },
  ) {
    return {
      generate: (input: T, options?: GenerationAwaitOptions) =>
        Effect.flatMap(prepare(input, rewrite), ({ value, codec }) => {
          const result = source.generate(value, options)
          return codec && restore ? Effect.map(result, (response) => restore.response(response, codec)) : result
        }),
      stream: (input: T, options?: GenerationAwaitOptions) =>
        Stream.unwrap(
          Effect.map(prepare(input, rewrite), ({ value, codec }) => {
            const stream = source.stream(value, options)
            return codec && restore ? restore.stream(stream, codec) : stream
          }),
        ),
      start: (input: T) => Effect.flatMap(prepare(input, rewrite), ({ value }) => source.start(value)),
    }
  }

  return AI.Service.of({
    stream: (input, options) =>
      Stream.unwrap(
        Effect.map(prepare(input, request), ({ value, codec }) => {
          const stream = client.stream(value, options)
          if (!codec) return stream
          return events(codec.filter?.replies ? guard(stream, codec) : stream, codec)
        }),
      ),
    generate: (input, options) =>
      Effect.gen(function* () {
        const { value, codec } = yield* prepare(input, request)
        const response = yield* client.generate(value, options)
        if (codec && blockedCall(response.message, codec)) return yield* toolBlocked()
        return codec ? { ...response, message: assistant(response.message, codec.reply) } : response
      }),
    compact,
    image: {
      ...client.image,
      ...media(client.image, (input, mask) => ({ ...input, prompt: mask(input.prompt) })),
    },
    video: {
      ...client.video,
      ...media(client.video, (input, mask) => ({ ...input, prompt: mask(input.prompt) })),
    },
    speech: {
      ...client.speech,
      ...media(client.speech, (input, mask) => ({
        ...input,
        text: mask(input.text),
        instructions: input.instructions && mask(input.instructions),
      })),
    },
    transcription: {
      ...client.transcription,
      ...media(
        client.transcription,
        (input, mask) => ({ ...input, prompt: input.prompt && mask(input.prompt) }),
        transcription,
      ),
    },
    embedding: {
      generate: (input) =>
        Effect.flatMap(
          prepare(input, (item, mask) => ({
            ...item,
            values: item.values.map((v) => (typeof v === "string" ? mask(v) : v)),
          })),
          ({ value }) => client.embedding.generate(value),
        ),
    },
    decision: {
      generate: (input) =>
        Effect.gen(function* () {
          const { value, codec } = yield* prepare(input, (item, mask) => ({
            ...item,
            input: item.input.map((part) => {
              if (part.type === "text") return { ...part, text: mask(part.text) }
              if (part.type === "json") return { ...part, value: strings(part.value, mask) }
              return { ...part, filename: part.filename && mask(part.filename) }
            }),
            questions: decisions(item.questions, mask),
          }))
          const response = yield* client.decision.generate(value)
          return codec ? { ...response, answers: decisions(response.answers, codec.reply) } : response
        }),
    },
  })
}

export const layer = Layer.effect(
  AI.Service,
  Effect.gen(function* () {
    const client = yield* AI.Service
    const settings = yield* MaskingSettings.Service
    return wrap(client, settings.open)
  }),
)
