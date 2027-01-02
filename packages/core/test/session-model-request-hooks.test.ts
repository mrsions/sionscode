import { describe, expect } from "bun:test"
import {
  AI,
  ai,
  AssistantMessage,
  LanguageModel,
  Message,
  ReasoningPart,
  SystemPart,
  TextPart,
  ToolDefinition,
} from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { Azure } from "@opencode/ai/providers/azure"
import { OpenAI } from "@opencode/ai/providers/openai"
import { XAI } from "@opencode/ai/providers/xai"
import { Agent } from "@opencode/schema/agent"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import type { SessionRequestKind, SessionRequestMessage } from "@opencode/plugin/effect/session"
import { App } from "@opencode/core/app"
import { Config } from "@opencode/core/config"
import { WebSocketConstructor } from "@opencode/core/effect/websocket-constructor"
import { Location } from "@opencode/core/location"
import { ModelRetry } from "@opencode/core/model-retry"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Context, DateTime, Effect, Fiber } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import pkg from "../package.json"
import { testEffect } from "./lib/effect"
import { makeWebSocketServer } from "./lib/websocket-server"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(PluginTestLayer)

const KINDS: ReadonlyArray<SessionRequestKind> = ["primary", "compaction", "title", "generate"]

const session = Session.Info.make({
  id: Session.ID.make("ses_hook_kind"),
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
})
const model = SessionRunnerModel.resolved(
  LanguageModel.make({
    id: "gpt-5.5",
    provider: "test",
    api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1" }),
  }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 200_000, output: 32_000 },
  },
)
const transport = SessionModelTransport.Service.of({
  context: () => Context.empty(),
  close: () => Effect.void,
  closeAll: Effect.void,
})

