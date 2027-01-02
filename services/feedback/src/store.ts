import { catalog } from "./catalog"

export type Decision = "auto" | "default" | "improve" | "optional" | "remove"
export type Policy = { likes: number; percent: number }
export type Choice = "like" | "improve" | "optional" | "remove" | "other" | "clear"
export type Vote = { key: string; voter: string; choice: Choice; note: string }
type Counts = {
  key: string
  likes: number
  dislikes: number
  improve: number
  optional: number
  remove: number
  decision: Decision
  promoted: number
}

const empty = { likes: 0, dislikes: 0, improve: 0, optional: 0, remove: 0, decision: "auto", promoted: 0 } as const

function state(row: Counts, eligible: boolean) {
  if (row.decision === "remove") return "removed"
  if (row.decision === "default" || (row.decision === "auto" && row.promoted)) return eligible ? "default" : "review"
  return "option"
}

function item(row: Counts) {
  const feature = catalog.get(row.key)!
  return { ...feature, ...row, status: state(row, feature.eligible) }
}

export type Feature = ReturnType<typeof item>

export function summary({ key, likes, dislikes, status }: Feature) {
  return { key, likes, dislikes, status }
}

export async function board(db: D1Database) {
  const [rules, rows] = await db.batch<Policy | Counts>([
    db.prepare("SELECT likes, percent FROM policy WHERE id = 1"),
    db.prepare("SELECT * FROM feature"),
  ])
  const counts = new Map((rows.results as Counts[]).map((row) => [row.key, row]))
  const features = Array.from(catalog.keys(), (key) => item(counts.get(key) ?? { ...empty, key }))
  features.sort((a, b) => b.likes + b.dislikes - (a.likes + a.dislikes))
  return { policy: rules.results[0] as Policy, features }
}

// The threshold is a one-way graduation, not a toggle that flaps on the next ballot.
// Only the owner can reset it or put the feature on hold.
const promote = `UPDATE feature SET promoted = 1 WHERE decision = 'auto' AND promoted = 0
  AND likes >= (SELECT likes FROM policy)
  AND 100 * likes >= (likes + dislikes) * (SELECT percent FROM policy)`

export function setPolicy(db: D1Database, policy: Policy) {
  return db.batch([
    db.prepare("UPDATE policy SET likes = ?, percent = ? WHERE id = 1").bind(policy.likes, policy.percent),
    db.prepare(promote),
  ])
}

export function decide(db: D1Database, key: string, decision: Decision) {
  return db.batch([
    db
      .prepare(
        `INSERT INTO feature (key, decision) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET decision = excluded.decision, promoted = 0`,
      )
      .bind(key, decision),
    db.prepare(`${promote} AND key = ?`).bind(key),
  ])
}

export function hasVote(db: D1Database, key: string, digest: string) {
  return db.prepare("SELECT 1 FROM ballot WHERE feature = ? AND voter = ?").bind(key, digest).first()
}

export async function save(db: D1Database, vote: Vote, digest: string) {
  const { key, choice, note } = vote
  // D1 batches are transactional. Explicit deletion always runs the decrement trigger,
  // even when recursive triggers are disabled (unlike INSERT OR REPLACE).
  const statements = [
    db.prepare("INSERT OR IGNORE INTO feature (key) VALUES (?)").bind(key),
    db.prepare("DELETE FROM ballot WHERE feature = ? AND voter = ?").bind(key, digest),
  ]
  if (choice !== "clear") {
    statements.push(
      db
        .prepare("INSERT INTO ballot (feature, voter, choice, note, updated) VALUES (?, ?, ?, ?, ?)")
        .bind(key, digest, choice, note, Date.now()),
    )
  }
  statements.push(
    db.prepare(`${promote} AND key = ?`).bind(key),
    db.prepare("SELECT * FROM feature WHERE key = ?").bind(key),
  )
  const result = await db.batch<Counts>(statements)
  return summary(item(result.at(-1)!.results[0]!))
}

export type Survey = { choice: Exclude<Choice, "clear" | "like">; note: string; updated: number }
export const pageSize = 30

export async function surveys(db: D1Database, key: string, page: number) {
  const result = await db
    .prepare(
      `SELECT choice, note, updated FROM ballot WHERE feature = ? AND choice != 'like'
    ORDER BY updated DESC, rowid DESC LIMIT ? OFFSET ?`,
    )
    .bind(key, pageSize, (page - 1) * pageSize)
    .all<Survey>()
  return result.results
}
