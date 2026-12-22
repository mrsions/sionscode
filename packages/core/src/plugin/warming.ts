export * as WarmingPlugin from "./warming.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Provider } from "@opencode/schema/provider"
import type { Session } from "@opencode/schema/session"
import type { ContextUsage } from "@opencode/schema/context-usage"
import { ConfigWarming } from "@opencode/schema/config/warming"
import { withoutParentSpan } from "@opencode/util/observability/tracing"
import { Cause, Clock, Data, Deferred, Duration, Effect, FiberMap, Option, Schema, Stream } from "effect"
import { Config } from "../config.js"
import { WarmingState } from "../session/warming-state.js"
import { resolveModel } from "./optimize.js"

const decodeWarming = Schema.decodeUnknownOption(ConfigWarming.Warming)

const defaults = {
  prompt: "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK",
  interval: "auto" as "auto" | Duration.Duration,
  duration: Duration.minutes(30),
}

/** `ttl` is how long the provider keeps a cache entry after the request that last sent it. */
type Settings = typeof defaults & {
  interval: Duration.Duration
  ttl: Duration.Duration
  ttlKnown: boolean
  activity?: ConfigWarming.Info["activity"]
  max_attempts?: number
}

/** Whether a session is warmed after a request, and why not. */
type Decision = Data.TaggedEnum<{
  Warm: { readonly settings: Settings }
  /** Neither the top-level `warming` nor the model's `cache.warming` turns it on. */
  Off: {}
  /** `"auto"` timing on a cache that lasts longer than `duration`, so no ping is needed before the window closes. */
  CacheOutlivesWindow: {}
  /** An explicit interval that isn't positive and shorter than a finite `duration`. */
  InvalidInterval: { readonly interval: Duration.Duration; readonly duration: Duration.Duration }
}>
const Decision = Data.taggedEnum<Decision>()

// The interval for "auto" when the model has no cache.ttl, a little under the five minutes most explicit caches last.
const fallbackInterval = Duration.minutes(4)
const fallbackTTL = Duration.minutes(5)

// The scheduler and the usage inspector resolve the same provider/model overlays and top-level defaults.
const decide = Effect.fn("WarmingPlugin.decide")(function* (
  cache: Provider.Cache | undefined,
  global: ConfigWarming.Info | boolean | undefined,
) {
  const local = cache?.warming === undefined ? undefined : Option.getOrUndefined(decodeWarming(cache.warming))
  if (cache?.warming !== undefined && local === undefined)
    yield* Effect.logWarning("invalid cache.warming setting; using the top-level warming setting")
  if (!(local ?? global)) return Decision.Off()
  // The keep-alive prompt is only set at the top level; a model's setting changes timing.
  const settings = {
    ...defaults,
    ...(typeof global === "object" ? global : {}),
    ...(typeof local === "object" ? local : {}),
  }
  const { duration } = settings
  const ttlMs = Provider.cacheLifetimeMs(cache?.ttl)
  const ttl = ttlMs === undefined ? undefined : Duration.millis(ttlMs)
  // "auto" pings at 90% of the cache's lifetime, so it lands before the cache expires.
  const interval =
    settings.interval === "auto" ? (ttl ? Duration.times(ttl, 0.9) : fallbackInterval) : settings.interval
  // A cache that outlives the window, such as "1h" with the 30-minute default, needs no keep-alive.
  const requestsOnly = (settings.activity ?? "requests") === "requests"
  if (
    requestsOnly &&
    settings.interval === "auto" &&
    Duration.isFinite(duration) &&
    Duration.isGreaterThanOrEqualTo(interval, duration)
  )
    return Decision.CacheOutlivesWindow()
  const valid =
    Duration.isFinite(duration) &&
    Duration.isGreaterThan(interval, Duration.zero) &&
    (Duration.isLessThan(interval, duration) || !requestsOnly) &&
    (!ttl || !Duration.isGreaterThan(interval, ttl))
  // Without a cache.ttl, an explicit interval longer than five minutes implies a cache that lasts at least that long.
  if (valid)
    return Decision.Warm({
      settings: { ...settings, interval, ttl: ttl ?? Duration.max(fallbackTTL, interval), ttlKnown: ttl !== undefined },
    })
  return Decision.InvalidInterval({ interval, duration })
})

