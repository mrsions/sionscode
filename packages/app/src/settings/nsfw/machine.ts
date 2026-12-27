import type { ExperimentalMaskingFilterOutput } from "@opencode/client/promise"

type Settings = ExperimentalMaskingFilterOutput["data"]

type Draft = { value: Settings; dirty: boolean }

type ErrorCode = "request" | "conflict"

export type State =
  | { status: "empty"; error?: ErrorCode }
  | { status: "ready"; draft: Draft; saved?: true; error?: ErrorCode }
  | { status: "busy"; id: string; job: "load" | "save"; draft?: Draft }
  | { status: "disposed" }

export type Edit = Partial<Omit<Settings, "revision">>

export type Event =
  | { type: "start"; id: string; job: "load" | "save" }
  | { type: "edit"; patch: Edit }
  | { type: "success"; id: string; value: Settings }
  | { type: "failure"; id: string; code: ErrorCode }
  | { type: "dispose" }

export function transition(state: State, event: Event): State {
  if (state.status === "disposed") return state

  if (event.type === "dispose") return { status: "disposed" }

  if (event.type === "edit") {
    if (state.status !== "ready") return state

    return { status: "ready", draft: { value: { ...state.draft.value, ...event.patch }, dirty: true } }
  }

  if (event.type === "start") {
    if (state.status === "busy") return state
    const draft = state.status === "ready" ? state.draft : undefined

    if (event.job === "save" && !draft?.dirty) return state

    return { status: "busy", id: event.id, job: event.job, draft }
  }

  if (state.status !== "busy" || state.id !== event.id) return state

  if (event.type === "failure") {
    return state.draft
      ? { status: "ready", draft: state.draft, error: event.code }
      : { status: "empty", error: event.code }
  }

  return {
    status: "ready",
    draft: { value: event.value, dirty: false },
    saved: state.job === "save" ? true : undefined,
  }
}

export function view(state: State) {
  const ready = state.status === "ready" ? state : undefined
  const draft = state.status === "busy" ? state.draft : ready?.draft

  return {
    value: draft?.value,
    dirty: draft?.dirty,
    busy: state.status === "busy",
    canSave: !!ready?.draft.dirty,
    saved: ready?.saved,
    error: state.status === "empty" ? state.error : ready?.error,
  }
}
