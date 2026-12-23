import {
  AssistantMessage,
  type DecisionAnswer,
  type DecisionQuestion,
  type LLMRequest,
  Message,
  type StreamEvent,
  ToolDefinition,
  type ToolEntry,
  type ToolResultValue,
  type TranscriptionEvent,
  TranscriptionResponse,
} from "@opencode/ai/effect"
import { Stream } from "effect"
import type { Codec } from "./codec.js"

type Rewrite = (text: string) => string

// Only JSON content is traversed. Credentials, routes, native signatures, call IDs,
// media bytes and tool identities must survive provider round trips verbatim.
export function strings<T>(data: T, rewrite: Rewrite): T {
  if (typeof data === "string") return rewrite(data) as T
  if (Array.isArray(data)) return data.map((item) => strings(item, rewrite)) as T
  if (data === null || typeof data !== "object") return data
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, strings(value, rewrite)])) as T
}

function toolResult(result: ToolResultValue, rewrite: Rewrite): ToolResultValue {
  if (result.type !== "content") return { ...result, value: strings(result.value, rewrite) }
  return {
    ...result,
    value: result.value.map((item) =>
      item.type === "text"
        ? { ...item, text: rewrite(item.text) }
        : {
            ...item,
            name: item.name && rewrite(item.name),
            uri: item.uri.startsWith("data:") ? item.uri : rewrite(item.uri),
          },
    ),
  }
}

function tool(entry: ToolEntry, rewrite: Rewrite): ToolEntry {
  if (entry.type === "namespace")
    return {
      ...entry,
      description: entry.description && rewrite(entry.description),
      tools: entry.tools.map((item) => tool(item, rewrite)),
    }
  return new ToolDefinition({
    ...entry,
    description: rewrite(entry.description),
    inputSchema: strings(entry.inputSchema, rewrite),
    outputSchema: strings(entry.outputSchema, rewrite),
  })
}

export function assistant(message: AssistantMessage, rewrite: Rewrite): AssistantMessage {
  return new AssistantMessage({
    ...message,
    content: message.content.map((part) => {
      switch (part.type) {
        case "tool-call":
          return { ...part, input: strings(part.input, rewrite) }
        case "tool-result":
          return { ...part, result: toolResult(part.result, rewrite) }
        case "reasoning":
        case "text":
          return { ...part, text: rewrite(part.text) }
        case "compaction":
          return "text" in part && part.text ? { ...part, text: rewrite(part.text) } : part
        case "media":
          return { ...part, filename: part.filename && rewrite(part.filename) }
      }
    }),
  })
}

export function message(input: Message, rewrite: Rewrite): Message {
  switch (input.role) {
    case "assistant":
      return assistant(input, rewrite)
    case "system":
      return Message.make({
        ...input,
        content: input.content.map((part) => (part.type === "text" ? { ...part, text: rewrite(part.text) } : part)),
        tools: input.tools && { ...input.tools, add: input.tools.add.map((entry) => tool(entry, rewrite)) },
      })
    case "user":
      return Message.make({
        ...input,
        content: input.content.map((part) =>
          part.type === "text"
            ? { ...part, text: rewrite(part.text) }
            : { ...part, filename: part.filename && rewrite(part.filename) },
        ),
      })
    case "tool":
      return Message.make({
        ...input,
        content: input.content.map((part) => ({ ...part, result: toolResult(part.result, rewrite) })),
      })
  }
}

export function request<T extends LLMRequest>(input: T, rewrite: Rewrite): T {
  return {
    ...input,
    system: input.system.map((part) => ({ ...part, text: rewrite(part.text) })),
    messages: input.messages.map((item) => message(item, rewrite)),
    tools: input.tools.map((entry) => tool(entry, rewrite)),
    stop: input.stop?.map(rewrite),
  }
}

type Delta = Extract<StreamEvent, { type: "text-delta" | "reasoning-delta" | "tool-input-delta" }>
type Pending = Map<string, Delta>

function flush(pending: Pending, codec: Codec, key?: string) {
  const events: StreamEvent[] = []
  for (const [id, event] of pending) {
    if (key !== undefined && key !== id) continue
    pending.delete(id)
    const decoder = event.type === "tool-input-delta" ? codec.json : codec.plain
    events.push({ ...event, text: decoder.decode(event.text).text })
  }
  return events
}

