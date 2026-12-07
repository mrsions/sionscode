export * as WorkActivity from "./work-activity.js"

import { Context, Effect } from "effect"

/** Idle time starts when the last overlapping piece of work settles, including interrupted work. */
export function make(now = () => performance.now()) {
  let active = 0
  let idleSince = now()
  const begin = () => {
    active++
    return () => {
      if (--active === 0) idleSince = now()
    }
  }
  return {
    begin,
    idleMillis: () => (active === 0 ? now() - idleSince : undefined),
    track: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(begin),
        () => effect,
        (end) => Effect.sync(end),
      ),
  }
}

export const Current = Context.Reference<ReturnType<typeof make>>("@opencode/WorkActivity", { defaultValue: make })
