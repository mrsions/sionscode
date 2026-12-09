import { describe, expect, test } from "bun:test"
import { dict } from "@opencode/ui/i18n/en"
import en from "@/runtime/i18n/en"
import { dict as korean } from "@/runtime/i18n/ko"
import type { SettingsField } from "./configuration/machine"
import { configurationDestination } from "./configuration/sections"
import { settingsSearchIndex, type SettingsSearchServer } from "./search-index"
import { rankSettings } from "./search-results"

const strings = new Map(Object.entries({ ...dict, ...en }))

const project = { id: "proj_opencode", name: "OpenCode", worktree: "/projects/opencode" }

const servers: SettingsSearchServer[] = [
  { key: "local", name: "Local server", connected: true, projects: [project] },
  { key: "remote", name: "Build server", connected: true, projects: [project] },
]

function index(input: Partial<Parameters<typeof settingsSearchIndex>[0]> = {}) {
  return settingsSearchIndex({
    servers,
    selected: "local",
    desktop: false,
    linux: false,
    browser: false,
    mobile: false,
    classicQuestions: false,
    translate: (key) => strings.get(key) ?? key,
    ...input,
  })
}

describe("settings search index", () => {
  test("indexes the selected server's pages and names it only when there are several servers", () => {
    const multi = rankSettings("models", index({ selected: "remote" })).filter((item) => item.topLevel)
    expect(multi.map((item) => item.view)).toEqual([
      { type: "root", server: "remote", tab: "models", target: undefined, subtab: undefined },
    ])
    const single = rankSettings("models", index({ servers: [servers[0]] })).find((item) => item.topLevel)!
    expect(single.server).toBe("local")
    expect(single.view).toEqual({ type: "root", tab: "models", target: undefined, subtab: undefined })
  })

  test("finds configuration by its Korean description or raw key and preserves new server wording", () => {
    const translations = new Map(Object.entries(korean))

    const items = index({
      servers: [
        {
          ...servers[0],
          configuration: true,
          fields: [
            { key: "cli.theme", access: "terminal", paths: [], description: "Color theme settings" },
            { key: "future", access: "file", paths: [], description: "New server guidance" },
          ],
        },
      ],
      translate: (key) => translations.get(key) ?? key,
    })

    expect(rankSettings("색상 테마", items)).toContainEqual(
      expect.objectContaining({ title: korean["settings.configuration.key.cli.theme"] }),
    )
    expect(rankSettings("cli.theme", items)[0].view.target).toBe("config:cli.theme")
    expect(items.find((item) => item.view.target === "config:future")?.description).toBe("New server guidance")
  })

  test("keeps unavailable servers discoverable without advertising unloaded settings", () => {
    const items = index({ servers: [{ ...servers[0], connected: false }] })
    expect(items.filter((item) => item.server).map((item) => item.id)).toEqual(["server:local"])
    expect(rankSettings("Local server", items)[0].view).toEqual({
      type: "root",
      tab: "servers",
      target: undefined,
      subtab: undefined,
    })
    expect(rankSettings("font", items)).toHaveLength(3)
  })

  test("raw keys and aliases have one destination on the selected server, including native controls and Labs", () => {
    const remote: SettingsSearchServer = {
      ...servers[1],
      configuration: true,
      labKeys: new Set(["todo"]),
      fields: [
        { key: "shell", access: "existing", paths: [] },
        { key: "agents", access: "file", paths: ["agents.title.model"] },
        { key: "agents.title.model", access: "existing", paths: [] },
        { key: "mcp", access: "file", paths: ["mcp.timeout.execution"] },
        { key: "mcp.timeout.execution", access: "edit", paths: [], aliases: ["legacy.timeout"] },
        {
          key: "experimental",
          access: "file",
          paths: ["experimental.todo", "experimental.subagent_depth", "experimental.machine_relays"],
        },
        { key: "experimental.todo", access: "flag", paths: [] },
        { key: "experimental.future", access: "flag", paths: [] },
        { key: "experimental.subagent_depth", access: "edit", paths: [] },
      ],
    }

    const items = index({ selected: remote.key, servers: [servers[0], remote] })

    for (const [query, tab, target, subtab] of [
      ["agents.title.model", "models", "settings-title-model"],
      ["shell", "servers", "settings-shell"],
      ["mcp.timeout.execution", "extensions", "config:mcp.timeout.execution", "mcps"],
      ["legacy.timeout", "extensions", "config:mcp.timeout.execution", "mcps"],
      ["experimental.subagent_depth", "general", "config:experimental.subagent_depth"],
      ["experimental.todo", "experimental", "settings-lab:todo"],
      ["experimental.future", "configuration", "config:experimental.future"],
      ["experimental.machine_relays", "servers", "config:experimental.machine_relays"],
    ] as const) {
      expect(
        rankSettings(query, items)
          .filter((item) => item.server)
          .map((item) => item.view),
      ).toEqual([{ type: "root", server: remote.key, tab, target, subtab }])
    }

    expect(rankSettings("mcp.timeout.execution", index({ servers: [servers[0], remote] }))).toHaveLength(0)
    const custom = index({ selected: remote.key, servers: [servers[0], { ...remote, hasShellControl: false }] })
    expect(
      rankSettings("shell", custom)
        .filter((item) => item.server)
        .map((item) => item.view.target),
    ).toEqual(["config:shell"])
  })

  test("project and personal configuration links stay with the same project and never use a global control", () => {
    const page = { type: "project", tab: "configuration", server: "remote", project: project.worktree } as const

    for (const scope of [undefined, "personal"] as const) {
      const view = { ...page, scope }
      const field: SettingsField = { key: "websearch", access: "edit", paths: [] }
      expect(configurationDestination(view, field, undefined, true)).toEqual({
        ...view,
        tab: "extensions",
        subtab: "tools",
        target: "config:websearch",
      })

      for (const field of [
        { key: "experimental.todo", access: "flag", paths: [] },
        { key: "shell", access: "existing", paths: [] },
        { key: "agents.title.model", access: "existing", paths: [] },
      ] satisfies SettingsField[]) {
        expect(configurationDestination(view, field, new Set(["todo"]), true)).toBeUndefined()
      }
    }
  })

  test("only advertises settings supported by this platform", () => {
    const targets = (input: Parameters<typeof index>[0]) => index(input).map((item) => item.view.target)
    expect(targets({})).not.toContain("settings-pinch-zoom")
    expect(targets({})).not.toContain("settings-zoom")
    expect(targets({})).not.toContain("settings-experimental-browser")
    expect(targets({})).not.toContain("settings-show-project-icon")
    expect(targets({})).toContain("settings-tab-layout")
    expect(targets({ desktop: true })).toContain("settings-pinch-zoom")
    expect(targets({ desktop: true })).toContain("settings-zoom")
    expect(targets({ desktop: true })).not.toContain("settings-smooth-scrolling")
    expect(targets({ desktop: true, linux: true })).toContain("settings-smooth-scrolling")
    expect(targets({ browser: true })).not.toContain("settings-experimental-browser")
    expect(targets({})).not.toContain("settings-show-project-icon")
    expect(targets({})).not.toContain("settings-mobile-titlebar-bottom")
    expect(targets({ mobile: true })).toContain("settings-mobile-titlebar-bottom")
    expect(targets({})).not.toContain("settings-question-submit-key")
    expect(targets({ classicQuestions: true })).toContain("settings-question-submit-key")
  })

  test("uses section labels and stable identities independent of translated text", () => {
    const items = index()
    expect(new Set(items.map((item) => item.id)).size).toBe(items.length)
    expect(index({ translate: (key) => `translated ${strings.get(key) ?? key}` }).map((item) => item.id)).toEqual(
      items.map((item) => item.id),
    )
    expect(
      rankSettings("agent", items)
        .filter((item) => item.title === "Agent")
        .map((item) => item.page),
    ).toEqual(["Desktop notifications", "Sound effects"])
    expect(rankSettings("follow-up behavior", items)[0].page).toBe("Preferences / General")
    expect(rankSettings("fold long messages", items)[0]).toMatchObject({
      page: "Preferences / Timeline",
      view: { tab: "general", target: "settings-fold-user-messages" },
    })
    expect(rankSettings("new timeline", items)[0].view).toMatchObject({
      tab: "experimental",
      target: "settings-new-timeline",
    })
    expect(rankSettings("capsule", items)[0].view).toMatchObject({
      tab: "general",
      target: "settings-background-activity",
    })
    expect(items.some((item) => item.view.target === "settings-project-startup")).toBe(false)
  })

  test("retains project avatars and excludes color when a custom icon owns its appearance", () => {
    const withIcon = { ...project, icon: { color: "orange", override: "data:image/png;base64,example" } }
    const items = index({ servers: [{ ...servers[0], projects: [withIcon] }] })
    expect(rankSettings("opencode", items)[0].projectInfo).toEqual(withIcon)
    expect(rankSettings("opencode color", items)).toEqual([])
  })
})

