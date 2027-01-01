import path from "node:path"
import { expect } from "bun:test"
import { ModelMasking } from "@opencode/schema/model-masking"
import { Settings } from "@opencode/schema/settings"
import { Context, Effect, Schema } from "effect"
import { OpenCode } from "@opencode/client"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/schema/session"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { FetchHttpClient } from "effect/http"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

it.live("enables masking on a running server, hides saved patterns and restores a real provider stream", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-masking-")))
    const directory = path.join(tmp.path, "global")
    const secret = "private-fixture-123"
    const provider = {
      package: "@opencode/ai/providers/openai/chat",
      settings: { apiKey: secret, baseURL: "https://provider.example/v1" },
      models: { chat: {} },
    }
    yield* Effect.promise(() =>
      Bun.write(path.join(directory, "globalconfig.json"), JSON.stringify({ providers: { custom: provider } })),
    )
    const sent: string[] = []
    const outbound = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init)
        expect(request.url).toBe("https://provider.example/v1/chat/completions")
        expect(request.headers.get("authorization")).toBe(`Bearer ${secret}`)
        sent.push(await request.text())
        const chunk = {
          id: "completion",
          object: "chat.completion.chunk",
          created: 1,
          model: "chat",
          choices: [{ index: 0, delta: { content: "Use SecretKey-37" }, finish_reason: "stop" }],
        }
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        })
      },
      { preconnect: fetch.preconnect },
    )
    const server = yield* serveRoutes({
      database: { path: ":memory:" },
      config: { directory, claude: false },
      fs: { filewatcher: false },
      models: { fetch: false },
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, outbound))
    const call = (endpoint: string, method = "GET", body?: object, status = 200) =>
      Effect.promise(async () => {
        const url = new URL(`/api/experimental/${endpoint}`, "http://opencode.local")
        if (endpoint.startsWith("masking/")) url.searchParams.set("location[directory]", tmp.path)
        const response = await server.fetch(url, {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
        const text = await response.text()
        if (endpoint.startsWith("masking/")) expect(text).not.toContain(secret)
        expect(response.status, `${endpoint}: ${text}`).toBe(status)
        return JSON.parse(text)
      })
    const labs = "settings/labs"
    const initial = Schema.decodeUnknownSync(Settings.Labs)(yield* call(labs))
    expect(initial.switches.find((s) => s.key === "model_masking")).toMatchObject({ enabled: false, writable: true })
    yield* call("masking/settings", "GET", undefined, 503)
    const enabled = Schema.decodeUnknownSync(Settings.Labs)(
      yield* call(labs, "PATCH", { revision: initial.revision, key: "model_masking", enabled: true }),
    )
    const rule: ModelMasking.Rule = {
      id: "one",
      name: "access",
      mode: "literal",
      replacement: "SecretKey-37",
      enabled: true,
      ignoreCase: false,
    }
    const edit = { revision: 0, rules: [{ ...rule, pattern: secret }] }
    expect((yield* call("masking/configure", "PATCH", edit)).data).toEqual({ revision: 1, rules: [rule] })
    const saved = Schema.decodeUnknownSync(ModelMasking.Settings)((yield* call("masking/settings")).data)
    expect((yield* call("masking/configure", "PATCH", edit, 400)).message).toBe("conflict")
    const invalid = { revision: 1, rules: [{ ...rule, mode: "regex", pattern: secret + "(" }] }
    expect((yield* call("masking/configure", "PATCH", invalid, 400)).message).toBe("pattern")
    const draft = { ...saved, sample: secret, rules: [{ ...rule, replacement: "Temporary" }] }
    expect((yield* call("masking/preview", "POST", draft)).data).toEqual({ masked: "Temporary" })
    const numbered = { ...rule, numbered: true, replacement: "walk" }
    const preview = { ...saved, rules: [numbered], sample: "walk " + secret + " walk_1" }
    expect((yield* call("masking/preview", "POST", preview)).data).toEqual({ masked: "walk walk_2 walk_1" })
    expect((yield* call("masking/settings")).data).toEqual(saved)
    expect(sent).toHaveLength(0)
    yield* server.pluginsLoaded(directory)
    const generate = { model: { providerID: "custom", id: "chat" }, prompt: "Use " + secret }
    expect((yield* call("generate/text", "POST", generate)).data.text).toBe("Use " + secret)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain("Use SecretKey-37")
    expect(sent[0]).not.toContain(secret)
    yield* call("masking/configure", "PATCH", { ...saved, rules: [numbered] })
    const legacy = { revision: 2, rules: [{ ...rule, replacement: "walk" }] }
    expect((yield* call("masking/configure", "PATCH", legacy)).data.rules).toEqual([numbered])
    const off = Schema.decodeUnknownSync(Settings.Labs)(
      yield* call(labs, "PATCH", { revision: enabled.revision, key: "model_masking", enabled: false }),
    )
    expect((yield* call("generate/text", "POST", generate)).data.text).toBe("Use SecretKey-37")
    expect(sent[1]).toContain("Use " + secret)
    const endpoint = "masking/filter"
    yield* call(endpoint, "GET", undefined, 503)
    const on = Schema.decodeUnknownSync(Settings.Labs)(
      yield* call(labs, "PATCH", { revision: off.revision, key: "nsfw_filter", enabled: true }),
    )
    const defaults = Schema.decodeUnknownSync(ModelMasking.Filter)((yield* call(endpoint)).data)
    expect(defaults).toMatchObject({
      revision: 0,
      requests: true,
      replies: true,
      wholeBlock: false,
      numbered: false,
      secretAliases: true,
      mosaicImages: false,
      mosaicVideos: false,
      mosaicAll: false,
      replacement: "***",
    })
    expect(defaults.dictionary.split("\n")).toHaveLength(475)
    yield* call("generate/text", "POST", { ...generate, prompt: "test xxx" })
    expect(sent[2]).toMatch(/test secret_[A-Za-z0-9]{8}/)
    expect(sent[2]).not.toContain("test xxx")
    const config = { ...defaults, dictionary: "Use => Try" }
    expect((yield* call(endpoint, "PATCH", { ...config, dictionary: "Use\nUSE" }, 400)).message).toBe("duplicate")
    expect((yield* call(endpoint, "PATCH", config)).data).toEqual({ ...config, revision: 1 })
    expect((yield* call(endpoint, "PATCH", config, 400)).message).toBe("conflict")
    expect((yield* call("generate/text", "POST", generate)).data.text).toBe("Try SecretKey-37")
    expect(sent[3]).toContain("Try " + secret)
    yield* call(endpoint, "PATCH", { ...config, requests: false, wholeBlock: true, revision: 1 })
    expect((yield* call("generate/text", "POST", generate)).data.text).toBe("***")
    expect(sent[4]).toContain("Use " + secret)
    const visuals = { mosaicImages: true, mosaicVideos: true, mosaicAll: true }
    const only = { requests: false, replies: false, wholeBlock: false, replacement: "***", dictionary: "" }
    yield* call(endpoint, "PATCH", { ...visuals, ...only, numbered: true, secretAliases: false, revision: 2 })
    expect((yield* call(endpoint)).data).toMatchObject({ ...visuals, ...only, revision: 3 })
    // A text-only client omits the media and numbering settings.
    yield* call(endpoint, "PATCH", { ...only, revision: 3, requests: true, dictionary: "test" })
    expect((yield* call(endpoint)).data).toMatchObject({
      ...visuals,
      numbered: true,
      secretAliases: false,
      revision: 4,
    })
    yield* call(endpoint, "PATCH", { ...config, numbered: true, revision: 4 })
    yield* call("generate/text", "POST", { ...generate, prompt: "Use Try Try_1" })
    expect(sent[5]).toContain("Try_2 Try Try_1")
    yield* call(endpoint, "PATCH", { ...defaults, revision: 5, secretAliases: false })
    yield* call("generate/text", "POST", { ...generate, prompt: "test xxx" })
    expect(sent[6]).toContain("test ***")
    yield* call(labs, "PATCH", { revision: on.revision, key: "nsfw_filter", enabled: false })
    yield* call(endpoint, "GET", undefined, 503)
    expect((yield* call("generate/text", "POST", generate)).data.text).toBe("Use SecretKey-37")
  }),
)

