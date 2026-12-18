import type {
  ExperimentalSettingsApplyInput,
  ExperimentalSettingsApplyOutput,
  ExperimentalSettingsCatalogOutput,
  ExperimentalSettingsInspectOutput,
  JsonValue,
} from "@opencode/client/promise"
import { isRecord } from "@opencode/util/record"
import { Equal, Schema } from "effect"

export type SettingsField = ExperimentalSettingsCatalogOutput[number]

export type SettingsInspection = ExperimentalSettingsInspectOutput

type SettingsSaved = ExperimentalSettingsApplyOutput

type Catalog = { fields: SettingsField[]; inspection: SettingsInspection }

type Change = ExperimentalSettingsApplyInput["payload"]

export type ReferenceDraft = { path: string; description?: string; hidden?: boolean }

export type WarmingDraft = {
  enabled: boolean
  prompt?: string
  interval?: string
  duration?: string
  max_attempts?: string
  activity?: string
}

export type McpNotesDraft = { notes: ReadonlyMap<string, string> }

type Draft = string | ReferenceDraft | WarmingDraft | McpNotesDraft

type Form = { data: Catalog; field: SettingsField; draft: Draft }

export type Problem = "loadFailed" | "invalid" | "conflict" | "requestFailed" | "unknownSave"

export type ConfigurationState =
  | { status: "idle" | "loading" | "disposed" }
  | { status: "failed" }
  | {
      status: "ready"
      data: Catalog
      notice?: "saved" | "reloadFailed"
      undo?: { field: SettingsField; change: Change }
    }
  | ({ status: "refreshing" } & Form)
  | ({ status: "editing"; problem?: Problem } & Form)
  | ({ status: "saving"; change: Change; rollback: Draft } & Form)

export type ConfigurationEvent =
  | { type: "load" | "close" | "dispose" | "undo" }
  | { type: "loaded"; data: Catalog }
  | { type: "select"; field: SettingsField }
  | { type: "input"; value: Draft }
  | { type: "save"; inherit?: boolean; choice?: string }
  | { type: "saved"; change: Change; saved: SettingsSaved }
  | { type: "failed"; change?: Change; problem: Problem }

function initialDraft(data: Catalog, field: SettingsField) {
  const { target, effective } = data.inspection

  return editText(field, target?.values[field.key] ?? effective[field.key] ?? field.defaultValue)
}

export function transitionConfiguration(state: ConfigurationState, event: ConfigurationEvent): ConfigurationState {
  if (state.status === "disposed") return state

  if (event.type === "dispose") return { status: "disposed" }

  if (event.type === "load") {
    if (state.status === "editing") {
      return { status: "refreshing", data: state.data, field: state.field, draft: state.draft }
    }

    if (state.status === "idle" || state.status === "failed" || state.status === "ready") return { status: "loading" }
  }

  if (state.status === "loading" && event.type === "loaded") return { status: "ready", data: event.data }

  if (state.status === "loading" && event.type === "failed" && !event.change) return { status: "failed" }

  if (state.status === "refreshing") {
    if (event.type === "failed" && !event.change) return { ...state, status: "editing", problem: "loadFailed" }

    if (event.type === "loaded") {
      const field =
        state.field.control === "reference" && event.data.inspection.referenceNames
          ? state.field
          : event.data.fields.find((item) => item.key === state.field.key)

      if (!field) return { status: "ready", data: event.data }

      return {
        status: "editing",
        data: event.data,
        field,
        draft: state.draft === initialDraft(state.data, field) ? initialDraft(event.data, field) : state.draft,
      }
    }
  }

  if (state.status === "ready" && event.type === "undo" && state.undo) {
    const { field, change } = state.undo

    return {
      status: "saving",
      data: state.data,
      field,
      change,
      draft: editText(field, change.value),
      rollback: initialDraft(state.data, field),
    }
  }

  if (state.status === "ready" || state.status === "editing") {
    if (event.type === "close") return { status: "ready", data: state.data }

    if (event.type === "select") {
      return {
        status: "editing",
        data: state.data,
        field: event.field,
        draft: initialDraft(state.data, event.field),
      }
    }
  }

  if (state.status === "editing") {
    const needsRead = state.problem === "conflict" || state.problem === "unknownSave" || state.problem === "loadFailed"

    if (event.type === "input") return { ...state, draft: event.value, problem: needsRead ? state.problem : undefined }
    const target = state.data.inspection.target

    if (event.type !== "save" || needsRead || !configurationView(state).editable || !target) return state
    const draft = event.choice ?? state.draft
    const value = event.inherit ? null : editValue(state.field, draft, target.values[state.field.key])

    if (value === undefined) return { ...state, problem: "invalid" }

    return {
      ...state,
      status: "saving",
      rollback: state.draft,
      draft,
      change: {
        key: state.field.key,
        scope: state.data.inspection.scope,
        source: target.id,
        revision: target.revision,
        value,
      },
    }
  }

  if (state.status === "saving") {
    if (event.type === "failed" && state.change === event.change) {
      const { field, data } = state
      const draft = state.rollback

      return { status: "editing", data, draft, field, problem: event.problem }
    }

    if (event.type === "saved" && state.change === event.change) {
      const inspection = event.saved.inspection
      const target = inspection.target

      const before = state.data.inspection.target?.values[state.field.key] ?? null

      const undo =
        !Equal.equals(before, state.change.value) &&
        target?.id === state.change.source &&
        target.status === "ready" &&
        !target.hidden.includes(state.field.key) &&
        !inspection.locked.includes(state.field.key) &&
        Equal.equals(target.values[state.field.key] ?? null, state.change.value)
          ? { field: state.field, change: { ...state.change, revision: target.revision, value: before } }
          : undefined

      return {
        status: "ready",
        data: { ...state.data, inspection },
        undo,
        notice: event.saved.reloaded ? "saved" : "reloadFailed",
      }
    }
  }

  return state
}

