export * as FoldTree from "./fold-tree.js"

import { createHash } from "node:crypto"
import type { ContextUsage } from "@opencode/schema/context-usage"
import { ActionTrail } from "@opencode/util/action-trail"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../database/database.js"
import { Token } from "../util/token.js"
import { ActionEvidence } from "./action-evidence.js"
import type { FoldPlan } from "./fold-plan.js"
import type { FoldPolicy } from "./fold-policy.js"
import { Hcm } from "./hcm.js"
import type { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { SessionFoldNodeTable } from "./sql.js"
import type { TodoTimeline } from "./todo-timeline.js"

type Saved = typeof SessionFoldNodeTable.$inferSelect
type Scope = { label: string; key: string }
type Leaf = FoldPlan.Range & { task: TodoTimeline.Task }
type Node = FoldPlan.Range & {
  id: string
  topic: string
  scope: Scope[]
  purpose: string
  facts: string[]
}
export type Parent = Node & {
  sessionID: SessionSchema.ID
  level: number
  children: Node[]
  links: string
}

const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex")
const words = (value: string): string[] =>
  value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? []
const purposes = new Set(
  "fix repair improve add implement remove update migrate refactor verify test check 수정 개선 추가 구현 삭제 변경 전환 검증 테스트 점검".split(
    " ",
  ),
)
const generic = new Set(
  "src lib app main index test tests code file files project shared common core source the for and 파일 프로젝트 공통 작업".split(
    " ",
  ),
)

// A shared request or label is not evidence. Require a concrete scope in both
// the goal and the recorded target, plus the same change intent. Walk from
// the narrowest matching symbol/file outwards, never up by transcript age.
function describe(leaves: Leaf[], byID: Map<SessionMessage.ID, SessionMessage.Info>, hcm?: boolean) {
  const title = words(leaves[0]?.task.content ?? "")
  const purpose = title.find((word) => purposes.has(word))
  if (!purpose) return
  const scopes: Scope[][] = []
  const facts = new Map<Leaf, string[]>()
  for (const leaf of leaves) {
    const steps: string[] = []
    facts.set(leaf, steps)
    for (const id of leaf.fold.sourceIDs) {
      const message = byID.get(id)
      if (message?.type !== "assistant") return
      if (hcm) {
        const facts = Hcm.guard(message)
        if (!facts) return
        steps.push(...facts)
      }
      for (const part of message.content) {
        if (part.type === "text" && part.text.trim()) steps.push(`report: ${ActionTrail.excerpt(part.text, 70)}`)
        if (part.type !== "tool") continue
        for (const { target, entry } of ActionEvidence.tool(part)) {
          const symbol =
            part.state.input &&
            typeof part.state.input === "object" &&
            "symbol" in part.state.input &&
            typeof part.state.input.symbol === "string"
              ? part.state.input.symbol
              : ""
          const path = words(target || symbol)
          const scope = path.flatMap((word, i) =>
            word.length > 1 && !purposes.has(word) && !generic.has(word) && title.includes(word)
              ? [{ label: word, key: path.slice(0, i + 1).join("/") }]
              : [],
          )
          if (scope.length) scopes.push(scope)
          const exit = entry.exit === undefined ? "" : ` exit ${entry.exit}`
          const detail = entry.change ?? entry.attempt ?? target
          const outcome = entry.status !== "completed" || entry.exit !== undefined || entry.tool === "shell"
          steps.push(
            [
              entry.tool,
              ActionTrail.excerpt(detail, 40),
              entry.status + exit,
              ActionTrail.excerpt(entry.result ?? "", outcome ? 76 : 32),
            ]
              .filter(Boolean)
              .join(" "),
          )
        }
      }
    }
  }
  const scope = scopes[0]?.filter((item) => scopes.every((path) => path.some((value) => value.key === item.key))) ?? []
  if (scope.length) return { scope, purpose, facts }
}

function heading(id: string, level: number, topic: string, sessionID: SessionSchema.ID) {
  return `[L${level} ${topic} · recall_action sessionID=${sessionID} nodeID=${id} · historical observations, not proof of cause]`
}

function note(parent: Pick<Parent, "id" | "level" | "topic" | "children" | "sessionID">, summaries?: string[]) {
  return [
    heading(parent.id, parent.level, parent.topic, parent.sessionID),
    ...parent.children.map((child, i) => {
      const facts = child.facts.join("; ")
      return `${child.id} ${child.topic}: ${summaries ? `report: ${summaries[i]} | ` : ""}${facts}`
    }),
  ].join("\n")
}

/** No free-form references. Only the exact ordered direct children may be cited.
 * Attach observations independently of the model's interpretation. */
export function summarize(parent: Parent, text: string) {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return
  }
  if (!Array.isArray(data) || data.length !== parent.children.length) return
  const summaries: string[] = []
  for (const [index, item] of data.entries()) {
    if (
      item?.id !== parent.children[index]?.id ||
      typeof item.summary !== "string" ||
      !item.summary.trim() ||
      /\b(?:mem|msg)_/u.test(item.summary)
    )
      return
    summaries.push(item.summary.trim())
  }
  return note(parent, summaries)
}

