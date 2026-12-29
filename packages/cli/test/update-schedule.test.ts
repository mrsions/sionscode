import { expect, test } from "bun:test"
import { Clock, Effect } from "effect"
import { TestClock } from "effect/testing"
import { WorkActivity } from "../../core/src/work-activity"
import { it } from "../../core/test/lib/effect"
import { UpdateSchedule } from "../src/services/update-schedule"

test("daily windows use local time, include the start and exclude the end", () => {
  const at = (hour: number, minute: number) => new Date(2026, 11, 6, hour, minute)
  expect(UpdateSchedule.allows("02:30-05:00", 0, at(2, 29))).toBe(false)
  expect(UpdateSchedule.allows("02:30-05:00", 0, at(2, 30))).toBe(true)
  expect(UpdateSchedule.allows("23:00-05:00", 0, at(23, 0))).toBe(true)
  expect(UpdateSchedule.allows("23:00-05:00", undefined, at(23, 0))).toBe(false)
  expect(UpdateSchedule.allows("23:00-05:00", 0, at(4, 59))).toBe(true)
  expect(UpdateSchedule.allows("23:00-05:00", 0, at(5, 0))).toBe(false)
  for (const invalid of ["-1m", "1.5m", "25:00-05:00", "02:00-02:00", "02:60-03:00"]) {
    expect(UpdateSchedule.parse(invalid)).toBeUndefined()
  }
})

it.effect(
  "a pending release waits ten continuous idle minutes after the last job, including brief work between ticks",
  () =>
    Effect.gen(function* () {
      const clock = yield* Clock.Clock
      const activity = WorkActivity.make(() => clock.currentTimeMillisUnsafe())
      const events: string[] = []
      const first = activity.begin()
      const second = activity.begin()
      yield* UpdateSchedule.run({
        updates: UpdateSchedule.make(),
        inspect: Effect.succeed({ version: "1.2.3", policy: "auto" }),
        ready: Effect.sync(() => UpdateSchedule.allows("10m", activity.idleMillis(), new Date(0))),
        install: () => Effect.succeed(true),
        restartEnabled: Effect.succeed(false),
        restart: () =>
          Effect.sync(() => {
            events.push("restart")
          }),
        available: (v) =>
          Effect.sync(() => {
            events.push("available " + v)
          }),
        installed: (v) =>
          Effect.sync(() => {
            events.push("installed " + v)
          }),
      }).pipe(Effect.forkScoped({ startImmediately: true }))
      first()
      yield* TestClock.adjust("10 minutes")
      expect(events).toEqual(["available 1.2.3"])
      second()
      yield* TestClock.adjust("9 minutes")
      const brief = activity.begin()
      brief()
      yield* TestClock.adjust("9 minutes")
      expect(events).toEqual(["available 1.2.3"])
      yield* TestClock.adjust("1 minute")
      expect(events).toEqual(["available 1.2.3", "installed 1.2.3"])
    }),
)

it.effect("work started during installation defers the restart without reinstalling", () =>
  Effect.gen(function* () {
    const events: string[] = []
    let busy = false
    yield* UpdateSchedule.run({
      updates: UpdateSchedule.make(),
      inspect: Effect.succeed({ version: "1.2.3", policy: "auto" }),
      ready: Effect.sync(() => !busy),
      install: () =>
        Effect.sync(() => {
          busy = true
          events.push("install")
          return true
        }),
      available: () => Effect.void,
      installed: (version) =>
        Effect.sync(() => {
          events.push("installed " + version)
        }),
      restartEnabled: Effect.succeed(true),
      restart: (version) =>
        Effect.sync(() => {
          events.push("restart " + version)
        }),
    }).pipe(Effect.forkScoped({ startImmediately: true }))

    yield* TestClock.adjust("11 minutes")
    expect(events).toEqual(["install", "installed 1.2.3"])
    busy = false
    yield* TestClock.adjust("15 seconds")
    expect(events).toEqual(["install", "installed 1.2.3", "restart 1.2.3"])
  }),
)

