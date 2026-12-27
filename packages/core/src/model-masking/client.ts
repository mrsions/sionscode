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
import { HttpClient } from "effect/http"
import { Mosaic } from "./mosaic.js"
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
export function wrap(
  client: AI.Interface,
  open: Open,
  inspect: Mosaic.Inspect = () => Effect.fail(Mosaic.blocked()),
): AI.Interface {
  function prepare<T>(
    input: T,
    rewrite: (input: T, mask: Codec["mask"], control: Codec["mask"]) => T,
    process?: Visual<T>,
  ) {
    return Effect.gen(function* () {
      const codec = yield* Effect.mapError(open, blocked)
      if (!codec) return { value: input, codec: undefined, mosaic: undefined }
      const rewritten = yield* Effect.try({
        try: () => {
          const value = rewrite(input, codec.outgoing, codec.mask)
          return codec.verify() ? value : undefined
        },
        catch: blocked,
      })
      if (!rewritten) return { value: input, codec: undefined, mosaic: undefined }
      const mosaic = Mosaic.make(codec.filter, inspect)
      const value = mosaic && process ? yield* process(mosaic, rewritten) : rewritten
      return { value, codec, mosaic }
    })
  }

  const prepareText = (input: LLMRequest) => prepare(input, request, (mosaic, value) => mosaic.request(value))

  type Trigger = StreamOptions & { mechanism: "trigger" }
  type Endpoint = Pick<StreamOptions, "http"> & { mechanism?: "endpoint" }
  function compact(input: LLMRequest, options: Trigger): Effect.Effect<CompactionCheckpointResponse, AIError>
  function compact(input: LLMRequest, options?: Endpoint): Effect.Effect<CompactionResponse, AIError>
  function compact(input: LLMRequest, options?: Trigger | Endpoint) {
    return Effect.gen(function* () {
      const { value, codec, mosaic } = yield* prepareText(input)
      if (options?.mechanism === "trigger" && ai.canCompact(value, options))
        return yield* client.compact(value, options)
      if (options?.mechanism === "trigger" || !ai.canCompact(value)) return yield* blocked()
      const response = yield* client.compact(value, options)
      if (!codec) return response
      return new CompactionResponse({
        ...response,
        replacement: (mosaic ? yield* Effect.forEach(response.replacement, mosaic.message) : response.replacement).map(
          (item) => message(item, codec.reply, codec.restore),
        ),
      })
    })
  }

  type Visual<T> = (mosaic: Mosaic.Processor, input: T) => Effect.Effect<T, AIError>

  function media<T, E, R>(
    source: {
      generate: (input: T, options?: GenerationAwaitOptions) => Effect.Effect<R, AIError>
      start: (input: T) => Effect.Effect<{ readonly id: string }, AIError>
      stream: (input: T, options?: GenerationAwaitOptions) => Stream.Stream<E, AIError>
    },
    rewrite: (input: T, mask: Codec["mask"]) => T,
    handlers?: {
      input?: Visual<T>
      output?: Visual<R>
      event?: Visual<E>
      response?: (response: R, codec: Codec) => R
      stream?: (events: Stream.Stream<E, AIError>, codec: Codec) => Stream.Stream<E, AIError>
    },
  ) {
    return {
      generate: (input: T, options?: GenerationAwaitOptions) =>
        Effect.gen(function* () {
          const { value, codec, mosaic } = yield* prepare(input, rewrite, handlers?.input)
          const result = yield* source.generate(value, options)
          if (mosaic && handlers?.output) return yield* handlers.output(mosaic, result)
          return codec && handlers?.response ? handlers.response(result, codec) : result
        }),
      stream: (input: T, options?: GenerationAwaitOptions) =>
        Stream.unwrap(
          Effect.map(prepare(input, rewrite, handlers?.input), ({ value, codec, mosaic }) => {
            const stream = source.stream(value, options)
            const event = handlers?.event
            if (mosaic && event) return Stream.mapEffect(stream, (item) => event(mosaic, item))
            return codec && handlers?.stream ? handlers.stream(stream, codec) : stream
          }),
        ),
      start: (input: T) => Effect.flatMap(prepare(input, rewrite, handlers?.input), ({ value }) => source.start(value)),
    }
  }

  // Queued generation jobs can complete after a server restart. Enforce the
  // current policy at retrieval, before persisting or returning any bytes.
  function result<R>(response: Effect.Effect<R, AIError>, process: Visual<R>) {
    return Effect.gen(function* () {
      const codec = yield* Effect.mapError(open, blocked)
      const mosaic = Mosaic.make(codec?.filter, inspect)
      const item = yield* response
      return mosaic ? yield* process(mosaic, item) : item
    })
  }

  return AI.Service.of({
    stream: (input, options) =>
      Stream.unwrap(
        Effect.map(prepareText(input), ({ value, codec, mosaic }) => {
          const source = client.stream(value, options)
          const stream = mosaic
            ? Stream.mapEffect(
                Stream.filter(source, (item) => item.type !== "raw"),
                mosaic.event,
              )
            : source
          if (!codec) return stream
          return events(codec.filter?.replies ? guard(stream, codec) : stream, codec)
        }),
      ),
    generate: (input, options) =>
      Effect.gen(function* () {
        const { value, codec, mosaic } = yield* prepareText(input)
        const response = yield* client.generate(value, options)
        if (codec && blockedCall(response.message, codec)) return yield* toolBlocked()
        if (!codec) return response
        const output = mosaic ? yield* mosaic.assistant(response.message) : response.message
        return { ...response, message: assistant(output, codec.reply) }
      }),
    compact,
    image: {
      ...client.image,
      ...media(client.image, (input, mask) => ({ ...input, prompt: mask(input.prompt) }), {
        input: (mosaic, item) => mosaic.image(item),
        output: (mosaic, item) => mosaic.imageResult(item),
        event: (mosaic, item) => mosaic.imageEvent(item),
      }),
      result: (model, id, options) =>
        result(client.image.result(model, id, options), (mosaic, item) => mosaic.imageResult(item)),
    },
    video: {
      ...client.video,
      ...media(client.video, (input, mask) => ({ ...input, prompt: mask(input.prompt) }), {
        input: (mosaic, item) => mosaic.video(item),
        output: (mosaic, item) => mosaic.videoResult(item),
        event: (mosaic, item) => mosaic.videoEvent(item),
      }),
      result: (model, id, options) =>
        result(client.video.result(model, id, options), (mosaic, item) => mosaic.videoResult(item)),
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
      ...media(client.transcription, (input, mask) => ({ ...input, prompt: input.prompt && mask(input.prompt) }), {
        ...transcription,
        // Transcription providers also accept video containers as the audio source.
        input: (mosaic, item) => Effect.map(mosaic.asset(item.audio), (audio) => ({ ...item, audio })),
      }),
    },
    embedding: {
      generate: (input) =>
        Effect.flatMap(
          prepare(
            input,
            (item, mask) => ({
              ...item,
              values: item.values.map((v) => (typeof v === "string" ? mask(v) : v)),
            }),
            (mosaic, item) => mosaic.embedding(item),
          ),
          ({ value }) => client.embedding.generate(value),
        ),
    },
    decision: {
      generate: (input) =>
        Effect.gen(function* () {
          const { value, codec } = yield* prepare(
            input,
            (item, mask) => ({
              ...item,
              input: item.input.map((part) => {
                if (part.type === "text") return { ...part, text: mask(part.text) }
                if (part.type === "json") return { ...part, value: strings(part.value, mask) }
                return { ...part, filename: part.filename && mask(part.filename) }
              }),
              questions: decisions(item.questions, mask),
            }),
            (mosaic, item) => mosaic.decision(item),
          )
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
    const http = yield* HttpClient.HttpClient
    const worker = yield* Effect.cached(
      Effect.tryPromise({
        try: async () => (await import("./mosaic-worker.js")).make(http),
        catch: Mosaic.blocked,
      }),
    )
    return wrap(client, settings.open, (asset, kind, all) =>
      Effect.flatMap(worker, (inspect) => inspect(asset, kind, all)),
    )
  }),
)
