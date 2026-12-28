import { Schema } from "effect"
import { CHECK_TIMEOUT_MS, initialWebUpdate, stableVersion, transitionWebUpdate } from "./web-machine"
import type { WebUpdateEffect, WebUpdateEvent, WebUpdateState, WebWorker } from "./web-machine"

/** How often an open, visible window asks the server for a newer build. */
const CHECK_INTERVAL_MS = 10 * 60_000

/** The channel the app's windows share to reload together after a reset. */
const RESET_CHANNEL = "opencode.updater.reset"

/** How long `applying` waits for the new worker to take over before reloading anyway. */
const APPLY_TIMEOUT_MS = 10_000

type Current = {
  state: WebUpdateState
  registration?: ServiceWorkerRegistration
  /** The deadlines of the check in flight and of the takeover. */
  timers: { check?: ReturnType<typeof setTimeout>; apply?: ReturnType<typeof setTimeout> }
}

export type WebUpdateReport = Extract<WebUpdateEffect, { type: "report" }>

export type WebUpdaterOptions = {
  /** Version embedded in the web build served by the CLI. */
  readonly version: string
  /** The state changed. */
  readonly changed: (state: WebUpdateState) => void
  /** A newer build is ready to load. */
  readonly announce: () => void
  /** The outcome of a manual check when there is no web build ready to reload. */
  readonly report: (report: WebUpdateReport) => void
}

/**
 * Runs the web update machine against this window's service worker registration. It checks for a newer build when the
 * window opens, comes back into view or reconnects, and every ten minutes while visible. Without service workers (an
 * insecure origin, or development) it stays `unavailable`.
 */
export function startWebUpdater(options: WebUpdaterOptions) {
  const container = "serviceWorker" in navigator ? navigator.serviceWorker : undefined

  // The app's windows share one saved copy, so a reset in one tells the others to reload.
  const channel = container && "BroadcastChannel" in window ? new BroadcastChannel(RESET_CHANNEL) : undefined

  const current: Current = { state: initialWebUpdate, timers: {} }

  const lifetime = new AbortController()
  const queue: WebUpdateEvent[] = []

  const cleanup: (() => void)[] = []

  // An event dispatched while another applies (a listener that fires synchronously) waits its turn.
  const dispatch = (event: WebUpdateEvent) => {
    queue.push(event)

    if (queue.length > 1) return

    for (const next of queue) apply(next)
    queue.length = 0
  }

  const apply = (event: WebUpdateEvent) => {
    const step = transitionWebUpdate(current.state, event)

    if (step.state !== current.state) {
      current.state = step.state

      // The window that owns the signal is going away.
      if (step.state.status !== "disposed") options.changed(step.state)
    }

    step.effects.forEach(perform)
  }

  const perform = (effect: WebUpdateEffect) => {
    if (effect.type === "announce") return options.announce()

    if (effect.type === "report") return options.report(effect)

    if (effect.type === "check-release") {
      const version = options.version
      const attempt = effect.attempt

      if (!stableVersion(version)) return dispatch({ type: "release.checked", attempt, current: version })

      return void latestRelease(lifetime.signal).then((latest) =>
        dispatch({ type: "release.checked", attempt, current: version, latest }),
      )
    }

    if (effect.type === "reload") return location.reload()

    if (effect.type === "reset") return void reset(channel)

    const registration = current.registration

    if (!registration) return

    if (effect.type === "update") {
      const attempt = effect.attempt

      const timer = setTimeout(() => dispatch({ type: "check.timeout", attempt }), CHECK_TIMEOUT_MS)
      current.timers.check = timer

      return void registration
        .update()
        .then(
          () => dispatch({ type: "check.settled", attempt, worker: newest(registration) }),
          // The browser rejects with a TypeError or DOMException, both Errors.
          (error: Error) => dispatch({ type: "check.failed", attempt, message: error.message }),
        )
        .finally(() => clearTimeout(timer))
    }

    // Workbox's generated worker skips waiting when it receives this message.
    registration.waiting?.postMessage({ type: "SKIP_WAITING" })
    current.timers.apply = setTimeout(() => dispatch({ type: "apply.timeout" }), APPLY_TIMEOUT_MS)
  }

  const check = (manual: boolean) => dispatch({ type: "check.requested", manual, at: Date.now() })

  const listen = (target: EventTarget, type: string, listener: () => void) => {
    target.addEventListener(type, listener)
    cleanup.push(() => target.removeEventListener(type, listener))
  }

  const track = (worker: ServiceWorker | null) => {
    if (!worker) return

    listen(worker, "statechange", () => {
      if (worker.state === "installed") dispatch({ type: "worker.installed" })

      if (worker.state === "redundant") dispatch({ type: "worker.redundant" })
    })
  }

  if (container) {
    // A page the worker did not serve (a first visit) already runs the newest build; only a served page follows a
    // takeover.
    const controlled = !!container.controller
    listen(container, "controllerchange", () => {
      if (controlled) dispatch({ type: "controller.changed" })
    })

    void container.ready.then((registration) => {
      if (current.state.status === "disposed") return

      current.registration = registration
      listen(registration, "updatefound", () => {
        dispatch({ type: "worker.installing" })
        track(registration.installing)
      })
      track(registration.installing)
      dispatch({ type: "registered", worker: newest(registration) })
      check(false)
    })

    listen(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") check(false)
    })
    listen(window, "online", () => check(false))

    const interval = setInterval(() => {
      if (document.visibilityState === "visible") check(false)
    }, CHECK_INTERVAL_MS)

    cleanup.push(() => clearInterval(interval))
  }

  if (channel) {
    // Only reset posts here, and a channel never hears its own messages.
    listen(channel, "message", () => dispatch({ type: "reset.elsewhere" }))
    cleanup.push(() => channel.close())
  }

  return {
    state: () => current.state,
    /** Asks the server for a newer build now and reports what it found. */
    check: () => check(true),
    /** Moves every window to the downloaded build. */
    apply: () => dispatch({ type: "apply.requested" }),
    /** Drops the saved copy of the app and loads the server's current build. */
    reset: () => dispatch({ type: "reset.requested" }),
    dispose: () => {
      dispatch({ type: "disposed" })
      lifetime.abort()
      clearTimeout(current.timers.check)
      clearTimeout(current.timers.apply)
      cleanup.splice(0).forEach((run) => run())
    },
  }
}

const isRelease = Schema.is(Schema.Struct({ version: Schema.String }))

async function latestRelease(signal: AbortSignal) {
  try {
    const response = await fetch("https://registry.npmjs.org/sionscode/latest", {
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    })

    if (!response.ok) return

    const data = await response.json()

    return isRelease(data) ? data.version : undefined
  } catch {
    return undefined
  }
}

function newest(registration: ServiceWorkerRegistration): WebWorker {
  if (registration.waiting) return "waiting"

  if (registration.installing) return "installing"

  return "none"
}

// Every window of this origin loses the saved app. The others reload only once it is gone, so they load the server's
// build instead of the old files a lazy import would now miss.
async function reset(channel: BroadcastChannel | undefined) {
  const registrations = await navigator.serviceWorker.getRegistrations().catch(() => [])
  const names = "caches" in window ? await caches.keys().catch(() => []) : []

  await Promise.allSettled([
    ...registrations.map((registration) => registration.unregister()),
    ...names.map((name) => caches.delete(name)),
  ])
  channel?.postMessage("reset")
  location.reload()
}
