import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Settings } from "@opencode/schema/settings"
import { Config } from "@opencode/schema/config"
import { Mcp } from "@opencode/schema/mcp"
import { parseInline } from "@opencode/core/config"
import { Effect, Option, Schema } from "effect"
import { initRepo } from "../../core/test/fixture/git"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { serve } from "../../core/test/mcp/fixture/http"
import { it } from "../../core/test/lib/effect"
import { eventually } from "../../core/test/lib/eventually"
import { startServer } from "./fixture/server"
import { AbsolutePath } from "@opencode/schema/schema"

it.live("returns ordered config entries for the requested directory", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-endpoint-")))
    const global = path.join(tmp.path, "global")
    const project = path.join(tmp.path, "project")
    const config = path.join(project, "opencode.json")
    yield* Effect.promise(() =>
      Promise.all([fs.mkdir(global, { recursive: true }), fs.mkdir(project, { recursive: true })]),
    )
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        JSON.stringify({
          permissions: [
            { action: "shell", resource: "*", effect: "ask" },
            { action: "shell", resource: "git status", effect: "allow" },
          ],
          mcp: { servers: { docs: { type: "remote", url: "https://example.com/mcp" } } },
        }),
      ),
    )
    const server = yield* startServer(global)
    const url = new URL("/api/config", server.base)
    url.searchParams.set("location[directory]", project)
    const response = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
    const body: unknown = yield* Effect.promise(() => response.json())
    const entries = Schema.decodeUnknownSync(Schema.Array(Config.Entry))(body)

    expect(response.status).toBe(200)
    expect(Array.isArray(entries)).toBe(true)
    const document = entries.find(
      (entry): entry is Config.Document => entry.type === "document" && entry.path === config,
    )
    expect(document?.info.permissions).toEqual([
      { action: "shell", resource: "*", effect: "ask" },
      { action: "shell", resource: "git status", effect: "allow" },
    ])
    expect(document?.path).toBe(AbsolutePath.make(config))
    if (!Array.isArray(body)) throw new Error("Expected a config entry array")
    const raw = body.find((entry) => isRecord(entry) && entry["type"] === "document" && entry["path"] === config)
    if (!isRecord(raw) || !isRecord(raw["info"])) throw new Error("Expected a config document")
    expect(raw["info"]).not.toHaveProperty("default_agent")
    expect(raw["info"]).not.toHaveProperty("model")
    const mcp = raw["info"]["mcp"]
    if (!isRecord(mcp) || !isRecord(mcp["servers"]) || !isRecord(mcp["servers"]["docs"]))
      throw new Error("Expected an MCP server config")
    expect(mcp["servers"]["docs"]).not.toHaveProperty("headers")
    expect(mcp["servers"]["docs"]).not.toHaveProperty("oauth")
  }),
)

it.live("registers a server from Extensions and persists pins separately by scope, server and item kind", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-mcp-management-")))
    const global = path.join(tmp.path, "global")
    const project = path.join(tmp.path, "project")
    const file = path.join(project, "opencode.jsonc")
    const defaults = path.join(global, "globalconfig.json")
    yield* Effect.promise(async () => {
      await Promise.all([fs.mkdir(global), fs.mkdir(project)])
      await fs.writeFile(
        defaults,
        `{"experimental":{"catalog_discovery":false},"catalog":{"pinned_prompts":["base/review"]}}`,
      )
      await fs.writeFile(
        file,
        `{\n  // team configuration\n  "experimental": { "todo": false, "catalog_discovery": false },\n  "mcp": { "servers": {} }\n}\n`,
      )
    })
    const server = yield* startServer(global)
    const request = (route: string, method = "GET", body?: unknown, directory = project) =>
      Effect.promise(() => {
        const url = new URL(`/api/experimental/mcp/${route}`, server.base)
        url.searchParams.set("location[directory]", directory)
        return fetch(url, { method, headers: { ...server.headers, "content-type": "application/json" }, body: JSON.stringify(body) })
      })
    const upstream = yield* serve({ era: "modern" })
    const config = { type: "remote", url: upstream.url, disabled: true }
    const register = { scope: "project", config }
    // The Extensions button edits the block that controls this location. The next management
    // call sees the setting immediately, without waiting for another location's file watcher.
    const activate = (directory: string, scope: "global" | "project") =>
      Effect.promise(async () => {
        const url = new URL("/api/experimental/settings/labs", server.base)
        url.searchParams.set("location[directory]", directory)
        const read = await fetch(url, { headers: server.headers })
        const labs = Schema.decodeUnknownSync(Settings.Labs)(await read.json())
        expect(labs.scope).toBe(scope)
        expect(labs.switches.find((s) => s.key === "catalog_discovery")).toMatchObject({
          writable: true,
          enabled: false,
        })
        const response = await fetch(url, {
          method: "PATCH",
          headers: { ...server.headers, "content-type": "application/json" },
          body: JSON.stringify({ revision: labs.revision, key: "catalog_discovery", enabled: true }),
        })
        expect(response.status).toBe(200)
      })
    expect((yield* request("docs/register", "POST", register)).status).toBe(503)
    yield* activate(project, "project")
    expect((yield* request("docs/register", "POST", register)).status).toBe(204)
    expect((yield* request("docs/register", "POST", { ...register, config: { ...config, url: "https://different.invalid" } })).status).toBe(409)
    expect((yield* request("other/register", "POST", { ...register, config: { ...config, url: "file:///example" } })).status).toBe(400)
    const inventory = yield* request("docs/inventory")
    expect(inventory.status).toBe(200)
    expect(yield* Effect.promise(() => inventory.json())).toMatchObject({ data: [] })
    const pin = (kind: string, key: string, pinned = true) => request("docs/pin", "PATCH", { scope: "project", kind, key, pinned })
    for (const [kind, key] of [["tool", "echo"], ["resource", "docs://readme"], ["template", "docs://{path}"], ["prompt", "greet"]] as const) {
      expect((yield* pin(kind, key)).status).toBe(204)
    }
    expect((yield* pin("tool", "echo", false)).status).toBe(204)
    expect((yield* request("docs/connect", "POST")).status).toBe(204)
    // Connecting publishes tools first. The prompt catalog is refreshed asynchronously.
    const decodeInventory = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Array(Mcp.InventoryItem) }))
    const connected = yield* eventually(
      request("docs/inventory").pipe(Effect.flatMap((response) => Effect.promise(async () => {
        expect(response.status).toBe(200)
        return decodeInventory(await response.json()).data
      }))),
      (items) => items.some((item) => item.kind === "prompt"),
    )
    expect(connected).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "tool", key: "echo", pinned: false }),
      expect.objectContaining({ kind: "resource", key: "docs://readme", pinned: true }),
      expect.objectContaining({ kind: "template", key: "docs://{path}", pinned: true }),
      expect.objectContaining({ kind: "prompt", key: "greet", pinned: true }),
    ]))
    expect(upstream.seen.methods).not.toContain("resources/read")
    expect(upstream.seen.methods).not.toContain("prompts/get")
    expect(upstream.seen.calls).toEqual([])
    const text = yield* Effect.promise(() => fs.readFile(file, "utf8"))
    expect(text).toContain("// team configuration")
    const saved = Option.getOrThrow(parseInline(text)).info
    expect(saved.experimental).toMatchObject({ todo: false, catalog_discovery: true })
    expect(saved.mcp?.servers?.docs).toMatchObject(config)
    expect(saved.catalog).toMatchObject({
      pinned_tools: [], pinned_prompts: ["base/review", "docs/greet"],
      pinned_resources: ["docs/docs://readme"], pinned_templates: ["docs/docs://{path}"],
    })
    expect(yield* Effect.promise(() => fs.readFile(defaults, "utf8"))).not.toContain("docs/")
    const inherited = path.join(tmp.path, "inherits-defaults")
    yield* Effect.promise(() => fs.mkdir(inherited))
    yield* activate(inherited, "global")
    expect((yield* request("global/register", "POST", { scope: "global", config: { type: "local", command: ["mock-program", "--stdio"], disabled: true } }, inherited)).status).toBe(204)
    expect(yield* Effect.promise(() => fs.readdir(inherited))).not.toContain("opencode.jsonc")
    expect(yield* Effect.promise(() => fs.readFile(defaults, "utf8"))).toContain("mock-program")
  }),
)