it.effect("checks on startup and every minute, and installs in a short gap between automations", () =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const activity = WorkActivity.make(() => clock.currentTimeMillisUnsafe())
    const updates = UpdateSchedule.make()
    const end = activity.begin()
    let checks = 0
    const installed: string[] = []
    yield* UpdateSchedule.run({
      updates,
      inspect: Effect.sync(() => (++checks === 1 ? undefined : { version: "1.2.3", policy: "auto" as const })),
      ready: Effect.sync(() => UpdateSchedule.allows(UpdateSchedule.defaultValue, activity.idleMillis(), new Date(0))),
      install: () => Effect.succeed(true),
      available: () => Effect.void,
      installed: (version) =>
        Effect.sync(() => {
          installed.push(version)
        }),
      restartEnabled: Effect.succeed(false),
      restart: () => Effect.void,
    }).pipe(Effect.forkScoped({ startImmediately: true }))
    yield* TestClock.adjust("1 minute")
    expect(checks).toBe(2)
    expect(updates.status()?.version).toBe("1.2.3")
    end()
    yield* TestClock.adjust("59 seconds")
    expect(installed).toEqual([])
    yield* TestClock.adjust("1 second")
    expect(installed).toEqual(["1.2.3"])
  }),
)

it.effect("a web request only approves the advertised release and still waits for busy work", () =>
  Effect.gen(function* () {
    const updates = UpdateSchedule.make()
    let version = "1.2.3"
    let busy = true
    const installed: string[] = []
    yield* UpdateSchedule.run({
      updates,
      inspect: Effect.sync(() => ({ version, policy: "notify" as const })),
      ready: Effect.sync(() => !busy && updates.requested()),
      install: () => Effect.succeed(true),
      available: () => Effect.void,
      installed: (v) =>
        Effect.sync(() => {
          installed.push(v)
        }),
      restartEnabled: Effect.succeed(false),
      restart: () => Effect.void,
    }).pipe(Effect.forkScoped({ startImmediately: true }))
    yield* TestClock.adjust("15 seconds")
    expect(updates.status("1.2.4")).toBeNull()
    expect(updates.status(version)?.state).toBe("requested")
    yield* TestClock.adjust("15 seconds")
    expect(installed).toEqual([])
    version = "1.2.4"
    yield* TestClock.adjust("30 seconds")
    busy = false
    yield* TestClock.adjust("15 seconds")
    expect(installed).toEqual([])
    expect(updates.status("1.2.3")).toBeNull()
    expect(updates.status(version)?.state).toBe("requested")
    yield* TestClock.adjust("15 seconds")
    expect(installed).toEqual(["1.2.4"])
    expect(updates.status()?.state).toBe("installed")
  }),
)

it.effect("an already idle service announces before installing and a click does not start a second install", () =>
  Effect.gen(function* () {
    const updates = UpdateSchedule.make()
    const events: string[] = []
    yield* UpdateSchedule.run({
      updates,
      inspect: Effect.succeed({ version: "1.2.3", policy: "auto" }),
      ready: Effect.succeed(true),
      available: () =>
        Effect.sync(() => {
          events.push("available")
        }),
      install: () =>
        Effect.sync(() => {
          events.push("install")
          return true
        }),
      installed: () => Effect.void,
      restartEnabled: Effect.succeed(false),
      restart: () => Effect.void,
    }).pipe(Effect.forkScoped({ startImmediately: true }))
    yield* TestClock.adjust("1 second")
    expect(events).toEqual(["available"])
    expect(updates.status("1.2.3")?.state).toBe("requested")
    yield* TestClock.adjust("15 seconds")
    expect(events).toEqual(["available", "install"])
    expect(updates.status("1.2.3")).toBeNull()
  }),
)
