export * as UpdateSchedule from "./update-schedule"

import type { Settings } from "@opencode/schema/settings"
import { Effect } from "effect"
import type { Policy } from "./updater-action"

export const defaultValue = "1m"

// Only the scheduler can supply a version to the installer. The web client can approve that offer once.
export function make() {
  let current: Settings.ServiceUpdate | null = null
  let approved: string | undefined
  return {
    status(version?: string) {
      if (version === undefined) return current
      if (!current || current.version !== version || current.state === "installed" || current.state === "failed")
        return null
      approved = current.version
      current = { ...current, state: "requested" }
      return current
    },
    refresh(offer?: { policy: Policy; version: string }) {
      if (offer?.version !== current?.version) approved = undefined
      if (!offer) {
        if (current?.state !== "installed") current = null
        return
      }
      current = {
        version: offer.version,
        automatic: offer.policy === "auto",
        state: approved === offer.version ? "requested" : "available",
      }
    },
    requested: () => approved !== undefined,
    installed() {
      if (current) current = { ...current, state: "installed" }
    },
    failed() {
      approved = undefined
      if (current && current.state !== "installed") current = { ...current, state: "failed" }
    },
  }
}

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
  updates: ReturnType<typeof make>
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
    options.updates.refresh(offer)
    const changed = offer?.version !== announced
    if (changed) {
      announced = offer?.version
      if (offer) yield* options.available(offer.version)
    }
    if (!offer) return yield* Effect.sleep("1 minute")
    // Refresh even a deferred offer so a withdrawn release doesn't stay pending overnight.
    for (let tick = 0; tick < 4; tick++) {
      // Leave one tick for the announcement even when the service was already idle.
      const authorized = options.updates.requested() || (offer.policy === "auto" && (!changed || tick > 0))
      if (
        authorized &&
        (yield* options.ready) &&
        (yield* options.install(offer.version).pipe(Effect.tapError(() => Effect.sync(options.updates.failed))))
      ) {
        options.updates.installed()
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
        return yield* Effect.sleep("1 minute")
      }
      yield* Effect.sleep("15 seconds")
    }
  })
  return yield* cycle.pipe(
    Effect.catch((error) =>
      Effect.logWarning("scheduled update failed", { error }).pipe(Effect.andThen(Effect.sleep("1 minute"))),
    ),
    Effect.forever,
  )
})
