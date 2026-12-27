import type { SettingsPage } from "@opencode/plugin/gui"
import type { useLanguage } from "@/runtime/i18n/language"
import type { LocalProject } from "@/shell/state/layout"
import { displayName } from "@opencode/ui/project-avatar"
import { directoryHints } from "@/workspaces/directory-hints"
import { clientSettings, projectSettings, serverSettings } from "./search-catalog"
import { configurationDescription, configurationLabel } from "./configuration/labels"
import { configurationDestination } from "./configuration/destination"
import type { SettingsField } from "./configuration/machine"
import { labTarget, serverLabGroup, serverLabTab } from "./experimental/groups"
import { pageIcons, pageLabels } from "./pages"
import type { SettingsSearchResult } from "./search-results"
import type { SettingsPluginTab, SettingsHostView, SettingsServerTab, SettingsView } from "./surface"

export type SettingsSearchServer = {
  key: string
  name: string
  configuration?: boolean
  fields?: readonly SettingsField[]
  hasShellControl?: boolean
  labs?: readonly { key: string; description: string; enabled?: boolean }[]
  connected: boolean
  projects: readonly LocalProject[]
}

/** A plugin setting that applies to this platform. */
export type SettingsSearchPlugin = { plugin: string; value: SettingsPage }

export function settingsSearchIndex(input: {
  servers: readonly SettingsSearchServer[]
  /** The server per-server pages show; only its settings and projects are indexed. */
  selected?: string
  desktop: boolean
  linux: boolean
  browser: boolean
  mobile: boolean
  nativePaths?: boolean
  /** The New question UI is switched off, so the classic dock's settings apply. */
  classicQuestions: boolean
  /** The Model roles experiment is switched on, moving title generation and adding subagent models on Roles. */
  modelRoles?: boolean
  envSecrets?: boolean
  translate: ReturnType<typeof useLanguage>["t"]
  plugins?: readonly SettingsSearchPlugin[]
}) {
  const items: SettingsSearchResult[] = []
  const multiple = input.servers.length > 1

  const add = (
    entry: (typeof clientSettings)[number],
    view: SettingsHostView,
    owner: string,
    server?: string,
    project?: string,
    projectName?: string,
    projectHint?: string,
  ) => {
    const page =
      !server && view.tab === "general" && view.target
        ? `${input.translate(pageLabels.general)} / ${input.translate(entry.section ?? "settings.general.section.general")}`
        : input.translate(
            entry.section ??
              (view.type !== "root" && view.tab === "general"
                ? "settings.general.section.general"
                : view.tab === "servers" && multiple
                  ? "settings.tab.servers"
                  : pageLabels[view.tab]),
          )

    const result: SettingsSearchResult = {
      id: JSON.stringify([server, project, view.tab, view.target, view.subtab, entry.label]),
      title: input.translate(entry.label),
      description: entry.description ? input.translate(entry.description) : "",
      keywords: entry.keywords ?? "",
      owner,
      page,
      server,
      project,
      projectName,
      projectHint,
      topLevel: !view.target && !view.subtab && !project,
      icon: pageIcons[view.tab],
      view,
    }

    items.push(result)

    return result
  }

  const plugins = input.plugins ?? []

  // Plugin entries are keyed by plugin and entry id; their copy is already translated.
  const addPlugin = (
    item: SettingsSearchPlugin,
    entry: NonNullable<SettingsPage["entries"]>[number],
    view: SettingsView,
    page: string,
    owner: string,
    server?: string,
  ) =>
    items.push({
      id: JSON.stringify([server, undefined, view.tab, view.target, undefined, `${item.plugin}:${entry.id}`]),
      title: entry.title,
      description: entry.description ?? "",
      keywords: entry.keywords ?? "",
      owner,
      page,
      server,
      topLevel: !view.target,
      // Rows placed in a host section read like the host's own rows there.
      icon: item.value.section ? pageIcons.general : (item.value.icon ?? pageIcons.extensions),
      view,
    })

  const nativePaths = input.nativePaths ?? !input.mobile
  const selected = input.servers.find((server) => server.key === input.selected)
  clientSettings.forEach((entry) => {
    if (!nativePaths && (entry.target === "settings-native-paths" || entry.target === "settings-web-sessionFolder"))
      return

    if (entry.available === "desktop" && !input.desktop) return

    if (entry.available === "web" && input.desktop) return

    if (entry.available === "linux" && !input.linux) return

    if (entry.available === "browser" && !input.browser) return

    if (entry.available === "mobile" && !input.mobile) return

    if (entry.available === "classic-questions" && !input.classicQuestions) return
    const tab = entry.target === "settings-interactive-compaction" && selected?.configuration ? "compaction" : entry.tab
    add(entry, { type: "root", tab, target: entry.target }, "")
  })
  plugins.forEach((item) => {
    const setting = item.value

    if (setting.page === "servers") return

    if (setting.page === "general") {
      const section = setting.section ? input.translate("settings.general.section.general") : setting.title

      return setting.entries?.forEach((entry) =>
        addPlugin(
          item,
          entry,
          { type: "root", tab: "general", target: entry.id },
          `${input.translate(pageLabels.general)} / ${section}`,
          "",
        ),
      )
    }

    // SAFETY: a SettingsPage without a host page is a plugin tab under its id, as `createSettingsPages().tabs` lists.
    const tab = setting.id as SettingsPluginTab
    const page = setting.entries?.find((entry) => entry.id === setting.id)
    addPlugin(item, { ...page, id: setting.id, title: setting.title }, { type: "root", tab }, setting.title, "")
    setting.entries?.forEach((entry) => {
      if (entry.id === setting.id) return
      addPlugin(item, entry, { type: "root", tab, target: entry.id }, setting.title, "")
    })
  })
  input.servers.forEach((server) => {
    // With several servers, a result names the server its page shows.
    const view = (
      tab: SettingsServerTab | "servers" | "features" | "experimental",
      target?: string,
      subtab?: SettingsView["subtab"],
    ) => ({ type: "root", tab, server: multiple ? server.key : undefined, target, subtab }) satisfies SettingsHostView

    items.push({
      id: `server:${server.key}`,
      entity: true,
      title: server.name,
      description: "",
      keywords: "",
      owner: input.translate("settings.tab.servers"),
      page: input.translate("settings.server.section.connection"),
      server: server.key,
      view: view("servers"),
    })

    if (!server.connected || server.key !== input.selected) return

    const controls = new Map<string, SettingsSearchResult>()

    for (const entry of serverSettings) {
      if (entry.available === "model-roles" && !input.modelRoles) continue

      if (entry.available === "no-model-roles" && input.modelRoles) continue

      if (entry.subtab === "marketplace" && !server.labs?.some((lab) => lab.key === "marketplace" && lab.enabled)) continue

      if (entry.tab === "masking" && !server.labs?.some((lab) => lab.key === "model_masking" && lab.enabled)) continue

      if (entry.tab === "nsfw" && !server.labs?.some((lab) => lab.key === "nsfw_filter" && lab.enabled)) continue

      if (entry.tab === "secrets" && !input.envSecrets) continue

      if (entry.target === "settings-shell" && server.hasShellControl === false) continue
      const control = add(entry, view(entry.tab, entry.target, entry.subtab), server.name, server.key)

      if (entry.target) controls.set(entry.target, control)
    }

    // Labs remain available even when the server has disabled its configuration editor.
    const switches = new Set<string>()

    for (const item of server.labs ?? []) {
      if (item.key === "native_paths") {
        if (!nativePaths) continue
        const target = "settings-native-server"
        controls.set(
          target,
          add(
            {
              tab: "servers",
              target,
              label: "nativePaths.server.title",
              description: "nativePaths.server.description",
              keywords: "native_paths SMB " + input.translate("nativePaths.mappings.title"),
            },
            view("servers", target),
            server.name,
            server.key,
          ),
        )
        continue
      }

      const key = `experimental.${item.key}`
      const group = input.translate(`settings.experimental.group.${serverLabGroup(item.key)}`)
      const target = labTarget(item.key)
      const tab = serverLabTab(item.key)

      const result: SettingsSearchResult = {
        id: JSON.stringify([server.key, tab, item.key]),
        title: configurationLabel(input.translate, key, item.key),
        description: configurationDescription(input.translate, item.description),
        keywords: key,
        owner: server.name,
        page: `${input.translate(pageLabels[tab])} / ${group}`,
        server: server.key,
        view: view(tab, target),
      }

      items.push(result)
      switches.add(item.key)
      controls.set(target, result)
    }

    if (server.configuration) {
      for (const tab of ["compaction", "prompts"] as const) {
        add(
          {
            tab,
            label: `settings.${tab}.title`,
            description: `settings.${tab}.description`,
            keywords: "compact summary prompt 요약 압축 모델",
          },
          view(tab),
          server.name,
          server.key,
        )
      }

      add(
        {
          tab: "configuration",
          label: "settings.configuration.title",
          description: "settings.configuration.description",
          keywords: "opencode.json jsonc",
        },
        view("configuration"),
        server.name,
        server.key,
      )

      let hasLinks = false

      for (const field of server.fields ?? []) {
        if (!nativePaths && field.key === "experimental.native_paths") continue

        const destination = configurationDestination(
          "global",
          field,
          switches,
          server.hasShellControl !== false,
          input.modelRoles,
        )

        const title = configurationLabel(input.translate, field.key)
        const description = configurationDescription(input.translate, field.description)

        const keywords = [
          field.key,
          ...field.paths,
          ...(field.aliases ?? []),
          ...Object.values(field.pathDescriptions ?? {}).map((text) => configurationDescription(input.translate, text)),
        ].join(" ")

        if (destination) hasLinks = true
        const control = destination && controls.get(destination.target)

        if (control) {
          control.keywords = [control.keywords, title, description, keywords].join(" ")
          continue
        }

        const tab = destination?.tab ?? "configuration"
        items.push({
          id: JSON.stringify([server.key, "configuration", field.key]),
          title,
          description,
          keywords,
          owner: server.name,
          page: input.translate(pageLabels[tab]),
          server: server.key,
          view: view(tab, destination?.target ?? `config:${field.key}`),
        })
      }

      if (hasLinks) {
        add(
          {
            tab: "configuration",
            label: "settings.configuration.showOtherTabs",
            description: "settings.configuration.showOtherTabs.description",
          },
          view("configuration", "settings-show-other-tabs"),
          server.name,
          server.key,
        )
      }
    }

    // Sections on the servers page render with each server's connection.
    plugins.forEach((item) => {
      if (item.value.page !== "servers") return
      item.value.entries?.forEach((entry) =>
        addPlugin(item, entry, view("servers", entry.id), item.value.title, server.name, server.key),
      )
    })

    const hints = directoryHints(server.projects, displayName, (project) => project.worktree)
    server.projects.forEach((project) => {
      const destination: SettingsView = {
        type: "project",
        server: server.key,
        project: project.worktree,
        tab: "general",
      }

      const name = displayName(project)
      const hint = hints.get(project.worktree)
      items.push({
        id: `project:${server.key}:${project.worktree}`,
        entity: true,
        title: name,
        description: "",
        keywords: hint ?? "",
        owner: server.name,
        page: input.translate("settings.tab.projects"),
        server: server.key,
        project: project.worktree,
        projectInfo: project,
        projectHint: hint,
        view: destination,
      })
      projectSettings.forEach((entry) => {
        if (entry.target === "settings-project-color" && project.icon?.override) return
        add(
          entry,
          { ...destination, tab: entry.tab, target: entry.target, subtab: entry.subtab },
          `${server.name} · ${name}`,
          server.key,
          project.worktree,
          name,
          hint,
        )
      })
    })
  })

  return items
}
