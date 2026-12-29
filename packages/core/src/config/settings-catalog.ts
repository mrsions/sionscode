export * as SettingsCatalog from "./settings-catalog.js"

import { PROMPT_TITLE, PROMPT_EXPLORE, PROMPT_SUMMARY } from "../plugin/agent-prompts.js"
import { buildPrompt, NUDGE } from "../session/compaction-prompts.js"
import { ActionTrail } from "@opencode/util/action-trail"
import { Config } from "@opencode/schema/config"
import { ConfigCatalog } from "@opencode/schema/config/catalog"
import { ConfigCompaction } from "@opencode/schema/config/compaction"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { ConfigFlag } from "@opencode/schema/config/flag"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { ConfigMedia } from "@opencode/schema/config/media"
import { ConfigModel } from "@opencode/schema/config/model"
import { ConfigReference } from "@opencode/schema/config/reference"
import { ConfigToolOutput } from "@opencode/schema/config/tool-output"
import { ConfigWarming } from "@opencode/schema/config/warming"
import { ConfigWatcher } from "@opencode/schema/config/watcher"
import { ConfigWebSearch } from "@opencode/schema/config/websearch"
import { ConfigWorktree } from "@opencode/schema/config/worktree"
import { Settings } from "@opencode/schema/settings"
import { ConfigFields } from "@opencode/util/config-fields"
import { isRecord } from "@opencode/util/record"
import { Schema } from "effect"

function field(schema: Schema.ConstraintDecoder<unknown>, control: Settings.Control, defaultValue?: Schema.Json) {
  const decode = Schema.decodeUnknownOption(schema, { onExcessProperty: "error" })
  return { decode, control, defaultValue }
}

