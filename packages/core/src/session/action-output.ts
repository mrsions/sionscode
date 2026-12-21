export * as ActionOutput from "./action-output.js"

import { createHash } from "node:crypto"
import path from "node:path"
import type { Shell } from "../shell.js"
import type { FSUtil } from "@opencode/util/fs-util"
import { Effect, Option, Schema } from "effect"

const failure =
  /(?:^|[\s[(:])(?:fail(?:ed|ure|ures)?|fatal|panic|exception|error|assertionerror|traceback|not ok)\b|✗|실패|오류/i
// Free-running measurements ("observed 1:2 value=...") are not assertion fields.
const condition =
  /(?:^|\s)(?:source|fixture|revision|seed|port|detail|repro(?:duce)?|expected|received|observed|actual|input|version|case|scenario|원인|재현)\s*[:=]/i
const success = /^\s*(?:(?:[1-9]\d*\s+)?(?:pass(?:ed)?|ok)\b|all (?:checks|tests) passed\b|통과)/i
const zero = /\b(?:0 (?:fail|failed|failures?|errors?)|(?:failures?|errors?)[:=]\s*0)\b/gi

export function failed(line: string) {
  return failure.test(line.replace(zero, ""))
}

/** Recognize a counter only inside a strictly consecutive run with an unchanged total. */
export function progress(text: string) {
  if (!text.includes("progress: ")) return text
  const lines = text.split("\n")
  const output: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ""
    const match = /^progress: (0|[1-9]\d{0,8})\/([1-9]\d{0,8})(\r?)$/.exec(line)
    output.push(line)
    if (!match) continue
    const start = Number(match[1])
    let n = start
    while (n < Number(match[2]) && lines[i + n - start + 1] === `progress: ${n + 1}/${match[2]}${match[3]}`) n++
    if (n - start < 4) continue
    i += n - start
    output.push(`[${n - start - 1} progress updates omitted]${match[3]}`, lines[i] ?? "")
  }
  return output.join("\n")
}

// An exit code describes the invocation. Assertions and their reproduction conditions live in the output.
export function diagnostics(text: string) {
  const lines = text.split("\n")
  const errors: number[] = []
  const context: number[] = []
  let pass = -1
  for (const [i, line] of lines.entries()) {
    if (failed(line)) errors.push(i)
    else if (condition.test(line)) context.push(i)
    if (success.test(line)) pass = i
  }
  const selected = [
    ...new Set([...errors, ...(errors.length ? context : []), ...errors.flatMap((i) => [i - 1, i + 1])]),
  ].filter((i) => i >= 0 && i < lines.length)
  const evidence = selected.slice(0, 12).sort((a, b) => a - b)
  if (!errors.length && pass !== -1) evidence.push(pass)
  return {
    failed: errors.length > 0,
    passed: !errors.length && pass !== -1,
    incomplete: selected.length > evidence.length || evidence.some((i) => (lines[i]?.length ?? 0) > 480),
    lines: [...new Set(evidence)].map((i) => {
      const line = lines[i] ?? ""
      const hit = Math.max(0, line.search(failure) - 100)
      return `L${i + 1}: ${hit ? "…" : ""}${line.slice(hit, hit + 480)}${line.length > hit + 480 ? "…" : ""}`
    }),
  }
}

export const Range = Schema.Struct({
  call: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  aroundError: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6144 }))),
})
export type Range = typeof Range.Type

/** Start near the diagnostic; the caller can walk the original output in either direction. */
export function failureRange(call: number): Range {
  return { call, aroundError: true, limit: 1536 }
}

export const Page = Schema.Struct({
  status: Schema.Literals(["ok", "unavailable", "no_match", "invalid_offset"]),
  offset: Schema.Int,
  next: Schema.optionalKey(Schema.Int),
  text: Schema.String,
})
export type Page = typeof Page.Type

export type Owner = { sessionID: string; messageID: string; callID: string }
export function suffix(owner: Owner) {
  return (
    "-" +
    createHash("sha256")
      .update(JSON.stringify([owner.sessionID, owner.messageID, owner.callID]))
      .digest("hex")
  )
}

// Offset and next are UTF-8 byte positions, including CR/LF. Bounded even for a single very long line.
export function page(bytes: Uint8Array, input: Range, base = 0, size = bytes.length): Page {
  let start = (input.offset ?? 0) - base
  if (input.aroundError) {
    let skip = 0
    while (continuation(bytes[skip])) skip++
    const text = Buffer.from(bytes.subarray(skip)).toString()
    const hit = text.replace(zero, (match) => " ".repeat(match.length)).search(failure)
    if (hit < 0) return { status: "no_match", offset: 0, text: "" }
    start = Math.max(skip, skip + Buffer.byteLength(text.slice(0, hit)) - Math.floor((input.limit ?? 6144) / 3))
    while (continuation(bytes[start])) start++
  }
  if (start < 0 || start + base > size || continuation(bytes[start]))
    return { status: "invalid_offset", offset: start + base, text: "" }
  let end = Math.min(bytes.length, start + (input.limit ?? 6144))
  while (end > start && continuation(bytes[end])) end--
  if (end === start && start + base < size) return { status: "invalid_offset", offset: start + base, text: "" }
  return {
    status: "ok",
    offset: start + base,
    ...(end + base < size ? { next: end + base } : {}),
    text: Buffer.from(bytes.subarray(start, end)).toString(),
  }
}

