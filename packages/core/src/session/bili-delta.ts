export * as BiliDelta from "./bili-delta.js"

import { createHash } from "node:crypto"
import { Effect, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import type { SessionModelTransport } from "./model-transport.js"
import type { SessionSchema } from "./schema.js"

const Status = Schema.Struct({
  ok: Schema.Literal(true),
  sessionId: Schema.String,
  pluginAgent: Schema.NullOr(Schema.String),
  blocks: Schema.Array(Schema.Unknown),
})
const Missing = Schema.Struct({ ok: Schema.Literal(false), error: Schema.Literal("unknown plugin conversation") })
const Pending = Schema.Struct({
  ok: Schema.Literal(true),
  sessionId: Schema.Null,
  phase: Schema.Literal("pre-first-request"),
})

// Bili 0.1.216 snapshots only the latest incoming body. Chaining deltas truncates the
// prefix, and sending a delta after compression can orphan summaries. Only use an
// unfolded proxy checkpoint, and never switch away from a folded native conversation.
function unfolded(http: HttpClient.HttpClient, proxy: URL, id: string, lane: "plugin" | "proxy") {
  const origin = `${proxy.protocol === "wss:" ? "https" : "http"}://${proxy.host}`
  return http.get(`${origin}/__bili/plugin/status?conversationId=${encodeURIComponent(id)}`).pipe(
    Effect.flatMap(
      Effect.fnUntraced(function* (response) {
        const body = yield* response.json
        if (response.status === 404) return lane === "plugin" && Schema.is(Missing)(body)
        if (response.status !== 200) return false
        if (lane === "plugin" && Schema.is(Pending)(body)) return true
        return (
          Schema.is(Status)(body) &&
          body.sessionId === id &&
          body.blocks.length === 0 &&
          (lane === "plugin" || body.pluginAgent === null)
        )
      }),
    ),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.timeout("1 second"),
    Effect.orElseSucceed(() => false),
  )
}

// Bili only accepts anchored deltas on its plain Responses bridge. The native hook has
// already picked the upstream and normalized the headers; leave other hooks' routes alone.
export const select = Effect.fnUntraced(function* (
  http: HttpClient.HttpClient,
  sessionID: SessionSchema.ID,
  { url, headers }: SessionModelTransport.Handshake,
  previousMode?: "full" | "incremental",
) {
  if (headers["x-bili-plugin"] !== "opencode" || headers["x-bili-plugin-conversation"] !== sessionID)
    return { url, headers }
  const proxy = URL.parse(url)
  if (
    !proxy ||
    !["ws:", "wss:"].includes(proxy.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(proxy.hostname) ||
    !/^\/bili\/responses\/https?:\/\/.+\/responses$/.test(proxy.pathname)
  )
    return { url, headers }

  if (!(yield* unfolded(http, proxy, sessionID, "plugin"))) return { url, headers }

  const plain = { ...headers }
  for (const key of Object.keys(plain)) {
    if (key === "x-bili-plugin" || key.startsWith("x-bili-plugin-") || key === "x-bili-msg-ids") delete plain[key]
  }
  // Bili remembers plugin mode per conversation. Isolate the proxy transcript while
  // preserving the provider's session-id (which can be the parent's cache affinity).
  // Keep the original suffix so existing proxy histories survive model changes and upgrades.
  const id = `${sessionID}-astra-delta`
  plain["x-opencode-session-id"] = id
  if (!plain["session-id"]?.trim()) plain["session-id"] = sessionID
  return {
    url: url.replace("/bili/responses/", "/bili/"),
    headers: plain,
    allowContinuation: previousMode === "full" && (yield* unfolded(http, proxy, id, "proxy")),
  }
})

// Bili 0.1.219 matches only the last acknowledged id. Bind each id to its
// entire wire prefix so edits, branches and repeated tool results cannot
// append to a different history. One host message may lower to many items.
const envelopeKeys = new Set([
  "input",
  "instructions",
  "model",
  "stream",
  "temperature",
  "top_p",
  "top_logprobs",
  "max_output_tokens",
  "text",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "reasoning",
  "metadata",
  "prompt_cache_key",
  "session_id",
  "user",
  "truncation",
  "store",
  "include",
  "safety_identifier",
])

const record = Schema.is(Schema.Record(Schema.String, Schema.Unknown))

export function envelope(body: unknown) {
  if (!record(body) || !Array.isArray(body.input)) return
  if (Object.keys(body).some((key) => !envelopeKeys.has(key) && body[key] !== undefined)) return
  // The Responses bridge hoists the leading developer message into the
  // system section. The older envelope expects that section in instructions.
  const head = body.input[0]
  const hoist =
    head?.role === "developer" &&
    head.type === "message" &&
    typeof head.content === "string" &&
    head.content.length > 0 &&
    body.instructions === undefined
  const input = hoist ? body.input.slice(1) : body.input
  if (!input.length || input.length > 4096) return
  const messages: { id: string; role?: string }[] = []
  const hash = createHash("sha256")
  for (const item of input) {
    if (!item || typeof item !== "object") return
    // The v1 envelope cannot round-trip developer updates or opaque items.
    if (
      item.role !== "user" &&
      item.role !== "assistant" &&
      item.type !== "function_call" &&
      item.type !== "function_call_output"
    )
      return
    hash.update(JSON.stringify(item)).update("\n")
    messages.push({ id: "msg_" + hash.copy().digest("hex").slice(0, 32), role: item.role })
  }
  return { messages, text: hoist ? JSON.stringify({ ...body, instructions: head.content, input }) : undefined }
}
