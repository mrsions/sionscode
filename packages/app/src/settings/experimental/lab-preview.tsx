import type { ConfigFlag } from "@opencode/schema/config/flag"
import { DiffChanges } from "@opencode/ui/diff-changes"
import { Icon } from "@opencode/ui/icon"
import type { IconName } from "@opencode/ui/icons/catalog"
import { For, Show, type JSX } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { withBasePath } from "@/runtime/platform/base-path"
import { WEB_APP_ICONS, webAppIconAssets } from "@/runtime/platform/web-app-icons"
import type { WebInteraction } from "@/settings/web-interactions"

type Sketch = (on: boolean, t: ReturnType<typeof useLanguage>["t"]) => JSX.Element

function Line(props: { icon?: IconName; accent?: boolean; children: JSX.Element }) {
  return (
    <div class="lab-line" data-accent={props.accent ? "" : undefined}>
      <Show when={props.icon}>{(icon) => <Icon name={icon()} size="small" />}</Show>
      {props.children}
    </div>
  )
}

function Landscape() {
  return (
    <svg class="lab-landscape" viewBox="0 0 80 44" fill="currentColor">
      <rect width="80" height="44" opacity=".12" />
      <circle cx="58" cy="13" r="6" opacity=".75" />
      <path d="M0 35 25 10 59 44H0Z" opacity=".42" />
      <path d="M16 44 43 19 60 34 70 24 80 33V44Z" opacity=".84" />
    </svg>
  )
}

function Sessions(props: { grouped?: boolean; selected?: boolean }) {
  const { t } = useLanguage()

  return (
    <>
      <Show when={props.grouped}>
        <Line icon="folder" accent>
          <bdi dir="ltr">web</bdi>
          <Icon name="chevron-down" size="small" />
        </Line>
      </Show>
      <div class="lab-sessions" data-grouped={props.grouped ? "" : undefined}>
        <Line icon="prompt" accent={props.selected !== undefined}>
          {t("settings.experimental.preview.login")}
        </Line>
        <Line icon="prompt" accent={props.selected}>
          {t("settings.experimental.preview.search")}
        </Line>
      </div>
    </>
  )
}

// For server operations, draw the steps rather than inventing a browser control.
type Step = { icon: IconName } | { code: string }

const icon = (icon: IconName) => ({ icon })

function flow(off: Step[], on: Step[]): Sketch {
  return (enabled) => (
    <div class="lab-flow">
      <For each={enabled ? on : off}>
        {(step, index) => (
          <>
            <Show when={index() > 0}>
              <Icon name="arrow-right" size="small" />
            </Show>
            <span>{"icon" in step ? <Icon name={step.icon} /> : <code dir="ltr">{step.code}</code>}</span>
          </>
        )}
      </For>
    </div>
  )
}

