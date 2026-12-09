import { configurationDescriptions } from "@/runtime/i18n/en"
import { pageLabels } from "../pages"
import type { SettingsHostView } from "../route"
import type { SettingsField } from "./machine"
import type { useLanguage } from "@/runtime/i18n/language"

type Translate = ReturnType<typeof useLanguage>["t"]

export function configurationPageLabel(translate: Translate, page: SettingsHostView) {
  if (page.type === "project" && page.tab === "general") return translate("settings.general.section.general")
  const tab = translate(pageLabels[page.tab])

  if (page.tab !== "extensions" || !page.subtab) return tab

  const subtab =
    page.subtab === "lsps"
      ? "project.settings.extensions.tab.lsps"
      : (`settings.extensions.tab.${page.subtab}` as const)

  return `${tab} / ${translate(subtab)}`
}

export const configurationLabels = new Map<string, Parameters<Translate>[0]>([
  ["experimental.native_paths", "settings.configuration.key.experimental.native_paths"],
  ["experimental.web_settings", "settings.configuration.title"],
  ["experimental.todo", "settings.configuration.key.experimental.todo"],
  ["experimental.media_blob", "settings.configuration.key.experimental.media_blob"],
  ["experimental.artifacts", "settings.configuration.key.experimental.artifacts"],
  ["experimental.console_watches", "settings.configuration.key.experimental.console_watches"],
  ["experimental.full_codemode", "settings.configuration.key.experimental.full_codemode"],
  ["experimental.codemode_repl", "settings.configuration.key.experimental.codemode_repl"],
  ["experimental.codemode_agents", "settings.configuration.key.experimental.codemode_agents"],
  ["experimental.machines", "settings.configuration.key.experimental.machines"],
  ["experimental.home_memory", "settings.configuration.key.experimental.home_memory"],
  ["experimental.project_overlay", "settings.configuration.key.experimental.project_overlay"],
  ["experimental.opencode_api", "settings.configuration.key.experimental.opencode_api"],
  ["experimental.mcp_skills", "settings.configuration.key.experimental.mcp_skills"],
  ["experimental.compaction_jobs", "settings.configuration.key.experimental.compaction_jobs"],
  ["experimental.sqlite_fts", "settings.configuration.key.experimental.sqlite_fts"],
  ["experimental.google_ai_plan", "settings.configuration.key.experimental.google_ai_plan"],
  ["experimental.browser_stream_tunnel", "settings.configuration.key.experimental.browser_stream_tunnel"],
  ["experimental.rich_media", "settings.configuration.key.experimental.rich_media"],
  ["experimental.machine_relays", "settings.configuration.key.experimental.machine_relays"],
  ["agents.title.model", "settings.models.titleModel.title"],
  ["cli.$schema", "settings.configuration.key.cli.$schema"],
  ["cli.theme", "settings.configuration.key.cli.theme"],
  ["cli.keybinds", "settings.configuration.key.cli.keybinds"],
  ["cli.plugins", "settings.configuration.key.cli.plugins"],
  ["cli.leader", "settings.configuration.key.cli.leader"],
  ["cli.scroll", "settings.configuration.key.cli.scroll"],
  ["cli.attention", "settings.configuration.key.cli.attention"],
  ["cli.diffs", "settings.configuration.key.cli.diffs"],
  ["cli.terminal", "settings.configuration.key.cli.terminal"],
  ["cli.prompt", "settings.configuration.key.cli.prompt"],
  ["cli.session", "settings.configuration.key.cli.session"],
  ["cli.tabs", "settings.configuration.key.cli.tabs"],
  ["cli.mini", "settings.configuration.key.cli.mini"],
  ["cli.debug", "settings.configuration.key.cli.debug"],
  ["cli.experimental", "settings.configuration.key.cli.experimental"],
  ["cli.animations", "settings.configuration.key.cli.animations"],
  ["cli.highlights", "settings.configuration.key.cli.highlights"],
  ["cli.mouse", "settings.configuration.key.cli.mouse"],
  ["cli.cursor", "settings.configuration.key.cli.cursor"],
  ["service.updateSchedule", "settings.configuration.key.service.updateSchedule"],
  ["service.disabled", "settings.configuration.key.service.disabled"],
  ["service.remote", "settings.configuration.key.service.remote"],
  ["service.remoteAccepted", "settings.configuration.key.service.remoteAccepted"],
  ["service.hostname", "settings.configuration.key.service.hostname"],
  ["service.port", "settings.configuration.key.service.port"],
  ["service.password", "settings.configuration.key.service.password"],
  ["service.cors", "settings.configuration.key.service.cors"],
  ["service.env", "settings.configuration.key.service.env"],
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

export function configurationLabel(translate: Translate, key: string, fallback = key) {
  const label = configurationLabels.get(key)

  return label ? translate(label) : fallback
}

type DescriptionKey = keyof typeof configurationDescriptions

const descriptions = new Map<string, DescriptionKey>()

for (const key in configurationDescriptions) {
  // SAFETY: the keys come from this static dictionary.
  const label = key as DescriptionKey
  descriptions.set(configurationDescriptions[label], label)
}

// Match the server's wording so a newer server's guidance stays intact.
export function configurationDescription(translate: Translate, source = "") {
  const key = descriptions.get(source)

  return key ? translate(key) : source
}

const guidance = new Map<string, Parameters<Translate>[0]>([
  ["compaction.auto", "settings.configuration.guide.compaction.auto"],
  ["compaction.keep.tokens", "settings.configuration.guide.compaction.keep.tokens"],
  ["media.image.auto_resize", "settings.configuration.guide.media.image.auto_resize"],
  ["media.image.max_width", "settings.configuration.guide.media.image.max_width"],
  ["media.image.max_height", "settings.configuration.guide.media.image.max_height"],
  ["media.image.max_base64_bytes", "settings.configuration.guide.media.image.max_base64_bytes"],
  ["watcher.ignore", "settings.configuration.guide.watcher.ignore"],
  ["tool_output.max_lines", "settings.configuration.guide.tool_output.max_lines"],
  ["tool_output.max_bytes", "settings.configuration.guide.tool_output.max_bytes"],
  ["providers", "settings.configuration.guide.providers"],
  ["mcp.timeout.startup", "settings.configuration.guide.mcp.timeout.startup"],
  ["mcp.timeout.catalog", "settings.configuration.guide.mcp.timeout.catalog"],
  ["mcp.timeout.execution", "settings.configuration.guide.mcp.timeout.execution"],
  ["timezone", "settings.configuration.guide.timezone"],
  ["automations", "settings.configuration.guide.automations"],
  ["experimental.subagent_depth", "settings.configuration.guide.experimental.subagent_depth"],
  ["experimental.machine_relays", "settings.configuration.guide.experimental.machine_relays"],
])

export function configurationGuidance(translate: Translate, field: SettingsField) {
  const key = guidance.get(field.key)

  if (key) return translate(key)

  if (field.control === "reference") return translate("settings.configuration.referenceGuidance")

  if (field.description) return configurationDescription(translate, field.description)
  const fallback = `settings.configuration.detail.${field.key}` as const

  // SAFETY: only an own key of the static description dictionary is passed to translate.
  return Object.hasOwn(configurationDescriptions, fallback) ? translate(fallback as DescriptionKey) : ""
}

const units = new Map<string, Parameters<Translate>[0]>([
  ["mcp.timeout.startup", "settings.configuration.unit.ms"],
  ["mcp.timeout.catalog", "settings.configuration.unit.ms"],
  ["mcp.timeout.execution", "settings.configuration.unit.ms"],
  ["media.image.max_width", "settings.configuration.unit.px"],
  ["media.image.max_height", "settings.configuration.unit.px"],
  ["media.image.max_base64_bytes", "settings.configuration.unit.bytes"],
  ["tool_output.max_bytes", "settings.configuration.unit.bytes"],
  ["tool_output.max_lines", "settings.configuration.unit.lines"],
  ["compaction.keep.tokens", "settings.configuration.unit.tokens"],
  ["compaction.buffer", "settings.configuration.unit.buffer"],
  ["experimental.subagent_depth", "settings.configuration.unit.levels"],
])

export function configurationUnit(translate: Translate, key: string) {
  const unit = units.get(key)

  return unit && translate(unit)
}
