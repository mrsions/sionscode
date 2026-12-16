import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { Readable } from "node:stream"
import { ZipWriter, Uint8ArrayReader } from "@zip.js/zip.js"

const exec = promisify(execFile)
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await exec(
    "git",
    ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args],
    {
      cwd,
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
      encoding: "buffer",
      maxBuffer: 128 * 1024 * 1024,
      windowsHide: true,
    },
  )
  return stdout
}

function paths(data: Buffer) {
  return utf8.decode(data).split("\0").filter(Boolean)
}

function inside(root: string, candidate: string) {
  const relative = path.relative(root, candidate)
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

async function snapshot(directory: string) {
  const diff = [
    "diff",
    "--binary",
    "--full-index",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-renames",
    "--src-prefix=a/",
    "--dst-prefix=b/",
  ]
  const [staged, unstaged, changed, others, index, head, branch] = await Promise.all([
    git(directory, ...diff, "--cached", "HEAD", "--"),
    git(directory, ...diff, "--"),
    git(directory, ...diff, "--name-only", "--diff-filter=ACMT", "-z", "HEAD", "--"),
    git(directory, "ls-files", "--others", "-z"),
    git(directory, "ls-files", "-v", "--stage", "-z"),
    git(directory, "rev-parse", "HEAD"),
    git(directory, "branch", "--show-current"),
  ])
  // A normal diff cannot reproduce conflicted index stages, hidden index changes or submodule contents.
  if (paths(index).some((entry) => !/^H (100[0-7]{3}|120000) [0-9a-f]+ 0\t/.test(entry)))
    throw new Error("충돌, 서브모듈 또는 변경을 숨기는 인덱스 항목이 있어 워크트리를 닫을 수 없습니다.")
  const files = new Map<string, string>()
  for (const name of new Set([...paths(changed), ...paths(others)])) {
    const file = path.join(directory, name)
    if (
      !inside(directory, file) ||
      name.endsWith("/") ||
      name.includes("\\") ||
      name !== name.trimEnd() ||
      name.split("/").includes(".git") ||
      !inside(directory, await fs.realpath(path.dirname(file)))
    )
      throw new Error(`워크트리 항목을 백업할 수 없습니다: ${name}`)
    const stat = await fs.lstat(file, { bigint: true })
    if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error(`워크트리 항목을 백업할 수 없습니다: ${name}`)
    files.set(name, [stat.mode, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"))
  }
  return { staged, unstaged, files, head: head.toString().trim(), branch: utf8.decode(branch).trimEnd() }
}

async function backup(directory: string, original: string, config: string, sessionID: string) {
  const state = await snapshot(directory)
  // A detached commit with no surviving ref also needs a backup, even in a clean checkout.
  const detached =
    !state.branch &&
    !(await git(directory, "for-each-ref", "--contains=HEAD", "--count=1", "--format=%(refname)")).length
  if (!detached && !state.staged.length && !state.unstaged.length && !state.files.size) return
  const destination = path.join(config, "backup", "worktrees")
  await fs.mkdir(destination, { recursive: true, mode: 0o700 })
  if (inside(directory, await fs.realpath(destination)))
    throw new Error("백업 디렉터리는 워크트리 밖에 있어야 합니다.")
  const date = new Date().toISOString()
  const filename = `${path.basename(original)}-${date.replaceAll(":", "-")}.zip`
  const archive = path.join(destination, filename)
  const temporary = `${archive}.${randomUUID()}.partial`
  const output = await fs.open(temporary, "wx", 0o600)
  try {
    const writer = new ZipWriter(
      new WritableStream<Uint8Array>({
        write: (chunk) => output.writeFile(chunk),
      }),
      { dataDescriptorSignature: true },
    )
    const add = (name: string, bytes: Uint8Array) => writer.add(name, new Uint8ArrayReader(Uint8Array.from(bytes)))
    await add(
      "worktree.json",
      Buffer.from(
        JSON.stringify(
          {
            directory: original,
            name: path.basename(original),
            sessionID,
            head: state.head,
            branch: state.branch || null,
            date,
          },
          null,
          2,
        ),
      ),
    )
    if (detached) {
      const bundle = `${temporary}.bundle`
      try {
        await git(directory, "bundle", "create", bundle, "HEAD", "--not", "--glob=refs/*")
        await writer.add("detached.bundle", Readable.toWeb(createReadStream(bundle)))
      } finally {
        await fs.rm(bundle, { force: true })
      }
    }
    if (state.staged.length) await add("staged.patch", state.staged)
    if (state.unstaged.length) await add("unstaged.patch", state.unstaged)
    for (const name of state.files.keys()) {
      const file = path.join(directory, name)
      const stat = await fs.lstat(file)
      const options = {
        versionMadeBy: 0x0314,
        externalFileAttributes: (stat.mode << 16) >>> 0,
        lastModDate: stat.mtime,
      }
      if (stat.isSymbolicLink()) {
        await writer.add(
          `files/${name}`,
          new Uint8ArrayReader(Uint8Array.from(await fs.readlink(file, { encoding: "buffer" }))),
          options,
        )
        continue
      }
      const stream = createReadStream(file)
      try {
        await writer.add(`files/${name}`, Readable.toWeb(stream), options)
      } finally {
        stream.destroy()
      }
    }
    await writer.close()
    await output.sync()
    await output.close()
    const current = await snapshot(directory)
    if (
      current.head !== state.head ||
      current.branch !== state.branch ||
      !state.staged.equals(current.staged) ||
      !state.unstaged.equals(current.unstaged) ||
      current.files.size !== state.files.size ||
      [...state.files].some(([name, stamp]) => current.files.get(name) !== stamp)
    )
      throw new Error("백업 도중 워크트리가 변경되었습니다. /close-worktree 명령을 다시 실행하세요.")
    // Exclusive publication: another close must never overwrite an existing backup.
    await fs.link(temporary, archive)
    return archive
  } finally {
    await output.close()
    await fs.unlink(temporary)
  }
}

export async function closeWorktree(input: { directory: string; config: string; sessionID: string }) {
  const original = await fs.realpath(
    utf8.decode(await git(input.directory, "rev-parse", "--show-toplevel")).replace(/\r?\n$/, ""),
  )
  const metadata = paths(await git(original, "worktree", "list", "--porcelain", "-z"))
  const registered = metadata.filter((field) => field.startsWith("worktree ")).map((field) => field.slice(9))
  if (!registered.slice(1).some((directory) => path.relative(original, directory) === ""))
    throw new Error("/close-worktree는 연결된 Git 워크트리에서만 실행할 수 있습니다.")
  const common = await fs.realpath(
    utf8.decode(await git(original, "rev-parse", "--path-format=absolute", "--git-common-dir")).replace(/\r?\n$/, ""),
  )
  const config = await fs.realpath(input.config)
  if (inside(original, config)) throw new Error("백업 디렉터리는 워크트리 밖에 있어야 합니다.")
  const gitDir = utf8.decode(await git(original, "rev-parse", "--absolute-git-dir")).replace(/\r?\n$/, "")
  const entries = await fs.readdir(gitDir)
  if (
    entries.some((name) =>
      /^(MERGE_HEAD|REBASE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_START|rebase-merge|rebase-apply|sequencer|index\.lock)$/.test(
        name,
      ),
    )
  )
    throw new Error("진행 중인 Git 작업을 마친 뒤 워크트리를 닫으세요.")
  // Move the linked checkout as a unit so new writes to the session path cannot be silently discarded.
  // Git refuses main, locked and submodule-containing worktrees before this changes anything.
  const holding = path.join(path.dirname(original), `.close-${path.basename(original)}-${randomUUID()}`)
  await git(common, "worktree", "move", original, holding)
  try {
    const archive = await backup(holding, original, config, input.sessionID)
    await git(common, "worktree", "remove", ...(archive ? ["--force"] : []), holding)
    return archive
  } catch (error) {
    try {
      // Git treats an existing destination directory as a parent. Never nest the recovered checkout in it.
      if (
        await fs.lstat(original).catch((cause: NodeJS.ErrnoException) => {
          if (cause.code !== "ENOENT") throw cause
          return undefined
        })
      )
        throw new Error(`복구 경로가 이미 존재합니다: ${original}`)
      await git(common, "worktree", "move", holding, original)
    } catch (restore) {
      throw new AggregateError([error, restore], `${original} 복구에 실패했습니다. ${holding} 경로를 확인하세요. ${error}`)
    }
    throw error
  }
}