function restore(pending: Pending, event: StreamEvent, codec: Codec): StreamEvent[] {
  switch (event.type) {
    case "text-delta":
    case "reasoning-delta":
    case "tool-input-delta": {
      const key = event.type + event.id
      const decoder = event.type === "tool-input-delta" ? codec.json : codec.plain
      const { text, tail } = decoder.decode((pending.get(key)?.text ?? "") + event.text, true)
      if (tail)
        pending.set(key, { ...event, text: tail, ...(event.type === "tool-input-delta" && { input: undefined }) })
      else pending.delete(key)
      if (!text) return []
      if (event.type !== "tool-input-delta") return [{ ...event, text }]
      return [{ ...event, text, input: tail ? undefined : strings(event.input, codec.restore) }]
    }
    case "text-end":
    case "reasoning-end":
      return [
        ...flush(pending, codec, event.type.replace("-end", "-delta") + event.id),
        { ...event, text: event.text && codec.restore(event.text) },
      ]
    case "tool-input-end":
    case "tool-call":
    case "tool-input-error": {
      const output = flush(pending, codec, "tool-input-delta" + event.id)
      if (event.type === "tool-call") output.push({ ...event, input: strings(event.input, codec.restore) })
      else if (event.type === "tool-input-error") output.push({ ...event, raw: codec.json.decode(event.raw).text })
      else output.push(event)
      return output
    }
    case "tool-result":
      return [{ ...event, result: toolResult(event.result, codec.restore) }]
    case "compaction":
      return ["text" in event && event.text ? { ...event, text: codec.restore(event.text) } : event]
    case "step-finish":
      return [...flush(pending, codec), event]
    case "finish":
      return [...flush(pending, codec), { ...event, message: event.message && assistant(event.message, codec.restore) }]
    default:
      return [event]
  }
}

export function events<E>(stream: Stream.Stream<StreamEvent, E>, codec: Codec): Stream.Stream<StreamEvent, E> {
  return Stream.mapAccum(
    stream,
    (): Pending => new Map(),
    (state, event) => [state, restore(state, event, codec)],
    {
      onHalt: (state) => flush(state, codec),
    },
  )
}

// Keep question and answer discriminants separate from their free-form text.
type Decisions = readonly (DecisionQuestion | DecisionAnswer)[]
export function decisions<T extends Decisions>(items: T, rewrite: Rewrite): T
export function decisions(items: Decisions, rewrite: Rewrite) {
  return items.map((item) => {
    if (item.type === "error")
      return { ...item, name: rewrite(item.name), message: item.message && rewrite(item.message) }
    const { type, ...fields } = item
    return { type, ...strings(fields, rewrite) }
  })
}

function transcript<T extends TranscriptionResponse>(item: T, codec: Codec) {
  const rewrite = <A extends { text: string }>(part: A) => ({ ...part, text: codec.restore(part.text) })
  return { ...rewrite(item), segments: item.segments?.map(rewrite), words: item.words?.map(rewrite) }
}

export const transcription = {
  response: (item: TranscriptionResponse, codec: Codec) => new TranscriptionResponse(transcript(item, codec)),
  stream<E>(input: Stream.Stream<TranscriptionEvent, E>, codec: Codec) {
    const flush = (tail: string): TranscriptionEvent[] =>
      tail ? [{ type: "text-delta", text: codec.restore(tail) }] : []
    return Stream.mapAccum(
      input,
      () => "",
      (pending, event): [string, TranscriptionEvent[]] => {
        switch (event.type) {
          case "text-delta": {
            const { text, tail } = codec.plain.decode(pending + event.text, true)
            return [tail, text ? [{ ...event, text }] : []]
          }
          case "segment":
            return [pending, [{ ...event, segment: { ...event.segment, text: codec.restore(event.segment.text) } }]]
          case "finish":
            return ["", [...flush(pending), transcript(event, codec)]]
          default:
            return [pending, [event]]
        }
      },
      { onHalt: flush },
    )
  },
}
