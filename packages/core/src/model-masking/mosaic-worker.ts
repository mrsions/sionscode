import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { ai, Media } from "@opencode/ai/effect"
import { Effect, Semaphore, Stream } from "effect"
import { HttpClient } from "effect/http"
import { Mime } from "../mime.js"
import { blocked, type Inspect } from "./mosaic.js"
import worker from "./mosaic.py.txt"

const run = promisify(execFile)
const limit = 256 * 1024 * 1024
const cacheLimit = 32 * 1024 * 1024

async function processFile(bytes: Uint8Array, kind: "image" | "video", all: boolean, signal: AbortSignal) {
  const cwd = await mkdtemp(path.join(tmpdir(), "sions-mosaic-"))
  try {
    await writeFile(path.join(cwd, "source"), bytes, { mode: 0o600 })
    await writeFile(path.join(cwd, "worker.py"), worker)
    // Never resolve a Python project, script metadata or dependencies from the workspace.
    await run(
      "uv",
      [
        "run",
        "--no-config",
        "--no-project",
        "--isolated",
        "--python",
        "3.12",
        "--with",
        "nudenet==3.4.2",
        "--with",
        "av==16.1.0",
        "--with",
        "pillow==12.1.1",
        "python",
        "-I",
        "worker.py",
        kind,
        all ? "full" : "auto",
      ],
      { cwd, signal, windowsHide: true, timeout: 600_000 },
    )
    const file = path.join(cwd, "output")
    if ((await stat(file)).size > limit) throw new Error("size")
    const data = await readFile(file)
    const mime = Mime.detectMedia(data)
    if (!mime || Media.kindOf(mime) !== kind) throw new Error("format")
    return { data, mime }
  } finally {
    await rm(cwd, { force: true, recursive: true, maxRetries: 3 })
  }
}

// The same attachments recur in every step, and finish repeats streamed output.
// Bound CPU concurrency and retain only processed bytes, never source files or signed URLs.
export function make(http: HttpClient.HttpClient): Inspect {
  const permit = Semaphore.makeUnsafe(1)
  const cache = new Map<string, { data: Uint8Array; mime: string }>()
  let size = 0
  return (asset, kind, all) =>
    permit.withPermits(1)(
      Effect.gen(function* () {
        const parts: Uint8Array[] = []
        let length = 0
        yield* ai.chunks(asset).pipe(
          Stream.runForEach((chunk) => {
            length += chunk.byteLength
            if (length > limit) return Effect.fail(blocked())
            parts.push(chunk)
            return Effect.void
          }),
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.mapError(blocked),
        )
        if (!length) return yield* blocked()
        const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts)
        const key = createHash("sha256").update(`${kind}:${all}:`).update(bytes).digest("hex")
        const hit = cache.get(key)
        const result =
          hit ??
          (yield* Effect.tryPromise({
            try: (signal) => processFile(bytes, kind, all, signal),
            catch: blocked,
          }))
        if (!hit && result.data.length <= cacheLimit) {
          size += result.data.length
          cache.set(key, result)
          for (const [id, entry] of cache) {
            if (size <= cacheLimit && cache.size <= 128) break
            size -= entry.data.length
            cache.delete(id)
          }
        }
        return Media.bytes(result.data, result.mime, { info: asset.info })
      }),
    )
}
