import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Flag } from "@opencode/core/flag"
import { Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

/** Requests the flags of a fresh location, written with `project` as its opencode.json, on a server of `channel`. */
const request = (input: { channel: "dev" | "latest"; overrides?: string; project?: object }) =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-flag-endpoint-")))
    const global = path.join(tmp.path, "global")
    const project = path.join(tmp.path, "project")
    yield* Effect.promise(() => fs.mkdir(global))
    yield* Effect.promise(() => fs.mkdir(project))
    if (input.project)
      yield* Effect.promise(() => Bun.write(path.join(project, "opencode.json"), JSON.stringify(input.project)))
    const handler = yield* ServerFetch.make({
      app: { channel: input.channel, version: "test" },
      database: { path: ":memory:" },
      config: { directory: global, claude: false },
      fs: { filewatcher: false },
      models: { fetch: false },
    }).pipe(Effect.provideService(Flag.Overrides, input.overrides))
    const url = new URL("/api/experimental/flag", "http://opencode.local")
    url.searchParams.set("location[directory]", project)
    const response = yield* Effect.promise(() => handler(new Request(url)))
    return { status: response.status, body: yield* Effect.promise(() => response.json()), project }
  })

it.live("reports full_codemode and web_settings on by default in dev builds", () =>
  Effect.gen(function* () {
    const result = yield* request({ channel: "dev" })
    expect(result.status).toBe(200)
    expect(result.body).toEqual({
      location: expect.objectContaining({ directory: result.project }),
      data: {
        full_codemode: true,
        web_settings: true,
        mcp_apps: true,
        env_secrets: false,
        sidebar_multi_select: true,
        go_notices: true,
        codex2scode: false,
        execution_proxy: false,
        action_memory: false,
        catalog_discovery: true,
        marketplace: true,
        nsfw_filter: false,
        model_masking: false,
        model_fallback: false,
        service_watchdog: true,
      },
    })
  }),
)

it.live("reports full_codemode off and web_settings on by default in releases", () =>
  Effect.gen(function* () {
    const result = yield* request({ channel: "latest" })
    expect(result.body.data).toEqual({
      full_codemode: false,
      web_settings: true,
      mcp_apps: false,
      env_secrets: false,
      sidebar_multi_select: true,
      go_notices: false,
      codex2scode: false,
      execution_proxy: false,
      action_memory: false,
      catalog_discovery: true,
      marketplace: false,
      nsfw_filter: false,
      model_masking: false,
      model_fallback: false,
      service_watchdog: true,
    })
  }),
)

it.live("follows the project's opencode.json", () =>
  Effect.gen(function* () {
    const on = yield* request({
      channel: "latest",
      project: {
        experimental: { nsfw_filter: true, model_masking: true, model_fallback: true, full_codemode: true, web_settings: true, codex2scode: true, execution_proxy: true, action_memory: true, catalog_discovery: true, service_watchdog: true },
      },
    })
    const off = yield* request({
      channel: "dev",
      project: { experimental: { full_codemode: false, web_settings: false, service_watchdog: false } },
    })
    expect(on.body.data).toEqual({
      full_codemode: true,
      web_settings: true,
      mcp_apps: false,
      env_secrets: false,
      sidebar_multi_select: true,
      go_notices: false,
      codex2scode: true,
      execution_proxy: true,
      action_memory: true,
      catalog_discovery: true,
      marketplace: false,
      nsfw_filter: true,
      model_masking: true,
      model_fallback: true,
      service_watchdog: true,
    })
    expect(off.body.data).toEqual({
      full_codemode: false,
      web_settings: false,
      mcp_apps: true,
      env_secrets: false,
      sidebar_multi_select: true,
      go_notices: true,
      codex2scode: false,
      execution_proxy: false,
      action_memory: false,
      catalog_discovery: true,
      marketplace: true,
      nsfw_filter: false,
      model_masking: false,
      model_fallback: false,
      service_watchdog: false,
    })
  }),
)

it.live("lets OPENCODE_FLAGS override config", () =>
  Effect.gen(function* () {
    const on = yield* request({
      channel: "latest",
      overrides: "full_codemode,service_watchdog",
      project: { experimental: { full_codemode: false, service_watchdog: false } },
    })
    const off = yield* request({
      channel: "dev",
      overrides: "-full_codemode,-service_watchdog",
      project: { experimental: { service_watchdog: true } },
    })
    expect(on.body.data).toEqual({
      full_codemode: true,
      web_settings: true,
      mcp_apps: false,
      env_secrets: false,
      sidebar_multi_select: true,
      go_notices: false,
      codex2scode: false,
      execution_proxy: false,
      action_memory: false,
      catalog_discovery: true,
      marketplace: false,
      nsfw_filter: false,
      model_masking: false,
      model_fallback: false,
      service_watchdog: true,
    })
    expect(off.body.data).toEqual({
      full_codemode: false,
      web_settings: true,
      mcp_apps: true,
      env_secrets: false,
      sidebar_multi_select: true,
      go_notices: true,
      codex2scode: false,
      execution_proxy: false,
      action_memory: false,
      catalog_discovery: true,
      marketplace: true,
      nsfw_filter: false,
      model_masking: false,
      model_fallback: false,
      service_watchdog: false,
    })
  }),
)

it.live("only reports allowlisted flags", () =>
  Effect.gen(function* () {
    const result = yield* request({ channel: "dev", overrides: "all" })
    expect(Object.keys(result.body.data)).toEqual([
      "full_codemode",
      "web_settings",
      "mcp_apps",
      "env_secrets",
      "sidebar_multi_select",
      "go_notices",
      "codex2scode",
      "execution_proxy",
      "action_memory",
      "catalog_discovery",
      "marketplace",
      "nsfw_filter",
      "model_masking",
      "model_fallback",
      "service_watchdog",
    ])
  }),
)
