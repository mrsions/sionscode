import { constants, createReadStream } from "node:fs"
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
  open,
} from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser"
import { Flock } from "@opencode/util/flock"
import { Global } from "@opencode/util/global"
import { isRecord } from "@opencode/util/record"
import { databasePath } from "../database-path"
import { fileInfo } from "./file-info"
import { importDatabase, prepare, snapshot } from "./database"

type Roots = Pick<Global.Interface, "config" | "data" | "state">
type File = { from: string; to: string; mode: number }
export const configNames: readonly string[] = ["config.json", ...Global.projectConfigNames, ...Global.configNames]

export function openCodeRoots(home: string): Roots {
  return {
    config: path.resolve(home, ".config/sionscode"),
    data: path.resolve(home, ".local/share/sionscode"),
    state: path.resolve(home, ".local/state/sionscode"),
  }
}

// Resolve existing ancestors too: two non-existent paths under a junction can still overlap.
export async function physical(file: string): Promise<string> {
  const parent = path.dirname(file)
  if ((await fileInfo(file)) || parent === file) return realpath(file)
  return path.join(await physical(parent), path.basename(file))
}

export function inside(root: string, file: string) {
  const rel = path.relative(root, file)
  return !rel || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))
}

function decodeConfig(text: string, file: string) {
  const errors: ParseError[] = []
  const value: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || !isRecord(value)) throw new Error(`Invalid JSON/JSONC configuration in ${file}`)
  return value
}

// OpenCode accepts bare packages, legacy [package, options] pairs, and {package, options}.
function pluginTarget(entry: unknown) {
  if (typeof entry === "string") return entry.replace(/^-/, "")
  if (Array.isArray(entry) && typeof entry[0] === "string") return entry[0]
  if (isRecord(entry) && typeof entry.package === "string") return entry.package
  return JSON.stringify(entry)
}

// Add missing settings without replacing existing providers or erasing comments in the destination.
function fillConfig(text: string, current: Record<string, unknown>, incoming: Record<string, unknown>) {
  const configured = new Set(
    [current.plugin, current.plugins].flatMap((list) => (Array.isArray(list) ? list.map(pluginTarget) : [])),
  )
  function fill(base: Record<string, unknown>, additions: Record<string, unknown>, prefix: string[]) {
    for (const [key, value] of Object.entries(additions)) {
      const location = [...prefix, key]
      const previous = base[key]
      if (Object.hasOwn(base, key) && isRecord(previous) && isRecord(value)) {
        fill(previous, value, location)
        continue
      }
      let next = value
      if (!prefix.length && ["plugin", "plugins"].includes(key) && Array.isArray(value)) {
        if (Object.hasOwn(base, key) && !Array.isArray(previous)) continue
        const extra = value.filter((entry) => !configured.has(pluginTarget(entry)))
        if (!extra.length) continue
        next = [...(Array.isArray(previous) ? previous : []), ...extra]
      } else if (Object.hasOwn(base, key)) continue
      text = applyEdits(text, modify(text, location, next, { formattingOptions: { tabSize: 2, insertSpaces: true } }))
    }
  }
  fill(current, incoming, [])
  return text
}

export async function configPlan(files: string[], target: string, rewrite = (text: string) => text) {
  const current = await fileInfo(target)
  if (current && !current.isFile()) throw new Error(`Destination config is not a regular file: ${target}`)
  const before = current ? await readFile(target, "utf8") : undefined
  let after = before
  for (const file of files.toReversed()) {
    const text = await readFile(file, "utf8")
    const incoming = decodeConfig(text, file)
    after = after === undefined ? text : fillConfig(after, decodeConfig(after, target), incoming)
  }
  if (after === undefined) return
  after = rewrite(after)
  if (after === before) return
  const content = after
  return async () => {
    const tmp = path.join(path.dirname(target), `.import-${randomUUID()}`)
    try {
      await writeFile(tmp, content, { flag: "wx", mode: 0o600 })
      if (before === undefined) await link(tmp, target)
      else {
        if ((await readFile(target, "utf8")) !== before)
          throw new Error(`Configuration changed during import: ${target}`)
        await rename(tmp, target)
      }
    } finally {
      await rm(tmp, { force: true })
    }
  }
}

