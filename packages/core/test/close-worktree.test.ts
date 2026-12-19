import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader } from "@zip.js/zip.js"
import { closeWorktree } from "@opencode/core/worktree/close"
import { tmpdir } from "./fixture/tmpdir"
import { git, initRepo } from "./fixture/git"

test("close saves both index and working changes and only the affected files", async () => {
  await using root = await tmpdir()
  const directory = path.join(root.path, "feature")
  const repo = path.join(root.path, "repo")
  await initRepo(repo)
  await fs.writeFile(path.join(repo, "clean"), "committed")
  await fs.writeFile(path.join(repo, ".gitignore"), "*.ignored\n")
  await git(repo, "add", ".")
  await git(repo, "commit", "-m", "baseline")
  await git(repo, "worktree", "add", directory)
  await fs.writeFile(path.join(directory, "partial"), "index\n")
  await git(directory, "add", "partial")
  await fs.writeFile(path.join(directory, "partial"), "working\n")
  const binary = Buffer.from([0, 255, 1])
  await fs.writeFile(path.join(directory, "new file"), binary)
  await fs.writeFile(path.join(directory, "local.ignored"), "ignored")
  const input = { directory, config: root.path, sessionID: "ses_test" }
  // A backup failure after the checkout has moved must leave the dirty checkout usable for retry.
  const backup = path.join(root.path, "backup")
  await fs.writeFile(backup, "blocked")
  await expect(closeWorktree(input)).rejects.toThrow()
  expect(await fs.readFile(path.join(directory, "partial"), "utf8")).toBe("working\n")
  await fs.unlink(backup)
  const archive = await closeWorktree(input)
  if (!archive) throw new Error("Missing worktree backup")
  expect(path.dirname(archive)).toBe(path.join(backup, "worktrees"))
  expect(path.basename(archive)).toMatch(/^feature-.*\.zip$/)
  const reader = new ZipReader(new Uint8ArrayReader(Uint8Array.from(await fs.readFile(archive))), {
    checkSignature: true,
  })
  const entries = new Map<string, Buffer>()
  for (const entry of await reader.getEntries()) {
    if (entry.getData) entries.set(entry.filename, Buffer.from(await entry.getData(new Uint8ArrayWriter())))
  }
  await reader.close()
  expect([...entries.keys()].sort()).toEqual([
    "files/local.ignored",
    "files/new file",
    "files/partial",
    "staged.patch",
    "unstaged.patch",
    "worktree.json",
  ])
  expect(entries.get("files/new file")).toEqual(binary)
  expect(entries.get("files/local.ignored")?.toString()).toBe("ignored")
  expect(entries.get("files/partial")?.toString()).toBe("working\n")
  expect(entries.get("staged.patch")?.toString()).toContain("+index")
  expect(entries.get("unstaged.patch")?.toString()).toContain("+working")
  expect(JSON.parse(entries.get("worktree.json")?.toString() ?? "")).toMatchObject({
    directory,
    sessionID: "ses_test",
    branch: "feature",
  })
  expect(await fs.stat(directory).catch(() => null)).toBeNull()
  await expect(closeWorktree({ ...input, directory: repo })).rejects.toThrow("연결된 Git 워크트리")
})

test("close keeps otherwise unreachable detached commits in a Git bundle", async () => {
  await using root = await tmpdir()
  const repo = path.join(root.path, "repo")
  const directory = path.join(root.path, "detached")
  await initRepo(repo)
  await git(repo, "worktree", "add", "--detach", directory)
  await git(directory, "commit", "--allow-empty", "-m", "detached work")
  const archive = await closeWorktree({ directory, config: root.path, sessionID: "ses_detached" })
  if (!archive) throw new Error("Missing detached backup")
  const reader = new ZipReader(new Uint8ArrayReader(Uint8Array.from(await fs.readFile(archive))))
  const entry = (await reader.getEntries()).find((entry) => entry.filename === "detached.bundle")
  if (!entry?.getData) throw new Error("Missing detached commit bundle")
  const bundle = path.join(root.path, "detached.bundle")
  await fs.writeFile(bundle, await entry.getData(new Uint8ArrayWriter()))
  await reader.close()
  await git(repo, "bundle", "verify", bundle)
  await git(repo, "fetch", bundle, "HEAD:refs/heads/recovered")
})