export function configurationView(state: ConfigurationState) {
  const data = "data" in state ? state.data : undefined
  const form = "field" in state ? state : undefined
  const target = data?.inspection.target

  return {
    data,
    form,
    text: form && !isRecord(form.draft) ? form.draft : "",
    reference: form && isRecord(form.draft) && "path" in form.draft ? form.draft : undefined,
    mcpNotes: form && isRecord(form.draft) && "notes" in form.draft ? form.draft : undefined,
    warming: form && isRecord(form.draft) && "enabled" in form.draft ? form.draft : undefined,
    loading: state.status === "loading" || state.status === "idle",
    failed: state.status === "failed",
    busy: state.status === "saving" || state.status === "refreshing",
    editable:
      form?.field.access === "edit" &&
      target?.status === "ready" &&
      !target.hidden.includes(form.field.key) &&
      !data?.inspection.locked.includes(form.field.key),
    saving: state.status === "saving",
    problem: state.status === "editing" ? state.problem : undefined,
    needsRead:
      state.status === "editing" &&
      (state.problem === "conflict" || state.problem === "unknownSave" || state.problem === "loadFailed"),
    notice: state.status === "ready" ? state.notice : undefined,
    undo: state.status === "ready" && !!state.undo,
  }
}

const isMcpNotes = Schema.is(Schema.Record(Schema.String, Schema.String))

function editText(field: SettingsField, value?: JsonValue): Draft {
  if (field.control === "mcp-notes") return { notes: new Map(isMcpNotes(value) ? Object.entries<string>(value) : []) }

  if (field.control === "warming") {
    if (!isRecord(value)) return { enabled: value === true }

    const draft: WarmingDraft = { enabled: true }

    for (const key of ["prompt", "interval", "duration", "max_attempts", "activity"] as const) {
      if (value[key] !== undefined) draft[key] = String(value[key])
    }

    return draft
  }

  if (field.control === "reference") {
    if (!isRecord(value)) return { path: String(value ?? "") }

    const draft: ReferenceDraft = { path: String(value.path ?? "") }

    if (value.description !== undefined) draft.description = String(value.description)

    if (value.hidden !== undefined) draft.hidden = value.hidden === true

    return draft
  }

  if (value == null) return ""

  if (Array.isArray(value)) return value.join("\n")

  if (!isRecord(value)) return String(value)

  if (field.control === "websearch") return String(value.provider)

  if (field.control === "model") return `${value.providerID}/${value.model}${value.variant ? `#${value.variant}` : ""}`

  return JSON.stringify(value)
}

function editValue(field: SettingsField, draft: Draft, previous?: JsonValue): JsonValue | undefined {
  if (isRecord(draft)) {
    if ("notes" in draft) return field.control === "mcp-notes" ? Object.fromEntries(draft.notes) : undefined

    if ("enabled" in draft) {
      if (field.control !== "warming") return

      if (!draft.enabled) return false

      const options: Record<string, string | number> = {}

      if (draft.prompt !== undefined) options.prompt = draft.prompt

      if (draft.interval) options.interval = draft.interval.trim()

      if (draft.duration) options.duration = draft.duration.trim()

      if (draft.activity) options.activity = draft.activity

      if (draft.max_attempts) {
        const limit = Number(draft.max_attempts)

        if (!Number.isSafeInteger(limit) || limit < 0) return
        options.max_attempts = limit
      }

      return isRecord(previous) || Object.keys(options).length ? options : true
    }

    if (field.control !== "reference" || !draft.path.trim()) return

    // Preserve the shorthand for an existing plain path when no metadata has been added.
    if (draft.path === previous && draft.description === undefined && draft.hidden === undefined) return draft.path

    const value: ReferenceDraft = { path: draft.path }

    if (draft.description !== undefined) value.description = draft.description

    if (draft.hidden !== undefined) value.hidden = draft.hidden

    return value
  }

  const text = draft.trim()

  // Choosing the same model must not rewrite its existing structured declaration as a shorthand string.
  if (field.control === "model" && isRecord(previous) && editText(field, previous) === text) return previous

  if (field.control === "list")
    return text
      ? text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
      : []

  if (!text) return

  if (field.control === "boolean") return text === "true" || text === "false" ? text === "true" : undefined

  if (field.control === "websearch") return text === "false" ? false : { provider: text }

  if (field.control === "number" || (field.control === "buffer" && !text.endsWith("%"))) {
    const value = Number(text)

    return Number.isSafeInteger(value) ? value : undefined
  }

  return text
}