function continuation(byte?: number) {
  return byte !== undefined && (byte & 0xc0) === 0x80
}

export const retained = Effect.fnUntraced(function* (
  fs: FSUtil.Interface,
  directory: string,
  owner: Owner,
  file: unknown,
  input: Range,
) {
  const absent: Page = { status: "unavailable", offset: 0, text: "" }
  // Neither user input, a printed path nor another call's metadata can select a file.
  if (typeof file !== "string" || !/^tool_[a-zA-Z0-9]+-[a-f0-9]{64}$/.test(file) || !file.endsWith(suffix(owner)))
    return absent
  return yield* Effect.gen(function* () {
    const resolved = yield* fs.realPath(path.join(directory, file))
    if (resolved !== path.join(yield* fs.realPath(directory), file)) return absent
    const handle = yield* fs.open(resolved)
    const size = Number((yield* handle.stat).size)
    const offset = input.offset ?? 0
    if (offset > size) return { status: "invalid_offset", offset, text: "" } satisfies Page
    const limit = input.limit ?? 6144
    if (input.aroundError) {
      // Overlap windows so an error split at an I/O boundary is detected with both neighbours.
      const step = 64 * 1024
      for (let pos = 0; pos < size; pos += step) {
        const base = Math.max(0, pos - limit - 64)
        yield* handle.seek(BigInt(base), "start")
        const block = yield* handle.readAlloc(step + 2 * limit + 128)
        if (Option.isNone(block)) return absent
        const result = page(block.value, input, base, size)
        if (
          result.status === "ok" &&
          (base + block.value.length >= size || result.offset + limit < base + block.value.length)
        )
          return result
      }
      return { status: "no_match", offset: 0, text: "" } satisfies Page
    }
    yield* handle.seek(BigInt(offset), "start")
    const block = yield* handle.readAlloc(limit + 4)
    return page(
      Option.getOrElse(block, () => new Uint8Array()),
      input,
      offset,
      size,
    )
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => absent),
  )
})

// Shell bounds its own stdout before generic tool truncation. Use its owned,
// redacted cursor API rather than following a path printed in the transcript.
export const shell = Effect.fnUntraced(function* (service: Shell.Interface, owner: Owner, input: Range) {
  const absent: Page = { status: "unavailable", offset: 0, text: "" }
  const info = yield* service.byToolCall(
    {
      sessionID: owner.sessionID,
      assistantMessageID: owner.messageID,
      callID: owner.callID,
    },
    { includeSpawned: true },
  )
  if (!info || info.status === "running") return absent
  return yield* Effect.gen(function* () {
    const limit = input.limit ?? 6144
    let offset = input.offset ?? 0
    if (offset) {
      const cursor = Math.max(0, offset - 4)
      const prior = yield* service.output(info.id, { cursor, limit: offset - cursor })
      if (prior.cursor !== offset) return { status: "invalid_offset", offset, text: "" } satisfies Page
    }
    while (true) {
      const block = yield* service.output(info.id, { cursor: offset, limit: input.aroundError ? 65536 : limit })
      if (!input.aroundError) {
        return {
          status: "ok",
          offset,
          text: block.output,
          ...(block.cursor < block.size && { next: block.cursor }),
        } satisfies Page
      }
      if (failed(block.output)) {
        const bytes = Buffer.from(block.output)
        if (bytes.length === block.cursor - offset) return page(bytes, input, offset, block.size)
        // Secret substitution can change the number of bytes. Never infer a raw cursor
        // from the redacted text. Re-read using cursor positions owned by Shell.
        let cursor = offset
        while (cursor < block.cursor) {
          const part = yield* service.output(info.id, { cursor, limit })
          if (failed(part.output))
            return {
              status: "ok",
              offset: cursor,
              text: part.output,
              ...(part.cursor < part.size && { next: part.cursor }),
            } satisfies Page
          if (part.cursor <= cursor) return absent
          cursor = part.cursor
        }
      }
      if (block.cursor >= block.size) return { status: "no_match", offset: 0, text: "" } satisfies Page
      if (block.cursor <= offset) return absent
      // Re-read enough of the end to catch a diagnostic split between pages.
      offset = Math.max(offset + 1, block.cursor - 48)
      const aligned = yield* service.output(info.id, { cursor: offset, limit: 4 })
      offset = aligned.cursor
    }
  }).pipe(Effect.orElseSucceed(() => absent))
})
