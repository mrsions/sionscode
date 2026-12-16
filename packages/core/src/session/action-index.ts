export * as ActionIndex from "./action-index.js"

import { and, asc, desc, eq, gt, inArray, lt, sql } from "drizzle-orm"
import { Effect, Option } from "effect"
import type { Session } from "@opencode/schema/session"
import { ActionTrail } from "@opencode/util/action-trail"
import { DatabaseBatch } from "../database/batch.js"
import type { Database } from "../database/database.js"
import { Flag } from "../flag.js"
import { ActionEvidence } from "./action-evidence.js"
import { SessionHistory } from "./history.js"
import type { SessionMessage } from "./message.js"
import { TodoTimeline } from "./todo-timeline.js"
import { SessionActionPlanTable, SessionActionTable, SessionMessageTable } from "./sql.js"

type DB = Database.Interface["db"]

const p = SessionActionPlanTable

/** Appending a snapshot needs only its predecessor. If an old message changes,
 * replay the later lists (not the tool logs) to repair identities and ownership.
 * Actions resolve their owner at read time, so edits never leave stale links. */
const plans = Effect.fnUntraced(function* (
  db: DB,
  row: typeof SessionMessageTable.$inferSelect,
  message: SessionMessage.Assistant,
) {
  const updates = message.content.flatMap((part, index) => {
    const todos = TodoTimeline.snapshot(part)
    return todos ? [{ part: index, todos }] : []
  })
  const removed = yield* db
    .delete(p)
    .where(eq(p.message_id, row.id))
    .returning({ part: p.part })
    .all()
    .pipe(Effect.orDie)
  if (!updates.length && !removed.length) return

  const session = eq(p.session_id, row.session_id)
  const prior = yield* db
    .select({ items: p.items })
    .from(p)
    .where(and(session, lt(p.seq, row.seq)))
    .orderBy(desc(p.seq), desc(p.part))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  const later = yield* db
    .select()
    .from(p)
    .where(and(session, gt(p.seq, row.seq)))
    .orderBy(asc(p.seq), asc(p.part))
    .all()
    .pipe(Effect.orDie)
  let items = prior?.items ?? []
  const rows = [
    ...updates.map(({ part, todos }) => ({ message_id: row.id, seq: row.seq, part, todos })),
    ...later.map(({ message_id, seq, part, items }) => ({ message_id, seq, part, todos: items })),
  ].map(({ message_id, seq, part, todos }) => {
    const next = TodoTimeline.advance(items, todos, message_id, part)
    items = next.items
    return {
      session_id: row.session_id,
      message_id,
      seq,
      part,
      items: items.map((item) => ({ ...item })),
      owner: next.owner?.id ?? null,
      terms: next.owner ? `${next.owner.id}\n${next.owner.content}`.toLowerCase() : null,
    }
  })
  if (later.length)
    yield* db
      .delete(p)
      .where(and(session, gt(p.seq, row.seq)))
      .run()
      .pipe(Effect.orDie)
  for (const batch of DatabaseBatch.insertBatches(p, rows)) yield* db.insert(p).values(batch).run().pipe(Effect.orDie)
})

/** Derive evidence in the event transaction, from the same transcript that recall reads. A delayed
 * result belongs to the prompt before its source step, not the latest prompt at completion. */
export const project = Effect.fnUntraced(function* (db: DB, sessionID: Session.ID, messageID: SessionMessage.ID) {
  const flags = yield* Effect.serviceOption(Flag.Service)
  if (Option.isNone(flags) || !(yield* flags.value.enabled("action_memory"))) return
  const row = yield* db
    .select()
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.id, messageID), eq(SessionMessageTable.session_id, sessionID)))
    .get()
    .pipe(Effect.orDie)
  if (!row) return
  const [source] = yield* SessionHistory.withParts(db, [row])
  const message = SessionHistory.decodeMessageRowSync(source!)
  if (message.type !== "assistant" && message.type !== "shell") return
  if (message.time.completed === undefined) return
  if (message.type === "assistant") yield* plans(db, row, message)
  const groups = ActionEvidence.extract(message)
  yield* db.delete(SessionActionTable).where(eq(SessionActionTable.message_id, messageID)).run().pipe(Effect.orDie)
  if (!groups.size) return

  // Compactions and agent/model switches reset Todo ownership, but do not
  // change how requests are grouped when the preference is off.
  const scope = and(eq(SessionMessageTable.session_id, sessionID), lt(SessionMessageTable.seq, row.seq))
  const boundary = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(
      and(
        scope,
        inArray(SessionMessageTable.type, [
          "user",
          "synthetic",
          "location-switched",
          "agent-switched",
          "model-switched",
          "compaction",
        ]),
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  const goal = yield* db
    .select({
      id: SessionMessageTable.id,
      type: SessionMessageTable.type,
      text: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.text')`,
    })
    .from(SessionMessageTable)
    .where(and(scope, inArray(SessionMessageTable.type, ["user", "synthetic", "location-switched"])))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  const prompt = goal?.type === "user" ? goal : undefined
  const goalText = ActionTrail.excerpt(prompt?.text ?? "", 512)
  const rows = Array.from(groups, ([part, targets]) =>
    Array.from(targets, ([target, evidence]) => ({
      part,
      boundary: boundary?.seq ?? -1,
      session_id: sessionID,
      goal_id: prompt?.id ?? messageID,
      message_id: messageID,
      seq: row.seq,
      target,
      evidence,
      // Always reserve line one for the single-line request excerpt.
      terms: [
        goalText,
        target,
        ...evidence.flatMap((e) => [e.tool, e.status, e.attempt, e.change, e.result, e.exit?.toString()]),
      ]
        .join("\n")
        .toLowerCase(),
    })),
  ).flat()
  for (const batch of DatabaseBatch.insertBatches(SessionActionTable, rows))
    yield* db.insert(SessionActionTable).values(batch).run().pipe(Effect.orDie)
})
