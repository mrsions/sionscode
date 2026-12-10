import type { ZoomPoint } from "./image-zoom"

type TouchState =
  | { type: "idle" | "blocked" }
  | { type: "single"; start: ZoomPoint; last: ZoomPoint; zoomed: boolean }
  | { type: "pinch"; center: ZoomPoint; distance: number }

type TouchEffect =
  | { type: "pan"; delta: ZoomPoint }
  | { type: "pinch"; anchor: ZoomPoint; delta: ZoomPoint; factor: number }
  | { type: "swipe"; direction: -1 | 1 }

type TouchTransition = { state: TouchState; effect?: TouchEffect; handled?: boolean }

export const idleTouch: TouchState = { type: "idle" }

/** A pinch owns the whole contact sequence: lifting one finger cannot turn its tail into a swipe. */
export function transitionPreviewTouch(
  state: TouchState,
  event: { type: "start" | "move" | "end" | "cancel"; points: ZoomPoint[]; zoomed: boolean; end?: ZoomPoint },
): TouchTransition {
  const [a, b] = event.points

  if (!a) {
    if (event.type === "end" && state.type === "single" && !state.zoomed) {
      const last = event.end ?? state.last
      const dx = last.x - state.start.x
      const dy = last.y - state.start.y

      if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.5)
        return { state: idleTouch, handled: true, effect: { type: "swipe", direction: dx < 0 ? 1 : -1 } }
    }

    return { state: idleTouch, handled: state.type === "pinch" || state.type === "blocked" }
  }

  if (event.type === "cancel" || event.points.length > 2 || state.type === "blocked")
    return { state: { type: "blocked" }, handled: true }

  if (b) {
    const center = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
    const distance = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y))
    const next = { type: "pinch", center, distance } as const

    if (state.type !== "pinch") return { state: next, handled: true }

    return {
      state: next,
      handled: true,
      effect: {
        type: "pinch",
        anchor: state.center,
        factor: distance / state.distance,
        delta: { x: center.x - state.center.x, y: center.y - state.center.y },
      },
    }
  }

  if (state.type === "pinch") return { state: { type: "blocked" }, handled: true }

  if (state.type !== "single") return { state: { type: "single", start: a, last: a, zoomed: event.zoomed } }
  const next = { ...state, last: a }

  if (!state.zoomed) return { state: next }

  return {
    state: next,
    handled: true,
    effect: { type: "pan", delta: { x: a.x - state.last.x, y: a.y - state.last.y } },
  }
}