async function sqliteFile(file: string) {
  if (!/\.(db|sqlite|sqlite3)$/i.test(file)) return false
  const handle = await open(file, "r")
  try {
    const header = Buffer.alloc(16)
    await handle.read(header, 0, header.length, 0)
    return header.equals(Buffer.from("SQLite format 3\0"))
  } finally {
    await handle.close()
  }
}

async function publish(file: File) {
  const parent = path.dirname(file.to)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const staging = await mkdtemp(path.join(parent, ".import-"))
  const tmp = path.join(staging, "file")
  try {
    if (await sqliteFile(file.from)) snapshot(file.from, tmp)
    else await copyFile(file.from, tmp, constants.COPYFILE_EXCL)
    await chmod(tmp, 0o600 | (file.mode & 0o100))
    // Another writer can create the destination after walk() checked it.
    try {
      await link(tmp, file.to)
      return true
    } catch (error) {
      if (isRecord(error) && error.code === "EEXIST" && (await fileInfo(file.to))?.isFile()) return false
      throw error
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function sourceDatabase(data: string) {
  const standard = path.join(data, "opencode.db")
  if ((await fileInfo(standard)) || !(await fileInfo(data))?.isDirectory()) return standard
  const channels = (await readdir(data, { withFileTypes: true })).filter(
    (entry) => entry.isFile() && /^opencode-.+\.db$/.test(entry.name),
  )
  if (channels.length > 1)
    throw new Error(`Multiple OpenCode databases under ${data}; select one with --database <file>.`)
  return channels.length ? path.join(data, channels[0]!.name) : standard
}

interface Options {
  source: Roots | Pick<Roots, "config">
  target: Global.Interface
  database?: string
  dryRun: boolean
}

export async function importProfile({ source, target, database, dryRun }: Options) {
  const profile = "data" in source ? source : undefined
  const kinds: Array<keyof Roots> = profile ? ["config", "data", "state"] : ["config"]
  const sourceRoots = await Promise.all(
    kinds.map((kind) => physical(kind === "config" ? source.config : profile![kind])),
  )
  const destRoots = await Promise.all(kinds.map((kind) => physical(target[kind])))
  if (sourceRoots.some((src) => destRoots.some((dst) => inside(src, dst) || inside(dst, src))))
    throw new Error("Source and destination profile directories overlap. Select a separate source directory.")
  const sourceDB = database ? path.resolve(database) : profile && (await sourceDatabase(profile.data))
  const present = sourceDB ? await fileInfo(sourceDB) : undefined
  if ((database || present) && !present?.isFile()) throw new Error(`No source SQLite file at ${sourceDB}`)
  const destinationDB = databasePath(target.data)
  if (profile && destinationDB === ":memory:")
    throw new Error("A persistent destination database is required for profile import.")
  const destDB = profile && (await physical(destinationDB))
  const srcDB = sourceDB && (await physical(sourceDB))
  if (
    srcDB &&
    destDB &&
    (path.relative(srcDB, destDB) === "" ||
      sourceRoots.some((root) => inside(root, destDB)) ||
      destRoots.some((root) => inside(root, srcDB)))
  )
    throw new Error("Source and destination database paths overlap.")

  const run = async () => {
    const files: File[] = []
    const configs: string[] = []
    const supplements: Array<() => Promise<void>> = []
    const skipped: string[] = []
    let existing = 0
    let entries = 0
    const configTarget = path.join(destRoots[0]!, Global.configNames.at(-1)!)
    async function walk(kind: keyof Roots, from: string, to: string, top: boolean) {
      const dest = await fileInfo(to)
      if (dest && !dest.isDirectory()) throw new Error(`Destination is not a regular directory: ${to}`)
      for (const entry of await readdir(from, { withFileTypes: true })) {
        const src = path.join(from, entry.name)
        const dst = path.join(to, entry.name)
        if (kind === "state" && top && (entry.name === "locks" || /^service(?:-.*)?\.json$/.test(entry.name))) continue
        if (entry.isSymbolicLink()) {
          skipped.push(src)
          continue
        }
        if (entry.isDirectory()) {
          await walk(kind, src, dst, false)
          continue
        }
        if (!entry.isFile() || /\.(db|sqlite|sqlite3)-(wal|shm|journal)$/i.test(entry.name)) continue
        entries++
        if (kind === "config" && top && configNames.includes(entry.name)) {
          configs.push(src)
          continue
        }
        if (srcDB && path.relative(srcDB, src) === "") continue
        if ((destDB && path.relative(destDB, dst) === "") || path.relative(configTarget, dst) === "") {
          skipped.push(src)
          continue
        }
        const info = await fileInfo(dst)
        if (info) {
          if (!info.isFile()) throw new Error(`Destination is not a regular file: ${dst}`)
          if (top && kind === "config" && ["cli.json", "tui.json", "package.json"].includes(entry.name)) {
            const write = await configPlan([src], dst)
            if (write) {
              supplements.push(write)
              continue
            }
          }
          existing++
          continue
        }
        files.push({ from: src, to: dst, mode: (await stat(src)).mode })
      }
    }
    for (const [i, kind] of kinds.entries()) {
      if ((await fileInfo(sourceRoots[i]!))?.isDirectory()) await walk(kind, sourceRoots[i]!, destRoots[i]!, true)
    }
    if (!entries && !present)
      throw new Error(`No profile files found at ${source.config}${profile ? ` or ${profile.data}` : ""}`)
    configs.sort((a, b) => configNames.indexOf(path.basename(a)) - configNames.indexOf(path.basename(b)))
    const writeConfig = await configPlan(configs, configTarget)
    const stage = await mkdtemp(path.join(target.tmp, "profile-import-"))
    try {
      const auth = profile && (await fileInfo(path.join(profile.data, "auth.json")))
      const db =
        profile && destDB && (present || auth?.isFile())
          ? await prepare(stage, present ? sourceDB : undefined, profile.data, target, !!(await fileInfo(destDB)))
          : undefined
      const result = db && destDB ? await importDatabase(db.file, destDB, stage, dryRun) : undefined
      // Older OpenCode versions may carry extra tables that the current schema no longer uses.
      // Keep those rows available as a complete SQLite snapshot alongside the merged native data.
      let archive: string | undefined
      if (result?.archived.length && db?.original) {
        const root = path.join(target.data, "imports", "sionscode")
        const digest = createHash("sha256")
        for await (const chunk of createReadStream(db.original)) digest.update(chunk)
        archive = path.join(root, digest.digest("hex") + ".db")
        if (!dryRun && !(await fileInfo(archive))) {
          if ((await physical(root)) !== path.join(destRoots[1]!, "imports", "sionscode"))
            throw new Error(`Archive directory is a symbolic link: ${root}`)
          await publish({ from: db.original, to: archive, mode: 0o600 })
        }
      }
      let count = files.length + supplements.length
      if (!dryRun) {
        for (const file of files) {
          if (await publish(file)) continue
          existing++
          count--
        }
        for (const write of supplements) await write()
        if (writeConfig) {
          await mkdir(target.config, { recursive: true, mode: 0o700 })
          await writeConfig()
        }
      }
      return {
        files: count,
        existing,
        config: !!writeConfig,
        database: result,
        archive,
        skipped,
      }
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }
  return dryRun ? run() : Flock.withLock("profile-import", run, { dir: path.join(target.state, "locks") })
}