// Writable keys are opt-in. In particular a newly registered flag, secret or executable definition
// is discoverable without becoming writable by the general-purpose settings endpoint.
export const editable = new Map(
  Object.entries({
    model: field(ConfigModel.Selection, "model"),
    "agents.title.model": field(ConfigModel.Selection, "model"),
    "agents.title.system": field(Schema.NonEmptyString, "multiline", PROMPT_TITLE),
    "agents.explore.model": field(ConfigModel.Selection, "model"),
    "agents.explore.system": field(Schema.NonEmptyString, "multiline", PROMPT_EXPLORE),
    "agents.summary.model": field(ConfigModel.Selection, "model"),
    "agents.summary.system": field(Schema.NonEmptyString, "multiline", PROMPT_SUMMARY),
    "agents.compaction.model": field(ConfigModel.Selection, "model"),
    "agents.compaction.system": field(Schema.NonEmptyString, "multiline"),
    default_agent: field(Schema.NonEmptyString, "text"),
    snapshots: field(Schema.Boolean, "boolean", true),
    timezone: field(Schema.NonEmptyString, "text"),
    persistent_max_hours: field(Config.Info.fields.persistent_max_hours, "number", Config.defaultPersistentMaxHours),
    automations: field(Schema.Boolean, "boolean", true),
    warming: field(ConfigWarming.Warming, "warming", false),
    "catalog.summary_model": field(ConfigModel.Selection, "model"),
    "catalog.summary_prompt": field(Schema.NonEmptyString, "multiline", ConfigCatalog.defaultSummaryPrompt),
    "catalog.summary_chars": field(
      ConfigCatalog.Info.fields.summary_chars,
      "number",
      ConfigCatalog.defaultSummaryChars,
    ),
    "catalog.full_mcp": field(ConfigCatalog.Info.fields.full_mcp, "list", []),
    "catalog.pinned_tools": field(ConfigCatalog.Info.fields.pinned_tools, "list", []),
    "catalog.pinned_resources": field(ConfigCatalog.Info.fields.pinned_resources, "list", []),
    "catalog.pinned_templates": field(ConfigCatalog.Info.fields.pinned_templates, "list", []),
    "catalog.pinned_prompts": field(ConfigCatalog.Info.fields.pinned_prompts, "list", []),
    "catalog.mcp_notes": field(ConfigCatalog.Info.fields.mcp_notes, "mcp-notes", {}),
    "catalog.full_skills": field(ConfigCatalog.Info.fields.full_skills, "list", []),
    "compaction.auto": field(ConfigCompaction.Info.fields.auto, "boolean", true),
    "compaction.background": field(ConfigCompaction.Info.fields.background, "boolean", true),
    "compaction.keep.tokens": field(ConfigCompaction.Keep.fields.tokens, "number", 15000),
    "compaction.buffer": field(ConfigCompaction.Info.fields.buffer, "buffer"),
    "compaction.summary.model": field(ConfigCompaction.Summary.fields.model, "model"),
    "compaction.summary.fallback": field(ConfigCompaction.Summary.fields.fallback, "text", "agent"),
    "compaction.summary.prompt": field(
      ConfigCompaction.Summary.fields.prompt,
      "multiline",
      buildPrompt(false, false, true),
    ),
    "compaction.summary.update_prompt": field(
      ConfigCompaction.Summary.fields.update_prompt,
      "multiline",
      buildPrompt(true, false, true),
    ),
    "compaction.summary.headings": field(ConfigCompaction.Summary.fields.headings, "list"),
    "compaction.summary.retry_prompt": field(ConfigCompaction.Summary.fields.retry_prompt, "multiline", NUDGE),
    "compaction.summary.max_output_tokens": field(ConfigCompaction.Summary.fields.max_output_tokens, "number"),
    "compaction.action_memory.instruction": field(
      ConfigCompaction.ActionMemory.fields.instruction,
      "multiline",
      ActionTrail.instruction,
    ),
    "compaction.action_memory.max_depth": field(ConfigCompaction.ActionMemory.fields.max_depth, "number", 3),
    "compaction.action_memory.group_by_goal": field(
      ConfigCompaction.ActionMemory.fields.group_by_goal,
      "boolean",
      true,
    ),
    "compaction.action_memory.apply_when": field(ConfigCompaction.ActionMemory.fields.apply_when, "text", "economic"),
    "compaction.action_memory.idle_minutes": field(ConfigCompaction.ActionMemory.fields.idle_minutes, "number", 4),
    "compaction.action_memory.reuse_requests": field(ConfigCompaction.ActionMemory.fields.reuse_requests, "number", 3),
    "compaction.action_memory.precompute": field(ConfigCompaction.ActionMemory.fields.precompute, "boolean", false),
    "compaction.action_memory.model": field(ConfigCompaction.ActionMemory.fields.model, "model"),
    "compaction.action_memory.max_output_tokens": field(ConfigCompaction.ActionMemory.fields.max_output_tokens, "number", 384),
    "compaction.action_memory.cache_margin_ms": field(ConfigCompaction.ActionMemory.fields.cache_margin_ms, "number", 30000),
    "compaction.action_memory.protect_messages": field(ConfigCompaction.ActionMemory.fields.protect_messages, "number", 4),
    "compaction.action_memory.range_messages": field(ConfigCompaction.ActionMemory.fields.range_messages, "number", 3),
    "compaction.action_memory.min_saved_tokens": field(ConfigCompaction.ActionMemory.fields.min_saved_tokens, "number", 512),
    "compaction.action_memory.sampling": field(ConfigCompaction.ActionMemory.fields.sampling, "text", "uniform"),
    "compaction.action_memory.kinds": field(ConfigCompaction.ActionMemory.fields.kinds, "list", [
      "user",
      "assistant",
      "tool",
      "shell",
    ]),
    "compaction.action_memory.keywords": field(ConfigCompaction.ActionMemory.fields.keywords, "list", []),
    "compaction.action_memory.max_cues": field(ConfigCompaction.ActionMemory.fields.max_cues, "number", 32),
    "compaction.action_memory.cue_chars": field(ConfigCompaction.ActionMemory.fields.cue_chars, "number"),
    "compaction.action_memory.recall_messages": field(
      ConfigCompaction.ActionMemory.fields.recall_messages,
      "number",
      3,
    ),
    "compaction.gemini.model": field(ConfigCompaction.Gemini.fields.model, "text"),
    "compaction.gemini.prompt": field(ConfigCompaction.Gemini.fields.prompt, "multiline"),
    "compaction.gemini.max_edit_bytes": field(ConfigCompaction.Gemini.fields.max_edit_bytes, "number", 8388608),
    "compaction.precompute.lead_tokens": field(ConfigCompaction.Precompute.fields.lead_tokens, "number", 60000),
    "compaction.precompute.cache_margin_ms": field(ConfigCompaction.Precompute.fields.cache_margin_ms, "number", 30000),
    "compaction.precompute.tail_percent": field(ConfigCompaction.Precompute.fields.tail_percent, "number", 40),
    "compaction.precompute.max_failures": field(ConfigCompaction.Precompute.fields.max_failures, "number", 2),
    "worktree.directory": field(ConfigWorktree.Info.fields.directory, "text"),
    "watcher.ignore": field(ConfigWatcher.Info.fields.ignore, "list", []),
    "media.image.auto_resize": field(ConfigMedia.Image.fields.auto_resize, "boolean", true),
    "media.image.max_width": field(ConfigMedia.Image.fields.max_width, "number", 2000),
    "media.image.max_height": field(ConfigMedia.Image.fields.max_height, "number", 2000),
    "media.image.max_base64_bytes": field(ConfigMedia.Image.fields.max_base64_bytes, "number", 5 * 1024 * 1024),
    "tool_output.max_lines": field(ConfigToolOutput.Info.fields.max_lines, "number", 2000),
    "tool_output.max_bytes": field(ConfigToolOutput.Info.fields.max_bytes, "number", 50 * 1024),
    "mcp.timeout.startup": field(ConfigMCP.Timeout.fields.startup, "number"),
    "mcp.timeout.catalog": field(ConfigMCP.Timeout.fields.catalog, "number"),
    "mcp.timeout.execution": field(ConfigMCP.Timeout.fields.execution, "number"),
    "experimental.subagent_depth": field(ConfigExperimental.Info.fields.subagent_depth, "number", 1),
    "experimental.image_generate.model": field(ConfigModel.Selection, "model"),
    "experimental.video_generate.model": field(ConfigModel.Selection, "model"),
    websearch: field(ConfigWebSearch.Selection, "websearch"),
  }),
)

