export * as GeminiActionMemory from "./gemini-action-memory"

import { ActionTrail } from "@opencode/util/action-trail"
import { createHash, randomUUID } from "node:crypto"
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"

const hash = (text: string) => createHash("sha256").update(text).digest("hex")

export function directory(data: string, cwd: string) {
  return path.join(data, "action-memory", hash(cwd))
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Keep user-visible evidence. Provider thought signatures and inline attachments are not recall text.
function evidence(message: unknown) {
  if (!record(message) || !Array.isArray(message.parts)) return { parts: [] }
  const parts = message.parts
    .filter(record)
    .filter((part) => !part.thought)
    .map((part) => {
      if (typeof part.text === "string") return { text: part.text }
      if (part.functionCall) return { functionCall: part.functionCall }
      if (part.functionResponse) return { functionResponse: part.functionResponse }
      return { attachment: true }
    })
  return { role: message.role, parts }
}

export type Settings = {
  action_memory?: ActionTrail.Policy
  gemini?: { model?: string; prompt?: string; max_edit_bytes?: number }
  max_output_tokens?: number
}

async function store(dir: string, id: string, contents: string) {
  const file = path.join(dir, `${id}.json`)
  try {
    await access(file)
    return
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
  }
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const temp = path.join(dir, `${randomUUID()}.tmp`)
  try {
    await writeFile(temp, contents, { mode: 0o600, flag: "wx" })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}

/** Fold an entire settled call/result exchange. Keep Google's role order, call IDs and thought signatures on the wire. */
async function foldResult(call: unknown, result: unknown, dir: string, command: string, policy: ActionTrail.Policy) {
  if (!record(call) || call.role !== "model" || !Array.isArray(call.parts)) return
  if (!record(result) || (result.role !== "user" && result.role !== "function") || !Array.isArray(result.parts)) return
  const calls = call.parts.filter(record).map((part) => part.functionCall).filter(record)
  if (!calls.length || calls.length !== result.parts.length) return
  const parts = []
  let originalChars = 0
  let summaryChars = 0
  const contents = JSON.stringify([evidence(call), evidence(result)])
  if (!ActionTrail.matches(contents, policy)) return
  const id = hash(contents)
  const size = policy.cue_chars ?? 160
  for (const [i, part] of result.parts.entries()) {
    const fn = record(part) ? part.functionResponse : undefined
    const input = calls[i]!
    if (!record(fn) || typeof fn.name !== "string" || fn.name !== input.name || fn.id !== input.id ||
      fn.parts !== undefined || !record(fn.response)) return
    const output = JSON.stringify(fn.response)
    const label = ActionTrail.excerpt(output, size)
    const key = "error" in fn.response ? "error" : "output"
    const response = { [key]: `Folded ${fn.name} result: ${label}\nOriginal tool exchange: ${command} recall ${id} 2` }
    originalChars += output.length
    summaryChars += JSON.stringify(response).length
    parts.push({ ...part, functionResponse: { ...fn, response } })
  }
  if (originalChars - summaryChars < 4 * (policy.min_saved_tokens ?? 512)) return
  await store(dir, id, contents)
  return { ...result, parts }
}

export function editor(dir: string, command: string, settings: Settings = {}) {
  const policy = settings.action_memory ?? {}
  return (url: string) => {
    if (!/:(?:generateContent|streamGenerateContent)$/u.test(url.split("?")[0]!)) return
    return async (original: Buffer) => {
      if (!original.includes("<state_snapshot>") && !original.includes("functionResponse")) return original
      const envelope: unknown = JSON.parse(original.toString("utf8"))
      if (!record(envelope)) return original
      const request = record(envelope.request) ? envelope.request : envelope
      const system = request.systemInstruction
      if (!Array.isArray(request.contents)) return original
      const instructions = record(system) && Array.isArray(system.parts) ? system.parts : undefined
      const compressing = instructions?.some(
        (part) =>
          record(part) &&
          typeof part.text === "string" &&
          part.text.includes("distilling chat history") &&
          part.text.includes("<state_snapshot>"),
      )
      if (!instructions || !compressing) {
        if (policy.kinds && !policy.kinds.includes("tool")) return original
        const messages = request.contents
        const boundary = messages.length - (policy.protect_messages ?? 4)
        let changed = false
        for (let i = 1; i < boundary; i++) {
          const result = await foldResult(messages[i - 1], messages[i], dir, command, policy)
          if (!result) continue
          messages[i] = result
          changed = true
        }
        return changed ? Buffer.from(JSON.stringify(envelope)) : original
      }
      const model = settings.gemini?.model
      if (model && request !== envelope) envelope.model = model
      if (settings.max_output_tokens) {
        const generation = record(request.generationConfig) ? request.generationConfig : {}
        request.generationConfig = {
          ...generation,
          maxOutputTokens: Math.min(
            settings.max_output_tokens,
            typeof generation.maxOutputTokens === "number" ? generation.maxOutputTokens : Infinity,
          ),
        }
      }
      const entries = request.contents.map(evidence)
      const contents = JSON.stringify(entries)
      const id = hash(contents)
      await store(dir, id, contents)
      instructions.push({
        text: [
          settings.gemini?.prompt,
          policy.instruction ?? ActionTrail.instruction,
          `Inside the existing XML format, cite the 1-based message numbers in chronological order. Carry forward existing references unchanged. Include this lookup command beside the trail: ${command} recall ${id} NUMBER. It reads one original message from this project.`,
        ]
          .filter(Boolean)
          .join("\n"),
      })
      // Cues stay with the untrusted transcript, never in the system instruction.
      const last = request.contents.at(-1)
      if (record(last) && last.role === "user" && Array.isArray(last.parts)) {
        // The final user entry requests compression; it is not an action from the session.
        const cues = entries.slice(0, -1).flatMap((entry, index) => {
          const kind = entry.parts.some((part) => "functionCall" in part || "functionResponse" in part)
            ? "tool"
            : entry.role === "model"
              ? "assistant"
              : "user"
          if (policy.kinds && !policy.kinds.includes(kind)) return []
          const first = entry.parts[0]
          const preview = first && "text" in first ? first.text : JSON.stringify(first)
          if (policy.keywords?.length && !ActionTrail.matches(JSON.stringify(entry.parts), policy)) return []
          return [`${index + 1}: ${JSON.stringify(preview?.slice(0, policy.cue_chars ?? 72) ?? "")}`]
        })
        const selected = ActionTrail.landmarks(cues, policy)
        if (selected.length) last.parts.push({ text: `Message lookup cues:\n${selected.join("\n")}` })
      }
      const body = Buffer.from(JSON.stringify(envelope))
      return model && request === envelope ? { model, body } : body
    }
  }
}

export async function recall(dir: string, id: string, number: number) {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("Invalid action memory reference")
  const entries: unknown = JSON.parse(await readFile(path.join(dir, `${id}.json`), "utf8"))
  if (!Array.isArray(entries) || !Number.isSafeInteger(number) || number < 1 || number > entries.length)
    throw new Error("Action memory message number is out of range")
  return JSON.stringify(entries[number - 1], null, 2)
}