it.live("substitutes live and reloaded tool text only for display clients, keeping executable data intact", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-tool-display-")))
    const directory = path.join(tmp.path, "global")
    yield* Effect.promise(() =>
      Bun.write(path.join(directory, "globalconfig.json"), JSON.stringify({ experimental: { nsfw_filter: true } })),
    )
    const server = yield* serveRoutes({
      database: { path: ":memory:" },
      config: { directory, claude: false },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const client = (toolDisplay: boolean) =>
      OpenCode.make({
        baseUrl: "http://opencode.local",
        toolDisplay,
        fetch: Object.assign(
          (input: string | URL | Request, init?: RequestInit) => server.handler(new Request(input, init)),
          {
            preconnect: fetch.preconnect,
          },
        ),
      })
    const ui = client(true)
    const sdk = client(false)
    const config = {
      revision: 0,
      replies: true,
      requests: false,
      wholeBlock: false,
      dictionary: "red => blue\n12 => twelve",
      replacement: "***",
    }
    yield* Effect.promise(() => ui.experimental.masking.configureFilter(config))
    const sessionID = Session.ID.make((yield* Effect.promise(() => sdk.session.create())).id)
    const assistantMessageID = SessionMessage.ID.create()
    const bus = Context.get(server.context, Bus.Service)
    const connection = (api: typeof ui) => {
      const stream = api.event
        .subscribe({ types: ["session.tool.input.ended", "session.tool.called", "session.tool.success"] })
        [Symbol.asyncIterator]()
      return {
        read: Effect.promise(async () => (await stream.next()).value),
        close: Effect.promise(async () => {
          await stream.return?.()
        }),
      }
    }
    const display = connection(ui)
    const original = connection(sdk)
    yield* Effect.addFinalizer(() => Effect.all([display.close, original.close], { discard: true }))
    expect((yield* display.read).type).toBe("server.connected")
    expect((yield* original.read).type).toBe("server.connected")
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.ID.make("build"),
      model: { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") },
      started: 1,
    })
    const call = { sessionID, assistantMessageID, id: "red" }
    yield* bus.publish(SessionEvent.Tool.Input.Started, { ...call, name: "run" })
    const input = { command: "read red.txt", nested: ["red", 12], red: ["12", "line\nred"] }
    const shown = { command: "read blue.txt", nested: ["blue", 12], red: ["twelve", "line\nblue"] }
    const text = JSON.stringify(input)
    const key = { sessionID, messageID: assistantMessageID }
    const message = (api: typeof ui) => Effect.promise(() => api.session.message.get(key))
    yield* bus.publish(SessionEvent.Tool.Input.Ended, { ...call, text })
    expect(yield* display.read).toMatchObject({
      type: "session.tool.input.ended",
      data: { id: "red", text: JSON.stringify(shown) },
    })
    expect(yield* original.read).toMatchObject({ data: { text } })
    expect(yield* message(ui)).toMatchObject({ content: [{ state: { input: JSON.stringify(shown) } }] })
    expect(yield* message(sdk)).toMatchObject({ content: [{ state: { input: text } }] })
    yield* bus.publish(SessionEvent.Tool.Called, { ...call, input, executed: false })
    expect(yield* display.read).toMatchObject({ type: "session.tool.called", data: { id: "red", input: shown } })
    expect(yield* original.read).toMatchObject({ data: { input } })
    const result = (text: string) => ({
      content: [{ type: "text" as const, text }] as const,
      metadata: { output: text, sessionID: "red" },
    })
    yield* bus.publish(SessionEvent.Tool.Success, { ...call, ...result("red"), executed: false })
    expect(yield* display.read).toMatchObject({ type: "session.tool.success", data: result("blue") })
    expect(yield* original.read).toMatchObject({ data: result("red") })
    const before = { content: [{ state: { input, ...result("red") } }] }
    const after = { content: [{ state: { input: shown, ...result("blue") } }] }
    expect(yield* message(ui)).toMatchObject(after)
    expect(yield* message(sdk)).toMatchObject(before)
    expect(yield* Effect.promise(() => ui.session.message.get(key, { toolDisplay: false }))).toMatchObject(before)
    expect(
      (yield* Effect.promise(() => ui.message.list({ sessionID }))).data.find((item) => item.id === assistantMessageID),
    ).toMatchObject(after)
    yield* Effect.promise(() =>
      ui.experimental.masking.configureFilter({ ...config, revision: 1, requests: true, replies: false }),
    )
    expect(yield* message(ui)).toMatchObject(before)
  }),
)
