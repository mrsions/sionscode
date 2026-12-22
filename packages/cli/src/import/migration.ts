import { Flock } from "@opencode/util/flock"
import { Global } from "@opencode/util/global"
import { isRecord } from "@opencode/util/record"
import { mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, rmdir, stat, symlink, unlink } from "node:fs/promises"
import path from "node:path"
import { databasePath } from "../database-path"
import { importDatabase, prepare } from "./database"
import { fileInfo } from "./file-info"
import { configNames, configPlan, inside, physical } from "./profile"
import { moveWorktree, relocation, type Move } from "./relocation"

const kinds = ["config", "data", "state", "cache"] as const
type Root = Move & { kind: (typeof kinds)[number] | "storage"; alias: boolean }
const registration = /^service(?:-.*)?\.json$/
const database = /^opencode(?:-.+)?\.db$/i
const sidecar = /^opencode(?:-.+)?\.db-(?:wal|shm|journal)$/i

async function discover(target: Global.Interface) {
  const roots: Root[] = []
  const destinations = await Promise.all(kinds.map((kind) => physical(target[kind])))
  for (const kind of kinds) {
    const to = target[kind]
    const parent = path.dirname(Global.Path[kind])
    for (const name of ["sions", "opencode"]) {
      const from = path.join(parent, name)
      const info = await fileInfo(from)
      if (!info) continue
      // A legacy alias may point at the new profile or at the other legacy directory.
      // Never traverse and remove the contents of a linked external directory.
      if (info.isSymbolicLink()) {
        const link = path.resolve(parent, await readlink(from))
        if (![to, path.join(parent, name === "sions" ? "opencode" : "sions")].some((p) => !path.relative(p, link)))
          throw new Error(`External profile link / 외부 프로필 링크: ${from}`)
        roots.push({ from, to, kind, alias: true })
        continue
      }
      if (!info.isDirectory()) throw new Error(`Not a profile directory / 프로필 폴더가 아닙니다: ${from}`)
      const source = await physical(from)
      if (
        destinations.some((dest) => inside(source, dest) || inside(dest, source)) ||
        roots.some((root) => inside(root.from, from) || inside(from, root.from))
      )
        throw new Error(`Overlapping profile paths / 프로필 경로가 겹칩니다: ${from}`)
      roots.push({ from, to, kind, alias: false })
    }
  }
  // Builds that already used the new state root still named the TUI channel folder "sions".
  const from = path.join(target.state, "sions")
  if ((await fileInfo(from))?.isDirectory()) {
    const to = path.join(target.state, "sionscode")
    const current = await fileInfo(to)
    if (current && !current.isDirectory()) throw new Error(`Invalid TUI storage / 잘못된 TUI 저장 경로: ${to}`)
    roots.unshift({ kind: "storage", from, to, alias: false })
  }
  return roots
}

async function checkServices(states: string[]) {
  for (const state of states) {
    for (const entry of await readdir(state, { withFileTypes: true })) {
      if (!entry.isFile() || !registration.test(entry.name)) continue
      const file = path.join(state, entry.name)
      const text = await readFile(file, "utf8")
      let info: unknown
      try {
        info = JSON.parse(text)
      } catch {
        continue // Stale registration; keep it in the backup, not in the new discovery path.
      }
      if (!isRecord(info) || typeof info.pid !== "number" || !Number.isSafeInteger(info.pid) || info.pid <= 0) continue
      try {
        process.kill(info.pid, 0)
      } catch (error) {
        if (isRecord(error) && error.code === "ESRCH") continue
      }
      throw new Error(`Stop the service before migration / 이전 전에 서비스를 종료하세요 (PID ${info.pid}): ${file}`)
    }
  }
}

