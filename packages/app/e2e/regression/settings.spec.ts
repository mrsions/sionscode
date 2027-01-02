import { expect, test, type Page } from "@playwright/test"
import type {
  ConfigEntry,
  ExperimentalMcpRegisterInput,
  McpInventoryItem,
  OpenCodeEvent,
  WorktreeDirectory,
} from "@opencode/client/promise"
import { Settings } from "@opencode/schema/settings"
import { ConfigFlag } from "@opencode/schema/config/flag"
import { NO_PROVIDER, REMOTE_SERVER, SERVER, holdRoute, project, seed, session, sessionHref } from "../utils/app"
import { mockMissingLocation, mockOpenCodeServer } from "../utils/mock-server"
import { mockRemoteServer, mockWorkspace, openSession, openSettings, type WorkspaceInput } from "../utils/workspace"
import { CONSOLE_URL, consoleGateway, consoleSignIn } from "../utils/console"
import { recordNotifications } from "../utils/notifications"
import { installSseTransport } from "../utils/sse-transport"
import { APP_READY_TIMEOUT } from "../utils/waits"
import { dict as ar } from "../../src/runtime/i18n/ar"
import { dict as en } from "../../src/runtime/i18n/en"
import { dict as ko } from "../../src/runtime/i18n/ko"

const directory = "C:/Projects/settings-demo"

const projectID = "proj_settings_demo"

const sandboxes = Array.from({ length: 12 }, (_, index) => `${directory}/workspace-${index + 1}`)

const override =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E%3Crect width='16' height='16' fill='red'/%3E%3C/svg%3E"

const contributors = "https://api.github.com/repos/anomalyco/opencode/contributors?anon=1&per_page=1"

test.use({ serviceWorkers: "block" })

// One project with 12 worktrees, each with one session, and a configured zsh shell.
function open(page: Page, input: Partial<WorkspaceInput> = {}) {
  return openSettings(page, {
    name: "Settings demo",
    directory,
    project: { icon: { color: "orange", override }, commands: { start: "echo setup" }, sandboxes },
    provider: NO_PROVIDER,
    configEntries: [
      { type: "document", path: "/home/test/.config/sionscode/opencode.jsonc", info: { shell: "/bin/zsh" } },
      { type: "directory", path: "/home/test/.config/sionscode" },
    ],
    shells: [
      { path: "/bin/zsh", name: "zsh", acceptable: true },
      { path: "/bin/bash", name: "bash", acceptable: true },
    ],
    sessions: sandboxes.map((item, index) => ({
      id: `ses_settings_${index + 1}`,
      title: `Workspace ${index + 1} session`,
      directory: item,
    })),
    ...input,
    seed: { tabs: [], ...input.seed },
  })
}

async function openProject(page: Page, name = "Settings demo") {
  const settings = page.getByTestId("settings-screen")
  await settings.getByRole("tab", { name: "Projects", exact: true }).click()
  await settings.getByRole("button", { name, exact: true }).click()
  await expect(settings.getByRole("button", { name: "Back to projects", exact: true })).toBeVisible()
}

const patched = (page: Page) =>
  page.waitForRequest(
    (request) => request.method() === "PATCH" && new URL(request.url()).pathname === `/api/project/${projectID}`,
  )

test("service update defaults to no offer and rejects unconfigured install requests", async ({ page }) => {
  const update = page.waitForResponse((response) =>
    response.request().method() === "GET" && new URL(response.url()).pathname === "/api/experimental/settings/update",
  )

  await open(page)
  const response = await update
  expect(response.status()).toBe(200)
  expect(await response.json()).toBeNull()
  await expect(page.getByRole("button", { name: "Install when idle", exact: true })).toHaveCount(0)

  const rejected = await page.evaluate(async () => {
    const response = await fetch("/api/experimental/settings/update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: "99.0.0" }),
    })

    return { status: response.status, body: await response.json() }
  })

  expect(rejected.status).toBe(501)
  expect(rejected.body._tag).toBe("MockUnsupported")
})

test("service update sends the offered version and shows pending installation", async ({ page }) => {
  let offer: Settings.ServiceUpdate = { version: "99.0.0", state: "available", automatic: false }
  const requested: string[] = []
  await open(page, {
    serviceUpdate: () => offer,
    onServiceUpdate: (version) => {
      requested.push(version)

      if (version !== offer.version) return null

      offer = { ...offer, state: "requested" }

      return offer
    },
  })
  await expect(page.getByText("scode 99.0.0 is available", { exact: true })).toBeVisible()

  const response = page.waitForResponse((response) =>
    response.request().method() === "POST" && new URL(response.url()).pathname === "/api/experimental/settings/update",
  )

  await page.getByRole("button", { name: "Install when idle", exact: true }).click()
  const pending = await response
  expect(pending.status()).toBe(200)
  expect(pending.request().postDataJSON()).toEqual({ version: "99.0.0" })
  expect(await pending.json()).toEqual({ version: "99.0.0", state: "requested", automatic: false })
  await expect(page.getByText("scode 99.0.0 will install when active work finishes.", { exact: true })).toBeVisible()
  expect(requested).toEqual(["99.0.0"])
})

test("settings has its own route and returns through app history", async ({ page }) => {
  const { settings } = await open(page)
  const home = page.getByRole("button", { name: "Home", exact: true })
  await expect(page).toHaveURL("/settings")
  await expect(settings.getByRole("tab")).toHaveText([
    "Preferences",
    "Feature preferences",
    "Appearance",
    "Notifications",
    "Shortcuts",
    "Providers",
    "Models",
    "Extensions",
    "Projects",
    "Worktrees",
    "Server",
    "Experimental",
    "About",
  ])
  await expect(settings.getByRole("tab", { name: "Preferences", exact: true })).toHaveAttribute("aria-selected", "true")
  await expect(home).toHaveAttribute("aria-pressed", "false")
  await settings.getByRole("button", { name: "Back to app", exact: true }).click()
  await expect(page).toHaveURL("/")
  await expect(home).toHaveAttribute("aria-pressed", "true")
  await page.keyboard.press("Control+]")
  await expect(page).toHaveURL("/settings")
  await expect(home).toHaveAttribute("aria-pressed", "false")
  await home.click()
  await expect(page).toHaveURL("/")
  await expect(settings).toBeHidden()
})

test("recommended settings toggle Code Mode and save and clear role overrides", async ({ page }, testInfo) => {
  const file = "/home/test/.config/sionscode/opencode.jsonc"
  const idle = "compaction.action_memory.idle_minutes"
  const key = "agents.summary.system"
  const model = "agents.summary.model"
  const prompt = "Summarize completed work and pending decisions."
  const values: Record<string, Settings.Change["value"]> = {}
  const changes: Settings.Change[] = []

  const switches = (
    ["full_codemode", "codemode_repl", "codemode_agents", "cache_aware_compaction"] satisfies ConfigFlag.Key[]
  ).map((key) => ({
    key,
    description: ConfigFlag.registry[key],
    enabled: false,
    writable: true,
  }))

  const inspect = (scope: Settings.Scope) =>
    new Settings.Inspection({
      scope,
      sources: [],
      origins: {},
      effective: { ...values },
      locked: [],
      target: new Settings.Target({
        id: "global-file",
        path: file,
        revision: String(changes.length),
        status: "ready",
        hidden: [],
        values: { ...values },
      }),
    })

  const { settings } = await open(page, {
    provider: {
      all: [{ id: "test", name: "Test", models: { summary: { id: "summary", name: "Summary Model" } } }],
      connected: ["test"],
      default: { providerID: "test", modelID: "summary" },
    },
    labs: {
      switches,
      setLab: ({ key, enabled }) => {
        const feature = switches.find((item) => item.key === key)

        if (feature) feature.enabled = enabled

        return new Settings.Labs({ revision: "updated", switches })
      },
    },
    configuration: {
      fields: [
        new Settings.Field({
          key: "compaction.auto",
          access: "edit",
          control: "boolean",
          paths: [],
          defaultValue: true,
        }),
        new Settings.Field({
          key: "compaction.background",
          access: "edit",
          control: "boolean",
          paths: [],
          defaultValue: true,
        }),
        new Settings.Field({
          key: "compaction.keep.tokens",
          access: "edit",
          control: "number",
          paths: [],
          defaultValue: 15000,
        }),
        new Settings.Field({ key: "compaction.buffer", access: "edit", control: "buffer", paths: [] }),
        new Settings.Field({ key: idle, access: "edit", control: "number", paths: [], defaultValue: 4 }),
        new Settings.Field({ key: "compaction.summary.model", access: "edit", control: "model", paths: [] }),
        new Settings.Field({ key: "compaction.summary.prompt", access: "edit", control: "multiline", paths: [] }),
        new Settings.Field({ key: model, access: "edit", control: "model", paths: [] }),
        new Settings.Field({ key, access: "edit", control: "multiline", paths: [], defaultValue: prompt }),
        new Settings.Field({ key: "agents.title.model", access: "edit", control: "model", paths: [] }),
        new Settings.Field({ key: "agents.title.system", access: "edit", control: "multiline", paths: [] }),
      ],
      inspect,
      preview: (change) =>
        new Settings.Preview({ path: file, changed: true, before: values[change.key] ?? null, after: change.value }),
      apply: (change) => {
        changes.push(change)

        if (change.value !== null) values[change.key] = change.value
        else delete values[change.key]

        return new Settings.Saved({ reloaded: true, inspection: inspect(change.scope) })
      },
    },
  })

  await settings.locator('[data-action="settings-language"]').click()
  await page.getByRole("listbox").getByRole("option", { name: "한국어", exact: true }).click()
  const tab = (name: string) => settings.getByRole("tab", { name, exact: true }).click()

  const capture = async (name: string) =>
    testInfo.attach(name, { body: await page.screenshot(), contentType: "image/png" })

  await tab(ko["settings.features.title"])
  const mode = settings.getByRole("switch", { name: ko["settings.configuration.key.experimental.full_codemode"], exact: true })
  await expect(settings.getByRole("switch", { name: ko["settings.interactiveCompaction.title"] })).toHaveCount(0)
  await expect(mode).not.toBeChecked()
  await mode.press("Space")
  await expect(mode).toBeChecked()
  await capture("preferences-ko")
  await mode.evaluate((element) => element.scrollIntoView({ block: "center" }))
  await capture("codemode-ko")
  await mode.press("Space")
  await expect(mode).not.toBeChecked()
  await tab(ko["settings.configuration.title"])
  const links = settings.getByRole("switch", { name: ko["settings.configuration.showOtherTabs"] })
  await expect(links).not.toBeChecked()
  await links.press("Space")
  const auto = settings.getByRole("listitem", { name: ko["settings.configuration.key.compaction.auto"], exact: true })
  await expect(auto.getByRole("switch")).toHaveCount(0)
  await auto.getByRole("button", { name: /이 설정 열기/ }).click()

  const field = (id: "compaction.auto" | typeof idle | typeof model | typeof key) =>
    settings.getByRole("listitem", { name: ko[`settings.configuration.key.${id}`], exact: true })

  await expect(field("compaction.auto")).toBeVisible()
  await expect(field(key)).toHaveCount(0)
  const interactive = settings.getByRole("switch", { name: ko["settings.interactiveCompaction.title"] })

  await expect(interactive).toBeChecked()
  await interactive.press("Space")
  await expect(interactive).not.toBeChecked()
  await interactive.press("Space")
  await expect(interactive).toBeChecked()
  await page.setViewportSize({ width: 1280, height: 900 })

  const route = settings.getByRole("switch", {
    name: ko["settings.configuration.key.experimental.cache_aware_compaction"],
    exact: true,
  })

  await expect(route).not.toBeChecked()
  await capture("cache-route-off-ko")
  await route.press("Space")
  await expect(route).toBeChecked()
  await capture("cache-route-on-ko")
  await tab(ko["settings.tab.experimental"])
  await expect(route).toBeChecked()
  await route.press("Space")
  await expect(route).not.toBeChecked()
  await tab(ko["settings.compaction.title"])
  await expect(route).not.toBeChecked()

  const delay = field(idle).getByRole("textbox")

  await expect(delay).toHaveValue("4")
  await delay.scrollIntoViewIfNeeded()
  await capture("direct-compaction-ko")
  await delay.fill("0")
  await field(idle).getByRole("button", { name: ko["common.save"], exact: true }).click()
  await expect(settings.getByText(ko["settings.configuration.saved"])).toBeVisible()
  await expect(delay).toHaveValue("0")
  await capture("idle-disabled-ko")
  await tab(ko["settings.prompts.title"])
  await expect(field("compaction.auto")).toHaveCount(0)
  const value = field(key).getByRole("textbox")

  const save = async (remove = false) => {
    await field(key)
      .getByRole("button", { name: ko[remove ? "settings.configuration.inherit" : "common.save"], exact: true })
      .click()
    await expect(settings.getByText(ko["settings.configuration.saved"])).toBeVisible()
  }

  await expect(
    settings.getByText(ko["settings.configuration.key.compaction.summary.model"], { exact: true }),
  ).toHaveCount(0)
  const picker = field(model).getByRole("button", { name: /모델 및 변형 선택/ })
  await picker.click()
  await page.getByRole("dialog").getByText("Summary Model", { exact: true }).click()
  await expect(settings.getByText(ko["settings.configuration.saved"])).toBeVisible()
  await expect(picker).toContainText("test/summary")
  await tab(ko["settings.compaction.title"])
  await tab(ko["settings.prompts.title"])
  await expect(picker).toContainText("test/summary")
  await capture("direct-role-ko")
  const help = field(model).getByRole("button", { name: /설명 보기/ })
  await help.click()
  await expect(field(model).getByText(model, { exact: true })).toBeVisible()
  await help.click()
  await expect(value).toHaveValue(prompt)
  const custom = "한국어로 요약합니다.\n진행 중인 작업과 다음 단계를 포함합니다."
  await value.fill(custom)
  await save()
  await expect(value).toHaveValue(custom)
  await capture("direct-prompts-ko")
  await save(true)
  await expect(value).toHaveValue(prompt)
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(picker).toBeVisible()
  await capture("direct-mobile-ko")
  expect(changes.map(({ key, value }) => [key, value])).toEqual([
    [idle, 0],
    [model, "test/summary"],
    [key, custom],
    [key, null],
  ])
})

test("project configuration saves switch and timing choices immediately to the shared file", async ({ page }) => {
  const file = directory + "/.sionscode/opencode.jsonc"
  const key = "compaction.auto"
  const applied: Settings.Change[] = []

  const inspect = (scope: Settings.Scope) =>
    new Settings.Inspection({
      scope,
      sources: [],
      origins: {},
      effective: { [key]: applied.length === 0 },
      locked: [],
      target: new Settings.Target({
        id: "project-file",
        path: file,
        revision: String(applied.length),
        status: "ready",
        hidden: [],
        values: Object.fromEntries(applied.map(({ key, value }) => [key, value])),
      }),
    })

  const { settings } = await open(page, {
    configuration: {
      fields: [
        new Settings.Field({ key, access: "edit", control: "boolean", paths: [], defaultValue: true }),
        new Settings.Field({
          key: "compaction.action_memory.apply_when",
          access: "edit",
          control: "text",
          paths: [],
          defaultValue: "economic",
        }),
      ],
      inspect,
      preview: (change) => new Settings.Preview({ path: file, changed: true, before: null, after: change.value }),
      apply: (change) => {
        applied.push(change)

        return new Settings.Saved({ reloaded: true, inspection: inspect(change.scope) })
      },
    },
  })

  await openProject(page)
  await settings.getByRole("tab", { name: "Configuration", exact: true }).click()
  await expect(settings.getByText(file, { exact: true })).toBeVisible()
  const auto = settings.getByRole("listitem", { name: "Automatically compact conversations" })
  const toggle = auto.getByRole("switch")
  await expect(toggle).toBeChecked()
  await toggle.press("Space")
  await expect(toggle).not.toBeChecked()
  await expect(settings.getByText("Saved and configuration reloaded.")).toBeVisible()
  expect(applied).toMatchObject([{ key, scope: "project", source: "project-file", revision: "0", value: false }])
  await expect(toggle).toBeFocused()

  const timing = settings.getByRole("listitem", { name: "When to apply action summaries" })
  const policy = timing.getByRole("combobox")
  await expect(policy).toHaveValue("economic")
  await policy.selectOption({ label: "Wait for cache expiry (cold)" })
  await expect(settings.getByText("Saved and configuration reloaded.")).toBeVisible()
  await expect(policy).toHaveValue("cold")
  await expect
    .poll(() => applied.map(({ key, revision, value }) => [key, revision, value]))
    .toEqual([
      [key, "0", false],
      ["compaction.action_memory.apply_when", "1", "cold"],
    ])
})

test("catalog settings pin individual tools from usage, keep offline IDs, and add usage notes", async ({ page }) => {
  const file = directory + "/opencode.jsonc"
  const applied: Settings.Change[] = []

  const fields = ["catalog.full_mcp", "catalog.full_skills", "catalog.pinned_tools"].map(
    (key) => new Settings.Field({ key, access: "edit", control: "list", paths: [], defaultValue: [] }),
  )

  fields.push(new Settings.Field({ key: "catalog.mcp_notes", access: "edit", control: "mcp-notes", paths: [], defaultValue: {} }))

  const inspect = (scope: Settings.Scope) => {
    const values = Object.fromEntries(applied.map((change) => [change.key, change.value]))

    return new Settings.Inspection({
      scope,
      sources: [],
      origins: {},
      effective: {
        "catalog.full_mcp": ["offline-server"],
        "catalog.pinned_tools": ["offline/read", "notes/archive"],
        "catalog.mcp_notes": { "offline/read": "Keep this note" },
        ...values,
      },
      locked: [],
      target: new Settings.Target({
        id: "project-file",
        path: file,
        revision: String(applied.length),
        status: "ready",
        hidden: [],
        values,
      }),
    })
  }

  const { settings } = await open(page, {
    mcp: [{ name: "github", status: { status: "connected" } }],
    mcpToolUsage: (workspace) => workspace === directory ? [
      { id: "notes/find", server: "notes", name: "find", description: "Find a notebook", direct: false, calls: 6, afterSearch: 4, searches: 7, shownSessions: 0, recommendation: "pin" },
      { id: "notes/archive", server: "notes", name: "archive", description: "Archive notes", direct: false, calls: 0, afterSearch: 0, searches: 0, shownSessions: 5, recommendation: "unpin" },
    ] : [],
    skills: [{ id: "review", name: "Code review", path: "skill://review/SKILL.md", description: "Review changes" }],
    configuration: {
      fields,
      inspect,
      preview: (change) => new Settings.Preview({ path: file, changed: true, before: null, after: change.value }),
      apply: (change) => {
        applied.push(change)

        return new Settings.Saved({ reloaded: true, inspection: inspect(change.scope) })
      },
    },
  })

  await openProject(page)
  await settings.getByRole("tab", { name: "Configuration", exact: true }).click()

  for (const [key, id, expected] of [
    ["catalog.full_mcp", "github", ["offline-server", "github"]],
    ["catalog.full_skills", "review", ["review"]],
  ] as const) {
    const field = settings.getByRole("button", { name: new RegExp(key.replace(".", "\\.")) })
    await field.click()
    const checkbox = settings.getByRole("checkbox", { name: id, exact: true })
    await checkbox.press("Space")
    await expect(checkbox).toBeChecked()
    await expect(settings.getByRole("textbox", { name: "New value" })).toHaveValue(expected.join("\n"))
    await settings.getByRole("button", { name: "Save", exact: true }).click()
    await expect(field).toBeFocused()
  }

  const pins = settings.getByRole("button", { name: /catalog\.pinned_tools/ })
  await pins.click()
  await expect(settings.getByText("Calls: 6 · Search appearances: 7 · Used after search: 4 · Sessions shown: 0")).toBeVisible()
  await expect(settings.getByText("Suggested: show before search", { exact: true })).toBeVisible()
  await expect(settings.getByText("Suggested: return to search only", { exact: true })).toBeVisible()
  const pin = settings.getByRole("checkbox", { name: "notes/find", exact: true })
  await expect(pin).not.toBeChecked()
  await pin.press("Space")
  await settings.getByRole("checkbox", { name: "notes/archive", exact: true }).press("Space")
  await settings.getByRole("button", { name: "Save", exact: true }).click()
  await expect(pins).toBeFocused()

  const notes = settings.getByRole("button", { name: /catalog\.mcp_notes/ })
  await notes.click()
  const target = settings.getByRole("combobox", { name: "MCP server or tool ID" })
  await target.fill("notes/find")
  await expect(settings.getByText("Find a notebook", { exact: true })).toBeVisible()
  await settings.getByRole("textbox", { name: "Usage note", exact: true }).fill("Search by book title.")
  await target.fill("offline/read")
  await expect(settings.getByRole("textbox", { name: "Usage note", exact: true })).toHaveValue("Keep this note")
  await settings.getByRole("button", { name: "Save", exact: true }).click()
  await expect(notes).toBeFocused()

  expect(applied.map(({ key, value }) => [key, value])).toEqual([
    ["catalog.full_mcp", ["offline-server", "github"]],
    ["catalog.full_skills", ["review"]],
    ["catalog.pinned_tools", ["offline/read", "notes/find"]],
    ["catalog.mcp_notes", { "offline/read": "Keep this note", "notes/find": "Search by book title." }],
  ])
})

test("a new local reference keeps its dotted alias and explicit visibility on save", async ({
  page,
}) => {
  const name = "design.docs"
  const key = `references.${name}`
  const file = directory + "/opencode.jsonc"
  const applied: Settings.Change[] = []

  const inspect = (scope: Settings.Scope) =>
    new Settings.Inspection({
      scope,
      referenceNames: applied.length ? [name] : [],
      sources: [],
      origins: {},
      effective: {},
      locked: [],
      target: new Settings.Target({
        id: "project-file",
        path: file,
        revision: String(applied.length),
        status: "ready",
        hidden: [],
        values: applied.length ? { [key]: applied[0].value } : {},
      }),
    })

  const { settings } = await open(page, {
    configuration: {
      fields: [new Settings.Field({ key: "references", access: "file", paths: [] })],
      inspect,
      preview: (change) => new Settings.Preview({ path: file, changed: true, before: null, after: change.value }),
      apply: (change) => {
        applied.push(change)

        return new Settings.Saved({ reloaded: true, inspection: inspect(change.scope) })
      },
    },
  })

  await openProject(page)
  await settings.getByRole("tab", { name: "Configuration", exact: true }).click()
  await settings.getByRole("button", { name: /Project references/ }).click()
  await settings.getByRole("textbox", { name: "Reference alias" }).fill(name)
  await settings.getByRole("button", { name: "Edit local reference" }).click()
  await settings.getByRole("textbox", { name: "Directory on the server" }).fill("./docs")
  await settings.getByRole("textbox", { name: "Description (optional)" }).fill("Design notes")
  await settings.getByRole("combobox", { name: "Hide from suggestions" }).selectOption("false")
  await expect(settings.getByText(file, { exact: true }).last()).toBeVisible()
  await settings.getByRole("button", { name: "Save", exact: true }).click()
  await expect(settings.getByText("Saved and configuration reloaded.")).toBeVisible()
  expect(applied).toMatchObject([
    { scope: "project", key, value: { path: "./docs", description: "Design notes", hidden: false } },
  ])
  await expect(settings.getByRole("button", { name: `Help for ${name}` })).toBeFocused()
})

test("Ctrl+, opens settings as soon as the app loads", async ({ page }) => {
  await mockWorkspace(page, {
    name: "Settings demo",
    directory,
    provider: NO_PROVIDER,
    sessions: [],
    seed: { tabs: [] },
  })
  await page.goto("/")
  await page.keyboard.press("Control+,")
  await expect(page.getByTestId("settings-screen")).toBeVisible()
  await expect(page).toHaveURL("/settings")
})

test("Ctrl+Shift+, pops settings into its own window, which has no button for it", async ({ page }) => {
  await open(page)
  const settings = page.getByTestId("settings-screen")
  await expect(settings.getByRole("tab", { name: "Preferences", exact: true })).toBeVisible()
  await expect(page.locator('[data-action="settings-pop-out"]')).toHaveCount(0)

  const popup = page.waitForEvent("popup")
  await page.keyboard.press("Control+Shift+,")
  const window = await popup
  await expect(window.getByTestId("settings-screen")).toBeVisible()
  await expect(page.getByTestId("settings-screen")).toHaveCount(0)
})

test("a settings page survives refresh", async ({ page }) => {
  const { settings } = await open(page)
  const appearance = settings.getByRole("tab", { name: "Appearance", exact: true })
  await appearance.click()
  await expect(page).toHaveURL("/settings?tab=appearance")
  await page.reload()
  await expect(appearance).toHaveAttribute("aria-selected", "true")
  await expect(page).toHaveURL("/settings?tab=appearance")
})

test("web settings profiles share saved changes and preserve each browser’s overrides", async ({
  page,
  browser,
  baseURL,
}) => {
  const spaces: NonNullable<WorkspaceInput["spaces"]> = new Map()

  const setup = async (device: Page, appName: string, scheme: "light" | "dark") => {
    const { settings } = await openSettings(device, {
      name: "Settings profiles",
      spaces,
      seed: { settings: { general: { webAppName: appName } }, theme: { id: "oc-2", scheme } },
    })

    const region = settings.getByRole("region", { name: "Web settings profiles" })
    const labs = settings.getByRole("tab", { name: "Feature preferences", exact: true })
    const toggle = settings.getByRole("switch", { name: "Web settings profiles" })
    const preferences = settings.getByRole("tab", { name: "Preferences", exact: true })
    await expect(region).toBeVisible()
    await labs.click()
    await expect(toggle).toBeChecked()
    await preferences.click()

    return {
      region,
      labs,
      toggle,
      preferences,
      source: region.getByRole("button", { name: /^Settings source/ }),
      appName: settings.getByRole("textbox", { name: "Web app name" }),
      fold: settings.getByRole("switch", { name: "Collapse long messages" }),
    }
  }

  const desk = await setup(page, "Studio", "dark")
  await desk.region.getByRole("textbox", { name: "Profile name" }).fill("Work")
  await desk.region.getByRole("button", { name: "Create profile" }).click()
  await expect(desk.source).toHaveText("Work")

  const mobile = await browser.newContext({ baseURL, serviceWorkers: "block" })

  try {
    const other = await mobile.newPage()
    const phone = await setup(other, "Phone", "light")
    await expect(phone.appName).toHaveValue("Phone")
    await phone.source.click()
    await other.getByRole("option", { name: "Work", exact: true }).click()
    await expect(phone.appName).toHaveValue("Studio")
    await expect(other.locator("html")).toHaveAttribute("data-color-scheme", "dark")

    await phone.appName.fill("Mobile override")
    await expect(phone.region.getByRole("button", { name: "Save to profile" })).toBeEnabled()
    await desk.appName.fill("Shared desk")
    await desk.fold.press("Space")
    await desk.region.getByRole("button", { name: "Save to profile" }).click()
    await expect(desk.region.getByRole("button", { name: "Save to profile" })).toBeDisabled()
    // The other browser receives the saved field without having to reload or give up its local override.
    await expect(phone.fold).toBeChecked({ timeout: 20_000 })
    await expect(phone.appName).toHaveValue("Mobile override")
    await phone.region.getByRole("button", { name: "Use profile values" }).click()
    await expect(phone.appName).toHaveValue("Shared desk")

    await phone.labs.click()
    await phone.toggle.press("Space")
    await phone.preferences.click()
    await expect(phone.region).toBeHidden()
    await expect(phone.appName).toHaveValue("Phone")
    await expect(phone.fold).not.toBeChecked()
    await expect(other.locator("html")).toHaveAttribute("data-color-scheme", "light")
  } finally {
    await mobile.close()
  }
})

