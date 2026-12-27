export * as Mosaic from "./mosaic.js"

import {
  AIError,
  AssistantMessage,
  ContentPolicyError,
  type DecisionRequest,
  type EmbeddingRequest,
  type ImageEvent,
  type ImageRequest,
  ImageResponse,
  type LLMRequest,
  Media,
  Message,
  type StreamEvent,
  type ToolResultValue,
  type VideoEvent,
  type VideoRequest,
  VideoResponse,
} from "@opencode/ai/effect"
import type { Nsfw } from "@opencode/util/nsfw"
import { Effect } from "effect"
import { Mime } from "../mime.js"

type Kind = "image" | "video"
type Result<T> = Effect.Effect<T, AIError>
export type Inspect = (asset: Media.Asset, kind: Kind, all: boolean) => Result<Media.Asset>

export function blocked() {
  return new AIError({
    reason: new ContentPolicyError({
      message: "The NSFW filter could not process this media. Check uv on the server and the file format and size.",
    }),
  })
}

function detect(asset: Media.Asset) {
  const source = asset.source
  if (source.type === "bytes") return Mime.detectMedia(source.data)
  if (source.type === "base64") return Mime.detectMediaFromBase64(source.data)
}

export function make(filter: Nsfw.Filter | undefined, inspect: Inspect): Processor | undefined {
  if (!filter?.mosaicImages && !filter?.mosaicVideos) return
  const enabled = (kind: Media.Kind) =>
    (kind === "image" && filter.mosaicImages) || (kind === "video" && filter.mosaicVideos)

  // Only dedicated generation routes can ask the existing AI downloader to
  // resolve provider URLs. Never turn arbitrary prompt or tool URLs into fetches.
  function asset(input: Media.Asset, expected?: Kind, download = false): Result<Media.Asset> {
    const mime = detect(input)
    const kind = mime ? Media.kindOf(mime) : (expected ?? input.kind)
    if (!enabled(kind) && !enabled(input.kind) && !(expected && enabled(expected))) {
      if (kind === "other" && (input.source.type === "url" || input.source.type === "ref"))
        return Effect.fail(blocked())
      return Effect.succeed(input)
    }
    if (kind !== "image" && kind !== "video") return Effect.fail(blocked())
    if (input.source.type === "ref" || (input.source.type === "url" && !download)) return Effect.fail(blocked())
    return inspect(input, kind, !!filter?.mosaicAll)
  }

  function tool(result: ToolResultValue): Result<ToolResultValue> {
    if (result.type !== "content") return Effect.succeed(result)
    return Effect.gen(function* () {
      const value = yield* Effect.forEach(
        result.value,
        Effect.fnUntraced(function* (item) {
          if (item.type !== "file") return item
          const input = Media.parseDataUrl(item.uri)
          const kind = Media.kindOf(item.mime)
          if (!input) {
            if (enabled(kind)) return yield* blocked()
            return item
          }
          const output = yield* asset(input, kind === "image" || kind === "video" ? kind : undefined)
          if (input === output) return item
          const inline = output.inline()
          if (!inline) return yield* blocked()
          return { ...item, uri: inline.dataUrl, mime: inline.mediaType }
        }),
      )
      return { ...result, value }
    })
  }

  const assistant = Effect.fnUntraced(function* (input: AssistantMessage) {
    const content = yield* Effect.forEach(
      input.content,
      Effect.fnUntraced(function* (item) {
        if (item.type === "media") return { ...item, media: yield* asset(item.media) }
        if (item.type === "tool-result") return { ...item, result: yield* tool(item.result) }
        return item
      }),
    )
    return new AssistantMessage({ ...input, content })
  })

  const message = Effect.fnUntraced(function* (input: Message) {
    switch (input.role) {
      case "system":
        return input
      case "assistant":
        return yield* assistant(input)
      case "user": {
        const content = yield* Effect.forEach(
          input.content,
          Effect.fnUntraced(function* (item) {
            if (item.type !== "media") return item
            return { ...item, media: yield* asset(item.media) }
          }),
        )
        return Message.make({ ...input, content })
      }
      case "tool": {
        const content = yield* Effect.forEach(
          input.content,
          Effect.fnUntraced(function* (item) {
            return { ...item, result: yield* tool(item.result) }
          }),
        )
        return Message.make({ ...input, content })
      }
    }
  })

  function event(item: StreamEvent): Result<StreamEvent> {
    if (item.type === "media") return Effect.map(asset(item.media), (media) => ({ ...item, media }))
    if (item.type === "tool-result") return Effect.map(tool(item.result), (result) => ({ ...item, result }))
    if (item.type === "finish" && item.message)
      return Effect.map(assistant(item.message), (message) => ({ ...item, message }))
    return Effect.succeed(item)
  }

  const frame = (input: Media.ImageAsset) =>
    Effect.flatMap(asset(input, "image"), (value) => Effect.try({ try: () => Media.image(value), catch: blocked }))

  return {
    asset,
    assistant,
    message,
    event,
    request: (input: LLMRequest) =>
      Effect.map(Effect.forEach(input.messages, message), (messages) => ({ ...input, messages })),
    decision: <T extends DecisionRequest>(input: T) =>
      Effect.map(
        Effect.forEach(
          input.input,
          Effect.fnUntraced(function* (item) {
            if (item.type !== "media") return item
            return { ...item, media: yield* asset(item.media) }
          }),
        ),
        (parts) => ({ ...input, input: parts }),
      ),
    embedding: <T extends EmbeddingRequest>(input: T) =>
      Effect.map(
        Effect.forEach(
          input.values,
          (value): Result<string | Media.Asset> => (typeof value === "string" ? Effect.succeed(value) : asset(value)),
        ),
        (values) => ({ ...input, values }),
      ),
    image: Effect.fnUntraced(function* (input: ImageRequest) {
      const images = input.images && (yield* Effect.forEach(input.images, (item) => asset(item, "image")))
      return { ...input, images }
    }),
    imageResult: (input: ImageResponse) =>
      Effect.map(
        Effect.forEach(input.images, (item) => asset(item, "image", true)),
        (images) => new ImageResponse({ ...input, images }),
      ),
    imageEvent: (item: ImageEvent): Result<ImageEvent> =>
      item.type === "image" || item.type === "image-partial"
        ? Effect.map(asset(item.image, "image", true), (image) => ({ ...item, image }))
        : Effect.succeed(item),
    video: Effect.fnUntraced(function* (input: VideoRequest) {
      const start = input.start && (yield* frame(input.start))
      const end = input.end && (yield* frame(input.end))
      const references = input.references && (yield* Effect.forEach(input.references, (item) => asset(item)))
      return { ...input, start, end, references }
    }),
    videoResult: (input: VideoResponse) =>
      Effect.map(
        Effect.forEach(input.videos, (item) => asset(item, "video", true)),
        (videos) => new VideoResponse({ ...input, videos }),
      ),
    videoEvent: (item: VideoEvent): Result<VideoEvent> =>
      item.type === "video"
        ? Effect.map(asset(item.video, "video", true), (video) => ({ ...item, video }))
        : Effect.succeed(item),
  }
}

export interface Processor {
  asset: (input: Media.Asset) => Result<Media.Asset>
  assistant: (input: AssistantMessage) => Result<AssistantMessage>
  message: (input: Message) => Result<Message>
  event: (input: StreamEvent) => Result<StreamEvent>
  request: (input: LLMRequest) => Result<LLMRequest>
  decision: <T extends DecisionRequest>(input: T) => Result<T>
  embedding: <T extends EmbeddingRequest>(input: T) => Result<T>
  image: (input: ImageRequest) => Result<ImageRequest>
  imageResult: (input: ImageResponse) => Result<ImageResponse>
  imageEvent: (input: ImageEvent) => Result<ImageEvent>
  video: (input: VideoRequest) => Result<VideoRequest>
  videoResult: (input: VideoResponse) => Result<VideoResponse>
  videoEvent: (input: VideoEvent) => Result<VideoEvent>
}
