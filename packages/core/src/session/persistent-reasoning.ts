export * as PersistentReasoning from "./persistent-reasoning.js"

import { SystemPart } from "@opencode/ai/effect"
import { defaultPersistentMaxHours, Event } from "@opencode/schema/config"
import { and, asc, desc, eq, gt, inArray, or, sql } from "drizzle-orm"
import { Clock, Effect, Fiber, Stream } from "effect"
import type { Bus } from "../bus.js"
import { Config } from "../config.js"
import type { Database } from "../database/database.js"
import type { Flag } from "../flag.js"
import type { Model } from "../model.js"
import { SessionEvent } from "./event.js"
import { SessionHistory } from "./history.js"
import type { SessionHookMessage } from "./hook-message.js"
import { SessionInbox } from "./inbox.js"
import type { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { SessionMessageTable, SessionTable } from "./sql.js"

export const supported = (id: string) => id === "gpt-6.3-astra" || id === "gpt-6.3-astra-fast"
export const selected = (model: { providerID: string; id: string; variant?: string }) =>
  model.providerID === "openai" && supported(model.id) && model.variant === "persistent"

export const prompt = `<persistent_mode>
Work on the user's current objective until you have verified the result, need a user decision, or reach a real blocker. Treat new instructions as steering. Respect existing permissions, limits and stop requests.
Use the available time for meaningful attempts and checks. If an approach fails, use the evidence to change it. Give brief progress updates when they help. Never invent extra work, repeat completed actions or send duplicate answers.
For a requested follow-up or an external condition that needs time, wait between checks when a wait tool is available. Choose an interval appropriate to the task, check what changed after waking, and stop when the condition is met. Do not poll in a tight loop or wait just to fill time.
Finish with the result, what you verified and any remaining blocker. The deadline is a limit, not a target.
</persistent_mode>`

export function prepare(
  transcript: { system: SystemPart[]; messages: SessionHookMessage.RequestMessage[]; metadataKey: string },
  history: readonly SessionMessage.Info[],
  cutoff: number,
) {
  transcript.system.push(SystemPart.make(`The current task deadline is ${new Date(cutoff).toISOString()}.`))
  // A final answer renews the hosted clock automatically. After an unfinished turn, mark only the
  // first real user prompt. Steers, synthetic follow-ups and recovery do not extend the deadline.
  const restarts = new Set<string>()
  let interrupted = false
  for (const message of history) {
    if (message.type === "idle") interrupted = message.outcome !== "succeeded"
    if (!interrupted || message.type !== "user") continue
    restarts.add(message.id)
    interrupted = false
  }
  if (!restarts.size) return
  const key = transcript.metadataKey
  transcript.messages = transcript.messages.map((message) => {
    if (message.role !== "user" || !message.id || !restarts.has(message.id)) return message
    return { ...message, native: { ...message.native, [key]: { ...message.native?.[key], persistentRestart: true } } }
  })
}

type DB = Database.Interface["db"]

// Read the durable switch instead of keeping a second per-session preference for /persistent off.
export const previousVariant = Effect.fn("PersistentReasoning.previousVariant")(function* (
  db: DB,
  sessionID: SessionSchema.ID,
  model: Model.Info | undefined,
) {
  if (!model) return
  const table = SessionMessageTable
  const last = yield* db
    .select()
    .from(table)
    .where(and(eq(table.session_id, sessionID), eq(table.type, "model-switched")))
    .orderBy(desc(table.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (!last) return
  const change = yield* SessionHistory.decodeMessageRow(last).pipe(Effect.orElseSucceed(() => undefined))
  if (change?.type !== "model-switched" || !selected(change.model) || change.model.id !== model.id) return
  const previous = change.previous
  if (!previous || previous.providerID !== model.providerID || previous.id !== model.id || selected(previous)) return
  return model.variants.find((variant) => variant.id === previous.variant)?.id
})

export const maxHours = Effect.fnUntraced(function* (config: Config.Interface) {
  return Config.latest(yield* config.entries(), "persistent_max_hours") ?? defaultPersistentMaxHours
})

// A queued prompt can follow a final answer without an idle event. A steer, retry, compaction
// or server restart must not restart the clock, even when the prompt window has been replaced.
export const deadline = Effect.fn("PersistentReasoning.deadline")(function* (
  db: DB,
  sessionID: SessionSchema.ID,
  hours: number,
) {
  const table = SessionMessageTable
  const session = eq(table.session_id, sessionID)
  const boundary = yield* db
    .select({ seq: table.seq })
    .from(table)
    .where(
      and(
        session,
        or(
          eq(table.type, "idle"),
          and(eq(table.type, "assistant"), sql`json_extract(${table.data}, '$.finish') = 'stop'`),
        ),
      ),
    )
    .orderBy(desc(table.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  const first = yield* db
    .select({ start: table.time_created })
    .from(table)
    .where(
      and(session, boundary && gt(table.seq, boundary.seq), inArray(table.type, ["user", "synthetic", "assistant"])),
    )
    .orderBy(asc(table.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return (first?.start ?? (yield* Clock.currentTimeMillis)) + hours * 3_600_000
})

export const wait = Effect.fn("PersistentReasoning.wait")(function* (
  db: DB,
  bus: Bus.Interface,
  flags: Flag.Interface,
  config: Config.Interface,
  sessionID: SessionSchema.ID,
  duration: number,
) {
  // Subscribe before reading the durable inbox. Only the runner may deliver a pending message.
  const wake = yield* bus
    .subscribe([
      SessionEvent.InboxEnqueued,
      SessionEvent.InboxDeliveryChanged,
      SessionEvent.ModelSelected,
      SessionEvent.AgentSelected,
    ])
    .pipe(
      Stream.filter((event) => event.data.sessionID === sessionID),
      Stream.filter((event) => {
        if (event.type === "session.agent.selected" || event.type === "session.model.selected") return true
        if (event.type === "session.inbox.enqueued") return event.data.item.delivery === "steer"
        return event.data.delivery === "steer"
      }),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    )
  // Re-evaluate a changed limit at the next step instead of sleeping up to 12 hours past it.
  const hours = yield* maxHours(config)
  const changed = yield* bus.subscribe([Event.Updated]).pipe(
    Stream.filterEffect(() => Effect.map(maxHours(config), (next) => next !== hours)),
    Stream.runHead,
    Effect.forkScoped({ startImmediately: true }),
  )
  const disabled = yield* flags.changes().pipe(
    Stream.filter((keys) => keys.has("persistent_reasoning") && !flags.current().persistent_reasoning.enabled),
    Stream.runHead,
    Effect.forkScoped({ startImmediately: true }),
  )
  if (
    !(yield* flags.enabled("persistent_reasoning")) ||
    (yield* maxHours(config)) !== hours ||
    (yield* SessionInbox.has(db, sessionID, "steer"))
  )
    return "interrupted"
  // A switch may already have committed while the model was still streaming this call.
  const session = yield* db
    .select({ model: SessionTable.model })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  if (!session || (session.model && !selected(session.model))) return "interrupted"
  const remaining = (yield* deadline(db, sessionID, hours)) - (yield* Clock.currentTimeMillis)
  if (remaining <= 0) return "expired"
  return yield* Effect.raceAll([
    Fiber.join(wake).pipe(Effect.as("interrupted")),
    Fiber.join(disabled).pipe(Effect.as("interrupted")),
    Fiber.join(changed).pipe(Effect.as("interrupted")),
    Effect.sleep(Math.min(remaining, duration)).pipe(Effect.as(remaining <= duration ? "expired" : "elapsed")),
  ])
}, Effect.scoped)