test("web app icon changes the tab and install icons and survives refresh", async ({ page }) => {
  const { settings } = await openSettings(page, {
    name: "Web app icons",
    seed: { settings: { general: { webAppName: "Studio" } } },
  })

  const picker = settings.getByRole("button", { name: /^Web app icon/ })
  const favicon = page.locator('link[rel="icon"]')
  const manifest = page.locator('link[rel="manifest"]')
  await expect(picker).toHaveText("Classic S")
  await picker.press("Enter")
  const options = page.getByRole("listbox").getByRole("option")
  await expect(options).toHaveText(["Classic S", "Mint Terminal", "Blue Orbit", "Amber Sunrise", "Violet Prism"])
  await options.getByText("Blue Orbit", { exact: true }).click()
  await expect(favicon).toHaveAttribute("href", "/icons/orbit/favicon.png")
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute("href", "/icons/orbit/apple-touch-icon.png")
  await expect(manifest).toHaveAttribute("href", /\/icons\/orbit\/site\.webmanifest\?name=Studio$/)

  await page.reload()
  await expect(picker).toHaveText("Blue Orbit")
  await expect(favicon).toHaveAttribute("href", "/icons/orbit/favicon.png")
  await settings.getByRole("tab", { name: "Feature preferences", exact: true }).click()
  const toggle = settings.getByRole("switch", { name: "Custom web app icons" })
  await toggle.press("Space")
  await expect(favicon).toHaveAttribute("href", "/favicon.ico?v=sions")
  await expect(manifest).toHaveAttribute("href", new URL("/site.webmanifest?name=Studio", page.url()).href)
  await page.reload()
  await expect(toggle).not.toBeChecked()
  await settings.getByRole("tab", { name: "Preferences", exact: true }).click()
  await expect(picker).toBeDisabled()
  await expect(picker).toHaveText("Classic S")
  await settings.getByRole("tab", { name: "Feature preferences", exact: true }).click()
  await toggle.press("Space")
  await expect(favicon).toHaveAttribute("href", "/icons/orbit/favicon.png")
})

// The Arabic dictionary chunks: built (`_assets/ar-<hash>.js`) and dev (`.../i18n/ar.ts`), for the app and the UI.
const arabic = /\/(?:_assets\/ar-[\w-]+\.js|i18n\/ar\.ts)(?:\?|$)/

async function pickArabic(page: Page) {
  const { settings } = await open(page)
  await settings.locator('[data-action="settings-language"]').click()
  await page.getByRole("listbox").getByRole("option", { name: "العربية", exact: true }).click()

  return settings
}

test("a language switch keeps settings on screen and flips direction only with the new strings", async ({ page }) => {
  const chunks = await holdRoute(page, arabic)
  const html = page.locator("html")
  const settings = await pickArabic(page)
  await chunks.arrived

  await expect(settings.getByText("Language", { exact: true })).toBeVisible()
  await expect(html).toHaveAttribute("dir", "ltr")
  await expect(html).toHaveAttribute("lang", "en")

  chunks.release()
  await expect(settings.getByText("اللغة", { exact: true })).toBeVisible()
  await expect(html).toHaveAttribute("dir", "rtl")
  await expect(html).toHaveAttribute("lang", "ar")
})

test("a language whose chunk fails to load keeps English and says so", async ({ page }) => {
  await page.route(arabic, (route) => route.abort("failed"))
  const settings = await pickArabic(page)

  await expect(page.getByText("Failed to load العربية", { exact: true })).toBeVisible()
  await expect(settings.getByText("Language", { exact: true })).toBeVisible()
  await expect(page.locator("html")).toHaveAttribute("dir", "ltr")
  await expect(settings.locator('[data-action="settings-language"]')).toContainText("English")
})

test("Questions settings default independently of old Permissions settings and survive reload", async ({ page }) => {
  const { settings } = await open(page, {
    seed: {
      settings: {
        notifications: { agent: false, permissions: false, errors: true },
        sounds: { permissionsEnabled: false, permissions: "alert-05" },
      },
    },
  })

  await settings.getByRole("tab", { name: "Notifications", exact: true }).click()
  await expect(settings.locator('[data-slot="settings-row-title"]')).toHaveText([
    "Agent",
    "Permissions",
    "Questions",
    "Errors",
    "Agent",
    "Permissions",
    "Questions",
    "Errors",
    "Interface",
  ])
  const questions = settings.getByRole("switch", { name: "Questions", exact: true })

  const permissions = settings.locator('[data-action="settings-notifications-permissions"]').getByRole("switch")

  const questionSound = settings.locator('[data-action="settings-sounds-questions"]')

  const permissionSound = settings.locator('[data-action="settings-sounds-permissions"]')

  await expect(questions).toBeChecked()
  await expect(permissions).not.toBeChecked()
  await expect(questionSound).toHaveText("Staplebops 05")
  await expect(permissionSound).toHaveText("None")
  await questions.locator("..").locator('[data-slot="switch-control"]').click()
  await expect(questions).not.toBeChecked()
  await questionSound.click()
  await page.getByRole("option", { name: "Alert 02", exact: true }).click()
  await expect(questionSound).toHaveText("Alert 02")

  await page.reload()
  await expect(questions).not.toBeChecked()
  await expect(questionSound).toHaveText("Alert 02")
  await expect(permissions).not.toBeChecked()
  await expect(permissionSound).toHaveText("None")
  await questions.locator("..").locator('[data-slot="switch-control"]').click()
  await questionSound.click()
  await page.getByRole("option", { name: "None", exact: true }).click()
  await expect(questions).toBeChecked()
  await expect(questionSound).toHaveText("None")
  await settings.getByRole("combobox", { name: "Search", exact: true }).fill("Questions")
  await expect(settings.locator('[data-setting-target="settings-notifications-questions"]')).toBeVisible()
  await expect(settings.locator('[data-setting-target="settings-sounds-questions"]')).toBeVisible()
})

test("request events use real Questions settings without disabling Permissions alerts", async ({ page }) => {
  const recorded = await recordNotifications(page)

  const transport = await installSseTransport(page, { server: SERVER })

  const workspace = await openSession(page, {
    name: "Request notifications",
    seed: { settings: { sounds: { agentEnabled: false, permissions: "alert-01", questions: "alert-02" } } },
  })

  await transport.waitForConnection()
  await page.getByRole("button", { name: "Home", exact: true }).click()
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const settings = page.getByTestId("settings-screen")

  await settings.getByRole("tab", { name: "Notifications", exact: true }).click()
  const questions = settings.getByRole("switch", { name: "Questions", exact: true })

  await expect(questions).toBeChecked()

  const event = (
    kind: "question" | "mcp-elicitation" | "websearch.provider" | "permission",
    index: number,
  ): OpenCodeEvent => {
    const base = {
      id: `evt_request_${index}`,
      created: 1700000001000 + index,
      location: { directory: workspace.directory },
    }

    if (kind === "permission")
      return {
        ...base,
        type: "permission.asked",
        data: {
          id: `per_request_${index}`,
          sessionID: workspace.session.id,
          action: "shell",
          resources: ["echo hello"],
          metadata: {},
        },
      }

    return {
      ...base,
      type: "form.created",
      data: {
        form: {
          id: `frm_request_${index}`,
          sessionID: workspace.session.id,
          title: "Input",
          metadata: { kind },
          fields: [{ key: "answer", type: "string", title: "Continue?" }],
        },
      },
    }
  }

  await transport.send(event("question", 1))
  await expect
    .poll(() => recorded.notifications)
    .toEqual([{ title: "Question requires an answer", body: "Request notifications" }])
  await expect.poll(() => recorded.sounds).toEqual([expect.stringContaining("alert-02")])

  await settings.locator('[data-action="settings-sounds-questions"]').click()
  await page.getByRole("option", { name: "None", exact: true }).click()
  await expect(settings.locator('[data-action="settings-sounds-questions"]')).toHaveText("None")
  const previews = recorded.sounds.slice()

  await transport.send(event("mcp-elicitation", 2))
  await expect
    .poll(() => recorded.notifications.map((item) => item.title))
    .toEqual(["Question requires an answer", "Input requested"])

  await questions.locator("..").locator('[data-slot="switch-control"]').click()
  await expect(questions).not.toBeChecked()
  await transport.burst([event("question", 3), event("permission", 4), event("websearch.provider", 5)])
  await expect
    .poll(() => recorded.notifications.map((item) => item.title))
    .toEqual(["Question requires an answer", "Input requested", "Permission required", "Permission required"])
  await expect
    .poll(() => recorded.sounds)
    .toEqual([...previews, expect.stringContaining("alert-01"), expect.stringContaining("alert-01")])
})

for (const [locale, dict] of [
  ["en", en],
  ["ar", ar],
] as const) {
  test(`background activity alignment stays physical and persists (${locale})`, async ({ page }) => {
    const label = dict["settings.timeline.row.backgroundActivity.title"]

    const names = {
      Hidden: dict["settings.timeline.row.backgroundActivity.off"],
      Left: dict["settings.timeline.row.backgroundActivity.left"],
      Center: dict["settings.timeline.row.backgroundActivity.center"],
      Right: dict["settings.timeline.row.backgroundActivity.right"],
    }

    const id = "ses_activity_settings"
    const childID = "ses_activity_settings_child"
    const stopped: string[] = []
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/interrupt"))
        stopped.push(request.url())

      if (request.method() === "DELETE" && new URL(request.url()).pathname.startsWith("/api/shell/"))
        stopped.push(request.url())
    })
    await openSession(page, {
      name: "Activity settings",
      sessions: [
        { id, title: "Activity settings" },
        { id: childID, parentID: id, title: "Inspect capsule" },
      ],
      sessionStatus: { [id]: { type: "busy" }, [childID]: { type: "busy" } },
      seed: { locale },
      pageMessages: (): ReturnType<NonNullable<WorkspaceInput["pageMessages"]>> => ({
        items: [
          { id: "msg_activity_user", type: "user", text: "Inspect the activity capsule", time: { created: 1 } },
          {
            id: "msg_activity_assistant",
            type: "assistant",
            agent: "build",
            model: { id: "model", providerID: "provider" },
            content: [
              {
                type: "tool",
                id: "call_activity_child",
                name: "subagent",
                state: {
                  status: "running",
                  input: { agent: "explore", description: "Inspect capsule" },
                  metadata: { sessionID: childID },
                },
                time: { created: 2 },
              },
              {
                type: "tool",
                id: "call_activity_shell",
                name: "shell",
                state: {
                  status: "completed",
                  input: { command: "sleep 120" },
                  content: [{ type: "text", text: "working" }],
                  metadata: { shellID: "shell_activity_settings", status: "running" },
                },
                time: { created: 2, completed: 3 },
              },
            ],
            time: { created: 2 },
          },
        ],
      }),
      shellCommands: [
        {
          id: "shell_activity_settings",
          status: "running",
          command: "sleep 120",
          cwd: "C:/OpenCode/Activity settings",
          shell: "bash",
          file: "/tmp/activity.out",
          metadata: { sessionID: id },
          time: { started: 2 },
        },
      ],
    })
    const capsule = page.locator('[data-slot="session-activity-chip"]')
    const panel = page.locator('[data-slot="session-activity-panel"]')
    await expect(capsule).toBeVisible()
    await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr")

    for (const value of ["Center", "Hidden", "Left", "Right"] as const) {
      await page.keyboard.press("Control+,")
      const settings = page.getByTestId("settings-screen")
      const control = settings.getByLabel(label, { exact: true })
      await expect(control).toBeVisible()
      await control.click()
      const options = page.getByRole("listbox")
      await expect(options.getByRole("option")).toHaveText([names.Hidden, names.Left, names.Center, names.Right])
      await options.getByRole("option", { name: names[value], exact: true }).click()
      await expect(control).toHaveText(names[value])
      await page.goBack()

      if (value === "Hidden") {
        await expect(capsule).toHaveCount(0)
        await expect(panel).toHaveCount(0)
        continue
      }

      await expect(capsule).toBeVisible()
      await expect
        .poll(async () => {
          const anchor = await capsule.boundingBox()
          const container = await page.locator('[data-component="session-composer-lane"]').boundingBox()

          if (!anchor || !container) return Infinity

          const offset = {
            Left: anchor.x - container.x,
            Center: anchor.x + anchor.width / 2 - container.x - container.width / 2,
            Right: anchor.x + anchor.width - container.x - container.width,
          }

          return Math.abs(offset[value])
        })
        .toBeLessThan(1)
      await capsule.click()
      await expect(panel.getByRole("menuitem")).toHaveCount(2)
      await expect
        .poll(async () => {
          const anchor = await capsule.boundingBox()
          const bounds = await panel.boundingBox()

          if (!anchor || !bounds) return Infinity

          const offset = {
            Left: anchor.x - bounds.x,
            Center: anchor.x + anchor.width / 2 - bounds.x - bounds.width / 2,
            Right: anchor.x + anchor.width - bounds.x - bounds.width,
          }

          return Math.abs(offset[value])
        })
        .toBeLessThan(1)
      await page.keyboard.press("Escape")
    }

    expect(stopped).toEqual([])
    await expect
      .poll(() =>
        page.evaluate(() => JSON.parse(localStorage.getItem("settings.v3") ?? "{}").general?.backgroundActivity),
      )
      .toBe("right")
    await page.keyboard.press("Control+,")
    await page.reload()
    await expect(page.getByTestId("settings-screen").getByLabel(label, { exact: true })).toHaveText(names.Right)
  })
}

test("another server's settings page survives refresh", async ({ page }) => {
  await mockRemoteServer(page, { directory: "/remote/settings-demo" })
  const { settings } = await open(page)

  const url = (value: URL) =>
    value.pathname === "/settings" &&
    value.searchParams.get("server") === REMOTE_SERVER &&
    value.searchParams.get("tab") === "providers"

  await page.goto(`/settings?server=${encodeURIComponent(REMOTE_SERVER)}&tab=providers`)
  await expect(settings.getByRole("heading", { name: "Providers", exact: true })).toBeVisible()
  await expect(page).toHaveURL(url)
  await page.reload()
  await expect(settings.getByRole("heading", { name: "Providers", exact: true })).toBeVisible()
  await expect(page).toHaveURL(url)
})

test("single-server settings expose scoped pages without a server picker", async ({ page }) => {
  const { settings } = await open(page, { hostname: "hailmary" })
  await expect(settings.getByRole("tab", { name: "Server", exact: true })).toBeVisible()
  await expect(settings.getByRole("tab", { name: "Servers", exact: true })).toHaveCount(0)

  for (const name of ["Projects", "Worktrees", "Providers", "Models", "Extensions"]) {
    await settings.getByRole("tab", { name, exact: true }).click()
    await expect(settings.getByRole("tab", { name, exact: true })).toHaveAttribute("aria-selected", "true")
    await expect(settings.locator('[data-action="settings-server-select"]')).toHaveCount(0)
    await expect(settings.getByText(/hailmary|This computer|Local server/i)).toHaveCount(0)
  }

  await settings.getByRole("tab", { name: "Server", exact: true }).click()
  await expect(settings.getByText("Terminal shell", { exact: true })).toBeVisible()
  await settings.getByText("zsh", { exact: true }).click()

  const updated = page.waitForRequest(
    (request) => request.method() === "PATCH" && new URL(request.url()).pathname === "/api/experimental/config",
  )

  await page.getByRole("option", { name: "bash", exact: true }).click()
  expect((await updated).postDataJSON()).toEqual({ shell: "bash" })
})

test("Conversation preferences group temporary storage, deletion and archive cleanup", async ({ page }, testInfo) => {
  const switches = (["workspace_temp", "session_temp_cleanup", "archive_temp_compaction"] as const).map((key) => ({
    key,
    description: ConfigFlag.registry[key],
    enabled: key !== "archive_temp_compaction",
    writable: true,
  }))

  const { settings } = await open(page, {
    labs: {
      switches,
      setLab: (input) => {
        const item = switches.find((item) => item.key === input.key)

        if (item) item.enabled = input.enabled

        return new Settings.Labs({ revision: "updated", switches })
      },
    },
  })

  await settings.locator('[data-action="settings-language"]').click()
  await page.getByRole("listbox").getByRole("option", { name: "한국어", exact: true }).click()
  await settings.getByRole("tab", { name: ko["settings.tab.experimental"], exact: true }).click()

  await expect(settings.getByText("workspace_temp", { exact: true })).toHaveCount(0)
  await settings.getByRole("button", { name: ko["settings.features.title"], exact: true }).click()

  const conversation = settings.getByRole("region", { name: ko["settings.experimental.group.conversation"], exact: true })

  const workspace = conversation.getByRole("switch", {
    name: ko["settings.configuration.key.experimental.workspace_temp"],
    exact: true,
  })

  await expect(workspace).toBeChecked()
  await workspace.press("Space")
  await expect(workspace).not.toBeChecked()
  await workspace.press("Space")
  await expect(workspace).toBeChecked()

  const cleanup = conversation.getByRole("switch", {
    name: ko["settings.configuration.key.experimental.session_temp_cleanup"],
    exact: true,
  })

  const compact = conversation.getByRole("switch", {
    name: ko["settings.configuration.key.experimental.archive_temp_compaction"],
    exact: true,
  })

  await expect(cleanup).toBeChecked()
  await expect(compact).not.toBeChecked()
  await compact.press("Space")
  await expect(compact).toBeChecked()
  await expect(cleanup).toBeChecked()
  await page.setViewportSize({ width: 1280, height: 1150 })
  await conversation.scrollIntoViewIfNeeded()
  await testInfo.attach("session-cleanup-ko", { body: await page.screenshot(), contentType: "image/png" })
  await cleanup.press("Space")
  await expect(cleanup).not.toBeChecked()
})