// Only the local arm is editable here. Git references have an external fetch lifecycle.
const localPath = Schema.NonEmptyString.check(
  Schema.makeFilter(
    (value) =>
      value.trim().length > 0 && !/^(?:[a-z][\w+.-]*:\/\/|git@|\/\/|\\\\)/i.test(value) && !value.includes("\0"),
  ),
)
const localReference = field(
  Schema.Union([
    localPath.check(
      Schema.makeFilter((value) => value.startsWith(".") || value.startsWith("/") || value.startsWith("~")),
    ),
    Schema.Struct({ ...ConfigReference.Local.fields, path: localPath }),
  ]),
  "reference",
)

const labSwitch = field(Schema.Boolean, "boolean")
export function labEditor(key: string) {
  if (key.startsWith("experimental.") && Object.hasOwn(ConfigFlag.registry, key.slice("experimental.".length)))
    return labSwitch
}

export function editor(key: string) {
  return Settings.referenceName(key) === undefined ? editable.get(key) : localReference
}

const aliases = new Map<string, string[]>(
  Object.entries({
    snapshots: ["snapshot"],
    media: ["attachment"],
    providers: ["provider"],
    references: ["reference"],
    commands: ["command"],
    agents: ["agent", "mode", "small_model"],
    permissions: ["permission", "tools"],
    plugins: ["plugin"],
    policies: ["experimental.policies"],
    skills: ["skills.paths", "skills.urls"],
    "mcp.timeout.catalog": ["experimental.mcp_timeout"],
    "mcp.timeout.execution": ["experimental.mcp_timeout"],
    "compaction.keep.tokens": ["compaction.preserve_recent_tokens"],
    "compaction.buffer": ["compaction.reserved"],
    update: ["autoupdate"],
    share: ["autoshare"],
  }),
)

let catalog: readonly Settings.Field[] | undefined

export function list(jobs = true): readonly Settings.Field[] {
  if (!jobs)
    return list().map((field) => {
      if (field.key !== "compaction.summary.prompt" && field.key !== "compaction.summary.update_prompt") return field
      return new Settings.Field({
        ...field,
        defaultValue: buildPrompt(field.key === "compaction.summary.update_prompt"),
      })
    })
  if (catalog) return catalog
  const fields = ConfigFields.inventory(Config.Info)
  const flags = new Set(Object.keys(ConfigFlag.registry).map((key) => "experimental." + key))
  const groups = [...new Set([...Object.keys(Config.Info.fields), ...editable.keys(), ...flags])]
  catalog = groups.map((key) => {
    const editor = editable.get(key)
    const access = editor
      ? "edit"
      : flags.has(key)
        ? "flag"
        : key === "$schema"
          ? "metadata"
          : key === "policies"
            ? "managed"
            : ["share", "enterprise", "username"].includes(key)
              ? "compatibility"
              : key === "shell"
                ? "existing"
                : "file"
    return new Settings.Field({
      key,
      access,
      description: fields.description(key),
      control: editor?.control,
      defaultValue: editor?.defaultValue,
      ...fields.children(key),
      aliases: aliases.get(key),
    })
  })
  return catalog
}

let templates: ReadonlyMap<string, readonly string[]> | undefined

/** Report only known schema paths. For example a credential header contributes "headers.*", never its name or value. */
export function declared(info: Config.Info) {
  templates ??= new Map(
    list()
      .flatMap((field) => [field.key, ...field.paths])
      .map((key) => [key, key.replaceAll("[]", ".[]").split(".")]),
  )
  return Array.from(templates).flatMap(([key, steps]) => (present(info, steps, 0) ? [key] : []))
}

function present(value: unknown, steps: readonly string[], index: number): boolean {
  if (value === undefined) return false
  if (index === steps.length) return true
  const step = steps[index]
  if (step === "[]") return Array.isArray(value) && value.some((item) => present(item, steps, index + 1))
  if (!isRecord(value)) return false
  if (step === "*") return Object.values(value).some((item) => present(item, steps, index + 1))
  return Object.hasOwn(value, step) && present(value[step], steps, index + 1)
}
