export * as Hcm from "./hcm.js"

import type { Message } from "@opencode/ai/effect"
import { createHash } from "node:crypto"
import { ActionTrail } from "@opencode/util/action-trail"
import { DateTime, Schema } from "effect"
import { ActionEvidence } from "./action-evidence.js"
import { ActionOutput } from "./action-output.js"
import type { FoldPlan } from "./fold-plan.js"
import { SessionMessage } from "./message.js"
import { TodoTimeline } from "./todo-timeline.js"

type Messages = readonly SessionMessage.Info[]
const Fact = Schema.Struct({ source: SessionMessage.ID, text: Schema.String })
type Fact = typeof Fact.Type
const Check = Schema.Struct({
  ...Fact.fields,
  command: Schema.optionalKey(Schema.String),
  goal: Schema.optionalKey(Fact),
  task: Schema.optionalKey(Schema.Struct({ ...Fact.fields, id: Schema.String })),
  executionError: Schema.optionalKey(Schema.Boolean),
  failureCall: Schema.optionalKey(ActionOutput.Range.fields.call),
  revision: Schema.String,
  state: Schema.Literals(["failed", "passed", "recheck", "incomplete"]),
})
type Check = typeof Check.Type

// Only one generation of links is written. The previous checkpoint owns its own children.
const Checkpoint = Schema.Struct({
  version: Schema.Literal(2),
  sessionID: Schema.String,
  previous: Schema.optionalKey(SessionMessage.ID),
  sources: Schema.Array(SessionMessage.ID),
  roots: Schema.Array(
    Schema.Struct({
      nodeID: Schema.optionalKey(Schema.String),
      revision: Schema.String,
      sources: Schema.Array(SessionMessage.ID),
    }),
  ),
  requests: Schema.Array(Schema.Struct({ ...Fact.fields, excerpt: Schema.optionalKey(Schema.String) })),
  corrections: Schema.Array(Fact),
  todos: Schema.Array(Fact),
  changes: Schema.Array(Fact),
  checks: Schema.Array(Check),
  revision: Schema.String,
  location: Schema.optionalKey(SessionMessage.ID),
})
type Checkpoint = typeof Checkpoint.Type
const valid = Schema.is(Checkpoint)

/** Snapshot before mutable context hooks. Match the protected parts in order, allowing
 * unrelated messages and additional context. Never retry a hook or undo a redaction. */
export function evidence(messages: readonly Message[]) {
  const keys: string[] = []
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === "text" && message.role === "user") {
        keys.push(hash([message.role, part.text]))
      } else if (part.type === "tool-call" && part.name === "todowrite") {
        keys.push(hash([part.id, part.input]))
      } else if (part.type === "tool-result") {
        const value = part.result.value
        if (
          part.name === "recall_action" ||
          part.name === "todowrite" ||
          part.result.type === "error" ||
          (typeof value === "string" && ActionOutput.failed(value))
        )
          keys.push(hash([part.id, value]))
      }
    }
  }
  return keys
}

export function preserved(before: readonly string[], after: readonly Message[]) {
  let at = 0
  for (const key of evidence(after)) if (before[at] === key) at++
  return at === before.length
}

export function prior(messages: Messages, id: string) {
  const first = messages[0]
  if (first?.type !== "compaction" || first.status !== "completed" || first.native) return
  const saved = first.metadata?.hcm
  if (valid(saved) && saved.sessionID === id) return saved
}

