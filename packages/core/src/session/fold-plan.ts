export * as FoldPlan from "./fold-plan.js"

import { createHash } from "node:crypto"
import type { ContextUsage } from "@opencode/schema/context-usage"
import type { ConfigCompaction } from "@opencode/schema/config/compaction"
import { ActionTrail } from "@opencode/util/action-trail"
import { Token } from "../util/token.js"
import { ActionEvidence } from "./action-evidence.js"
import type { SessionMessage } from "./message.js"
import type { SessionFoldTable } from "./sql.js"

type Saved = typeof SessionFoldTable.$inferSelect
type Messages = readonly SessionMessage.Info[]
export type Range = { fold: ContextUsage.Fold; fingerprint: string }
export type Policy = Partial<ConfigCompaction.ActionMemory>

/** A tool call and its result live on the same assistant row and can only be replaced together. */
export function action(message: SessionMessage.Info, policy: Policy) {
  if (message.type !== "assistant" || message.time.completed === undefined || message.error) return
  if (!message.content.some((part) => part.type === "tool")) return
  const lines: string[] = []
  const source: string[] = []
  const targets = new Set<string>()
  const size = policy.cue_chars ?? 160
  for (const part of message.content) {
    if (part.type === "reasoning") continue
    if (part.type === "text") {
      source.push(part.text)
      if (size && part.text.trim()) lines.push(ActionTrail.excerpt(part.text, size))
      continue
    }
    const state = part.state
    if (state.status !== "completed" && state.status !== "error") return
    if (state.content?.some((item) => item.type !== "text")) return
    const observations = ActionEvidence.tool(part)
    for (const { target } of observations) if (target) targets.add(target)
    if (size && part.name === "execute") {
      const steps = observations.map(({ target, entry }) =>
        [entry.tool, target, entry.status].filter(Boolean).join(" "),
      )
      lines.push(ActionTrail.excerpt(steps.join("; "), size))
    }
    const input = JSON.stringify(state.input)
    const output =
      state.status === "error"
        ? state.error.message
        : state.content.map((item) => (item.type === "text" ? item.text : "")).join("\n")
    source.push(part.name, input, output)
    lines.push(
      size
        ? `${part.name} ${ActionTrail.excerpt(input, size)} → ${state.status === "error" ? "reported failure" : "result"}: ${ActionTrail.excerpt(output, size)}`
        : `${part.name}: ${state.status}`,
    )
  }
  const raw = source.join("\n")
  if (!ActionTrail.matches(raw, policy) || (policy.kinds && !policy.kinds.includes("tool"))) return
  return {
    id: message.id,
    target: JSON.stringify(Array.from(targets).sort()),
    text: lines.join("\n"),
    raw,
    tokens: Token.estimate(raw),
  }
}

type Goal = { id: SessionMessage.ID; text: string; revision: string }
type Entry = NonNullable<ReturnType<typeof action>>

function goals(messages: Messages, size: number) {
  const result = new Map<SessionMessage.ID, Goal>()
  let goal: Goal | undefined
  for (const message of messages) {
    if (message.type === "user") {
      goal = {
        id: message.id,
        text: ActionTrail.excerpt(message.text, size),
        revision: createHash("sha256").update(JSON.stringify(message)).digest("hex"),
      }
    } else if (message.type === "assistant") {
      if (goal) result.set(message.id, goal)
    } else if (message.type !== "idle" && message.type !== "system" && message.type !== "skill") goal = undefined
  }
  return result
}

export function heading(fold: Pick<ContextUsage.Fold, "goal" | "goalID" | "sourceIDs">) {
  return [
    `[Folded actions — historical record. Originals in order: recall_action with ${fold.sourceIDs.join(", ")}]`,
    ...(fold.goalID ? [`Goal ${fold.goalID}${fold.goal ? `: ${fold.goal}` : ""}`] : []),
  ].join("\n")
}

// Existing unversioned fingerprints cover consecutive messages only. A goal record also depends on
// its original request and the exact ordering of its sources, not the contents of intervening tools.
function fingerprint(messages: Messages, goal?: Goal) {
  const hash = createHash("sha256")
  if (goal) hash.update(goal.revision)
  for (const message of messages) hash.update(JSON.stringify(message))
  return (goal ? "goal:" : "") + hash.digest("hex")
}