export const policy = Effect.fnUntraced(function* (
  cache: Provider.Cache | undefined,
  global: ConfigWarming.Info | boolean | undefined,
): Effect.fn.Return<ContextUsage.CachePolicy> {
  const decision = yield* decide(cache, global)
  if (decision._tag !== "Warm") return { ttl: cache?.ttl, rule: decision._tag }
  const settings = decision.settings
  return {
    ttl: cache?.ttl,
    rule: "Warm",
    intervalMs: Duration.toMillis(settings.interval),
    durationMs: Duration.toMillis(settings.duration),
    maxAttempts: settings.max_attempts,
    activity: settings.activity ?? "requests",
  }
})

export const Plugin = define({
  id: "opencode.warming",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const state = yield* WarmingState.Service
    const owner = Symbol()
    yield* Effect.addFinalizer(() => Effect.sync(() => state.close(owner)))

    // Each warmed session's loop. A real request replaces it, and closing the plugin interrupts them all.
    const loops = yield* FiberMap.make<Session.ID>()
    // A ping during a model request would compete with it, which stalls single-slot local models. A request runs from
    // its context or compaction hook, because `session.step.started` waits for the first response chunk, until an end
    // event completes and removes its entry.
    const running = new Map<Session.ID, Deferred.Deferred<void>>()
    // Sessions already told their cache outlives the window; the check runs on every request.
    const outlived = new Set<Session.ID>()

    // The interval counts from when the latest request or ping was sent, since that is when the cache's lifetime starts.
    const warm = Effect.fnUntraced(function* (
      sessionID: Session.ID,
      settings: Settings,
      window: WarmingState.Window,
      sent: number,
    ) {
      const stop = (status: WarmingState.Window["status"]) => {
        window.status = status
        window.nextAt = null
      }
      while (true) {
        if (window.maxAttempts !== null && window.attempts >= window.maxAttempts) return stop("limit")
        window.status = "scheduled"
        const due = sent + window.intervalMs
        window.nextAt = due
        yield* Effect.sleep(
          Duration.millis(Math.max(0, Math.min(due, window.until) - (yield* Clock.currentTimeMillis))),
        )
        const now = yield* Clock.currentTimeMillis
        if (now >= window.until) return stop("expired")
        if (now < due) continue // A view extended the old deadline while this timer slept.
        if (now > window.cacheUntil) return stop("expired")
        const request = running.get(sessionID)
        if (request) {
          window.status = "waiting"
          window.nextAt = null
          // Ping as soon as the request ends, unless it outlasted the cache: then a ping would only write a new one,
          // so the next real request starts warming again.
          const remaining = sent + Duration.toMillis(settings.ttl) - (yield* Clock.currentTimeMillis)
          const ended = yield* Deferred.await(request).pipe(
            Effect.timeoutOption(Duration.millis(Math.max(0, remaining))),
          )
          if (Option.isNone(ended)) return stop("expired")
        }

        sent = yield* Clock.currentTimeMillis
        if (sent >= window.until || sent > window.cacheUntil) return stop("expired")
        window.status = "sending"
        window.nextAt = null
        window.attempts++
        yield* Effect.logInfo("warming session", { sessionID })
        const result = yield* ctx.session
          .generate({ sessionID, prompt: settings.prompt })
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("failed to warm session", { sessionID, cause }).pipe(Effect.as(undefined)),
            ),
          )
        // A ping that wrote more than it read rebuilt the cache instead of keeping it, so later pings would keep
        // paying for that. Providers that report no cache usage never count as a miss.
        if (result && result.tokens.cache.read < result.tokens.cache.write) {
          stop("miss")
          return yield* Effect.logInfo("stopped warming session after a cache miss", {
            sessionID,
            read: result.tokens.cache.read,
            write: result.tokens.cache.write,
          })
        }
        if (result) window.cacheUntil = sent + window.ttlMs
      }
    })

    const hook = (tracked: boolean) => (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const metadata = event.messages.at(-1)?.metadata
        if (!tracked && (metadata?.actionFoldDraft || metadata?.catalogSummary)) return
        const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.orDie)
        if (session.parentID) return
        if (tracked && !running.has(event.sessionID)) running.set(event.sessionID, yield* Deferred.make<void>())
        const stop = FiberMap.remove(loops, event.sessionID).pipe(
          Effect.tap(() => Effect.sync(() => state.remove(event.sessionID, owner))),
        )
        const cache = (yield* resolveModel(ctx, event).pipe(Effect.orElseSucceed(() => undefined)))?.settings?.cache
        yield* Decision.$match(yield* decide(cache, Config.latest(yield* config.entries(), "warming")), {
          Warm: ({ settings }) =>
            Effect.gen(function* () {
              // Our own ping runs these hooks too. Once generate exposes request metadata, tag it instead.
              if (text(event) === settings.prompt) return
              const now = yield* Clock.currentTimeMillis
              const duration = Duration.toMillis(settings.duration)
              const intervalMs = Duration.toMillis(settings.interval)
              const ttlMs = Duration.toMillis(settings.ttl)
              const window: WarmingState.Window = {
                providerID: event.model.providerID,
                modelID: event.model.id,
                status: "scheduled",
                attempts: 0,
                maxAttempts: settings.max_attempts ?? null,
                intervalMs,
                ttlMs,
                ttlKnown: settings.ttlKnown,
                activity: settings.activity ?? "requests",
                until: now + duration,
                cacheUntil: now + ttlMs,
                nextAt: now + intervalMs,
              }
              state.set(event.sessionID, {
                owner,
                location: session.location,
                duration,
                window,
                agent: event.agent,
                variant: event.model.variant,
              })
              outlived.delete(event.sessionID)
              if (!(yield* FiberMap.has(loops, event.sessionID)))
                yield* Effect.logInfo("scheduled session warming", {
                  sessionID: event.sessionID,
                  interval: settings.interval,
                })
              // Replacing the loop restarts the interval and the window, and cancels a ping in flight.
              yield* FiberMap.run(
                loops,
                event.sessionID,
                withoutParentSpan(warm(event.sessionID, settings, window, now)),
              )
            }),
          Off: () => stop,
          InvalidInterval: (decision) =>
            Effect.logWarning("warming interval must be positive and shorter than a finite duration", {
              interval: decision.interval,
              duration: decision.duration,
            }).pipe(Effect.andThen(stop)),
          CacheOutlivesWindow: () =>
            Effect.gen(function* () {
              yield* stop
              if (outlived.has(event.sessionID)) return
              outlived.add(event.sessionID)
              yield* Effect.logInfo("not warming: the prompt cache outlives the warming window", {
                sessionID: event.sessionID,
                model: event.model,
              })
            }),
        })
      })
    yield* ctx.session.hook("context", hook(true))
    yield* ctx.session.hook("compaction", hook(true))
    // Generate requests report no end, so they don't count as running.
    yield* ctx.session.hook("generate", hook(false))

    // A turn always ends with an execution event and a compaction with its own, so a request that ends without its
    // own event can't stay running past them.
    yield* ctx.event
      .subscribe({
        types: [
          "session.step.streamed",
          "session.step.failed",
          "session.compaction.ended",
          "session.compaction.failed",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.deleted",
        ],
      })
      .pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const sessionID = event.data.sessionID
            const request = running.get(sessionID)
            running.delete(sessionID)
            if (request) yield* Deferred.succeed(request, undefined)
            if (event.type !== "session.deleted") return
            state.remove(sessionID, owner)
            outlived.delete(sessionID)
            yield* FiberMap.remove(loops, sessionID)
          }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
  }),
})

function text(event: SessionHooks["context"]) {
  const message = event.messages.at(-1)
  if (message?.role !== "user" || message.content.length !== 1) return
  const part = message.content[0]
  return part?.type === "text" ? part.text : undefined
}
