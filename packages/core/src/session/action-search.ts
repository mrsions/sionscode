export * as ActionSearch from "./action-search.js"

import { and, desc, eq, inArray, sql } from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { Effect, Option, Schema } from "effect"
import { Project } from "@opencode/schema/project"
import { Session } from "@opencode/schema/session"
import { ActionTrail } from "@opencode/util/action-trail"
import type { Database } from "../database/database.js"
import { Flag } from "../flag.js"
import type { TodoTimeline } from "./todo-timeline.js"
import { ActionEvidence } from "./action-evidence.js"
import { SessionMessage } from "./message.js"
import { SessionActionPlanTable, SessionActionTable, SessionMessageTable, SessionTable } from "./sql.js"

type DB = Database.Interface["db"]

export const Input = Schema.Struct({
  query: Schema.optionalKey(Schema.String).annotate({
    description:
      "Task ID or words in the task, goal, file, symbol, attempt, error or outcome. Omit for recent actions.",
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
type IndexedStep = typeof Step.Type & ActionEvidence.Entry

const Task = Schema.Struct({
  id: Schema.String,
  source: SessionMessage.ID,
  content: Schema.String,
  status: Schema.Literals(["in_progress", "pending", "completed", "cancelled", "removed", "implicit"]),
})

export const Output = Schema.Struct({
  actions: Schema.Array(
    Schema.Struct({
      sessionID: Session.ID,
      goalID: SessionMessage.ID,
      goal: Schema.String,
      task: Schema.optionalKey(Task),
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
function visible(seq: typeof p.seq | typeof a.seq) {
  return sql`(${SessionTable.revert} is null or ${seq} < (
    select boundary.seq from ${SessionMessageTable} as boundary
    where boundary.session_id = ${SessionTable.id}
    and boundary.id = json_extract(${SessionTable.revert}, '$.messageID')
  ))`
}

const goal = alias(SessionMessageTable, "goal")
const a = SessionActionTable
const m = SessionMessageTable
const p = SessionActionPlanTable

/** A plan may close, disappear or resume outside the requested date range.
 * Resolve state from visible snapshots, not the state at the time of an edit. */
const states = Effect.fnUntraced(function* (db: DB, caller: Session.ID, sessions: Session.ID[]) {
  const tasks = new Map<string, TodoTimeline.Task>()
  if (!sessions.length) return tasks
  const plans = yield* db
    .select({ session: p.session_id, items: p.items })
    .from(p)
    .innerJoin(SessionTable, eq(SessionTable.id, p.session_id))
    .where(and(project(caller), visible(p.seq), inArray(p.session_id, sessions)))
    .orderBy(desc(p.seq), desc(p.part))
    .all()
    .pipe(Effect.orDie)
  const seen = new Set<Session.ID>()
  for (const plan of plans) {
    for (const task of plan.items) {
      if (tasks.has(task.id)) continue
      const removed = seen.has(plan.session) && (task.status === "pending" || task.status === "in_progress")
      tasks.set(task.id, removed ? { ...task, status: "removed" } : task)
    }
    seen.add(plan.session)
  }
  return tasks
})

// Match across steps of one goal: the symptom, failed attempt and fix can occur in different messages.
export const search = Effect.fn("ActionSearch.search")(function* (
  db: DB,
  caller: Session.ID,
  input: typeof Input.Type,
): Effect.fn.Return<Output> {
  const flags = yield* Effect.serviceOption(Flag.Service)
  const config = Option.getOrUndefined(flags)?.current()
  const todo = config?.action_memory.enabled && config.todo.enabled && config.todo_memory.enabled
  // Use the last preceding snapshot, even if it cleared the owner. The indexed
  // range excludes previous requests and later parts of the same message.
  const plan = todo
    ? sql`${p}.rowid = (
        select prior.rowid from ${p} as prior
        where prior.session_id = ${a.session_id} and prior.seq > ${a.boundary}
          and (prior.seq, prior.part) < (${a.seq}, ${a.part})
        order by prior.seq desc, prior.part desc limit 1
      )`
    : sql`${p}.rowid = null`
  const key = sql<string>`coalesce(${p.owner}, ${a.goal_id})`
  const query = input.query?.trim()
  const owner = todo && query && /^msg_\S+:\d+:\d+$/.test(query) ? query : undefined
  const words = owner ? [] : Array.from(new Set(query?.toLowerCase().split(/\s+/).filter(Boolean))).slice(0, 12)
  // The request occupies the first line of new index entries. With a known
  // owner, search its label instead: one prompt can name many unrelated tasks.
  const terms = sql`case when ${p.owner} is null then ${a.terms}
    else ${p.terms} || substr(${a.terms}, instr(${a.terms}, char(10))) end`
  const score = words.length
    ? sql<number>`${sql.join(
        words.map((word) => sql`max(instr(${terms}, ${word}) > 0)`),
        sql` + `,
      )}`
    : sql<number>`0`
  const filter = and(
    project(caller),
    visible(a.seq),
    owner ? eq(p.owner, owner) : undefined,
    input.since ? sql`${m.time_created} >= strftime('%s', ${input.since}) * 1000` : undefined,
    input.before ? sql`${m.time_created} < strftime('%s', ${input.before}) * 1000` : undefined,
  )
  const hits = yield* db
    .select({ id: key, owner: p.owner, session: a.session_id })
    .from(SessionTable)
    .innerJoin(a, eq(a.session_id, SessionTable.id))
    .innerJoin(m, eq(m.id, a.message_id))
    .leftJoin(p, plan)
    .where(filter)
    .groupBy(key)
    .having(words.length ? sql`${score} > 0` : undefined)
    .orderBy(...(words.length ? [desc(score)] : []), desc(sql`max(${m.time_created})`), desc(key))
    .limit(Math.max(1, Math.min(20, input.limit ?? 5)))
    .all()
    .pipe(Effect.orDie)
  if (!hits.length) return { actions: [] }

  const sessions = new Set(hits.flatMap((hit) => (hit.owner ? [hit.session] : [])))
  const tasks = yield* states(db, caller, [...sessions])
  const rows = yield* db
    .select({
      sessionID: a.session_id,
      id: key,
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
    .leftJoin(p, plan)
    .innerJoin(goal, eq(goal.id, a.goal_id))
    .where(
      and(
        filter,
        inArray(
          a.session_id,
          hits.map((hit) => hit.session),
        ),
        inArray(
          key,
          hits.map((hit) => hit.id),
        ),
      ),
    )
    .all()
    .pipe(Effect.orDie)
  return {
    actions: hits.flatMap(({ id }) => {
      const group = rows.filter((row) => row.id === id)
      const task = tasks.get(id)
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
      if (!steps.length) return []
      const selected = selectSteps(steps, words)
      return [
        {
          sessionID: first.sessionID,
          goalID: task?.source ?? first.goalID,
          goal: ActionTrail.excerpt(task?.content ?? first.goal ?? "", 512),
          ...(task ? { task } : {}),
          steps: selected,
          omitted: steps.length - selected.length,
        },
      ]
    }),
  }
})

// Neighbouring edits are evidence, not proof that they caused or resolved a failure. A shell
// check has no file target, so its changes are scoped to this task or request. Other targets stay local.
function links(steps: IndexedStep[]) {
  const changes = new Map<string, number>()
  const checks = new Map<string, number>()
  const failures = new Map<number, { precedingChange?: number; followingChange?: number; recheck?: number }>()
  const remember = (step: IndexedStep, i: number) => {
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
    const command = step.tool === "shell" ? step.commandHash : undefined
    if (failure) {
      const next = changes.get(step.target)
      if (command) failure.recheck = checks.get(command)
      if (next !== undefined && next < (failure.recheck ?? steps.length)) failure.followingChange = next
    }
    if (command && step.exit !== undefined && (step.status === "completed" || step.status === "failed"))
      checks.set(command, i)
    remember(step, i)
  }
  return failures
}

function selectSteps(steps: IndexedStep[], words: string[]) {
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
    const { commandHash: _, ...step } = steps[i]!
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
