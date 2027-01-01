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
import { toolInput } from "./tool-input.js"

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

// A tool call is executable data. Only undo reversible aliases on receipt;
// dictionary substitutions belong to the next outbound copy and the display.
export function assistant(message: AssistantMessage, rewrite: Rewrite, toolData: Rewrite): AssistantMessage {
  return new AssistantMessage({
    ...message,
    content: message.content.map((part) => {
      switch (part.type) {
        case "tool-call":
          return { ...part, input: strings(part.input, toolData) }
        case "tool-result":
          return { ...part, result: toolResult(part.result, toolData) }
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

export function message(input: Message, rewrite: Rewrite, control: Rewrite, toolData = rewrite): Message {
  switch (input.role) {
    case "assistant":
      return assistant(input, rewrite, toolData)
    case "system":
      return Message.make({
        ...input,
        content: input.content.map((part) => (part.type === "text" ? { ...part, text: rewrite(part.text) } : part)),
        tools: input.tools && { ...input.tools, add: input.tools.add.map((entry) => tool(entry, control)) },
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
        content: input.content.map((part) => ({ ...part, result: toolResult(part.result, toolData) })),
      })
  }
}

export function request<T extends LLMRequest>(input: T, rewrite: Rewrite, control = rewrite): T {
  return {
    ...input,
    system: input.system.map((part) => ({ ...part, text: rewrite(part.text) })),
    messages: input.messages.map((item) => message(item, rewrite, control)),
    tools: input.tools.map((entry) => tool(entry, control)),
    stop: input.stop?.map(control),
  }
}

type Delta = Extract<StreamEvent, { type: "text-delta" | "reasoning-delta" | "tool-input-delta" }>
type Reader = ReturnType<Codec["reader"]>
type Pending = Map<string, { event: Delta; read: Reader }>

function flush(pending: Pending, key?: string) {
  const events: StreamEvent[] = []
  for (const [id, { read, event }] of pending) {
    if (key !== undefined && key !== id) continue
    pending.delete(id)
    const { text } = read("", true)
    if (text) events.push({ ...event, text })
  }
  return events
}

function restore(pending: Pending, event: StreamEvent, codec: Codec): StreamEvent[] {
  switch (event.type) {
    case "tool-input-delta": {
      const { type, id, name, namespace } = event
      const key = type + id
      const read = pending.get(key)?.read ?? codec.reader(true)
      const part = read(event.text, false)
      // Don't spread the provider event: its input getter parses all fragments
      // so far. Eagerly evaluating it on every delta makes large calls quadratic.
      const delta = { type, id, name, namespace, text: "" }
      pending.set(key, { read, event: delta })
      if (!part.text) return []
      let input: unknown
      return [
        {
          ...delta,
          text: part.text,
          get input() {
            if (part.pending) return
            return (input ??= strings(event.input, codec.restore))
          },
        },
      ]
    }
    case "text-delta":
    case "reasoning-delta": {
      const key = event.type + event.id
      const read = pending.get(key)?.read ?? codec.reader()
      const part = read(event.text, false)
      // Token matches also need the previous character across chunks.
      if (part.pending || part.keep) pending.set(key, { read, event: { ...event, text: "" } })
      else pending.delete(key)
      return part.text ? [{ ...event, text: part.text }] : []
    }
    case "text-end":
    case "reasoning-end":
      return [
        ...flush(pending, event.type.replace("-end", "-delta") + event.id),
        { ...event, text: event.text && codec.reply(event.text) },
      ]
    case "tool-input-end":
    case "tool-call":
    case "tool-input-error": {
      const output = flush(pending, "tool-input-delta" + event.id)
      if (event.type === "tool-call") output.push({ ...event, input: strings(event.input, codec.restore) })
      else if (event.type === "tool-input-error") {
        const raw = toolInput(event.raw, codec.restore)
        output.push({ ...event, raw })
      } else output.push(event)
      return output
    }
    case "tool-result":
      return [{ ...event, result: toolResult(event.result, codec.restore) }]
    case "compaction":
      return ["text" in event && event.text ? { ...event, text: codec.reply(event.text) } : event]
    case "step-finish":
      return [...flush(pending), event]
    case "finish":
      return [
        ...flush(pending),
        { ...event, message: event.message && assistant(event.message, codec.reply, codec.restore) },
      ]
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
      onHalt: (state) => flush(state),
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
  const rewrite = <A extends { text: string }>(part: A) => ({ ...part, text: codec.reply(part.text) })
  return { ...rewrite(item), segments: item.segments?.map(rewrite), words: item.words?.map(rewrite) }
}

export const transcription = {
  response: (item: TranscriptionResponse, codec: Codec) => new TranscriptionResponse(transcript(item, codec)),
  stream<E>(input: Stream.Stream<TranscriptionEvent, E>, codec: Codec) {
    const flush = (read: Reader): TranscriptionEvent[] => {
      const { text } = read("", true)
      return text ? [{ type: "text-delta", text }] : []
    }
    return Stream.mapAccum(
      input,
      () => codec.reader(),
      (read, event): [Reader, TranscriptionEvent[]] => {
        switch (event.type) {
          case "text-delta": {
            const { text } = read(event.text, false)
            return [read, text ? [{ ...event, text }] : []]
          }
          case "segment":
            return [read, [{ ...event, segment: { ...event.segment, text: codec.reply(event.segment.text) } }]]
          case "finish":
            return [codec.reader(), [...flush(read), transcript(event, codec)]]
          default:
            return [read, [event]]
        }
      },
      { onHalt: flush },
    )
  },
}