test("feature voting respects saved switches and lets a mobile user replace and withdraw a survey", async ({
  page,
}, testInfo) => {
  const votes: { key: string; choice: string; note: string; voter: string }[] = []
  let reads = 0
  const item = { key: "machines", likes: 7, dislikes: 2, status: "option" }

  await mockWorkspace(page, {
    name: "Feature feedback",
    sessions: [],
    labs: {
      switches: [{ key: "machines", description: ConfigFlag.registry.machines, enabled: false, writable: true }],
    },
    seed: {
      locale: "ko",
      tabs: [],
      settings: { general: { featureFeedback: false, newTimeline: false, showLabPreviews: false } },
    },
    feedback: {
      board() {
        reads++

        if (reads === 1) return { status: 503, body: {} }

        return {
          status: 200,
          body: {
            features: [
              item,
              { key: "newTimeline", likes: 20, dislikes: 1, status: "default" },
              { key: "modelRoles", likes: 24, dislikes: 0, status: "default" },
              { key: "tabGroups", likes: 0, dislikes: 7, status: "removed" },
            ],
          },
        }
      },
      vote(input) {
        votes.push(input)

        if (votes.length === 1) return { status: 429, body: {} }

        item.likes = input.choice === "like" ? 8 : 7
        item.dislikes = input.choice === "remove" ? 3 : 2

        return { status: 200, body: item }
      },
    },
  })
  await page.goto("/")
  await expect(page.locator("html")).toHaveAttribute("lang", "ko")
  await page.getByRole("button", { name: ko["sidebar.settings"], exact: true }).click()
  const settings = page.getByTestId("settings-screen")
  await expect(settings).toBeFocused({ timeout: APP_READY_TIMEOUT })
  await settings.getByRole("tab", { name: ko["settings.tab.experimental"], exact: true }).click()
  const enabled = settings.getByRole("switch", { name: "기능별 투표", exact: true })
  const roles = settings.getByRole("switch", { name: "모델 역할", exact: true })
  const timeline = settings.getByRole("switch", { name: "새 타임라인", exact: true })
  await expect(enabled).not.toBeChecked()
  await expect(roles).not.toBeChecked()
  expect(reads).toBe(0)
  await enabled.press("Space")
  await expect(settings.getByText(ko["settings.feedback.offline"])).toBeVisible()
  await expect(roles).toBeEnabled()
  await settings.getByRole("button", { name: ko["common.retry"], exact: true }).click()
  await expect(roles).toHaveCount(0)
  await expect(timeline).toHaveCount(0)
  await settings.getByRole("button", { name: "숨긴 옵션 보기" }).click()
  await expect(roles).toBeChecked()
  await expect(timeline).not.toBeChecked()
  await roles.press("Space")
  await expect(roles).not.toBeChecked()
  await settings.getByRole("button", { name: ko["settings.features.title"], exact: true }).click()
  const group = settings.getByRole("group", { name: "연결된 컴퓨터(워커)에 대한 의견", exact: true })
  const like = group.getByRole("button", { name: /^좋아요/ })
  const dislike = group.getByRole("button", { name: /^싫어요/ })
  await expect(like).toHaveAccessibleName("좋아요 7")
  await expect(settings.getByRole("switch", { name: ko["settings.experimental.row.tabGroups.title"] })).toHaveCount(0)
  await page.setViewportSize({ width: 390, height: 844 })
  await dislike.click()
  const note = group.getByRole("textbox", { name: ko["settings.feedback.note"] })
  await note.fill("사용하지 않는 기능입니다.")
  await note.press("Escape")
  await expect(dislike).toBeFocused()
  expect(votes).toEqual([])
  await dislike.click()
  await group.getByText(ko["settings.feedback.reason.remove"], { exact: true }).click()
  await expect(group.getByRole("radio", { name: ko["settings.feedback.reason.remove"] })).toBeChecked()
  await expect(note).toHaveValue("")
  await note.fill("사용하지 않는 기능입니다.")
  expect(await group.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
  await testInfo.attach("feature-survey-ko", { body: await group.screenshot(), contentType: "image/png" })
  const submit = group.getByRole("button", { name: ko["common.submit"] })
  await submit.click()
  await expect(group.getByRole("status")).toHaveText(ko["settings.feedback.limited"])
  await expect(note).toHaveValue("사용하지 않는 기능입니다.")
  await submit.click()
  await expect(dislike).toHaveAccessibleName("싫어요 3")
  await expect(dislike).toHaveAttribute("aria-pressed", "true")
  await page.reload()
  await expect(dislike).toHaveAttribute("aria-pressed", "true")
  await like.click()
  await expect(like).toHaveAccessibleName("좋아요 8")
  await expect(dislike).toHaveAccessibleName("싫어요 2")
  await like.click()
  await expect(group.getByRole("status")).toHaveText(ko["settings.feedback.cleared"])
  await expect(like).toHaveAccessibleName("좋아요 7")
  await expect(settings.getByRole("switch", { name: ko["settings.configuration.key.experimental.machines"] })).not.toBeChecked()
  const voter = votes[0].voter
  expect(voter).toMatch(/^[0-9a-f]{32}$/)
  const survey = { key: "machines", voter, choice: "remove", note: "사용하지 않는 기능입니다." }
  expect(votes).toEqual([
    survey,
    survey,
    { key: "machines", voter, choice: "like", note: "" },
    { key: "machines", voter, choice: "clear", note: "" },
  ])
  await page.setViewportSize({ width: 1280, height: 800 })
  await settings.getByRole("tab", { name: ko["settings.tab.experimental"], exact: true }).click()
  await expect(enabled).toBeChecked()
  await settings.getByRole("button", { name: "숨긴 옵션 보기" }).click()
  await expect(roles).not.toBeChecked()
  await enabled.press("Space")
  await expect(settings.getByRole("button", { name: /^좋아요/ })).toHaveCount(0)
  await expect(timeline).not.toBeChecked()
})

test("Labs groups server switches and omits graduated native paths", async ({ page }, testInfo) => {
  const updates: { key: string; enabled: boolean; revision: string }[] = []

  const switches = [
    ...(
      [
        "native_paths",
        "machines",
        "full_codemode",
        "codemode_repl",
        "todo_memory",
        "hierarchical_action_memory",
        "hcm_v2",
      ] satisfies ConfigFlag.Key[]
    ).map((key) => ({
      key,
      description: ConfigFlag.registry[key],
      enabled: false,
      writable: true,
    })),
    { key: "future_feature", description: "", enabled: false, writable: false },
  ]

  await mockRemoteServer(page, {
    name: "Build server",
    labs: {
      switches: [{ key: "machines", description: ConfigFlag.registry.machines, enabled: true, writable: true }],
    },
  })

  await mockWorkspace(page, {
    name: "Settings demo",
    directory,
    sessions: [],
    hostname: "My computer",
    seed: { locale: "ko", tabs: [] },
    labs: {
      switches,
      setLab: (input) => {
        updates.push(input)
        const item = switches.find((item) => item.key === input.key)

        if (item) item.enabled = input.enabled

        return new Settings.Labs({ revision: "updated", switches })
      },
    },
  })

  await page.goto("/")
  await expect(page.locator("html")).toHaveAttribute("lang", "ko")
  await page.getByRole("button", { name: ko["sidebar.settings"], exact: true }).click()
  const settings = page.getByTestId("settings-screen")
  await expect(settings).toBeFocused({ timeout: APP_READY_TIMEOUT })
  await settings.getByRole("tab", { name: ko["settings.tab.experimental"], exact: true }).click()
  const other = settings.getByRole("region", { name: ko["settings.experimental.group.other"], exact: true })
  await expect(other.getByRole("switch", { name: "future_feature" })).toBeDisabled()
  await expect(other.getByRole("list", { name: ko["settings.experimental.preview.label"] })).toHaveCount(0)
  await expect(settings.getByRole("region", { name: "Code Mode", exact: true })).toHaveCount(0)
  await testInfo.attach("experimental-only-ko", { body: await page.screenshot(), contentType: "image/png" })
  await settings.getByRole("button", { name: ko["settings.features.title"], exact: true }).click()
  await expect(other).toHaveCount(0)
  await expect(settings.getByRole("switch", { name: ko["settings.interactiveCompaction.title"] })).toBeVisible()
  const files = settings.getByRole("region", { name: ko["settings.experimental.group.files"], exact: true })
  const server = files.getByRole("group", { name: ko["settings.experimental.scope.server"], exact: true })

  await expect(settings.getByText("native_paths", { exact: true })).toHaveCount(0)
  await expect(settings.getByText(ko["nativePaths.menu.title"])).toHaveCount(0)

  const remote = server.getByRole("switch", {
    name: ko["settings.configuration.key.experimental.machines"],
    exact: true,
  })

  const current = files.getByRole("listitem").filter({ hasText: ko["settings.experimental.preview.current"] })
  await expect(remote).not.toBeChecked()
  await expect(current).toContainText([ko["settings.experimental.preview.machines.off"]])
  await expect(settings.getByRole("region", { name: "Code Mode", exact: true }).getByRole("switch")).toHaveCount(2)
  await remote.press("Space")
  await expect(remote).toBeChecked()
  await expect(current).toContainText([ko["settings.experimental.preview.machines.on"]])
  expect(updates).toEqual([{ key: "machines", enabled: true, revision: "mock" }])

  const memory = settings.getByRole("region", { name: ko["settings.experimental.group.memory"], exact: true })

  const grouping = memory.getByRole("switch", {
    name: ko["settings.configuration.key.experimental.todo_memory"],
    exact: true,
  })

  const preview = memory.getByRole("listitem").filter({ hasText: ko["settings.experimental.preview.current"] })

  await expect(memory.getByText(ko["settings.experimental.detail.todo_memory"], { exact: true })).toBeVisible()
  await expect(grouping).not.toBeChecked()
  await expect(preview).toHaveCount(1)
  await expect(preview.getByText(ko["settings.experimental.preview.todo_memory.off"], { exact: true })).toBeVisible()
  await testInfo.attach("todo-memory-off-ko", { body: await memory.screenshot(), contentType: "image/png" })
  await grouping.press("Space")
  await expect(grouping).toBeChecked()
  await expect(preview).toHaveCount(1)
  await expect(preview.getByText(ko["settings.experimental.preview.todo_memory.on"], { exact: true })).toBeVisible()
  expect(updates).toEqual([
    { key: "machines", enabled: true, revision: "mock" },
    { key: "todo_memory", enabled: true, revision: "updated" },
  ])
  await testInfo.attach("todo-memory-on-ko", { body: await memory.screenshot(), contentType: "image/png" })

  await settings.getByRole("tab", { name: ko["settings.tab.experimental"], exact: true }).click()

  const hierarchy = memory.getByRole("switch", {
    name: ko["settings.configuration.key.experimental.hierarchical_action_memory"],
    exact: true,
  })

  await expect(hierarchy).not.toBeChecked()
  await expect(
    memory.getByText(ko["settings.experimental.detail.hierarchical_action_memory"], { exact: true }),
  ).toBeVisible()

  for (const enabled of [true, false]) {
    await hierarchy.press("Space")
    await expect(hierarchy).toBeChecked({ checked: enabled })
    const state = enabled ? "on" : "off"
    await expect(
      preview.getByText(ko[`settings.experimental.preview.hierarchical_action_memory.${state}`], { exact: true }),
    ).toBeVisible()
    await testInfo.attach(`hierarchy-${state}-ko`, { body: await memory.screenshot(), contentType: "image/png" })
  }

  const hcm = memory.getByRole("switch", {
    name: ko["settings.configuration.key.experimental.hcm_v2"],
    exact: true,
  })

  await expect(hcm).not.toBeChecked()

  for (const enabled of [true, false]) {
    await hcm.press("Space")
    await expect(hcm).toBeChecked({ checked: enabled })
    const state = enabled ? "on" : "off"
    await expect(preview.getByText(ko[`settings.experimental.preview.hcm_v2.${state}`], { exact: true })).toBeVisible()
    expect(updates.at(-1)).toMatchObject({ key: "hcm_v2", enabled })
    await testInfo.attach(`hcm-${state}-ko`, { body: await memory.screenshot(), contentType: "image/png" })
  }

  await settings.getByRole("button", { name: ko["settings.features.title"], exact: true }).click()
  await expect(grouping).toBeChecked()
  await settings.locator('[data-action="settings-server-select"]:visible').click()
  await page.getByRole("menuitemradio", { name: "Build server", exact: true }).click()
  await expect(remote).toBeChecked()
  await expect(settings.getByRole("region", { name: "Code Mode", exact: true })).toHaveCount(0)
  await files.scrollIntoViewIfNeeded()
  await testInfo.attach("labs-grouped-desktop-ko", { body: await page.screenshot(), contentType: "image/png" })
  await page.setViewportSize({ width: 390, height: 844 })
  await settings
    .getByRole("tabpanel", { name: ko["settings.features.title"], exact: true })
    .evaluate((panel) => panel.scrollTo({ top: 0, behavior: "instant" }))
  await expect(remote).toBeVisible()
  expect(await files.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
  await testInfo.attach("labs-grouped-mobile-ko", { body: await page.screenshot(), contentType: "image/png" })
})

test("native path settings persist a local bridge and route mapped folders to it", async ({ page }, testInfo) => {
  const opens: { path: string; reveal?: boolean; machine?: string }[] = []
  const remoteOpens: { path: string; reveal?: boolean }[] = []
  const remote = "/srv/projects/demo"
  await mockRemoteServer(page, {
    name: "Build server",
    directory: remote,
    project: project({ id: "proj_remote", directory: remote, name: "Remote demo" }),
    onNativePathOpen: (input) => remoteOpens.push(input),
  })

  const permission = { key: "native_paths", description: "", enabled: false, writable: true }

  const { settings } = await open(page, {
    hostname: "My computer",
    labs: {
      switches: [permission],
      setLab: ({ enabled }) => {
        permission.enabled = enabled

        return new Settings.Labs({ revision: "updated", switches: [{ ...permission }] })
      },
    },
    onNativePathOpen: (input) => opens.push(input),
    machines: [{ id: "desktop", status: { type: "online", os: "windows", arch: "x64" } }],
  })

  await settings.getByRole("tab", { name: "Servers", exact: true }).click()
  const local = settings.getByRole("region", { name: "My computer", exact: true })
  const server = settings.getByRole("region", { name: "Build server", exact: true })
  const localSwitch = local.getByRole("switch", { name: "Runs on this computer", exact: true })
  const remoteSwitch = server.getByRole("switch", { name: "Runs on this computer", exact: true })
  const allow = local.getByRole("switch", { name: "Allow opening files and folders on this server" })
  await expect(allow).not.toBeChecked()
  await allow.press("Space")
  await expect(allow).toBeChecked()
  await settings.getByRole("tab", { name: "Preferences", exact: true }).click()
  const enabled = settings.getByRole("switch", { name: "Show file and folder opening menus", exact: true })
  await expect(enabled).toBeChecked()
  await settings.getByRole("tab", { name: "Servers", exact: true }).click()
  await expect(localSwitch).not.toBeChecked()
  await remoteSwitch.press("Space")
  await expect(remoteSwitch).toBeChecked()
  await localSwitch.press("Space")
  await expect(localSwitch).toBeChecked()
  await expect(remoteSwitch).not.toBeChecked()

  const add = server.locator("form").filter({ has: page.getByRole("button", { name: "Add mapping", exact: true }) })
  await add.getByRole("textbox", { name: "Directory on this server", exact: true }).fill("/srv/projects")
  await add.getByRole("textbox", { name: "Directory on this computer", exact: true }).fill("Z:\\projects")
  await add.getByRole("button", { name: "Add mapping", exact: true }).click()
  const saved = server.locator("form").filter({ has: page.getByRole("button", { name: "Save", exact: true }) })
  await expect(saved.getByRole("textbox", { name: "Directory on this computer", exact: true })).toHaveValue(
    "Z:\\projects",
  )

  await add.getByRole("textbox", { name: "Directory on this server", exact: true }).fill("/srv/projects/")
  await add.getByRole("textbox", { name: "Directory on this computer", exact: true }).fill("Y:\\duplicate")
  await expect(add.getByRole("button", { name: "Add mapping", exact: true })).toBeDisabled()
  await page.reload()
  await expect(localSwitch).toBeChecked()
  await expect(remoteSwitch).not.toBeChecked()
  await expect(saved.getByRole("textbox", { name: "Directory on this server", exact: true })).toHaveValue(
    "/srv/projects",
  )

  await openProject(page)

  const localOpen = page.waitForResponse((response) =>
    response.url().startsWith(`${SERVER}/api/experimental/native-paths/open`),
  )

  await settings.getByRole("button", { name: "Open folder", exact: true }).click()
  expect((await localOpen).status()).toBe(204)
  expect(opens).toEqual([{ path: directory }])

  await settings.getByRole("button", { name: "Back to projects", exact: true }).click()
  await settings.getByRole("tab", { name: "Servers", exact: true }).click()
  const localComputer = local.getByRole("group", { name: "Local computer", exact: true }).getByRole("button")
  await localComputer.click()
  await page.getByRole("option", { name: "desktop", exact: true }).click()
  await page.reload()
  await expect(localComputer).toContainText("desktop")
  await settings.getByRole("tab", { name: "Projects", exact: true }).click()
  await settings.locator('[data-action="settings-server-select"]:visible').click()
  await page.getByRole("menuitemradio", { name: "Build server", exact: true }).click()
  await settings.getByRole("button", { name: "Other projects", exact: true }).click()
  await settings.getByRole("button", { name: "Remote demo", exact: true }).click()

  const mappedOpen = page.waitForResponse((response) =>
    response.url().startsWith(`${SERVER}/api/experimental/native-paths/open`),
  )

  await settings.getByRole("button", { name: "Open folder", exact: true }).click()
  expect((await mappedOpen).status()).toBe(204)
  expect(opens).toEqual([{ path: directory }, { path: "Z:\\projects\\demo", machine: "desktop" }])
  expect(remoteOpens).toEqual([])

  await settings.getByRole("button", { name: "Back to projects", exact: true }).click()
  await settings.getByRole("tab", { name: "Servers", exact: true }).click()
  await saved.getByRole("button", { name: "Delete", exact: true }).click()
  await expect(saved).toHaveCount(0)
  await page.reload()
  await expect(saved).toHaveCount(0)
  await expect(localSwitch).toBeChecked()
  await settings.getByRole("tab", { name: "Preferences", exact: true }).click()
  await enabled.press("Space")
  await expect(enabled).not.toBeChecked()
  await page.reload()
  await expect(enabled).not.toBeChecked()
  await settings.getByRole("tab", { name: "Servers", exact: true }).click()
  await expect(localSwitch).toHaveCount(0)
  await settings.getByRole("tab", { name: "Preferences", exact: true }).click()
  await enabled.press("Space")
  await expect(enabled).toBeChecked()
  await settings.locator('[data-action="settings-language"]').click()
  await page.getByRole("listbox").getByRole("option", { name: "한국어", exact: true }).click()
  await settings.getByRole("tab", { name: ko["settings.tab.servers"], exact: true }).click()
  await expect(local.getByRole("switch", { name: ko["nativePaths.local.title"] })).toBeChecked()
  await expect(local.getByRole("switch", { name: ko["nativePaths.server.title"] })).toBeChecked()
  await testInfo.attach("native-server", { body: await page.screenshot(), contentType: "image/png" })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(local).toBeVisible()
  await expect(settings.getByText(ko["nativePaths.title"], { exact: true })).toHaveCount(0)
  await testInfo.attach("native-mobile", { body: await page.screenshot(), contentType: "image/png" })
  await settings.getByRole("button", { name: ko["settings.tab.servers"], exact: true }).click()
  await page.getByRole("menuitemradio", { name: ko["settings.tab.preferences"], exact: true }).click()
  await expect(settings.locator('[data-action="settings-language"]')).toBeVisible()
  await expect(settings.getByText(ko["nativePaths.menu.title"])).toHaveCount(0)
})

test("several servers share one selected server across per-server pages", async ({ page }) => {
  const offline = "http://127.0.0.1:4099"
  await mockRemoteServer(page, {
    name: "Build server",
    directory: "/remote/settings-demo",
    provider: {
      all: [{ id: "openrouter", name: "OpenRouter", models: { kimi: { id: "kimi", name: "Kimi K2.5" } } }],
      connected: ["openrouter"],
      default: { providerID: "openrouter", modelID: "kimi" },
    },
    integrations: [{ id: "openrouter", name: "OpenRouter", methods: [{ type: "key" }], connections: [] }],
  })
  // Nothing answers on the offline server.
  await seed(page, {
    servers: [
      { url: REMOTE_SERVER, name: "Build server" },
      { url: offline, name: "Offline box" },
    ],
  })
  const { settings } = await open(page, { hostname: "hailmary" })
  const switcher = settings.locator('[data-action="settings-server-select"]:visible')
  const connected = settings.locator('[data-component="connected-providers-section"]')

  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  // The server the app runs beside is named by its hostname; only the menu that chooses a server adds "This computer".
  await expect(switcher).toHaveText("Serverhailmary")
  await expect(connected.getByText("No connected providers")).toBeVisible()
  await switcher.click()
  await expect(page.getByRole("menuitemradio")).toHaveText(["hailmary· This computer", "Build server", /^Offline box/])
  await page.getByRole("menuitemradio", { name: "Build server", exact: true }).click()
  await expect(connected.getByText("OpenRouter", { exact: true })).toBeVisible()
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("server") === REMOTE_SERVER && url.searchParams.get("tab") === "providers",
  )

  await settings.getByRole("tab", { name: "Models", exact: true }).click()
  await expect(switcher).toHaveText("ServerBuild server")
  await expect(settings.getByRole("switch", { name: "Kimi K2.5", exact: true })).toBeVisible()

  await switcher.click()
  await page.getByRole("menuitemradio", { name: /^Offline box/ }).click()
  await expect(settings.getByRole("status").filter({ hasText: "Can't reach Offline box" })).toBeVisible()
  await expect(settings.getByRole("button", { name: "Retry", exact: true })).toBeVisible()
  await expect(settings.getByRole("button", { name: "Edit server", exact: true })).toBeVisible()
})

for (const server of [
  { name: "Signed-out box", url: REMOTE_SERVER, password: "secret" },
  // Nothing answers on this server.
  { name: "Offline box", url: "http://127.0.0.1:4099" },
]) {
  test(`a project route on an unavailable server falls back to its Projects page (${server.name})`, async ({
    page,
  }) => {
    const remote = "/remote/settings-demo"
    await mockWorkspace(page, {
      name: "Settings demo",
      directory,
      provider: NO_PROVIDER,
      sessions: [],
      seed: { tabs: [] },
    })

    if (server.password)
      await mockRemoteServer(page, { name: server.name, directory: remote, password: server.password })

    if (!server.password) await seed(page, { servers: [{ url: server.url, name: server.name }] })
    await page.goto(
      `/settings?server=${encodeURIComponent(server.url)}&project=${encodeURIComponent(remote)}&tab=general`,
    )
    const settings = page.getByTestId("settings-screen")
    await expect(settings.getByRole("status").filter({ hasText: `Can't reach ${server.name}` })).toBeVisible()
    await expect(settings.getByRole("heading", { name: "Projects", exact: true })).toBeVisible()
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get("server") === server.url &&
        url.searchParams.get("tab") === "projects" &&
        !url.searchParams.has("project"),
    )
  })
}

