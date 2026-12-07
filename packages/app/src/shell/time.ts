import type { SessionInfo } from "@opencode/client/promise"
import { createEffect, createSignal, onCleanup } from "solid-js"

type TimeKey =
  | "common.time.justNow"
  | "common.time.minutesAgo.short"
  | "common.time.hoursAgo.short"
  | "common.time.daysAgo.short"

type Translate = (key: TimeKey, params?: Record<string, string | number>) => string

export function getRelativeTime(dateString: string, t: Translate, locale: string): string {
  const date = new Date(dateString)
  const now = new Date()
  const minutes = Math.floor((now.getTime() - date.getTime()) / 60_000)
  const diffDays = Math.floor(minutes / 1440)

  if (diffDays < 1) return relativeMinutes(minutes, t)

  if (diffDays < 7) return t("common.time.daysAgo.short", { count: diffDays })

  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
  }).format(date)
}

function relativeMinutes(minutes: number, t: Translate) {
  if (minutes < 1) return t("common.time.justNow")

  if (minutes < 60) return t("common.time.minutesAgo.short", { count: minutes })

  return t("common.time.hoursAgo.short", { count: Math.floor(minutes / 60) })
}

const activityFormats = new Map<string, Intl.DateTimeFormat>()

export function sessionActivityTime(time: SessionInfo["time"]) {
  return Math.max(time.busy ?? 0, time.idle ?? 0) || time.updated || time.created
}

export function sessionActivityLabel(time: SessionInfo["time"], t: Translate, locale: string, now: number) {
  const at = sessionActivityTime(time)

  if (new Date(at).toDateString() === new Date(now).toDateString()) {
    return relativeMinutes(Math.floor((now - at) / 60_000), t)
  }

  let format = activityFormats.get(locale)

  if (!format) {
    format = new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" })
    activityFormats.set(locale, format)
  }

  return format.format(at)
}

export function createSessionActivityLabel(t: Translate, locale: () => string, enabled = () => true) {
  const [now, setNow] = createSignal(Date.now())
  createEffect(() => {
    if (!enabled()) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    onCleanup(() => clearInterval(timer))
  })

  return (time: SessionInfo["time"]) => (enabled() ? sessionActivityLabel(time, t, locale(), now()) : undefined)
}