it.live("updates the global shell without replacing unrelated JSONC", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-shells-")))
    const global = path.join(tmp.path, "global")
    const config = path.join(global, "globalconfig.json")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        `{
  // keep this comment
  "model": "provider/model",
  "shell": "bash"
}
`,
      ),
    )
    const server = yield* startServer(global)
    const response = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ shell: "/bin/zsh" }),
      }),
    )

    expect(response.status).toBe(204)
    const text = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    expect(text).toContain("// keep this comment")
    expect(text).toContain('"model": "provider/model"')
    expect(text).toContain('"shell": "/bin/zsh"')

    const shells = yield* Effect.promise(() =>
      fetch(new URL("/api/config/shell", server.base), { headers: server.headers }),
    )
    expect(shells.status).toBe(200)
    expect(Array.isArray(yield* Effect.promise(() => shells.json()))).toBe(true)
  }),
)

it.live("sets and clears the global mcp_apps flag without replacing unrelated JSONC", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-mcp-apps-")))
    const global = path.join(tmp.path, "global")
    const config = path.join(global, "globalconfig.json")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        `{
  // keep this comment
  "experimental": { "subagent_depth": 2 }
}
`,
      ),
    )
    const server = yield* startServer(global)
    const patch = (mcp_apps: boolean | null) =>
      Effect.promise(() =>
        fetch(new URL("/api/experimental/config", server.base), {
          method: "PATCH",
          headers: { ...server.headers, "content-type": "application/json" },
          body: JSON.stringify({ experimental: { mcp_apps } }),
        }),
      )

    expect((yield* patch(true)).status).toBe(204)
    expect(yield* Effect.promise(() => fs.readFile(config, "utf8"))).toContain("// keep this comment")
    expect((yield* readConfigDoc(server, config))?.info.experimental).toMatchObject({ subagent_depth: 2, mcp_apps: true })

    expect((yield* patch(false)).status).toBe(204)
    expect((yield* readConfigDoc(server, config))?.info.experimental?.mcp_apps).toBe(false)

    expect((yield* patch(null)).status).toBe(204)
    expect(yield* Effect.promise(() => fs.readFile(config, "utf8"))).not.toContain("mcp_apps")
    expect((yield* readConfigDoc(server, config))?.info.experimental?.subagent_depth).toBe(2)
  }),
)

it.live("updates and clears the global title agent model without replacing unrelated JSONC", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-title-model-")))
    const global = path.join(tmp.path, "global")
    const config = path.join(global, "globalconfig.json")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        `{
  // keep this comment
  "model": "provider/model"
}
`,
      ),
    )
    const server = yield* startServer(global)

    const set = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ agents: { title: { model: "anthropic/claude-haiku-5-5" } } }),
      }),
    )
    expect(set.status).toBe(204)

    const updatedText = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    expect(updatedText).toContain("// keep this comment")
    expect(updatedText).toContain('"model": "provider/model"')
    expect(updatedText).toContain('"anthropic/claude-haiku-5-5"')

    const afterSetDoc = yield* readConfigDoc(server, config)
    expect(afterSetDoc?.info.agents?.title?.model).toMatchObject({
      providerID: "anthropic",
      model: "claude-haiku-5-5",
    })

    const clear = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ agents: { title: { model: null } } }),
      }),
    )
    expect(clear.status).toBe(204)

    const clearedText = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    expect(clearedText).toContain("// keep this comment")
    expect(clearedText).toContain('"model": "provider/model"')
    expect(clearedText).not.toContain('"agents"')

    const afterClearDoc = yield* readConfigDoc(server, config)
    expect(afterClearDoc?.info.agents?.title?.model).toBeUndefined()
  }),
)