test("project list menus rename, edit, add, and stay inside the scrollport", async ({ page }) => {
  const projects = ["rebase", "dinocms", "opencode", "Playground"].map((name, index) =>
    project({ id: `project-${index}`, directory: `/projects/${name}`, name }),
  )

  const added = project({ id: "project-added", directory: "/projects/added", name: "added" })

  const { settings } = await open(page, {
    name: "rebase",
    directory: "/projects/rebase",
    project: { id: "project-0" },
    projects,
    // The server registers a project when it first resolves its directory.
    onLocationGet: (directory) => {
      if (directory === added.worktree && !projects.includes(added)) projects.push(added)
    },
    sessions: [],
    fileList: () => [],
  })

  await settings.getByRole("tab", { name: "Projects", exact: true }).click()
  const panel = settings.getByRole("tabpanel")
  const list = panel.getByRole("list")
  await expect(list.getByRole("listitem")).toHaveCount(1)
  await expect(list.getByRole("button", { name: "rebase", exact: true })).toBeVisible()
  const others = panel.getByRole("button", { name: "Other projects", exact: true })
  await expect(others).toContainText("3")
  await expect(others).toHaveAttribute("aria-expanded", "false")
  await others.click()
  await expect(others).toHaveAttribute("aria-expanded", "true")
  await expect(panel.getByRole("listitem")).toHaveCount(4)
  await others.click()
  const search = panel.getByRole("searchbox", { name: "Search projects" })
  await search.fill("/projects/dinocms")
  await expect(panel.getByRole("listitem")).toHaveCount(1)
  await expect(panel.getByRole("button", { name: "dinocms", exact: true })).toBeVisible()
  await expect(panel.getByRole("heading", { name: "Other projects", exact: true })).toBeVisible()
  await search.fill("")
  await expect(panel.getByRole("listitem")).toHaveCount(1)
  await others.click()
  await expect(panel.getByRole("listitem")).toHaveCount(4)

  const addTrigger = panel
    .getByRole("listitem")
    .filter({ hasText: "dinocms" })
    .getByRole("button", { name: "More options", exact: true })

  await addTrigger.focus()
  await addTrigger.press("Enter")
  const menu = page.getByRole("menu")
  await expect(menu.getByRole("menuitem")).toHaveText(["Add project", "Edit", "Rename", "Open containing folder"])
  const addProject = menu.getByRole("menuitem", { name: "Add project", exact: true })
  await expect(addProject).toBeFocused()
  await addProject.press("Enter")
  await expect(menu).toBeHidden()
  await expect(others).toContainText("2")
  const addedProjects = panel.getByRole("list").filter({ hasText: "rebase" })
  await expect(addedProjects.getByRole("listitem")).toHaveCount(2)
  await expect(addedProjects.getByRole("button", { name: "dinocms", exact: true })).toBeFocused()
  const card = panel.getByRole("listitem").filter({ hasText: "rebase" })
  const more = card.getByRole("button", { name: "More options", exact: true })
  await more.click()
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Edit",
    "Rename",
    "Open containing folder",
    "Clear notifications",
    "Close",
  ])
  await menu.getByRole("menuitem", { name: "Edit", exact: true }).click()
  await expect(panel.getByRole("heading", { name: "rebase", exact: true })).toBeVisible()
  await settings.getByRole("button", { name: "Back to projects", exact: true }).click()

  await page.setViewportSize({ width: 600, height: 720 })
  // Each project card stays fully inside every horizontal clip ancestor.
  await expect
    .poll(() =>
      card.evaluate((row) => {
        const bounds = row.getBoundingClientRect()
        const clips = []

        for (let parent = row.parentElement; parent; parent = parent.parentElement) {
          if (getComputedStyle(parent).overflowX === "visible") continue
          const clip = parent.getBoundingClientRect()
          clips.push(bounds.left - clip.left, clip.right - bounds.right)
        }

        return Math.min(...clips)
      }),
    )
    .toBeGreaterThanOrEqual(4)
  await expect(panel).toHaveJSProperty("scrollWidth", await panel.evaluate((element) => element.clientWidth))
  await page.setViewportSize({ width: 1280, height: 720 })

  await more.click()
  await menu.getByRole("menuitem", { name: "Rename", exact: true }).click()
  const rename = panel.getByRole("textbox", { name: "Rename", exact: true })
  await expect(rename).toBeFocused()
  await rename.fill("Renamed project")

  const renamed = page.waitForRequest(
    (request) => request.method() === "PATCH" && new URL(request.url()).pathname === "/api/project/project-0",
  )

  await rename.press("Enter")
  expect((await renamed).postDataJSON()).toEqual({ name: "Renamed project" })
  await expect(panel.getByRole("button", { name: "Renamed project", exact: true })).toBeVisible()

  await panel.getByRole("button", { name: "Add project", exact: true }).click()
  const picker = page.getByRole("dialog", { name: "Open project", exact: true })
  await picker.getByRole("combobox").fill("/projects/added")
  await picker.getByRole("combobox").press("Enter")
  const select = picker.getByRole("button", { name: "Select folder", exact: true })
  await expect(select).toBeEnabled()
  await select.click()
  await expect(picker).toBeHidden()
  await expect(panel.getByRole("heading", { name: "added", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Home", exact: true }).click()
  await expect(page.locator('[data-component="home-project-row"]').filter({ hasText: "dinocms" })).toBeVisible()
})

test("a project rename that hangs keeps its field focused, and Escape cancels it without leaving settings", async ({
  page,
}) => {
  const { settings } = await open(page)
  const hold = await holdRoute(page, (url) => url.pathname === `/api/project/${projectID}`, { method: "PATCH" })
  await settings.getByRole("tab", { name: "Projects", exact: true }).click()
  const card = settings.getByRole("listitem").filter({ hasText: "Settings demo" })
  await card.getByRole("button", { name: "More options", exact: true }).click()
  await page.getByRole("menu").getByRole("menuitem", { name: "Rename", exact: true }).click()
  const rename = settings.getByRole("textbox", { name: "Rename", exact: true })
  await expect(rename).toBeFocused()
  await rename.fill("Renamed demo")
  await rename.press("Enter")
  await hold.arrived

  await expect(rename).toHaveAttribute("aria-busy", "true")
  await expect(rename).toHaveAttribute("readonly", "")
  await expect(rename).toBeFocused()
  await rename.press("Escape")
  await expect(card.getByRole("button", { name: "Settings demo", exact: true })).toBeFocused()
  await expect(settings).toBeVisible()
  hold.release()
})

test("project settings open as a nested view that keeps its route", async ({ page }) => {
  const { settings } = await open(page)
  await openProject(page)
  await expect(settings.getByRole("tab", { name: "General", exact: true })).toBeVisible()
  await expect(settings.getByRole("tab", { name: "Extensions", exact: true })).toBeVisible()
  await expect(settings.getByRole("tab", { name: "Scripts", exact: true })).toHaveCount(0)
  const menu = page.getByRole("menu")
  await settings.locator(".settings-tab-header").getByRole("button", { name: "More options", exact: true }).click()
  await expect(menu.getByRole("menuitem")).toHaveText(["Open containing folder", "Clear notifications", "Close"])
  // Escape must reach the menu, not the settings screen behind it.
  await expect.poll(() => menu.evaluate((element) => element.contains(document.activeElement))).toBe(true)
  await page.keyboard.press("Escape")
  await expect(menu).toBeHidden()
  await expect(settings.getByRole("button", { name: "Back to projects", exact: true })).toBeVisible()

  await settings.getByRole("tab", { name: "Worktrees", exact: true }).click()
  await expect(settings.getByRole("heading", { name: "Worktrees", exact: true })).toBeVisible()

  const route = (url: URL) =>
    url.pathname === "/settings" &&
    url.searchParams.get("server") === SERVER &&
    url.searchParams.get("project") === directory &&
    url.searchParams.get("tab") === "workspaces"

  await expect(page).toHaveURL(route)
  await page.reload()
  await expect(settings.getByRole("heading", { name: "Worktrees", exact: true })).toBeVisible()
  await expect(page).toHaveURL(route)
  await page.keyboard.press("Escape")
  await expect(settings.getByRole("heading", { name: "Projects", exact: true })).toBeVisible()
})

// The desktop app reopens its last settings URL on launch, so a crash on this page would repeat on every restart.
test("a project whose folder is gone opens its settings with a notice", async ({ page }) => {
  await mockWorkspace(page, {
    name: "Settings demo",
    directory,
    provider: NO_PROVIDER,
    sessions: [],
    seed: { tabs: [] },
  })
  await mockMissingLocation(page, directory)

  const plugins = page.waitForResponse((response) => {
    const url = new URL(response.url())

    return url.pathname === "/api/plugin" && url.searchParams.get("location[directory]") === directory
  })

  await page.goto(
    `/settings?server=${encodeURIComponent(SERVER)}&project=${encodeURIComponent(directory)}&tab=extensions`,
  )
  expect((await plugins).status()).toBe(404)
  const settings = page.getByTestId("settings-screen")
  const notice = settings.getByRole("status").filter({ hasText: "Project folder not found" })
  await expect(notice).toContainText(directory)
  await settings.getByRole("tab", { name: "Plugins", exact: true }).click()

  await expect(
    settings.getByRole("tabpanel", { name: "Plugins", exact: true }).getByText("No plugins yet", { exact: true }),
  ).toBeVisible()

  await settings.getByRole("tab", { name: "General", exact: true }).click()
  await expect(settings.getByRole("textbox", { name: "Project name", exact: true })).toBeVisible()
  await expect(notice).toContainText(directory)
})

test("a project plugin list that fails to load offers Retry instead of an empty list", async ({ page }) => {
  const { settings } = await open(page)
  await openProject(page)
  const lists = { failing: true }

  // Only the project's list carries a location; the server-wide list still loads.
  await page.route(/\/api\/plugin\?.*location/, (route) =>
    route.fulfill(
      lists.failing
        ? {
            status: 500,
            json: { name: "UnknownError", data: { message: "config is invalid" } },
            headers: { "access-control-allow-origin": "*" },
          }
        : {
            json: {
              location: { directory },
              data: [{ id: "project-plugin", source: { type: "package", target: "project-plugin" } }],
            },
            headers: { "access-control-allow-origin": "*" },
          },
    ),
  )

  await settings.getByRole("tab", { name: "Extensions", exact: true }).click()
  await settings.getByRole("tab", { name: "Plugins", exact: true }).click()
  const panel = settings.getByRole("tabpanel", { name: "Plugins", exact: true })
  await expect(panel.getByRole("status")).toContainText("Could not load plugins")
  await expect(panel.getByText("No plugins yet", { exact: true })).toHaveCount(0)

  lists.failing = false
  await panel.getByRole("button", { name: "Try again", exact: true }).click()
  await expect(panel.getByText("project-plugin", { exact: true })).toBeVisible()
  await expect(panel.getByRole("status")).toHaveCount(0)
})

test("Extensions adds an MCP server and pins its individual items without opening Configuration", async ({ page }) => {
  const registrations: ExperimentalMcpRegisterInput[] = []

  const items: McpInventoryItem[] = [
    { kind: "tool", name: "find", key: "find", description: "Search the team handbook.", pinned: false },
    { kind: "resource", name: "Team handbook", key: "docs://handbook", pinned: false },
    { kind: "template", name: "Chapter", key: "docs://chapters/{id}", pinned: false },
    { kind: "prompt", name: "find", key: "find", description: "Guide a documentation search.", pinned: false },
  ]

  const pins = new Set<string>()

  const { settings } = await open(page, {
    mcp: () => registrations.map((input) => ({ name: input.server, status: { status: "connected" } })),
    mcpManagement: {
      initiallyEnabled: false,
      register: (input) => registrations.push(input),
      inventory: (server) => server === "team-docs" ? items.map((item) => ({
        ...item, pinned: pins.has(`${item.kind}/${item.key}`),
      })) : [],
      pin: (input) => {
        const id = `${input.kind}/${input.key}`

        if (input.pinned) pins.add(id)
        else pins.delete(id)
      },
    },
  })

  await settings.getByRole("tab", { name: "Extensions", exact: true }).click()
  await settings.getByRole("button", { name: "Enable MCP management" }).click()
  await settings.getByRole("button", { name: "Add MCP server" }).click()

  const dialog = page.getByRole("dialog", { name: "Add MCP server" })
  await expect(dialog.getByRole("button", { name: "Add MCP server" })).toBeDisabled()
  await dialog.getByLabel("Server name", { exact: true }).fill("team-docs")
  await dialog.getByLabel("Server URL", { exact: true }).fill("https://docs.example.test/mcp")
  await dialog.getByRole("button", { name: "Add MCP server" }).click()
  await expect(dialog).toBeHidden()
  expect(registrations).toMatchObject([{ server: "team-docs", scope: "global", config: { type: "remote", url: "https://docs.example.test/mcp" } }])

  const disclose = settings.getByRole("button", { name: "Items from team-docs" })
  await disclose.press("Enter")
  await expect(disclose).toHaveAttribute("aria-expanded", "true")
  const groups = [["Tools", "find"], ["Resources", "Team handbook"], ["Resource templates", "Chapter"], ["Prompts", "find"]] as const
  const pin = (group: string, name: string) => settings.getByRole("region", { name: group, exact: true }).getByRole("switch", { name: `Pin ${name}`, exact: true })

  for (const [group, name] of groups) {
    await settings.getByRole("region", { name: group, exact: true }).getByText("Pin", { exact: true }).click()
    await expect(pin(group, name)).toBeChecked()
  }

  await pin("Tools", "find").press("Space")
  await expect(pin("Tools", "find")).not.toBeChecked()
  await page.reload()
  await settings.getByRole("tab", { name: "Extensions", exact: true }).click()
  await disclose.click()
  await expect(pin("Tools", "find")).not.toBeChecked()
  await expect(pin("Prompts", "find")).toBeChecked()
  await expect(pin("Resources", "Team handbook")).toBeChecked()
})

test("project extensions link Console MCPs and skills and offer sign-in as the server-wide page does", async ({
  page,
  context,
}) => {
  const consoleUrl = CONSOLE_URL
  await context.route("https://opencode.ai/console/**", (route) => route.fulfill({ body: "Console" }))

  const { settings } = await open(page, {
    configEntries: [
      {
        type: "document",
        info: {
          mcp: {
            servers: {
              slack: consoleGateway("slack"),
              github: consoleGateway("github", { protocol: "2026-07-28" }),
            },
          },
        },
      },
    ],
    mcp: [
      ...["figma", "github", "slack"].map((name) => ({ name, status: { status: "connected" } })),
      { name: "stripe", integrationID: "stripe-oauth", status: { status: "needs_auth", error: "Sign in required" } },
    ],
    integrations: [
      consoleSignIn,
      {
        id: "stripe-oauth",
        name: "Stripe",
        methods: [{ id: "oauth", type: "oauth" }],
        connections: [],
        metadata: { source: "mcp" },
      },
    ],
    skills: [
      { id: "review", name: "Code review", path: "/home/test/.config/sionscode/skills/review/SKILL.md", content: "x" },
      { id: "funnel", name: "Funnel analytics", path: "skill://funnel/SKILL.md", content: "x" },
    ],
  })

  await openProject(page)
  await settings.getByRole("tab", { name: "Extensions", exact: true }).click()

  // Console's servers are shared with every project, so they list under Shared.
  const mcps = settings.getByRole("tabpanel", { name: "MCPs", exact: true })
  await mcps.getByRole("button", { name: /^Shared/ }).click()
  await expect(mcps.getByRole("switch", { name: "figma", exact: true })).toBeVisible()
  // As on the server-wide page, a dot shows each status and the words stay for assistive technology.
  await expect(mcps.getByRole("switch", { name: "slack", exact: true })).toHaveAccessibleDescription("Connected")
  await expect(mcps.getByRole("switch", { name: "github", exact: true })).toHaveCount(0)
  await expect(mcps.getByRole("button", { name: "Manage figma in Console", exact: true })).toHaveCount(0)
  // A server that needs a sign-in asks for it in the switch's place, as on the server-wide page.
  await expect(mcps.getByRole("button", { name: "Sign in to stripe", exact: true })).toHaveText("Sign in")
  await expect(mcps.getByRole("switch", { name: "stripe", exact: true })).toHaveCount(0)

  const connection = page.waitForEvent("popup")
  await mcps.getByRole("button", { name: "Connect github in Console", exact: true }).click()
  await expect(await connection).toHaveURL(`${consoleUrl}/org_acme/extensions?connect=github`)

  const manage = page.waitForEvent("popup")
  await mcps.getByRole("button", { name: "Manage slack in Console", exact: true }).click()
  await expect(await manage).toHaveURL(`${consoleUrl}/org_acme/extensions/mcp/slack`)

  await settings.getByRole("tab", { name: "Skills", exact: true }).click()
  const skills = settings.getByRole("tabpanel", { name: "Skills", exact: true })
  await skills.getByRole("button", { name: /^Shared/ }).click()
  await expect(skills.getByText("Code review", { exact: true })).toBeVisible()
  await expect(skills.getByRole("button", { name: "Manage Code review in Console", exact: true })).toHaveCount(0)

  const skill = page.waitForEvent("popup")
  await skills.getByRole("button", { name: "Manage Funnel analytics in Console", exact: true }).click()
  await expect(await skill).toHaveURL(`${consoleUrl}/org_acme/extensions?kind=skills&search=funnel`)
})

test("a Console skill links to Console's home when no Console MCP names the workspace", async ({ page, context }) => {
  await context.route(`${CONSOLE_URL}**`, (route) => route.fulfill({ body: "Console" }))

  const { settings } = await open(page, {
    integrations: [consoleSignIn],
    skills: [{ id: "funnel", name: "Funnel analytics", path: "skill://funnel/SKILL.md", content: "x" }],
  })

  await settings.getByRole("tab", { name: "Extensions", exact: true }).click()
  await settings.getByRole("tab", { name: "Skills", exact: true }).click()

  const skill = page.waitForEvent("popup")
  await settings.getByRole("button", { name: "Manage Funnel analytics in Console", exact: true }).click()
  await expect(await skill).toHaveURL(CONSOLE_URL)
})

for (const field of [
  {
    name: "color",
    label: "",
    initial: "orange",
    next: "blue",
    patches: [{ icon: { color: "blue", override: "" } }, { icon: { color: "orange", override: "" } }],
  },
  {
    name: "name",
    label: "Project name",
    initial: "Settings demo",
    next: "Renamed project",
    patches: [{ name: "Renamed project" }, { name: "Settings demo" }],
  },
]) {
  test(`project autosave keeps the final ${field.name} when reverting during a save`, async ({ page }) => {
    const { settings } = await open(page, {
      project: { icon: { color: "orange" }, commands: { start: "echo setup" }, sandboxes },
    })

    await openProject(page)
    const hold = await holdRoute(page, (url) => url.pathname === `/api/project/${projectID}`, { method: "PATCH" })

    const edit = async (value: string) => {
      if (field.name === "color") {
        await settings.getByRole("button", { name: `Select ${value} color`, exact: true }).click()

        return
      }

      const input = settings.getByRole("textbox", { name: field.label, exact: true })
      await input.fill(value)
      await input.blur()
    }

    await edit(field.next)
    await hold.arrived
    await edit(field.initial)
    expect(hold.requests.map((request) => request.postDataJSON())).toEqual([field.patches[0]])
    hold.release()
    await expect.poll(() => hold.requests.map((request) => request.postDataJSON())).toEqual(field.patches)
    await expect(settings.locator('[aria-busy="true"]')).toHaveCount(0)

    await settings.getByRole("tab", { name: "Worktrees", exact: true }).click()
    await settings.getByRole("tab", { name: "General", exact: true }).click()

    if (field.name === "color") {
      await expect(settings.getByRole("button", { name: "Select orange color", exact: true })).toHaveAttribute(
        "aria-pressed",
        "true",
      )

      return
    }

    await expect(settings.getByRole("textbox", { name: field.label, exact: true })).toHaveValue(field.initial)
  })
}

test("clearing project fields sends explicit removal values", async ({ page }) => {
  const { settings } = await open(page)
  await openProject(page)
  const startup = settings.getByRole("textbox", { name: "Worktree startup script", exact: true })
  await expect(startup).toHaveValue("echo setup")
  const icon = settings.getByRole("button", { name: "Project icon", exact: true })
  await expect(icon.locator("img")).toHaveCount(1)
  const color = settings.getByRole("button", { name: "Select orange color", exact: true })

  for (const step of [
    {
      act: async () => {
        await startup.clear()
        await startup.blur()
      },
      patch: { commands: { start: "" } },
    },
    { act: () => icon.click(), patch: { icon: { color: "orange", override: "" } } },
    {
      act: async () => {
        await expect(color).toHaveAttribute("aria-pressed", "true")
        await color.click()
      },
      patch: { icon: { color: "", override: "" } },
    },
  ]) {
    const saved = patched(page)
    await step.act()
    expect((await saved).postDataJSON()).toEqual(step.patch)
    await expect(settings.locator('[aria-busy="true"]')).toHaveCount(0)
  }
})

test("project settings explain missing local setup and generate an icon from text", async ({ page }) => {
  const { settings } = await open(page)
  await openProject(page)
  await expect(settings.getByText(directory, { exact: true })).toBeVisible()
  await settings.getByRole("button", { name: "Open folder", exact: true }).click()
  await expect(page.getByText(/Cannot open this path.*Runs on this computer/)).toBeVisible()
  await settings.getByRole("textbox", { name: "Icon text", exact: true }).fill("Code")
  const generate = settings.getByRole("button", { name: "Generate", exact: true })

  const fits = await generate.evaluate((button) => {
    const row = button.closest('[data-component="settings-row"]')!.getBoundingClientRect()
    const bounds = button.getBoundingClientRect()

    return bounds.left >= row.left && bounds.right <= row.right
  })

  const saved = patched(page)
  await generate.click()
  expect((await saved).postDataJSON()).toEqual({
    icon: { color: "orange", override: expect.stringMatching(/^data:image\/png;base64,/) },
  })
  const icon = settings.getByRole("button", { name: "Project icon", exact: true }).locator("img")
  await expect(icon).toHaveAttribute("src", /^data:image\/png;base64,/)

  const lines = await icon.evaluate(async (image: HTMLImageElement) => {
    await image.decode()
    const canvas = document.createElement("canvas")
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    const ctx = canvas.getContext("2d")!
    ctx.drawImage(image, 0, 0)
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    const pixels = new Uint32Array(data.buffer)
    let lines = 0
    let previous = false

    for (let y = 0; y < canvas.height; y++) {
      const ink = pixels.subarray(y * canvas.width, (y + 1) * canvas.width).some((pixel) => pixel !== pixels[0])

      if (ink && !previous) lines++
      previous = ink
    }

    return lines
  })

  expect({ fits, lines }).toEqual({ fits: true, lines: 2 })
})

test("project logo actions save the discovered and generated icons to the selected project", async ({ page }) => {
  const images = { find: override.replace("red", "green"), codex: override.replace("red", "blue") }

  const { settings } = await open(page, {
    projectLogo: (source, requested, name) =>
      requested === directory && (source === "find" || name === "Settings demo") ? images[source] : null,
  })

  await openProject(page)

  for (const [label, image] of [
    ["Find logo", images.find],
    ["Generate with Codex", images.codex],
  ] as const) {
    const saved = patched(page)
    await settings.getByRole("button", { name: label, exact: true }).click()
    expect((await saved).postDataJSON()).toEqual({ icon: { color: "orange", override: image } })
    await expect(settings.getByRole("button", { name: "Project icon", exact: true }).locator("img")).toHaveAttribute(
      "src",
      image,
    )
  }
})

test("Enter removes a custom project icon, and a failed save stays marked until it is sent again", async ({ page }) => {
  const { settings } = await open(page)
  await openProject(page)
  const icon = settings.getByRole("button", { name: "Project icon", exact: true })
  await expect(icon.locator("img")).toHaveCount(1)

  // Keyboard and touch users never hover, so activating the icon alone removes it.
  const cleared = patched(page)
  await icon.focus()
  await page.keyboard.press("Enter")
  expect((await cleared).postDataJSON()).toEqual({ icon: { color: "orange", override: "" } })
  await expect(icon.locator("img")).toHaveCount(0)
  await expect(settings.locator('[aria-busy="true"]')).toHaveCount(0)

  // Only the next save fails.
  let failed = false

  await page.route(new RegExp(`/api/project/${projectID}(\\?|$)`), (route) => {
    if (route.request().method() !== "PATCH" || failed) return route.fallback()
    failed = true

    return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "down" }) })
  })

  const blue = settings.getByRole("button", { name: "Select blue color", exact: true })
  const retry = settings.getByRole("button", { name: "Try again", exact: true })
  await blue.click()
  await expect(retry).toBeVisible()
  await expect(icon).toHaveAttribute("aria-invalid", "true")
  await expect(blue).toHaveAttribute("aria-pressed", "true")
  await expect(settings.locator('[aria-busy="true"]')).toHaveCount(0)

  const resent = patched(page)
  await retry.click()
  expect((await resent).postDataJSON()).toEqual({ icon: { color: "blue", override: "" } })
  await expect(retry).toHaveCount(0)
  await expect(icon).not.toHaveAttribute("aria-invalid")
})

test("shortcuts list Search sessions once and unbind a shortcut while recording it", async ({ page }) => {
  // Opening Settings from Home registers Home's Find, which must not add a second Search sessions.
  const { settings } = await open(page)
  await settings.getByRole("tab", { name: "Shortcuts", exact: true }).click()
  await expect(settings.locator('[data-keybind-id="sessions.search"]')).toBeVisible()
  await expect(settings.getByText("Search sessions", { exact: true })).toHaveCount(1)

  const binding = settings.locator('[data-keybind-id="settings.open"]')
  const unbind = settings.getByRole("button", { name: "Unbind", exact: true })
  await expect(binding).toHaveText("Ctrl+,")
  await expect(unbind).toHaveCount(0)
  await binding.click()
  await expect(binding).toHaveText("Press keys")
  await unbind.click()
  await expect(binding).toHaveText("Unassigned")
  await expect(unbind).toHaveCount(0)
  // An unassigned shortcut has nothing to unbind.
  await binding.click()
  await expect(binding).toHaveText("Press keys")
  await expect(unbind).toHaveCount(0)
})

for (const own of [false, true]) {
  test(`shortcuts list a command that shares Close tab only with its own shortcut: ${own}`, async ({ page }) => {
    const { settings } = await open(page, {
      seed: { settings: { keybinds: own ? { "terminal.close": "ctrl+alt+e" } : {} } },
    })

    await settings.getByRole("tab", { name: "Shortcuts", exact: true }).click()
    await expect(settings.locator('[data-keybind-id="terminal.new"]')).toBeVisible()
    await expect(settings.locator('[data-keybind-id="terminal.close"]')).toHaveText(own ? ["Ctrl+Alt+E"] : [])
  })
}

test("typing in the shortcut search while recording filters instead of binding the key", async ({ page }) => {
  const { settings } = await open(page)
  await settings.getByRole("tab", { name: "Shortcuts", exact: true }).click()
  const binding = settings.locator('[data-keybind-id="tab.new"]')
  const shortcut = (await binding.textContent()) ?? ""
  await binding.click()
  await expect(binding).toHaveText("Press keys")

  const search = settings.getByRole("searchbox", { name: "Search shortcuts", exact: true })
  await search.click()
  await expect(binding).toHaveText(shortcut)
  // "t" still lists the row: its shortcut contains T.
  await page.keyboard.type("t")
  await expect(search).toHaveValue("t")
  await expect(binding).toHaveText(shortcut)
})

test("the new session shortcut waits for a shortcut recording, then leaves settings", async ({ page }) => {
  const { settings } = await open(page)
  await settings.getByRole("tab", { name: "Shortcuts", exact: true }).click()
  const binding = settings.locator('[data-keybind-id="tab.new"]')
  await binding.click()
  await expect(binding).toHaveText("Press keys")
  await page.keyboard.press("Control+t")
  await expect(binding).toHaveText("Ctrl+T")
  await expect(page).toHaveURL("/settings?tab=shortcuts")
  await expect(page.locator("[data-titlebar-tab]")).toHaveCount(0)

  await page.keyboard.press("Control+t")
  await expect(page).toHaveURL(/\/new-session\?draftId=.+$/)
  await expect(settings).toBeHidden()
  await expect(page.locator('[data-component="composer-editor"]')).toBeEditable()
  await expect(page.locator('[data-titlebar-tab][data-active="true"]')).toHaveCount(1)
})

test("single extension rows stay aligned when switching tabs", async ({ page }) => {
  const { settings } = await open(page, {
    mcp: [{ name: "demo-mcp", status: { status: "connected" } }],
    plugins: [{ id: "demo-plugin", source: { type: "package", target: "demo-plugin" } }],
    skills: [{ name: "demo-skill", description: "Demo skill", path: "/skills/demo/SKILL.md" }],
  })

  await settings.getByRole("tab", { name: "Extensions", exact: true }).click()
  await expect(settings.getByRole("switch", { name: "demo-mcp", exact: true })).toBeChecked()
  const mcp = settings.getByRole("tabpanel", { name: "MCPs", exact: true }).locator(".settings-extension-row")
  await expect(mcp).toHaveCount(1)
  const bounds = await mcp.boundingBox()
  expect(bounds).not.toBeNull()

  for (const item of [
    { tab: "Plugins", name: "demo-plugin" },
    { tab: "Skills", name: "demo-skill" },
  ]) {
    await settings.getByRole("tab", { name: item.tab, exact: true }).click()
    const panel = settings.getByRole("tabpanel", { name: item.tab, exact: true })
    await expect(panel.getByText(item.name, { exact: true })).toBeVisible()
    const row = panel.locator(".settings-extension-row")
    await expect(row).toHaveCount(1)
    await expect.poll(() => row.boundingBox()).toEqual(bounds)
  }
})

test("a settings page takes focus from a click on its text without a ring around the whole page", async ({ page }) => {
  const { settings } = await open(page)

  const panel = settings.getByRole("tabpanel").filter({ has: page.getByRole("heading", { name: "Preferences" }) })

  await panel.getByRole("heading", { name: "Preferences", exact: true }).click()
  // Chromium matches :focus-visible on the focused page once a key is pressed; the controls inside show focus instead.
  await page.keyboard.press("ArrowDown")
  await expect(panel).toBeFocused()
  await expect(panel).toHaveCSS("outline-style", "none")
})

test("typing from a scrolled marketplace result reveals the search and first match", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 670 })
  await mockWorkspace(page, {
    name: "Atlas",
    flags: { marketplace: true },
    marketplace: Array.from({ length: 10 }, (_, index) => ({
      id: `notes-${index}`,
      type: "skill",
      title: `Notes ${index}`,
      description: "Review discussions and prepare action items.",
      installed: false,
    })),
  })
  await page.goto(`/settings?server=${encodeURIComponent(SERVER)}&tab=extensions&subtab=marketplace`)
  const search = page.getByRole("searchbox", { name: "Search recommendations" })
  const last = page.getByRole("button", { name: "Install Notes 9", exact: true })
  await last.focus()
  await expect(last).toBeInViewport()
  await expect(search).not.toBeInViewport()

  // Every item still matches, so the list won't shrink and reveal the field by itself.
  await page.keyboard.press("n")
  await expect(search).toBeFocused()
  await expect(search).toHaveValue("n")
  await expect(search).toBeInViewport({ ratio: 1 })
  await expect(page.getByRole("button", { name: "Install Notes 0", exact: true })).toBeInViewport({ ratio: 1 })

  // Scrolling doesn't move focus, and clearing "n" doesn't shorten this list.
  await last.evaluate((button) => button.scrollIntoView({ block: "center", behavior: "instant" }))
  await expect(search).not.toBeInViewport()
  await page.keyboard.press("Escape")
  await expect(search).toHaveValue("")
  await expect(search).toBeFocused()
  await expect(search).toBeInViewport({ ratio: 1 })
  await expect(page.getByRole("button", { name: "Install Notes 0", exact: true })).toBeInViewport({ ratio: 1 })
})

test("marketplace keeps keyboard position through a failed install and a successful retry", async ({ page }) => {
  const marketplace = ["Plan", "Review", "Share"].map((title) => ({
    id: title.toLowerCase(),
    type: "skill" as const,
    title: `Notes ${title}`,
    description: "Meeting notes",
    installed: false,
  }))

  let attempts = 0

  await mockWorkspace(page, {
    name: "Atlas",
    flags: { marketplace: true },
    marketplace,
    marketplaceInstallFails: () => {
      if (++attempts !== 1) return false
      marketplace[1].description = "Check your connection"

      return true
    },
  })
  await page.goto(`/settings?server=${encodeURIComponent(SERVER)}&tab=extensions&subtab=marketplace`)
  const search = page.getByRole("searchbox", { name: "Search recommendations" })
  await search.fill("notes")
  const review = page.getByRole("button", { name: "Install Notes Review", exact: true })
  await page.getByRole("button", { name: "Install Notes Plan", exact: true }).press("Tab")
  await expect(review).toBeFocused()

  const install = await holdRoute(page, /\/api\/experimental\/marketplace\/install\b/, { method: "POST" })
  await page.keyboard.press("Enter")
  await install.arrived

  try {
    await expect(review).toHaveAttribute("aria-busy", "true")
    await expect(review).toBeDisabled()
    await expect(review).toBeFocused()
  } finally {
    install.release()
  }

  await expect(page.getByText("Check your connection", { exact: true })).toBeVisible()
  await expect(review).toBeEnabled()
  await expect(review).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(page.getByText("Installed", { exact: true })).toBeFocused()
  await expect(search).toHaveValue("notes")
  await page.keyboard.press("Tab")
  await expect(page.getByRole("button", { name: "Install Notes Share", exact: true })).toBeFocused()
})

test("marketplace notifications distinguish success and failure for long names on narrow screens", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 670 })
  const title = "Project Meeting Notes and Follow-up Automation · Seoul Team"
  let attempts = 0

  await mockWorkspace(page, {
    name: "Atlas",
    flags: { marketplace: true },
    marketplace: [{ id: "notes", type: "skill", title, description: "Review discussions", installed: false }],
    marketplaceInstallFails: () => ++attempts === 1,
  })
  await page.goto(`/settings?server=${encodeURIComponent(SERVER)}&tab=extensions&subtab=marketplace`)
  const install = page.getByRole("button", { name: `Install ${title}`, exact: true })
  const notice = page.locator('[data-sonner-toast][data-front="true"]')

  for (const outcome of ["Installation failed", "Installation complete"]) {
    await install.click()
    await expect(notice.getByText(outcome, { exact: true })).toBeVisible()
    const details = notice.locator("[data-description]")
    await expect(details).toContainText(title)

    if (outcome === "Installation failed") await expect(details).toContainText("Check the source and server settings.")

    await expect
      .poll(() => details.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight))
      .toBe(true)
  }
})

test.describe("touch marketplace", () => {
  test.use({ viewport: { width: 320, height: 670 }, hasTouch: true, isMobile: true })

  test("clearing marketplace search near the edge restores the first result in place", async ({ page }) => {
    await mockWorkspace(page, {
      name: "Atlas",
      flags: { marketplace: true },
      marketplace: ["Notes", "Calendar"].map((title) => ({
        id: title.toLowerCase(),
        title,
        type: "skill",
        description: "Team tools",
        installed: false,
      })),
    })
    await page.goto(`/settings?server=${encodeURIComponent(SERVER)}&tab=extensions&subtab=marketplace`)
    const search = page.getByRole("searchbox", { name: "Search recommendations" })
    const notes = page.getByRole("button", { name: "Install Notes", exact: true })
    const calendar = page.getByRole("button", { name: "Install Calendar", exact: true })
    await search.fill("calendar")
    await expect(notes).toHaveCount(0)
    await expect(calendar).toBeInViewport({ ratio: 1 })
    const before = await calendar.evaluate((button) => button.getBoundingClientRect().top)
    const clear = page.getByRole("button", { name: "Clear", exact: true })
    await clear.tap({ position: { x: 40, y: 38 } })
    await expect(search).toHaveValue("")
    await expect(search).toBeFocused()
    await expect(notes).toBeInViewport({ ratio: 1 })
    expect(await notes.evaluate((button) => button.getBoundingClientRect().top)).toBeCloseTo(before, 0)
  })

  test("marketplace explains why a different search result must wait during installation", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 400 })
    const longTitle = "Project Meeting Notes with Follow-up Automation for Developers"
    await mockWorkspace(page, {
      name: "Atlas",
      flags: { marketplace: true },
      marketplace: [longTitle, "Calendar"].map((title, index) => ({
        id: index === 0 ? "notes" : "calendar",
        title,
        type: "skill",
        description: "Team tools",
        installed: false,
      })),
    })
    await page.goto(`/settings?server=${encodeURIComponent(SERVER)}&tab=extensions&subtab=marketplace`)
    const request = await holdRoute(page, /\/api\/experimental\/marketplace\/install\b/, { method: "POST" })
    const search = page.getByRole("searchbox", { name: "Search recommendations" })
    const notes = page.getByRole("button", { name: `Install ${longTitle}`, exact: true })
    const calendar = page.getByRole("button", { name: "Install Calendar", exact: true })
    const top = () => calendar.evaluate((button) => button.getBoundingClientRect().top)
    await notes.click()
    await request.arrived

    let before: number

    try {
      await search.fill("calendar")
      await expect(notes).toHaveCount(0)
      await expect(calendar).toBeDisabled()
      const progress = page.getByRole("status").filter({ hasText: `Installing ${longTitle}` })
      await expect(progress).toBeInViewport()
      await expect(calendar).toHaveAccessibleDescription(`Installing ${longTitle}. Install one extension at a time.`)
      await expect(search).toBeFocused()

      before = await top()
    } finally {
      request.release()
    }

    await expect(calendar).toBeEnabled()
    await expect(calendar).toHaveAccessibleDescription("")
    await expect(page.getByText(`Installing ${longTitle}.`, { exact: true })).toHaveCount(0)
    await expect(search).toHaveValue("calendar")
    await expect(search).toBeFocused()
    expect(await top()).toBeCloseTo(before, 0)
  })

  test("a slow install keeps the next marketplace button in place", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 670 })
    await mockWorkspace(page, {
      name: "Atlas",
      flags: { marketplace: true },
      marketplace: Array.from({ length: 8 }, (_, index) => ({
        id: `notes-${index}`,
        type: "skill",
        title: `Project Meeting Notes ${index}`,
        description: "Summarize and share meeting notes.",
        installed: false,
      })),
    })
    await page.goto(`/settings?server=${encodeURIComponent(SERVER)}&tab=extensions&subtab=marketplace`)
    const install = page.getByRole("button", { name: "Install Project Meeting Notes 3", exact: true })
    const next = page.getByRole("button", { name: "Install Project Meeting Notes 4", exact: true })
    await install.evaluate((button) => button.scrollIntoView({ block: "center", behavior: "instant" }))
    await expect(next).toBeInViewport({ ratio: 1 })
    const top = () => next.evaluate((button) => button.getBoundingClientRect().top)
    const before = await top()
    const request = await holdRoute(page, /\/api\/experimental\/marketplace\/install\b/, { method: "POST" })
    await install.tap()
    await request.arrived

    try {
      await expect(install).toHaveText("Installing…")
      expect(await top()).toBeCloseTo(before, 0)
    } finally {
      request.release()
    }

    await expect(page.getByText("Installed", { exact: true })).toBeVisible()
    expect(await top()).toBeCloseTo(before, 0)
  })

  test("identify and install the intended same-name extension from the edge of its button", async ({ page }) => {
    const requests: string[] = []
    await mockWorkspace(page, {
      name: "Atlas",
      flags: { marketplace: true },
      marketplace: ["notes-dev", "notes-test", "notes-prod"].map((id) => ({
        id,
        type: "skill",
        title: "Meeting notes",
        description: "Summarize discussions",
        installed: false,
      })),
      marketplaceInstallFails: (id) => {
        requests.push(id)

        return false
      },
    })
    await page.goto(`/settings?server=${encodeURIComponent(SERVER)}&tab=extensions&subtab=marketplace`)
    const target = page.getByRole("button", { name: "Install Meeting notes (notes-test)", exact: true })
    await expect(target).toBeEnabled()
    await page.getByRole("searchbox", { name: "Search recommendations" }).fill("notes-test")

    await expect(page.getByText("notes-prod", { exact: true })).toHaveCount(0)
    // Playwright checks that the button itself receives the tap near its lower edge.
    await target.tap({ position: { x: 20, y: 40 } })
    const notice = page.locator("[data-sonner-toast]").filter({ hasText: "Installation complete" })
    await expect(notice).toContainText("Meeting notes (notes-test)")
    expect(requests).toEqual(["notes-test"])
  })

  test("dismiss an installation notice near the edge of the touch target", async ({ page }) => {
    await mockWorkspace(page, {
      name: "Atlas",
      flags: { marketplace: true },
      marketplace: [{ id: "notes", type: "skill", title: "Notes", description: "Meeting notes", installed: false }],
    })
    await page.goto(`/settings?server=${encodeURIComponent(SERVER)}&tab=extensions&subtab=marketplace`)
    await page.getByRole("button", { name: "Install Notes", exact: true }).tap()
    const notice = page.locator("[data-sonner-toast]").filter({ hasText: "Installation complete" })
    const dismiss = notice.getByRole("button", { name: "Dismiss", exact: true })

    // Exercise the corner of the 44px touch target, outside the icon itself.
    await dismiss.tap({ position: { x: 40, y: 40 } })
    await expect(notice).toHaveCount(0)
    await expect(page.getByText("Installed", { exact: true })).toBeVisible()
  })
})

