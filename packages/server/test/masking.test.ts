import path from "node:path"
import { expect } from "bun:test"
import { ModelMasking } from "@opencode/schema/model-masking"
import { Settings } from "@opencode/schema/settings"
import { Effect, Schema } from "effect"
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
    expect((yield* call("masking/settings")).data).toEqual(saved)
    expect(sent).toHaveLength(0)
    yield* server.pluginsLoaded(directory)
    const generate = { model: { providerID: "custom", id: "chat" }, prompt: "Use " + secret }
    expect((yield* call("generate/text", "POST", generate)).data.text).toBe("Use " + secret)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain("Use SecretKey-37")
    expect(sent[0]).not.toContain(secret)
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
      mosaicImages: false,
      mosaicVideos: false,
      mosaicAll: false,
      replacement: "***",
    })
    expect(defaults.dictionary.split("\n")).toHaveLength(475)
    yield* call("generate/text", "POST", { ...generate, prompt: "test xxx" })
    expect(sent[2]).toContain("test ***")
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
    yield* call(endpoint, "PATCH", { ...visuals, ...only, revision: 2 })
    expect((yield* call(endpoint)).data).toMatchObject({ ...visuals, ...only, revision: 3 })
    // A text-only client omits all three media fields.
    yield* call(endpoint, "PATCH", { ...only, revision: 3, requests: true, dictionary: "test" })
    expect((yield* call(endpoint)).data).toMatchObject({ ...visuals, revision: 4 })
    yield* call(labs, "PATCH", { revision: on.revision, key: "nsfw_filter", enabled: false })
    yield* call(endpoint, "GET", undefined, 503)
    expect((yield* call("generate/text", "POST", generate)).data.text).toBe("Use SecretKey-37")
  }),
)
