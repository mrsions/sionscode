/** A settings write cannot be superseded. After unmount its only effect is a cache refresh. */
export type State = "ready" | "saving" | "disposed"

export type Event = "save" | "settled" | "dispose"

export function transition(state: State, event: Event): State {
  if (event === "dispose") return "disposed"

  if (state === "ready" && event === "save") return "saving"

  if (state === "saving" && event === "settled") return "ready"

  return state
}

export const writable = (state: State) => state === "ready"

export const saving = (state: State) => state === "saving"