it.live("preserves sibling title fields and other agents when clearing agents.title.model", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-title-siblings-")))
    const global = path.join(tmp.path, "global")
    const config = path.join(global, "globalconfig.json")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        `{
  "agents": {
    "build": { "model": "openai/gpt-5" },
    "title": {
      "model": "anthropic/claude-haiku-5-5",
      "system": "Keep it short"
    }
  }
}
`,
      ),
    )
    const server = yield* startServer(global)

    const clear = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ agents: { title: { model: null } } }),
      }),
    )
    expect(clear.status).toBe(204)

    const doc = yield* readConfigDoc(server, config)
    expect(doc?.info.agents?.title?.model).toBeUndefined()
    expect(doc?.info.agents?.title?.system).toBe("Keep it short")
    expect(doc?.info.agents?.build?.model).toMatchObject({ providerID: "openai", model: "gpt-5" })
  }),
)

it.live("overrides legacy small_model with an empty native title entry when cleared to automatic", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-title-legacy-")))
    const global = path.join(tmp.path, "global")
    const config = path.join(global, "globalconfig.json")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        `{
  "small_model": "legacy/small"
}
`,
      ),
    )
    const server = yield* startServer(global)

    const before = yield* readConfigDoc(server, config)
    expect(before?.info.agents?.title?.model).toMatchObject({ providerID: "legacy", model: "small" })

    const clear = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ agents: { title: { model: null } } }),
      }),
    )
    expect(clear.status).toBe(204)

    const text = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    expect(text).toContain('"small_model": "legacy/small"')

    const after = yield* readConfigDoc(server, config)
    expect(after?.info.agents?.title?.model).toBeUndefined()
  }),
)

