import { InteractiveCompaction } from "./interactive-compaction"
import { For, Show, type Component } from "solid-js"
import type { ServerSDK } from "@/runtime/server/client"
import { Button } from "@opencode/ui/button"
import { useSettingsSurface } from "../surface"
import { LabGroups } from "./server-labs"
import { Switch } from "@opencode/ui/switch"
import { Select } from "@opencode/ui/select"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { useNativePathsSupported } from "@/runtime/platform/native-paths"
import { useSettings } from "@/settings/model"
import { settingsScroller } from "@/settings/scroller"
import { conversationInteractions, webInteractions } from "@/settings/web-interactions"
import { useWebSettingsProfiles } from "@/settings/profiles/state"
import { FeedbackHeader } from "./feature-vote"
import { LabRow, LabSwitch } from "./lab-row"
import { Schema } from "effect"
import { Persistence } from "@/runtime/persistence/schema"
import { Persist, persisted } from "@/runtime/persistence/storage"
import { EMPTY_NAVIGATION_GROUPS, type SeedInput } from "@/shell/navigation/model"
import { NavigationGroupsSchema } from "@/shell/navigation/groups"
import { migratePins, migrateTabGroups } from "@/shell/navigation/migrate"
import { seedNavigation } from "@/shell/navigation/seed"
import { firstEnable } from "./first-enable"
import { createMcpAppsController } from "./mcp-apps"
import { EMPTY_PINS, PinsStateSchema } from "@/shell/tabs/pins"
import { useTabs } from "@/shell/tabs/tabs"
import { DEFAULT_TAB_GROUPS_STATE, TabGroupsStateSchema } from "@/shell/titlebar/tab-groups"
import { createCustomizedSubagents } from "@/shell/titlebar/sidebar-customized"
import "@/settings/settings.css"

export const experimentalSettingsAvailable = true

const RecentPinsSchema = Persistence.struct({ pins: Persistence.array(Schema.String) })

function centerY(element: Element) {
  const rect = element.getBoundingClientRect()

  return rect.top + rect.height / 2
}

// Every row above the reader changes height at once. Keep the feature in the middle of the page in view.
function anchorLab(header: HTMLElement | undefined) {
  const panel = header?.closest<HTMLElement>(".settings-panel")

  if (!panel) return
  const scroller = settingsScroller(panel)

  if (!scroller.scrollTop) return
  const middle = centerY(scroller)
  const rows = panel.querySelectorAll('[data-component="settings-row"]')
  const row = Array.from(rows).find((item) => item.getBoundingClientRect().bottom > middle)

  if (!row) return
  const before = centerY(row)

  queueMicrotask(() => {
    if (row.isConnected) scroller.scrollBy({ top: centerY(row) - before, behavior: "instant" })
  })
}

/**
 * The first enable's store moves: this window's manual tab groups, the pin folders and Recent's pins into
 * `navigation.groups` and `navigation.pins`. The folders stay; the Consolidated prototype still reads them.
 */
function createNavigationMigration() {
  const tabs = useTabs()

  const [tabGroups, , , tabGroupsReady] = persisted(
    Persist.window("tabs.groups"),
    TabGroupsStateSchema,
    DEFAULT_TAB_GROUPS_STATE,
  )

  const [recent, , , recentReady] = persisted(Persist.global("sidebar.recent"), RecentPinsSchema, { pins: [] })

  const [pins, setPins, , pinsReady] = persisted(
    { ...Persist.global("navigation.pins"), sync: true },
    PinsStateSchema,
    EMPTY_PINS,
  )

  const [groups, setGroups, , groupsReady] = persisted(
    { ...Persist.global("navigation.groups"), sync: true },
    NavigationGroupsSchema,
    EMPTY_NAVIGATION_GROUPS,
  )

  return {
    /** Writing before a store has loaded would replace what it holds, so `run` only after all of these are ready. */
    stores: [tabs.ready, tabGroupsReady, recentReady, pinsReady, groupsReady],
    run: () => {
      const currentPins = { items: pins.items, collapsed: pins.collapsed }

      const currentGroups = { groups: groups.groups, membership: groups.membership, order: groups.order }

      const moved = migratePins(recent.pins, currentPins, migrateTabGroups(tabGroups, tabs.store, currentGroups))

      if (moved.pins !== currentPins) setPins(moved.pins)

      if (moved.groups !== currentGroups) setGroups(moved.groups)
    },
  }
}

