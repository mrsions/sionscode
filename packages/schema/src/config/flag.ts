export * as ConfigFlag from "./flag.js"

/** The `OPENCODE_FLAGS` entry that enables all flags except opt-in-only flags, as in `all,-media_blob`. */
export const wildcard = "all"

/** Keep fork additions together so Labs can identify their origin without a second list of keys. */
export const sionscode = {
  nsfw_filter: "Filter model text with a dictionary and optionally pixelate sensitive regions in images and videos. Off by default.",
  model_masking: "Replace matching text before sending it to models and restore the original in replies and tool calls. Off by default.",
  model_fallback: "Try connected accounts in order, then other enabled models, when a chat model runs out of quota.",
  persistent_reasoning:
    "Add ∞ Persistent to GPT-6.3 Astra’s reasoning efforts. Set the time limit in Configuration (default: 24 hours, maximum: 30 days). Longer tasks can use more tokens and cost more. Off by default.",
  astra_bili_delta:
    "On compatible Responses HTTP requests, Bili can send only new items after acknowledgement (Bili 0.1.219: storage.unified=full, rollout.features.egressPlane=true and rollout.features.pluginEnvelope=true). Unsupported requests use full history. WebSockets alternate full and incremental requests in a separate history until compression (requires rollout.features.wsDeltaContinuation=true). Off by default.",
  workspace_temp:
    "Store local session temporary files and default image and video outputs in .sionscode/TEMP under the workspace root. Turn off to use the global temporary folder.",
  session_temp_cleanup: "Delete session temporary files on deletion. After 7 days in the archive, remove files unchanged for 7 days.",
  archive_temp_compaction: "Immediately remove dependency caches, Unity Library and Temp folders, and unchanged Git files from session temporary folders on archive. Requires session temporary file cleanup.",
  close_worktree: "Back up local changes, remove the linked Git worktree, and archive the current session.",
  profile_import: "Use scode migration to move Sions and OpenCode settings and sessions into sionscode, or scode import to copy a profile or Claude Code and Codex conversations.",
  native_paths: "Open files and folders on an explicitly selected local server or paired worker from the web UI.",
  action_memory:
    "Remember work even when it is too short to fold. Search attempts, failures and results across sessions in this project and reopen the original messages.",
  // Index and fold by task only when action_memory && todo && todo_memory.
  todo_memory:
    "Group actions by task when Action memory and Task list tool are both on. Turn this off to group actions by request.",
  hierarchical_action_memory: "Fold related completed tasks into feature and topic summaries. Requires action memory, the task list and both task and goal grouping.",
  hcm_v2:
    "Keep corrections, unfinished work and check results. With no external compressor, HCM summarizes previously compressed conversations on first resume and makes room near the context limit, even if automatic compaction is off. Requires Action memory.",
  cache_aware_compaction:
    "When the current model’s prompt cache is likely still valid, use that model for summaries. Otherwise use the configured compaction model. Also applies to enabled action summaries.",
  marketplace: "Browse and install recommended skills, plugins and MCP servers for all projects on this server.",
  catalog_discovery:
    "List MCP servers and skills with individual summaries, expose selected items in full, and search the rest on demand.",
  codex2scode: "Forward Codex prompts to a linked scode session. Run scode codex2scode install and trust the hooks in Codex.",
  execution_proxy: "Route Claude Agent model calls and explicitly launched Gemini CLI through a local execution proxy.",
  shell_noninteractive:
    "Keep pipe-backed shell commands from waiting for interactive prompts, editors or pagers. Interactive terminals keep their own settings.",
  service_update_prompt: "Offer pending service updates in the web app and allow installation when active work finishes.",
  restart_after_update: "Restart the background service after an automatic update when the service is idle.",
  service_watchdog: "Restart the background service if it exits unexpectedly after `scode service start`.",
  web_settings: "Inspect configuration sources and edit supported fields from web settings.",
} as const satisfies Record<string, string>

/**
 * `defaultOn` preferences are enabled on every channel. Other flags default to on
 * in local and dev builds and off in releases, except for `optInOnly` flags, which must be
 * named explicitly in `experimental.<key>` or `OPENCODE_FLAGS`. Read a flag with Core's `Flag.enabled("<key>")`.
 */
