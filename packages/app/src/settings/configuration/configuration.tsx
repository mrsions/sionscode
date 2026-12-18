import { useNativePathsSupported } from "@/runtime/platform/native-paths"
import { isConflictError, isInvalidRequestError, type JsonValue } from "@opencode/client/promise"
import { Settings } from "@opencode/schema/settings"
import { useQueryClient } from "@tanstack/solid-query"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Icon } from "@opencode/ui/icon"
import { Loader } from "@opencode/ui/loader"
import { TextField } from "@opencode/ui/text-field"
import { createMemo, createSignal, For, Match, onCleanup, onMount, Show, Switch, untrack, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { DialogSelectModel } from "@/providers/models/select-dialog"
import { useModels } from "@/providers/models/models"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { useServer } from "@/runtime/server/current"
import { LocationProvider } from "@/workspaces/location"
import { SettingsServerDataScope } from "../server-scope"
import { createAgentModelSelection } from "../roles/agent-models"
import { SettingsSearchField } from "../search-field"
import { SettingsSearchEmpty } from "../search-empty"
import { InteractiveCompaction } from "../experimental/interactive-compaction"
import { Schema } from "effect"
import { useSettings } from "../model"
import { useSettingsSurface } from "../surface"
import {
  configurationView,
  transitionConfiguration,
  type ConfigurationEvent,
  type ConfigurationState,
  type SettingsField,
  type SettingsInspection,
} from "./machine"
import { configurationDescription, configurationLabel } from "./labels"
import { configurationCatalog, useServerLabKeys } from "./catalog"
import { configurationDestination } from "./destination"
import { OtherTabSettings } from "./other-tab-settings"
import { CatalogSelection } from "./catalog-selection"
import { McpNotes, McpPins } from "./mcp-tools"
import { RulePreview } from "./rule-preview"
import { ReferenceAlias, ReferenceInputs } from "./reference"
import { WarmingInputs } from "./warming"

type Section = "compaction" | "prompts"

const roleKeys = [
  "compaction.summary.model",
  "compaction.summary.prompt",
  "compaction.summary.update_prompt",
  "compaction.summary.retry_prompt",
  "agents.compaction.model",
  "agents.compaction.system",
  "agents.summary.model",
  "agents.summary.system",
  "agents.title.model",
  "agents.title.system",
  "agents.explore.model",
  "agents.explore.system",
  "catalog.summary_model",
  "catalog.summary_prompt",
  "compaction.action_memory.model",
  "compaction.action_memory.instruction",
  "compaction.gemini.model",
  "compaction.gemini.prompt",
]

type Scope = SettingsInspection["scope"]

export function SettingsConfiguration(props: { section?: Section; directory?: string; headerAction?: JSX.Element }) {
  const language = useLanguage()
  const [personalAvailable, setPersonalAvailable] = createSignal(false)

  const [options, setOptions] = createStore<{ scope: Scope; query: string }>({
    scope: props.directory ? "project" : "global",
    query: "",
  })

  return (
    <>
      <div class="settings-tab-header settings-tab-header--stacked">
        <div class="settings-tab-header-row">
          <div class="flex min-w-0 flex-col gap-1">
            <h2 class="settings-tab-title">{language.t(`settings.${props.section ?? "configuration"}.title`)}</h2>
            <p class="text-11-regular text-v2-text-text-muted">
              {language.t(`settings.${props.section ?? "configuration"}.description`)}
            </p>
          </div>
          <div class="settings-tab-header-actions">{props.headerAction}</div>
        </div>
        <SettingsSearchField
          active
          value={options.query}
          onInput={(text) => setOptions("query", text)}
          placeholder={language.t("settings.configuration.search")}
        />
      </div>
      <div class="settings-tab-body settings-tab-body--sectioned configuration">
        <Show when={props.section === "compaction" && !options.query}>
          <InteractiveCompaction />
        </Show>
        <Show
          when={props.directory}
          fallback={<h3 class="settings-section-title">{language.t("settings.configuration.scope.global")}</h3>}
        >
          <label class="configuration-scope">
            {language.t("settings.configuration.scope")}
            <select
              value={options.scope}
              onChange={(event) =>
                setOptions("scope", event.currentTarget.value === "personal" ? "personal" : "project")
              }
            >
              <option value="project">{language.t("settings.configuration.scope.project")}</option>
              <option value="personal" disabled={!personalAvailable()}>
                {language.t("settings.configuration.scope.personal")}
              </option>
            </select>
          </label>
        </Show>
        <Show when={options.scope} keyed>
          {(scope) => (
            <ConfigurationSource
              section={props.section}
              directory={props.directory}
              scope={scope}
              query={options.query}
              onInspection={(inspection) => setPersonalAvailable(inspection.personalAvailable === true)}
            />
          )}
        </Show>
      </div>
    </>
  )
}

function ConfigurationSource(props: {
  section?: Section
  directory?: string
  scope: Scope
  query: string
  onInspection: (inspection: SettingsInspection) => void
}) {
  const language = useLanguage()
  const sdk = useServerSDK()
  const client = useQueryClient()
  const server = useServer()
  const settings = useSettings()
  const surface = useSettingsSurface()
  const dialog = useDialog()
  const models = useModels()
  const location = props.directory ? { directory: props.directory } : undefined
  const abort = new AbortController()
  const [state, setState] = createSignal<ConfigurationState>({ status: "idle" })
  const view = createMemo(() => configurationView(state()))
  const target = () => view().data?.inspection.target
  const form = () => view().form
  const scope = props.scope

  const switches = useServerLabKeys(() =>
    scope === "global" && view().data?.fields.some((field) => field.access === "flag") ? sdk : undefined,
  )

  const destination = (field: SettingsField) =>
    configurationDestination(scope, field, switches(), surface.hasShellControl(), settings.general.modelRoles())

  const drafts = new Map<string, Extract<ConfigurationEvent, { type: "input" }>>()
  const inputs = new Map<string, HTMLButtonElement>()
  const references = new Map<string, SettingsField>()

  function reference(key: string) {
    const existing = references.get(key)

    if (existing) return existing
    const field: SettingsField = { key, paths: [], access: "edit", control: "reference" }
    references.set(key, field)

    return field
  }

  const selection = createAgentModelSelection(models, {
    current: () => view().text,
    select: (value) => dispatch({ type: "input", value }),
  })

  function dispatch(event: ConfigurationEvent) {
    const previous = untrack(state)
    const next = transitionConfiguration(previous, event)

    if (next === previous) return

    if (event.type === "input" && "field" in next) drafts.set(next.field.key, event)

    if (event.type === "saved") drafts.delete(event.change.key)
    setState(next)

    if (event.type === "loaded") props.onInspection(event.data.inspection)

    if (event.type === "saved") props.onInspection(event.saved.inspection)

    if (next.status === "disposed") {
      abort.abort()

      return
    }

    if (next.status === "ready" && "field" in previous) {
      const key =
        previous.field.control === "reference" && !inputs.has(previous.field.key) ? "references" : previous.field.key

      inputs.get(key)?.focus({ preventScroll: true })
    }

    const options = () => ({ signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]) })
    const api = sdk.api.experimental.settings

    if (next.status === "loading" || next.status === "refreshing") {
      const request = options()

      const catalog =
        next.status === "refreshing"
          ? next.data.fields
          : location
            ? api.catalog({ location }, request)
            : client.fetchQuery(configurationCatalog(sdk))

      void Promise.all([catalog, api.inspect({ location, scope }, request)]).then(
        ([fields, inspection]) => dispatch({ type: "loaded", data: { fields, inspection } }),
        () => dispatch({ type: "failed", problem: "loadFailed" }),
      )

      return
    }

    if (next.status !== "previewing" && next.status !== "saving") return
    const change = next.change
    const input = { location, payload: change }

    const failure = (error: Error) => {
      if (isConflictError(error)) return dispatch({ type: "failed", change, problem: "conflict" })

      if (isInvalidRequestError(error)) return dispatch({ type: "failed", change, problem: "invalid" })
      dispatch({ type: "failed", change, problem: next.status === "saving" ? "unknownSave" : "requestFailed" })
    }

    if (next.status === "previewing")
      void api.preview(input, options()).then((preview) => dispatch({ type: "previewed", change, preview }), failure)

    if (next.status === "saving")
      void api.apply(input, options()).then((saved) => dispatch({ type: "saved", saved, change }), failure)
  }

  onMount(() => dispatch({ type: "load" }))
  onCleanup(() => dispatch({ type: "dispose" }))

  const title = (field: SettingsField) => Settings.referenceName(field.key) ?? configurationLabel(language.t, field.key)

  const nativePaths = useNativePathsSupported()

  const fields = createMemo(() => {
    const data = view().data

    if (!data) return []

    if (props.section === "compaction") return data.fields.filter((field) => field.key.startsWith("compaction."))

    if (props.section === "prompts") return roleKeys.flatMap((key) => data.fields.filter((field) => field.key === key))

    const names = new Set(data.inspection.referenceNames)
    const selected = form()?.field
    const current = selected && Settings.referenceName(selected.key)

    if (current) names.add(current)

    const members = [...names].sort().flatMap((name) => {
      const key = Settings.referenceKey(name)

      return key ? [reference(key)] : []
    })

    return data.fields
      .filter((field) => nativePaths() || field.key !== "experimental.native_paths")
      .flatMap((field) => (field.key === "references" ? [field, ...members] : [field]))
  })

  const filtered = createMemo(() => {
    const query = props.query.toLowerCase().trim()

    const visible =
      props.section || settings.general.showOtherTabSettings()
        ? fields()
        : fields().filter((field) => !destination(field))

    return visible.filter(
      (field) =>
        !query ||
        (field.control === "reference" && form()?.field === field) ||
        title(field).toLowerCase().includes(query) ||
        configurationDescription(language.t, field.description).toLowerCase().includes(query) ||
        [
          field.key,
          ...field.paths,
          ...(field.aliases ?? []),
          ...Object.values(field.pathDescriptions ?? {}).map((description) =>
            configurationDescription(language.t, description),
          ),
        ].some((term) => term.toLowerCase().includes(query)),
    )
  })

  const origins = (field: SettingsField) => {
    const inspection = view().data?.inspection

    if (!inspection) return []
    const ids = inspection.origins[field.key]

    return inspection.sources.filter((source) => (ids ? ids.includes(source.id) : source.keys.includes(field.key)))
  }

  const text = (value: JsonValue | undefined) =>
    value == null
      ? language.t("settings.configuration.inherited")
      : props.section && Schema.is(Schema.String)(value)
        ? value
        : JSON.stringify(value)

  const hints = {
    list: "settings.configuration.listHint",
    buffer: "settings.configuration.bufferHint",
    websearch: "settings.configuration.searchHint",
  } as const

  const hint = (control: SettingsField["control"]) => {
    if (control === "list" || control === "buffer" || control === "websearch") return language.t(hints[control])
  }

  const chooseModel = () =>
    void dialog.show(() => (
      <SettingsServerDataScope server={server.conn} directory={props.directory}>
        <LocationProvider directory={props.directory ?? ""}>
          <DialogSelectModel model={selection} />
        </LocationProvider>
      </SettingsServerDataScope>
    ))

  return (
    <>
      <Show when={view().loading}>
        <div role="status" class="configuration-actions">
          <Loader />
          {language.t("common.loading")}
        </div>
      </Show>
      <Show when={view().failed}>
        <div class="configuration-actions" role="status">
          {language.t("settings.configuration.loadFailed")}
          <Button variant="neutral" onClick={() => dispatch({ type: "load" })}>
            {language.t("common.retry")}
          </Button>
        </div>
      </Show>
      <Show when={view().data}>
        <Show when={!props.section && fields().some(destination)}>
          <OtherTabSettings />
        </Show>
        <div class="configuration-file">
          <div class="configuration-actions">
            <strong>{language.t("settings.configuration.destination")}</strong>
            <Button
              variant="ghost-muted"
              size="small"
              disabled={view().busy}
              onClick={() => dispatch({ type: "load" })}
            >
              {language.t("settings.configuration.refresh")}
            </Button>
          </div>
          <Show when={target()} fallback={<p>{language.t("settings.configuration.noTarget")}</p>}>
            {(file) => (
              <>
                <code dir="ltr">{file().path}</code>
                <Show when={file().status !== "ready"}>
                  <p role="status">
                    {file().status === "linked"
                      ? language.t("settings.configuration.linked")
                      : language.t("settings.configuration.invalidFile", { offset: file().errorOffset ?? 0 })}
                  </p>
                </Show>
              </>
            )}
          </Show>
          <Show when={view().notice}>
            {(notice) => <p role="status">{language.t(`settings.configuration.${notice()}`)}</p>}
          </Show>
          <Show when={view().undo}>
            <div>
              <Button variant="neutral" size="small" onClick={() => dispatch({ type: "undo" })}>
                {language.t("settings.configuration.undo")}
              </Button>
            </div>
          </Show>
        </div>
        <Show when={filtered().length} fallback={<SettingsSearchEmpty query={props.query} />}>
          <ul class="configuration-fields">
            <For each={filtered()}>
              {(field) => {
                const opened = () => form()?.field.key === field.key
                const locked = () => view().data?.inspection.locked.includes(field.key)

                const flag = () =>
                  field.access === "flag"
                    ? view().data?.inspection.flags?.[field.key.slice("experimental.".length)]
                    : undefined

                const effective = () =>
                  view().data?.inspection.effective[field.key] ??
                  (origins(field).length ? undefined : field.defaultValue)

                const [help, setHelp] = createSignal(false)

                const complex =
                  field.key.startsWith("catalog.") ||
                  field.key === "references" ||
                  field.key === "permissions" ||
                  field.key === "policies"

                const row = createMemo(() => {
                  const current = view()

                  if (opened() || !current.data) return current

                  const initial = transitionConfiguration(
                    { status: "ready", data: current.data },
                    { type: "select", field },
                  )

                  const draft = drafts.get(field.key)

                  return configurationView(
                    draft && initial.status === "editing" ? { ...initial, draft: draft.value } : initial,
                  )
                })

                function activate() {
                  if (opened()) return
                  dispatch({ type: "select", field })
                  const draft = drafts.get(field.key)

                  if (draft) dispatch(draft)
                }

                function edit(event: ConfigurationEvent) {
                  activate()
                  dispatch(event)
                }

                return (
                  <li aria-label={title(field)}>
                    <Show
                      when={!complex}
                      fallback={
                        <button
                          type="button"
                          class="configuration-heading"
                          data-action={`config:${field.key}`}
                          ref={(button) => {
                            inputs.set(field.key, button)
                            onCleanup(() => inputs.delete(field.key))
                          }}
                          aria-expanded={opened()}
                          disabled={view().busy}
                          onClick={() => dispatch(opened() ? { type: "close" } : { type: "select", field })}
                        >
                          <span>
                            <strong>{title(field)}</strong>
                            <code dir="ltr">{field.key}</code>
                            <Show when={props.section && field.control === "model"}>
                              <span class="text-12-regular text-v2-text-text-muted">{text(effective())}</span>
                            </Show>
                          </span>
                          <span class="configuration-access">
                            {language.t(`settings.configuration.access.${locked() ? "managed" : field.access}`)}
                            <Icon name={opened() ? "chevron-down" : "chevron-right"} />
                          </span>
                        </button>
                      }
                    >
                      <div class="configuration-heading">
                        <strong>{title(field)}</strong>
                        <Show when={field.access !== "edit"}>
                          <span class="configuration-access">
                            {language.t(`settings.configuration.access.${field.access}`)}
                          </span>
                        </Show>
                        <button
                          type="button"
                          class="configuration-help"
                          data-action={`config:${field.key}`}
                          ref={(button) => {
                            inputs.set(field.key, button)
                            onCleanup(() => inputs.delete(field.key))
                          }}
                          aria-expanded={help()}
                          aria-label={language.t("settings.configuration.help", { name: title(field) })}
                          onClick={() => setHelp(!help())}
                        >
                          ?
                        </button>
                      </div>
                    </Show>
                    <Show when={!complex || opened()}>
                      <div class="configuration-detail">
                        <Show when={complex || help()}>
                          <div class="configuration-info">
                            <code dir="ltr">{field.key}</code>
                            <Show when={field.description}>
                              {(description) => <p>{configurationDescription(language.t, description())}</p>}
                            </Show>
                            <Show when={field.aliases?.length}>
                              <p>
                                {language.t("settings.configuration.aliases", {
                                  keys: field.aliases?.join(", ") ?? "",
                                })}
                              </p>
                            </Show>
                            <Show when={origins(field).length > 0}>
                              <div>
                                {language.t("settings.configuration.sources")}
                                <For each={origins(field)}>
                                  {(source) => (
                                    <div>
                                      {language.t(`settings.configuration.source.${source.kind}`)}
                                      <Show when={source.path}>{(path) => <code dir="ltr">{path()}</code>}</Show>
                                    </div>
                                  )}
                                </For>
                              </div>
                            </Show>
                            <Show when={field.defaultValue !== undefined}>
                              <p class="whitespace-pre-wrap max-h-40 overflow-auto">
                                {language.t("settings.configuration.builtIn", { value: text(field.defaultValue) })}
                              </p>
                            </Show>
                            <Show when={field.access === "edit"}>
                              <div>
                                {language.t("settings.configuration.effective")}
                                <code dir="auto" class="whitespace-pre-wrap max-h-40 overflow-auto">
                                  {effective() === undefined
                                    ? language.t("settings.configuration.unspecified")
                                    : text(effective())}
                                </code>
                              </div>
                            </Show>
                            <Show when={row().editable}>
                              <div>
                                {language.t("settings.configuration.current")}
                                <code dir="auto" class="whitespace-pre-wrap max-h-40 overflow-auto">
                                  {text(target()?.values[field.key])}
                                </code>
                              </div>
                            </Show>
                            <Show when={field.paths.length > 0}>
                              <details open={!!props.query.trim()}>
                                <summary>{language.t("settings.configuration.keys")}</summary>
                                <dl class="configuration-paths">
                                  <For each={field.paths}>
                                    {(path) => (
                                      <div>
                                        <dt>
                                          <code dir="ltr">{path}</code>
                                        </dt>
                                        <Show when={field.pathDescriptions?.[path]}>
                                          {(description) => (
                                            <dd>{configurationDescription(language.t, description())}</dd>
                                          )}
                                        </Show>
                                        <For
                                          each={view().data?.inspection.sources.filter((source) =>
                                            source.keys.includes(path),
                                          )}
                                        >
                                          {(source) => (
                                            <dd>
                                              {language.t("settings.configuration.declaredIn", {
                                                source: language.t(`settings.configuration.source.${source.kind}`),
                                              })}
                                              <Show when={source.path}>
                                                {(file) => <code dir="ltr">{file()}</code>}
                                              </Show>
                                            </dd>
                                          )}
                                        </For>
                                      </div>
                                    )}
                                  </For>
                                </dl>
                              </details>
                            </Show>
                          </div>
                        </Show>
                        <Show when={field.key === "references" && view().data?.inspection.referenceNames}>
                          <p>{language.t("settings.configuration.localReferences")}</p>
                          <ReferenceAlias
                            disabled={target()?.status !== "ready" || view().busy}
                            open={(key) => {
                              dispatch({ type: "select", field: reference(key) })
                              inputs.get(key)?.focus()
                            }}
                          />
                        </Show>
                        <Show when={field.key === "permissions" || field.key === "policies"}>
                          <RulePreview policy={field.key === "policies"} directory={props.directory} />
                        </Show>
                        <Show when={flag()}>
                          {(item) => (
                            <p>
                              {language.t("settings.configuration.flagValue", {
                                value: language.t(
                                  item().enabled ? "settings.configuration.on" : "settings.configuration.off",
                                ),
                                source: language.t(`settings.configuration.flagSource.${item().source}`),
                              })}
                            </p>
                          )}
                        </Show>
                        <Show when={destination(field)}>
                          {(link) => (
                            <div>
                              <Show when={field.access === "existing"}>
                                <p>
                                  {language.t(
                                    field.key === "shell"
                                      ? "settings.configuration.shellLocation"
                                      : "settings.configuration.titleLocation",
                                  )}
                                </p>
                              </Show>
                              <Button
                                variant="neutral"
                                size="small"
                                onClick={() => surface.search.reveal({ type: "root", server: server.key, ...link() })}
                              >
                                {language.t("settings.configuration.openSetting")}
                              </Button>
                            </div>
                          )}
                        </Show>
                        <Show when={field.access === "terminal" || field.access === "operator"}>
                          <p>
                            {language.t(
                              field.access === "terminal"
                                ? "settings.configuration.terminalLocation"
                                : "settings.configuration.serviceLocation",
                            )}
                          </p>
                        </Show>
                        <Show when={locked()}>
                          <p>{language.t("settings.configuration.locked")}</p>
                        </Show>
                        <Show when={target()?.hidden.includes(field.key)}>
                          <p>{language.t("settings.configuration.protected")}</p>
                        </Show>
                        <Show when={row().editable}>
                          <Show
                            when={!row().preview}
                            fallback={
                              <div class="configuration-preview" aria-live="polite">
                                <strong>{language.t("settings.configuration.preview")}</strong>
                                <code dir="ltr">{row().preview?.path}</code>
                                <div>
                                  {language.t("settings.configuration.before")}
                                  <code dir="auto" class="whitespace-pre-wrap max-h-40 overflow-auto">
                                    {text(row().preview?.before)}
                                  </code>
                                </div>
                                <div>
                                  {language.t("settings.configuration.after")}
                                  <code dir="auto" class="whitespace-pre-wrap max-h-40 overflow-auto">
                                    {text(row().preview?.after)}
                                  </code>
                                </div>
                                <Show when={field.key === "worktree.directory"}>
                                  <p>{language.t("settings.configuration.newWorktrees")}</p>
                                </Show>
                                <Show when={field.key === "timezone"}>
                                  <p>{language.t("settings.configuration.newSchedules")}</p>
                                </Show>
                                <Show when={field.key === "automations" && row().preview?.after === true}>
                                  <p>{language.t("settings.configuration.resumeAutomations")}</p>
                                </Show>
                                <Show when={!row().preview?.changed}>
                                  <p>{language.t("settings.configuration.noChange")}</p>
                                </Show>
                                <div class="configuration-actions">
                                  <Button
                                    variant="contrast"
                                    disabled={view().busy || !row().preview?.changed}
                                    onClick={() => edit({ type: "save" })}
                                  >
                                    {language.t("common.save")}
                                  </Button>
                                  <Button
                                    variant="neutral"
                                    disabled={view().busy}
                                    onClick={() => edit({ type: "input", value: form()?.draft ?? "" })}
                                  >
                                    {language.t("common.edit")}
                                  </Button>
                                </div>
                              </div>
                            }
                          >
                            <Switch
                              fallback={
                                <Show
                                  when={field.control === "boolean"}
                                  fallback={
                                    <TextField
                                      hideLabel={!complex}
                                      label={complex ? language.t("settings.configuration.value") : title(field)}
                                      value={row().text}
                                      multiline={field.control === "list" || field.control === "multiline"}
                                      disabled={view().busy}
                                      description={hint(field.control)}
                                      onChange={(value) => edit({ type: "input", value })}
                                    />
                                  }
                                >
                                  <label class="configuration-scope">
                                    <span classList={{ "sr-only": !complex }}>
                                      {complex ? language.t("settings.configuration.value") : title(field)}
                                    </span>
                                    <select
                                      value={row().text}
                                      disabled={view().busy}
                                      onChange={(event) => edit({ type: "input", value: event.currentTarget.value })}
                                    >
                                      <option value="" disabled>
                                        {language.t("settings.configuration.choose")}
                                      </option>
                                      <option value="true">{language.t("settings.configuration.on")}</option>
                                      <option value="false">{language.t("settings.configuration.off")}</option>
                                    </select>
                                  </label>
                                </Show>
                              }
                            >
                              <Match when={row().reference}>
                                {(draft) => (
                                  <ReferenceInputs
                                    value={draft()}
                                    disabled={view().busy}
                                    onChange={(value) => edit({ type: "input", value })}
                                  />
                                )}
                              </Match>
                              <Match when={field.key === "catalog.pinned_tools"}>
                                <McpPins
                                  directory={props.directory}
                                  value={row().text}
                                  disabled={view().busy}
                                  onChange={(value) => edit({ type: "input", value })}
                                />
                              </Match>
                              <Match when={row().mcpNotes}>
                                {(draft) => (
                                  <McpNotes
                                    directory={props.directory}
                                    value={draft()}
                                    disabled={view().busy}
                                    onChange={(value) => edit({ type: "input", value })}
                                  />
                                )}
                              </Match>
                              <Match when={field.key === "compaction.action_memory.apply_when"}>
                                <label class="configuration-scope">
                                  <span classList={{ "sr-only": !complex }}>
                                    {complex ? language.t("settings.configuration.value") : title(field)}
                                  </span>
                                  <select
                                    value={row().text}
                                    disabled={view().busy}
                                    onChange={(event) => edit({ type: "input", value: event.currentTarget.value })}
                                  >
                                    <option value="economic">
                                      {language.t("settings.configuration.fold.economic")}
                                    </option>
                                    <option value="cold">{language.t("settings.configuration.fold.cold")}</option>
                                    <option value="immediate">
                                      {language.t("settings.configuration.fold.immediate")}
                                    </option>
                                  </select>
                                </label>
                              </Match>
                              <Match when={row().warming}>
                                {(draft) => (
                                  <WarmingInputs
                                    value={draft()}
                                    disabled={view().busy}
                                    onChange={(value) => edit({ type: "input", value })}
                                  />
                                )}
                              </Match>
                            </Switch>
                            <Show when={field.key === "catalog.full_mcp" || field.key === "catalog.full_skills"}>
                              <CatalogSelection
                                directory={props.directory}
                                kind={field.key === "catalog.full_mcp" ? "mcp" : "skill"}
                                value={row().text}
                                disabled={view().busy}
                                onChange={(value) => edit({ type: "input", value })}
                              />
                            </Show>
                            <div class="configuration-actions">
                              <Show when={field.control === "model"}>
                                <Button
                                  variant="neutral"
                                  disabled={view().busy}
                                  onClick={() => {
                                    activate()
                                    chooseModel()
                                  }}
                                >
                                  {language.t("settings.configuration.chooseModel")}
                                </Button>
                              </Show>
                              <Show when={row().form && drafts.has(field.key)}>
                                <span class="text-12-regular text-v2-text-text-muted">
                                  {language.t("settings.configuration.unsaved")}
                                </span>
                              </Show>
                              <Button
                                variant="neutral"
                                disabled={view().busy || row().needsRead}
                                onClick={() => edit({ type: "preview", inherit: false })}
                              >
                                {language.t("settings.configuration.preview")}
                              </Button>
                              <Show when={target()?.values[field.key] !== undefined}>
                                <Button
                                  variant="ghost-muted"
                                  disabled={view().busy || row().needsRead}
                                  onClick={() => edit({ type: "preview", inherit: true })}
                                >
                                  {language.t("settings.configuration.inherit")}
                                </Button>
                              </Show>
                            </div>
                          </Show>
                          <Show when={row().problem}>
                            {(problem) => <p role="alert">{language.t(`settings.configuration.${problem()}`)}</p>}
                          </Show>
                          <Show when={row().needsRead}>
                            <div>
                              <Button variant="neutral" onClick={() => edit({ type: "load" })}>
                                {language.t("settings.configuration.refreshDraft")}
                              </Button>
                            </div>
                          </Show>
                        </Show>
                      </div>
                    </Show>
                  </li>
                )
              }}
            </For>
          </ul>
        </Show>
      </Show>
    </>
  )
}