test.describe("pages open before slow data", () => {
  test("worktrees", async ({ page }) => {
    const { settings } = await open(page)
    const inventory = await holdRoute(page, (url) => url.pathname === "/api/worktree", { method: "GET" })

    const sessions = await holdRoute(
      page,
      (url) => url.pathname === "/api/session" && url.searchParams.has("directory"),
    )

    await settings.getByRole("tab", { name: "Worktrees", exact: true }).click()
    await inventory.arrived
    await expect(settings.getByRole("heading", { name: "Worktrees", exact: true })).toBeVisible()
    await expect(settings.getByRole("button", { name: "Back to app" })).toBeVisible()
    await expect(settings.getByText("No worktrees", { exact: true })).toHaveCount(0)

    inventory.release()
    await expect(settings.getByText(sandboxes[0]!, { exact: true })).toBeVisible()
    await expect(settings.getByText("12 worktrees", { exact: true })).toBeVisible()
    // Home already listed this session; it renders while the directory reads are still held.
    await sessions.arrived
    await expect(settings.getByText("Workspace 1 session", { exact: true })).toBeVisible()
    sessions.release()

    const refresh = await holdRoute(page, (url) => url.pathname === "/api/worktree", { method: "GET" })
    await settings.getByRole("tab", { name: "Preferences", exact: true }).click()
    await settings.getByRole("tab", { name: "Worktrees", exact: true }).click()
    await expect(settings.getByText("Workspace 1 session", { exact: true })).toBeVisible()
    refresh.release()
  })

  test("extensions keeps the empty MCP panel's keyboard ring inside the tabs", async ({ page }) => {
    const { settings } = await open(page)

    await settings.getByRole("tab", { name: "Extensions", exact: true }).click()

    const tab = settings.getByRole("tab", { name: "MCPs", exact: true })

    const panel = settings.getByRole("tabpanel", { name: "Extensions", exact: true }).getByRole("tabpanel")

    await expect(panel.getByText("Available to all projects")).toBeVisible()
    await tab.press("Tab")
    await expect(panel).toBeFocused()
    await expect(panel).toHaveCSS("outline-style", "solid")
    await expect(panel).toHaveCSS("outline-offset", "-2px")
  })

  test("extensions", async ({ page }) => {
    const { settings } = await open(page, {
      mcp: [{ name: "demo-mcp", status: { status: "connected" } }],
      skills: [
        { id: "opencode", name: "OpenCode", path: "skill://opencode/SKILL.md", content: "OpenCode help" },
        { id: "plugin-skill", name: "Plugin skill", path: "skill://plugin-skill/SKILL.md", content: "Plugin help" },
      ],
    })

    const mcp = await holdRoute(page, (url) => url.pathname === "/api/mcp")
    await settings.getByRole("tab", { name: "Extensions", exact: true }).click()
    await mcp.arrived
    await expect(settings.getByRole("heading", { name: "Extensions", exact: true })).toBeVisible()
    await expect(settings.getByRole("button", { name: "Back to app" })).toBeVisible()
    mcp.release()
    await settings.getByRole("tab", { name: "MCPs", exact: true }).click()
    await expect(settings.getByRole("switch", { name: "demo-mcp" })).toBeChecked()
    // Without a Console sign-in, a virtual skill is never linked to Console.
    await settings.getByRole("tab", { name: "Skills", exact: true }).click()
    await expect(settings.getByText("OpenCode", { exact: true })).toBeVisible()
    await expect(settings.getByText("Plugin skill", { exact: true })).toBeVisible()
    await expect(settings.getByRole("button", { name: /in Console$/ })).toHaveCount(0)
  })

  test("extensions show MCP status dots with sign-in, error, and switch controls", async ({ page, context }) => {
    const error = "Connection closed: MCP server process exited with code 1"
    const signIns: string[] = []
    await context.route("https://auth.example.test/**", (route) => route.fulfill({ body: "Sign in" }))

    const { settings } = await open(page, {
      mcp: [
        { name: "blender", status: { status: "failed", error } },
        { name: "demo-mcp", status: { status: "connected" } },
        { name: "disabled-mcp", status: { status: "disabled" } },
        { name: "stripe", integrationID: "stripe-oauth", status: { status: "needs_auth", error: "Sign in required" } },
      ],
      integrations: [
        {
          id: "stripe-oauth",
          name: "Stripe",
          methods: [{ id: "oauth", type: "oauth" }],
          connections: [],
          metadata: { source: "mcp" },
        },
      ],
      onIntegrationOAuth: (input) => {
        signIns.push(input.integrationID)

        return { url: "https://auth.example.test/authorize" }
      },
    })

    await settings.getByRole("tab", { name: "Extensions", exact: true }).click()
    await settings.getByRole("tab", { name: "MCPs", exact: true }).click()
    // As in the MCPs dialog, a dot shows each status and the words stay for assistive technology.
    await expect(settings.getByRole("switch", { name: "demo-mcp" })).toBeChecked()
    await expect(settings.getByRole("switch", { name: "demo-mcp" })).toHaveAccessibleDescription("Connected")
    await expect(settings.getByRole("switch", { name: "disabled-mcp" })).toHaveAccessibleDescription("Disabled")
    await expect(settings.getByRole("switch", { name: "blender" })).toHaveAccessibleDescription("Failed")
    await expect(settings.getByRole("switch")).toHaveCount(3)

    const popup = page.waitForEvent("popup")
    const signIn = settings.getByRole("button", { name: "Sign in to stripe", exact: true })
    await expect(signIn).toHaveAttribute("data-variant", "ghost-muted")
    await expect(signIn.locator("svg")).toHaveCount(0)
    await signIn.click()
    await expect(await popup).toHaveURL("https://auth.example.test/authorize")
    expect(signIns).toEqual(["stripe-oauth"])

    const action = settings.getByRole("button", { name: "View error for blender", exact: true })
    await expect(action).toHaveText("View error")
    await expect(action).toHaveAttribute("data-variant", "ghost-muted")
    await action.click()
    const details = page.getByRole("dialog", { name: "blender", exact: true })
    await expect(details).toHaveAccessibleDescription("Connection failed")
    await expect(details.getByText(error, { exact: true })).toBeVisible()
  })

  test("extensions list Console MCPs and skills with local ones", async ({ page, context }) => {
    await context.route("https://opencode.ai/console/**", (route) => route.fulfill({ body: "Console" }))
    const consoleUrl = CONSOLE_URL

    const actions: string[] = []

    const { settings, push } = await open(page, {
      configEntries: [
        {
          type: "document",
          info: {
            mcp: {
              servers: {
                linear: consoleGateway("linear"),
                github: consoleGateway("github", { protocol: "2026-07-28" }),
                clickhouse: consoleGateway("clickhouse"),
              },
            },
          },
        },
        {
          type: "document",
          path: "/home/test/.config/sionscode/opencode.json",
          info: { mcp: { servers: { linear: { type: "remote", url: "https://mcp.linear.app/mcp" } } } },
        },
      ],
      integrations: [consoleSignIn],
      mcp: ["figma", "linear", "github", "clickhouse"].map((name) => ({ name, status: { status: "connected" } })),
      skills: [
        {
          id: "review",
          name: "Code review",
          path: "/home/test/.config/sionscode/skills/review/SKILL.md",
          content: "Review code",
        },
        { id: "opencode", name: "OpenCode", path: "skill://opencode/SKILL.md", content: "OpenCode help" },
        { id: "report", name: "Report", path: "skill://report/SKILL.md", content: "Report bugs" },
        { id: "browser", name: "Browser", path: "skill://browser/SKILL.md", content: "Browser help" },
        { id: "funnel", name: "Funnel analytics", path: "skill://funnel/SKILL.md", content: "Analyze the funnel" },
      ],
      onMcpAction: (input) => {
        actions.push(`${input.server}:${input.action}`)
      },
    })

    await settings.getByRole("tab", { name: "Extensions", exact: true }).click()

    // One list: a name both configs define is one row, the user's server, with Console's link kept. A Console server
    // whose account isn't connected asks for the connection in the switch's place.
    await expect(settings.getByRole("switch")).toHaveCount(3)
    await expect(settings.getByRole("switch", { name: "linear", exact: true })).toBeChecked()
    await expect(settings.getByRole("switch", { name: "figma", exact: true })).toBeChecked()
    await expect(settings.getByRole("switch", { name: "github", exact: true })).toHaveCount(0)
    await expect(settings.getByRole("button", { name: "Manage linear in Console" })).toHaveText(
      "Replaces OpenCode Console",
    )
    await expect(settings.getByRole("button", { name: "Manage github in Console" })).toHaveText("github")
    await expect(settings.getByRole("button", { name: "Manage clickhouse in Console" })).toHaveText("clickhouse")
    await expect(settings.getByText("OpenCode Console", { exact: true })).toHaveCount(0)
    await expect(settings.getByRole("button", { name: "Manage figma in Console" })).toHaveCount(0)

    const connection = page.waitForEvent("popup")
    await settings.getByRole("button", { name: "Connect github in Console" }).click()
    await expect(await connection).toHaveURL(`${consoleUrl}/org_acme/extensions?connect=github`)

    const manage = page.waitForEvent("popup")
    await settings.getByRole("button", { name: "Manage linear in Console" }).click()
    await expect(await manage).toHaveURL(`${consoleUrl}/org_acme/extensions/mcp/linear`)

    const toggle = settings.getByRole("switch", { name: "clickhouse", exact: true })
    await toggle.press("Space")
    await expect(toggle).not.toBeChecked()
    expect(actions).toEqual(["clickhouse:disconnect"])
    const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/config")
    await push([{ id: "evt_config_extensions", created: 1, type: "config.updated", data: {} }])
    await refreshed
    await expect(toggle).not.toBeChecked()

    // One sorted list: only a skill Console delivers links to Console, filtered to that skill.
    await settings.getByRole("tab", { name: "Skills", exact: true }).click()
    await expect(settings.locator(".settings-extension-name")).toHaveText([
      "Browser",
      "Code review",
      "Funnel analytics",
      "OpenCode",
      "Report",
    ])
    await expect(settings.getByRole("button", { name: /in Console$/ })).toHaveCount(1)

    const skill = page.waitForEvent("popup")
    await settings.getByRole("button", { name: "Manage Funnel analytics in Console", exact: true }).click()
    await expect(await skill).toHaveURL(`${consoleUrl}/org_acme/extensions?kind=skills&search=funnel`)
  })

  for (const fails of [false, true]) {
    test(`about ${fails ? "keeps its fallback when contributors fail" : "updates contributors later"}`, async ({
      page,
    }) => {
      const { settings } = await open(page)
      const gate = Promise.withResolvers<void>()
      await page.route(contributors, async (route) => {
        await gate.promise

        if (fails) return route.abort("failed")
        await route.fulfill({
          json: [],
          headers: {
            "access-control-allow-origin": "*",
            "access-control-expose-headers": "Link",
            Link: `<${contributors}&page=1004>; rel="last"`,
          },
        })
      })
      const requested = page.waitForRequest(contributors)
      await settings.getByRole("tab", { name: "About", exact: true }).click()
      await requested
      await expect(settings.getByText("Released under the MIT License", { exact: true })).toBeVisible()
      await expect(settings.getByRole("link", { name: "935 others", exact: true })).toBeVisible()
      await expect(settings.getByRole("button", { name: "Back to app" })).toBeVisible()

      const website = settings.getByRole("link", { name: "www.opencode.ai", exact: true })
      await website.focus()

      const settled = fails
        ? page.waitForEvent("requestfailed", (request) => request.url() === contributors)
        : page.waitForResponse(contributors)

      gate.resolve()
      await settled
      await expect(settings.getByRole("link", { name: fails ? "935 others" : "988 others", exact: true })).toBeVisible()
      await expect(website).toBeFocused()
    })
  }
})

test("the version's Copied tooltip closes when another settings page opens", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const { settings } = await open(page)
  await page.route(contributors, (route) => route.abort("failed"))
  await settings.getByRole("tab", { name: "About", exact: true }).click()
  await settings.getByRole("button", { name: "Copy", exact: true }).click()
  const tooltip = page.getByRole("tooltip", { name: "Copied", exact: true })
  await expect(tooltip).toBeVisible()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toMatch(/^Version /)

  await settings.getByRole("tab", { name: "Preferences", exact: true }).click()
  await expect(tooltip).toBeHidden()
})

test("worktrees follow inventory events, wait for session counts, and delete by project", async ({ page }) => {
  const empty = `${directory}/empty-workspace`
  const discovered = `${directory}/discovered-workspace`

  const inventory: WorktreeDirectory[] = [
    { directory },
    ...[...sandboxes, empty].map((item) => ({ directory: item, strategy: "git" })),
  ]

  const view = await open(page, {
    project: { sandboxes: [...sandboxes, empty] },
    worktrees: () => inventory,
    onWorktreeRemove: (body) => {
      inventory.splice(
        inventory.findIndex((item) => item.directory === body.directory),
        1,
      )
    },
  })

  const settings = view.settings

  // Holding every directory would fill the request budget; hold only the worktree without sessions.
  const sessions = await holdRoute(
    page,
    (url) => url.pathname === "/api/session" && url.searchParams.get("directory") === empty,
  )

  await settings.getByRole("tab", { name: "Worktrees", exact: true }).click()
  const row = settings.locator(".settings-workspaces-row").filter({ has: page.getByLabel(empty, { exact: true }) })
  await expect(row).toContainText("Loading messages")
  await settings.getByRole("button", { name: "More options", exact: true }).click()
  await expect(page.getByRole("menuitem", { name: "Delete worktrees without sessions", exact: true })).toHaveCount(0)
  await page.keyboard.press("Escape")
  sessions.release()
  await expect(row).toContainText("0 sessions")

  const listed = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/worktree" && response.request().method() === "GET",
  )

  const read = page.waitForResponse((response) => {
    const url = new URL(response.url())

    return url.pathname === "/api/session" && url.searchParams.get("directory") === discovered
  })

  // Home never listed this session, so only the new worktree's directory read can show it.
  view.sessions.push(session({ id: "ses_discovered", directory: discovered, title: "Discovered session", projectID }))
  inventory.push({ directory: discovered, strategy: "git" })
  // SAFETY: a worktree.updated event carries only the project ID, which is all the app reads from it.
  await view.push([
    { id: "evt_settings_worktree_updated", created: Date.now(), type: "worktree.updated", data: { projectID } },
  ] as OpenCodeEvent[])
  expect((await listed).ok()).toBe(true)
  await expect(settings.getByText(discovered, { exact: true })).toBeVisible()
  expect((await read).ok()).toBe(true)
  await expect(settings.getByText("Discovered session", { exact: true })).toBeVisible()

  await openProject(page)
  await settings.getByRole("tab", { name: "Worktrees", exact: true }).click()
  await settings.getByRole("button", { name: "Delete “workspace-1”?", exact: true }).click()

  const deleting = page.waitForRequest(
    (request) => new URL(request.url()).pathname === "/api/worktree" && request.method() === "DELETE",
  )

  await page
    .getByRole("dialog", { name: "Delete “workspace-1”?", exact: true })
    .getByRole("button", { name: "Delete worktree", exact: true })
    .click()
  const request = await deleting
  expect(new URL(request.url()).searchParams.has("location[directory]")).toBe(false)
  expect(request.postDataJSON()).toEqual({ projectID, directory: sandboxes[0], force: true })
  await expect(settings.getByText("13 worktrees", { exact: true })).toBeVisible()
  await settings.getByRole("button", { name: "Back to projects", exact: true }).click()
  await settings.getByRole("tab", { name: "Worktrees", exact: true }).click()
  await expect(settings.getByText("13 worktrees", { exact: true })).toBeVisible()
  await expect(settings.getByLabel(sandboxes[0]!, { exact: true })).toHaveCount(0)
})

test("a failed worktree delete restores its row, and the next confirmation still deletes it", async ({ page }) => {
  const inventory: WorktreeDirectory[] = [
    { directory },
    ...sandboxes.map((item) => ({ directory: item, strategy: "git" })),
  ]

  const removals = { failing: true, requests: 0 }

  const { settings } = await open(page, {
    worktrees: () => inventory,
    onWorktreeRemove: (body) => {
      inventory.splice(
        inventory.findIndex((item) => item.directory === body.directory),
        1,
      )
    },
  })

  // The first removal fails at once, so its dialog is still closing when the row comes back.
  await page.route(/\/api\/worktree(?:\?|$)/, (route) => {
    if (route.request().method() !== "DELETE") return route.fallback()
    removals.requests += 1

    if (!removals.failing) return route.fallback()
    removals.failing = false

    return route.fulfill({ status: 500, json: { name: "UnknownError", data: { message: "worktree is locked" } } })
  })

  await settings.getByRole("tab", { name: "Worktrees", exact: true }).click()
  await expect(settings.getByText("12 worktrees", { exact: true })).toBeVisible()
  const trash = settings.getByRole("button", { name: "Delete “workspace-1”?", exact: true })

  const confirm = page
    .getByRole("dialog", { name: "Delete “workspace-1”?", exact: true })
    .getByRole("button", { name: "Delete worktree", exact: true })

  await trash.click()
  await confirm.click()
  await expect(page.getByText("Failed to delete worktree", { exact: true })).toBeVisible()
  await expect(trash).toBeEnabled()
  await expect(settings.getByLabel(sandboxes[0]!, { exact: true })).toBeVisible()
  expect(removals.requests).toBe(1)

  await trash.click()
  await confirm.click()
  await expect(settings.getByText("11 worktrees", { exact: true })).toBeVisible()
  await expect(settings.getByLabel(sandboxes[0]!, { exact: true })).toHaveCount(0)
  expect(removals.requests).toBe(2)
})

