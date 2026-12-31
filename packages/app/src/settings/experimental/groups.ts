import { ConfigFlag } from "@opencode/schema/config/flag"

export const labGroups = [
  "files",
  "navigation",
  "conversation",
  "models",
  "codemode",
  "tools",
  "media",
  "web",
  "memory",
  "configuration",
  "other",
] as const

export type LabGroup = (typeof labGroups)[number]

const serverGroups = {
  workspace_temp: "conversation",
  session_temp_cleanup: "conversation",
  archive_temp_compaction: "conversation",
  close_worktree: "files",
  machines: "files",
  browser_stream_tunnel: "files",
  full_codemode: "codemode",
  codemode_repl: "codemode",
  codemode_agents: "codemode",
  opencode_api: "codemode",
  todo: "tools",
  console_watches: "tools",
  mcp_apps: "tools",
  shell_noninteractive: "tools",
  marketplace: "tools",
  catalog_discovery: "tools",
  artifacts: "media",
  media_blob: "media",
  rich_media: "media",
  compaction_jobs: "memory",
  home_memory: "memory",
  sqlite_fts: "memory",
  profile_import: "configuration",
  service_update_prompt: "configuration",
  restart_after_update: "configuration",
  service_watchdog: "configuration",
  web_settings: "configuration",
  project_overlay: "configuration",
  identities: "configuration",
  env_secrets: "configuration",
  codex2scode: "conversation",
  execution_proxy: "models",
  litellm: "models",
  model_masking: "models",
  nsfw_filter: "models",
  model_fallback: "models",
  persistent_reasoning: "models",
  astra_bili_delta: "models",
  model_speeds: "models",
  model_promotions: "models",
  go_notices: "models",
  sidebar_multi_select: "navigation",
  action_memory: "memory",
  todo_memory: "memory",
  hierarchical_action_memory: "memory",
  hcm_v2: "memory",
  cache_aware_compaction: "memory",
} satisfies Record<Exclude<ConfigFlag.Key, "native_paths">, LabGroup>

const groups = new Map<string, LabGroup>(Object.entries(serverGroups))

// A newer server can advertise a flag this client does not know yet.
export function serverLabGroup(key: string): LabGroup {
  return groups.get(key) ?? "other"
}

export function serverLabTab(key: string) {
  if (serverLabGroup(key) === "codemode" || key === "action_memory") return "features"

  // Keep opt-in compaction with the two default-on session storage controls.
  if (key === "archive_temp_compaction") return "features"

  if (knownFlag(key) && ConfigFlag.defaultOn.has(key)) return "features"

  return "experimental"
}

export function knownFlag(key: string): key is ConfigFlag.Key {
  return Object.hasOwn(ConfigFlag.registry, key)
}

export function labTarget(key: string) {
  return `settings-lab:${key}`
}
