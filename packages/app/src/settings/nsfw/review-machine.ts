import type { Nsfw } from "@opencode/util/nsfw"
import type { Source } from "./corpus"
import { family, neutral } from "./presets"

type Pairs = readonly Nsfw.Pair[]

type Failure = "format" | "size" | "network" | "timeout"

export type State =
  | { status: "ready"; rows: Pairs; source: Source | "local"; query: string; page: number }
  | { status: "loading"; id: string; source: Source }
  | { status: "failed"; error: Failure }
  | { status: "disposed" }

type Event =
  | { type: "load"; id: string; source: Source }
  | { type: "success"; id: string; rows: Pairs }
  | { type: "failure"; id: string; error: Failure }
  | { type: "search"; query: string }
  | { type: "page"; step: 1 | -1 }
  | { type: "local" }
  | { type: "dispose" }

export const initial: State = { status: "ready", rows: [...neutral, ...family], source: "local", page: 0, query: "" }

const pageSize = 4

function matches(rows: Pairs, query: string) {
  const term = query.trim().toLowerCase()

  if (!term) return rows

  return rows.filter(({ from, to }) => from.toLowerCase().includes(term) || to.toLowerCase().includes(term))
}

export function transition(state: State, event: Event): State {
  if (state.status === "disposed") return state

  if (event.type === "dispose") return { status: "disposed" }

  if (event.type === "local") return initial

  if (event.type === "load") {
    if (state.status === "loading") return state

    return { status: "loading", source: event.source, id: event.id }
  }

  if (event.type === "search" || event.type === "page") {
    if (state.status !== "ready") return state

    if (event.type === "search") return { ...state, query: event.query, page: 0 }
    const page = state.page + event.step

    if (page < 0 || page * pageSize >= matches(state.rows, state.query).length) return state

    return { ...state, page }
  }

  if (state.status !== "loading" || event.id !== state.id) return state

  if (event.type === "failure") return { status: "failed", error: event.error }

  if (!event.rows.length) return { status: "failed", error: "format" }

  return { status: "ready", source: state.source, rows: event.rows, query: "", page: 0 }
}

export function view(state: State) {
  const ready = state.status === "ready" ? state : undefined
  const rows = ready && matches(ready.rows, ready.query)
  const offset = ready ? ready.page * pageSize : 0

  return {
    busy: state.status === "loading",
    error: state.status === "failed" ? state.error : undefined,
    source: ready?.source,
    results: rows && {
      rows,
      count: rows.length,
      query: ready.query,
      items: rows.slice(offset, offset + pageSize),
      previous: offset > 0,
      next: offset + pageSize < rows.length,
    },
  }
}
