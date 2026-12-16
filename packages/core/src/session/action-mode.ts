export * as ActionMode from "./action-mode.js"

import { Effect } from "effect"
import type { Flag } from "../flag.js"

export type Mode = "off" | "request" | "task"

/** Search can run without a Location. Folds use the Location's captured flag service. */
export const read = Effect.fnUntraced(function* (flags?: Flag.Interface): Effect.fn.Return<Mode> {
  if (!flags || !(yield* flags.enabled("action_memory"))) return "off"
  return (yield* flags.enabled("todo")) && (yield* flags.enabled("todo_memory")) ? "task" : "request"
})
