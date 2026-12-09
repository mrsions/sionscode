export * as McpManagement from "./management.js"

import { Effect } from "effect"
import { Settings } from "@opencode/schema/settings"
import type { Mcp as SchemaMcp } from "@opencode/schema/mcp"
import { Config } from "../config.js"
import { ConfigSettings } from "../config/settings.js"
import { McpCatalog } from "./catalog.js"
import { Mcp } from "./index.js"
import { McpUsage } from "./usage.js"

export const toolUsage = Effect.fn("McpManagement.toolUsage")(function* (server?: string) {
  const mcp = yield* Mcp.Service
  const usage = yield* McpUsage.Service
  const config = yield* Config.Service
  const settings = McpCatalog.settings(yield* config.entries())
  const counts = yield* usage.counts()
  return (yield* mcp.tools())
    .filter((tool) => server === undefined || server === tool.server)
    .map((tool): SchemaMcp.ToolUsage => {
      const id = McpCatalog.id(tool.server, tool.name)
      const stats = counts.get(id) ?? McpUsage.zero
      const direct = tool.codemode === false
      return {
        ...stats,
        id,
        server: tool.server,
        name: tool.name,
        description: tool.description ?? "",
        direct,
        recommendation: McpUsage.recommend(
          stats,
          !!settings.pinned_tools?.includes(id),
          direct || !!settings.full_mcp?.includes(tool.server),
        ),
      }
    })
    .sort((a, b) => a.id.localeCompare(b.id))
})

export const inventory = Effect.fn("McpManagement.inventory")(function* (server: string) {
  const mcp = yield* Mcp.Service
  const config = yield* Config.Service
  const settings = McpCatalog.settings(yield* config.entries())
  const [tools, resources, prompts] = yield* Effect.all(
    [toolUsage(server), mcp.resourceCatalog(new Set([server])), mcp.prompts()],
    { concurrency: "unbounded" },
  )
  const item = (
    kind: SchemaMcp.ItemKind,
    key: string,
    name: string,
    description?: string,
  ): SchemaMcp.InventoryItem => ({
    kind,
    key,
    name,
    description,
    pinned: !!settings[McpCatalog.pinKeys[kind]]?.includes(McpCatalog.id(server, key)),
  })
  return [
    ...tools.map((usage) => ({ ...item("tool", usage.name, usage.name, usage.description), usage })),
    ...resources.resources
      .filter((r) => r.server === server)
      .map((r) => item("resource", r.uri, r.name, r.description)),
    ...resources.templates
      .filter((r) => r.server === server)
      .map((r) => item("template", r.uriTemplate, r.name, r.description)),
    ...prompts.filter((p) => p.server === server).map((p) => item("prompt", p.name, p.name, p.description)),
  ]
})

const rejected = (reason: ConfigSettings.Rejected["reason"]) => new ConfigSettings.Rejected({ reason })

export const register = Effect.fn("McpManagement.register")(function* (
  scope: "global" | "project",
  name: string,
  server: SchemaMcp.ServerConfig,
) {
  if (!/^[a-zA-Z0-9_-]+$/.test(name) || ["__proto__", "constructor", "prototype"].includes(name))
    return yield* rejected("invalid")
  if (server.type === "local" ? !server.command[0]?.trim() : !/^https?:$/.test(URL.parse(server.url)?.protocol ?? ""))
    return yield* rejected("invalid")
  const mcp = yield* Mcp.Service
  if ((yield* mcp.servers()).some((s) => s.name === name)) return yield* rejected("conflict")
  const config = yield* Config.Service
  if (!config.settings) return yield* rejected("unavailable")
  yield* config.settings.registerMcp(scope, name, server)
})

export const pin = Effect.fn("McpManagement.pin")(function* (
  scope: "global" | "project",
  server: string,
  kind: SchemaMcp.ItemKind,
  member: string,
  pinned: boolean,
) {
  const config = yield* Config.Service
  const settings = config.settings
  if (!settings) return yield* rejected("unavailable")
  const key = `catalog.${McpCatalog.pinKeys[kind]}`
  const id = McpCatalog.id(server, member)
  // Re-read on a CAS conflict: two clients pinning different rows should retain both edits.
  yield* Effect.gen(function* () {
    const inspection = yield* settings.inspect(scope)
    const target = inspection.target
    const origins = inspection.origins[key] ?? []
    const winner = inspection.sources.find((s) => s.id === origins.at(-1))
    if (
      !target ||
      target.status !== "ready" ||
      target.hidden.includes(key) ||
      inspection.locked.includes(key) ||
      (winner &&
        winner.path !== target.path &&
        (scope === "global" ? winner.kind !== "global" : !["global", "project"].includes(winner.kind)))
    )
      return yield* rejected("unavailable")
    const current = target.values[key] ?? inspection.effective[key] ?? (origins.length ? undefined : [])
    if (!Array.isArray(current) || !current.every((v): v is string => typeof v === "string"))
      return yield* rejected("unavailable")
    if (current.includes(id) === pinned) return
    const saved = yield* settings.apply(
      new Settings.Change({
        key,
        scope,
        source: target.id,
        revision: target.revision,
        value: pinned ? [...current, id] : current.filter((v) => v !== id),
      }),
    )
    if (!saved.reloaded) return yield* rejected("unavailable")
  }).pipe(Effect.retry({ times: 2, while: (e) => e instanceof ConfigSettings.Rejected && e.reason === "conflict" }))
})
