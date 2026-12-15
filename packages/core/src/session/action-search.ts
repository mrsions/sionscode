export * as ActionSearch from "./action-search.js"

import { and, desc, eq, inArray, sql } from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { Effect, Schema } from "effect"
import { Project } from "@opencode/schema/project"
import { Session } from "@opencode/schema/session"
import { ActionTrail } from "@opencode/util/action-trail"
import type { Database } from "../database/database.js"
import { ActionEvidence } from "./action-evidence.js"
import { SessionMessage } from "./message.js"
import { SessionActionTable, SessionMessageTable, SessionTable } from "./sql.js"

type DB = Database.Interface["db"]

export const Input = Schema.Struct({
  query: Schema.optionalKey(Schema.String).annotate({
    description: "Words in the goal, file, symbol, attempt, error or outcome. Omit for recent actions.",
  }),
  since: Schema.optionalKey(Schema.String).annotate({ description: "Earliest action date, YYYY-MM-DD (UTC)." }),
  before: Schema.optionalKey(Schema.String).annotate({ description: "Exclusive upper date, YYYY-MM-DD (UTC)." }),
  limit: Schema.optionalKey(Schema.Int).annotate({ description: "Number of goals, default 5, maximum 20." }),
})

const Step = Schema.Struct({
  messageID: SessionMessage.ID,
  time: Schema.String,
  target: Schema.String,
  ...ActionEvidence.Entry.fields,
  precedingChange: Schema.optionalKey(Schema.Int),
  followingChange: Schema.optionalKey(Schema.Int),
  recheck: Schema.optionalKey(Schema.Int),
})
type Step = typeof Step.Type

export const Output = Schema.Struct({
  actions: Schema.Array(
    Schema.Struct({
      sessionID: Session.ID,
      goalID: SessionMessage.ID,
      goal: Schema.String,
      steps: Schema.Array(Step),
      omitted: Schema.Int,
    }),
  ),
})
export type Output = typeof Output.Type

/** Derive the boundary from the calling session, never from an ID supplied by the model. */
export function project(caller: Session.ID) {
  return sql`exists (select 1 from ${SessionTable} as caller
    where caller.id = ${caller} and caller.project_id = ${SessionTable.project_id}
    and (caller.project_id <> ${Project.ID.global} or caller.directory = ${SessionTable.directory}))`
}

/** A staged revert keeps the rows until commit. Hide the boundary and its entire tail. */
export function visible() {
  return sql`(${SessionTable.revert} is null or ${SessionActionTable.seq} < (
    select boundary.seq from ${SessionMessageTable} as boundary
    where boundary.session_id = ${SessionTable.id}
    and boundary.id = json_extract(${SessionTable.revert}, '$.messageID')
  ))`
}

const goal = alias(SessionMessageTable, "goal")
const a = SessionActionTable
const m = SessionMessageTable

// Match across steps of one goal: the symptom, failed attempt and fix can occur in different messages.
export const search = Effect.fn("ActionSearch.search")(function* (
  db: DB,
  caller: Session.ID,
  input: typeof Input.Type,
): Effect.fn.Return<Output> {
  const words = Array.from(new Set(input.query?.trim().toLowerCase().split(/\s+/).filter(Boolean))).slice(0, 12)
  const score = words.length
    ? sql<number>`${sql.join(
        words.map((word) => sql`max(instr(${a.terms}, ${word}) > 0)`),
        sql` + `,
      )}`
    : sql<number>`0`
  const filter = and(
    project(caller),
    visible(),
    input.since ? sql`${m.time_created} >= strftime('%s', ${input.since}) * 1000` : undefined,
    input.before ? sql`${m.time_created} < strftime('%s', ${input.before}) * 1000` : undefined,
  )
  const hits = yield* db
    .select({ id: a.goal_id })
    .from(SessionTable)
    .innerJoin(a, eq(a.session_id, SessionTable.id))
    .innerJoin(m, eq(m.id, a.message_id))
    .where(filter)
    .groupBy(a.goal_id)
    .having(words.length ? sql`${score} > 0` : undefined)
    .orderBy(...(words.length ? [desc(score)] : []), desc(sql`max(${m.time_created})`), desc(a.goal_id))
    .limit(Math.max(1, Math.min(20, input.limit ?? 5)))
    .all()
    .pipe(Effect.orDie)
  if (!hits.length) return { actions: [] }

  const rows = yield* db
    .select({
      sessionID: a.session_id,
      goalID: a.goal_id,
      messageID: a.message_id,
      goal: sql<string | null>`substr(json_extract(${goal.data}, '$.text'), 1, 512)`,
      time: m.time_created,
      target: a.target,
      evidence: a.evidence,
      seq: a.seq,
    })
    .from(a)
    .innerJoin(SessionTable, eq(SessionTable.id, a.session_id))
    .innerJoin(m, eq(m.id, a.message_id))
    .innerJoin(goal, eq(goal.id, a.goal_id))
    .where(
      and(
        filter,
        inArray(
          a.goal_id,
          hits.map((hit) => hit.id),
        ),
      ),
    )
    .all()
    .pipe(Effect.orDie)
  return {
    actions: hits.flatMap(({ id }) => {
      const group = rows.filter((row) => row.goalID === id)
      const first = group[0]
      if (!first) return []
      const steps = group
        .flatMap((row) =>
          row.evidence.map((entry) => ({
            seq: row.seq,
            messageID: row.messageID,
            time: new Date(row.time).toISOString(),
            target: row.target,
            ...entry,
          })),
        )
        .sort((left, right) => left.seq - right.seq || (left.index ?? 0) - (right.index ?? 0))
        .map(({ seq: _, ...step }) => step)
      const selected = selectSteps(steps, words)
      return [
        {
          sessionID: first.sessionID,
          goalID: id,
          goal: ActionTrail.excerpt(first.goal ?? "", 512),
          steps: selected,
          omitted: steps.length - selected.length,
        },
      ]
    }),
  }
})

