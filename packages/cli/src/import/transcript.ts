import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { glob, stat } from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"
import { fileInfo } from "./file-info"
import { isRecord } from "@opencode/util/record"

export type Source = "claude" | "codex"

type Turn = { role: "user" | "assistant"; text: string; time: number; model?: string; fallbackFor?: string }

function text(value: unknown): string {
  if (typeof value === "string") return value
  if (!Array.isArray(value)) return ""
  return value
    .map((part) => {
      if (!isRecord(part)) return typeof part === "string" ? part : ""
      if (typeof part.text === "string") return part.text
      if (part.type === "thinking" && typeof part.thinking === "string") return part.thinking
      if (part.type === "tool_result") return text(part.content)
      // Keep non-text blocks (including historical tool calls) readable, without replaying them.
      return JSON.stringify(part)
    })
    .filter(Boolean)
    .join("\n")
}

function id(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32)
}

export async function transcript(source: Source, file: string, override?: string, archived = false) {
  const fallback = (await stat(file)).mtimeMs
  const turns: Turn[] = []
  const responseRoles = new Set<string>()
  let turnID = ""
  let sessionID: string | undefined
  let cwd: string | undefined
  let title: string | undefined
  let model: string | undefined
  let line = 0
  const stream = createReadStream(file, { encoding: "utf8" })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const raw of lines) {
      line++
      if (!raw.trim()) continue
      let row: unknown
      try {
        row = JSON.parse(raw)
      } catch {
        throw new Error(`Invalid JSON in ${file}:${line}`)
      }
      if (!isRecord(row)) continue
      const timestamp = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN
      const time = Math.trunc(Number.isFinite(timestamp) ? timestamp : fallback)
      if (source === "claude") {
        if (typeof row.cwd === "string") cwd ??= row.cwd
        if (typeof row.sessionId === "string") sessionID ??= row.sessionId
        if (row.type === "custom-title" && typeof row.customTitle === "string") title = row.customTitle
        if (row.type === "summary" && typeof row.summary === "string") title ??= row.summary
        if (row.type !== "user" && row.type !== "assistant") continue
        if (!isRecord(row.message)) continue
        const content = text(row.message.content)
        if (content)
          turns.push({
            role: row.type,
            text: content,
            time,
            model: typeof row.message.model === "string" ? row.message.model : undefined,
          })
        continue
      }

      const payload = row.payload
      if (!isRecord(payload)) continue
      if (typeof payload.turn_id === "string" && (row.type === "turn_context" || payload.type === "task_started"))
        turnID = payload.turn_id
      if (row.type === "session_meta") {
        if (typeof payload.id === "string") sessionID = payload.id
        if (typeof payload.cwd === "string") cwd = payload.cwd
      }
      if (row.type === "turn_context") {
        if (typeof payload.cwd === "string") cwd ??= payload.cwd
        if (typeof payload.model === "string") model = payload.model
      }
      if (row.type === "response_item" && payload.type === "message") {
        if (payload.role !== "user" && payload.role !== "assistant") continue
        const content = text(payload.content)
        if (content) {
          responseRoles.add(`${turnID}:${payload.role}`)
          turns.push({ role: payload.role, text: content, time, model })
        }
      }
      if (
        row.type === "response_item" &&
        typeof payload.type === "string" &&
        /^(function_call|custom_tool_call)(_output)?$/.test(payload.type)
      ) {
        turns.push({ role: "assistant", text: JSON.stringify(payload), time, model })
      }
      // Some rollouts only record one side of a turn as an event; newer ones mirror response items here.
      if (
        row.type === "event_msg" &&
        (payload.type === "user_message" || payload.type === "agent_message") &&
        typeof payload.message === "string"
      ) {
        const role = payload.type === "user_message" ? "user" : "assistant"
        turns.push({
          role,
          fallbackFor: `${turnID}:${role}`,
          text: payload.message,
          time,
          model,
        })
      }
    }
  } finally {
    lines.close()
    stream.destroy()
  }

  const history = turns.filter((turn) => !turn.fallbackFor || !responseRoles.has(turn.fallbackFor))
  if (!history.length) return
  const directory = override ? path.resolve(override) : cwd
  if (!directory || !path.isAbsolute(directory))
    throw new Error(`No local absolute project directory in ${file}; pass --directory <path>`)
  const name = path.basename(file, ".jsonl")
  // Claude subagent files can share the parent's sessionId.
  const identity = id(source, sessionID ?? name, source === "claude" && name.startsWith("agent-") ? name : "")
  const messages = history.map((turn, index) => {
    const base = { id: "msg_" + id(identity, String(index)), time: { created: turn.time } }
    if (turn.role === "user") return { ...base, type: "user" as const, text: turn.text }
    return {
      ...base,
      type: "assistant" as const,
      agent: "build",
      model: { providerID: source === "claude" ? "anthropic" : "openai", id: turn.model ?? "unknown" },
      content: [{ type: "text" as const, text: turn.text }],
      time: { created: turn.time, completed: turn.time },
    }
  })
  const created = history[0]!.time
  const updated = history.at(-1)!.time
  const location = { directory }
  return {
    location,
    info: {
      id: "ses_" + identity,
      projectID: "global",
      location,
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      title:
        title ??
        history
          .find((turn) => turn.role === "user")
          ?.text.trim()
          .split(/\r?\n/, 1)[0]
          ?.slice(0, 100) ??
        name,
      time: { created, updated, ...(archived ? { archived: updated } : {}) },
    },
    messages,
  }
}

export async function* histories(source: Source, root: string, directory?: string) {
  const folders = source === "claude" ? ["projects"] : ["sessions", "archived_sessions"]
  let found = false
  for (const folder of folders) {
    const cwd = path.join(root, folder)
    if (!(await fileInfo(cwd))?.isDirectory()) continue
    for await (const relative of glob("**/*.jsonl", { cwd })) {
      const file = path.join(cwd, relative)
      if (!(await fileInfo(file))?.isFile()) continue
      found = true
      yield { file, data: await transcript(source, file, directory, folder === "archived_sessions") }
    }
  }
  if (!found) throw new Error(`No ${source} conversation files under ${root}`)
}
