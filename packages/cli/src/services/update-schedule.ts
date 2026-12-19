export * as UpdateSchedule from "./update-schedule"

import { Effect } from "effect"
import type { Policy } from "./updater-action"

export const defaultValue = "10m"

export function parse(value: string) {
  if (/^(0|[1-9]\d*)m$/.test(value)) {
    const millis = Number(value.slice(0, -1)) * 60_000
    if (Number.isSafeInteger(millis)) return { type: "idle" as const, millis }
  }
  const match = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(value)
  if (!match) return
  const start = Number(match[1]) * 60 + Number(match[2])
  const end = Number(match[3]) * 60 + Number(match[4])
  if (start !== end) return { type: "window" as const, start, end }
}

/** A busy service has no idle duration, even when the maintenance window is open. */
export function allows(value: string, idleMillis: number | undefined, now: Date) {
  if (idleMillis === undefined) return false
  const schedule = parse(value)
  if (!schedule) return false
  if (schedule.type === "idle") return idleMillis >= schedule.millis
  const minute = now.getHours() * 60 + now.getMinutes()
  return schedule.start < schedule.end
    ? minute >= schedule.start && minute < schedule.end
    : minute >= schedule.start || minute < schedule.end
}

export const run = Effect.fnUntraced(function* (options: {
  inspect: Effect.Effect<{ policy: Policy; version: string } | undefined, Error>
  ready: Effect.Effect<boolean>
  install: (version: string) => Effect.Effect<boolean, Error>
  available: (version: string) => Effect.Effect<void>
  installed: (version: string) => Effect.Effect<void>
  restartEnabled: Effect.Effect<boolean>
  restart: (version: string) => Effect.Effect<void, Error>
}) {
  let announced: string | undefined
  const cycle = Effect.gen(function* () {
    const offer = yield* options.inspect
    if (offer?.version !== announced) {
      announced = offer?.version
      if (offer) yield* options.available(offer.version)
    }
    if (!offer || offer.policy !== "auto") return yield* Effect.sleep("10 minutes")
    // Refresh even a deferred offer so a withdrawn release doesn't stay pending overnight.
    for (let tick = 0; tick < 40; tick++) {
      if ((yield* options.ready) && (yield* options.install(offer.version))) {
        yield* options.installed(offer.version)
        // Work may have begun or the window may have closed during installation.
        // Keep the installed version pending without attempting another install.
        while (yield* options.restartEnabled) {
          if (yield* options.ready) {
            yield* options.restart(offer.version)
            break
          }
          yield* Effect.sleep("15 seconds")
        }
        return yield* Effect.sleep("10 minutes")
      }
      yield* Effect.sleep("15 seconds")
    }
  })
  return yield* cycle.pipe(
    Effect.catch((error) =>
      Effect.logWarning("scheduled update failed", { error }).pipe(Effect.andThen(Effect.sleep("10 minutes"))),
    ),
    Effect.forever,
  )
})