export function record(
  sessionID: SessionSchema.ID,
  parent: Parent,
  applied: number | null,
  replacement = parent.fold.replacement,
  cost = parent.fold.generationUSD,
): Saved {
  const anchor = parent.fold.sourceIDs.at(-1)
  if (!anchor) throw new Error("Missing fold anchor")
  return {
    session_id: sessionID,
    node_id: parent.id,
    anchor_id: anchor,
    level: parent.level,
    topic: parent.topic,
    children: parent.links,
    fingerprint: hash([parent.fingerprint, replacement]),
    original_tokens: parent.fold.originalTokens,
    replacement_tokens: Token.estimate(replacement),
    replacement,
    time_applied: applied,
    generation_cost: cost ?? null,
  }
}

function parentOf(
  sessionID: SessionSchema.ID,
  level: number,
  children: Node[],
  index: Map<SessionMessage.ID, number>,
  policy: FoldPlan.Policy,
  saved: Map<string, Saved>,
): Parent {
  const first = children[0]
  if (!first) throw new Error("Empty fold")
  const topic = `${first.purpose} ${first.scope.map((item) => item.label).join(" ")}`
  const scope = first.scope.slice(0, -1)
  const links = JSON.stringify(children.map((child) => [child.id, hash([child.fingerprint, child.fold.replacement])]))
  const ids = children.map((child) => child.id)
  const id = `mem_${hash([sessionID, level, ids]).slice(0, 20)}`
  const sourceIDs = children
    .flatMap((child) => child.fold.sourceIDs)
    .sort((a, b) => (index.get(a) ?? 0) - (index.get(b) ?? 0))
  const originalTokens = children.reduce((sum, child) => sum + child.fold.replacementTokens, 0)
  const fingerprint = hash([
    1,
    id,
    topic,
    links,
    policy.model,
    policy.instruction,
    policy.max_output_tokens,
    !!policy.precompute,
    ...(policy.cache_aware_compaction ? ["cache_aware_compaction"] : []),
  ])
  const previous = saved.get(id)
  const valid =
    previous &&
    previous.session_id === sessionID &&
    previous.level === level &&
    previous.topic === topic &&
    previous.children === links &&
    previous.anchor_id === sourceIDs.at(-1) &&
    previous.fingerprint === hash([fingerprint, previous.replacement]) &&
    previous.original_tokens === originalTokens &&
    previous.replacement_tokens === Token.estimate(previous.replacement)
  const replacement = valid ? previous.replacement : note({ sessionID, level, id, topic, children })
  const replacementTokens = Token.estimate(replacement)
  const hold =
    originalTokens - replacementTokens < (policy.min_saved_tokens ?? 512)
      ? "minimum"
      : policy.precompute && !valid
        ? "draft"
        : undefined
  const appliedAt = valid && !hold ? previous.time_applied : null
  const fold: ContextUsage.Fold = {
    level,
    nodeID: id,
    children: ids,
    goal: topic,
    sourceIDs,
    originalTokens,
    replacementTokens,
    replacement,
    status: appliedAt !== null ? "applied" : valid ? "prepared" : "candidate",
    ...(appliedAt !== null ? { appliedAt } : {}),
    ...(hold ? { hold } : {}),
    ...(valid && previous.generation_cost !== null ? { generationUSD: previous.generation_cost } : {}),
  }
  return {
    sessionID,
    level,
    id,
    topic,
    children,
    links,
    scope,
    purpose: first.purpose,
    fold,
    fingerprint,
    facts: children.map((child) => `${child.topic}: ${child.facts.join("; ")}`),
  }
}