it.live(
  "previews, saves and clears the chosen project override without exposing secrets or losing concurrent edits",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-settings-")))
      const global = path.join(tmp.path, "global")
      const project = path.join(tmp.path, "project")
      const dir = path.join(project, ".sionscode")
      const legacy = path.join(project, ".opencode", "opencode.jsonc")
      const file = path.join(dir, "opencode.jsonc")
      const defaults = path.join(global, "globalconfig.json")
      yield* Effect.promise(() => Promise.all([fs.mkdir(global), fs.mkdir(dir, { recursive: true })]))
      // A workspace-local temp directory must not inherit the checkout's project settings.
      yield* Effect.promise(() => initRepo(project))
      const globalText = JSON.stringify({
        experimental: { web_settings: true, project_overlay: false },
        compaction: { auto: true },
      })
      const projectText = `{
  // the author's note
  "timezone": "{file:region.txt}",
  "catalog": { "mcp_notes": {\n    // keep the team note\n    "docs": "Look here for references"\n  } },
  "warming": {
    // keep this comment on the timing
    "interval": "auto",
    "duration": "15 minutes"
  },
  "mcp": { "servers": { "docs": { "type": "remote", "url": "https://example.invalid/mcp", "headers": { "Authorization": "private-test-token" }, "disabled": true } } },
  "compaction": { "preserve_recent_tokens": 1234 },
}
`
      yield* Effect.promise(() =>
        Promise.all([
          fs.writeFile(defaults, globalText),
          fs.writeFile(file, projectText),
          Bun.write(legacy, JSON.stringify({ snapshots: false, warming: false })),
          fs.writeFile(path.join(dir, "region.txt"), "Europe/Rome"),
        ]),
      )
      const server = yield* startServer(global)
      const request = (route: string, method = "GET", change?: Settings.Change) => {
        const url = new URL("/api/experimental/settings/" + route, server.base)
        url.searchParams.set("location[directory]", project)
        if (route === "inspect") url.searchParams.set("scope", "project")
        return Effect.promise(() =>
          fetch(url, {
            method,
            headers: { ...server.headers, "content-type": "application/json" },
            body: JSON.stringify(change),
          }),
        )
      }
      const catalog = yield* request("catalog")
      expect(catalog.status).toBe(200)
      const fields = Schema.decodeUnknownSync(Schema.Array(Settings.Field))(yield* Effect.promise(() => catalog.json()))
      expect(fields.map((field) => field.key)).toEqual(expect.arrayContaining(Object.keys(Config.Info.fields)))
      expect(fields.find((field) => field.key === "mcp")?.paths).toContain("mcp.servers.*.oauth.client_secret")
      expect(fields.find((field) => field.key === "compaction")?.pathDescriptions?.["compaction.buffer"]).toContain(
        "context window",
      )
      expect(fields.find((field) => field.key === "persistent_max_hours")).toMatchObject({
        access: "edit",
        control: "number",
        defaultValue: 24,
        description: expect.stringContaining("720"),
      })
      expect(fields.find((field) => field.key === "warming")).toMatchObject({
        access: "edit",
        control: "warming",
        defaultValue: false,
      })
      const inspection = yield* request("inspect")
      expect(inspection.status).toBe(200)
      const raw = yield* Effect.promise(() => inspection.text())
      expect(raw).not.toContain("private-test-token")
      expect(raw).not.toContain("Europe/Rome")
      expect(raw).not.toContain("region.txt")
      expect(raw).not.toContain("Authorization")
      const document = Schema.decodeUnknownSync(Schema.fromJsonString(Settings.Inspection))(raw)
      expect(document.effective["compaction.auto"]).toBe(true)
      expect(document.sources.some((source) => source.path === legacy)).toBe(false)
      expect(document.effective.snapshots).toBeUndefined()
      expect(document.effective.warming).toEqual({ interval: "auto", duration: "15 minutes" })
      expect(document.flags?.web_settings).toEqual({ enabled: true, source: "config" })
      const declarations = document.sources.find((source) => source.path === file)?.keys
      expect(declarations).toContain("mcp.servers.*.headers.*")
      expect(declarations).not.toContain("mcp.servers.*.oauth.client_secret")
      expect(document.personalAvailable).toBe(false)
      const target = document.target
      if (!target) throw new Error("Expected the shared project file")
      expect(target.path).toBe(file)
      expect(target.hidden).toEqual(expect.arrayContaining(["timezone", "compaction.keep.tokens"]))
      expect(document.sources.find((source) => source.id === document.origins["compaction.auto"]?.[0])?.path).toBe(
        defaults,
      )
      const change = new Settings.Change({
        scope: "project",
        source: target.id,
        revision: target.revision,
        key: "compaction.auto",
        value: false,
      })
      const globalResponse = yield* Effect.promise(() =>
        fetch(new URL("/api/experimental/settings/inspect?scope=global", server.base), { headers: server.headers }),
      )
      expect(globalResponse.status).toBe(200)
      const globalView = Schema.decodeUnknownSync(Settings.Inspection)(
        yield* Effect.promise(() => globalResponse.json()),
      )
      expect(globalView.target?.path).toBe(defaults)
      expect(globalView.sources.some((item) => item.path === file)).toBe(false)
      expect((yield* request("apply", "PATCH", new Settings.Change({ ...change, scope: "global" }))).status).toBe(400)
      expect(
        (yield* Effect.promise(() =>
          fetch(new URL("/api/experimental/settings/inspect?scope=project", server.base), { headers: server.headers }),
        )).status,
      ).toBe(400)
      const preview = yield* request("preview", "POST", change)
      expect(preview.status).toBe(200)
      expect(yield* Effect.promise(() => preview.json())).toMatchObject({ path: file, before: null, after: false })
      expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe(projectText)
      for (const update of [
        { key: "timezone", value: "Europe/Paris" },
        { key: "persistent_max_hours", value: 0 },
        { key: "persistent_max_hours", value: 24.5 },
        { key: "persistent_max_hours", value: 721 },
        { key: "compaction.keep.tokens", value: 5000 },
        { key: "compaction.buffer", value: "101%" },
        { key: "compaction.summary.model", value: "no-provider" },
        { key: "compaction.action_memory.sampling", value: "unordered" },
        { key: "compaction.action_memory.apply_when", value: "always" },
        { key: "compaction.action_memory.idle_minutes", value: -1 },
        { key: "compaction.action_memory.idle_minutes", value: 1.5 },
        { key: "compaction.action_memory.idle_minutes", value: 1441 },
        { key: "compaction.action_memory.reuse_requests", value: 0 },
        { key: "compaction.precompute.tail_percent", value: 101 },
        { key: "catalog.summary_model", value: "no-provider" },
        { key: "catalog.summary_chars", value: 0 },
        { key: "catalog.full_skills", value: [""] },
        { key: "catalog.full_mcp", value: "notes" },
        { key: "catalog.pinned_tools", value: "notes/find" },
        { key: "catalog.mcp_notes", value: { "notes/find": 4 } },
        { key: "warming", value: { interval: "not a duration" } },
        { key: "warming", value: { prompt: "{file:region.txt}" } },
        { key: "permissions", value: [] },
      ]) {
        expect((yield* request("apply", "PATCH", new Settings.Change({ ...change, ...update }))).status).toBe(400)
      }
      for (const update of [
        { key: "persistent_max_hours", value: 1 },
        { key: "persistent_max_hours", value: 720 },
        { key: "compaction.summary.prompt", value: "행동\n근거" },
        { key: "compaction.summary.model", value: "test/model#small" },
        { key: "compaction.action_memory.max_cues", value: 0 },
        { key: "compaction.action_memory.group_by_goal", value: false },
        { key: "compaction.action_memory.apply_when", value: "cold" },
        { key: "compaction.action_memory.idle_minutes", value: 4 },
        { key: "compaction.action_memory.idle_minutes", value: 0 },
        { key: "compaction.action_memory.reuse_requests", value: 15 },
        { key: "compaction.gemini.model", value: "gemini-flash" },
        { key: "catalog.summary_model", value: "test/model#small" },
        { key: "agents.summary.model", value: "test/model#small" },
        { key: "agents.summary.system", value: "요약 지침" },
        { key: "agents.compaction.system", value: "압축 지침" },
        { key: "catalog.summary_prompt", value: "검색용 요약" },
        { key: "catalog.summary_chars", value: 120 },
        { key: "catalog.full_skills", value: [] },
        { key: "catalog.full_mcp", value: ["notes"] },
        { key: "catalog.pinned_tools", value: ["notes/find"] },
        { key: "warming", value: true },
        { key: "warming", value: false },
      ]) {
        expect((yield* request("preview", "POST", new Settings.Change({ ...change, ...update }))).status).toBe(200)
      }
      // Both tabs started from the same bytes; only one may commit that revision.
      const replies = yield* Effect.all([request("apply", "PATCH", change), request("apply", "PATCH", change)], {
        concurrency: 2,
      })
      expect(replies.map((response) => response.status).sort()).toEqual([200, 409])
      const response = replies.find((response) => response.ok)
      if (!response) throw new Error("Expected one committed write")
      const saved = Schema.decodeUnknownSync(Settings.Saved)(yield* Effect.promise(() => response.json()))
      expect(saved.reloaded).toBe(true)
      expect(saved.inspection.effective["compaction.auto"]).toBe(false)
      expect(saved.inspection.target?.values["compaction.auto"]).toBe(false)
      expect(
        saved.inspection.sources.find((source) => source.id === saved.inspection.origins["compaction.auto"]?.[0])?.path,
      ).toBe(file)
      const content = yield* Effect.promise(() => fs.readFile(file, "utf8"))
      expect(content).toContain("// the author's note")
      expect(content).toContain("private-test-token")
      expect(content).toContain('"preserve_recent_tokens": 1234')
      expect(yield* Effect.promise(() => fs.readFile(defaults, "utf8"))).toBe(globalText)
      const revision = saved.inspection.target?.revision
      if (!revision) throw new Error("Missing revision after save")
      const clear = new Settings.Change({ ...change, revision, value: null })
      const cleared = yield* request("apply", "PATCH", clear)
      expect(cleared.status).toBe(200)
      const inherited = Schema.decodeUnknownSync(Settings.Saved)(yield* Effect.promise(() => cleared.json()))
      expect(inherited.inspection.target?.values).not.toHaveProperty("compaction.auto")
      expect(
        inherited.inspection.sources.find(
          (source) => source.id === inherited.inspection.origins["compaction.auto"]?.[0],
        )?.path,
      ).toBe(defaults)
      const warming = { interval: "auto", duration: "15 minutes", prompt: "Only reply:\nOK" }
      const current = inherited.inspection.target
      if (!current) throw new Error("Missing project settings after clearing the override")
      const updated = yield* request(
        "apply",
        "PATCH",
        new Settings.Change({ ...change, revision: current.revision, key: "warming", value: warming }),
      )
      expect(updated.status).toBe(200)
      const warmed = Schema.decodeUnknownSync(Settings.Saved)(yield* Effect.promise(() => updated.json()))
      expect(warmed.inspection.effective.warming).toEqual(warming)
      expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toContain("// keep this comment on the timing")
      const noted = yield* request("apply", "PATCH", new Settings.Change({
        ...change, revision: warmed.inspection.target!.revision, key: "catalog.mcp_notes",
        value: { docs: "Look here for references", "docs/find": "Find by title." },
      }))
      expect(noted.status).toBe(200)
      const notes = Schema.decodeUnknownSync(Settings.Saved)(yield* Effect.promise(() => noted.json()))
      const limit = yield* request(
        "apply",
        "PATCH",
        new Settings.Change({
          ...change,
          revision: notes.inspection.target!.revision,
          key: "persistent_max_hours",
          value: 720,
        }),
      )
      expect(limit.status).toBe(200)
      const limited = Schema.decodeUnknownSync(Settings.Saved)(yield* Effect.promise(() => limit.json()))
      expect(limited.inspection.effective.persistent_max_hours).toBe(720)
      expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toContain("// keep the team note")
      yield* Effect.promise(() => fs.writeFile(file, "{ invalid JSONC"))
      const broken = yield* request("inspect")
      const invalid = Schema.decodeUnknownSync(Settings.Inspection)(yield* Effect.promise(() => broken.json()))
      expect(invalid.target?.status).toBe("invalid")
      expect((yield* request("apply", "PATCH", clear)).status).toBe(409)
      expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("{ invalid JSONC")
    }),
)

