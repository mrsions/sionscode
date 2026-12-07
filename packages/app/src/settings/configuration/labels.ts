import type { useLanguage } from "@/runtime/i18n/language"

type Translate = ReturnType<typeof useLanguage>["t"]

export const configurationLabels = new Map<string, Parameters<Translate>[0]>([
  ["$schema", "settings.configuration.key.$schema"],
  ["shell", "settings.configuration.key.shell"],
  ["model", "settings.configuration.key.model"],
  ["default_agent", "settings.configuration.key.default_agent"],
  ["update", "settings.configuration.key.update"],
  ["share", "settings.configuration.key.share"],
  ["enterprise", "settings.configuration.key.enterprise"],
  ["username", "settings.configuration.key.username"],
  ["timezone", "settings.configuration.key.timezone"],
  ["automations", "settings.configuration.key.automations"],
  ["permissions", "settings.configuration.key.permissions"],
  ["policies", "settings.configuration.key.policies"],
  ["agents", "settings.configuration.key.agents"],
  ["snapshots", "settings.configuration.key.snapshots"],
  ["watcher", "settings.configuration.key.watcher"],
  ["formatter", "settings.configuration.key.formatter"],
  ["lsp", "settings.configuration.key.lsp"],
  ["media", "settings.configuration.key.media"],
  ["tool_output", "settings.configuration.key.tool_output"],
  ["mcp", "settings.configuration.key.mcp"],
  ["compaction", "settings.configuration.key.compaction"],
  ["skills", "settings.configuration.key.skills"],
  ["commands", "settings.configuration.key.commands"],
  ["instructions", "settings.configuration.key.instructions"],
  ["references", "settings.configuration.key.references"],
  ["websearch", "settings.configuration.key.websearch"],
  ["plugins", "settings.configuration.key.plugins"],
  ["worktree", "settings.configuration.key.worktree"],
  ["warming", "settings.configuration.key.warming"],
  ["providers", "settings.configuration.key.providers"],
  ["experimental", "settings.configuration.key.experimental"],
  ["compaction.auto", "settings.configuration.key.compaction.auto"],
  ["compaction.background", "settings.configuration.key.compaction.background"],
  ["compaction.keep.tokens", "settings.configuration.key.compaction.keep.tokens"],
  ["compaction.buffer", "settings.configuration.key.compaction.buffer"],
  ["worktree.directory", "settings.configuration.key.worktree.directory"],
  ["watcher.ignore", "settings.configuration.key.watcher.ignore"],
  ["media.image.auto_resize", "settings.configuration.key.media.image.auto_resize"],
  ["media.image.max_width", "settings.configuration.key.media.image.max_width"],
  ["media.image.max_height", "settings.configuration.key.media.image.max_height"],
  ["media.image.max_base64_bytes", "settings.configuration.key.media.image.max_base64_bytes"],
  ["tool_output.max_lines", "settings.configuration.key.tool_output.max_lines"],
  ["tool_output.max_bytes", "settings.configuration.key.tool_output.max_bytes"],
  ["mcp.timeout.startup", "settings.configuration.key.mcp.timeout.startup"],
  ["mcp.timeout.catalog", "settings.configuration.key.mcp.timeout.catalog"],
  ["mcp.timeout.execution", "settings.configuration.key.mcp.timeout.execution"],
  ["experimental.subagent_depth", "settings.configuration.key.experimental.subagent_depth"],
  ["experimental.image_generate.model", "settings.configuration.key.experimental.image_generate.model"],
  ["experimental.video_generate.model", "settings.configuration.key.experimental.video_generate.model"],
])

export function configurationLabel(translate: Translate, key: string) {
  const label = configurationLabels.get(key)

  return label ? translate(label) : key
}
