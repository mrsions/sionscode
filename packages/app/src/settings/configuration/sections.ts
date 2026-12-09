import type { SettingsHostView, SettingsProjectTab, SettingsRootTab, SettingsView } from "../route"
import type { SettingsField, SettingsInspection } from "./machine"

type Page = { tab: SettingsRootTab; subtab?: SettingsView["subtab"] }

type Section = {
  name: string
  global: Page
  project?: { tab: SettingsProjectTab; subtab?: SettingsView["subtab"] }
  keys: readonly string[]
}

const general = { tab: "general" } as const

const projects = { tab: "projects" } as const

const workspaces = { tab: "workspaces" } as const

const mcps = { tab: "extensions", subtab: "mcps" } as const

const skills = { tab: "extensions", subtab: "skills" } as const

const plugins = { tab: "extensions", subtab: "plugins" } as const

const tools = { tab: "extensions", subtab: "tools" } as const

// An owner is always in the scope being inspected. In particular, a project override never links to a server control.
const sections = [
  {
    name: "compaction",
    global: general,
    project: general,
    keys: ["compaction.auto", "compaction.background", "compaction.keep.tokens", "compaction.buffer"],
  },
  {
    name: "images",
    global: general,
    project: general,
    keys: [
      "media.image.auto_resize",
      "media.image.max_width",
      "media.image.max_height",
      "media.image.max_base64_bytes",
    ],
  },
  {
    name: "agents",
    global: general,
    project: general,
    keys: ["default_agent", "experimental.subagent_depth", "agents"],
  },
  { name: "permissions", global: general, project: general, keys: ["permissions", "policies"] },
  { name: "automation", global: general, project: general, keys: ["automations", "timezone"] },
  { name: "providers", global: { tab: "providers" }, keys: ["providers"] },
  { name: "models", global: { tab: "models" }, project: general, keys: ["model"] },
  {
    name: "generation",
    global: { tab: "models" },
    project: general,
    keys: ["experimental.image_generate.model", "experimental.video_generate.model"],
  },
  {
    name: "timeouts",
    global: mcps,
    project: mcps,
    keys: ["mcp.timeout.startup", "mcp.timeout.catalog", "mcp.timeout.execution"],
  },
  { name: "skills", global: skills, project: skills, keys: ["skills"] },
  { name: "plugins", global: plugins, project: plugins, keys: ["plugins"] },
  {
    name: "tools",
    global: tools,
    project: tools,
    keys: ["websearch", "tool_output.max_lines", "tool_output.max_bytes", "commands"],
  },
  { name: "instructions", global: projects, project: general, keys: ["instructions", "references"] },
  { name: "files", global: projects, project: general, keys: ["watcher.ignore", "snapshots"] },
  { name: "code", global: projects, project: { tab: "extensions", subtab: "lsps" }, keys: ["lsp", "formatter"] },
  { name: "worktrees", global: workspaces, project: workspaces, keys: ["worktree.directory"] },
  { name: "connection", global: { tab: "servers" }, keys: ["experimental.machine_relays"] },
] as const satisfies readonly Section[]

function sectionFor(key: string) {
  return sections.find((section) =>
    section.keys.some((item) => item === key || (item === "references" && key.startsWith("references."))),
  )
}

function pageFor(section: Section, scope: SettingsInspection["scope"]) {
  return scope === "global" ? section.global : section.project
}

/** Catalogs also contain container keys. Only expose a nested file setting if the server actually advertises it. */
export function configurationFields(fields: readonly SettingsField[]) {
  const key = "experimental.machine_relays"
  const parent = fields.find((field) => field.key === "experimental")

  if (!parent?.paths.includes(key) || fields.some((field) => field.key === key)) return fields

  return [
    ...fields,
    { key, access: "file", description: parent.pathDescriptions?.[key], paths: [] } satisfies SettingsField,
  ]
}

export function ownerSections(fields: readonly SettingsField[], view: SettingsView) {
  const subtab = view.tab === "extensions" ? (view.subtab ?? "mcps") : undefined

  return sections.flatMap((section) => {
    const page = pageFor(section, view.type === "root" ? "global" : "project")

    if (page?.tab !== view.tab || page.subtab !== subtab) return []

    const members = section.keys.flatMap((key) =>
      fields.filter((field) => field.key === key || (key === "references" && field.key.startsWith("references."))),
    )

    return members.length ? [{ name: section.name, fields: members }] : []
  })
}

export function labTarget(key: string) {
  return `settings-lab:${key}`
}

export function configurationDestination(
  view: SettingsHostView,
  field: SettingsField,
  switches: ReadonlySet<string> | undefined,
  hasShellControl: boolean,
): SettingsHostView | undefined {
  if (view.type === "root") {
    if (field.access === "existing" && field.key === "shell" && hasShellControl)
      return { ...view, tab: "servers", target: "settings-shell", subtab: undefined }

    if (field.access === "existing" && field.key === "agents.title.model")
      return { ...view, tab: "models", target: "settings-title-model", subtab: undefined }

    if (field.access === "flag" && field.key.startsWith("experimental.")) {
      const key = field.key.slice("experimental.".length)

      if (switches?.has(key)) return { ...view, tab: "experimental", target: labTarget(key), subtab: undefined }
    }
  }

  const section: Section | undefined = sectionFor(field.key)

  if (!section) return
  const target = `config:${field.key}`

  if (view.type === "root") return { ...view, ...section.global, subtab: section.global.subtab, target }

  if (section.project) return { ...view, ...section.project, subtab: section.project.subtab, target }
}
