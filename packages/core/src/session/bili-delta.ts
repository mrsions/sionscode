export * as BiliDelta from "./bili-delta.js"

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