async function settings(roots: Root[], target: string, rewrite: (text: string) => string) {
  const global = Global.configNames[0]
  const groups = new Map<string, string[]>([
    [global, []],
    ["cli.json", []],
  ])
  const originals = new Set<string>()
  for (const root of roots) {
    if (root.kind !== "config") continue
    const entries = await readdir(root.from, { withFileTypes: true })
    for (const entry of entries.sort((a, b) => configNames.indexOf(b.name) - configNames.indexOf(a.name))) {
      const name = configNames.includes(entry.name) ? global : entry.name
      if (![global, "cli.json", "tui.json", "package.json"].includes(name) && !registration.test(name)) continue
      const file = path.join(root.from, entry.name)
      if (!entry.isFile()) throw new Error(`Not a regular config file / 일반 설정 파일이 아닙니다: ${file}`)
      const group = groups.get(name) ?? []
      group.push(file)
      groups.set(name, group)
      originals.add(file)
    }
  }
  const writes = []
  for (const [name, files] of groups) {
    // configPlan fills missing values starting at the end: current > Sions > OpenCode.
    const write = await configPlan(files.reverse(), path.join(target, name), rewrite)
    if (write) writes.push(write)
  }
  return { originals, writes }
}

// Local builds can contain an older copy of the release sessions. Never let the
// channel running the migration determine which legacy history wins.
function rank(name: string) {
  if (name === "opencode-sions.db") return 0
  if (name === "opencode.db") return 1
  if (name === "opencode-local.db") return 2
  return 3
}

// Transactions can be committed to the WAL without touching the main file.
async function databaseVersion(file: string) {
  const files = await Promise.all([file, file + "-wal", file + "-journal"].map(fileInfo))
  return files.map((info) => (info?.size ? `${info.ino}:${info.size}:${info.mtimeMs}` : "")).join("/")
}

async function stageDatabases(roots: Root[], target: Global.Interface, stage: string) {
  const versions = new Map<string, string>()
  let combined: string | undefined
  for (const root of roots) {
    if (root.kind !== "data") continue
    const entries = await readdir(root.from, { withFileTypes: true })
    const files = entries.filter((entry) => database.test(entry.name))
    files.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
    const sources: Array<string | undefined> = []
    for (const entry of files) {
      const file = path.join(root.from, entry.name)
      if (!entry.isFile()) throw new Error(`Not a regular database / 일반 DB 파일이 아닙니다: ${file}`)
      versions.set(file, await databaseVersion(file))
      sources.push(file)
    }
    if (!sources.length && entries.some((entry) => entry.name === "auth.json" && entry.isFile()))
      sources.push(undefined)
    for (const source of sources) {
      // Migrate snapshots (including committed WAL pages) and merge into a single staged
      // database first. A failure in the last profile must not publish the first one.
      const directory = await mkdtemp(path.join(stage, "db-"))
      const { file } = await prepare(directory, source, root.from, target, false)
      if (combined) {
        await importDatabase(file, combined, directory, false)
        await rm(directory, { recursive: true })
      } else combined = file
    }
  }
  async function verify() {
    for (const [file, version] of versions)
      if (version !== (await databaseVersion(file)))
        throw new Error(`Database changed during migration / 이전 중에 DB가 변경되었습니다: ${file}`)
  }
  return { databases: [...versions.keys()], combined, verify }
}

