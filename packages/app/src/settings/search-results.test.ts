import { describe, expect, test } from "bun:test"
import { dict } from "@opencode/ui/i18n/en"
import en from "@/runtime/i18n/en"
import { dict as korean } from "@/runtime/i18n/ko"
import { settingsSearchIndex, type SettingsSearchServer } from "./search-index"
import { rankSettings } from "./search-results"
import { configurationDestination } from "./configuration/destination"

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
            {
              key: "persistent_max_hours",
              access: "edit",
              paths: [],
              description: en["settings.configuration.detail.persistent_max_hours"],
            },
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
    expect(rankSettings("30일", items)[0]).toMatchObject({
      title: korean["settings.configuration.key.persistent_max_hours"],
      view: { tab: "configuration", target: "config:persistent_max_hours" },
    })
    expect(items.find((item) => item.view.target === "config:future")?.description).toBe("New server guidance")
  })

  test("routes configuration keys and aliases once, to controls on the selected server", () => {
    const server: SettingsSearchServer = {
      ...servers[1],
      configuration: true,
      labs: [{ key: "todo", description: "Use todos" }],
      fields: [
        { key: "shell", access: "existing", paths: [], aliases: ["legacy.shell"] },
        { key: "service.startOnBoot", access: "existing", paths: [] },
        { key: "agents.title.model", access: "existing", paths: [] },
        { key: "experimental.todo", access: "flag", paths: [] },
        { key: "agents.explore.model", access: "edit", paths: [] },
        { key: "agents.summary.system", access: "edit", paths: [] },
        { key: "compaction.summary.model", access: "edit", paths: [] },
        { key: "experimental.unknown", access: "flag", paths: [] },
        { key: "experimental.subagent_depth", access: "edit", paths: [] },
        { key: "mcp.timeout.execution", access: "edit", paths: [], aliases: ["experimental.mcp_timeout"] },
      ],
    }

    const items = index({ selected: "remote", servers: [servers[0], server] })

    for (const [query, tab, target] of [
      ["legacy.shell", "servers", "settings-shell"],
      ["startOnBoot", "servers", "settings-service-boot"],
      ["agents.title.model", "models", "settings-title-model"],
      ["experimental.todo", "features", "settings-lab:todo"],
      ["agents.explore.model", "prompts", "config:agents.explore.model"],
      ["agents.summary.system", "prompts", "config:agents.summary.system"],
      ["compaction.summary.model", "compaction", "config:compaction.summary.model"],
      ["experimental.unknown", "configuration", "config:experimental.unknown"],
      ["experimental.subagent_depth", "configuration", "config:experimental.subagent_depth"],
      ["experimental.mcp_timeout", "configuration", "config:mcp.timeout.execution"],
    ]) {
      expect(rankSettings(query, items).map((item) => item.view)).toEqual([
        expect.objectContaining({ server: "remote", tab, target }),
      ])
    }

    const roles = index({ selected: "remote", servers: [servers[0], server], modelRoles: true })
    expect(rankSettings("agents.explore.model", roles).map((item) => item.view.target)).toEqual([
      "settings-subagent-model-explore",
    ])
    expect(rankSettings("agents.title.model", roles).map((item) => item.view.tab)).toEqual(["roles"])

    const customRow = index({ selected: "remote", servers: [servers[0], { ...server, hasShellControl: false }] })
    expect(rankSettings("legacy.shell", customRow).map((item) => item.view.target)).toEqual(["config:shell"])

    for (const field of server.fields ?? []) {
      expect(configurationDestination("project", field, new Set(["todo"]), true)).toBeUndefined()
      expect(configurationDestination("personal", field, new Set(["todo"]), true)).toBeUndefined()
    }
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
      "Open folder from session menus",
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

  test("visible folder fragments narrow same-name projects and qualify their controls", () => {
    const projects = ["alpha", "bravo"].map((team) => ({
      id: `proj_${team}`,
      name: "Atlas",
      worktree: `C:\\private\\${team}\\services\\atlas`,
    }))

    const items = index({ servers: [{ ...servers[0], projects }] })
    const matches = (query: string) => rankSettings(query, items).filter((item) => item.project)

    expect(matches("brav").map((item) => item.projectInfo)).toEqual([projects[1]])
    expect(matches("Atlas BRAVO\\serv").map((item) => item.projectInfo)).toEqual([projects[1]])
    expect(matches("services").map((item) => item.entity)).toEqual([true, true])
    expect(matches("private")).toEqual([])
    expect(matches("alpha bravo")).toEqual([])
    expect(matches("name bravo/serv").map((item) => item.view)).toEqual([
      { type: "project", server: "local", project: projects[1].worktree, tab: "general", target: "settings-project-name" },
    ])
    expect(matches("Atlas alpha skills").map((item) => item.view.subtab)).toEqual(["skills"])
    expect(matches("Atlas name").map((item) => item.project)).toEqual(projects.map((item) => item.worktree))
  })

  test("does not search hidden paths or use the Projects category to match unrelated names", () => {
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