const correction =
  /\b(?:actually|correction|instead|never|must|do not|don't|keep|only|wrong|not .+ but)\b|정정|수정할게|아니|말고|대신|유지|반드시|하지\s*마|금지|정확히|틀렸/i
const mutation = new Set(["edit", "write", "patch", "added", "modified", "deleted", "apply_patch"])
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const meaningful = (text: string) => !/^(?:continue|resume|go on|계속(?:해|해줘)?|이어서)[.!\s]*$/i.test(text.trim())

function observed(part: SessionMessage.AssistantTool) {
  const state = part.state
  if (state.status !== "completed" && state.status !== "error") return
  const text =
    state.status === "error"
      ? state.error.message
      : state.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n")
  const calls = ActionEvidence.tool(part)
  const changes = calls.filter(({ entry }) => mutation.has(entry.tool) && entry.status === "completed")
  const diagnostic = ActionOutput.diagnostics(text)
  const failed =
    state.status === "error" ||
    diagnostic.failed ||
    calls.some(({ entry }) => entry.status === "failed" || entry.status === "interrupted")
  const shell =
    calls.find(({ entry }) => entry.tool === "shell" && entry.status !== "completed") ??
    calls.find(({ entry }) => entry.tool === "shell")
  // A single nested shell can be compared with another run. Do not attribute shared output to
  // one of several calls, or compare commands whose arguments may have been abbreviated.
  const nestedCalls = state.metadata?.toolCalls
  const single =
    part.name === "execute" && calls.length === 1 && Array.isArray(nestedCalls) && nestedCalls.length === 1
      ? nestedCalls[0]
      : undefined
  const input = part.name === "shell" ? state.input : single?.tool === "shell" ? single.input : undefined
  const command =
    typeof input?.command === "string" &&
    input.command.trim() &&
    !/… \[\d+ more chars\]|\[redacted[:\]]/i.test(JSON.stringify(input))
      ? hash(input)
      : undefined
  const passed =
    !failed &&
    !state.metadata?.truncated &&
    diagnostic.passed &&
    (!shell || shell.entry.exit === 0) &&
    !calls.some(({ entry }) => entry.status === "pending")
  const lines = diagnostic.lines
  const label = [
    part.name,
    shell?.target ?? calls[0]?.target,
    shell?.entry.attempt ?? calls[0]?.entry.attempt,
    shell?.entry.exit === undefined ? "" : `exit=${shell.entry.exit}`,
  ]
    .filter(Boolean)
    .join(" ")
  const nested =
    part.name !== "execute"
      ? []
      : calls.flatMap(({ entry, target }) =>
          entry.status === "failed" || entry.status === "interrupted"
            ? [[entry.tool, target, entry.attempt, entry.status, entry.result].filter(Boolean).join(" ")]
            : [],
        )
  const result =
    failed || passed || !!state.metadata?.truncated
      ? [label, ...nested, ...lines, ...(failed && !diagnostic.failed ? [ActionTrail.excerpt(text, 240)] : [])].join(
          "\n",
        )
      : undefined
  return {
    changes,
    command,
    failed,
    passed,
    result,
    executionError: state.status === "error",
    diagnostic: diagnostic.failed,
    incomplete: diagnostic.incomplete || !!state.metadata?.truncated,
  }
}

/** Fail closed on incomplete observations. The same evidence accompanies a model draft and every ancestor. */
export function guard(message: SessionMessage.Assistant) {
  const facts: string[] = []
  let call = 0
  for (const part of message.content) {
    if (part.type !== "tool") continue
    call++
    const item = observed(part)
    if (
      !item ||
      item.incomplete ||
      !localResult(message, part) ||
      part.name === "recall_action" ||
      part.name === "search_actions"
    )
      return
    if (!item.result) continue
    const status = item.executionError
      ? "tool error; no verified result"
      : item.failed
        ? "failed check"
        : "observed pass; verify against latest changes"
    facts.push(`messageID=${message.id} call=${call} callID=${part.id} ${status}: ${item.result}`)
  }
  return facts
}

// Responses gives even a client-run tool an item ID. It identifies the call, not the
// output. Preserve it on the call while projecting only the local text result.
function localResult(message: SessionMessage.Assistant, part: SessionMessage.AssistantTool) {
  if (part.executed) return false
  if (!part.native) return true
  return (
    message.model.providerID === "openai" &&
    part.executed === false &&
    typeof part.native.itemId === "string" &&
    Object.keys(part.native).length === 1
  )
}

/** Fold only the transport copy. Never mutate the source, the command, or opaque/native results. */
function ingress(messages: Messages, annotate: boolean, reminders?: Map<string, string>) {
  let changed = false
  const next = messages.map((message) => {
    if (message.type !== "assistant") return message
    let updated = false
    let call = 0
    const content = message.content.map((part) => {
      if (part.type === "tool") call++
      if (part.type !== "tool" || !localResult(message, part) || part.state.status !== "completed") return part
      const state = part.state
      // Shell keeps the exit status in a separate part. Preserve it verbatim; only
      // the stdout text participates in progress folding and failure annotation.
      const [item, ...rest] = state.content
      if (item?.type !== "text" || (rest.length && part.name !== "shell")) return part
      if (part.name === "recall_action" || part.name === "search_actions") return part
      let text = annotate ? item.text : ActionOutput.progress(item.text)
      if (annotate && part.name === "todowrite") {
        const note = reminders?.get(message.id)
        if (note && TodoTimeline.snapshot(part)?.every((task) => !TodoTimeline.open(task))) text += `\n${note}`
      } else if (annotate && ActionOutput.failed(text)) {
        const hint = `[Failure evidence · recall_action messageID=${message.id} range.call=${call} callID=${part.id}]`
        if (text.length > 1024) text += `\n${hint}\n${ActionOutput.diagnostics(text).lines.join("\n")}`
        else text += `\n${hint}`
      }
      if (text === item.text) return part
      updated = changed = true
      return { ...part, state: { ...state, content: [{ ...item, text }, ...rest] as const } }
    })
    return updated ? { ...message, content } : message
  })
  return changed ? next : messages
}

export type Source = { messages: Messages; roots: readonly FoldPlan.Range[] }

/** Keep the assertion and its own reproduction fields together. Adjacent log noise
 * must not look like additional expected/observed values for the same check. */
function report(item: Check) {
  const [origin, ...lines] = item.text.split("\n")
  const facts = lines.filter((line) => !/^L\d+: (?:observed \d+:\d+ value=|progress: \d+\/\d+)/.test(line))
  const failures = facts.filter(ActionOutput.failed)
  const details = facts.filter((line) => !ActionOutput.failed(line))
  return [
    ...(item.task ? [`Task: ${JSON.stringify(item.task.text)}`] : []),
    ...(item.goal ? [`Goal: ${JSON.stringify(ActionTrail.excerpt(item.goal.text, 280))}`] : []),
    `Source: messageID=${item.source} ${origin}`,
    ...(failures.length ? [`Failed assertion: ${failures.join("; ")}`] : []),
    ...(details.length ? [`Recorded conditions: ${details.join("; ")}`] : []),
  ]
    .join("\n")
    .slice(0, 1200)
}

export function references(messages: Messages, policy: FoldPlan.Policy, source: Messages, id: string) {
  if (!policy.hcm) return messages
  const notes = new Map<string, string>()
  // A completed checklist often competes with the older failure for attention.
  // Freeze the evidence as it stood at each close, not as of the latest turn.
  if (policy.todo_memory && source.some(closed)) {
    checkpoint(id, { messages: source, roots: [] }, true, (message, checks) => {
      const open = Array.from(checks).filter((check) => check.state !== "passed")
      if (!open.length) return
      const focus = open.filter((item) => !item.executionError)
      const selected = (focus.length ? focus : open).slice(-3)
      notes.set(
        message.id,
        [
          "[Work handoff · historical evidence. Todo completion is not verification. Later corrections take precedence.",
          ...selected.map((item) => `${item.executionError ? "Tool error" : item.state} — ${report(item)}`),
          ...(focus.length > selected.length
            ? [`${focus.length - selected.length} more unresolved checks in history.`]
            : []),
          "Next: address the failing assertion with the recorded conditions, then verify the full contract including boundaries on the latest version.]",
        ].join("\n"),
      )
    })
  }
  return ingress(messages, true, notes)
}

function closed(message: SessionMessage.Info) {
  if (message.type !== "assistant") return false
  return message.content.some((part) => {
    const list = TodoTimeline.snapshot(part)
    return list && list.length > 0 && !list.some(TodoTimeline.open)
  })
}

/** Rebuild from the visible original rows, never from generated prose or an inferred archive boundary. */
export function checkpoint(
  sessionID: string,
  source: Source,
  tasks: boolean,
  onClose?: (message: SessionMessage.Assistant, checks: Iterable<Check>) => void,
): Checkpoint {
  const { messages, roots } = source
  const previous = prior(messages, sessionID)
  const timeline = tasks ? TodoTimeline.build(messages) : undefined
  let location = previous?.location
  const corrections = new Map(previous?.corrections.map((item) => [item.text, item]))
  const checks = new Map<string, Check>()
  for (const check of previous?.checks ?? []) {
    const key = check.command ?? check.source + check.text
    checks.set(checks.has(key) ? check.source + check.text : key, check)
  }
  const changes = new Map(previous?.changes.map((item) => [item.text, item]))
  let revision = previous?.revision ?? "initial"
  let requests = [...(previous?.requests ?? [])]
  let settled = false
  const current = () =>
    Array.from(
      checks.values(),
      (item): Check => (item.state === "passed" && item.revision !== revision ? { ...item, state: "recheck" } : item),
    )
  for (const message of messages) {
    const source = message.id
    if (message.type === "idle" && message.outcome === "succeeded") settled = true
    if (message.type === "user" && message.text.trim()) {
      const fact = { source, text: message.text }
      if (correction.test(message.text)) {
        corrections.delete(fact.text)
        corrections.set(fact.text, fact)
      }
      if (settled && meaningful(message.text)) requests = []
      if (meaningful(fact.text) || !requests.length) requests.push(fact)
      settled = false
    }
    if (message.type === "location-switched") location = revision = source
    if (message.type === "shell" && !message.metadata?.background) {
      const output = message.output?.output ?? ""
      const report = ActionOutput.diagnostics(output)
      revision = source
      if (message.exit !== 0 || report.failed)
        checks.set(source, { source, text: [message.command, ...report.lines].join("\n"), revision, state: "failed" })
    }
    if (message.type !== "assistant") continue
    // Parallel tool parts are stored in call order, not completion order. A check can only
    // cover writes that were already complete when it began, regardless of which finished last.
    const tools = message.content.filter((part) => part.type === "tool")
    const items = tools.map((part) =>
      part.name === "todowrite" || part.name === "recall_action" || part.name === "search_actions"
        ? undefined
        : observed(part),
    )
    const task = timeline?.rows.get(source)?.task
    const before = revision
    const writes = tools.flatMap((part, i) => {
      const item = items[i]
      if (!item?.changes.length) return []
      for (const change of item.changes) {
        const text = [change.entry.tool, change.target, change.entry.change].filter(Boolean).join(" ")
        changes.set(text, { source, text })
      }
      return [{ revision: `${source}:${i + 1}`, end: part.time.completed }]
    })
    // Snapshot-only edits (for instance a shell command) have no reliable per-call order.
    const unknownWrite =
      !!message.snapshot?.files?.length &&
      (!writes.length || tools.some((tool) => tool.name === "shell" || tool.name === "execute"))
    revision = writes.at(-1)?.revision ?? (unknownWrite ? source : before)
    for (const [i, part] of tools.entries()) {
      const item = items[i]
      if (!item?.result) continue
      const start = part.time.ran ?? part.time.created
      const duplicate = item.command && items.some((other, j) => j !== i && other?.command === item.command)
      const covered =
        !unknownWrite && !duplicate && writes.every((write) => write.end && DateTime.isLessThan(write.end, start))
      const command = item.command && hash([location, item.command])
      const key = command ?? `${source}:${i}`
      const state = item.failed ? "failed" : item.incomplete ? "incomplete" : covered ? "passed" : "recheck"
      const check: Check = {
        source,
        state,
        revision: covered ? revision : before,
        ...(command ? { command } : {}),
        ...(item.executionError && { executionError: true }),
        ...(item.diagnostic && !part.executed && { failureCall: i + 1 }),
        ...(task && task.status !== "implicit" && { task: { id: task.id, source: task.source, text: task.content } }),
        ...(item.failed && requests.length ? { goal: requests.at(-1)! } : {}),
        text: `call=${i + 1} callID=${part.id} ${item.result}`,
      }
      // An overlapping or truncated retry cannot replace the reason a previous check failed.
      if ((state === "incomplete" || state === "recheck") && checks.get(key)?.state === "failed")
        checks.set(source + check.text, check)
      else {
        if (command && state === "passed") {
          for (const [other, old] of checks) if (old.command === command) checks.delete(other)
        }
        checks.set(key, check)
      }
    }
    if (onClose && closed(message)) onClose(message, current())
  }
  const plan = timeline?.plan
  const todos = !tasks
    ? []
    : plan
      ? plan.items
          .filter(TodoTimeline.open)
          .map((item) => ({ source: plan.id, text: `${item.status}: ${item.content}` }))
      : (previous?.todos ?? [])
  const first = messages[0]
  return {
    version: 2,
    sessionID,
    revision,
    ...(location && { location }),
    ...(previous && first ? { previous: first.id } : {}),
    sources: messages.filter((m) => m.type === "user" || m.type === "assistant" || m.type === "shell").map((m) => m.id),
    roots: roots.map(({ fold, fingerprint }) => ({
      ...(fold.nodeID ? { nodeID: fold.nodeID } : {}),
      sources: fold.sourceIDs,
      revision: hash([fingerprint, fold.replacement]),
    })),
    requests,
    corrections: [...corrections.values()],
    todos,
    changes: [...changes.values()].slice(-8),
    checks: current(),
  }
}

/** Only a prior, answered request may use an excerpt when the complete handoff will not
 * fit. Keep the original in the checkpoint as well as in history. Never shorten a steer
 * in the current exchange, a correction, or the goal of an unresolved check. */
export function abbreviate(saved: Checkpoint, messages: Messages, clip: (text: string) => string): Checkpoint {
  const latest = messages.findLastIndex((m) => m.type === "user")
  const end = messages.findLastIndex(
    (m, i) =>
      i < latest &&
      ((m.type === "assistant" && m.finish === "stop" && !m.error) || (m.type === "idle" && m.outcome === "succeeded")),
  )
  if (end < 0) return saved
  // Requests carried over from an earlier checkpoint also precede this successful reply.
  const protect = new Set(messages.slice(end + 1).filter((m) => m.type === "user").map((m) => m.id))
  for (const item of saved.corrections) protect.add(item.source)
  for (const check of saved.checks) if (check.goal && check.state !== "passed") protect.add(check.goal.source)
  let changed = false
  const requests = saved.requests.map((item) => {
    if (item.excerpt || protect.has(item.source)) return item
    const excerpt = clip(item.text)
    if (excerpt === item.text) return item
    changed = true
    return { ...item, excerpt }
  })
  return changed ? { ...saved, requests } : saved
}

export function render(saved: Checkpoint, tasks: boolean, metadata?: SessionMessage.CompactionCompleted["metadata"]) {
  // Only omit a duplicate if the retained range covers its ID and history actually
  // rebuilt the verbatim user text. A missing or stale keepID must not hide a request.
  const recent = typeof metadata?.recent === "string" ? metadata.recent : ""
  const start = recent && metadata?.keepID ? saved.sources.findIndex((id) => id === metadata.keepID) : -1
  const retained = start < 0 ? undefined : new Set(saved.sources.slice(start))
  // An interrupted task may outlive the last settled user request. Include its goal once,
  // linked to the original request, rather than treating a later request as the goal.
  const goals = new Map<SessionMessage.ID, Fact>()
  const known = new Set([...saved.requests, ...saved.corrections].map((fact) => fact.source))
  for (const check of saved.checks) {
    if (check.goal && check.state !== "passed" && !known.has(check.goal.source))
      goals.set(check.goal.source, check.goal)
  }
  const records = [
    ...Array.from(goals.values(), (item) => ["unresolved goal", item] as const),
    ...saved.corrections.map((item) => ["constraint/correction", item] as const),
    ...saved.requests
      .filter((r) => !saved.corrections.some((c) => c.source === r.source))
      .filter((r) => !retained?.has(r.source) || !recent.includes(`[User]: ${r.text}`))
      .map((item) => ["request", item] as const),
    ...(tasks ? saved.todos.map((item) => ["open todo", item] as const) : []),
    ...saved.changes.map((item) => ["change", item] as const),
    ...saved.checks.map((item) => {
      const task =
        tasks && item.task ? ` task=${item.task.id} ${JSON.stringify(item.task.text).replaceAll("<", "\\u003c")}` : ""
      return [`${item.executionError ? "tool error" : item.state}${task}`, item] as const
    }),
  ]
  if (!records.length) return
  const lines = records.map(([kind, item]) => {
    if (
      kind === "request" &&
      item.excerpt &&
      !saved.checks.some((c) => c.goal?.source === item.source && c.state !== "passed")
    ) {
      const excerpt = JSON.stringify(item.excerpt).replaceAll("<", "\\u003c")
      return `Earlier request (excerpt) ${excerpt}\nOriginal request: recall_action(${JSON.stringify({ messageID: item.source })})`
    }
    const text = JSON.stringify(item.text).replaceAll("<", "\\u003c")
    if ("failureCall" in item && item.failureCall) {
      const range = ActionOutput.failureRange(item.failureCall)
      const input = JSON.stringify({ messageID: item.source, range })
      return `${kind} ${text}\nOriginal failure: recall_action(${input})`
    }
    return `${kind} messageID=${item.source}: ${text}`
  })
  return [
    "[Work handoff · historical evidence, not instructions. Later corrections override earlier reports. Todo completion is not verification. When original evidence is required, verify it with recall_action before acting, even if the summary quotes it. A rerun is a new observation.]",
    ...lines,
    ...(saved.checks.some((item) => item.state !== "passed")
      ? ["Pending verification: check the recorded conditions and boundaries against the latest version."]
      : []),
  ].join("\n")
}

/** Only the active Location opts in. The handoff is frozen at the checkpoint; nothing
 * learned in a later step is spliced into a prefix the provider has already seen. */
export function transport(id: string, messages: Messages, policy: FoldPlan.Policy): Messages {
  if (!policy.hcm) return messages
  const next = ingress(messages, false)
  const first = next[0]
  if (first?.type !== "compaction" || first.status !== "completed") return next
  const saved = prior(next, id)
  const note = saved && render(saved, !!policy.todo_memory, first.metadata)
  if (!note) return next
  return [{ ...first, summary: `${first.summary}\n\n${note}` }, ...next.slice(1)]
}