// Neighbouring edits are evidence, not proof that they caused or resolved a failure. A shell
// check has no file target, so its changes are scoped to the request. Other targets stay local.
function links(steps: Step[]) {
  const changes = new Map<string, number>()
  const checks = new Map<string, number>()
  const failures = new Map<number, { precedingChange?: number; followingChange?: number; recheck?: number }>()
  const remember = (step: Step, i: number) => {
    if (step.status !== "completed" || !["edit", "write", "added", "modified", "deleted"].includes(step.tool)) return
    changes.set(step.target, i)
    changes.set("", i)
  }
  for (const [i, step] of steps.entries()) {
    if (step.status === "failed") failures.set(i, { precedingChange: changes.get(step.target) })
    remember(step, i)
  }
  changes.clear()
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i]!
    const failure = failures.get(i)
    if (failure) {
      const next = changes.get(step.target)
      if (step.tool === "shell" && step.attempt) failure.recheck = checks.get(step.attempt)
      if (next !== undefined && next < (failure.recheck ?? steps.length)) failure.followingChange = next
    }
    if (step.tool === "shell" && step.attempt && step.exit !== undefined) checks.set(step.attempt, i)
    remember(step, i)
  }
  return failures
}

function selectSteps(steps: Step[], words: string[]) {
  const failures = links(steps)
  const matches = steps.map((step) => {
    const text = [step.target, step.attempt, step.change, step.result, step.tool, step.status, step.exit]
      .join("\n")
      .toLowerCase()
    return words.some((word) => text.includes(word))
  })
  const keep = new Set<number>()
  const add = (i?: number) => {
    if (i !== undefined && keep.size < 16) keep.add(i)
  }
  add(steps.length - 1)
  // Reserve room for the matching failure chains before a long run of repeated reads.
  for (const relevant of [true, false]) {
    for (let i = steps.length - 1; i >= 0 && keep.size < 16; i--) {
      const failure = failures.get(i)
      if (!failure) continue
      const chain = [i, failure.precedingChange, failure.followingChange, failure.recheck]
      if (chain.some((n) => n !== undefined && matches[n]) === relevant) chain.forEach(add)
    }
    if (relevant) for (let i = steps.length - 1; i >= 0 && keep.size < 16; i--) if (matches[i]) add(i)
  }
  add(0)
  for (let i = steps.length - 1; i >= 0 && keep.size < 16; i--) add(i)
  const selected = Array.from(keep).sort((a, b) => a - b)
  const positions = new Map(selected.map((index, i) => [index, i]))
  return selected.map((i) => {
    const step = steps[i]!
    const failure = failures.get(i)
    if (!failure) return step
    const refs: Partial<Record<keyof typeof failure, number>> = {}
    for (const key of ["precedingChange", "followingChange", "recheck"] as const) {
      const index = failure[key]
      if (index !== undefined && positions.has(index)) refs[key] = positions.get(index)
    }
    return { ...step, ...refs }
  })
}
