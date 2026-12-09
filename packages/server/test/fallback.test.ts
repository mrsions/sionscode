import path from "node:path"
import { expect } from "bun:test"
import { FallbackSettings } from "@opencode/core/fallback-settings"
import { Flag } from "@opencode/core/flag"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live("serves fallback settings without disclosing either key and retains the last complete benchmark snapshot", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-fallback-")))
    const keys: Array<string | null> = []
    let reject = false
    const outbound = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(String(input))
        expect(url.origin + url.pathname).toBe("https://artificialanalysis.ai/api/v2/language/models/free")
        keys.push(new Headers(init?.headers).get("x-api-key"))
        if (reject) return new Response("private upstream response", { status: 401 })
        const more = url.searchParams.get("page") === "1"
        return Response.json({
          pagination: { has_more: more },
          data: [
            more
              ? {
                  slug: "alpha",
                  evaluations: { artificial_analysis_intelligence_index: 80 },
                  pricing: { price_1m_input_tokens: 0, price_1m_output_tokens: 4 },
                }
              : { slug: "beta", evaluations: null, pricing: null },
          ],
        })
      },
      { preconnect: fetch.preconnect },
    )
    const handler = yield* ServerFetch.make({
      database: { path: ":memory:" },
      config: { directory: path.join(tmp.path, "global"), claude: false },
      fs: { filewatcher: false },
      models: { fetch: false },
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, outbound),
      Effect.provideService(FallbackSettings.EnvironmentKey, "environment-fixture"),
      Effect.provideService(Flag.Overrides, "model_fallback"),
    )
    const request = (endpoint: string, method: string, body?: object, status = 200) =>
      Effect.promise(async () => {
        const url = new URL(`/api/experimental/fallback/${endpoint}`, "http://opencode.local")
        url.searchParams.set("location[directory]", tmp.path)
        const response = await handler(
          new Request(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        )
        const text = await response.text()
        expect(response.status).toBe(status)
        expect(text).not.toContain("settings-fixture")
        expect(text).not.toContain("environment-fixture")
        expect(text).not.toContain("private upstream response")
        return JSON.parse(text).data
      })
    const initial = yield* request("configure", "PATCH", {
      accounts: { integrationID: "openai", ids: ["credential:b", "credential:a"] },
    })
    expect(initial.keySource).toBe("environment")
    const saved = yield* request("configure", "PATCH", {
      apiKey: "settings-fixture",
      order: { preset: "custom", models: ["p/b", "p/a"] },
    })
    expect(saved.keySource).toBe("settings")
    const fresh = yield* request("refresh", "POST", {})
    expect(keys).toEqual(["settings-fixture", "settings-fixture"])
    expect(fresh.benchmarks).toEqual({ alpha: { score: 80, price: 1 }, beta: {} })
    expect(fresh.updatedAt).toBeNumber()
    reject = true
    yield* request("configure", "PATCH", { apiKey: "" })
    const last = yield* request("refresh", "POST", {})
    expect(last).toMatchObject({
      keySource: "environment",
      benchmarks: fresh.benchmarks,
      updatedAt: fresh.updatedAt,
      error: "Artificial Analysis: HTTP 401",
      accounts: initial.accounts,
      order: saved.order,
    })
    expect(keys.at(-1)).toBe("environment-fixture")
    expect(yield* request("settings", "GET")).toEqual(last)
    const group = { type: "group", id: "group:alpha", name: "Alpha", members: ["mirror/a", "p/a"] }
    const grouped = yield* request("configure", "PATCH", { edit: group })
    expect(grouped.layout.groups).toEqual({ "group:alpha": { name: "Alpha", members: group.members } })
    yield* request("configure", "PATCH", { edit: { ...group, id: "group:other" } }, 400)
    yield* request("configure", "PATCH", { edit: { ...group, members: ["p/a", "p/a"] } }, 400)
    const renamed = yield* request("configure", "PATCH", {
      edit: { type: "rename", id: group.id, name: "Mirror pool" },
    })
    expect(renamed.layout.groups[group.id].name).toBe("Mirror pool")
    const removed = yield* request("configure", "PATCH", { edit: { type: "remove", id: group.id } })
    expect(removed.layout.groups).toEqual({})
    expect(removed.layout.excluded).toEqual(group.members)
    const restored = yield* request("configure", "PATCH", { edit: { type: "restore", id: "p/a" } })
    expect(restored.layout.excluded).toEqual(["mirror/a"])
    expect(restored.order).toEqual(saved.order)
    expect((yield* request("settings", "GET")).layout).toEqual(restored.layout)
    expect(yield* request("usage/unknown", "GET")).toEqual({ status: "unsupported", windows: [] })
  }),
)