// These are inert illustrations. Neither side reads real sessions or starts the feature it depicts.
const sketches = {
  newNavigation: (on, t) => (
    <div class="lab-menu">
      <Line icon="sidebar">{t(on ? "navigation.page.title" : "settings.tab.experimental")}</Line>
      {on ? (
        <Line accent>
          <Icon name="layout-left" size="small" />
          {t("navigation.setting.mode.tabs")}
          <Icon name="bullet-list" size="small" />
          {t("navigation.setting.mode.sessions")}
        </Line>
      ) : (
        <Line icon="sessions-stack">{t("settings.experimental.row.tabGroups.title")}</Line>
      )}
    </div>
  ),
  tabGroups: (on) => (
    <div class="lab-menu">
      <Sessions grouped={on} />
    </div>
  ),
  sidebarOrganize: (on, t) => (
    <div class="lab-menu">
      {on && (
        <Line icon="sliders" accent>
          {t("sidebar.view.options")}
        </Line>
      )}
      <Sessions />
    </div>
  ),
  closeAllSideTabs: (on, t) => (
    <div class="lab-menu">
      <Line icon="close">{t("common.closeTab")}</Line>
      <Line>{t("session.tab.closeOthers")}</Line>
      {on && <Line accent>{t("session.tab.closeAll")}</Line>}
    </div>
  ),
  newTimeline: (on, t) => (
    <div class="lab-stack">
      {on ? (
        <>
          <Line icon="chevron-right" accent>
            {t("ui.timeline.activity.workedUnknown")}
          </Line>
          <span class="lab-rule" />
          <Line icon="circle-check">{t("sidebar.inbox.status.done")}</Line>
        </>
      ) : (
        <>
          <Line icon="file-document">
            <code dir="ltr">main.ts</code>
          </Line>
          <Line icon="edit">
            <code dir="ltr">main.ts</code>
          </Line>
          <Line icon="terminal">
            <code dir="ltr">bun test</code>
          </Line>
        </>
      )}
    </div>
  ),
  newCodeModeTimeline: (on) => (
    <div class="lab-stack">
      {on ? (
        <>
          <Line icon="file-document" accent>
            <code dir="ltr">read main.ts</code>
          </Line>
          <Line icon="terminal" accent>
            <code dir="ltr">bun test</code>
          </Line>
        </>
      ) : (
        <Line icon="code">
          <code dir="ltr">execute</code>
          <Icon name="chevron-down" size="small" />
        </Line>
      )}
    </div>
  ),
  questionComposer: (on, t) => (
    <div class="lab-stack">
      <Line>
        {on ? <kbd>1</kbd> : <span class="lab-radio" />}
        {t("theme.scheme.light")}
      </Line>
      <Line>
        {on ? <kbd>2</kbd> : <span class="lab-radio" />}
        {t("theme.scheme.dark")}
      </Line>
      {on ? (
        <div class="lab-input">
          {t("ui.question.custom.placeholder")}
          <Icon name="arrow-up" size="small" />
        </div>
      ) : (
        <Line>
          <span class="lab-radio" />
          {t("ui.question.custom.answerPlaceholder")}
        </Line>
      )}
    </div>
  ),
  modelPresets: (on, t) => (
    <div class="lab-menu">
      <Line icon={on ? "star-filled" : "models"} accent={on}>
        {t(on ? "model.presets.view.presets" : "model.presets.all")}
      </Line>
      <Line>
        <bdi>{t("settings.experimental.preview.model")}</bdi>
        {on && <Icon name="sliders" size="small" />}
      </Line>
      {on && (
        <Line icon="bolt" accent>
          {t("model.speed.fast")}
        </Line>
      )}
    </div>
  ),
  providerVisibility: (on, t) => (
    <div class="lab-menu">
      <Line icon={on ? "check" : "providers"}>
        <bdi>Anthropic</bdi>
      </Line>
      <Line icon={on ? "circle-ban-sign" : "providers"}>
        <bdi>OpenAI</bdi>
      </Line>
      <Line icon="models">{t("settings.experimental.preview.model")}</Line>
    </div>
  ),
  modelRoles: (on, t) => (
    <div class="lab-menu">
      <Line icon={on ? "branch" : "models"} accent={on}>
        {t(on ? "settings.roles.title" : "settings.models.title")}
      </Line>
      <Line>
        {t("settings.models.titleModel.title")}
        <Icon name="chevron-down" size="small" />
      </Line>
      {on && (
        <Line accent>
          {t("settings.roles.subagent.explore.title")}
          <Icon name="chevron-down" size="small" />
        </Line>
      )}
    </div>
  ),
  transcriptMedia: (on) => (
    <div class="lab-stack">
      <Line icon="photo">
        <code dir="ltr">lake.png</code>
      </Line>
      {on && <Landscape />}
    </div>
  ),
  profiles: (on) => (
    <div class="lab-devices">
      <span class="lab-display">
        <span />
        <span />
        <span />
      </span>
      <Icon name={on ? "link" : "minus"} />
      <span class="lab-phone" data-shared={on ? "" : undefined}>
        <span />
        <span />
        <span />
      </span>
    </div>
  ),
  linkTooltips: (on, t) => (
    <>
      {on && (
        <span class="lab-tooltip" dir="ltr">
          https://example.org
        </span>
      )}
      <Line icon="link">
        <u>{t("settings.experimental.preview.guide")}</u>
      </Line>
    </>
  ),
  linkMenu: (on, t) => (
    <div class="lab-menu">
      <Line icon="link">{t("ui.textField.copyLink")}</Line>
      {on && (
        <Line icon="copy" accent>
          {t("webLink.copyText")}
        </Line>
      )}
      {on && <Line icon="download">{t("webLink.saveAs")}</Line>}
    </div>
  ),
  mediaGallery: (on) => (
    <div class="lab-gallery">
      {on && <Icon name="chevron-left" />}
      <Landscape />
      {on && <Icon name="chevron-right" />}
      {on && (
        <span>
          <Icon name="outline-magnifier-plus" size="small" />
        </span>
      )}
    </div>
  ),
  diagramActions: (on, t) => (
    <div class="lab-menu">
      {on ? (
        <>
          <Line icon="copy">{t("ui.diagramPreview.copyText")}</Line>
          <Line icon="download">{t("ui.diagramPreview.saveImage")}</Line>
        </>
      ) : (
        <Landscape />
      )}
    </div>
  ),
  sessionDrag: (on, t) => (
    <div class="lab-stack">
      <Line icon={on ? "handle" : "prompt"}>{t("settings.experimental.preview.login")}</Line>
      <div class="lab-input">
        {on ? (
          <Line icon="link" accent>
            {t("settings.experimental.preview.login")}
          </Line>
        ) : (
          <span class="lab-caret" />
        )}
        <Icon name="arrow-up" size="small" />
      </div>
    </div>
  ),
  mobileFind: (on) => (
    <Line icon="folder">
      <bdi dir="ltr">web</bdi>
      {on && <Icon name="magnifying-glass" size="small" />}
    </Line>
  ),
  mobileFileSearch: (on, t) => (
    <Line icon="folder">
      <bdi dir="ltr">web</bdi>
      {on && <Icon name="file-document" size="small" />}
      {on && t("command.file.open")}
    </Line>
  ),
  mobileFileRecovery: (on, t) => (
    <Line icon="file-document">
      <bdi dir="ltr">README.md</bdi>
      {on && t("common.retry")}
      {on && <Icon name="magnifying-glass" size="small" />}
    </Line>
  ),
  documentExport: (on) => (
    <Line icon="file-document">
      <bdi dir="ltr">README.md</bdi>
      {on && <bdi dir="ltr">→ PDF / HTML</bdi>}
    </Line>
  ),
  mobilePaletteActions: (on, t) => (
    <Line icon="magnifying-glass">
      <bdi dir="ltr">README</bdi>
      {on && <Icon name="close" size="small" />}
      {on && t("common.cancel")}
    </Line>
  ),
  terminalTheme: (on, t) => (
    <Line icon="terminal" accent={on}>
      {t(on ? "settings.appearance.terminalTheme.black" : "settings.appearance.terminalTheme.app")}
    </Line>
  ),
  sessionFolder: (on, t) => (
    <div class="lab-menu">
      <Line>{t("common.open")}</Line>
      {on && (
        <Line icon="folder" accent>
          {t("project.settings.folder.open")}
        </Line>
      )}
      <Line>{t("session.copy")}</Line>
    </div>
  ),
  sessionMove: (on, t) => (
    <div class="lab-menu">
      <Line icon="prompt">{t("settings.experimental.preview.login")}</Line>
      {on && (
        <Line icon="folder" accent>
          {t("session.move.project")}
        </Line>
      )}
      <Line>{t("common.archive")}</Line>
    </div>
  ),
  webAppIcons: (on) => (
    <div class="lab-icons">
      <For each={on ? WEB_APP_ICONS : WEB_APP_ICONS.slice(0, 1)}>
        {(icon) => (
          <img
            alt=""
            draggable={false}
            src={withBasePath(`/${webAppIconAssets(icon, import.meta.env.VITE_OPENCODE_CHANNEL).favicon}`)}
          />
        )}
      </For>
    </div>
  ),
  sidebar_multi_select: (on) => (
    <div class="lab-menu">
      <Sessions selected={on} />
    </div>
  ),
  model_promotions: (on, t) => (
    <Line icon="models">
      <bdi>{t("settings.experimental.preview.model")}</bdi>
      {on && <strong>{t("model.presets.offer.off", { percent: 25 })}</strong>}
    </Line>
  ),
  nsfw_filter: (on, t) => (
    <Line icon="shield">
      <bdi>{t("settings.experimental.preview.model")}</bdi>
      <strong>{on ? "***" : t("settings.experimental.preview.nsfw_filter.term")}</strong>
    </Line>
  ),
  model_masking: (on, t) => (
    <Line icon="lock">
      <bdi>{t("settings.experimental.preview.model")}</bdi>
      <strong dir="ltr">{on ? "https://test.example" : "https://private.example"}</strong>
    </Line>
  ),
  model_fallback: (on, t) => (
    <Line icon="models">
      <bdi>{t("settings.experimental.preview.model")}</bdi>
      {on && <strong>→ {t("settings.experimental.preview.fastModel")}</strong>}
    </Line>
  ),
  astra_bili_delta: flow([icon("sessions-stack"), icon("server")], [icon("prompt"), icon("server")]),
  persistent_reasoning: (on, t) => (
    <Line icon="models">
      <bdi>GPT-6.3 Astra</bdi>
      {on && <strong>∞ {t("settings.configuration.key.experimental.persistent_reasoning")}</strong>}
    </Line>
  ),
  model_speeds: (on, t) => (
    <div class="lab-menu">
      <Line icon="models">
        <bdi>{t("settings.experimental.preview.model")}</bdi>
      </Line>
      {on ? (
        <Line icon="bolt" accent>
          {t("model.speed.fast")}
          <Icon name="chevron-down" size="small" />
        </Line>
      ) : (
        <Line icon="models">
          <bdi>{t("settings.experimental.preview.fastModel")}</bdi>
        </Line>
      )}
    </div>
  ),
  go_notices: (on, t) => (
    <div class="lab-stack">
      <Line icon="warning">{t("settings.experimental.preview.limit")}</Line>
      {on && (
        <Line icon="credit-card" accent>
          {t("session.goAction.pay")}
        </Line>
      )}
    </div>
  ),
  shell_noninteractive: flow([icon("terminal"), icon("clock")], [icon("terminal"), icon("check")]),
  service_update_prompt: flow([icon("server"), icon("clock")], [icon("server"), icon("check")]),
  restart_after_update: flow([icon("server"), icon("clock")], [icon("server"), icon("check")]),
  service_watchdog: flow([icon("server"), icon("clock")], [icon("server"), icon("check")]),
  web_settings: (on, t) => (
    <div class="lab-menu">
      <Line icon="flask">{t("settings.tab.experimental")}</Line>
      {on && (
        <Line icon="settings-gear" accent>
          {t("settings.configuration.title")}
        </Line>
      )}
    </div>
  ),
  env_secrets: (on, t) => (
    <div class="lab-menu">
      <Line icon="server">{t("settings.experimental.scope.server")}</Line>
      {on && (
        <Line icon="lock" accent>
          {t("settings.tab.secrets")}
        </Line>
      )}
    </div>
  ),
  litellm: (on) => (
    <div class="lab-menu">
      <Line icon="providers">
        <code dir="ltr">/connect</code>
      </Line>
      {on && (
        <Line icon="plus" accent>
          <bdi>LiteLLM</bdi>
        </Line>
      )}
    </div>
  ),
  machines: flow([icon("server"), { code: "/src" }], [icon("server"), { code: "gpu:/src" }]),
  browser_stream_tunnel: flow([icon("monitor"), { code: "RPC × n" }], [icon("monitor"), { code: "WebSocket" }]),
  codex2scode: flow([{ code: "Codex" }], [{ code: "Codex" }, { code: "scode" }, { code: "Codex" }]),
  execution_proxy: flow([icon("terminal"), icon("models")], [icon("terminal"), icon("server"), icon("models")]),
  full_codemode: (on) => (
    <div class="lab-menu">
      <Line icon="code">
        <code dir="ltr">execute</code>
      </Line>
      {on && (
        <Line icon="file-document">
          <code dir="ltr">main.ts</code>
          <DiffChanges changes={{ additions: 3, deletions: 1 }} />
        </Line>
      )}
    </div>
  ),
  codemode_repl: flow([{ code: "x = 3" }, { code: "x ?" }], [{ code: "x = 3" }, { code: "x + 1 = 4" }]),
  codemode_agents: flow([icon("code"), icon("mcp")], [icon("code"), icon("fork"), icon("models")]),
  opencode_api: flow([icon("code"), icon("circle-ban-sign")], [icon("code"), { code: "/api" }, icon("server")]),
  todo: flow([icon("prompt"), icon("outline-text")], [icon("prompt"), icon("checklist")]),
  console_watches: flow([icon("github"), icon("clock")], [icon("github"), icon("notifications"), icon("prompt")]),
  mcp_apps: flow([icon("mcp"), icon("outline-text")], [icon("mcp"), icon("window-cursor")]),
  workspace_temp: flow([icon("folder")], [icon("folder"), icon("folder")]),
  session_temp_cleanup: flow([icon("folder")], [icon("folder"), icon("file-document"), icon("check")]),
  archive_temp_compaction: flow([icon("folder")], [icon("folder"), icon("file-document"), icon("check")]),
  close_worktree: flow([icon("folder")], [icon("folder"), icon("file-document"), icon("check")]),
  marketplace: flow([icon("extensions")], [icon("magnifying-glass"), icon("extensions"), icon("check")]),
  catalog_discovery: flow([icon("brain"), icon("mcp")], [icon("brain"), icon("magnifying-glass"), icon("mcp")]),
  artifacts: flow([icon("code"), icon("file-document")], [icon("code"), icon("cube"), icon("share")]),
  media_blob: flow([icon("photo"), icon("copy"), icon("photo")], [icon("photo"), icon("link"), icon("server")]),
  rich_media: flow([icon("terminal"), icon("file-document")], [icon("terminal"), icon("outline-video")]),
  compaction_jobs: flow([icon("prompt"), icon("outline-text")], [icon("prompt"), icon("checklist"), icon("fork")]),
  home_memory: flow([icon("prompt"), icon("folder")], [icon("prompt"), icon("folder"), icon("prompt")]),
  sqlite_fts: flow([icon("prompt"), icon("clock")], [icon("magnifying-glass"), icon("sessions-stack")]),
  action_memory: flow(
    [icon("prompt"), icon("prompt"), icon("prompt")],
    [icon("checklist"), icon("link"), icon("prompt")],
  ),
  hierarchical_action_memory: flow([icon("checklist"), icon("brain")], [icon("brain"), icon("brain")]),
  cache_aware_compaction: flow([icon("models"), icon("brain")], [icon("clock"), icon("models"), icon("brain")]),
  hcm_v2: flow([icon("prompt"), icon("brain")], [icon("checklist"), icon("brain")]),
  todo_memory: flow([icon("prompt"), icon("brain")], [icon("checklist"), icon("brain")]),
  profile_import: flow(
    [icon("file-document"), icon("circle-ban-sign")],
    [icon("file-document"), { code: "import" }, icon("prompt")],
  ),
  project_overlay: flow([icon("globe"), icon("folder")], [icon("globe"), icon("folder"), icon("sliders")]),
  identities: flow([icon("key"), icon("server")], [icon("shield-lock"), icon("key"), icon("server")]),
} satisfies Record<Exclude<ConfigFlag.Key, "native_paths"> | WebInteraction, Sketch> & Record<string, Sketch>

export type LabExample = keyof typeof sketches

export function LabPreview(props: { example: LabExample; checked: boolean }) {
  const { t } = useLanguage()
  const sketch = sketches[props.example]

  const label = (on: boolean) => {
    if (props.example === "sidebarOrganize")
      return t(on ? "settings.experimental.sidebarOrganize.customize" : "settings.experimental.sidebarOrganize.list")

    return t(on ? "settings.configuration.on" : "settings.configuration.off")
  }

  return (
    <div class="lab-preview" role="list" aria-label={t("settings.experimental.preview.label")}>
      <For each={[false, true]}>
        {(on) => (
          <div class="lab-example" role="listitem" aria-current={props.checked === on ? "true" : undefined}>
            <div class="lab-state">
              <span>{label(on)}</span>
              <Show when={props.checked === on}>
                <span class="lab-current">
                  <Icon name="check" size="small" />
                  {t("settings.experimental.preview.current")}
                </span>
              </Show>
            </div>
            <div class="lab-scene" aria-hidden="true">
              {sketch(on, t)}
            </div>
            <div class="lab-caption">{t(`settings.experimental.preview.${props.example}.${on ? "on" : "off"}`)}</div>
          </div>
        )}
      </For>
    </div>
  )
}
