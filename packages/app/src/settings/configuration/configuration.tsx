import { useNativePathsSupported } from "@/runtime/platform/native-paths"
import { isConflictError, isInvalidRequestError, type JsonValue } from "@opencode/client/promise"
import { Settings } from "@opencode/schema/settings"
import { useQueryClient } from "@tanstack/solid-query"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Icon } from "@opencode/ui/icon"
import { Loader } from "@opencode/ui/loader"
import { Switch } from "@opencode/ui/switch"
import { TextField } from "@opencode/ui/text-field"
import { createMemo, createSignal, For, onCleanup, onMount, Show, untrack, type JSX } from "solid-js"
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
import { CacheAwareCompaction, InteractiveCompaction } from "../experimental/interactive-compaction"
import { FeedbackHeader } from "../experimental/feature-vote"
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
import { configurationDestination, configurationSection } from "./destination"
import { pageLabels } from "../pages"
import { OtherTabSettings } from "./other-tab-settings"
import { CatalogSelection } from "./catalog-selection"
import { McpNotes, McpPins } from "./mcp-tools"
import { RulePreview } from "./rule-preview"
import { ReferenceAlias, ReferenceInputs } from "./reference"
import { WarmingInputs } from "./warming"

type Section = "compaction" | "prompts"

function grouped(key: string) {
  return (
    (key.startsWith("catalog.") && !configurationSection(key)) ||
    key === "references" ||
    key === "permissions" ||
    key === "policies"
  )
}