export const registry = {
  ...sionscode,
  todo: "Track a task list and its progress with the todowrite tool.",
  media_blob: "Store new session media once in a deduplicated blob table instead of inline in every message row.",
  artifacts: "Enable experimental artifacts backed by pluggable providers.",
  console_watches:
    "Watch Slack threads, GitHub pull requests, issues, commits and Actions runs, and the workspace's MCP servers' events through OpenCode Console, and wake sessions when they change.",
  model_promotions:
    "Send a model's promotion from models.dev with it (free, or a share off its price until a day), for the model picker to show what's on offer.",
  model_speeds:
    "Offer a model's faster and slower service tiers (fast, flex…) as speeds of that model: one entry in the model picker with a speed selector, instead of a separate entry per tier such as gpt-5.5-fast.",
  full_codemode: "Enable the full Code Mode work in progress.",
  codemode_repl:
    "Keep Code Mode top-level declarations alive across execute calls within a session, persisted to SQLite with lazy unloading of cold bindings. Requires full_codemode.",
  codemode_agents:
    "Let Code Mode scripts start subagents with agent() and make single model calls with llm(), each optionally returning a value checked against a schema, so one script can fan work out, verify it and combine the results.",
  machines: "Let a tool path name a machine, as in gpu:/work/train.py, and act on that machine's files and processes.",
  home_memory:
    "Give sessions a shared global memory/, docs/ and scripts/ workspace the agent can use freely, tidied by a daily maintenance session that reads recent conversations across projects.",
  project_overlay:
    "Load a personal config dir for each project from ~/.config/sionscode/project/<project-id>/, read like an extra .sionscode dir that ranks above the repo's own.",
  opencode_api:
    'Let Code Mode scripts call the OpenCode HTTP API with fetch("opencode:///api/..."), in-process and already signed in, with calls checked as the equivalent opencode api shell command. On by default in local and dev builds and unavailable in releases.',
  compaction_jobs:
    "List a session's subagents, with their session IDs, and its running background jobs in its compaction checkpoints, so the agent can still continue or account for them after compacting.",
  sqlite_fts:
    "Build an SQLite full-text index of session titles and message text in the background, and enable the opencode.session.search and opencode.session.read tools. The index covers every session in the database and starts while any loaded location enables it; SQLite keeps it current from then on, also after this is turned off.",
  litellm:
    "Offer LiteLLM in /connect, by signing in through the proxy or with a key, and load the models it allows with their limits, tool and image support.",
  go_notices:
    "Show OpenCode Go refusals and usage limits as notices with the next step OpenCode Console offers, such as renewing Go, paying for next month, updating the payment method, resuming Go, turning on Use balance, adding balance or upgrading to Go Plus.",
  browser_stream_tunnel:
    "Stream remote desktop browser TCP traffic over one prewarmed, ticket-authenticated binary WebSocket per live browser attachment instead of per-chunk RPC.",
  identities:
    "Let providers and remote MCP servers name an identity from `identities`, a company sign-in (OpenID Connect) or a token command, and send its token as a bearer token.",
  rich_media:
    "In the TUI, show videos inline, in a fullscreen viewer and in picture-in-picture, and attach videos to prompts.",
  mcp_apps:
    "Show MCP Apps (the io.modelcontextprotocol/ui extension) in the desktop app: the interactive view an MCP server attaches to a tool draws in a sandboxed frame under the call, and can call that server's tools with the session's permissions. Tools the server shows only to its app are hidden from the model.",
  sidebar_multi_select:
    "In the desktop and web app sidebar, select several sessions or tabs with shift-click and cmd/ctrl-click and act on them together: archive, delete, pin, mute, mark read, regenerate titles and close tabs.",
  env_secrets:
    "Store write-only environment secrets, inject them into shell commands and scrub them from tool output. Off by default in every build, including local and dev; opt in with OPENCODE_FLAGS=env_secrets or experimental.env_secrets: true.",
} as const satisfies Record<string, string>
export type Key = keyof typeof registry

/** Flags the server reports to clients at `GET /api/experimental/flag`, so they can adapt their UI. */
export const ui: readonly Key[] = [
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
]

export const graduated: ReadonlySet<Key> = new Set(["native_paths"])

export const defaultOn: ReadonlySet<Key> = new Set([
  ...graduated,
  "workspace_temp",
  "session_temp_cleanup",
  "close_worktree",
  "profile_import",
  "catalog_discovery",
  "web_settings",
  "service_update_prompt",
  "restart_after_update",
  "service_watchdog",
  "todo",
  "todo_memory",
  "media_blob",
  "artifacts",
  "machines",
  "project_overlay",
  "compaction_jobs",
  "sqlite_fts",
  "sidebar_multi_select",
])

export const optInOnly: ReadonlySet<Key> = new Set([
  "nsfw_filter",
  "model_masking",
  "model_fallback",
  "persistent_reasoning",
  "astra_bili_delta",
  "archive_temp_compaction",
  "env_secrets",
  "model_speeds",
  "action_memory",
  "hierarchical_action_memory",
  "hcm_v2",
  "cache_aware_compaction",
  "codex2scode",
  "execution_proxy",
])

/** Flags that stay off outside local and dev builds, whatever `OPENCODE_FLAGS` or config say. */
export const localOnly: ReadonlySet<Key> = new Set(["opencode_api"])