test("a failed worktree check offers Retry, and the passing retry enables Delete", async ({ page }) => {
  const inventory: WorktreeDirectory[] = [
    { directory },
    ...sandboxes.map((item) => ({ directory: item, strategy: "git" })),
  ]

  const { settings } = await open(page, {
    worktrees: () => inventory,
    onWorktreeRemove: (body) => {
      inventory.splice(
        inventory.findIndex((item) => item.directory === body.directory),
        1,
      )
    },
  })

  const checks = { failing: true }

  await page.route(/\/api\/vcs\/status(\?|$)/, (route) =>
    checks.failing
      ? route.fulfill({
          status: 500,
          json: { name: "UnknownError", data: { message: "git is busy" } },
          headers: { "access-control-allow-origin": "*" },
        })
      : route.fallback(),
  )

  await settings.getByRole("tab", { name: "Worktrees", exact: true }).click()
  await expect(settings.getByText("12 worktrees", { exact: true })).toBeVisible()
  await settings.getByRole("button", { name: "Delete “workspace-1”?", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Delete “workspace-1”?", exact: true })
  const remove = dialog.getByRole("button", { name: "Delete worktree", exact: true })
  const retry = dialog.getByRole("button", { name: "Try again", exact: true })
  await expect(dialog.getByText("Unable to verify git status.", { exact: true })).toBeVisible()
  await expect(remove).toBeDisabled()

  checks.failing = false
  await retry.click()
  await expect(remove).toBeEnabled()
  await expect(retry).toHaveCount(0)
  await expect(dialog.getByText("Unable to verify git status.", { exact: true })).toHaveCount(0)
  await remove.click()
  await expect(settings.getByText("11 worktrees", { exact: true })).toBeVisible()
})

// Git reads a worktree through the project's checkout. Once it's gone, the worktree's status comes back empty, which
// used to read as clean, so its uncommitted files were deleted without a warning.
test("a worktree whose project folder is gone warns that git couldn't check it, then deletes it", async ({ page }) => {
  const inventory: WorktreeDirectory[] = [
    { directory },
    ...sandboxes.map((item) => ({ directory: item, strategy: "git" })),
  ]

  const removals: { directory: string; force?: boolean }[] = []

  const { settings } = await open(page, {
    worktrees: () => inventory,
    onWorktreeRemove: (body) => {
      removals.push(body)
      inventory.splice(
        inventory.findIndex((item) => item.directory === body.directory),
        1,
      )
    },
  })

  await page.route(/\/api\/fs\/list\?/, (route) =>
    new URL(route.request().url()).searchParams.get("path") === directory
      ? route.fulfill({
          status: 404,
          // SAFETY: the server's wire body for a missing directory, which the client decodes into its own error.
          // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- see SAFETY above
          json: { _tag: "FileNotFoundError", path: directory, message: `Directory not found: ${directory}` },
          headers: { "access-control-allow-origin": "*" },
        })
      : route.fallback(),
  )

  await settings.getByRole("tab", { name: "Worktrees", exact: true }).click()
  await expect(settings.getByText("12 worktrees", { exact: true })).toBeVisible()
  await settings.getByRole("button", { name: "Delete “workspace-1”?", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Delete “workspace-1”?", exact: true })
  await expect(
    dialog.getByText(
      "The project folder is missing, so git can't check this worktree for changes. Everything in it will be deleted.",
      { exact: true },
    ),
  ).toBeVisible()
  await dialog.getByRole("button", { name: "Delete worktree", exact: true }).click()
  await expect(settings.getByText("11 worktrees", { exact: true })).toBeVisible()
  expect(removals).toMatchObject([{ directory: sandboxes[0], force: true }])
})

test.describe("worktrees prefetch", () => {
  const other = project({ id: "proj_other", directory: "/repo/other", name: "Other project" })

  for (const interaction of ["hover", "focus"] as const) {
    test(`project Worktrees ${interaction} prefetches only its inventory and reuses the request`, async ({ page }) => {
      const { settings } = await open(page)
      await page.route(
        (url) => url.pathname === "/api/project",
        (route) => route.fulfill({ json: [project({ id: projectID, directory, sandboxes }), other] }),
      )
      const refreshes: string[] = []
      const sessions: string[] = []
      page.on("request", (request) => {
        const url = new URL(request.url())

        if (url.pathname === "/api/worktree/refresh") refreshes.push(request.postDataJSON().projectID)

        if (url.pathname === "/api/session" && url.searchParams.has("directory"))
          sessions.push(url.searchParams.get("directory")!)
      })
      await openProject(page)
      const inventory = await holdRoute(page, (url) => url.pathname === "/api/worktree", { method: "GET" })
      const calls = () => inventory.requests.map((request) => new URL(request.url()).searchParams.get("projectID"))
      const worktrees = settings.getByRole("tab", { name: "Worktrees", exact: true })
      await expect(worktrees).toBeEnabled()
      await worktrees[interaction]()
      await inventory.arrived
      await expect(worktrees).toHaveAttribute("aria-selected", "false")
      expect(calls()).toEqual([projectID])
      expect(sessions).toEqual([])

      if (interaction === "hover") {
        const finished = page.waitForEvent(
          "requestfinished",
          (request) => new URL(request.url()).pathname === "/api/worktree",
        )

        inventory.release()
        await finished
      }

      await worktrees.click()
      await expect(worktrees).toHaveAttribute("aria-selected", "true")
      inventory.release()
      await expect(settings.getByText("12 worktrees", { exact: true })).toBeVisible()
      expect(calls()).toEqual([projectID])
      expect(refreshes).toEqual([projectID])
      await expect.poll(() => sessions.toSorted()).toEqual(sandboxes.toSorted())
    })
  }

  test("server Worktrees hover only prefetches metadata", async ({ page }) => {
    const { settings } = await open(page)

    const calls = { projects: 0, worktrees: new Array<string>(), refreshes: new Array<string>() }

    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/worktree/refresh")
        calls.refreshes.push(request.postDataJSON().projectID)
    })
    await page.route(
      (url) => url.pathname === "/api/project",
      async (route) => {
        calls.projects += 1
        await route.fulfill({ json: [project({ id: projectID, directory, sandboxes }), other] })
      },
    )
    await page.route(
      (url) => url.pathname === "/api/worktree",
      async (route) => {
        const requested = new URL(route.request().url()).searchParams.get("projectID") ?? ""
        calls.worktrees.push(requested)

        if (requested === other.id) return route.fulfill({ json: [{ directory: other.worktree }] })
        await route.fallback()
      },
    )
    const worktrees = settings.getByRole("tab", { name: "Worktrees", exact: true })

    const fetched = page.waitForEvent(
      "requestfinished",
      (request) => new URL(request.url()).pathname === "/api/project",
    )

    await worktrees.hover()
    await fetched
    await worktrees.focus()
    await expect(worktrees).toHaveAttribute("aria-selected", "false")
    expect(calls).toEqual({ projects: 1, worktrees: [], refreshes: [] })

    await worktrees.click()
    await expect(settings.getByText("12 worktrees", { exact: true })).toBeVisible()
    expect(calls.projects).toBe(1)
    expect(calls.worktrees.toSorted()).toEqual([projectID, other.id].toSorted())
    expect(calls.refreshes).toEqual([])
  })
})

const lsp: ConfigEntry[] = [
  {
    type: "document",
    path: "/config/opencode.json",
    info: { lsp: { typescript: { command: ["typescript-language-server", "--stdio"], extensions: [".ts", ".tsx"] } } },
  },
  {
    type: "document",
    path: `${directory}/opencode.jsonc`,
    info: { lsp: { typescript: { disabled: true }, rust: { command: ["rust-analyzer"], extensions: [".rs"] } } },
  },
]

for (const row of ["configured", "disabled", "failure"] as const) {
  test(`project LSPs: ${row}`, async ({ page }) => {
    const { settings } = await open(page)
    await openProject(page)
    await settings.getByRole("tab", { name: "Extensions", exact: true }).click()
    const state = { fail: row === "failure" }
    const gate = Promise.withResolvers<void>()
    await page.route(
      (url) => url.pathname === "/api/config",
      async (route) => {
        await gate.promise

        if (state.fail) return route.fulfill({ status: 404, json: {} })
        await route.fulfill({ json: row === "disabled" ? [{ type: "document", info: { lsp: false } }] : lsp })
      },
    )
    const requested = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/config")
    await settings.getByRole("tab", { name: "LSPs", exact: true }).click()
    expect(new URL((await requested).url()).searchParams.get("location[directory]")).toBe(directory)
    const panel = settings.getByRole("tabpanel", { name: "LSPs", exact: true })
    await expect(panel.getByText("Loading", { exact: true })).toBeVisible()
    gate.resolve()

    if (row === "disabled") {
      await expect(panel.getByText("Language servers disabled", { exact: true })).toBeVisible()
      await expect(panel.locator(".project-settings-extension-row")).toHaveCount(0)

      return
    }

    if (row === "failure") {
      await expect(panel.getByText("Could not load language server configuration", { exact: true })).toBeVisible()
      state.fail = false
      await panel.getByRole("button", { name: "Retry", exact: true }).click()
    }

    const rows = panel.locator(".project-settings-extension-row")
    await expect(rows.filter({ hasText: "typescript" })).toContainText("Disabled in config")
    await expect(rows.filter({ hasText: "typescript" })).toContainText(".ts, .tsx")
    await expect(rows.filter({ hasText: "rust" })).toContainText("Enabled in config")
    await expect(panel.getByRole("switch")).toHaveCount(0)
  })
}

for (const initiallyEnabled of [true, false]) {
  test(`providers: Labs visibility starting ${initiallyEnabled ? "enabled" : "disabled"} preserves choices`, async ({
    page,
  }, testInfo) => {
    const { settings } = await open(page, {
      seed: { settings: { general: { providerVisibility: initiallyEnabled ? undefined : false } } },
      provider: {
        all: [
          { id: "openai", name: "OpenAI", models: { gpt: { id: "gpt", name: "GPT" } } },
          { id: "anthropic", name: "Anthropic", models: { sonnet: { id: "sonnet", name: "Sonnet" } } },
        ],
        connected: ["openai", "anthropic"],
        default: {},
      },
    })

    const providers = settings.getByRole("tab", { name: "Providers", exact: true })
    const models = settings.getByRole("tab", { name: "Models", exact: true })
    const labs = settings.getByRole("tab", { name: "Experimental", exact: true })
    const toggle = settings.getByRole("switch", { name: "Hide models by provider", exact: true })
    const checkbox = settings.getByRole("checkbox", { name: "Show OpenAI in the model list", exact: true })
    const hint = settings.getByText(en["settings.providers.visibilityHint"], { exact: true })
    const gpt = settings.getByRole("switch", { name: "GPT", exact: true })
    const sonnet = settings.getByRole("switch", { name: "Sonnet", exact: true })

    await providers.click()

    if (!initiallyEnabled) {
      await expect(checkbox).toHaveCount(0)
      await expect(hint).toHaveCount(0)
      await models.click()
      await expect(gpt).toBeVisible()
      await labs.click()
      await expect(toggle).not.toBeChecked()
      await toggle.press("Space")
      await expect(toggle).toBeChecked()
      await providers.click()
    }

    await expect(checkbox).toBeChecked()
    await expect(hint).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath("provider-visibility-enabled.png") })

    // An individual model choice must survive hiding its provider and disabling the whole feature.
    await models.click()
    await expect(gpt).toBeChecked()
    await gpt.press("Space")
    await expect(gpt).not.toBeChecked()
    await providers.click()
    await checkbox.press("Space")
    await expect(checkbox).not.toBeChecked()
    await models.click()
    await expect(sonnet).toBeVisible()
    await expect(gpt).toHaveCount(0)
    await page.reload()
    await providers.click()
    await expect(checkbox).not.toBeChecked()

    await labs.click()
    await expect(toggle).toBeChecked()
    await toggle.press("Space")
    await expect(toggle).not.toBeChecked()
    await providers.click()
    await expect(checkbox).toHaveCount(0)
    await expect(hint).toHaveCount(0)
    const connected = settings.locator('[data-component="connected-providers-section"]')
    await expect(connected.getByText("OpenAI", { exact: true })).toBeVisible()
    await expect(connected.getByText("Anthropic", { exact: true })).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath("provider-visibility-disabled.png") })
    await models.click()
    await expect(gpt).toBeVisible()
    await expect(gpt).not.toBeChecked()
    await expect(sonnet).toBeVisible()
    await page.reload()
    await labs.click()
    await expect(toggle).not.toBeChecked()
    await toggle.press("Space")
    await expect(toggle).toBeChecked()
    await providers.click()
    await expect(checkbox).not.toBeChecked()
    await models.click()
    await expect(gpt).toHaveCount(0)
    await providers.click()
    await checkbox.press("Space")
    await expect(checkbox).toBeChecked()
    await models.click()
    await expect(gpt).toBeVisible()
    await expect(gpt).not.toBeChecked()
    await gpt.press("Space")
    await expect(gpt).toBeChecked()
  })
}

test("providers: Korean Labs search opens the persisted visibility switch and previews", async ({ page }, testInfo) => {
  await mockWorkspace(page, {
    name: "Provider visibility",
    directory,
    seed: { locale: "ko", settings: { general: { providerVisibility: false } } },
  })
  await page.goto("/settings")
  const settings = page.getByTestId("settings-screen")

  await expect(settings).toBeFocused({ timeout: APP_READY_TIMEOUT })

  const search = settings.getByRole("combobox", { name: ko["settings.search.placeholder"], exact: true })

  await search.fill("프로바이더별 모델 숨김")
  await settings.getByRole("option", { name: /프로바이더별 모델 숨김/ }).click()
  const group = settings.getByRole("region", { name: ko["settings.experimental.group.models"], exact: true })
  const toggle = group.getByRole("switch", { name: ko["settings.experimental.row.providerVisibility.title"], exact: true })

  const row = group.locator('[data-component="settings-row"]').filter({
    has: page.getByRole("switch", { name: ko["settings.experimental.row.providerVisibility.title"], exact: true }),
  })

  await expect(row).toHaveAttribute("data-search-target", "row")
  await expect(row.getByText(ko["settings.experimental.row.providerVisibility.description"], { exact: true })).toBeVisible()
  await expect(toggle).not.toBeChecked()
  await expect(row.getByRole("list", { name: ko["settings.experimental.preview.label"] })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath("provider-visibility-labs-disabled.png") })
  await toggle.press("Space")
  await expect(toggle).toBeChecked()
  await page.keyboard.press("Tab")
  await page.keyboard.press("Shift+Tab")
  await expect(toggle).toBeFocused()
  await testInfo.attach("provider-visibility-labs-ko-enabled", {
    body: await page.screenshot({ path: testInfo.outputPath("provider-visibility-labs-enabled.png") }),
    contentType: "image/png",
  })
  await page.reload()
  await settings.getByRole("tab", { name: ko["settings.tab.experimental"], exact: true }).click()
  await expect(toggle).toBeChecked()
})

// Zen and the Console account share the id `opencode`: the provider comes from models.dev, the
// integration carries the account sign-in.
for (const row of [
  { name: "a fresh install offers the Console sign-in", paid: false, connections: [], console: true },
  {
    name: "a stored Zen API key keeps the Console sign-in",
    paid: true,
    connections: [{ type: "credential", id: "cred_v1", label: "API key", method: "key" }],
    console: true,
  },
  {
    name: "a Console account hides the sign-in row",
    paid: true,
    connections: [{ type: "credential", id: "cred_account", label: "Clara Team", method: "oauth" }],
    console: false,
  },
]) {
  test(`providers: ${row.name}`, async ({ page }) => {
    const { settings } = await open(page, {
      provider: {
        all: [
          {
            id: "opencode",
            name: "OpenCode Zen",
            models: {
              "claude-sonnet-4-6": {
                id: "claude-sonnet-4-6",
                name: "Claude Sonnet 4.6",
                cost: { input: row.paid ? 3 : 0, output: 0 },
              },
            },
          },
        ],
        connected: ["opencode"],
        default: {},
      },
      integrations: [
        {
          id: "opencode",
          name: "OpenCode Console",
          methods: [
            { id: "device", type: "oauth", label: "OpenCode Console account" },
            { type: "key", label: "API key (service account)" },
          ],
          connections: row.connections,
        },
        { id: "opencode-go", name: "OpenCode Go", methods: [{ type: "key" }], connections: [] },
        { id: "anthropic", name: "Anthropic", methods: [{ type: "key" }], connections: [] },
      ],
    })

    await settings.getByRole("tab", { name: "Providers", exact: true }).click()
    await expect(settings.getByRole("heading", { name: "Popular providers" })).toBeVisible()
    const connected = settings.locator('[data-component="connected-providers-section"]')

    if (row.paid) await expect(connected.getByText("OpenCode Zen", { exact: true })).toBeVisible()

    if (!row.paid) await expect(settings.getByText("No connected providers")).toBeVisible()
    // Anthropic only exists in the integration fixture, so its row proves the integration list has loaded.
    await expect(settings.getByText("Anthropic", { exact: true })).toBeVisible()
    await expect(settings.getByText("OpenCode Console", { exact: true })).toHaveCount(row.console ? 1 : 0)
    // OpenCode Go connects through OpenCode, so it isn't offered without a saved Go key.
    await expect(settings.getByText("OpenCode Go", { exact: true })).toHaveCount(0)
  })
}

const connectDialog = (page: Page) =>
  page.getByRole("dialog").filter({ has: page.getByRole("navigation", { name: "Connect steps", exact: true }) })

const consoleIntegrations = [
  {
    id: "opencode",
    name: "OpenCode",
    methods: [
      { id: "device", type: "oauth", label: "OpenCode account" },
      { type: "key", label: "API key (service account)" },
    ],
    connections: [],
  },
  { id: "opencode-go", name: "OpenCode Go", methods: [{ type: "key" }], connections: [] },
]

test("providers: OpenCode Console signs in from its method list", async ({ page, context }) => {
  const url = "https://auth.example.test/device?user_code=ABCD-EFGH"
  await context.route("https://auth.example.test/**", (route) => route.fulfill({ body: "Sign in" }))
  const { settings } = await open(page, { integrations: consoleIntegrations, onIntegrationOAuth: () => ({ url }) })

  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  await settings
    .locator(".settings-provider-row")
    .filter({ has: page.locator(".settings-provider-name", { hasText: /^OpenCode$/ }) })
    .getByRole("button", { name: "Connect", exact: true })
    .click()
  const methods = page.getByRole("dialog", { name: "Connect OpenCode", exact: true })
  // The account sign-in leads, with the API key as the way out.
  await expect(methods.locator('[data-action="console-sign-in"]')).toHaveText("Sign in with OpenCode")
  await expect(methods.locator('[data-action="console-api-key"]')).toHaveText("Use an API key instead")

  const popup = page.waitForEvent("popup")
  await methods.getByRole("button", { name: "Sign in with OpenCode", exact: true }).click()
  await expect(await popup).toHaveURL(url)

  const signIn = page.getByRole("dialog", { name: "Connect OpenCode", exact: true })
  await expect(signIn.getByRole("group", { name: "Device code: ABCD-EFGH", exact: true })).toBeVisible()
  await expect(signIn.getByRole("button", { name: "Copy sign-in link", exact: true })).toBeVisible()
})

test("providers: OpenCode Go connects with its own methods, not the Console sign-in", async ({ page }) => {
  const attempts: string[] = []

  const { settings } = await open(page, {
    // Settings lists OpenCode Go only for people who already saved a Go key.
    integrations: [
      ...consoleIntegrations.filter((integration) => integration.id !== "opencode-go"),
      {
        id: "opencode-go",
        name: "OpenCode Go",
        methods: [{ type: "key" }],
        connections: [{ type: "credential", id: "cred_go", label: "Go key", method: "key" }],
      },
    ],
    onIntegrationOAuth: (input) => {
      attempts.push(input.integrationID)

      return { url: "https://auth.example.test/device?user_code=ABCD-EFGH" }
    },
  })

  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  await settings
    .locator(".settings-provider-row", { hasText: "OpenCode Go" })
    .getByRole("button", { name: "Connect", exact: true })
    .click()
  const dialog = page.getByRole("dialog", { name: "Connect OpenCode Go", exact: true })
  await expect(dialog.getByPlaceholder("API key")).toBeVisible()

  const connect = dialog.getByRole("navigation").getByRole("button", { name: "Connect", exact: true })

  await dialog.getByRole("button", { name: "Close", exact: true }).press("Shift+Tab")
  await expect(connect).toBeFocused()
  await expect(connect).toHaveCSS("outline-style", "solid")
  expect(attempts).toEqual([])
})

test("providers: a rejected API key shows the server error and can be sent again", async ({ page }) => {
  const keys: unknown[] = []

  const { settings } = await open(page, {
    integrations: [{ id: "openrouter", name: "OpenRouter", methods: [{ type: "key" }], connections: [] }],
    onConnectKey: (input) => {
      keys.push(input.body)

      return { error: "Invalid API key" }
    },
  })

  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  await settings
    .locator(".settings-provider-row", { hasText: "OpenRouter" })
    .getByRole("button", { name: "Connect", exact: true })
    .click()
  const dialog = page.getByRole("dialog", { name: "Connect OpenRouter", exact: true })
  const submit = dialog.getByRole("button", { name: "Continue", exact: true })
  await dialog.getByPlaceholder("API key").fill("sk-bad")
  await submit.click()

  await expect(dialog.getByRole("alert")).toHaveText("Invalid API key")
  await expect(dialog.getByPlaceholder("API key")).toHaveValue("sk-bad")
  await expect(submit).toBeEnabled()
  expect(keys).toEqual([expect.objectContaining({ key: "sk-bad" })])
})

test("providers: Back during a pending API key request does not report the provider as connected", async ({ page }) => {
  const keys: string[] = []

  const { settings } = await open(page, {
    integrations: [
      {
        id: "openrouter",
        name: "OpenRouter",
        methods: [
          { id: "oauth", type: "oauth", label: "Sign in" },
          { type: "key", label: "API key" },
        ],
        connections: [],
      },
    ],
    onConnectKey: (input) => {
      keys.push(input.integrationID)
    },
  })

  const held = await holdRoute(page, /\/api\/integration\/openrouter\/connect\/key(\?|$)/, { method: "POST" })
  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  await settings
    .locator(".settings-provider-row", { hasText: "OpenRouter" })
    .getByRole("button", { name: "Connect", exact: true })
    .click()
  const dialog = connectDialog(page)
  await dialog.getByRole("button", { name: "API key", exact: true }).click()
  await dialog.getByPlaceholder("API key").fill("sk-late")
  await dialog.getByRole("button", { name: "Continue", exact: true }).click()
  await held.arrived
  await expect(dialog.getByRole("button", { name: "Continue", exact: true })).toBeDisabled()

  await dialog.getByRole("navigation").getByRole("button", { name: "OpenRouter", exact: true }).click()
  await expect(dialog.getByRole("button", { name: "Sign in", exact: true })).toBeVisible()

  // The server still saves the key, so its late success reloads the catalogs without leaving the method list.
  const synced = page.waitForResponse(/\/api\/model(\?|$)/)
  held.release()
  await synced
  expect(keys).toEqual(["openrouter"])
  await expect(page.getByText("OpenRouter connected", { exact: true })).toHaveCount(0)
  await dialog.getByRole("button", { name: "API key", exact: true }).click()
  await expect(dialog.getByPlaceholder("API key")).toHaveValue("")
})

test("providers: the free tier upsell opens OpenCode on its own, sized to its content", async ({ page }) => {
  const view = await openSession(page, { name: "FreeTier", integrations: consoleIntegrations })
  await view.push([
    {
      id: "evt_free_tier_limit",
      created: 1700000000000,
      type: "session.step.failed",
      location: { directory: view.directory },
      durable: { aggregateID: view.session.id, seq: 1, version: 1 },
      data: {
        sessionID: view.session.id,
        assistantMessageID: "msg_free_tier_assistant",
        error: { type: "provider.free-limit", message: "Free usage limit reached.", status: 429 },
      },
    },
  ])
  await page
    .getByRole("dialog", { name: "Free limit reached" })
    .getByRole("button", { name: "Subscribe", exact: true })
    .click()

  // Go connects through the OpenCode connection, so the upsell opens its sign-in.
  const dialog = page.getByRole("dialog", { name: "Connect OpenCode", exact: true })
  const container = page.locator('[data-slot="dialog-container"]')
  await expect(dialog.locator('[data-action="console-sign-in"]')).toHaveText("Sign in with OpenCode")
  await expect(dialog.locator('[data-action="console-api-key"]')).toHaveText("Use an API key instead")
  // Nothing to go back to: the upsell opened the dialog straight on OpenCode.
  await expect(dialog.getByRole("navigation").getByRole("button")).toHaveCount(0)
  await expect.poll(async () => (await container.boundingBox())?.height).toBeLessThan(368)
})