async function moveFiles(roots: Root[], originals: Set<string>, relocate: (file: string) => string) {
  const backups = new Map<string, string>()
  for (const root of roots) {
    async function save(from: string) {
      let folder = backups.get(root.to)
      if (!folder) {
        folder = await mkdtemp(path.join(root.to, ".migration-"))
        backups.set(root.to, folder)
      }
      const dest = path.join(folder, `legacy-${path.basename(root.from)}`, path.relative(root.from, from))
      await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 })
      await rename(from, dest)
    }

    async function move(from: string, to: string) {
      const entries = await readdir(from, { withFileTypes: true })
      for (const entry of entries) {
        const src = path.join(from, entry.name)
        const channel = root.kind === "state" && from === root.from && entry.name === "sions"
        const dst = path.join(to, channel ? "sionscode" : entry.name)
        if (
          from === root.from &&
          (originals.has(src) ||
            (root.kind === "data" && (database.test(entry.name) || sidecar.test(entry.name))) ||
            (root.kind === "state" && (entry.name === "locks" || registration.test(entry.name))))
        ) {
          await save(src)
          continue
        }
        let existing = await fileInfo(dst)
        // Some upgrades linked an entry in the new profile directly to its old location.
        // Replace that alias with the real entry, or it would dangle after the move.
        if (existing?.isSymbolicLink() && !path.relative(path.resolve(to, await readlink(dst)), src)) {
          await unlink(dst)
          existing = undefined
        }
        // The old managed layout was worktree/<project>/<name>. Stop descending at
        // a checkout, even on collision: never merge two working trees file by file.
        const parts = path.relative(root.from, src).split(path.sep)
        const managed = root.kind === "data" && parts[0] === "worktree" && entry.isDirectory()
        if (managed && parts.length === 3) {
          if (existing) await save(src)
          else if (!(await moveWorktree(src, dst))) await rename(src, dst)
        } else if (
          entry.isDirectory() &&
          (existing?.isDirectory() || (!existing && (root.kind === "config" || managed)))
        ) {
          if (!existing) await mkdir(dst, { mode: 0o700 })
          await move(src, dst)
        } else if (existing) {
          // Includes file/directory conflicts and destination symlinks. Never follow a link to write.
          await save(src)
        } else if (entry.isSymbolicLink()) {
          const original = await readlink(src)
          const absolute = path.resolve(from, original)
          const next = relocate(absolute)
          const link = path.isAbsolute(original) ? next : path.relative(to, next) || "."
          if (link === original) await rename(src, dst)
          else {
            const directory =
              process.platform === "win32" &&
              (await stat(src).catch(() => stat(next).catch(() => undefined)))?.isDirectory()
            await symlink(directory ? next : link, dst, directory ? "junction" : "file")
            await unlink(src)
          }
        } else {
          // Move large repos, blobs and caches intact when there is no collision.
          await rename(src, dst)
        }
      }
      // Never recursively delete a source. A concurrent new entry makes this fail safely.
      await rmdir(from)
    }
    await mkdir(root.to, { recursive: true, mode: 0o700 })
    await move(root.from, root.to)
  }
  return [...backups.values()]
}

export async function migrate(target: Global.Interface, dryRun: boolean) {
  const run = async () => {
    const roots = await discover(target)
    const destination = databasePath(target.data)
    if (!roots.length) return { roots, databases: [], destination, backups: [] }
    const sources = roots.filter((root) => !root.alias)
    const states = [target.state, ...sources.filter((root) => root.kind === "state").map((root) => root.from)]
    if (!dryRun) await checkServices(states)
    const dbPath = destination === ":memory:" ? undefined : await physical(destination)
    if (!dbPath || sources.some((root) => inside(root.from, dbPath) || inside(root.from, target.tmp)))
      throw new Error(`Unsafe migration database / 이전할 수 없는 DB 경로: ${destination}`)
    const channels = roots
      .filter((root) => root.kind === "state")
      .map((root) => ({
        from: path.join(root.from, "sions"),
        to: path.join(root.to, "sionscode"),
      }))
    const paths = relocation(target.home, [...roots, ...channels])
    const config = await settings(sources, target.config, paths.rewrite)
    const stage = await mkdtemp(path.join(target.tmp, "migration-"))
    try {
      const { databases, combined, verify } = await stageDatabases(sources, target, stage)
      if (combined) {
        if (!dryRun) {
          await checkServices(states)
          await verify()
        }
        await importDatabase(combined, destination, stage, dryRun, paths)
      }
      if (dryRun) return { roots, databases, destination, backups: [] }
      await verify()
      for (const write of config.writes) await write()
      const backups = await moveFiles(sources, config.originals, paths.relocate)
      for (const root of roots) if (root.alias) await unlink(root.from)
      return { roots, databases, destination, backups }
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }
  return dryRun ? run() : Flock.withLock("profile-import", run, { dir: path.join(target.state, "locks") })
}
