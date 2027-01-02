export * as ModelRetry from "./model-retry.js"

import { AIError, TransportError } from "@opencode/ai/effect"
import { Cause, Clock, Duration, Effect, Pull, Schedule } from "effect"

interface Input {
  readonly cause: AIError
  readonly retry: boolean
}

/** Bound provider-requested delays so a hostile or buggy retry-after cannot stall a call for hours. */
const RETRY_AFTER_MAX = Duration.toMillis("15 minutes")

const retryAfter = (input: Input) => {
  if (input.cause.reason._tag === "RateLimit" || input.cause.reason._tag === "ProviderInternal")
    return input.cause.reason.retryAfterMs === undefined
      ? undefined
      : Math.min(input.cause.reason.retryAfterMs, RETRY_AFTER_MAX)
  return undefined
}

// Exponential from 2s capped at 10s per gap, for 10 retries: 2, 4, 8, then 10 × 7, about 84s of
// waiting when every attempt fails (67–101s with jitter). `min` takes the faster schedule, so the
// cap applies per gap; `max` with `recurs` bounds the count.
const schedule = Schedule.max([
  Schedule.min([Schedule.exponential("2 seconds"), Schedule.spaced("10 seconds")]),
  Schedule.recurs(10),
]).pipe(Schedule.jittered)

// A refused connection is left out: something answered, so it is the server's state.
const UNREACHABLE_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"])
export const UNREACHABLE_WINDOW = Duration.hours(1)
const PRE_DELIVERY_GAP_MAX = Duration.seconds(30)

/** Whether the failure says this machine has no network path to the provider's host. */
export const isUnreachable = (error: AIError) =>
  error.reason._tag === "Transport" && error.reason.code !== undefined && UNREACHABLE_CODES.has(error.reason.code)

const BILI_PROXY_UNAVAILABLE = "BILI_PROXY_UNAVAILABLE"

// The native Bili plugin throws a plain Error instead of sending an oversized request without
// compression. Only its pre-send http.request hook can establish that nothing was delivered.
export const requestHookFailure = (cause: Cause.Cause<never>) => {
  const [reason] = cause.reasons
  if (cause.reasons.length !== 1 || !Cause.isDieReason(reason) || !(reason.defect instanceof Error))
    return Effect.failCause(cause)
  const { message } = reason.defect
  const unavailable = message.startsWith("bili: proxy unavailable and this request cannot be sent uncompressed")
  const saturated =
    message.startsWith("bili: proxy alive but unresponsive") &&
    message.includes("this request cannot be sent uncompressed")
  if (!unavailable && !saturated) return Effect.failCause(cause)
  return Effect.fail(
    new AIError({
      reason: new TransportError({
        message,
        transport: "http",
        operation: "request",
        phase: "prepare",
        delivery: "not-sent",
        code: BILI_PROXY_UNAVAILABLE,
      }),
    }),
  )
}

// Waiting for a local proxy or a large request slot can outlast the normal allowance.
// Other 503s still spend ordinary retries.
const blockedBeforeDelivery = (error: AIError) =>
  isUnreachable(error) ||
  (error.reason._tag === "Transport" &&
    error.reason.code === BILI_PROXY_UNAVAILABLE &&
    error.reason.delivery === "not-sent") ||
  (error.status === 503 && error.code === "request_body_busy")

const preDeliverySchedule = Schedule.max([
  Schedule.min([Schedule.exponential("2 seconds"), Schedule.spaced(PRE_DELIVERY_GAP_MAX)]),
  Schedule.during(UNREACHABLE_WINDOW),
]).pipe(
  Schedule.jittered,
  // Jitter scales the capped gap by up to 1.2, so cap it again after.
  Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, PRE_DELIVERY_GAP_MAX))),
)

// A timed-out attempt already waited minutes before failing, so the general allowance would let a
// dead provider hold a call for most of an hour. Cap those attempts well below it.
const MAX_TIMEOUT_RETRIES = 3

export const policy = Effect.gen(function* () {
  const step = yield* Schedule.toStep(schedule)
  const preDelivery = yield* Schedule.toStep(preDeliverySchedule)
  let attempt = 1
  let timeouts = 0
  return (input: Input) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const advance = input.retry && blockedBeforeDelivery(input.cause) ? preDelivery : step
      const next = yield* advance(now, input).pipe(Pull.catchDone(() => Effect.succeed(undefined)))
      if (!next) return undefined
      const [, duration] = next
      attempt++
      if (input.cause.reason._tag === "Transport" && input.cause.reason.code === "Timeout") timeouts++
      return {
        attempt,
        delay: Math.ceil(Math.max(Duration.toMillis(duration), retryAfter(input) ?? 0)),
        retry: input.retry && timeouts <= MAX_TIMEOUT_RETRIES,
      }
    })
})

/** Retry a buffered model call from scratch; failed attempts never contribute to its returned output. */
export const retry = <A, R>(effect: Effect.Effect<A, AIError, R>) =>
  Effect.gen(function* () {
    const decide = yield* policy
    while (true) {
      const result = yield* Effect.result(effect)
      if (result._tag === "Success") return result.success
      const decision = yield* decide({ cause: result.failure, retry: result.failure.isRetryable })
      if (!decision?.retry) return yield* result.failure
      yield* Effect.sleep(Duration.millis(decision.delay))
    }
  })

// One-shot generations (stateless text, images, decisions) can be billed per attempt, so they retry only failures
// the provider never ran, a few times, with the same backoff and retry-after handling.
const ONE_SHOT_RETRIES = 3
// Only codes that fail before a connection exists: a dropped interface or route can also fail a response already being read.
const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"])

const notRun = (error: AIError) => {
  if (error.retryHint !== undefined) return error.retryHint
  const reason = error.reason
  if (reason._tag === "RateLimit") return true
  if (reason._tag === "ProviderInternal") return reason.http?.status === 503 || reason.http?.status === 529
  if (reason._tag === "Transport")
    return reason.delivery === "not-sent" || (reason.code !== undefined && NOT_SENT_CODES.has(reason.code))
  return false
}

/** Retry a one-shot call only when the provider clearly didn't run it: rate limits, overload, unreachable hosts. */
export const retryOneShot = <A, R>(effect: Effect.Effect<A, AIError, R>) =>
  Effect.gen(function* () {
    const decide = yield* policy
    let retries = 0
    while (true) {
      const result = yield* Effect.result(effect)
      if (result._tag === "Success") return result.success
      const decision = yield* decide({ cause: result.failure, retry: notRun(result.failure) })
      if (!decision?.retry || retries++ >= ONE_SHOT_RETRIES) return yield* result.failure
      yield* Effect.sleep(Duration.millis(decision.delay))
    }
  })