it.live("creates a personal override outside the project and inherits the shared value when cleared", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-personal-settings-")))
    const global = path.join(tmp.path, "global")
    const project = path.join(tmp.path, "project")
    yield* Effect.promise(() => Promise.all([fs.mkdir(global), fs.mkdir(project)]))
    const sharedFile = path.join(project, "opencode.jsonc")
    const sharedText = '{\n  // team default\n  "compaction": { "auto": false }\n}\n'
    yield* Effect.promise(() =>
      Promise.all([
        fs.writeFile(
          path.join(global, "globalconfig.json"),
          JSON.stringify({
            experimental: { web_settings: true, project_overlay: true },
          }),
        ),
        fs.writeFile(sharedFile, sharedText),
      ]),
    )
    const server = yield* startServer(global)
    const inspect = new URL("/api/experimental/settings/inspect?scope=personal", server.base)
    inspect.searchParams.set("location[directory]", project)
    const reply = yield* Effect.promise(() => fetch(inspect, { headers: server.headers }))
    const before = Schema.decodeUnknownSync(Settings.Inspection)(yield* Effect.promise(() => reply.json()))
    expect(before.personalAvailable).toBe(true)
    const target = before.target
    if (!target) throw new Error("Expected a personal configuration target")
    expect(path.dirname(path.dirname(target.path))).toBe(path.join(global, "project"))
    expect(yield* Effect.promise(() => Bun.file(target.path).exists())).toBe(false)
    expect(before.effective["compaction.auto"]).toBe(false)
    const apply = new URL("/api/experimental/settings/apply", server.base)
    apply.searchParams.set("location[directory]", project)
    const save = Effect.fnUntraced(function* (revision: string, value: boolean | null) {
      const reply = yield* Effect.promise(() =>
        fetch(apply, {
          method: "PATCH",
          headers: { ...server.headers, "content-type": "application/json" },
          body: JSON.stringify(
            new Settings.Change({
              scope: "personal",
              key: "compaction.auto",
              source: target.id,
              revision,
              value,
            }),
          ),
        }),
      )
      expect(reply.status).toBe(200)
      return Schema.decodeUnknownSync(Settings.Saved)(yield* Effect.promise(() => reply.json()))
    })
    const saved = yield* save(target.revision, true)
    expect(saved.inspection.effective["compaction.auto"]).toBe(true)
    expect(
      saved.inspection.sources.find((item) => item.id === saved.inspection.origins["compaction.auto"]?.[0])?.kind,
    ).toBe("personal")
    if (!saved.inspection.target) throw new Error("Expected the newly created personal file")
    const cleared = yield* save(saved.inspection.target.revision, null)
    expect(cleared.inspection.effective["compaction.auto"]).toBe(false)
    expect(cleared.inspection.target?.values["compaction.auto"]).toBeUndefined()
    expect(yield* Effect.promise(() => fs.readFile(sharedFile, "utf8"))).toBe(sharedText)
  }),
)

