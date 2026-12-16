export * as ActionEvidence from "./action-evidence.js"

import { createHash } from "node:crypto"
import { ActionTrail } from "@opencode/util/action-trail"
import { isRecord } from "@opencode/util/record"
import { Schema } from "effect"
import type { SessionMessage } from "./message.js"

/** A reported result describes this invocation, never the success of the whole task. */
export const Entry = Schema.Struct({
  tool: Schema.String,
  status: Schema.Literals(["completed", "failed", "interrupted", "pending", "reported"]),
  attempt: Schema.optionalKey(Schema.String),
  result: Schema.optionalKey(Schema.String),
  change: Schema.optionalKey(Schema.String),
  exit: Schema.optionalKey(Schema.Number),
  index: Schema.optionalKey(Schema.Int),
})
// Stored evidence can verify a repeated command. The public schema exposes only the display cue.
export type Entry = typeof Entry.Type & { readonly commandHash?: string }
type Observation = { target: string; entry: typeof Entry.Type; patch?: string; command?: string }

function commandHash(command?: string) {
  // Code Mode can retain only a display preview. Never equate two missing or obscured suffixes.
  if (!command?.trim() || /… \[\d+ more chars\]$|\[redacted[:\]]/i.test(command)) return
  return createHash("sha256").update(command).digest("hex")
}

function cue(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return
  return ActionTrail.excerpt(value, 240)
}

function target(input: Record<string, unknown>) {
  for (const key of ["filePath", "file_path", "path", "file", "target", "url"]) {
    const value = input[key]
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 1024)
  }
  return ""
}

// Record what changed, even when an edit only returns "done". Never parse the execute program.
function change(tool: string, input: Record<string, unknown>) {
  if (tool !== "edit" || typeof input.oldString !== "string" || typeof input.newString !== "string") return
  return `${ActionTrail.excerpt(input.oldString, 100)} → ${ActionTrail.excerpt(input.newString, 140)}`
}

function observation(
  tool: string,
  status: Entry["status"],
  input: Record<string, unknown>,
  metadata: Record<string, unknown> = {},
  result?: string,
): Observation {
  const exit = typeof metadata.exit === "number" ? metadata.exit : undefined
  const failed =
    (exit !== undefined && exit !== 0) ||
    metadata.error === true ||
    metadata.status === "timeout" ||
    metadata.timeout === true
  const interrupted = metadata.status === "killed" || metadata.killed === true || metadata.signal
  const attempt = cue(input.description ?? input.command ?? input.pattern ?? input.query ?? input.symbol ?? input.name)
  const edit = change(tool, input)
  return {
    target: target(input),
    ...(tool === "shell" && typeof input.command === "string" ? { command: input.command } : {}),
    entry: {
      tool,
      status: interrupted ? "interrupted" : failed ? "failed" : metadata.status === "running" ? "pending" : status,
      ...(attempt ? { attempt } : {}),
      ...(edit ? { change: edit } : {}),
      ...(result ? { result } : {}),
      ...(exit !== undefined ? { exit } : {}),
    },
  }
}

/** Recall can include a patch, but never the private command used to link checks. */
export function tool(part: SessionMessage.AssistantTool) {
  return observations(part).map(({ command: _, ...item }) => item)
}

/** A single execute message can contain several independent actions. Trust its recorded calls and
 * file changes rather than guessing from JavaScript source (including code that never ran). */
function observations(part: SessionMessage.AssistantTool): Observation[] {
  const state = part.state
  if (state.status !== "completed" && state.status !== "error") return []
  const metadata = state.metadata ?? {}
  const output = state.content?.find((item) => item.type === "text")?.text
  const result = cue(state.status === "error" ? state.error.message : output)
  const status = state.status === "error" ? "failed" : "completed"
  const direct = observation(part.name, status, state.input, metadata, result)
  if (part.name !== "execute" && part.name !== "patch") return [direct]
  const calls = metadata.toolCalls
  const items: Observation[] = []
  if (part.name === "execute" && Array.isArray(calls)) {
    for (const call of calls) {
      if (!isRecord(call) || typeof call.tool !== "string") continue
      const input = isRecord(call.input) ? call.input : {}
      const info = isRecord(call.metadata) ? call.metadata : {}
      const status =
        call.status === "completed"
          ? "completed"
          : call.status === "error"
            ? "failed"
            : call.status === "interrupted"
              ? "interrupted"
              : call.status === "running"
                ? "pending"
                : undefined
      if (!status) continue
      items.push(
        observation(call.tool, status, input, info, cue(info.error) ?? (calls.length === 1 ? result : undefined)),
      )
    }
  }
  const steps = Array.isArray(metadata.files) ? mergeFiles(items, metadata.files) : items
  if (!steps.length || (direct.entry.status === "failed" && !steps.some((item) => item.entry.status === "failed")))
    steps.push(direct)
  return steps
}

