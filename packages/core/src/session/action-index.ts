export * as ActionIndex from "./action-index.js"

import { and, desc, eq, inArray, lt, sql } from "drizzle-orm"
import { Effect, Option } from "effect"
import type { Session } from "@opencode/schema/session"
import { ActionTrail } from "@opencode/util/action-trail"
import { DatabaseBatch } from "../database/batch.js"
import type { Database } from "../database/database.js"
import { Flag } from "../flag.js"
import { ActionEvidence } from "./action-evidence.js"
import { SessionHistory } from "./history.js"
import type { SessionMessage } from "./message.js"
import { SessionActionTable, SessionMessageTable } from "./sql.js"

type DB = Database.Interface["db"]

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
  const groups = ActionEvidence.extract(message)
  yield* db.delete(SessionActionTable).where(eq(SessionActionTable.message_id, messageID)).run().pipe(Effect.orDie)
  if (!groups.size) return

  const goal = yield* db
    .select({
      id: SessionMessageTable.id,
      type: SessionMessageTable.type,
      text: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.text')`,
    })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        lt(SessionMessageTable.seq, row.seq),
        inArray(SessionMessageTable.type, ["user", "synthetic", "location-switched"]),
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  const prompt = goal?.type === "user" ? goal : undefined
  const goalText = ActionTrail.excerpt(prompt?.text ?? "", 512)
  const rows = Array.from(groups, ([target, evidence]) => ({
    session_id: sessionID,
    goal_id: prompt?.id ?? messageID,
    message_id: messageID,
    seq: row.seq,
    target,
    evidence,
    terms: [
      goalText,
      target,
      ...evidence.flatMap((e) => [e.tool, e.status, e.attempt, e.change, e.result, e.exit?.toString()]),
    ]
      .filter(Boolean)
      .join("\n")
      .toLowerCase(),
  }))
  for (const batch of DatabaseBatch.insertBatches(SessionActionTable, rows))
    yield* db.insert(SessionActionTable).values(batch).run().pipe(Effect.orDie)
})