it.live("edits literal local reference aliases and preserves comments, other aliases and inherited sources", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-setting-references-")))
    const global = path.join(tmp.path, "global")
    const project = path.join(tmp.path, "project")
    const file = path.join(project, "opencode.jsonc")
    yield* Effect.promise(() => Promise.all([fs.mkdir(global), fs.mkdir(project)]))
    yield* Effect.promise(() =>
      Promise.all([
        fs.writeFile(
          path.join(global, "globalconfig.json"),
          JSON.stringify({
            experimental: { web_settings: true },
            references: { "tools.docs": "./shared", layered: { repository: "invalid repository name" } },
          }),
        ),
        fs.writeFile(
          file,
          `{
  "references": {
    "layered": "./local",
    "tools.docs": {
      "path": "./before",
      // Keep the documentation note
      "description": "Local docs",
    },
    "short": "./short",
  },
}`,
        ),
      ]),
    )
    const server = yield* startServer(global)
    const request = (route: string, payload?: Settings.Change) => {
      const url = new URL("/api/experimental/settings/" + route, server.base)
      url.searchParams.set("location[directory]", project)
      if (route === "inspect") url.searchParams.set("scope", "project")
      return Effect.promise(() =>
        fetch(url, {
          method: route === "inspect" ? "GET" : route === "preview" ? "POST" : "PATCH",
          headers: { ...server.headers, "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
      )
    }
    const inspected = yield* request("inspect")
    const view = Schema.decodeUnknownSync(Settings.Inspection)(yield* Effect.promise(() => inspected.json()))
    expect(view.referenceNames?.toSorted()).toEqual(["layered", "short", "tools.docs"])
    if (!view.target) throw new Error("Expected a writable project file")
    const change = new Settings.Change({
      scope: "project",
      source: view.target.id,
      revision: view.target.revision,
      key: "references.tools.docs",
      value: { path: "./after", description: "Local docs", hidden: false },
    })
    for (const input of [
      { value: { repository: "owner/repo" } },
      { value: { path: "//server/share" } },
      { value: { path: "./local", token: "unexpected" } },
      { key: "references.layered", value: null },
    ]) {
      expect((yield* request("preview", new Settings.Change({ ...change, ...input }))).status).toBe(400)
    }
    const applied = yield* request("apply", change)
    expect(applied.status).toBe(200)
    const saved = Schema.decodeUnknownSync(Settings.Saved)(yield* Effect.promise(() => applied.json()))
    expect(saved.inspection.effective[change.key]).toEqual(change.value)
    expect(saved.inspection.target?.values["references.short"]).toBe("./short")
    const text = yield* Effect.promise(() => fs.readFile(file, "utf8"))
    expect(text).toContain("// Keep the documentation note")
    expect(text).toContain('"tools.docs"')
    if (!saved.inspection.target) throw new Error("Expected the same target after saving")
    const updated = new Settings.Change({ ...change, revision: saved.inspection.target.revision })
    const same = yield* request("preview", updated)
    expect(yield* Effect.promise(() => same.json())).toMatchObject({ changed: false })
    const clear = yield* request("apply", new Settings.Change({ ...updated, value: null }))
    expect(clear.status).toBe(200)
    const inherited = Schema.decodeUnknownSync(Settings.Saved)(yield* Effect.promise(() => clear.json()))
    expect(inherited.inspection.effective[change.key]).toBe("./shared")
    expect(inherited.inspection.target?.values[change.key]).toBeUndefined()
  }),
)

it.live("explains permission and policy precedence without returning rule contents or changing approvals", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-setting-rules-")))
    const global = path.join(tmp.path, "global")
    const project = path.join(tmp.path, "project")
    yield* Effect.promise(() => Promise.all([fs.mkdir(global), fs.mkdir(project)]))
    const defaults = path.join(global, "globalconfig.json")
    const local = path.join(project, "opencode.jsonc")
    yield* Effect.promise(() =>
      Promise.all([
        fs.writeFile(
          defaults,
          JSON.stringify({
            experimental: { web_settings: true },
            permissions: [{ action: "read", resource: "*", effect: "ask" }],
            policies: [{ action: "provider.use", resource: "team-*", effect: "deny" }],
          }),
        ),
        fs.writeFile(
          local,
          JSON.stringify({
            permissions: [
              { action: "read", resource: "*", effect: "ask" },
              { action: "read", resource: "docs/*", effect: "allow" },
            ],
            policies: [{ action: "provider.use", resource: "*", effect: "allow" }],
          }),
        ),
      ]),
    )
    const server = yield* startServer(global)
    const url = new URL("/api/experimental/settings/check-rule", server.base)
    url.searchParams.set("location[directory]", project)
    const check = Effect.fnUntraced(function* (payload: Settings.RuleExample) {
      const response = yield* Effect.promise(() =>
        fetch(url, {
          method: "POST",
          headers: { ...server.headers, "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
      )
      expect(response.status).toBe(200)
      return yield* Effect.promise(() => response.json())
    })
    expect(yield* check({ type: "permission", action: "read", resource: "docs/design.md" })).toEqual({
      effect: "allow",
      match: { kind: "project", path: local, ordinal: 2 },
    })
    expect(yield* check({ type: "permission", action: "edit", resource: "docs/design.md" })).toEqual({ effect: "ask" })
    expect(yield* check({ type: "policy", action: "provider.use", resource: "team-models" })).toEqual({
      effect: "deny",
      match: { kind: "global", path: defaults, ordinal: 1 },
    })
    expect(yield* check({ type: "policy", action: "mcp.use", resource: "docs" })).toEqual({ effect: "allow" })
  }),
)

it.live("updates and clears subagent models independently while preserving sibling fields and legacy overrides", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-subagent-model-")))
    const global = path.join(tmp.path, "global")
    const config = path.join(global, "globalconfig.json")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        `{
  // keep this comment
  "model": "provider/model",
  "agent": {
    "explore": { "model": "legacy/fast" }
  },
  "agents": {
    "reviewer": {
      "mode": "subagent",
      "description": "Review changes"
    }
  }
}
`,
      ),
    )
    const server = yield* startServer(global)

    const setGeneral = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({
          agents: {
            general: { model: "openai/gpt-5#high" },
            reviewer: { model: "anthropic/claude-sonnet-4-6" },
          },
        }),
      }),
    )
    expect(setGeneral.status).toBe(204)

    const afterSet = yield* readConfigDoc(server, config)
    expect(afterSet?.info.agents?.general?.model).toMatchObject({
      providerID: "openai",
      model: "gpt-5",
      variant: "high",
    })
    expect(afterSet?.info.agents?.reviewer?.model).toMatchObject({
      providerID: "anthropic",
      model: "claude-sonnet-4-6",
    })
    expect(afterSet?.info.agents?.reviewer?.description).toBe("Review changes")
    expect(afterSet?.info.agents?.explore?.model).toMatchObject({ providerID: "legacy", model: "fast" })

    const clearExploreAndReviewer = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({
          agents: {
            explore: { model: null },
            reviewer: { model: null },
          },
        }),
      }),
    )
    expect(clearExploreAndReviewer.status).toBe(204)

    const text = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    expect(text).toContain("// keep this comment")
    expect(text).not.toContain('"legacy/fast"')

    const afterClear = yield* readConfigDoc(server, config)
    expect(afterClear?.info.agents?.explore?.model).toBeUndefined()
    expect(afterClear?.info.agents?.reviewer?.model).toBeUndefined()
    expect(afterClear?.info.agents?.reviewer?.description).toBe("Review changes")
    expect(afterClear?.info.agents?.general?.model).toMatchObject({
      providerID: "openai",
      model: "gpt-5",
      variant: "high",
    })
  }),
)

