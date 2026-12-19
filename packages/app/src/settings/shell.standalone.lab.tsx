import type { UsageLimitsInfo } from "@opencode/client/promise"
import { SettingsPage } from "@opencode/plugin/gui"
import { createMemoryHistory, MemoryRouter, Route, useLocation } from "@solidjs/router"
import { DialogLabRuntime, LAB_LOCKED_SERVER, LAB_SERVER } from "@/lab/dialog-runtime"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { onCleanup, onMount, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { usePluginHost } from "@/runtime/plugin/host"
import { useSettings } from "@/settings/model"
import { SettingsScreen } from "@/settings/shell"
import { SettingsSurfaceProvider, type SettingsRootTab } from "@/settings/surface"
import { LayoutProvider } from "@/shell/state/layout"

// A Go subscription signed in to OpenCode Go, its windows resetting in 2 hours, 4 days and 18 days.
const goIntegration = {
  id: "opencode-go",
  name: "OpenCode Go",
  methods: [{ type: "oauth" as const, id: "go", label: "Sign in with OpenCode" }],
  connections: [{ type: "credential" as const, id: "cred_go", method: "oauth" as const, label: "Personal" }],
}

const goUsage = (percents: [number, number, number], limited = false): UsageLimitsInfo => {
  const now = Date.now()

  const window = (percent: number, hours: number) => ({
    percent,
    limited: limited && percent >= 100,
    resetsAt: now + hours * 3_600_000,
  })

  return {
    workspace: { id: "wrk_lab", name: "Personal", usageURL: "https://opencode.ai/workspace/wrk_lab/usage" },
    go: { rolling: window(percents[0], 2), weekly: window(percents[1], 96), monthly: window(percents[2], 432) },
    budgets: [],
  }
}

function SettingsLab(props: {
  tab: SettingsRootTab
  subtab?: string
  locked?: boolean
  usage?: UsageLimitsInfo
  updates?: boolean
}) {
  const history = createMemoryHistory()

  const query = new URLSearchParams({ tab: props.tab })

  if (props.subtab) query.set("subtab", props.subtab)

  if (props.locked) query.set("server", ServerConnection.key(LAB_LOCKED_SERVER))
  history.set({ value: `/settings?${query}`, replace: true, scroll: false })

  return (
    <DialogLabRuntime
      servers={props.locked ? [LAB_SERVER, LAB_LOCKED_SERVER] : undefined}
      integrations={props.usage ? [goIntegration] : undefined}
      usageLimits={props.usage}
    >
      <div class="h-full min-h-[640px] w-full overflow-hidden bg-v2-background-bg-base">
        <MemoryRouter
          history={history}
          root={(rootProps) => (
            <LayoutProvider open={() => undefined}>
              <SettingsSurfaceProvider>{rootProps.children}</SettingsSurfaceProvider>
            </LayoutProvider>
          )}
        >
          <Route
            path="*all"
            component={() => {
              const settings = useSettings()
              onMount(() => {
                if (props.tab === "roles") settings.general.setModelRoles(true)
              })

              return (
                <>
                  <Show when={props.updates}>
                    <SettingsLabUpdates />
                  </Show>
                  <SettingsScreen />
                </>
              )
            }}
          />
        </MemoryRouter>
      </div>
    </DialogLabRuntime>
  )
}

function SettingsLabUpdates() {
  const language = useLanguage()
  const servers = useServers()
  const settings = useSettings()
  const location = useLocation()
  const host = usePluginHost()
  const contributions = new Set<() => void>()

  const removePages = () => {
    contributions.forEach((remove) => remove())
    contributions.clear()
  }

  onCleanup(removePages)

  return (
    <div class="flex flex-wrap items-center gap-2 p-2" role="group" aria-label="Lab updates">
      <button onClick={() => language.setLocale("ko")}>Korean</button>
      <button onClick={() => language.setLocale("en")}>English</button>
      <button onClick={() => servers.add(LAB_LOCKED_SERVER)}>Add server</button>
      <button onClick={() => servers.remove(ServerConnection.key(LAB_LOCKED_SERVER))}>Remove server</button>
      <button onClick={() => settings.general.setModelRoles(!settings.general.modelRoles())}>Toggle roles</button>
      <button
        onClick={() => {
          const context = host.context("debug")

          if (!context) throw new Error("The Lab debug plugin has not started")
          contributions.add(
            context.add(SettingsPage, {
              id: "lab-extension",
              title: "Lab extension",
              render: () => <div>Lab extension settings</div>,
            }),
          )
        }}
      >
        Add extension
      </button>
      <button onClick={removePages}>Remove extension</button>
      <output aria-label="Settings URL">{location.pathname + location.search}</output>
    </div>
  )
}

export default {
  title: "App/Dialogs/Settings",
  id: "app-dialog-settings",
  parameters: {
    layout: "fullscreen",
  },
}

export const Preferences = {
  render: () => <SettingsLab tab="general" />,
}

export const Providers = {
  render: () => <SettingsLab tab="providers" />,
}

export const Models = {
  render: () => <SettingsLab tab="models" />,
}

export const Roles = {
  render: () => <SettingsLab tab="roles" />,
}

export const Plugins = {
  render: () => <SettingsLab tab="extensions" subtab="plugins" />,
}

export const UnavailableServer = { render: () => <SettingsLab tab="providers" locked /> }

/** The Go allowance on the connected OpenCode Go row. */
export const ProvidersGoUsage = {
  render: () => <SettingsLab tab="providers" usage={goUsage([35, 62, 41])} />,
}

export const ProvidersGoLimited = {
  render: () => <SettingsLab tab="providers" usage={goUsage([100, 78, 52], true)} />,
}

/** A Go connection whose workspace reports no allowance leaves the row unchanged. */
export const ProvidersGoNoAllowance = {
  render: () => <SettingsLab tab="providers" usage={{ ...goUsage([35, 62, 41]), go: undefined }} />,
}

export const ProvidersUpdates = {
  render: () => <SettingsLab tab="providers" usage={goUsage([35, 62, 41])} updates />,
}