function choices(key: string) {
  if (key === "compaction.action_memory.apply_when") return ["economic", "cold", "immediate"] as const

  if (key === "compaction.summary.fallback") return ["agent", "session"] as const

  if (key === "compaction.action_memory.sampling") return ["uniform", "recent", "earliest"] as const
}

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
          <FeedbackHeader />
          <InteractiveCompaction />
          <Show when={!props.directory}>
            <CacheAwareCompaction />
          </Show>
        </Show>
        <Show when={props.directory}>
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

  const destination = (field: SettingsField) => {
    const link = configurationDestination(
      scope,
      field,
      switches(),
      surface.hasShellControl(),
      settings.general.modelRoles(),
    )

    return link?.tab === props.section ? undefined : link
  }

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
    select: (choice) => dispatch({ type: "save", choice }),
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

    if (
      next.status === "ready" &&
      "field" in previous &&
      (document.activeElement === document.body || grouped(previous.field.key))
    ) {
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

    if (next.status !== "saving") return
    const change = next.change
    const input = { location, payload: change }

    const failure = (error: Error) => {
      if (isConflictError(error)) return dispatch({ type: "failed", change, problem: "conflict" })

      if (isInvalidRequestError(error)) return dispatch({ type: "failed", change, problem: "invalid" })
      dispatch({ type: "failed", change, problem: "unknownSave" })
    }

    // Navigating away may cancel reads, but must not cancel an accepted choice.
    void api
      .apply(input, { signal: AbortSignal.timeout(15_000) })
      .then((saved) => dispatch({ type: "saved", saved, change }), failure)
  }

  onMount(() => dispatch({ type: "load" }))
  onCleanup(() => dispatch({ type: "dispose" }))

  const title = (field: SettingsField) => Settings.referenceName(field.key) ?? configurationLabel(language.t, field.key)

  const nativePaths = useNativePathsSupported()

  const fields = createMemo(() => {
    const data = view().data

    if (!data) return []

    if (props.section) return data.fields.filter((field) => configurationSection(field.key) === props.section)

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
        <div class="configuration-file" classList={{ "configuration-section": !!props.section }}>
          <div class="configuration-actions">
            <h3 class="settings-section-title" title={target()?.path}>
              {language.t(
                scope === "global" ? "settings.configuration.scope.global" : "settings.configuration.destination",
              )}
            </h3>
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
                <Show when={!props.section || file().status !== "ready"}>
                  <code dir="ltr" title={file().path}>
                    {file().path}
                  </code>
                </Show>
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
          <ul class="configuration-fields" data-component="settings-list" data-variant="catalog" data-focus-scope>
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

                const complex = grouped(field.key)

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

                const options = choices(field.key)
                const immediate = field.control === "boolean" || field.control === "model" || !!options

                const compact =
                  field.control === "text" ||
                  field.control === "number" ||
                  field.control === "buffer" ||
                  field.control === "websearch"

                const dirty = () => !!row().form && drafts.has(field.key)
                const disabled = () => view().busy || row().needsRead

                function activate() {
                  if (opened()) return
                  dispatch({ type: "select", field })
                  const draft = drafts.get(field.key)

                  if (draft) dispatch(draft)
                }

                function edit(event: ConfigurationEvent) {
                  if (view().busy) return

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
                        <div class="configuration-name">
                          <strong>{title(field)}</strong>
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
                            <Icon name="help" size="small" />
                          </button>
                        </div>
                        <Show when={field.access !== "edit"}>
                          <span class="configuration-access">
                            {language.t(`settings.configuration.access.${field.access}`)}
                          </span>
                        </Show>
                        <Show when={!destination(field) && row().editable}>
                          <div class="configuration-controls">
                            <Show when={opened() && view().saving}>
                              <Loader />
                            </Show>
                            <Show when={target()?.values[field.key] !== undefined}>
                              <button
                                type="button"
                                class="configuration-help"
                                title={language.t("settings.configuration.inherit")}
                                aria-label={language.t("settings.configuration.inherit")}
                                disabled={disabled()}
                                onClick={() => edit({ type: "save", inherit: true })}
                              >
                                <Icon name="reset" size="small" />
                              </button>
                            </Show>
                            <Show when={field.control === "boolean"}>
                              <Switch
                                hideLabel
                                checked={row().text === "true"}
                                readOnly={disabled()}
                                onChange={(value) => edit({ type: "save", choice: String(value) })}
                              >
                                {title(field)}
                              </Switch>
                            </Show>
                            <Show when={field.control === "model"}>
                              <Button
                                variant="neutral"
                                size="small"
                                class="configuration-model"
                                aria-label={
                                  language.t("settings.configuration.chooseModel") +
                                  ": " +
                                  (row().text || language.t("common.default"))
                                }
                                title={row().text || language.t("settings.configuration.chooseModel")}
                                disabled={disabled()}
                                onClick={() => {
                                  activate()
                                  chooseModel()
                                }}
                              >
                                <bdi dir="auto">{row().text || language.t("common.default")}</bdi>
                                <Icon name="chevron-down" size="small" />
                              </Button>
                            </Show>
                            <Show when={options}>
                              {(items) => (
                                <select
                                  aria-label={title(field)}
                                  value={row().text}
                                  disabled={disabled()}
                                  onChange={(event) => edit({ type: "save", choice: event.currentTarget.value })}
                                >
                                  <For each={items()}>
                                    {(value) => (
                                      <option value={value}>
                                        {language.t(`settings.configuration.fold.${value}`)}
                                      </option>
                                    )}
                                  </For>
                                </select>
                              )}
                            </Show>
                            <Show when={compact && !immediate}>
                              <TextField
                                hideLabel
                                label={title(field)}
                                value={row().text}
                                disabled={view().busy}
                                onChange={(value) => edit({ type: "input", value })}
                                onKeyDown={(event: KeyboardEvent) => {
                                  if (event.key === "Enter" && !event.isComposing && dirty() && !disabled())
                                    edit({ type: "save" })
                                }}
                              />
                            </Show>
                            <Show when={dirty()}>
                              <Button
                                size="small"
                                variant="contrast"
                                disabled={disabled()}
                                onClick={() => edit({ type: "save" })}
                              >
                                {language.t("common.save")}
                              </Button>
                            </Show>
                          </div>
                        </Show>
                      </div>
                    </Show>
                    <Show when={!complex || opened()}>
                      <div class="configuration-detail">
                        <Show when={complex || help()}>
                          <div class="configuration-info">
                            <code dir="ltr">{field.key}</code>
                            <Show when={props.section && target()?.path}>
                              {(path) => <code dir="ltr">{path()}</code>}
                            </Show>
                            <Show when={compact && hint(field.control)}>{(note) => <p>{note()}</p>}</Show>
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
                            <Show when={!destination(field) && row().editable}>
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
                                {language.t("settings.configuration.openSetting")} ·{" "}
                                {language.t(pageLabels[link().tab])}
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
                        <Show when={!destination(field) && row().editable}>
                          <Show when={field.key === "worktree.directory"}>
                            <p>{language.t("settings.configuration.newWorktrees")}</p>
                          </Show>
                          <Show when={field.key === "timezone"}>
                            <p>{language.t("settings.configuration.newSchedules")}</p>
                          </Show>
                          <Show when={field.key === "automations" && row().text !== "true"}>
                            <p>{language.t("settings.configuration.resumeAutomations")}</p>
                          </Show>
                          <Show when={field.control === "model" && help()}>
                            <TextField
                              label={language.t("settings.configuration.value")}
                              value={row().text}
                              disabled={view().busy}
                              onChange={(value) => edit({ type: "input", value })}
                            />
                          </Show>
                          <Show when={!immediate && !compact}>
                            <Show
                              when={
                                !row().reference &&
                                !row().warming &&
                                !row().mcpNotes &&
                                field.key !== "catalog.pinned_tools"
                              }
                            >
                              <TextField
                                hideLabel={!complex}
                                label={complex ? language.t("settings.configuration.value") : title(field)}
                                value={row().text}
                                multiline={field.control === "list" || field.control === "multiline"}
                                disabled={view().busy}
                                description={hint(field.control)}
                                onChange={(value) => edit({ type: "input", value })}
                              />
                            </Show>
                            <Show when={row().reference}>
                              {(draft) => (
                                <ReferenceInputs
                                  value={draft()}
                                  disabled={view().busy}
                                  onChange={(value) => edit({ type: "input", value })}
                                />
                              )}
                            </Show>
                            <Show when={field.key === "catalog.pinned_tools"}>
                              <McpPins
                                directory={props.directory}
                                value={row().text}
                                disabled={view().busy}
                                onChange={(value) => edit({ type: "input", value })}
                              />
                            </Show>
                            <Show when={row().mcpNotes}>
                              {(draft) => (
                                <McpNotes
                                  directory={props.directory}
                                  value={draft()}
                                  disabled={view().busy}
                                  onChange={(value) => edit({ type: "input", value })}
                                />
                              )}
                            </Show>
                            <Show when={row().warming}>
                              {(draft) => (
                                <WarmingInputs
                                  value={draft()}
                                  disabled={view().busy}
                                  onChange={(value) => edit({ type: "input", value })}
                                />
                              )}
                            </Show>
                            <Show when={field.key === "catalog.full_mcp" || field.key === "catalog.full_skills"}>
                              <CatalogSelection
                                directory={props.directory}
                                kind={field.key === "catalog.full_mcp" ? "mcp" : "skill"}
                                value={row().text}
                                disabled={view().busy}
                                onChange={(value) => edit({ type: "input", value })}
                              />
                            </Show>
                            <Show when={complex}>
                              <div class="configuration-actions">
                                <Show when={dirty()}>
                                  <Button
                                    size="small"
                                    variant="contrast"
                                    disabled={disabled()}
                                    onClick={() => edit({ type: "save" })}
                                  >
                                    {language.t("common.save")}
                                  </Button>
                                </Show>
                                <Show when={target()?.values[field.key] !== undefined}>
                                  <Button
                                    size="small"
                                    variant="ghost-muted"
                                    disabled={disabled()}
                                    onClick={() => edit({ type: "save", inherit: true })}
                                  >
                                    {language.t("settings.configuration.inherit")}
                                  </Button>
                                </Show>
                              </div>
                            </Show>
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
