export type ExportState = { type: "idle" } | { type: "working"; job: AbortController } | { type: "disposed" }

type Event = { type: "start" | "finish"; job: AbortController } | { type: "dispose" }

export function transition(state: ExportState, event: Event): ExportState {
  if (state.type === "disposed") return state

  if (event.type === "dispose") return { type: "disposed" }

  if (event.type === "start" && state.type === "idle") return { type: "working", job: event.job }

  if (event.type === "finish" && state.type === "working" && event.job === state.job) return { type: "idle" }

  return state
}

export function activeJob(state: ExportState) {
  return state.type === "working" ? state.job : undefined
}