it.live("preserves V1 agent and mode sibling fields when setting or clearing their model", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-v1-agent-siblings-")))
    const global = path.join(tmp.path, "global")
    const config = path.join(global, "globalconfig.json")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        `{
  "agent": {
    "reviewer": {
      "mode": "subagent",
      "description": "Strict code reviewer",
      "prompt": "Check edge cases",
      "model": "legacy/old"
    },
    "explore": {
      "prompt": "Stay concise",
      "model": "legacy/fast"
    }
  },
  "mode": {
    "audit": {
      "prompt": "Audit security",
      "model": "legacy/audit"
    }
  }
}
`,
      ),
    )
    const server = yield* startServer(global)

    const patchSet = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({
          agents: {
            reviewer: { model: "anthropic/claude-sonnet-4-6#high" },
            explore: { model: null },
            audit: { model: "openai/gpt-5" },
          },
        }),
      }),
    )
    expect(patchSet.status).toBe(204)

    const afterSet = yield* readConfigDoc(server, config)
    expect(afterSet?.info.agents?.reviewer).toMatchObject({
      mode: "subagent",
      description: "Strict code reviewer",
      system: "Check edge cases",
      model: { providerID: "anthropic", model: "claude-sonnet-4-6", variant: "high" },
    })
    expect(afterSet?.info.agents?.explore?.model).toBeUndefined()
    expect(afterSet?.info.agents?.explore?.system).toBe("Stay concise")
    expect(afterSet?.info.agents?.audit).toMatchObject({
      mode: "primary",
      system: "Audit security",
      model: { providerID: "openai", model: "gpt-5" },
    })

    const afterSetText = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    // Edited in place inside the V1 blocks without creating a duplicate native `agents` object.
    expect(afterSetText).not.toContain('"agents"')
    expect(afterSetText).toContain('"variant": "high"')

    const patchClearReviewer = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ agents: { reviewer: { model: null } } }),
      }),
    )
    expect(patchClearReviewer.status).toBe(204)

    const afterClear = yield* readConfigDoc(server, config)
    expect(afterClear?.info.agents?.reviewer?.model).toBeUndefined()
    expect(afterClear?.info.agents?.reviewer?.mode).toBe("subagent")
    expect(afterClear?.info.agents?.reviewer?.description).toBe("Strict code reviewer")
    expect(afterClear?.info.agents?.reviewer?.system).toBe("Check edge cases")

    const afterClearText = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    expect(afterClearText).not.toContain('"agents"')
    expect(afterClearText).not.toContain('"variant"')
  }),
)

it.live("prunes agents block back to pristine file when a newly set subagent model is cleared", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-subagent-prune-")))
    const global = path.join(tmp.path, "global")
    const config = path.join(global, "globalconfig.json")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        `{
  // keep comment
  "model": "provider/model"
}
`,
      ),
    )
    const server = yield* startServer(global)

    const set = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ agents: { explore: { model: "anthropic/claude-haiku-4-5#low" } } }),
      }),
    )
    expect(set.status).toBe(204)

    const clear = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ agents: { explore: { model: null } } }),
      }),
    )
    expect(clear.status).toBe(204)

    const text = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    expect(text).toContain("// keep comment")
    expect(text).not.toContain('"agents"')
  }),
)

function readConfigDoc(server: { base: string; headers: Record<string, string> }, configPath: string) {
  return Effect.gen(function* () {
    const response = yield* Effect.promise(() =>
      fetch(new URL("/api/config", server.base), { headers: server.headers }),
    )
    const entries = Schema.decodeUnknownSync(Schema.Array(Config.Entry))(yield* Effect.promise(() => response.json()))
    return entries.find((entry): entry is Config.Document => entry.type === "document" && entry.path === configPath)
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

it.live("Labs can enable the disabled configuration editor and disable it again without editing other switches", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-labs-")))
    const global = path.join(tmp.path, "global")
    const file = path.join(global, "globalconfig.json")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        file,
        '{\n // keep\n "experimental": {"web_settings": false, "todo": false, "todo_memory": false, "catalog_discovery": false}\n}',
      ),
    )
    const server = yield* startServer(global)
    const url = new URL("/api/experimental/settings/labs", server.base)
    const catalog = () => fetch(new URL("/api/experimental/settings/catalog", server.base), { headers: server.headers })
    const set = (key: string, enabled: boolean, revision: string) =>
      fetch(url, {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ key, enabled, revision }),
      })
    yield* Effect.promise(async () => {
      const read = async (response: Response) => Schema.decodeUnknownSync(Settings.Labs)(await response.json())
      const initial = await read(await fetch(url, { headers: server.headers }))
      expect(initial.switches.find((item) => item.key === "web_settings")).toMatchObject({
        enabled: false,
        writable: true,
      })
      expect(initial.switches.find((item) => item.key === "catalog_discovery")).toMatchObject({ enabled: false, writable: true })
      expect((await catalog()).status).toBe(503)
      expect((await set("all_flags", true, initial.revision)).status).toBe(400)
      const enabled = await read(await set("web_settings", true, initial.revision))
      expect((await catalog()).ok).toBe(true)
      expect((await set("web_settings", false, initial.revision)).status).toBe(409)
      const disabled = await read(await set("web_settings", false, enabled.revision))
      expect(disabled.switches.find((item) => item.key === "web_settings")?.enabled).toBe(false)
      expect((await catalog()).status).toBe(503)
      expect(await fs.readFile(file, "utf8")).toContain("// keep")
      expect(disabled.switches.find((item) => item.key === "todo")?.enabled).toBe(false)
      const discovery = await read(await set("catalog_discovery", true, disabled.revision))
      expect(discovery.switches.find((item) => item.key === "catalog_discovery")?.enabled).toBe(true)
      const restored = await read(await set("catalog_discovery", false, discovery.revision))
      expect(restored.switches.find((item) => item.key === "catalog_discovery")?.enabled).toBe(false)
      expect(restored.switches.find((item) => item.key === "todo_memory")).toMatchObject({
        enabled: false,
        writable: true,
      })
      const grouped = await read(await set("todo_memory", true, restored.revision))
      expect(grouped.switches.find((item) => item.key === "todo_memory")?.enabled).toBe(true)
      expect(grouped.switches.find((item) => item.key === "action_memory")?.enabled).toBe(false)
      expect(grouped.switches.find((item) => item.key === "todo")?.enabled).toBe(false)
      const ungrouped = await read(await set("todo_memory", false, grouped.revision))
      expect(ungrouped.switches.find((item) => item.key === "todo_memory")?.enabled).toBe(false)
    })
  }),
)

