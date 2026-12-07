export * as SettingsCatalog from "./settings-catalog.js"

import { Config } from "@opencode/schema/config"
import { ConfigCompaction } from "@opencode/schema/config/compaction"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { ConfigFlag } from "@opencode/schema/config/flag"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { ConfigMedia } from "@opencode/schema/config/media"
import { ConfigModel } from "@opencode/schema/config/model"
import { ConfigReference } from "@opencode/schema/config/reference"
import { ConfigToolOutput } from "@opencode/schema/config/tool-output"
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
    default_agent: field(Schema.NonEmptyString, "text"),
    snapshots: field(Schema.Boolean, "boolean", true),
    timezone: field(Schema.NonEmptyString, "text"),
    automations: field(Schema.Boolean, "boolean", true),
    "compaction.auto": field(ConfigCompaction.Info.fields.auto, "boolean", true),
    "compaction.background": field(ConfigCompaction.Info.fields.background, "boolean", true),
    "compaction.keep.tokens": field(ConfigCompaction.Keep.fields.tokens, "number", 15000),
    "compaction.buffer": field(ConfigCompaction.Info.fields.buffer, "buffer"),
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

export function list(): readonly Settings.Field[] {
  if (catalog) return catalog
  const fields = ConfigFields.inventory(Config.Info)
  const flags = new Set(Object.keys(ConfigFlag.registry).map((key) => "experimental." + key))
  const groups = [...new Set([...Object.keys(Config.Info.fields), ...editable.keys(), "agents.title.model", ...flags])]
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
              : ["shell", "agents.title.model"].includes(key)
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