describe("settings search ranking", () => {
  test("prioritizes top-level pages and omits generic project-setting copies", () => {
    expect(rankSettings("work", index({ servers: [servers[0]] })).map((item) => item.title)).toEqual([
      "Worktrees",
      "Default environment",
    ])
    expect(rankSettings("mcps", index()).map((item) => item.view)).toEqual([
      { type: "root", server: "local", tab: "extensions", target: undefined, subtab: "mcps" },
    ])
    expect(rankSettings("project name", index())).toEqual([])
    expect(rankSettings("startup", index())).toEqual([])
  })

  test("qualifies project settings by project name on the selected server", () => {
    expect(rankSettings("opencode name", index()).map((item) => item.view.target)).toEqual(["settings-project-name"])
    expect(rankSettings("opencode name", index({ selected: "remote" })).map((item) => item.server)).toEqual(["remote"])
    expect(rankSettings("opencode skills", index()).map((item) => item.view.subtab)).toEqual(["skills"])
  })

  test("project names alone find projects, including names that are setting labels", () => {
    const items = index({ servers: [{ ...servers[0], projects: [{ ...project, name: "Skills" }] }] })
    expect(
      rankSettings("skills", items)
        .filter((item) => item.project)
        .map((item) => item.entity),
    ).toEqual([true])
    expect(rankSettings("opencode", index()).map((item) => item.entity)).toEqual([true])
  })

  test("normalizes whitespace, case, and Unicode in qualified names", () => {
    const items = index({ servers: [{ ...servers[0], projects: [{ ...project, name: "Open Code" }] }] })
    expect(rankSettings("  ＯＰＥＮ   ＣＯＤＥ   name  ", items).map((item) => item.view.target)).toEqual([
      "settings-project-name",
    ])
  })

  test("does not search paths or use the Projects category to match unrelated names", () => {
    const items = index({ servers: [{ ...servers[0], projects: [{ ...project, name: "codename" }] }] })
    expect(rankSettings("project name", items).some((item) => item.project)).toBe(false)
    expect(rankSettings("/projects/opencode", items)).toEqual([])
  })

  test("supports synonyms and fuzzy title matches while rejecting unrelated queries", () => {
    expect(rankSettings("dark mode", index())[0].view.target).toBe("settings-color-scheme")
    expect(rankSettings("termfont", index())[0].title).toBe("Terminal Font")
    expect(rankSettings("  ", index())).toEqual([])
    expect(rankSettings("zzzzzzzzz", index())).toEqual([])
  })
})