export function build(
  sessionID: SessionSchema.ID,
  messages: readonly SessionMessage.Info[],
  plan: ReturnType<typeof FoldPlan.plan>,
  settings: FoldPolicy.Settings,
  rows: Saved[],
) {
  const parents: Parent[] = []
  if (settings.depth < 2 || !plan.tasks?.length) return parents
  const saved = new Map(rows.map((row) => [row.node_id, row]))
  const byID = new Map(messages.map((m) => [m.id, m]))
  const { index, ranges, tasks } = plan
  const current = new Set(tasks?.map((task) => task.id))
  for (const range of ranges) {
    if (range.task && range.fold.status !== "applied") current.delete(range.task.id)
  }
  const leaves = ranges.filter(
    (range): range is Leaf =>
      range.task?.status === "completed" && current.has(range.task.id) && range.fold.status === "applied",
  )
  let nodes: Node[] = []
  for (const group of Map.groupBy(leaves, (leaf) => leaf.task.id).values()) {
    const info = describe(group, byID, settings.policy.hcm)
    if (!info) continue
    for (const leaf of group) {
      const id = `mem_${hash([sessionID, leaf.task.id, leaf.fold.sourceIDs]).slice(0, 20)}`
      leaf.fold = { ...leaf.fold, nodeID: id, level: 1 }
      nodes.push({
        ...leaf,
        id,
        scope: info.scope,
        purpose: info.purpose,
        topic: leaf.task.content,
        facts: info.facts.get(leaf) ?? [],
      })
    }
  }
  // Reconstruct edges bottom-up. A stored graph can neither introduce an
  // unknown child nor make an applied leaf belong to two parents.
  for (let level = 2; level <= settings.depth && nodes.length >= 2; level++) {
    const next: Parent[] = []
    const groups = Map.groupBy(nodes, (node) => JSON.stringify([node.purpose, node.scope.map((s) => s.key)]))
    for (const group of groups.values()) {
      if (group.length < 2 || !group[0]?.scope.length) continue
      if (level === 2 && new Set(group.map((node) => node.task?.id)).size < 2) continue
      group.sort((a, b) => (index.get(a.fold.sourceIDs[0]!) ?? 0) - (index.get(b.fold.sourceIDs[0]!) ?? 0))
      const parent = parentOf(sessionID, level, group, index, settings.level(level), saved)
      parents.push(parent)
      if (parent.fold.status === "applied") next.push(parent)
    }
    nodes = next
  }
  return parents
}

export const load = (db: Database.Interface["db"], id: SessionSchema.ID) =>
  db.select().from(SessionFoldNodeTable).where(eq(SessionFoldNodeTable.session_id, id)).all().pipe(Effect.orDie)

/** Choose a disjoint cut. A pending parent doesn't displace its children until
 * the primary request actually commits it. */
export function roots(ranges: FoldPlan.Range[], parents: Parent[], apply: boolean) {
  const selected = parents.filter(({ fold }) => fold.status === "applied" || (apply && !fold.hold))
  const nested = new Set(selected.flatMap((parent) => parent.children.map((child) => child.id)))
  return [...ranges, ...selected].filter(
    ({ fold }) => (apply || fold.status === "applied") && (!fold.nodeID || !nested.has(fold.nodeID)),
  )
}