it.live("service update offers require authentication and follow the live Labs switch", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-update-")))
    const requests: string[] = []
    const offer = { version: "1.2.3", automatic: false, state: "available" } as const
    const server = yield* startServer(tmp.path, undefined, (version) => {
      if (version === undefined) return offer
      requests.push(version)
      return { ...offer, state: "requested" }
    })
    const url = new URL("/api/experimental/settings/update", server.base)
    const labs = new URL("/api/experimental/settings/labs", server.base)
    const headers = { ...server.headers, "content-type": "application/json" }
    const post = { method: "POST", body: JSON.stringify({ version: offer.version }) }
    const toggle = async (enabled: boolean) => {
      const { revision } = Schema.decodeUnknownSync(Settings.Labs)(await (await fetch(labs, { headers })).json())
      const body = JSON.stringify({ key: "service_update_prompt", enabled, revision })
      expect((await fetch(labs, { method: "PATCH", body, headers })).status).toBe(200)
    }
    yield* Effect.promise(async () => {
      expect((await fetch(url)).status).toBe(401)
      expect((await fetch(url, post)).status).toBe(401)
      expect(await (await fetch(url, { headers })).json()).toEqual(offer)
      await toggle(false)
      expect(await (await fetch(url, { headers })).json()).toBeNull()
      expect(await (await fetch(url, { ...post, headers })).json()).toBeNull()
      expect(requests).toEqual([])
      await toggle(true)
      expect(await (await fetch(url, { ...post, headers })).json()).toEqual({ ...offer, state: "requested" })
      expect(requests).toEqual([offer.version])
    })
  }),
)

it.live("startup registration belongs to the authenticated host and the restart switch follows server settings", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-startup-")))
    let registered = false
    const server = yield* startServer(tmp.path, async (enabled) => {
      registered = enabled ?? registered
      return { enabled: registered, disabled: false }
    })
    const boot = new URL("/api/experimental/settings/boot", server.base)
    const labs = new URL("/api/experimental/settings/labs", server.base)
    const headers = { ...server.headers, "content-type": "application/json" }
    const set = (key: string, enabled: boolean) => Effect.promise(async () => {
      const { revision } = Schema.decodeUnknownSync(Settings.Labs)(await (await fetch(labs, { headers })).json())
      const response = await fetch(labs, { method: "PATCH", headers, body: JSON.stringify({ key, enabled, revision }) })
      expect(response.status).toBe(200)
    })
    const change = (enabled: boolean) => fetch(boot, { method: "PATCH", headers, body: JSON.stringify({ enabled }) })
    yield* Effect.promise(async () => {
      expect((await fetch(boot, { method: "PATCH", body: '{"enabled":true}' })).status).toBe(401)
      const catalog = await fetch(new URL("/api/experimental/settings/catalog", server.base), { headers })
      expect(await catalog.json()).toContainEqual(expect.objectContaining({ key: "service.startOnBoot", access: "existing" }))
      expect(await (await fetch(boot, { headers })).json()).toEqual({ enabled: false, disabled: false })
      expect(await (await change(true)).json()).toEqual({ enabled: true, disabled: false })
      expect(registered).toBe(true)
    })
    expect(yield* server.restartAfterUpdate).toBe(true)
    yield* set("restart_after_update", false)
    expect(yield* server.restartAfterUpdate).toBe(false)
    yield* set("restart_after_update", true)
    expect(yield* server.restartAfterUpdate).toBe(true)
    yield* set("web_settings", false)
    expect((yield* Effect.promise(() => change(false))).status).toBe(503)
    expect(registered).toBe(true)
    yield* set("web_settings", true)
    expect((yield* Effect.promise(() => change(false))).status).toBe(200)
    expect(registered).toBe(false)
  }),
)

it.live("native opening requires authentication and the live native_paths and machines Labs switches", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-native-labs-")))
    const global = path.join(tmp.path, "global")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        path.join(global, "globalconfig.json"),
        JSON.stringify({
          experimental: { native_paths: false, machines: false },
        }),
      ),
    )
    const server = yield* startServer(global)
    yield* Effect.promise(async () => {
      const endpoint = new URL("/api/experimental/native-paths/open", server.base)
      const labs = new URL("/api/experimental/settings/labs", server.base)
      const headers = { ...server.headers, "content-type": "application/json" }
      const body = JSON.stringify({ machine: "desktop", path: "/work/file" })
      expect((await fetch(endpoint, { method: "POST", body })).status).toBe(401)
      const rejected = async (message: string, machine = "desktop") => {
        const response = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({ machine, path: "/work/file" }),
        })
        expect(response.status).toBe(503)
        expect(await response.json()).toMatchObject({
          _tag: "ServiceUnavailableError",
          service: "native-paths",
          message: expect.stringContaining(message),
        })
      }
      const set = async (key: string, enabled: boolean) => {
        const current = Schema.decodeUnknownSync(Settings.Labs)(await (await fetch(labs, { headers })).json())
        const response = await fetch(labs, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ key, enabled, revision: current.revision }),
        })
        expect(response.status).toBe(200)
        const updated = Schema.decodeUnknownSync(Settings.Labs)(await response.json())
        expect(updated.switches.find((item) => item.key === key)?.enabled).toBe(enabled)
      }
      await rejected("Enable native_paths")
      await set("native_paths", true)
      await rejected("Enable machines")
      await set("machines", true)
      await rejected('No machine named "desktop"')
      await rejected("Choose a named worker", "")
      await set("native_paths", false)
      await rejected("Enable native_paths")
    })
  }),
)