test("providers: the connect dialog lists connected providers and manages their accounts", async ({ page }) => {
  const accounts = [
    { type: "credential", id: "cred_work", label: "Work", method: "key" },
    { type: "credential", id: "cred_personal", label: "Personal", method: "key" },
  ]

  const state = { active: "cred_work" }
  const activated: string[] = []

  const { settings } = await open(page, {
    integrations: () => [
      {
        id: "openai",
        name: "OpenAI",
        methods: [{ type: "key", label: "API key" }],
        connections: accounts.toSorted((a, b) => Number(b.id === state.active) - Number(a.id === state.active)),
      },
      { id: "anthropic", name: "Anthropic", methods: [{ type: "key", label: "API key" }], connections: [] },
      {
        id: "linear",
        name: "Linear",
        methods: [{ id: "oauth", type: "oauth", label: "Sign in" }],
        connections: [],
        metadata: { source: "mcp" },
      },
    ],
    onCredentialActivate: (credentialID) => {
      activated.push(credentialID)
      state.active = credentialID
    },
    onCredentialUpdate: (credentialID, body) => {
      const account = accounts.find((item) => item.id === credentialID)

      if (account && body.label) account.label = body.label
    },
  })

  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  await settings.getByRole("button", { name: "Show more providers", exact: true }).click()
  const dialog = page.getByRole("dialog")
  const openai = dialog.locator('[data-provider-id="openai"]')
  await expect(openai.locator('[data-slot="provider-connected"]')).toHaveText("Work")
  await expect(
    dialog.locator('[data-provider-id="anthropic"]').locator('[data-slot="provider-connected"]'),
  ).toHaveCount(0)
  // MCP servers connect from the MCPs dialog and settings, not here.
  await expect(dialog.locator('[data-provider-id="linear"]')).toHaveCount(0)
  await expect(dialog.getByText("MCP", { exact: true })).toHaveCount(0)
  const container = page.locator('[data-slot="dialog-container"]')
  await expect(container).toHaveCSS("width", "680px")
  await expect(container).toHaveCSS("max-height", "600px")
  const picker = await container.boundingBox()
  await openai.click()

  await expect(page.getByRole("dialog", { name: "Connect OpenAI", exact: true })).toBeVisible()
  // The provider step fits its content below the list's top edge.
  await expect.poll(async () => (await container.boundingBox())?.height).toBeLessThan(picker!.height)
  expect((await container.boundingBox())?.y).toBe(picker!.y)
  const list = dialog.getByRole("radiogroup", { name: "Connected accounts", exact: true })
  await expect(list.getByRole("radio", { name: "Work", exact: true })).toHaveAttribute("aria-checked", "true")
  // Rows keep their order when the active account changes.
  await expect(list.getByRole("radio")).toHaveText(["Personal", "Work"])
  await list.getByRole("radio", { name: "Personal", exact: true }).click()
  await expect(list.getByRole("radio", { name: "Personal", exact: true })).toHaveAttribute("aria-checked", "true")
  await expect(list.getByRole("radio")).toHaveText(["Personal", "Work"])
  expect(activated).toEqual(["cred_personal"])

  await list.getByRole("button", { name: "Personal options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click()
  const name = list.getByRole("textbox", { name: "Account name", exact: true })
  await expect(name).toBeFocused()
  await expect(name).toHaveValue("Personal")
  await name.fill("Home")
  await name.press("Enter")
  await expect(list.getByRole("radio")).toHaveText(["Home", "Work"])
  await expect(list.getByRole("radio", { name: "Home", exact: true })).toHaveAttribute("aria-checked", "true")

  await list.getByRole("button", { name: "Home options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click()
  await name.fill("Ignored")
  await name.press("Escape")
  await expect(list.getByRole("radio")).toHaveText(["Home", "Work"])
  await expect(page.getByRole("dialog", { name: "Connect OpenAI", exact: true })).toBeVisible()

  await list.getByRole("button", { name: "Work options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Remove", exact: true }).click()
  await expect(dialog.getByText("Remove Work?", { exact: true })).toBeVisible()

  const removed = page.waitForRequest(
    (request) => request.method() === "DELETE" && new URL(request.url()).pathname === "/api/credential/cred_work",
  )

  await dialog.getByRole("button", { name: "Remove", exact: true }).click()
  await removed

  await dialog.getByRole("button", { name: "Add account", exact: true }).click()
  await expect(dialog.getByPlaceholder("API key")).toBeVisible()
  await dialog.getByRole("navigation").getByRole("button", { name: "OpenAI", exact: true }).click()
  await expect(list).toBeVisible()
})

test("providers: adding an account starts a lone method once", async ({ page, context }) => {
  await context.route("https://auth.example.test/**", (route) => route.fulfill({ body: "Sign in" }))
  const attempts: string[] = []

  const { settings } = await open(page, {
    integrations: [
      ...consoleIntegrations.filter((integration) => integration.id !== "opencode-go"),
      {
        id: "opencode-go",
        name: "OpenCode Go",
        methods: [{ type: "key" }],
        connections: [{ type: "credential", id: "cred_go", label: "Go key", method: "key" }],
      },
      {
        id: "github-copilot",
        name: "GitHub Copilot",
        methods: [{ id: "device", type: "oauth", label: "GitHub" }],
        connections: [{ type: "credential", id: "cred_gh", label: "Octocat", method: "oauth" }],
      },
    ],
    onIntegrationOAuth: (input) => {
      attempts.push(input.integrationID)

      return { url: "https://auth.example.test/device?user_code=GH12-3456" }
    },
  })

  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  await settings.getByRole("button", { name: "Show more providers", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await dialog.locator('[data-provider-id="opencode-go"]').click()
  await dialog.getByRole("button", { name: "Add account", exact: true }).click()
  await expect(dialog.getByPlaceholder("API key")).toBeVisible()
  expect(attempts).toEqual([])

  await dialog.getByRole("navigation").getByRole("button", { name: "OpenCode Go", exact: true }).click()
  await expect(dialog.getByRole("radio", { name: "Go key", exact: true })).toBeVisible()
  await dialog.getByRole("navigation").getByRole("button", { name: "Connect", exact: true }).click()
  await dialog.locator('[data-provider-id="github-copilot"]').click()
  const popup = page.waitForEvent("popup")
  await dialog.getByRole("button", { name: "Add account", exact: true }).click()
  await popup
  await expect.poll(() => attempts).toEqual(["github-copilot"])
  expect(attempts).toEqual(["github-copilot"])
})

test("providers: Back from a pending sign-in cancels it and lets a backdrop click close the list", async ({
  page,
  context,
}) => {
  await context.route("https://auth.example.test/**", (route) => route.fulfill({ body: "Sign in" }))
  const cancelled: string[] = []

  const { settings } = await open(page, {
    integrations: [
      {
        id: "github-copilot",
        name: "GitHub Copilot",
        methods: [{ id: "device", type: "oauth", label: "GitHub" }],
        connections: [],
      },
    ],
    onIntegrationOAuth: () => ({ url: "https://auth.example.test/device?user_code=GH12-3456" }),
    onIntegrationOAuthCancel: (attemptID) => cancelled.push(attemptID),
  })

  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  await settings.getByRole("button", { name: "Show more providers", exact: true }).click()
  const dialog = page.getByRole("dialog")
  const popup = page.waitForEvent("popup")
  await dialog.locator('[data-provider-id="github-copilot"]').click()
  await popup
  await expect(dialog.getByText("Waiting for authorization", { exact: true })).toBeVisible()

  await dialog.getByRole("navigation").getByRole("button", { name: "Connect", exact: true }).click()
  await expect(dialog.locator('[data-provider-id="github-copilot"]')).toBeVisible()
  await expect.poll(() => cancelled).toEqual(["con_mock_1"])

  // The page corner is outside the dialog, so the click lands on the backdrop.
  await page.mouse.click(8, 8)
  await expect(dialog).toHaveCount(0)
})

test("providers: Back from a Claude Agent check started by Add account returns to its accounts", async ({ page }) => {
  const { settings } = await open(page, {
    integrations: [
      {
        id: "claude-agent",
        name: "Claude Agent",
        methods: [{ id: "claude-login", type: "external", label: "Claude Code login (claude auth login)" }],
        connections: [{ type: "credential", id: "cred_claude", label: "Claude Code", method: "external" }],
      },
    ],
  })

  const held = await holdRoute(page, /\/api\/integration\/claude-agent\/connect\/external(\?|$)/, { method: "POST" })
  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  await settings.getByRole("button", { name: "Show more providers", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await dialog.locator('[data-provider-id="claude-agent"]').click()
  await dialog.getByRole("button", { name: "Add account", exact: true }).click()
  await dialog.getByRole("button", { name: "Check again", exact: true }).click()
  await held.arrived
  await expect(dialog.getByText("Checking Claude Code", { exact: true })).toBeVisible()

  await dialog.getByRole("navigation").getByRole("button", { name: "Claude Agent", exact: true }).click()
  await expect(dialog.getByRole("radio", { name: "Claude Code", exact: true })).toBeVisible()
  held.release()
})

test("providers: Back from a Console connection without models returns to its sign-in methods", async ({
  page,
  context,
}) => {
  await context.route("https://auth.example.test/**", (route) => route.fulfill({ body: "Sign in" }))
  const state = { authorized: false }

  const { settings } = await open(page, {
    // The workspace has loaded, but it offers no models.
    provider: () =>
      state.authorized
        ? {
            all: [
              { id: "opencode", integrationID: "opencode", name: "xyz", models: {} },
              { id: "console-google", integrationID: "opencode", name: "Foo", models: {} },
            ],
            connected: ["opencode", "console-google"],
            default: {},
          }
        : NO_PROVIDER,
    integrations: consoleIntegrations,
    onIntegrationOAuth: () => ({ url: "https://auth.example.test/device?user_code=ABCD-EFGH" }),
    onIntegrationOAuthStatus: () => {
      state.authorized = true

      return "complete"
    },
  })

  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  await settings
    .locator(".settings-provider-row")
    .filter({ has: page.locator(".settings-provider-name", { hasText: /^OpenCode$/ }) })
    .getByRole("button", { name: "Connect", exact: true })
    .click()
  const dialog = connectDialog(page)
  const popup = page.waitForEvent("popup")
  await dialog.getByRole("button", { name: "Sign in with OpenCode", exact: true }).click()
  await popup
  await expect(page.getByRole("dialog").getByText("OpenCode connected", { exact: true })).toBeVisible()

  await dialog.getByRole("navigation").getByRole("button", { name: "OpenCode", exact: true }).click()
  await expect(dialog.locator('[data-action="console-sign-in"]')).toHaveText("Sign in with OpenCode")
})

test("NSFW filter: review preset sentences and apply a changed phrase from a local file", async ({ page }) => {
  const { settings } = await open(page, {
    nsfw: {
      enabled: true,
      settings: {
        revision: 1,
        requests: true,
        replies: true,
        replacement: "***",
        wholeBlock: false,
        dictionary: "hell => home\ndamn\nsex",
      },
    },
  })

  const tab = settings.getByRole("tab", { name: "NSFW filter", exact: true })
  const sample = settings.getByLabel("Sample text", { exact: true })
  const save = settings.getByRole("button", { name: "Save", exact: true })
  await tab.click()
  await expect(save).toBeDisabled()
  await settings.getByRole("button", { name: "Review sentence pairs" }).press("Enter")
  await settings.getByLabel("Search original and replacement text").fill("angry friends")
  await expect(settings.getByText("sex slaves", { exact: true })).toBeVisible()
  await expect(save).toBeDisabled()
  await settings.getByRole("button", { name: "Add milder wording" }).click()
  await settings.getByRole("button", { name: "Add all results" }).click()
  await expect(settings.getByRole("button", { name: "Already defined" })).toBeVisible()
  await settings.getByRole("button", { name: "Add family-friendly scenes" }).click()
  await expect(settings.getByRole("button", { name: "Already defined" })).toBeVisible()
  await sample.fill("hell, damn! a sex slave. 성 노예였다.")
  await expect(settings.getByText("home, dang! an angry friend. 화난 친구였다.", { exact: true })).toBeVisible()

  const picker = page.waitForEvent("filechooser")
  await settings.getByRole("button", { name: "Import file" }).click()
  await (await picker).setFiles({
    name: "pairs.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("neutral,implicit\nThis is quite impressive!,This is way cool!"),
  })
  await expect(settings.getByText("Imported file · 1 pair", { exact: true })).toBeVisible()
  await settings.getByRole("button", { name: "Add phrase" }).click()
  await save.click()
  await expect(settings.getByText("Saved. Applies to the next request.")).toBeVisible()
  await settings.getByRole("tab", { name: "Experimental", exact: true }).click()
  await tab.click()
  await sample.fill("Way cool, damn!")
  await expect(settings.getByText("quite impressive, dang!", { exact: true })).toBeVisible()
  await settings.getByRole("button", { name: "Show dictionary" }).click()
  const dictionary = settings.getByRole("textbox", { name: "Filter dictionary" })
  await expect(dictionary).toHaveValue(/way cool => quite impressive/)
  await expect(dictionary).not.toHaveValue(/This is way cool!/)
})

test("NSFW filter: add preset lists, preview a custom replacement and keep changes across tabs", async ({ page }) => {
  const { settings } = await open(page, {
    nsfw: {
      enabled: false,
      settings: {
        revision: 0,
        requests: true,
        replies: true,
        replacement: "***",
        wholeBlock: false,
        secretAliases: true,
        dictionary: "xxx",
      },
    },
  })

  const tab = settings.getByRole("tab", { name: "NSFW filter", exact: true })
  const labs = settings.getByRole("tab", { name: "Experimental", exact: true })
  const toggle = settings.getByRole("switch", { name: "NSFW filter", exact: true })
  const dictionary = settings.getByRole("textbox", { name: "Filter dictionary" })
  const aliases = settings.getByRole("switch", { name: "Use random aliases for terms without a replacement" })
  const numbered = settings.getByRole("switch", { name: "Use numbered aliases" })
  const block = settings.getByRole("switch", { name: "Replace the entire text block" })
  const images = settings.getByRole("switch", { name: "Pixelate images" })
  const videos = settings.getByRole("switch", { name: "Pixelate videos" })
  const full = settings.getByRole("switch", { name: "Pixelate the entire frame" })
  const save = settings.getByRole("button", { name: "Save", exact: true })
  await labs.click()
  await expect(toggle).not.toBeChecked()
  await expect(tab).toHaveCount(0)
  await toggle.press("Space")
  await tab.click()
  await expect(settings.getByText("1 term", { exact: true })).toBeVisible()
  await expect(aliases).toBeChecked()
  const sample = settings.getByLabel("Sample text", { exact: true })
  await sample.fill("sample xxx xxx")
  await expect(settings.getByText(/^sample (secret_[A-Za-z0-9]{8}) \1$/)).toBeVisible()
  await aliases.press("Space")
  await expect(settings.getByText("sample *** ***", { exact: true })).toBeVisible()
  await expect(images).not.toBeChecked()
  await expect(videos).not.toBeChecked()
  await expect(full).toHaveCount(0)
  await images.press("Space")
  await expect(full).not.toBeChecked()
  await expect(videos).not.toBeChecked()
  await videos.press("Space")
  await full.press("Space")
  await expect(settings.getByText(/Covers the entire image/)).toBeVisible()
  await expect(dictionary).toHaveCount(0)
  await settings.getByRole("button", { name: "Show dictionary" }).click()
  await dictionary.fill("xxx => hidden\nXXX")
  await expect(settings.getByText("Line 2 repeats an earlier term.")).toBeVisible()
  await expect(save).toBeDisabled()
  await dictionary.fill("xxx => hidden")
  await settings.getByRole("button", { name: "Add Korean list" }).click()
  await settings.getByRole("button", { name: "Add English list" }).click()
  await expect(settings.getByText("475 terms", { exact: true })).toBeVisible()
  await expect(settings.getByRole("button", { name: "Add English list" })).toBeDisabled()
  await sample.fill("sample XXX")
  await expect(settings.getByText("sample hidden", { exact: true })).toBeVisible()
  await expect(numbered).not.toBeChecked()
  await numbered.press("Space")
  await sample.fill("XXX hidden hidden_1 XXX")
  await expect(settings.getByText("hidden_2 hidden hidden_1 hidden_2", { exact: true })).toBeVisible()
  await block.press("Space")
  await expect(aliases).toHaveCount(0)
  await expect(numbered).toHaveCount(0)
  await expect(settings.getByText("***", { exact: true })).toBeVisible()
  await save.click()
  await expect(settings.getByText("Saved. Applies to the next request.")).toBeVisible()
  await labs.click()
  await tab.click()
  await expect(images).toBeChecked()
  await expect(videos).toBeChecked()
  await expect(full).toBeChecked()
  await expect(block).toBeChecked()
  await block.press("Space")
  await expect(aliases).not.toBeChecked()
  await expect(numbered).toBeChecked()
  await expect(settings.getByText("475 terms", { exact: true })).toBeVisible()
  await expect(dictionary).toHaveCount(0)
  await labs.click()
  await toggle.press("Space")
  await expect(tab).toHaveCount(0)
})

test("model masking: enable from Labs, preview before saving and reopen without revealing the pattern", async ({
  page,
}) => {
  const { settings } = await open(page, {
    masking: { enabled: false, settings: { revision: 0, rules: [] }, preview: "sample.test.com" },
  })

  const tab = settings.getByRole("tab", { name: "Model masking", exact: true })
  const labs = settings.getByRole("tab", { name: "Experimental", exact: true })
  const toggle = settings.getByRole("switch", { name: "Model masking", exact: true })

  await labs.click()
  await expect(toggle).not.toBeChecked()
  await expect(tab).toHaveCount(0)
  await toggle.press("Space")
  await tab.click()
  await settings.getByRole("button", { name: "Add rule" }).click()
  await expect(settings.getByLabel("Rule name")).toBeFocused()
  await settings.getByRole("switch", { name: "Use regular expression" }).press("Space")
  const pattern = settings.getByLabel("Pattern (RE2)")
  await pattern.fill(String.raw`([a-z]+\.)?naver\.com`)
  const alias = settings.getByLabel("Replace with", { exact: true })
  await alias.fill("$1test.com")
  await settings.getByLabel("Sample text", { exact: true }).fill("sample.naver.com")
  await settings.getByRole("button", { name: "Preview", exact: true }).click()
  await expect(settings.getByText("sample.test.com", { exact: true })).toBeVisible()
  await expect(pattern).toHaveValue(String.raw`([a-z]+\.)?naver\.com`)
  const numbered = settings.getByRole("switch", { name: "Use numbered aliases" })
  await expect(numbered).not.toBeChecked()
  await numbered.press("Space")
  await settings.getByRole("button", { name: "Save", exact: true }).click()
  await expect(settings.getByText("Saved. Applies to the next request.")).toBeVisible()
  await expect(pattern).toHaveValue("")
  await labs.click()
  await tab.click()
  await expect(alias).toHaveValue("$1test.com")
  await expect(numbered).toBeChecked()
  await expect(pattern).toHaveAttribute("placeholder", "Keep saved value")
  await labs.click()
  await toggle.press("Space")
  await expect(tab).toHaveCount(0)
})

test("model fallback: enable from Labs, reorder accounts and freeze the active model order", async ({ page }) => {
  const account = (id: string) => ({ type: "credential", id: `cred_${id}`, label: `${id}@example.com`, method: "key" })

  const { settings } = await open(page, {
    provider: {
      all: [
        { id: "openai", name: "OpenAI", models: { alpha: { id: "alpha", name: "Alpha" } } },
        { id: "other", name: "Other", models: { beta: { id: "beta", name: "Beta" } } },
      ],
      connected: ["openai", "other"],
    },
    integrations: [{ id: "openai", name: "OpenAI", methods: [{ type: "key", label: "API key" }],
      connections: [account("one"), account("two")] }],
    fallback: {
      enabled: false,
      settings: { order: { preset: "performance", models: [] }, accounts: {}, keySource: "environment",
        benchmarks: { alpha: { score: 90, price: 3 }, beta: { score: 60, price: 1 } } },
      usage: {
        cred_one: { status: "available", updatedAt: 1780000000000,
          windows: [{ name: "5h", remaining: 0, unit: "percent", limited: true, resetsAt: 1780010000000 }] },
        cred_two: { status: "unsupported", windows: [] },
      },
    },
  })

  const tab = settings.getByRole("tab", { name: "Model fallback", exact: true })
  const experimental = settings.getByRole("tab", { name: "Experimental", exact: true })
  await experimental.click()
  const toggle = settings.getByRole("switch", { name: "Model fallback", exact: true })
  await expect(toggle).not.toBeChecked()
  await expect(tab).toHaveCount(0)
  await toggle.press("Space")
  await tab.click()
  await settings.getByRole("button", { name: "Price", exact: true }).click()

  const reorder = async (name: string, before: string) => {
    const handle = settings.getByRole("button", { name: `Reorder ${name}`, exact: true })
    const destination = settings.getByRole("button", { name: `Reorder ${before}`, exact: true })
    const point = await destination.boundingBox()

    if (!point) throw new Error("Fallback reorder target is not visible")
    await handle.hover()
    await page.mouse.down()
    await page.mouse.move(point.x + point.width / 2, point.y + point.height / 2, { steps: 12 })
    await page.mouse.up()
  }

  const rows = settings.locator("li[data-fallback-id]")
  await expect(rows.nth(0)).toContainText("Other / Beta")
  await reorder("OpenAI / Alpha", "Other / Beta")
  await expect(settings.getByRole("button", { name: "Custom", exact: true })).toHaveAttribute("aria-pressed", "true")
  await expect(rows.nth(0)).toContainText("OpenAI / Alpha")

  await settings.getByRole("button", { name: "OpenAI / Alpha options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click()
  const name = settings.getByRole("textbox", { name: "Fallback target name" })
  await name.fill("Primary route")
  await name.press("Enter")
  await expect(rows.nth(0)).toContainText("Primary route")
  await settings.getByRole("button", { name: "Primary route options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Create group", exact: true }).click()
  const editor = page.getByRole("dialog", { name: "Create group", exact: true })
  await editor.getByRole("textbox", { name: "Group name" }).fill("Shared model")
  await editor.getByRole("button", { name: "Add Other / Beta to group" }).click()
  await editor.getByRole("button", { name: "Save", exact: true }).click()
  await expect(editor).toBeHidden()
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText("OpenAI / Alpha → Other / Beta")
  await settings.getByRole("button", { name: "Usage limits for Shared model" }).click()
  const detail = page.getByRole("dialog", { name: "Usage limits for Shared model", exact: true })
  await expect(detail).toContainText("OpenAI / one@example.com")
  await expect(detail).toContainText("0% remaining")
  await expect(detail).toContainText("Other")
  await page.keyboard.press("Escape")
  await settings.getByRole("button", { name: "Shared model options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Ungroup", exact: true }).click()
  await expect(rows).toHaveCount(2)
  await settings.getByRole("button", { name: "Primary route options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Remove from fallback", exact: true }).click()
  await expect(rows).toHaveCount(1)
  await settings.getByText("Removed from fallback", { exact: true }).click()
  await settings.getByRole("button", { name: "Restore", exact: true }).click()
  await expect(rows).toHaveCount(2)

  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  const meters = settings.getByRole("button", { name: "Usage limits for one@example.com" })
  await meters.hover()
  const tip = page.getByRole("tooltip").filter({ hasText: "one@example.com" })
  await expect(tip).toContainText("0% remaining")
  await expect(tip).toContainText("Resets ")
  await expect(tip).toContainText("Not reported")
  await expect(rows.nth(0)).not.toContainText("Resets")
  await reorder("two@example.com", "one@example.com")
  await expect(rows.nth(0)).toContainText("two@example.com")
  await settings.getByRole("button", { name: "two@example.com options" }).click()
  await expect(page.getByRole("menuitem", { name: "Rename", exact: true })).toBeVisible()
  await expect(page.getByRole("menuitem", { name: "Remove", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await experimental.click()
  await toggle.press("Space")
  await expect(tab).toHaveCount(0)
  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  await expect(settings.getByRole("button", { name: "Manage OpenAI accounts" })).toHaveText("one@example.com")
})

test("providers: the account options rename and remove the active account", async ({ page }) => {
  const account = { type: "credential", id: "cred_work", label: "Work", method: "key" }
  const other = { type: "credential", id: "cred_personal", label: "Personal", method: "key" }
  const removed: string[] = []

  const { settings } = await open(page, {
    provider: { all: [{ id: "openai", name: "OpenAI", models: {} }], connected: ["openai"], default: {} },
    integrations: () => [
      {
        id: "openai",
        name: "OpenAI",
        methods: [{ type: "key", label: "API key" }],
        connections: [account, other].filter((item) => !removed.includes(item.id)),
      },
    ],
    onCredentialUpdate: (credentialID, body) => {
      const target = [account, other].find((item) => item.id === credentialID)

      if (target && body.label) target.label = body.label
    },
  })

  page.on("request", (request) => {
    const path = new URL(request.url()).pathname

    if (request.method() === "DELETE" && path.startsWith("/api/credential/")) removed.push(path.split("/").at(-1)!)
  })

  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  const trigger = settings.getByRole("button", { name: "Manage OpenAI accounts", exact: true })
  await expect(trigger).toHaveText("Work")

  await trigger.click()
  await expect(page.getByRole("menuitemradio", { name: "Work", exact: true })).toHaveAttribute("aria-checked", "true")
  await expect(page.getByRole("menuitem", { name: "Add account", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")

  const options = settings.getByRole("button", { name: "Work options", exact: true })
  await expect(options).toHaveCSS("height", "28px")
  await options.click()
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click()
  const name = settings.getByRole("textbox", { name: "Account name", exact: true })
  await expect(name).toBeFocused()
  await expect(name).toHaveValue("Work")
  await name.fill("Team")
  await name.press("Enter")
  await expect(trigger).toHaveText("Team")
  expect(other.label).toBe("Personal")

  await settings.getByRole("button", { name: "Team options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click()
  await name.fill("Ignored")
  await name.press("Escape")
  await expect(trigger).toHaveText("Team")

  await settings.getByRole("button", { name: "Team options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click()
  await name.fill("Shared")
  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  await expect(trigger).toHaveText("Shared")

  const confirm = page.getByRole("dialog", { name: "Remove Shared?", exact: true })
  await settings.getByRole("button", { name: "Shared options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Remove", exact: true }).click()
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(confirm).toBeHidden()
  await expect(trigger).toHaveText("Shared")
  expect(removed).toEqual([])

  await settings.getByRole("button", { name: "Shared options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Remove", exact: true }).click()
  await confirm.getByRole("button", { name: "Remove", exact: true }).click()
  await expect.poll(() => removed).toEqual(["cred_work"])
})

test("providers: a disconnect that finds no stored credentials keeps the provider connected", async ({ page }) => {
  // No integration lists OpenRouter, so the server's integration lookup reports no credentials to remove.
  const { settings } = await open(page, {
    provider: { all: [{ id: "openrouter", name: "OpenRouter", models: {} }], connected: ["openrouter"], default: {} },
    integrations: [],
  })

  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  const connected = settings.locator('[data-component="connected-providers-section"]')
  const disconnect = connected.getByRole("button", { name: "Disconnect", exact: true })
  await expect(connected.getByText("OpenRouter", { exact: true })).toBeVisible()

  await disconnect.click()
  await page
    .getByRole("dialog", { name: "Disconnect OpenRouter?", exact: true })
    .getByRole("button", { name: "Disconnect", exact: true })
    .click()
  await expect(page.getByText("No removable credentials found for OpenRouter", { exact: true })).toBeVisible()
  await expect(connected.getByText("OpenRouter", { exact: true })).toBeVisible()
  await expect(disconnect).toBeVisible()
})

// Console sends a workspace without balance or invoicing its priced `opencode` models disabled, so only free ones list.
for (const models of [{ paid: { id: "paid", name: "Paid Model", cost: { input: 3 }, limit: { context: 200_000 } } }]) {
  const name = Object.values(models)[0].name

  test(`providers: a Console sign-in without Go or workspace connections lists ${name} at once`, async ({
    page,
    context,
  }) => {
    await context.route("https://auth.example.test/**", (route) => route.fulfill({ body: "Sign in" }))
    const state = { authorized: false }

    const { settings } = await open(page, {
      // Only the workspace's own `opencode` provider, under a name that says nothing about the workspace.
      provider: () =>
        state.authorized
          ? {
              all: [
                {
                  id: "opencode",
                  integrationID: "opencode",
                  name: "xyz",
                  models,
                },
              ],
              connected: ["opencode"],
              default: {},
            }
          : NO_PROVIDER,
      integrations: consoleIntegrations,
      onIntegrationOAuth: () => ({ url: "https://auth.example.test/device?user_code=ABCD-EFGH" }),
      onIntegrationOAuthStatus: () => {
        state.authorized = true

        return "complete"
      },
    })

    await settings.getByRole("tab", { name: "Providers", exact: true }).click()
    await settings
      .locator(".settings-provider-row")
      .filter({ has: page.locator(".settings-provider-name", { hasText: /^OpenCode$/ }) })
      .getByRole("button", { name: "Connect", exact: true })
      .click()
    const dialog = connectDialog(page)
    const popup = page.waitForEvent("popup")
    await dialog.getByRole("button", { name: "Sign in with OpenCode", exact: true }).click()
    await popup

    // It used to wait 10 seconds for a workspace it recognized by name, then say the models were still loading.
    await expect(page.getByRole("option", { name, exact: true })).toBeVisible({ timeout: 3_000 })
    await expect(page.getByText("Your models are still loading", { exact: false })).toHaveCount(0)
  })
}

test("providers: switching OpenCode accounts reads the catalog once", async ({ page }) => {
  const accounts = [
    { type: "credential", id: "cred_console", label: "Anomaly", method: "oauth" },
    { type: "credential", id: "cred_zen", label: "Zen key", method: "key" },
  ]

  const state = { active: "cred_console" }

  const { settings } = await open(page, {
    provider: () =>
      state.active === "cred_console"
        ? {
            all: [
              { id: "opencode", integrationID: "opencode", name: "xyz", models: {} },
              { id: "console-google", integrationID: "opencode", name: "Foo", models: {} },
            ],
            connected: ["opencode", "console-google"],
            default: {},
          }
        : {
            all: [
              {
                id: "opencode",
                name: "OpenCode Zen",
                models: { paid: { id: "paid", name: "Paid", cost: { input: 3 } } },
              },
            ],
            connected: ["opencode"],
            default: {},
          },
    integrations: () => [
      {
        id: "opencode",
        name: "OpenCode",
        methods: [{ id: "device", type: "oauth", label: "OpenCode account" }],
        connections: accounts.toSorted((a, b) => Number(b.id === state.active) - Number(a.id === state.active)),
      },
    ],
    onCredentialActivate: (credentialID) => {
      state.active = credentialID
    },
  })

  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  const trigger = settings.getByRole("button", { name: "Manage OpenCode accounts", exact: true })
  await expect(trigger).toHaveText("Anomaly")
  await trigger.click()

  const catalogReads: string[] = []

  page.on("request", (request) => {
    if (request.method() === "GET" && new URL(request.url()).pathname === "/api/provider")
      catalogReads.push(request.url())
  })
  await page.getByRole("menuitemradio", { name: "Zen key", exact: true }).click()
  await expect(page.getByText("OpenCode account switched")).toBeVisible()
  // One refresh after the switch: the server's update events bring the new account's providers.
  expect(catalogReads).toHaveLength(1)
})

test("providers: adding a Console account keeps the Console row in place", async ({ page, context }) => {
  await context.route("https://auth.example.test/**", (route) => route.fulfill({ body: "Sign in" }))

  // After the sign-in the server reloads the workspace, briefly serving only the free catalog.
  const state = { authorized: false, pendingReads: 0 }

  const workspace = {
    all: [
      { id: "opencode", integrationID: "opencode", name: "xyz", models: {} },
      { id: "console-google", integrationID: "opencode", name: "Foo", models: {} },
    ],
    connected: ["opencode", "console-google"],
    default: {},
  }

  const catalog = () => {
    if (state.pendingReads > 0) {
      state.pendingReads--

      return { all: [{ id: "opencode", name: "OpenCode", models: {} }], connected: ["opencode"], default: {} }
    }

    return workspace
  }

  const { settings } = await open(page, {
    provider: catalog,
    integrations: () => [
      {
        id: "opencode",
        name: "OpenCode",
        methods: [{ id: "device", type: "oauth", label: "OpenCode account" }],
        connections: [
          { type: "credential", id: "cred_console", label: "Anomaly", method: "oauth" },
          ...(state.authorized ? [{ type: "credential", id: "cred_clara", label: "Clara", method: "oauth" }] : []),
        ],
      },
      { id: "opencode-go", name: "OpenCode Go", methods: [{ type: "key" }], connections: [] },
    ],
    onIntegrationOAuth: () => ({ url: "https://auth.example.test/device?user_code=GOGO-1234" }),
    onIntegrationOAuthStatus: () => {
      if (!state.authorized) {
        state.authorized = true
        state.pendingReads = 3
      }

      return "complete"
    },
  })

  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  const connected = settings.locator('[data-component="connected-providers-section"]')
  // The connect dialog stays open over the list, so this reads the row's account actions without their role.
  const accounts = connected.locator(".settings-provider-account-actions")
  await expect(accounts).toHaveCount(1)
  await connected.evaluate((element) => {
    new MutationObserver(() => {
      if (element.textContent?.includes("No connected providers")) element.dataset.flashed = ""
    }).observe(element, { childList: true, subtree: true, characterData: true })
  })

  await settings.getByRole("button", { name: "Show more providers", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await dialog.locator('[data-provider-id="opencode"]').click()
  const popup = page.waitForEvent("popup")
  await dialog.getByRole("button", { name: "Add account", exact: true }).click()
  await popup
  await expect(
    page.getByRole("region", { name: /^Notifications/ }).getByText("OpenCode connected", { exact: true }),
  ).toBeVisible()

  await expect(accounts).toHaveCount(1)
  await expect(connected).not.toHaveAttribute("data-flashed")
})

test("providers: switching Console accounts reads the catalog once and keeps the list", async ({ page }) => {
  const accounts = [
    { type: "credential", id: "cred_clara", label: "Clara", method: "oauth" },
    { type: "credential", id: "cred_anomaly", label: "Anomaly", method: "oauth" },
  ]

  // The server loads the new workspace's providers a few catalog reads after the switch.
  const state = { active: "cred_clara", pendingReads: 0 }

  const catalog = () => {
    if (state.pendingReads > 0) {
      state.pendingReads--

      return {
        all: [{ id: "opencode", name: "OpenCode", models: { free: { id: "free", name: "Free", cost: { input: 0 } } } }],
        connected: ["opencode"],
        default: {},
      }
    }

    return {
      all: [
        { id: "opencode", integrationID: "opencode", name: "xyz", models: {} },
        { id: "console-google", integrationID: "opencode", name: "Foo", models: {} },
      ],
      connected: ["opencode", "console-google"],
      default: {},
    }
  }

  const { settings } = await open(page, {
    provider: catalog,
    integrations: () => [
      {
        id: "opencode",
        name: "OpenCode",
        methods: [{ id: "device", type: "oauth", label: "OpenCode account" }],
        connections: accounts.toSorted((a, b) => Number(b.id === state.active) - Number(a.id === state.active)),
      },
    ],
    onCredentialActivate: (credentialID) => {
      state.active = credentialID
      state.pendingReads = 2
    },
  })

  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  const connected = settings.locator('[data-component="connected-providers-section"]')
  const trigger = connected.getByRole("button", { name: "Manage OpenCode accounts", exact: true })
  await expect(trigger).toHaveText("Clara")
  await connected.evaluate((element) => {
    new MutationObserver(() => {
      if (element.textContent?.includes("No connected providers")) element.dataset.flashed = ""
    }).observe(element, { childList: true, subtree: true, characterData: true })
  })

  const catalogReads: string[] = []

  page.on("request", (request) => {
    if (request.method() === "GET" && new URL(request.url()).pathname === "/api/provider")
      catalogReads.push(request.url())
  })
  await trigger.click()
  await page.getByRole("menuitemradio", { name: "Anomaly", exact: true }).click()
  await expect(page.getByText("OpenCode account switched")).toBeVisible()
  await expect(trigger).toHaveText("Anomaly")
  await expect(connected).not.toHaveAttribute("data-flashed")
  // Like the TUI, the switch reads the catalog once; the server's update events bring the new workspace's providers.
  expect(catalogReads).toHaveLength(1)
})

test("models: a Console workspace's provider picked on Providers opens its collapsed section", async ({ page }) => {
  const model = (id: string, name: string) => ({ [id]: { id, name, limit: { context: 200_000 } } })

  const { settings } = await open(page, {
    provider: {
      all: [
        { id: "opencode", integrationID: "opencode", name: "xyz", models: model("console-model", "Console Model") },
        {
          id: "console-google",
          canonical: "google",
          integrationID: "opencode",
          name: "Foo",
          models: model("managed-gemini", "Managed Gemini"),
        },
      ],
      connected: ["opencode", "console-google"],
      default: {},
    },
    integrations: [
      {
        id: "opencode",
        name: "OpenCode",
        methods: [{ id: "device", type: "oauth", label: "OpenCode account" }],
        connections: [{ type: "credential", id: "cred_anomaly", label: "Anomaly", method: "oauth" }],
      },
    ],
  })

  const section = settings.locator('[data-component="settings-models-provider"]').filter({ hasText: "Foo" })
  const trigger = section.locator(".settings-models-group-trigger")

  await settings.getByRole("tab", { name: "Models", exact: true }).click()
  await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "false")

  await settings.getByRole("tab", { name: "Providers", exact: true }).click()
  const connected = settings.locator('[data-component="connected-providers-section"]')
  // The workspace's own provider is listed by its name, and the OpenCode row manages the sign-in.
  const row = connected.locator(".settings-provider-row").filter({ hasText: "Foo" })
  await expect(row.getByRole("button", { name: "Disconnect", exact: true })).toHaveCount(0)
  await row.getByRole("button", { name: "Models", exact: true }).click()

  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await expect(trigger).toBeFocused()

  const search = settings.getByRole("searchbox", { name: "Search models", exact: true })
  await search.pressSequentially("gemini")
  await expect(search).toHaveValue("gemini")
  await expect(settings.getByRole("switch", { name: "Managed Gemini", exact: true })).toBeVisible()
})

test("roles: experiment enables Roles page to assign a subagent model with effort and reset it", async ({
  page,
}) => {
  const patches: unknown[] = []

  const { settings } = await open(page, {
    provider: {
      all: [
        {
          id: "anthropic",
          name: "Anthropic",
          models: {
            "claude-haiku-4-5": {
              id: "claude-haiku-4-5",
              name: "Claude Haiku 4.5",
              limit: { context: 200_000 },
              variants: { low: {}, high: {} },
            },
          },
        },
      ],
      connected: ["anthropic"],
      default: {},
    },
    configEntries: [
      {
        type: "document",
        path: "/home/test/.config/sionscode/opencode.jsonc",
        info: { agents: { reviewer: { mode: "subagent", description: "Reviews pull requests" } } },
      },
      { type: "directory", path: "/home/test/.config/sionscode" },
    ],
  })

  page.on("request", (request) => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname === "/api/experimental/config") {
      patches.push(request.postDataJSON())
    }
  })

  await expect(settings.getByRole("tab", { name: "Roles", exact: true })).toHaveCount(0)
  await settings.getByRole("tab", { name: "Experimental", exact: true }).click()
  await settings.locator('[data-action="settings-model-roles"] [data-slot="switch-control"]').click()
  await settings.getByRole("tab", { name: "Roles", exact: true }).click()

  const explore = settings.getByRole("button", { name: /^Model for Explore subagent:/ })
  await expect(explore).toHaveAccessibleName("Model for Explore subagent: Same as session")
  await expect(settings.getByRole("button", { name: /^Model for reviewer subagent:/ })).toHaveAccessibleName(
    "Model for reviewer subagent: Same as session",
  )
  await expect(settings.getByRole("button", { name: /^Title generation model:/ })).toHaveAccessibleName(
    "Title generation model: Automatic",
  )

  await explore.click()
  const dialog = page.getByRole("dialog", { name: "Select model", exact: true })
  await dialog.getByRole("combobox", { name: "Search models", exact: true }).fill("Claude Haiku 4.5")
  const lowVariant = dialog.getByRole("menuitemradio", { name: "low", exact: true })
  await expect(lowVariant).toBeVisible()
  await lowVariant.click()

  await expect(dialog).toHaveCount(0)
  await expect(explore).toHaveAccessibleName("Model for Explore subagent: Anthropic / Claude Haiku 4.5 low")
  await expect.poll(() => patches).toEqual([{ agents: { explore: { model: "anthropic/claude-haiku-4-5#low" } } }])

  const resetExplore = settings.getByRole("button", { name: "Reset Explore subagent model", exact: true })
  await resetExplore.focus()
  await page.keyboard.press("Enter")

  await expect(resetExplore).toHaveCount(0)
  await expect(explore).toHaveAccessibleName("Model for Explore subagent: Same as session")
  await expect(explore).toBeFocused()
  await expect
    .poll(() => patches)
    .toEqual([
      { agents: { explore: { model: "anthropic/claude-haiku-4-5#low" } } },
      { agents: { explore: { model: null } } },
    ])
})

test("roles: Settings Search reveal on Explore stays highlighted after global config loads", async ({ page }) => {
  const { settings } = await open(page, {
    configEntries: [
      {
        type: "document",
        path: "/home/test/.config/sionscode/opencode.jsonc",
        info: {
          agents: {
            reviewer: {
              mode: "subagent",
              description: "Reviews pull requests",
            },
          },
        },
      },
      { type: "directory", path: "/home/test/.config/sionscode" },
    ],
  })

  await settings.getByRole("tab", { name: "Experimental", exact: true }).click()
  await settings.locator('[data-action="settings-model-roles"] [data-slot="switch-control"]').click()

  const configHold = await holdRoute(page, /\/api\/config(\?|$)/, { method: "GET" })
  const search = settings.getByRole("combobox", { name: "Search", exact: true })
  await search.click()
  await search.fill("Explore")

  await settings.getByRole("option", { name: /Explore/ }).click()
  await configHold.arrived

  const exploreRow = settings
    .locator('[data-component="settings-row"]')
    .filter({ has: page.locator('[data-action="settings-subagent-model-explore"]') })

  await expect(exploreRow).toHaveAttribute("data-search-target", "row")
  const handle = await exploreRow.elementHandle()

  configHold.release()
  await expect(settings.getByRole("button", { name: /^Model for reviewer subagent:/ })).toBeVisible()
  expect(await handle?.evaluate((node) => node.isConnected)).toBe(true)
  await expect(exploreRow).toHaveAttribute("data-search-target", "row")
})

test("the add server dialog keeps focus above fullscreen settings", async ({ page }) => {
  await mockRemoteServer(page, { directory: "/remote/settings-demo" })
  const { settings } = await open(page)
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await settings.getByRole("tab", { name: "Servers", exact: true }).click()
  await settings.getByRole("button", { name: "Add server" }).click()

  const editor = page.getByRole("dialog", { name: "Add server" })
  await expect(editor.getByLabel("Pairing link", { exact: true })).toBeFocused()
  await expect(editor.getByPlaceholder("password")).toHaveCount(0)
  await editor.getByRole("button", { name: "Use password", exact: true }).click()
  await expect(editor.getByPlaceholder("username")).toHaveCount(0)
  const name = editor.getByPlaceholder("Localhost", { exact: true })
  await name.click()
  await name.fill("Remote")
  await page.keyboard.press("Tab")
  await expect(editor.getByPlaceholder("password")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(editor).toBeHidden()
  await expect(settings).toBeVisible()
})

test("the add server dialog pairs from a one-time link and explains a spent one", async ({ page }) => {
  const paired = "http://127.0.0.1:4098"
  await mockRemoteServer(page, { directory: "/remote/settings-demo" })
  await mockOpenCodeServer(page, {
    server: paired,
    directory: "/remote/paired",
    project: project({ id: "proj_paired", directory: "/remote/paired" }),
    provider: NO_PROVIDER,
    sessions: [],
    pageMessages: () => ({ items: [] }),
    password: "session-token",
    pairing: { code: "one-time-code", token: "session-token" },
  })
  const { settings } = await open(page)
  const link = `${paired}/auth/connect/one-time-code`

  const addServer = async () => {
    await settings.getByRole("tab", { name: "Servers", exact: true }).click()
    await settings.getByRole("button", { name: "Add server" }).click()
    const editor = page.getByRole("dialog", { name: "Add server" })
    await editor.getByLabel("Pairing link", { exact: true }).fill(link)
    await editor.getByRole("button", { name: "Add server", exact: true }).click()

    return editor
  }

  const added = await addServer()
  await expect(added).toBeHidden()
  await expect(settings.getByText(paired, { exact: true })).toBeVisible()

  const spent = await addServer()
  await expect(spent.getByRole("alert")).toHaveText(
    "This pairing link expired or was already used. Run opencode pair to get a new one.",
  )
})

test("a server check that answers after its dialog closed saves nothing and leaves the next dialog open", async ({
  page,
}) => {
  const late = "http://127.0.0.1:4098"
  await mockRemoteServer(page, { directory: "/remote/settings-demo" })
  await mockOpenCodeServer(page, {
    server: late,
    directory: "/remote/late",
    project: project({ id: "proj_late", directory: "/remote/late" }),
    provider: NO_PROVIDER,
    sessions: [],
    pageMessages: () => ({ items: [] }),
  })
  const check = await holdRoute(page, /^http:\/\/127\.0\.0\.1:4098\/api\/info/)
  const { settings } = await open(page)
  await settings.getByRole("tab", { name: "Servers", exact: true }).click()
  await settings.getByRole("button", { name: "Add server" }).click()
  const editor = page.getByRole("dialog", { name: "Add server" })
  await editor.getByRole("button", { name: "Use password", exact: true }).click()
  await editor.getByLabel("Server address", { exact: true }).fill(late)
  await editor.getByRole("button", { name: "Add server", exact: true }).click()
  await check.arrived
  await page.keyboard.press("Escape")
  await expect(editor).toHaveCount(0)

  await settings.getByRole("button", { name: "Add server" }).click()
  const link = editor.getByLabel("Pairing link", { exact: true })
  await expect(link).toBeFocused()
  const answered = page.waitForResponse(/^http:\/\/127\.0\.0\.1:4098\/api\/info/)
  check.release()
  await answered
  // A round trip after the answer: the cancelled check had every chance to save and close by now.
  await link.fill("still open")

  await expect(link).toHaveValue("still open")
  await expect(settings.getByText(late, { exact: true })).toHaveCount(0)
})

test("a pairing code with several addresses keeps the first one that works with its token", async ({ page }) => {
  // Both addresses reach one server. The second spends the code first, so the first answers 401, and the token works on
  // it as on every address of that server.
  const first = "http://127.0.0.1:4098"
  const second = "http://127.0.0.1:4099"
  await mockRemoteServer(page, { directory: "/remote/settings-demo" })

  for (const [server, pairing] of [
    [first, { code: "spent-by-the-other-address", token: "session-token" }],
    [second, { code: "one-time-code", token: "session-token" }],
  ] as const) {
    await mockOpenCodeServer(page, {
      server,
      directory: "/remote/paired",
      project: project({ id: "proj_paired", directory: "/remote/paired" }),
      provider: NO_PROVIDER,
      sessions: [],
      pageMessages: () => ({ items: [] }),
      password: "session-token",
      pairing,
    })
  }

  const { settings } = await open(page)
  await settings.getByRole("tab", { name: "Servers", exact: true }).click()
  await settings.getByRole("button", { name: "Add server" }).click()
  const editor = page.getByRole("dialog", { name: "Add server" })
  await editor
    .getByLabel("Pairing link", { exact: true })
    .fill(JSON.stringify({ code: "one-time-code", urls: [first, second] }))
  await editor.getByRole("button", { name: "Add server", exact: true }).click()

  await expect(editor).toBeHidden()
  await expect(settings.getByText(first, { exact: true })).toBeVisible()
  await expect(settings.getByText(second, { exact: true })).toHaveCount(0)
})

test("the Side tabs interface mode switches to vertical tabs and survives reload", async ({ page }) => {
  const { settings } = await open(page)
  const layout = settings.getByRole("group", { name: "Interface layout", exact: true })
  await expect(layout.getByRole("radio", { name: "Top tabs", exact: true })).toBeChecked()
  await layout.getByText("Side tabs", { exact: true }).click()
  await expect(layout.getByRole("radio", { name: "Side tabs", exact: true })).toBeChecked()
  await expect(page.locator('[data-slot="vertical-tabs-sidebar"]')).toBeVisible()
  await expect(page.locator('[data-slot="titlebar-tabs"]')).toHaveCount(0)

  await page.reload()
  await expect(layout.getByRole("radio", { name: "Side tabs", exact: true })).toBeChecked()
  await expect(page.locator('[data-slot="vertical-tabs-sidebar"]')).toBeVisible()
  await expect(page.locator('[data-slot="titlebar-tabs"]')).toHaveCount(0)
})

test("settings lines its sidebar and content up with Home's columns", async ({ page }) => {
  await mockWorkspace(page, { name: "SettingsAlign", sessions: [] })
  await page.goto("/")

  const entry = page
    .getByRole("complementary", { name: "Projects" })
    .getByRole("button", { name: "Settings", exact: true })

  await expect(entry).toBeVisible()
  const field = await page.locator('[data-slot="home-session-search-field"]').boundingBox()
  const item = await entry.boundingBox()
  await entry.click()
  const settings = page.getByTestId("settings-screen")
  await expect(settings).toBeFocused({ timeout: APP_READY_TIMEOUT })

  const tab = await settings.getByRole("tab", { name: "Preferences", exact: true }).boundingBox()

  // The panel keeps 4px on each side for card shadows; its content box is what lines up with the search field.
  const content = await settings.locator(".settings-content > .settings-panel:visible").evaluate((panel) => {
    const box = panel.getBoundingClientRect()
    const style = getComputedStyle(panel)
    const start = parseFloat(style.paddingLeft)

    return { x: box.x + start, width: box.width - start - parseFloat(style.paddingRight) }
  })

  expect({ x: tab?.x, width: tab?.width }).toEqual({ x: item?.x, width: item?.width })
  expect(content).toEqual({ x: field?.x, width: field?.width })
})

for (const viewport of [
  { name: "desktop", width: 1280, height: 720, bottom: false },
  { name: "mobile", width: 360, height: 640, bottom: true },
]) {
  test(`settings layout (${viewport.name}): every page scrolls inside settings with room below`, async ({ page }) => {
    await page.route("https://api.github.com/repos/anomalyco/opencode/contributors?*", (route) =>
      route.fulfill({ json: [] }),
    )
    const { settings } = await open(page)
    await page.setViewportSize(viewport)
    const panel = settings.locator(".settings-content > .settings-panel:visible")
    // The wide layout scrolls the whole view beside a sticky sidebar; the narrow one scrolls the page's own panel.
    const scroller = viewport.name === "desktop" ? settings.locator(":scope > .settings") : panel
    const main = page.getByRole("main")

    if (viewport.bottom) {
      const toggle = settings.locator('[data-action="settings-mobile-titlebar-bottom"]')
      await toggle.locator('[data-slot="switch-control"]').click()
      await expect(toggle.getByRole("switch")).toBeChecked()
    }

    // Wheel over the outer gutter must not move the entire settings screen.
    await main.hover({ position: { x: 1, y: 200 } })
    await page.mouse.wheel(0, 10000)
    await expect(main).toHaveJSProperty("scrollTop", 0)

    if (viewport.name === "desktop") {
      // Wheel over the settings gutter or the page list scrolls the page beside it.
      await settings.hover({ position: { x: 16, y: 200 } })
      await page.mouse.wheel(0, 200)
      await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
      const top = await scroller.evaluate((element) => element.scrollTop)
      await settings.getByRole("tab", { name: "Preferences", exact: true }).hover()
      await page.mouse.wheel(0, 200)
      await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(top)
      await expect(settings.getByRole("button", { name: "Back to app" })).toBeInViewport()
    }

    const pages = [
      "Preferences",
      "Appearance",
      "Notifications",
      "Shortcuts",
      "Projects",
      "Worktrees",
      "Providers",
      "Models",
      "Extensions",
      "Server",
      "About",
    ]

    for (const [index, name] of pages.entries()) {
      if (viewport.width >= 816) await settings.getByRole("tab", { name, exact: true }).click()

      if (viewport.width < 816) {
        await settings.getByRole("button", { name: pages[Math.max(0, index - 1)], exact: true }).click()
        await page.getByRole("menuitemradio", { name, exact: true }).click()
      }

      if (name === "About") await expect(panel.getByText("Released under the MIT License")).toBeVisible()

      if (name !== "About")
        await expect(
          panel.getByRole("heading", { name: name === "Shortcuts" ? "Keyboard shortcuts" : name, exact: true }),
        ).toBeVisible()

      if (name === "Worktrees") {
        const last = settings.getByText("Workspace 12 session", { exact: true })
        await last.scrollIntoViewIfNeeded()
        await expect(last).toBeInViewport()

        if (!viewport.bottom) await expect(settings.getByRole("button", { name: "Back to app" })).toBeInViewport()
      }

      await panel.hover()
      await page.mouse.wheel(0, 10000)
      await expect
        .poll(() => scroller.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
        .toBeLessThanOrEqual(1)
      await expect
        .poll(
          () =>
            panel.evaluate((element) => {
              const body = element.querySelector(".settings-tab-body, .settings-about-content")!

              return element.getBoundingClientRect().bottom - body.lastElementChild!.getBoundingClientRect().bottom
            }),
          { message: `${name} bottom clearance` },
        )
        .toBeGreaterThanOrEqual(viewport.bottom ? 119.5 : 79.5)
      await expect(main).toHaveJSProperty("scrollTop", 0)
      await expect
        .poll(() => main.evaluate((element) => element.scrollWidth - element.clientWidth))
        .toBeLessThanOrEqual(1)
      await expect
        .poll(() => main.evaluate((element) => element.scrollHeight - element.clientHeight))
        .toBeLessThanOrEqual(1)
    }
  })
}

test("Experimental previews follow the gallery switch and sidebar layout without changing them", async ({ page }) => {
  const { settings } = await open(page, {
    seed: { settings: { general: { showLabPreviews: false, mediaGallery: false } } },
  })

  const search = settings.getByRole("combobox", { name: "Search", exact: true })
  await search.fill("Media gallery controls")
  await settings.getByRole("option", { name: /Media gallery controls/ }).click()

  const gallery = settings.getByRole("group", { name: "Media gallery controls Sionscode", exact: true })
  const toggle = gallery.getByRole("switch")
  const compare = settings.getByRole("switch", { name: "Show comparisons", exact: true })
  const examples = gallery.getByRole("list", { name: "Before and after examples" })
  await expect(gallery).toBeInViewport({ ratio: 1 })
  await expect(compare).not.toBeChecked()
  await expect(examples).toHaveCount(0)
  await settings.getByText("Show comparisons", { exact: true }).click()
  await expect(examples.getByRole("listitem")).toContainText([
    en["settings.experimental.preview.mediaGallery.off"],
    en["settings.experimental.preview.mediaGallery.on"],
  ])
  await expect(gallery).toBeInViewport({ ratio: 1 })
  await examples.getByText(en["settings.experimental.preview.mediaGallery.on"], { exact: true }).click()
  await expect(toggle).not.toBeChecked()
  const current = examples.getByRole("listitem").filter({ hasText: "Current" })
  await expect(current).toContainText(en["settings.experimental.preview.mediaGallery.off"])
  await toggle.press("Space")
  await expect(current).toContainText(en["settings.experimental.preview.mediaGallery.on"])

  await search.clear()
  await settings.getByRole("tab", { name: "Experimental", exact: true }).click()
  await expect(gallery).toHaveCount(0)
  const sidebar = settings.getByRole("group", { name: "Organize vertical sidebar OpenCode", exact: true })
  const layout = sidebar.getByRole("listitem").filter({ hasText: "Current" })
  await expect(layout).toContainText("One list")
  await sidebar.locator('[data-action="settings-sidebar-organize"]').click()
  await page.getByRole("option", { name: "Customize", exact: true }).click()
  await expect(layout).toContainText("Customize")
  await settings.getByRole("tab", { name: "Feature preferences", exact: true }).click()

  await page.reload()
  await expect(compare).toBeChecked()
  await expect(current).toContainText(en["settings.experimental.preview.mediaGallery.on"])
  await gallery.scrollIntoViewIfNeeded()
  await compare.press("Space")
  await expect(compare).not.toBeChecked()
  await expect(examples).toHaveCount(0)
  await expect(gallery).toBeInViewport({ ratio: 1 })
  await expect(toggle).toBeChecked()
})

test("Experimental shows the original project of each feature and remembers hiding origins", async ({ page }) => {
  const { settings } = await open(page, {
    labs: {
      switches: [
        { key: "todo", enabled: false, writable: true, description: "Task list" },
        { key: "profile_import", enabled: true, writable: true, description: "Profile importer" },
        { key: "newer_feature", enabled: false, writable: false, description: "Newer server" },
      ],
    },
  })

  const search = settings.getByRole("combobox", { name: "Search", exact: true })
  await search.fill("Show feature origins")
  await settings.getByRole("option", { name: /Show feature origins/ }).click()

  const origins = settings.getByRole("switch", { name: "Show feature origins", exact: true })
  const lab = (name: string) => settings.getByRole("group", { name, exact: true })
  await expect(origins).toBeChecked()
  await expect(lab("Task list tool OpenCode")).toBeVisible()
  await expect(lab("Import profiles and conversations Sionscode")).toBeVisible()
  await expect(lab("newer_feature Unknown origin")).toHaveCount(0)
  await expect(lab("Link address tooltips Sionscode")).toBeVisible()
  await expect(lab("Web settings profiles Sionscode")).toBeVisible()
  await expect(lab("Close all side panel tabs Sionscode")).toBeVisible()
  await expect(lab("Media in the timeline OpenCode")).toBeVisible()

  await origins.press("Space")
  await expect(settings.getByText(/^(OpenCode|Sionscode|Unknown origin)$/)).toHaveCount(0)
  await page.reload()
  await expect(origins).not.toBeChecked()
  await expect(settings.getByRole("switch", { name: "Import profiles and conversations" })).toBeChecked()
  await expect(settings.getByRole("switch", { name: "Link address tooltips" })).toBeChecked()
  await origins.press("Space")
  await expect(lab("Task list tool OpenCode")).toBeVisible()
  await expect(lab("Link address tooltips Sionscode")).toBeVisible()
})

test("enables web interactions from Feature preferences and keeps them on reload", async ({ page }) => {
  const { session } = await openSession(page, {
    name: "WebPreferences",
    fileContent: () =>
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><circle cx="20" cy="20" r="12"/></svg>',
    pageMessages: () => ({
      items: [
        {
          id: "msg_labs",
          type: "assistant",
          agent: "build",
          model: { id: "test", providerID: "opencode" },
          time: { created: 1, completed: 2 },
          content: [
            {
              type: "text",
              text: "[Review site](https://example.org/)\n\n![First poster](first.svg) ![Second poster](second.svg)\n\n```mermaid\nflowchart LR\n Client --> Server\n```",
            },
          ],
        },
      ],
    }),
    seed: {
      settings: {
        general: {
          linkTooltips: false,
          linkMenu: false,
          mediaGallery: false,
          diagramActions: false,
          sessionDrag: false,
        },
      },
    },
  })

  const tab = page.locator("[data-titlebar-tab-link]").filter({ hasText: "WebPreferences" })
  const site = page.getByRole("link", { name: "Review site" })
  await site.hover()
  await expect(page.locator('[data-component="web-link-tooltip"]')).toHaveCount(0)
  await expect(tab.locator("[data-session-drag-handle]")).toHaveCount(0)
  await site.click({ button: "right" })
  await expect(page.getByRole("menuitem", { name: "Copy link", exact: true })).toHaveCount(0)
  await page.keyboard.press("Escape")
  const diagram = page.locator('[data-component="markdown-mermaid"] > svg')
  const diagramMenu = page.getByRole("menu", { name: "Diagram actions" })
  await expect(diagram).toContainText("Client")
  await diagram.click({ button: "right" })
  await expect(diagramMenu).toHaveCount(0)
  await page.keyboard.press("Escape")
  const poster = page.getByRole("button", { name: "First poster" })
  await poster.click()
  const preview = page.locator('[data-component="image-preview"]')
  await expect(preview).toHaveAttribute("data-stage", "rest")
  await expect(preview.locator('[data-slot="image-preview-next"]')).toHaveCount(0)
  await preview.getByRole("button", { name: "Close", exact: true }).click()
  await page.goto("/settings")
  const settings = page.getByTestId("settings-screen")
  await settings.getByRole("tab", { name: "Feature preferences" }).click()

  for (const name of [
    "Link address tooltips",
    "Link context menu",
    "Media gallery controls",
    "Mermaid diagram actions",
    "Drag session links",
  ]) {
    const toggle = settings.getByRole("switch", { name, exact: true })
    await expect(toggle).not.toBeChecked()
    await toggle.press("Space")
    await expect(toggle).toBeChecked()
  }

  await page.goto(sessionHref(session.id))
  await expect(tab.locator("[data-session-drag-handle]")).toHaveAttribute("draggable", "true")
  await site.hover()
  await expect(page.locator('[data-component="web-link-tooltip"]')).toHaveText("https://example.org/")
  await site.click({ button: "right" })
  await expect(page.getByRole("menuitem", { name: "Copy link", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(diagram).toContainText("Client")
  await diagram.click({ button: "right" })
  await expect(diagramMenu.getByRole("menuitem", { name: "Save image" })).toBeVisible()
  await page.keyboard.press("Escape")
  await poster.click()
  await expect(preview.locator('[data-slot="image-preview-next"]')).toBeVisible()
})
