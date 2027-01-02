import type { MaskingSettings } from "@opencode/core/masking-settings"
import { strings } from "@opencode/core/model-masking/text"
import { toolInput } from "@opencode/core/model-masking/tool-input"
import type { OpenCodeEvent } from "@opencode/protocol/groups/event"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { SessionError } from "@opencode/schema/session-error"
import type { Tool } from "@opencode/schema/tool"
import { Effect, type Schema } from "effect"
import type { HttpServerRequest } from "effect/http"
import { wantsToolDisplay } from "./media-uri"

type Rewrite = (text: string) => string

// The same projection serves history and live updates. Never rewrite identifiers,
// file URIs, permission requests, durable execution data or provider signatures.
function metadata(value: Readonly<Record<string, Schema.Json>>, rewrite: Rewrite) {
  const copy = { ...value }
  for (const key of ["output", "title", "description", "preview", "diff", "stdout", "stderr"]) {
    if (typeof copy[key] === "string") copy[key] = rewrite(copy[key])
  }
  return copy
}

function content(value: readonly [Tool.Content, ...Tool.Content[]], rewrite: Rewrite): typeof value {
  const item = (part: Tool.Content) => (part.type === "text" ? { ...part, text: rewrite(part.text) } : part)
  return [item(value[0]), ...value.slice(1).map(item)]
}

function error(value: SessionError.Error, rewrite: Rewrite) {
  return { ...value, message: rewrite(value.message) }
}

function state(value: SessionMessage.ToolState, rewrite: Rewrite): SessionMessage.ToolState {
  if (value.status === "streaming") return { ...value, input: toolInput(value.input, rewrite) }
  const input = strings(value.input, rewrite)
  if (value.status === "running") return { ...value, input, metadata: metadata(value.metadata, rewrite) }
  const meta = value.metadata && metadata(value.metadata, rewrite)
  switch (value.status) {
    case "completed":
      return { ...value, input, metadata: meta, content: content(value.content, rewrite) }
    case "error":
      return {
        ...value,
        input,
        metadata: meta,
        error: error(value.error, rewrite),
        content: value.content && content(value.content, rewrite),
      }
  }
}

export function message<T extends SessionMessage.MediaInfo>(value: T, rewrite?: Rewrite): T {
  if (!rewrite || value.type !== "assistant") return value
  return {
    ...value,
    content: value.content.map((part) =>
      part.type === "tool" ? { ...part, state: state(part.state, rewrite) } : part,
    ),
  }
}

export function event(value: OpenCodeEvent, rewrite: Rewrite): OpenCodeEvent {
  switch (value.type) {
    case "session.tool.input.delta":
      // The full argument is published by input.ended/called. A partial token may not match yet.
      return { ...value, data: { ...value.data, delta: "" } }
    case "session.tool.input.ended":
      return { ...value, data: { ...value.data, text: toolInput(value.data.text, rewrite) } }
    case "session.tool.called":
      return { ...value, data: { ...value.data, input: strings(value.data.input, rewrite) } }
    case "session.tool.progress":
      return { ...value, data: { ...value.data, metadata: metadata(value.data.metadata, rewrite) } }
    case "session.tool.success": {
      const data = value.data
      return {
        ...value,
        data: {
          ...data,
          content: content(data.content, rewrite),
          metadata: data.metadata && metadata(data.metadata, rewrite),
        },
      }
    }
    case "session.tool.failed": {
      const data = value.data
      return {
        ...value,
        data: {
          ...data,
          error: error(data.error, rewrite),
          content: data.content && content(data.content, rewrite),
          metadata: data.metadata && metadata(data.metadata, rewrite),
        },
      }
    }
    default:
      return value
  }
}

export function forRequest(request: HttpServerRequest.HttpServerRequest, settings: MaskingSettings.Interface) {
  if (!wantsToolDisplay(request)) return Effect.succeed(undefined)
  return settings.display
}

export * as ToolDisplay from "./tool-display"
