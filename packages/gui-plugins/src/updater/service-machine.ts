import type { Settings } from "@opencode/schema/settings"

type Update = Settings.ServiceUpdate

export type ServiceState =
  | { status: "idle"; offer: Update | null }
  | { status: "reading"; offer: Update | null; refresh: boolean }
  | { status: "requesting"; offer: Update }
  | { status: "disposed" }

export type ServiceEvent =
  | { type: "refresh" }
  | { type: "install"; version: string }
  | { type: "read" | "requested"; offer: Update | null }
  | { type: "read.failed" }
  | { type: "request.failed" }
  | { type: "dispose" }

type Action = "read" | "install" | "show" | "dismiss" | "failed"

type Step = { state: ServiceState; actions: Action[] }

export function transitionService(state: ServiceState, event: ServiceEvent): Step {
  const skip: Step = { state, actions: [] }

  if (state.status === "disposed") return skip

  if (event.type === "dispose") return { state: { status: "disposed" }, actions: ["dismiss"] }

  const offer = state.offer

  if (event.type === "refresh") {
    if (state.status === "requesting") return skip

    if (state.status === "reading") return { state: { ...state, refresh: true }, actions: [] }

    return { state: { status: "reading", offer, refresh: false }, actions: ["read"] }
  }

  if (event.type === "install") {
    if (state.status === "requesting" || offer?.state !== "available" || offer.version !== event.version) return skip

    return { state: { status: "requesting", offer }, actions: ["install"] }
  }

  if (state.status === "requesting") {
    if (event.type === "request.failed" || (event.type === "requested" && !event.offer))
      return { state: { status: "idle", offer: null }, actions: ["failed"] }

    if (event.type !== "requested") return skip

    return { state: { status: "idle", offer: event.offer }, actions: ["show"] }
  }

  if (state.status !== "reading" || (event.type !== "read" && event.type !== "read.failed")) return skip

  // A newer announcement arrived while the snapshot was in flight.
  if (state.refresh) return { state: { ...state, refresh: false }, actions: ["read"] }

  if (event.type === "read.failed") return { state: { status: "idle", offer }, actions: [] }

  const next = event.offer
  const same = next?.version === offer?.version && next?.state === offer?.state && next?.automatic === offer?.automatic

  return { state: { status: "idle", offer: next }, actions: same ? [] : [next ? "show" : "dismiss"] }
}
