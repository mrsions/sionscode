export type InstallState =
  | { status: "idle"; issued: number }
  | { status: "installing"; issued: number; id: string }
  | { status: "disposed" }

export type InstallEvent =
  | { type: "install"; id: string }
  | { type: "finished"; attempt: number }
  | { type: "disposed" }

export function transition(state: InstallState, event: InstallEvent): InstallState {
  if (state.status === "disposed") return state

  if (event.type === "disposed") return { status: "disposed" }

  if (event.type === "install" && state.status === "idle")
    return { status: "installing", issued: state.issued + 1, id: event.id }

  if (event.type === "finished" && state.status === "installing" && state.issued === event.attempt)
    return { status: "idle", issued: state.issued }

  return state
}

export function installing(state: InstallState) {
  return state.status === "installing" ? state.id : undefined
}
