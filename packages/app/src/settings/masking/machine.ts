import type { ExperimentalMaskingConfigureInput, ExperimentalMaskingSettingsOutput } from "@opencode/client/promise"

export type Rule = ExperimentalMaskingConfigureInput["rules"][number]

type Settings = ExperimentalMaskingSettingsOutput["data"]

type Draft = ExperimentalMaskingConfigureInput & { sample: string; dirty: boolean }

type Job = "load" | "save" | "preview"

export type State =
  | { status: "empty"; error?: string }
  | { status: "busy"; job: Job; id: string; draft?: Draft }
  | { status: "ready"; draft: Draft; error?: string; masked?: string; saved?: true }
  | { status: "disposed" }

export type Event =
  | { type: "start"; job: Job; id: string }
  | { type: "settings"; id: string; value: Settings }
  | { type: "preview"; id: string; masked: string }
  | { type: "failure"; id: string; code: string }
  | { type: "rules"; value: readonly Rule[] }
  | { type: "sample"; value: string }
  | { type: "dispose" }

export function transition(state: State, event: Event): State {
  if (state.status === "disposed") return state

  if (event.type === "dispose") return { status: "disposed" }

  if (event.type === "start") {
    if (state.status === "busy" || (state.status === "empty" && event.job !== "load")) return state

    return { status: "busy", job: event.job, id: event.id, draft: state.status === "ready" ? state.draft : undefined }
  }

  if (event.type === "rules" || event.type === "sample") {
    if (state.status !== "ready") return state
    const draft = state.draft

    return {
      status: "ready",
      draft: event.type === "rules" ? { ...draft, rules: event.value, dirty: true } : { ...draft, sample: event.value },
    }
  }

  if (state.status !== "busy" || state.id !== event.id) return state
  const draft = state.draft

  if (event.type === "failure") {
    return draft ? { status: "ready", draft, error: event.code } : { status: "empty", error: event.code }
  }

  if (event.type === "preview") {
    return state.job === "preview" && draft ? { status: "ready", draft, masked: event.masked } : state
  }

  if (state.job === "preview") return state

  return {
    status: "ready",
    draft: { ...event.value, sample: "", dirty: false },
    saved: state.job === "save" ? true : undefined,
  }
}

export function view(state: State) {
  const ready = state.status === "ready" ? state : undefined
  const draft = state.status === "busy" ? state.draft : ready?.draft

  return {
    draft,
    rules: draft?.rules ?? [],
    busy: state.status === "busy",
    error: state.status === "empty" ? state.error : ready?.error,
    saved: ready?.saved,
    masked: ready?.masked,
    canSave: ready?.draft.dirty,
    canPreview: !!ready?.draft.sample,
  }
}
