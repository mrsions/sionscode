import type { SettingsPage } from "@opencode/plugin/gui"
import type { useLanguage } from "@/runtime/i18n/language"
import type { LocalProject } from "@/shell/state/layout"
import { displayName } from "@opencode/ui/project-avatar"
import { clientSettings, projectSettings, serverSettings } from "./search-catalog"
import {
  configurationDescription,
  configurationGuidance,
  configurationLabel,
  configurationPageLabel,
} from "./configuration/labels"
import { configurationDestination, configurationFields } from "./configuration/sections"
import type { SettingsField } from "./configuration/machine"
import { pageIcons, pageLabels } from "./pages"
import type { SettingsSearchResult } from "./search-results"
import type { SettingsPluginTab, SettingsHostView, SettingsRootTab, SettingsView } from "./surface"

export type SettingsSearchServer = {
  key: string
  name: string
  configuration?: boolean
  fields?: readonly SettingsField[]
  labKeys?: ReadonlySet<string>
  hasShellControl?: boolean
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
  /** The New question UI is switched off, so the classic dock's settings apply. */
  classicQuestions: boolean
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

  clientSettings.forEach((entry) => {
    if (entry.available === "desktop" && !input.desktop) return

    if (entry.available === "web" && input.desktop) return

    if (entry.available === "linux" && !input.linux) return

    if (entry.available === "browser" && !input.browser) return

    if (entry.available === "mobile" && !input.mobile) return

    if (entry.available === "classic-questions" && !input.classicQuestions) return
    add(entry, { type: "root", tab: entry.tab, target: entry.target }, "")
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
    const view = (tab: SettingsRootTab, target?: string, subtab?: SettingsView["subtab"]) =>
      ({ type: "root", tab, server: multiple ? server.key : undefined, target, subtab }) satisfies SettingsHostView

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
      if (entry.target === "settings-shell" && server.hasShellControl === false) continue
      const result = add(entry, view(entry.tab, entry.target, entry.subtab), server.name, server.key)

      if (entry.target) controls.set(entry.target, result)
    }

    if (server.configuration) {
      add(
        { tab: "extensions", label: "settings.extensions.tab.tools" },
        view("extensions", undefined, "tools"),
        server.name,
        server.key,
      )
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

      const fields = configurationFields(server.fields ?? [])
      const keys = new Set(fields.flatMap((field) => [field.key, ...(field.aliases ?? [])]))

      for (const field of fields) {
        const title = configurationLabel(input.translate, field.key)
        const description = configurationGuidance(input.translate, field)
        // A child or legacy key with its own result must not also bring up its schema container.
        const paths = field.paths.filter((path) => !keys.has(path) && !keys.has(path.replace(/\[\]$/, "")))

        const keywords = [
          field.key,
          ...paths,
          ...(field.aliases ?? []),
          configurationDescription(input.translate, field.description),
          ...paths.map((path) => configurationDescription(input.translate, field.pathDescriptions?.[path])),
        ].join(" ")

        const fallback = view("configuration", `config:${field.key}`)

        const page =
          configurationDestination(fallback, field, server.labKeys, server.hasShellControl !== false) ?? fallback

        const control = page.target && controls.get(page.target)

        if (control) {
          control.keywords = [control.keywords, title, keywords].join(" ")
          continue
        }

        items.push({
          id: JSON.stringify([server.key, "configuration", field.key]),
          title,
          description,
          keywords,
          owner: server.name,
          page: configurationPageLabel(input.translate, page),
          server: server.key,
          view: page,
        })
      }
    }

    // Sections on the servers page render with each server's connection.
    plugins.forEach((item) => {
      if (item.value.page !== "servers") return
      item.value.entries?.forEach((entry) =>
        addPlugin(item, entry, view("servers", entry.id), item.value.title, server.name, server.key),
      )
    })
    server.projects.forEach((project) => {
      const destination: SettingsView = {
        type: "project",
        server: server.key,
        project: project.worktree,
        tab: "general",
      }

      const name = displayName(project)
      items.push({
        id: `project:${server.key}:${project.worktree}`,
        entity: true,
        title: name,
        description: "",
        keywords: "",
        owner: server.name,
        page: input.translate("settings.tab.projects"),
        server: server.key,
        project: project.worktree,
        projectInfo: project,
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
        )
      })
    })
  })

  return items
}