/** Shared by previews, idle preparation, primary requests and transient replays. */
export function plan(messages: Messages, saved: readonly Saved[], policy: Policy) {
  const ranges: Range[] = []
  const archived: ContextUsage.Fold[] = []
  const index = new Map(messages.map((message, i) => [message.id, i]))
  const recent = messages
    .filter((m) => m.type === "assistant" || m.type === "user" || m.type === "shell")
    .slice(-(policy.protect_messages ?? 4))[0]
  const boundary = recent ? index.get(recent.id)! : 0
  const claimed = new Set<SessionMessage.ID>()
  const goalFor = goals(messages, policy.cue_chars ?? 160)
  // Applied history always wins over a speculative draft, including after history edits.
  for (const row of saved.toSorted((a, b) => Number(a.time_applied === null) - Number(b.time_applied === null))) {
    const draft = row.time_applied === null
    if (draft && (!policy.precompute || row.preparation_key !== JSON.stringify(policy))) continue
    const at = index.get(row.first_id)
    const grouped = row.fingerprint.startsWith("goal:")
    const goal = grouped ? goalFor.get(row.first_id) : undefined
    const positions = row.source_ids.map((id) => index.get(id) ?? -1)
    const valid =
      at !== undefined &&
      positions[0] === at &&
      positions.every((pos, i) => {
        const id = row.source_ids[i]!
        if (pos < 0 || pos >= boundary || claimed.has(id)) return false
        if (!grouped) return pos === at + i
        return goal !== undefined && goalFor.get(id) === goal && (!i || pos > positions[i - 1]!)
      }) &&
      fingerprint(
        positions.map((pos) => messages[pos]!),
        goal,
      ) === row.fingerprint
    const fold: ContextUsage.Fold = {
      status: valid ? (draft ? "prepared" : "applied") : "archived",
      ...(valid && goal ? { goalID: goal.id, goal: goal.text } : {}),
      sourceIDs: row.source_ids,
      replacement: row.replacement,
      originalTokens: row.original_tokens,
      replacementTokens: Token.estimate(row.replacement),
      ...(row.time_applied !== null ? { appliedAt: row.time_applied } : {}),
    }
    if (!valid) {
      if (!draft) archived.push(fold)
      continue
    }
    ranges.push({ fold, fingerprint: row.fingerprint })
    for (const id of row.source_ids) claimed.add(id)
  }
  const batches = new Map<string, Entry[]>()
  function emit(entries: Entry[], goal?: Goal) {
    const sourceIDs = entries.map((entry) => entry.id)
    const originalTokens = entries.reduce((sum, entry) => sum + entry.tokens, 0)
    const ref = { sourceIDs, ...(goal ? { goalID: goal.id, goal: goal.text } : {}) }
    const replacement = [heading(ref), ...entries.map((entry, i) => `Attempt ${i + 1}: ${entry.text}`)].join("\n")
    const replacementTokens = Token.estimate(replacement)
    if (originalTokens - replacementTokens < (policy.min_saved_tokens ?? 512)) return
    ranges.push({
      fold: { ...ref, status: "candidate", originalTokens, replacementTokens, replacement },
      fingerprint: fingerprint(
        sourceIDs.map((id) => messages[index.get(id)!]!),
        goal,
      ),
    })
  }
  let current: Goal | undefined
  function flush() {
    for (const entries of batches.values()) emit(entries, current)
    batches.clear()
  }
  for (const message of messages.slice(0, boundary)) {
    const goal = policy.group_by_goal === false ? undefined : goalFor.get(message.id)
    if (goal !== current && message.type !== "idle" && message.type !== "system" && message.type !== "skill") {
      flush()
      current = goal
    }
    const item = !claimed.has(message.id) && action(message, policy)
    if (!item) {
      if (!current) flush()
      continue
    }
    const key = current ? item.target : ""
    const entries = batches.get(key) ?? []
    entries.push(item)
    if (entries.length >= (policy.range_messages ?? 3)) {
      emit(entries, current)
      batches.delete(key)
    } else batches.set(key, entries)
  }
  flush()
  ranges.sort((a, b) => index.get(a.fold.sourceIDs[0]!)! - index.get(b.fold.sourceIDs[0]!)!)
  return { ranges, archived, protectedFrom: recent?.id }
}

/** Never move an outcome ahead of its evidence or drop a message in a gap. */
export function replace(messages: Messages, ranges: readonly Range[]) {
  const sources = new Map<SessionMessage.ID, ContextUsage.Fold>()
  for (const { fold } of ranges) for (const id of fold.sourceIDs) sources.set(id, fold)
  const output: SessionMessage.Info[] = []
  for (const message of messages) {
    const fold = sources.get(message.id)
    if (!fold) output.push(message)
    else if (message.id === fold.sourceIDs.at(-1))
      output.push({ type: "synthetic", id: message.id, time: message.time, text: fold.replacement })
  }
  return output
}
