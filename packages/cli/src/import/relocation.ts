import { applyEdits, visit, type Edit } from "jsonc-parser"
import { execFile } from "node:child_process"
import { realpathSync } from "node:fs"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { fileInfo } from "./file-info"
import { inside } from "./profile"

export type Relocation = ReturnType<typeof relocation>
export type Move = { from: string; to: string }

// Only relocate complete path components. In particular, ".../sions" must not match ".../sionscode".
export function relocation(home: string, moves: Move[]) {
  const ordered = moves.toSorted((a, b) => b.from.length - a.from.length)
  function relocate(value: string) {
    const tilde = /^~[/\\]/.test(value)
    const url = value.startsWith("file://")
    if (!url && !tilde && !path.isAbsolute(value)) return value
    let absolute: string
    try {
      absolute = url ? fileURLToPath(value) : tilde ? path.resolve(home, value.slice(2)) : value
    } catch {
      return value
    }
    const move = ordered.find(({ from }) => inside(from, absolute))
    if (!move) return value
    const target = path.join(move.to, path.relative(move.from, absolute))
    if (url) return pathToFileURL(target).href
    const next = tilde && inside(home, target) ? path.join("~", path.relative(home, target)) : target
    return value.includes("\\") ? next : next.split(path.sep).join("/")
  }

  // Edit only string values, preserving comments, keys and formatting in JSONC.
  function rewrite(text: string) {
    const edits: Edit[] = []
    visit(text, {
      onLiteralValue(value, offset, length) {
        if (typeof value !== "string") return
        const next = relocate(value)
        if (next !== value) edits.push({ offset, length, content: JSON.stringify(next) })
      },
    })
    return applyEdits(text, edits)
  }
  return { relocate, rewrite }
}

const execute = promisify(execFile)

// A plain rename leaves the main repository pointing at the old directory. Only
// let Git move an actual linked checkout whose two metadata files agree.
export async function moveWorktree(from: string, to: string) {
  const file = path.join(from, ".git")
  if (!(await fileInfo(file))?.isFile()) return false
  const gitdir = /^gitdir: (.+)$/m.exec(await readFile(file, "utf8"))?.[1]
  if (!gitdir) return false
  const admin = path.resolve(from, gitdir)
  const root = path.dirname(admin)
  const link = path.join(admin, "gitdir")
  if (path.basename(root) !== "worktrees" || !(await fileInfo(link))?.isFile()) return false
  const reverse = path.resolve(admin, (await readFile(link, "utf8")).trimEnd())
  if (!(await fileInfo(reverse))?.isFile()) return false
  // Git records long Windows paths even when migration uses an 8.3 HOME alias.
  // Compare existing regular files physically, without admitting missing or symlinked metadata.
  if (path.relative(realpathSync.native(file), realpathSync.native(reverse))) return false
  await execute("git", ["--git-dir", path.dirname(root), "worktree", "move", "--", from, to], { windowsHide: true })
  return true
}