// A Bun.file handle has one display row (a read), even if its writer flushes several
// times. Emit each change at the recorded call boundary, not when the handle opened.
function mergeFiles(items: Observation[], files: readonly unknown[]) {
  const replaced = new Set<number>()
  const changes = new Map<number, Observation[]>()
  const handles = new Set<string>()
  for (const file of files) {
    if (!isRecord(file) || typeof file.file !== "string") continue
    if (file.status !== "added" && file.status !== "modified" && file.status !== "deleted") continue
    const item = observation(file.status, "completed", file, {}, cue(file.patch))
    if (typeof file.patch === "string") item.patch = file.patch
    const after =
      typeof file.afterCalls === "number" && Number.isInteger(file.afterCalls)
        ? Math.max(0, Math.min(file.afterCalls, items.length))
        : undefined
    // For older transcripts without a boundary, match writes in their original order.
    const matches = ({ target, entry }: Observation, i: number) =>
      !replaced.has(i) &&
      target === item.target &&
      entry.status === "completed" &&
      (entry.tool === "edit" || entry.tool === "write")
    let index =
      after === undefined ? items.findIndex(matches) : items.findLastIndex((call, i) => i < after && matches(call, i))
    if (index < 0 && after !== undefined && !handles.has(item.target)) {
      index = items.findLastIndex(
        ({ target, entry }, i) =>
          i < after &&
          !replaced.has(i) &&
          entry.tool === "read" &&
          entry.status === "completed" &&
          target === item.target,
      )
      if (index >= 0) handles.add(item.target)
    }
    if (index >= 0) {
      replaced.add(index)
      item.entry = { ...items[index]!.entry, ...item.entry }
    }
    const at = after ?? (index >= 0 ? index + 1 : items.length)
    const group = changes.get(at) ?? []
    group.push(item)
    changes.set(at, group)
  }
  const merged = changes.get(0) ?? []
  for (const [i, item] of items.entries()) {
    if (!replaced.has(i)) merged.push(item)
    const group = changes.get(i + 1)
    if (group) merged.push(...group)
  }
  return merged
}

export function extract(message: SessionMessage.Assistant | SessionMessage.Shell) {
  const groups = new Map<number, Map<string, Entry[]>>()
  // Preserve call order across target rows, including repeated targets and multiple execute blocks.
  let index = 0
  function add({ target, entry, command }: Observation, part = 0) {
    const targets = groups.get(part) ?? new Map<string, Entry[]>()
    const group = targets.get(target) ?? []
    const hash = commandHash(command)
    group.push({ ...entry, index: index++, ...(hash ? { commandHash: hash } : {}) })
    targets.set(target, group)
    groups.set(part, targets)
  }
  if (message.time.completed === undefined) return groups
  if (message.type === "shell") {
    add(
      observation(
        "shell",
        "completed",
        { command: message.command },
        { exit: message.exit, status: message.status },
        cue(message.output?.output),
      ),
    )
    return groups
  }
  for (const [ordinal, part] of message.content.entries()) {
    if (part.type === "text" && part.text.trim()) {
      add(
        { target: "", entry: { tool: "assistant", status: "reported", result: ActionTrail.excerpt(part.text, 800) } },
        ordinal,
      )
    }
    if (part.type !== "tool") continue
    for (const item of observations(part)) {
      if (["todowrite", "recall_action", "search_actions"].includes(item.entry.tool)) continue
      add(item, ordinal)
    }
  }
  if (message.error)
    add(
      { target: "", entry: { tool: "assistant", status: "failed", result: cue(message.error.message) } },
      message.content.length,
    )
  return groups
}