export const SettingsExperimental: Component<{ sdk?: ServerSDK; recommended?: boolean; configuration?: boolean }> = (
  props,
) => {
  const language = useLanguage()
  const settings = useSettings()
  const surface = useSettingsSurface()
  const profiles = useWebSettingsProfiles()
  const platform = usePlatform()
  const nativePaths = useNativePathsSupported()
  const mcpApps = createMcpAppsController()
  let header: HTMLDivElement | undefined

  const customizedSubagents = createCustomizedSubagents()

  const migration = createNavigationMigration()

  // The first enable migrates, then seeds from the current layout, read before the switch hides it. Once seeded it
  // never runs again.
  const setNewNavigation = (enabled: boolean) => {
    if (!enabled || settings.navigation.get().seeded) return settings.navigation.set({ enabled })

    const layout = {
      tabLayout: settings.appearance.tabLayout(),
      sidebarOrganize: settings.general.sidebarOrganize(),
      tabGroups: settings.general.tabGroups(),
      prototypeNavigation: settings.appearance.navigation(),
      prototypeGrouping: settings.appearance.tabGrouping(),
      customizeSubagents: customizedSubagents(),
    } satisfies Omit<SeedInput, "current">

    void firstEnable({
      stores: migration.stores,
      enable: () => settings.navigation.set({ enabled: true }),
      pending: () => settings.navigation.get().enabled && !settings.navigation.get().seeded,
      migrate: migration.run,
      seed: () => settings.navigation.set(seedNavigation({ ...layout, current: settings.navigation.get() })),
    })
  }

  return (
    <>
      <div ref={header} class="settings-tab-header">
        <div class="settings-tab-header-row settings-lab-header">
          <h2 class="settings-tab-title">
            {language.t(props.recommended ? "settings.features.title" : "settings.tab.experimental")}
          </h2>
          <Show when={!props.recommended}>
            <Button size="small" variant="neutral" onClick={() => surface.select("features")}>
              {language.t("settings.features.title")}
            </Button>
          </Show>
          <Show when={props.recommended && platform.platform === "web"}>
            <div class="settings-lab-options">
              <Switch
                data-action="settings-lab-previews"
                checked={settings.general.showLabPreviews()}
                onChange={(value) => {
                  anchorLab(header)
                  settings.general.setShowLabPreviews(value)
                }}
              >
                {language.t("settings.experimental.showPreviews")}
              </Switch>
              <Switch
                data-action="settings-lab-origins"
                checked={settings.general.showLabOrigins()}
                onChange={settings.general.setShowLabOrigins}
              >
                {language.t("settings.experimental.showOrigins")}
              </Switch>
            </div>
          </Show>
        </div>
        <p class="mt-1 text-11-regular text-v2-text-text-muted">
          {language.t(props.recommended ? "settings.features.description" : "settings.experimental.description")}
        </p>
      </div>

      <div class="settings-tab-body">
        <FeedbackHeader labs={!props.recommended} />
        <LabGroups
          recommended={props.recommended}
          sdk={props.sdk}
          controls={{
            navigation: (
              <>
                <Show when={!props.recommended && settings.general.newNavigationAvailable}>
                  <LabSwitch
                    origin="opencode"
                    title={language.t("navigation.experiment.title")}
                    description={language.t("navigation.experiment.description")}
                    example="newNavigation"
                    action="settings-new-navigation"
                    checked={settings.general.newNavigation()}
                    onChange={setNewNavigation}
                  />
                </Show>
                <Show when={!settings.general.newNavigation()}>
                  <Show when={props.recommended}>
                    <LabSwitch
                      origin="opencode"
                      title={language.t("settings.experimental.row.tabGroups.title")}
                      description={language.t("settings.experimental.row.tabGroups.description")}
                      example="tabGroups"
                      action="settings-tab-groups"
                      checked={settings.general.tabGroups()}
                      onChange={settings.general.setTabGroups}
                    />
                  </Show>
                  <Show when={!props.recommended}>
                    <LabRow
                      origin="opencode"
                      title={language.t("settings.experimental.row.sidebarOrganize.title")}
                      description={language.t("settings.experimental.row.sidebarOrganize.description")}
                      example="sidebarOrganize"
                      action="settings-sidebar-organize"
                      checked={settings.general.sidebarOrganize() === "customize"}
                    >
                      <Select
                        data-action="settings-sidebar-organize"
                        options={settings.general.sidebarOrganizeOptions}
                        current={settings.general.sidebarOrganize()}
                        label={(mode) => language.t(`settings.experimental.sidebarOrganize.${mode}`)}
                        onSelect={(mode) => mode && settings.general.setSidebarOrganize(mode)}
                        placement="bottom-end"
                        gutter={6}
                      />
                    </LabRow>
                  </Show>
                </Show>
                <Show when={props.recommended}>
                  <LabSwitch
                    origin="sionscode"
                    title={language.t("settings.experimental.row.closeAllSideTabs.title")}
                    description={language.t("settings.experimental.row.closeAllSideTabs.description")}
                    example="closeAllSideTabs"
                    action="settings-close-all-side-tabs"
                    checked={settings.general.closeAllSideTabs()}
                    onChange={settings.general.setCloseAllSideTabs}
                  />
                </Show>
              </>
            ),
            conversation: !props.recommended ? (
              <>
                <Show when={platform.platform === "web"}>
                  <For each={conversationInteractions.filter((key) => key !== "sessionFolder" || nativePaths())}>
                    {(key) => (
                      <LabSwitch
                        origin="sionscode"
                        title={language.t(`webInteraction.${key}.title`)}
                        description={language.t(`webInteraction.${key}.description`)}
                        example={key}
                        action={`settings-web-${key}`}
                        checked={settings.general.webInteraction(key)}
                        onChange={(value) => settings.general.setWebInteraction(key, value)}
                      />
                    )}
                  </For>
                </Show>
                <LabSwitch
                  origin="opencode"
                  title={language.t("settings.experimental.row.newTimeline.title")}
                  description={language.t("settings.experimental.row.newTimeline.description")}
                  nested="parent"
                  example="newTimeline"
                  action="settings-new-timeline"
                  checked={settings.general.newTimeline()}
                  onChange={settings.general.setNewTimeline}
                />
                <LabSwitch
                  origin="opencode"
                  title={language.t("settings.experimental.row.newCodeModeTimeline.title")}
                  description={language.t("settings.experimental.row.newCodeModeTimeline.description")}
                  nested="child"
                  disabled={!settings.general.newTimeline()}
                  example="newCodeModeTimeline"
                  action="settings-new-code-mode-timeline"
                  checked={settings.general.newTimeline() && settings.general.newCodeModeTimeline()}
                  onChange={settings.general.setNewCodeModeTimeline}
                />
              </>
            ) : (
              <>
                <LabSwitch
                  origin="opencode"
                  title={language.t("settings.experimental.row.questionComposer.title")}
                  description={language.t("settings.experimental.row.questionComposer.description")}
                  example="questionComposer"
                  action="settings-question-composer"
                  checked={settings.general.questionComposer()}
                  onChange={settings.general.setQuestionComposer}
                />
                <Show when={!props.configuration}>
                  <InteractiveCompaction />
                </Show>
              </>
            ),
            models: props.recommended ? (
              <LabSwitch
                origin="opencode"
                title={language.t("settings.experimental.row.modelPresets.title")}
                description={language.t("settings.experimental.row.modelPresets.description")}
                example="modelPresets"
                action="settings-model-presets"
                checked={settings.general.modelPresets() !== "off"}
                onChange={(checked) => settings.general.setModelPresets(checked ? "group" : "off")}
              />
            ) : (
              <>
                <LabSwitch
                  origin="sionscode"
                  title={language.t("settings.experimental.row.providerVisibility.title")}
                  description={language.t("settings.experimental.row.providerVisibility.description")}
                  example="providerVisibility"
                  action="settings-provider-visibility"
                  checked={settings.general.providerVisibility()}
                  onChange={settings.general.setProviderVisibility}
                />
                <LabSwitch
                  origin="opencode"
                  title={language.t("settings.experimental.row.modelRoles.title")}
                  description={language.t("settings.experimental.row.modelRoles.description")}
                  example="modelRoles"
                  action="settings-model-roles"
                  checked={settings.general.modelRoles()}
                  onChange={settings.general.setModelRoles}
                />
              </>
            ),
            media: props.recommended && (
              <LabSwitch
                origin="opencode"
                title={language.t("settings.experimental.row.transcriptMedia.title")}
                description={language.t("settings.experimental.row.transcriptMedia.description")}
                example="transcriptMedia"
                action="settings-transcript-media"
                checked={settings.general.transcriptMedia()}
                onChange={settings.general.setTranscriptMedia}
              />
            ),
            web: props.recommended && platform.platform === "web" && (
              <>
                <Show when={profiles}>
                  {(profile) => (
                    <LabSwitch
                      origin="sionscode"
                      title={language.t("settings.profiles.title")}
                      description={language.t("settings.profiles.labs.description")}
                      example="profiles"
                      action="settings-web-profiles"
                      checked={profile().enabled()}
                      onChange={profile().setEnabled}
                    />
                  )}
                </Show>
                <For each={webInteractions}>
                  {(key) => (
                    <LabSwitch
                      origin="sionscode"
                      title={language.t(`webInteraction.${key}.title`)}
                      description={language.t(`webInteraction.${key}.description`)}
                      example={key}
                      action={`settings-web-${key}`}
                      checked={settings.general.webInteraction(key)}
                      onChange={(value) => settings.general.setWebInteraction(key, value)}
                    />
                  )}
                </For>
                <LabSwitch
                  origin="sionscode"
                  title={language.t("settings.experimental.row.webAppIcons.title")}
                  description={language.t("settings.experimental.row.webAppIcons.description")}
                  example="webAppIcons"
                  action="settings-web-app-icons-enabled"
                  checked={settings.general.webAppIconsEnabled()}
                  onChange={settings.general.setWebAppIconsEnabled}
                />
              </>
            ),
          }}
          localTools={
            platform.platform === "desktop" &&
            !props.recommended &&
            mcpApps.available() && (
              <LabSwitch
                origin="opencode"
                title={language.t("settings.experimental.row.mcpApps.title")}
                description={language.t("settings.experimental.row.mcpApps.description")}
                example="mcp_apps"
                action="settings-mcp-apps"
                checked={mcpApps.enabled()}
                onChange={mcpApps.set}
              />
            )
          }
        />
      </div>
    </>
  )
}
