export * as SessionTemp from "./temporary.js"

import path from "node:path"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, mkdir, readdir, rm, rmdir, unlink } from "node:fs/promises"
import { promisify } from "node:util"
import { Effect } from "effect"

const exec = promisify(execFile)
const buckets = ["sessions", "images", "videos"]
const valid = /^ses_[a-zA-Z0-9_-]+$/
export const retention = 7 * 24 * 60 * 60 * 1000

function missing(error: unknown) {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") return
  throw error
}

// Never infer ownership from the project path, shell history, or a shared TEMP directory.
// Check each component separately: a junction in the bucket must not redirect a recursive delete.
async function directory(file: string, create = false) {
  if (create)
    await mkdir(file, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error
    })
  return (await lstat(file).catch(missing))?.isDirectory()
}

export function prepare(tmp: string, id: string) {
  return Effect.tryPromise(async () => {
    if (!valid.test(id) || !(await directory(tmp))) return
    const parent = path.join(tmp, "sessions")
    const root = path.join(parent, id)
    if ((await directory(parent, true)) && (await directory(root, true))) return root
  }).pipe(Effect.catch(() => Effect.succeed(undefined)))
}

export async function owners(tmp: string) {
  const ids = new Set<string>()
  if (!(await directory(tmp))) return ids
  for (const bucket of buckets) {
    const parent = path.join(tmp, bucket)
    if (!(await directory(parent))) continue
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      if (entry.isDirectory() && valid.test(entry.name)) ids.add(entry.name)
    }
  }
  return ids
}

export async function roots(tmp: string, id: string) {
  const result: string[] = []
  if (!valid.test(id) || !(await directory(tmp))) return result
  for (const bucket of buckets) {
    const parent = path.join(tmp, bucket)
    const root = path.join(parent, id)
    if ((await directory(parent)) && (await directory(root))) result.push(root)
  }
  return result
}

async function empty(dir: string) {
  await rmdir(dir).catch((error) => {
    if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") missing(error)
  })
}

// Keep Git metadata intact until the rest of the checkout has expired.
async function expire(dir: string, cutoff: number, signal: AbortSignal) {
  const entries = await readdir(dir)
  for (const name of entries) {
    signal.throwIfAborted()
    if (name === ".git") continue
    const file = path.join(dir, name)
    const stat = await lstat(file).catch(missing)
    if (!stat) continue
    if (stat.isDirectory()) await expire(file, cutoff, signal)
    else if (stat.mtimeMs <= cutoff) await unlink(file).catch(missing)
  }
  if (entries.includes(".git")) {
    const git = path.join(dir, ".git")
    if ((await readdir(dir)).length === 1 && (await stale(git, cutoff, signal))) {
      signal.throwIfAborted()
      await rm(git, { recursive: true, force: true })
    }
  }
  await empty(dir)
}

async function stale(file: string, cutoff: number, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted()
  const stat = await lstat(file)
  if (stat.mtimeMs > cutoff) return false
  if (!stat.isDirectory()) return true
  for (const name of await readdir(file)) {
    if (!(await stale(path.join(file, name), cutoff, signal))) return false
  }
  return true
}

// Compare actual bytes to HEAD, without running checkout filters, changing the index,
// or trusting filenames from a tree as paths to delete.
async function committed(dir: string, signal: AbortSignal) {
  const result = new Map<string, string>()
  const { stdout } = await exec("git", ["--no-lazy-fetch", "ls-tree", "-rz", "HEAD"], {
    cwd: dir,
    signal,
    timeout: 30000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_DIR: path.join(dir, ".git"), GIT_WORK_TREE: dir, GIT_TERMINAL_PROMPT: "0" },
  })
  for (const line of stdout.split("\0")) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/s.exec(line)
    if (match) result.set(path.join(dir, match[2]), match[1])
  }
  return result
}

async function compact(dir: string, signal: AbortSignal, tracked?: Map<string, string>) {
  const entries = await readdir(dir, { withFileTypes: true })
  const git = entries.find((e) => e.name === ".git")
  if (git) {
    if (git.isSymbolicLink()) return
    tracked = await committed(dir, signal).catch(() => undefined)
    if (!tracked) return
  }
  const unity =
    entries.some((e) => e.name === "Assets" && e.isDirectory()) &&
    entries.some((e) => e.name === "ProjectSettings" && e.isDirectory())
  for (const entry of entries) {
    signal.throwIfAborted()
    if (entry.name === ".git" || entry.isSymbolicLink()) continue
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const generated = entry.name === "node_modules" || (unity && ["Library", "Temp"].includes(entry.name))
      if (
        generated &&
        !tracked?.keys().some((name) => name.startsWith(file + path.sep)) &&
        !(await lstat(path.join(file, ".git")).catch(missing))
      ) {
        signal.throwIfAborted()
        await rm(file, { recursive: true, force: true })
      } else await compact(file, signal, tracked)
      continue
    }
    const oid = tracked?.get(file)
    if (!oid || !entry.isFile()) continue
    const before = await lstat(file)
    if (!before.isFile()) continue
    const hash = createHash(oid.length === 64 ? "sha256" : "sha1").update(`blob ${before.size}\0`)
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk)
    if (hash.digest("hex") !== oid) continue
    const after = await lstat(file)
    signal.throwIfAborted()
    if (after.ino === before.ino && after.ctimeMs === before.ctimeMs) await unlink(file)
  }
  await empty(dir)
}

export function clean(root: string, mode: "delete" | "compact" | "expire", now: number, signal: AbortSignal) {
  if (mode === "delete") return rm(root, { recursive: true, force: true, maxRetries: 2 })
  if (mode === "compact") return compact(root, signal)
  return expire(root, now - retention, signal)
}
