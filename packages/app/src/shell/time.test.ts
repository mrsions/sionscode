import { afterEach, expect, setSystemTime, test } from "bun:test"
import { getRelativeTime, sessionActivityLabel } from "./time"

const now = new Date(2026, 8, 22, 12)

const t = (key: string, params?: Record<string, string | number>) => `${key}:${params?.count ?? ""}`

afterEach(() => {
  setSystemTime()
})

test.each([
  [30_000, "common.time.justNow:"],
  [5 * 60_000, "common.time.minutesAgo.short:5"],
  [3 * 3_600_000, "common.time.hoursAgo.short:3"],
  [6 * 86_400_000, "common.time.daysAgo.short:6"],
  [7 * 86_400_000, "Sep 15"],
  [400 * 86_400_000, "Aug 18, 2025"],
])("formats %pms ago", (ago, expected) => {
  setSystemTime(now)

  expect(getRelativeTime(new Date(now.getTime() - ago).toISOString(), t, "en-US")).toBe(expected)
})

test("shows minutes and hours only for activity on the same local day", () => {
  const at = new Date(2026, 8, 22, 18, 45).getTime()
  const time = { created: at - 86_400_000, updated: at, idle: at }
  const label = (now: number) => sessionActivityLabel(time, t, "en-US", now)

  expect(label(at + 59_999)).toBe("common.time.justNow:")
  expect(label(at + 60_000)).toBe("common.time.minutesAgo.short:1")
  expect(label(at + 59 * 60_000)).toBe("common.time.minutesAgo.short:59")
  expect(label(at + 60 * 60_000)).toBe("common.time.hoursAgo.short:1")
  expect(label(new Date(2026, 8, 22, 23, 59).getTime())).toBe("common.time.hoursAgo.short:5")
  expect(label(new Date(2026, 8, 23).getTime())).toBe(
    new Intl.DateTimeFormat("en-US", { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" }).format(at),
  )
})