describe("SessionModelRequest HTTP hooks", () => {
  it.effect("reports the bundled Core version only for free OpenCode requests from Sionscode", () =>
    Effect.gen(function* () {
      const app = App.make({ name: "cli", version: "0.1.32", channel: "sions" })
      const requests = yield* SessionModelRequest.Service.pipe(
        Effect.provide(SessionModelRequest.layer),
        Effect.provideService(App.Service, app),
      )
      const price = Money.USDPerMillionTokens
      const userAgent = Effect.fnUntraced(function* (provider: string, input: number) {
        const prepared = yield* requests.primary({
          session,
          agent: Agent.ID.make("build"),
          model: SessionRunnerModel.resolved(LanguageModel.make({ id: "example", provider, api: ChatCompletions }), {
            ...model,
            cost: [{ input: price.make(input), output: price.zero, cache: { read: price.zero, write: price.zero } }],
          }),
          system: [],
          messages: [],
        })
        return prepared.request.http?.headers?.["User-Agent"]
      })
      expect(yield* userAgent("opencode", 0)).toBe(`opencode/sions/${pkg.version}/cli sionscode/0.1.32`)
      expect(yield* userAgent("opencode", 1)).toBe("opencode/sions/0.1.32/cli")
      expect(yield* userAgent("opencode-go", 0)).toBe("opencode/sions/0.1.32/cli")
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("passes declared freeform formats through for the AI package to match against the model", () =>
    Effect.gen(function* () {
      const inputSchema = { type: "object", properties: { value: { type: "string" } }, required: ["value"] }
      const formats = [
        { type: "text" },
        { type: "regex", pattern: "[0-9]+" },
        { type: "lark", grammar: 'start: "x"' },
      ] as const
      const tools = {
        definitions: formats.map(
          (freeform) => new ToolDefinition({ name: freeform.type, description: "", inputSchema, freeform }),
        ),
        execute: () => Effect.die("unused tool execution"),
      }
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const cases: Array<typeof model.capabilities.freeform> = [undefined, [], ["text", "lark"], ["regex"]]
      for (const supported of cases) {
        const prepared = yield* requests.primary({
          session,
          agent: Agent.ID.make("build"),
          model: { ...model, capabilities: { ...model.capabilities, freeform: supported } },
          system: [],
          messages: [],
          tools,
        })
        expect(
          prepared.request.tools.map((tool) => tool.type === "tool" && [tool.name, tool.inputSchema, tool.freeform]),
        ).toEqual(formats.map((format) => [format.type, inputSchema, format]))
      }
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("tags every Session request kind on http.request and http.response", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: Array<{ hook: string; kind: SessionRequestKind; agent: Agent.ID }> = []
      yield* hooks.register("session", "http.request", (event) =>
        Effect.sync(() => {
          seen.push({ hook: "request", kind: event.kind, agent: event.agent })
        }),
      )
      yield* hooks.register("session", "http.response", (event) =>
        Effect.sync(() => {
          seen.push({ hook: "response", kind: event.kind, agent: event.agent })
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))

      for (const kind of KINDS) {
        const prepared = yield* requests[kind]({
          session,
          agent: Agent.ID.make("build"),
          model,
          system: [],
          messages: [],
        })
        const http = prepared.options.http
        if (!http) throw new Error(`Expected HTTP middleware for ${kind}`)
        yield* http(HttpClientRequest.post("https://example.test/v1/chat/completions"), (request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }))),
        )
      }

      expect(seen).toEqual(
        KINDS.flatMap((kind) => [
          { hook: "request", kind, agent: Agent.ID.make("build") },
          { hook: "response", kind, agent: Agent.ID.make("build") },
        ]),
      )
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("sends a kept request's original body and a replaced request's new body", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      let replace = false
      yield* hooks.register("session", "http.request", (event) =>
        Effect.sync(() => {
          if (replace) {
            event.request = new Request(event.request.url, { method: "POST", body: '{"replaced":true}' })
            return
          }
          event.request.headers.set("x-plugin", "kept")
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model,
        system: [],
        messages: [],
      })
      const http = prepared.options.http
      if (!http) throw new Error("Expected HTTP middleware")
      const original = HttpClientRequest.post("https://example.test/v1/chat/completions").pipe(
        HttpClientRequest.bodyText('{"messages":[]}', "application/json"),
      )
      const send = () => {
        const sent: HttpClientRequest.HttpClientRequest[] = []
        return http(original, (request) =>
          Effect.sync(() => {
            sent.push(request)
            return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }))
          }),
        ).pipe(Effect.map(() => sent[0]!))
      }

      const kept = yield* send()
      expect(kept.body).toBe(original.body)
      expect(kept.headers["x-plugin"]).toBe("kept")

      replace = true
      const replaced = yield* send()
      expect(replaced.body._tag).toBe("Uint8Array")
      if (replaced.body._tag !== "Uint8Array") return
      expect(new TextDecoder().decode(replaced.body.body)).toBe('{"replaced":true}')
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("answers a request with a response an http.request hook supplies, without sending it", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: string[] = []
      yield* hooks.register("session", "http.request", (event) =>
        Effect.sync(() => {
          seen.push(`request:${"response" in event}`)
          event.response = Response.json({ error: { message: "answered by plugin" } }, { status: 403 })
        }),
      )
      yield* hooks.register("session", "http.response", (event) =>
        Effect.sync(() => void seen.push(`response:${event.response.status}`)),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model,
        system: [],
        messages: [],
      })
      const http = prepared.options.http
      if (!http) throw new Error("Expected HTTP middleware")
      let sent = 0
      const response = yield* http(HttpClientRequest.post("https://example.test/v1/chat/completions"), (request) =>
        Effect.sync(() => {
          sent += 1
          return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }))
        }),
      )

      expect(sent).toBe(0)
      expect(response.status).toBe(403)
      expect(yield* response.json).toEqual({ error: { message: "answered by plugin" } })
      expect(seen).toEqual(["request:true", "response:403"])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("offers pre-encoding Responses JSON and prefix-stable IDs to HTTP plugins only when enabled", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const config = yield* Config.Test
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const seen: string[][] = []
      const encoded: (string | null)[] = []
      const sent: string[] = []
      yield* hooks.register("session", "http.request", (event) =>
        Effect.promise(async () => {
          encoded.push(event.request.headers.get("content-encoding"))
          if (!event.messages) {
            event.request = new Request("https://proxy.test/responses", event.request)
            return
          }
          const body = JSON.parse(await event.request.clone().text())
          expect(body.instructions).toBe("System")
          seen.push(event.messages.map((message) => message.id))
          event.request = new Request(event.request, { body: JSON.stringify(body.input.at(-1)) })
        }),
      )
      const call = Effect.fnUntraced(function* (enabled: boolean, messages: Message[]) {
        const experimental = new ConfigExperimental.Info({ astra_bili_delta: enabled })
        yield* config.setEntries([new Document({ type: "document", info: new Info({ experimental }) })])
        const prepared = yield* requests.primary({
          session,
          agent: Agent.ID.make("build"),
          model: SessionRunnerModel.resolved(OpenAI.model("gpt-6.3-astra", { apiKey: "fixture" }), model),
          system: [SystemPart.make("System")],
          messages,
        })
        yield* ai
          .generate({ ...prepared.request, http: { ...prepared.request.http, encoding: "zstd" } }, prepared.options)
          .pipe(
            Effect.provide(AI.layer, { local: true }),
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.gen(function* () {
                  const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie)
                  sent.push(web.headers.get("content-encoding") ?? (yield* Effect.promise(() => web.text())))
                  return HttpClientResponse.fromWeb(
                    request,
                    new Response('data: {"type":"response.completed","response":{"id":"resp_1"}}\n\n', {
                      headers: { "content-type": "text/event-stream" },
                    }),
                  )
                }),
              ),
            ),
          )
      })
      const first = Message.user("First")
      const last = Message.user("Last")
      yield* call(false, [first])
      yield* call(true, [first])
      yield* call(true, [first, last])
      yield* call(true, [Message.user("Edited"), last])
      yield* call(true, [first, Message.system("Update"), last])
      expect(encoded).toEqual(["zstd", null, null, null, null])
      expect(sent[4]).toBe("zstd")
      expect(sent[0]).toBe("zstd")
      expect(sent[2]).toContain("Last")
      expect(sent[2]).not.toContain("First")
      expect(seen[0]).toHaveLength(1)
      expect(seen[1]).toHaveLength(2)
      expect(seen[1]?.[0]).toBe(seen[0]?.[0])
      expect(seen[2]?.[1]).not.toBe(seen[1]?.[1])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("retries Bili's local refusals beyond the normal limit without sending the uncompressed request", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const unavailable =
        "bili: proxy unavailable and this request cannot be sent uncompressed — body ~7249142 tok (floor estimate 28996566B/4) exceeds the openai/gpt-6.3-astra context window (400000); upstream would reject it. Recovery is automatic (#3308); retry shortly, or start a fresh session if the local history has outgrown the window."
      const saturated =
        "bili: proxy alive but unresponsive — it accepted connections but never answered its health probe within the wait budget (event loop saturated, typically a large compression in flight); this request cannot be sent uncompressed (body ~7249142 tok (floor estimate 28996566B/4) exceeds the openai/gpt-6.3-astra context window (400000)), so it is refused locally instead of queued indefinitely. The proxy is likely to serve it once the fold finishes (#3654); retry shortly."
      let attempts = 0
      yield* hooks.register("session", "http.request", (event) =>
        Effect.promise(async () => {
          attempts++
          // Each refusal must outlast the ten ordinary retries.
          if (attempts <= 22) throw new Error(attempts % 2 ? unavailable : saturated)
          event.request = new Request("https://proxy.test/bili/https://example.test/responses", event.request)
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model: SessionRunnerModel.resolved(OpenAI.model("gpt-6.3-astra", { apiKey: "fixture" }), model),
        system: [],
        messages: [Message.user("Continue")],
      })
      const sent: string[] = []
      const run = yield* ai.generate(prepared.request, prepared.options).pipe(
        ModelRetry.retry,
        Effect.provide(AI.layer, { local: true }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            sent.push(request.url)
            const response = new Response('data: {"type":"response.completed","response":{"id":"resp_1"}}\n\n', {
              headers: { "content-type": "text/event-stream" },
            })
            return Effect.succeed(HttpClientResponse.fromWeb(request, response))
          }),
        ),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust("15 minutes")
      yield* Fiber.join(run)
      expect(attempts).toBe(23)
      expect(sent).toEqual(["https://proxy.test/bili/https://example.test/responses"])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("leaves unrelated request hook defects and post-send failures alone", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const unrelated = new Error("bili: proxy unavailable during configuration")
      const after = new Error("bili: proxy unavailable and this request cannot be sent uncompressed")
      const registration = yield* hooks.register("session", "http.request", () => Effect.die(unrelated))
      yield* hooks.register("session", "http.response", () => Effect.die(after))
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model,
        system: [],
        messages: [],
      })
      const http = prepared.options.http
      if (!http) throw new Error("Expected HTTP middleware")
      const call = http(HttpClientRequest.post("https://example.test/responses"), (request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}"))),
      ).pipe(Effect.catchDefect(Effect.succeed))
      expect(yield* call).toBe(unrelated)
      yield* registration.dispose
      expect(yield* call).toBe(after)
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("keeps hook edits to a tool schema out of later requests", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          const input = event.tools.lookup!.input as { required: string[] }
          input.required.push("extra")
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const inputSchema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] }
      const tools = {
        definitions: [new ToolDefinition({ name: "lookup", description: "Lookup", inputSchema })],
        execute: () => Effect.die("unused tool execution"),
      }

      const required = yield* Effect.forEach([1, 2], () =>
        requests.primary({ session, agent: Agent.ID.make("build"), model, system: [], messages: [], tools }).pipe(
          Effect.map((prepared) => {
            const tool = prepared.request.tools[0]
            return tool?.type === "tool" ? tool.inputSchema.required : undefined
          }),
        ),
      )

      expect(required).toEqual([
        ["id", "extra"],
        ["id", "extra"],
      ])
      expect(inputSchema.required).toEqual(["id"])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  const signed = (signature: string) => ({ test: { signature } })
  const transcript = [
    Message.assistant([ReasoningPart.make("Think", { native: signed("stored") }), TextPart.make("Answer")]),
  ]
  const sent = (signature: string) => [
    ReasoningPart.make("Think", { native: signed(signature) }),
    TextPart.make("Answer"),
  ]
  const editReasoning = (
    messages: Array<SessionRequestMessage>,
    edit: (part: Extract<SessionRequestMessage["content"][number], { type: "reasoning" }>) => object,
  ) =>
    messages.map((message) =>
      message.role === "assistant"
        ? { ...message, content: message.content.map((part) => (part.type === "reasoning" ? edit(part) : part)) }
        : message,
    ) as Array<SessionRequestMessage>

  it.effect("lets message hooks read and edit providerMetadata as before", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: unknown[] = []
      const hook = (event: { messages: Array<SessionRequestMessage> }) =>
        Effect.sync(() => {
          const [reasoning] = event.messages[0]?.content ?? []
          seen.push(reasoning?.type === "reasoning" ? reasoning.providerMetadata : undefined)
          event.messages = editReasoning(event.messages, (part) => ({ ...part, providerMetadata: signed("edited") }))
        })
      yield* hooks.register("session", "context", hook)
      yield* hooks.register("session", "compaction", hook)
      yield* hooks.register("session", "generate", hook)
      yield* hooks.register("session", "title", hook)
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))

      for (const kind of KINDS) {
        const prepared = yield* requests[kind]({
          session,
          agent: Agent.ID.make("build"),
          model,
          system: [],
          messages: transcript,
        })
        expect(prepared.request.messages[0]?.content).toEqual(sent("edited"))
      }
      expect(seen).toEqual(KINDS.map(() => signed("stored")))
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("lets message hooks set native and rebuild messages with AI constructors", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const edits = [
        (messages: Array<SessionRequestMessage>) =>
          editReasoning(messages, (part) => ({ ...part, native: signed("edited") })),
        (messages: Array<SessionRequestMessage>) =>
          messages.map((message) =>
            message.role === "assistant"
              ? new AssistantMessage({ ...message, content: [...message.content] })
              : message,
          ),
      ]
      let edit = edits[0]!
      const seen: unknown[] = []
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          event.messages = edit(event.messages)
        }),
      )
      // A later plugin still reads `providerMetadata`, whatever the earlier one did.
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          const [reasoning] = event.messages[0]?.content ?? []
          seen.push(reasoning?.type === "reasoning" ? reasoning.providerMetadata : undefined)
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const content = yield* Effect.forEach(edits, (next) => {
        edit = next
        return requests
          .primary({ session, agent: Agent.ID.make("build"), model, system: [], messages: transcript })
          .pipe(Effect.map((prepared) => prepared.request.messages[0]?.content))
      })

      expect(content).toEqual([sent("edited"), sent("stored")])
      expect(seen).toEqual([signed("edited"), signed("stored")])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.live("opts compatible Responses WebSockets into Bili delta continuation across models and providers", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const config = yield* Config.Test
      const requests = yield* SessionModelRequest.Service
      const paths: string[] = []
      const frames: Record<string, unknown>[] = []
      const probes: { url: string; auth: boolean }[] = []
      const proxyID = `${session.id}-astra-delta`
      let originalFold = false
      let status: "ready" | "folded" | "unknown" = "ready"
      const server = yield* makeWebSocketServer({
        http(request) {
          probes.push({
            url: request.url,
            auth: request.headers.has("authorization") || request.headers.has("api-key"),
          })
          if (new URL(request.url).searchParams.get("conversationId") === session.id) {
            if (!originalFold)
              return Response.json({ ok: false, error: "unknown plugin conversation" }, { status: 404 })
            return Response.json({ ok: true, sessionId: session.id, pluginAgent: "opencode", blocks: [{ id: "b0" }] })
          }
          if (status === "unknown") return new Response(null, { status: 503 })
          return Response.json({
            ok: true,
            sessionId: proxyID,
            pluginAgent: null,
            blocks: status === "folded" ? [{ id: "b1", active: true }] : [],
          })
        },
        upgrade(request) {
          const url = new URL(request.url)
          paths.push(url.pathname + url.search)
          return true
        },
        message(socket, data) {
          const send = (event: unknown) => socket.send(JSON.stringify(event))
          const frame = JSON.parse(data.toString())
          frames.push(frame)
          if (frame.previous_response_id === "resp_4") {
            send({ type: "error", status: 400, error: { code: "previous_response_not_found", message: "No anchor" } })
            return
          }
          const id = `resp_${frames.length}`
          const item = {
            type: "message",
            id: `msg_${frames.length}`,
            role: "assistant",
            content: [{ type: "output_text", text: "Hello" }],
          }
          send({ type: "response.created", response: { id } })
          send({ type: "response.output_item.added", output_index: 0, item })
          send({ type: "response.output_text.delta", item_id: item.id, delta: "Hello" })
          send({ type: "response.output_item.done", output_index: 0, item })
          send({ type: "response.completed", response: { id, output: [item] } })
        },
      })
      const upstream = "https://example.test/v1/responses?api-version=1"
      const plugin = `/bili/responses/${upstream}`
      yield* hooks.register("session", "experimental.ws.handshake", (event) =>
        Effect.sync(() => {
          event.url = new URL(plugin, server.url).href
          event.headers["session-id"] = "parent-affinity"
          event.headers["x-bili-plugin"] = "opencode"
          event.headers["x-bili-plugin-conversation"] = event.sessionID
          event.headers["x-bili-plugin-agent"] = "build"
        }),
      )
      const toggle = (enabled: boolean) => {
        const experimental = new ConfigExperimental.Info({ astra_bili_delta: enabled })
        return config.setEntries([new Document({ type: "document", info: new Info({ experimental }) })])
      }
      const settings = {
        apiKey: "fixture",
        baseURL: server.url.replace(/^ws/, "http").replace(/responses$/, ""),
      }
      const call = Effect.fnUntraced(function* (selected: LanguageModel, messages: Message[]) {
        const prepared = yield* requests.primary({
          session,
          agent: Agent.ID.make("build"),
          model: SessionRunnerModel.resolved(selected, { ...model, transport: "websocket" }),
          messages,
          system: [],
          webSocket: "session",
        })
        if (!prepared.context) throw new Error("Expected a WebSocket context")
        return yield* ai.generate(prepared.request, prepared.options).pipe(Effect.provideContext(prepared.context))
      })
      const astra = OpenAI.model("gpt-6.3-astra", settings)
      const first = Message.user("First")
      yield* call(astra, [first])
      expect(paths).toEqual([plugin])
      yield* toggle(true)
      const reply = yield* call(astra, [first])
      expect(paths[1]).toBe(`/bili/${upstream}`)
      const headers = server.state.headers.at(-1) ?? {}
      expect(headers).toMatchObject({ authorization: "Bearer fixture", "session-id": "parent-affinity" })
      expect(headers["x-opencode-session-id"]).toBe(proxyID)
      expect(Object.keys(headers).some((key) => key.startsWith("x-bili-plugin"))).toBe(false)
      const history = [first, reply.message, Message.user("Next")]
      const second = yield* call(astra, history)
      const third = [...history, second.message, Message.user("Third")]
      const refresh = yield* call(astra, third)
      expect(frames[1].previous_response_id).toBeUndefined()
      expect(frames[2]).toMatchObject({ previous_response_id: "resp_2", input: [{ role: "user" }] })
      expect(frames[2].input).toHaveLength(1)
      // Bili stores the last incoming body. A delta on top of a delta loses the original prefix.
      expect(frames[3].previous_response_id).toBeUndefined()
      expect(frames[3].input).toHaveLength(5)
      expect(server.state.opens).toBe(2)
      const fourth = [...third, refresh.message, Message.user("Fourth")]
      const rejected = yield* call(astra, fourth).pipe(Effect.flip)
      expect(rejected.reason).toMatchObject({ delivery: "rejected", recovery: "retry-full" })
      // The runner retries once before any output, using the same session.
      const retried = yield* call(astra, fourth)
      expect(frames[4].previous_response_id).toBe("resp_4")
      expect(frames[5].previous_response_id).toBeUndefined()
      expect(frames[5].input).toHaveLength(7)
      status = "folded"
      const fifth = [...fourth, retried.message, Message.user("Fifth")]
      const folded = yield* call(astra, fifth)
      expect(frames[6].input).toHaveLength(9)
      status = "unknown"
      yield* call(astra, [...fifth, folded.message, Message.user("Sixth")])
      expect(frames[7].input).toHaveLength(11)
      expect(probes.some(({ url }) => url.endsWith(`/__bili/plugin/status?conversationId=${proxyID}`))).toBe(true)
      status = "ready"
      // Each model starts with a full request, then continues from its own reply.
      for (const selected of [
        OpenAI.model("gpt-5.5", settings),
        Azure.model("custom-deployment", { apiKey: "azure-fixture", resourceName: "fixture" }),
        XAI.model("grok-4", { ...settings, native: { store: true } }),
      ]) {
        const initial = yield* call(selected, [first])
        expect(paths.at(-1)).toBe(`/bili/${upstream}`)
        expect(frames.at(-1)?.previous_response_id).toBeUndefined()
        const checkpoint = `resp_${frames.length}`
        yield* call(selected, [first, initial.message, Message.user("Next")])
        expect(frames.at(-1)).toMatchObject({ model: selected.id, previous_response_id: checkpoint })
        expect(frames.at(-1)?.input).toHaveLength(1)
      }
      expect(server.state.headers.some((headers) => headers["api-key"] === "azure-fixture")).toBe(true)
      expect(probes.some(({ auth }) => auth)).toBe(false)

      // The same xAI model in stateless mode cannot continue. Keep its plugin history.
      const before = probes.length
      yield* call(XAI.model("grok-4", settings), [first])
      expect(paths.at(-1)).toBe(plugin)
      expect(probes).toHaveLength(before)
      yield* call(OpenAI.model("gpt-6.3-astra-fast", settings), [first])
      expect(paths.at(-1)).toBe(`/bili/${upstream}`)
      yield* toggle(false)
      yield* call(astra, history)
      expect(paths.at(-1)).toBe(plugin)
      expect(server.state.headers.at(-1)?.["x-bili-plugin-conversation"]).toBe(session.id)
      // Enabling the switch must not abandon an existing plugin summary.
      originalFold = true
      status = "ready"
      yield* toggle(true)
      yield* call(astra, history)
      expect(paths.at(-1)).toBe(plugin)
    }).pipe(
      Effect.provide(SessionModelRequest.layer),
      Effect.provide(SessionModelTransport.layer),
      Effect.provide(WebSocketConstructor.layer),
      Effect.provide(AI.layer),
      Effect.provide(FetchHttpClient.layer),
    ),
  )

  it.effect("offers WebSocket alongside HTTP hooks and routes the WebSocket hooks", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: string[] = []
      yield* hooks.register("session", "http.request", () => Effect.sync(() => void seen.push("http.request")))
      yield* hooks.register("session", "experimental.ws.handshake", (event) =>
        Effect.sync(() => {
          seen.push(`handshake:${event.kind}:${event.url}`)
          event.headers.authorization = "Bearer minted"
          delete event.headers["api-key"]
        }),
      )
      yield* hooks.register("session", "experimental.ws.send", (event) =>
        Effect.sync(() => {
          seen.push(`send:${event.kind}:${event.frame}`)
          event.frame = `${event.frame}+plugin`
        }),
      )
      yield* hooks.register("session", "experimental.ws.receive", (event) =>
        Effect.sync(() => {
          seen.push(`receive:${event.kind}:${event.frame}`)
          event.frame = event.frame.toUpperCase()
        }),
      )
      let interceptor: SessionModelTransport.Interceptor | undefined
      const websocketTransport = SessionModelTransport.Service.of({
        context: (given) => {
          interceptor = given
          return Context.empty()
        },
        close: () => Effect.void,
        closeAll: Effect.void,
      })
      const requests = yield* SessionModelRequest.Service.pipe(
        Effect.provide(SessionModelRequest.layer),
        Effect.provideService(SessionModelTransport.Service, websocketTransport),
      )
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model: SessionRunnerModel.resolved(
          LanguageModel.make({
            id: "gpt-5.5",
            provider: "test",
            api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1" }),
          }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 200_000, output: 32_000 },
            transport: "websocket",
          },
        ),
        system: [],
        messages: [],
        webSocket: "session",
      })

      expect(prepared.options.http).toBeDefined()
      expect(prepared.options.webSocket).toBeDefined()
      if (!interceptor?.handshake || !interceptor.send || !interceptor.receive)
        throw new Error("Expected a full WebSocket interceptor")
      const bound = [
        yield* interceptor.handshake({ url: "wss://example.test/v1/responses", headers: { "api-key": "k" } }),
      ]
      const frames = [yield* interceptor.send("create"), yield* interceptor.receive("created")]
      expect(bound).toEqual([{ url: "wss://example.test/v1/responses", headers: { authorization: "Bearer minted" } }])
      expect(frames).toEqual(["create+plugin", "CREATED"])
      expect(seen).toEqual([
        "handshake:primary:wss://example.test/v1/responses",
        "send:primary:create",
        "receive:primary:created",
      ])
    }),
  )
})
