export * as McpCatalog from "./catalog.js"

import type { ConfigCatalog } from "@opencode/schema/config/catalog"
import type { Mcp } from "@opencode/schema/mcp"
import type { Entry } from "@opencode/schema/config"

export const id = (server: string, tool: string) => `${server}/${tool}`

export function settings(entries: readonly Entry[]): ConfigCatalog.Info {
  return Object.assign(
    {},
    ...entries.flatMap((entry) => (entry.type === "document" && entry.info.catalog ? [entry.info.catalog] : [])),
  )
}

export function supplement(description: string | undefined, note: string | undefined) {
  return [description, note?.trim() && `Usage note: ${note.trim()}`].filter(Boolean).join("\n\n")
}

export const pinKeys = {
  tool: "pinned_tools",
  resource: "pinned_resources",
  template: "pinned_templates",
  prompt: "pinned_prompts",
} as const satisfies Record<Mcp.ItemKind, keyof ConfigCatalog.Info>

export function promptCommand(server: string, prompt: string) {
  return [server, prompt].map((part) => part.replace(/[^a-zA-Z0-9_-]/g, "_")).join(":")
}
