import { Database as Sqlite } from "bun:sqlite"
import { expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { parse } from "jsonc-parser"
import { moveWorktree } from "../src/import/relocation"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

const pkg = path.join(import.meta.dir, "..")
const command = [
  process.execPath,
  `--preload=${require.resolve("@opentui/solid/preload")}`,
  path.join(pkg, "src/index.ts"),
]

function profile(root: string) {
  return ["import", "opencode", "--from", path.join(root, "source")]
}

function env(root: string) {
  return isolatedEnv(root, {
    SIONS_PROFILE: "1",
    OPENCODE_CONFIG_DIR: undefined,
    OPENCODE_CONFIG: undefined,
    OPENCODE_FLAGS: undefined,
  })
}

function canonical(directory: string) {
  return realpathSync.native(directory).replaceAll("\\", "/")
}

function worktrees(listing: string) {
  return listing
    .split("\0")
    .filter((field) => field.startsWith("worktree "))
    .map((field) => canonical(field.slice("worktree ".length)))
}

function shortPath(directory: string) {
  const result = Bun.spawnSync(["cmd.exe", "/d", "/c", `for %I in ("${directory}") do @echo %~sI`], {
    windowsVerbatimArguments: true,
  })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

// 8.3 name creation can be disabled per volume. Keep the ordinary migration case on every platform.
const aliases =
  process.platform === "win32" &&
  (await (async () => {
    await using root = await tmpdir()
    return /~\d/.test(shortPath(canonical(root.path)))
  })())

async function server(root: string, database = path.join(root, "opencode.db")) {
  // Own the test server's lifetime so Windows releases the fixture DB before tmpdir cleanup.
  const proc = Bun.spawn([...command, "serve", "--service", "--port", "0"], {
    cwd: root,
    env: { ...env(root), OPENCODE_DB: database },
    stdout: "pipe",
    stderr: "pipe",
  })
  const stderr = new Response(proc.stderr).text()
  const close = async () => {
    proc.kill()
    await proc.exited
  }
  const reader = proc.stdout.getReader()
  try {
    let output = ""
    while (!output.includes("server listening on ")) {
      const { done, value } = await reader.read()
      if (done) throw new Error(`Fixture server exited before readiness: ${await stderr}`)
      output += new TextDecoder().decode(value)
    }
    return { cli: (args: string[]) => ok(root, args, root), [Symbol.asyncDispose]: close }
  } catch (error) {
    await close()
    throw error
  } finally {
    reader.releaseLock()
  }
}

function cli(root: string, args: string[], cwd = pkg) {
  const proc = Bun.spawn([...command, ...args], {
    cwd,
    env: env(root),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  return Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then(
    ([code, stdout, stderr]) => ({ code, stdout, stderr }),
  )
}

async function ok(root: string, args: string[], cwd?: string) {
  const result = await cli(root, args, cwd)
  expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" })
  return result.stdout
}

async function write(file: string, data: string) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

async function initialize(file: string) {
  const data = path.dirname(file)
  await fs.mkdir(data, { recursive: true })
  const service = await server(data, file)
  await service[Symbol.asyncDispose]()
}

test("disabled profile import leaves the source, destination database and profile files untouched", async () => {
  await using root = await tmpdir()
  const config = path.join(root.path, "xdg-config/sionscode/globalconfig.json")
  const settings = '{"experimental":{"profile_import":false}}'
  const source = path.join(root.path, "source/.local/share/sionscode/opencode.db")
  await write(config, settings)
  await write(source, "not a database: disabled imports must not read or migrate this")
  const result = await cli(root.path, profile(root.path))
  expect(result.stderr).toContain("Settings")
  expect(result.code).not.toBe(0)
  expect(await Bun.file(path.join(root.path, "opencode.db")).exists()).toBe(false)
  expect(await Bun.file(path.join(root.path, "state/sionscode/service-local.json")).exists()).toBe(false)
  expect(await Bun.file(path.join(root.path, "data/sionscode/imports")).exists()).toBe(false)
  expect(await fs.readFile(config, "utf8")).toBe(settings)
  expect(await fs.readFile(source, "utf8")).toBe("not a database: disabled imports must not read or migrate this")
})

test("Sions reads and writes the new global config, ignores the old directory, and leaves project filenames alone", async () => {
  await using root = await tmpdir()
  const config = path.join(root.path, "xdg-config")
  const old = path.join(config, "sions", "opencode.json")
  const current = path.join(config, "sionscode", "globalconfig.json")
  const settings = '{"experimental":{"profile_import":false},"username":"old"}'
  await write(old, settings)
  await ok(root.path, ["mcp", "add", "example", "--url", "https://example.test/mcp", "--global"])
  expect(parse(await fs.readFile(current, "utf8"))).toMatchObject({
    mcp: { servers: { example: { url: "https://example.test/mcp" } } },
  })
  expect(parse(await fs.readFile(current, "utf8")).username).toBeUndefined()
  expect(await fs.readFile(old, "utf8")).toBe(settings)
  expect(await Bun.file(path.join(config, "sionscode", "opencode.json")).exists()).toBe(false)
  const legacy = path.join(root.path, ".opencode", "opencode.jsonc")
  await write(legacy, "invalid configuration")
  await ok(root.path, ["mcp", "add", "project", "--url", "https://example.test/project"], root.path)
  expect(parse(await fs.readFile(path.join(root.path, "opencode.json"), "utf8")).mcp.servers.project).toBeDefined()
  const preferred = path.join(root.path, ".sionscode", "opencode.json")
  await write(preferred, "{}")
  await ok(root.path, ["mcp", "add", "nested", "--url", "https://example.test/nested"], root.path)
  expect(parse(await fs.readFile(preferred, "utf8")).mcp.servers.nested).toBeDefined()
  expect(await fs.readFile(legacy, "utf8")).toBe("invalid configuration")

  await write(current, '{"experimental":{"profile_import":false}}')
  const source = path.join(root.path, "source/.config/sionscode/opencode.json")
  await write(source, '{"username":"fixture"}')
  const disabled = await cli(root.path, [...profile(root.path), "--dry-run"])
  expect(disabled.code).not.toBe(0)
  expect(disabled.stderr).toContain("Settings")
  await write(current, '{"experimental":{"profile_import":true},"username":"new-global"}')
  expect((await cli(root.path, ["import", "opencode", "--dry-run"])).stderr).toContain("--from")
  expect(await ok(root.path, [...profile(root.path), "--dry-run"])).toContain("Preview:")
  await using service = await server(root.path)
  const loaded = JSON.parse(await service.cli(["debug", "config"]))
  expect(loaded).toContainEqual(expect.objectContaining({ info: expect.objectContaining({ username: "new-global" }) }))
  expect(loaded).not.toContainEqual(expect.objectContaining({ info: expect.objectContaining({ username: "old" }) }))
  expect(loaded).not.toContainEqual(expect.objectContaining({ info: expect.objectContaining({ username: "fixture" }) }))
}, 30_000)

test("import sions previews and merges legacy XDG settings without touching shared data", async () => {
  await using root = await tmpdir()
  const config = path.join(root.path, "xdg-config")
  const old = path.join(config, "sions")
  const current = path.join(config, "sionscode")
  const legacy = '{"username":"old","model":"fixture/model"}'
  await write(path.join(old, "opencode.jsonc"), legacy)
  await write(path.join(old, "plugins/example.ts"), "export default {}")
  await write(path.join(current, "globalconfig.json"), '{"username":"current"}')
  const args = ["import", "sions", "--from", old]
  expect(await ok(root.path, [...args, "--dry-run"])).toContain("Preview: 1 files")
  expect(await Bun.file(path.join(current, "plugins/example.ts")).exists()).toBe(false)
  expect(await ok(root.path, args)).toContain("Imported: 1 files")
  expect(parse(await fs.readFile(path.join(current, "globalconfig.json"), "utf8"))).toEqual({
    username: "current",
    model: "fixture/model",
  })
  expect(await fs.readFile(path.join(old, "opencode.jsonc"), "utf8")).toBe(legacy)
  expect(await fs.readFile(path.join(current, "plugins/example.ts"), "utf8")).toBe("export default {}")
  expect(await ok(root.path, args)).toContain("0 files, 1 existing files kept; global config unchanged")
})

test("migration merges all XDG profiles into the active DB and retires both legacy trees", async () => {
  await using root = await tmpdir()
  const at = (...parts: string[]) => path.join(root.path, ...parts)
  const config = at("xdg-config/sionscode")
  const current = at("opencode.db")
  await initialize(current)
  const old = at("data/sions/worktree/example")
  const moved = at("data/sionscode/worktree/example")
  await write(path.join(old, "note"), "work")
  await write(at("xdg-config/sions/opencode.jsonc"), JSON.stringify({ username: "old", instructions: [old] }))
  await write(at("xdg-config/opencode/config.json"), '{"model":"fixture/model"}')
  await write(path.join(config, "globalconfig.json"), '{// keep\n"username":"new"}')
  await write(at("xdg-config/sions/skills/shared/file"), "first")
  await write(at("xdg-config/opencode/skills/shared/file"), "second")
  await write(at("xdg-config/opencode/skills/shared/.extra"), "hidden")
  await write(at("state/sions/sions/tui/view.json"), "{}")
  await write(at("state/opencode/service.json"), '{"pid":0}')
  await write(at("cache/opencode/bin/tool"), "binary")
  await fs.mkdir(at("cache/sions"))
  const sources = ["sions/opencode-sions.db", "sions/opencode-local.db", "opencode/opencode.db"]
  for (const source of sources) {
    const file = at("data", source)
    await fs.mkdir(path.dirname(file), { recursive: true })
    const db = new Sqlite(current, { readonly: true })
    try {
      db.run("VACUUM INTO ?", [file])
    } finally {
      db.close()
    }
  }
  for (const [index, file] of [current, ...sources.map((name) => at("data", name))].entries()) {
    const db = new Sqlite(file)
    try {
      const directory = (index ? old : root.path).replaceAll("\\", "/")
      db.run("INSERT INTO project (id,worktree,time_created,time_updated,sandboxes) VALUES (?,?,1,2,'[]')", [
        `proj_${index}`,
        directory,
      ])
      db.run(
        "INSERT INTO session_v2 (id,project_id,slug,directory,title,version,time_created,time_updated) VALUES (?,?,'slug',?,'title','test',1,2)",
        [`ses_${index}`, `proj_${index}`, directory],
      )
      db.run(
        "INSERT INTO session_message (id,session_id,type,seq,time_created,time_updated,data) VALUES (?,?,'user',1,1,1,'{}')",
        [`msg_${index}`, `ses_${index}`],
      )
      if (index === 0 || index === 1) {
        db.run(
          "INSERT INTO project (id,worktree,time_created,time_updated,sandboxes) VALUES ('proj_shared',?,1,2,'[]')",
          [root.path],
        )
        db.run("INSERT INTO project_directory (project_id,directory,time_created) VALUES (?,?,1)", [
          "proj_shared",
          index ? directory : moved.replaceAll("\\", "/"),
        ])
      }
      if (index === 2) {
        // The local profile also has a stale copy of the release session without its last message.
        db.run(
          "INSERT INTO session_v2 (id,project_id,slug,directory,title,version,time_created,time_updated) VALUES ('ses_1','proj_2','slug',?,'stale','test',1,2)",
          [directory],
        )
      }
    } finally {
      db.close()
    }
  }
  const count = () => {
    const db = new Sqlite(current, { readonly: true })
    try {
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([])
      return db
        .query("SELECT s.id,s.directory FROM session_v2 s JOIN session_message m ON m.session_id=s.id ORDER BY s.id")
        .all()
    } finally {
      db.close()
    }
  }
  expect(await ok(root.path, ["migration", "--dry-run"])).toContain("opencode-sions.db")
  expect(count()).toHaveLength(1)
  expect(await fs.readFile(path.join(old, "note"), "utf8")).toBe("work")
  expect(await Bun.file(path.join(config, "skills/shared/file")).exists()).toBe(false)
  await ok(root.path, ["migration"])
  for (const base of ["xdg-config", "state", "data", "cache"]) {
    for (const name of ["sions", "opencode"]) expect(await fs.exists(at(base, name))).toBe(false)
  }
  const settings = await fs.readFile(path.join(config, "globalconfig.json"), "utf8")
  expect(settings).toContain("// keep")
  expect(parse(settings)).toEqual({ username: "new", instructions: [moved], model: "fixture/model" })
  expect(await fs.readFile(path.join(config, "skills/shared/file"), "utf8")).toBe("first")
  expect(await fs.readFile(path.join(config, "skills/shared/.extra"), "utf8")).toBe("hidden")
  const saved = (await fs.readdir(config, { recursive: true })).find(
    (file) => file.includes(".migration-") && file.endsWith("file"),
  )
  expect(saved && (await fs.readFile(path.join(config, saved), "utf8"))).toBe("second")
  expect(await fs.readFile(path.join(moved, "note"), "utf8")).toBe("work")
  expect(await fs.readFile(at("cache/sionscode/bin/tool"), "utf8")).toBe("binary")
  expect(await fs.exists(at("state/sionscode/sionscode/tui/view.json"))).toBe(true)
  expect(await fs.exists(at("state/sionscode/service.json"))).toBe(false)
  expect(count()).toEqual(
    [0, 1, 2, 3].map((i) => ({ id: `ses_${i}`, directory: (i ? moved : root.path).replaceAll("\\", "/") })),
  )
  await ok(root.path, ["migration"])
  expect(count()).toHaveLength(4)
}, 30_000)

// Only Windows has native 8.3 aliases. This fixture never uses an installed profile or service.
test.skipIf(!aliases)("worktree path comparisons resolve Windows short and long names exactly", async () => {
  await using root = await tmpdir()
  const directory = path.join(root.path, "long profile directory", "topic")
  const other = path.join(root.path, "another profile directory", "topic")
  await fs.mkdir(directory, { recursive: true })
  await fs.mkdir(other, { recursive: true })
  const short = shortPath(directory)
  expect(short).not.toBe(directory)
  expect(short).toMatch(/~\d/)
  expect(canonical(short)).toBe(canonical(directory))
  expect(worktrees(`worktree ${short}\0HEAD fixture\0\0`)).toEqual([canonical(directory)])
  expect(worktrees(`worktree ${directory.replaceAll("\\", "/")}\0HEAD fixture\0\0`)).toEqual([canonical(short)])
  expect(worktrees(`worktree ${other}\0HEAD fixture\0\0`)).not.toContain(canonical(directory))
  expect(() => canonical(path.join(root.path, "missing", "topic"))).toThrow()
})

test.each(["native", ...(aliases ? ["short home", "short Git"] : [])])(
  "migration keeps Git's reverse link to a managed worktree and its uncommitted edits (%s)",
  async (mode) => {
    await using root = await tmpdir()
    const long = canonical(root.path)
    const directory = mode === "short Git" ? shortPath(long) : long
    const home = mode === "short home" ? shortPath(long) : long
    const repo = path.join(directory, "repo")
    const from = path.join(directory, "data/sions/worktree/project/topic")
    const to = path.join(directory, "data/sionscode/worktree/project/topic")
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", "-C", repo, ...args], { env: env(root.path) })
      if (result.exitCode !== 0) throw new Error(result.stderr.toString())
      return result.stdout.toString()
    }
    await fs.mkdir(repo)
    git("init", "-q")
    await write(path.join(repo, "tracked"), "committed")
    git("add", "tracked")
    git("-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "init")
    git("worktree", "add", "--detach", "-q", from)
    await write(path.join(from, "tracked"), "edited")
    await write(path.join(from, "untracked"), "draft")
    const file = path.join(home, "data/sions/worktree/project/topic/.git")
    const admin = path.resolve(from, (await fs.readFile(file, "utf8")).trim().slice("gitdir: ".length))
    const link = path.join(admin, "gitdir")
    const reverse = path.resolve(admin, (await fs.readFile(link, "utf8")).trimEnd())
    expect(canonical(reverse)).toBe(canonical(file))
    if (mode === "short home") expect(path.relative(file, reverse)).not.toBe("")
    const metadata = await fs.readFile(file, "utf8")
    const backlink = await fs.readFile(link, "utf8")
    // Capture the source while it exists: migration removes it, so realpath must not run on it afterwards.
    const source = canonical(from)
    const repository = canonical(repo)
    expect(worktrees(git("worktree", "list", "--porcelain", "-z"))).toEqual([repository, source])
    await ok(home, ["migration", "--dry-run"])
    expect(worktrees(git("worktree", "list", "--porcelain", "-z"))).toEqual([repository, source])
    expect(await fs.readFile(path.join(from, "tracked"), "utf8")).toBe("edited")
    expect(await fs.readFile(path.join(from, "untracked"), "utf8")).toBe("draft")
    expect(await fs.exists(to)).toBe(false)
    expect(await fs.readFile(file, "utf8")).toBe(metadata)
    expect(await fs.readFile(link, "utf8")).toBe(backlink)
    await ok(home, ["migration"])
    const listing = worktrees(git("worktree", "list", "--porcelain", "-z"))
    expect(listing).toEqual([repository, canonical(to)])
    expect(listing).not.toContain(source)
    expect(await fs.exists(from)).toBe(false)
    expect(git("-C", to, "status", "--porcelain")).toBe(" M tracked\n?? untracked\n")
    expect(await fs.readFile(path.join(to, "tracked"), "utf8")).toBe("edited")
    expect(await fs.readFile(path.join(to, "untracked"), "utf8")).toBe("draft")
    expect(await fs.readFile(path.join(to, ".git"), "utf8")).toBe(metadata)
    expect(canonical(path.resolve(admin, (await fs.readFile(link, "utf8")).trimEnd()))).toBe(
      canonical(path.join(to, ".git")),
    )
  },
  30_000,
)

test.each([
  "different checkout",
  "missing checkout target",
  "directory checkout target",
  "invalid gitdir",
  "wrong admin parent",
  "missing backlink",
  "directory backlink",
  "directory checkout metadata",
])("worktree relocation rejects %s without changing files", async (mode) => {
  await using root = await tmpdir()
  const from = path.join(root.path, "source/topic")
  const to = path.join(root.path, "destination/topic")
  const file = path.join(from, ".git")
  const other = path.join(root.path, "outside/topic/.git")
  const admin = path.join(
    root.path,
    "repo/.git",
    mode === "wrong admin parent" ? "worktrees-copy" : "worktrees",
    "topic",
  )
  const link = path.join(admin, "gitdir")
  await write(file, mode === "invalid gitdir" ? "invalid" : `gitdir: ${admin}\n`)
  await write(other, "external metadata")
  await write(link, `${file}\n`)
  if (mode === "different checkout") await write(link, `${other}\n`)
  if (mode === "missing checkout target") await write(link, `${path.join(root.path, "missing/.git")}\n`)
  if (mode === "directory checkout target") {
    await fs.unlink(other)
    await fs.mkdir(other)
    await write(link, `${other}\n`)
  }
  if (mode === "missing backlink" || mode === "directory backlink") {
    await fs.unlink(link)
    if (mode === "directory backlink") await fs.mkdir(link)
  }
  if (mode === "directory checkout metadata") {
    await fs.unlink(file)
    await fs.mkdir(file)
  }
  const metadata = (await fs.lstat(file)).isFile() ? await fs.readFile(file, "utf8") : undefined
  const backlink =
    (await fs.exists(link)) && (await fs.lstat(link)).isFile() ? await fs.readFile(link, "utf8") : undefined
  expect(await moveWorktree(from, to)).toBe(false)
  expect(await fs.exists(from)).toBe(true)
  expect(await fs.exists(to)).toBe(false)
  if (metadata !== undefined) expect(await fs.readFile(file, "utf8")).toBe(metadata)
  if (backlink !== undefined) expect(await fs.readFile(link, "utf8")).toBe(backlink)
  if (mode !== "directory checkout target") expect(await fs.readFile(other, "utf8")).toBe("external metadata")
})

test("migration retargets links within the profile without following links into external directories", async () => {
  await using root = await tmpdir()
  const config = path.join(root.path, "xdg-config")
  const from = path.join(config, "sions")
  const to = path.join(config, "sionscode")
  const external = path.join(root.path, "external")
  const link = (target: string, name: string) =>
    fs.symlink(target, name, process.platform === "win32" ? "junction" : "dir")
  await write(path.join(external, "file"), "external")
  await write(path.join(from, "skills/example/SKILL.md"), "local")
  await write(path.join(from, "plugins/file"), "old-plugin")
  await write(path.join(from, "themes/custom.json"), "{}")
  await write(path.join(from, "opencode.jsonc"), '{"instructions":["~/xdg-config/opencode/skills/example/SKILL.md"]}')
  await link(from, path.join(config, "opencode"))
  await link(path.join(from, "skills/example"), path.join(from, "skills/linked"))
  await link(external, path.join(from, "outside"))
  await fs.mkdir(to)
  await link(external, path.join(to, "plugins"))
  await link(path.join(from, "themes"), path.join(to, "themes"))
  await ok(root.path, ["migration"])
  expect(await fs.readdir(config)).toEqual(["sionscode"])
  expect(await fs.readFile(path.join(to, "skills/linked/SKILL.md"), "utf8")).toBe("local")
  expect(await fs.readFile(path.join(to, "outside/file"), "utf8")).toBe("external")
  expect(await fs.readFile(path.join(to, "themes/custom.json"), "utf8")).toBe("{}")
  expect(await fs.readFile(path.join(external, "file"), "utf8")).toBe("external")
  expect(parse(await fs.readFile(path.join(to, "globalconfig.json"), "utf8")).instructions).toEqual([
    "~/xdg-config/sionscode/skills/example/SKILL.md",
  ])
}, 30_000)

test("migration respects the Labs switch and keeps both profiles intact on invalid input or a live service", async () => {
  await using root = await tmpdir()
  const config = path.join(root.path, "xdg-config/sionscode/globalconfig.json")
  const original = path.join(root.path, "xdg-config/sions/cli.json")
  const source = path.join(root.path, "data/opencode/opencode.db")
  const registration = path.join(root.path, "state/sions/service-sions.json")
  await write(original, '{"theme":"test"}')
  await write(config, '{"experimental":{"profile_import":false}}')
  expect((await cli(root.path, ["migration", "--dry-run"])).stderr).toContain("profile_import")
  await write(config, '{"experimental":{"profile_import":true}}')
  await write(registration, JSON.stringify({ pid: process.pid }))
  expect((await cli(root.path, ["migration"])).stderr).toContain("service")
  await fs.unlink(registration)
  await write(source, "broken")
  expect((await cli(root.path, ["migration"])).code).not.toBe(0)
  expect(await fs.readFile(source, "utf8")).toBe("broken")
  expect(await fs.readFile(original, "utf8")).toBe('{"theme":"test"}')
  expect(await fs.exists(path.join(root.path, "opencode.db"))).toBe(false)
  await fs.unlink(source)
  await ok(root.path, ["migration"])
  expect(await fs.exists(original)).toBe(false)
  expect(await fs.readFile(path.join(root.path, "xdg-config/sionscode/cli.json"), "utf8")).toBe('{"theme":"test"}')
}, 30_000)

test("OpenCode imports committed WAL, credentials, plugins, projects and session history, then merges without replacing local data", async () => {
  await using root = await tmpdir()
  const data = path.join(root.path, "source/.local/share/sionscode")
  const config = path.join(root.path, "source/.config/sionscode")
  const destination = path.join(root.path, "xdg-config/sionscode")
  await write(
    path.join(config, "opencode.jsonc"),
    '{// source\n"plugin":[["disabled-plugin",{}]],"plugins":["fixture-plugin",{"package":"local-plugin","options":{"source":true}}],"providers":{"fixture":{"name":"fixture"}}}',
  )
  await write(path.join(config, "cli.json"), '{"plugins":["fixture-tui"]}')
  await write(path.join(destination, "cli.json"), '{"plugins":["local-tui"]}')
  await write(path.join(config, "plugins/example.ts"), "export default {}")
  await write(path.join(root.path, "source/.local/state/sionscode/history.jsonl"), '{"entry":"local"}')
  await write(path.join(root.path, "source/.local/state/sionscode/service-local.json"), '{"pid":123}')
  await write(path.join(data, "auth.json"), '{"fixture":{"type":"api","key":"fixture-value"}}')
  const source = path.join(data, "opencode.db")
  await initialize(source)
  const db = new Sqlite(source)
  const target = path.join(root.path, "opencode.db")
  try {
    db.run("PRAGMA journal_mode=WAL")
    db.run("PRAGMA wal_autocheckpoint=0")
    db.run("INSERT INTO project (id,worktree,time_created,time_updated,sandboxes) VALUES ('proj',?,1,2,'[]')", [
      root.path,
    ])
    const session = db.query(
      "INSERT INTO session_v2 (id,project_id,slug,directory,title,version,time_created,time_updated) VALUES (?,'proj','slug',?,'source','test',1,2)",
    )
    session.run("ses_first", root.path)
    db.run(
      "INSERT INTO session_message (id,session_id,type,seq,time_created,time_updated,data) VALUES ('msg_first','ses_first','user',1,1,1,?)",
      [JSON.stringify({ text: "hello", time: { created: 1 } })],
    )
    expect(await ok(root.path, [...profile(root.path), "--dry-run"])).toContain("Preview:")
    expect(await Bun.file(target).exists()).toBe(false)
    expect(await Bun.file(path.join(destination, "globalconfig.json")).exists()).toBe(false)
    expect(await ok(root.path, profile(root.path))).toContain("full OpenCode snapshot")
    const globalFile = path.join(destination, "globalconfig.json")
    expect(parse(await fs.readFile(globalFile, "utf8")).providers.fixture.name).toBe("fixture")
    expect(await fs.readFile(path.join(destination, "plugins/example.ts"), "utf8")).toBe("export default {}")
    expect(await Bun.file(path.join(root.path, "state/sionscode/history.jsonl")).exists()).toBe(true)
    expect(await Bun.file(path.join(root.path, "state/sionscode/service-local.json")).exists()).toBe(false)
    expect(await Bun.file(path.join(destination, "opencode.jsonc")).exists()).toBe(false)
    expect(parse(await fs.readFile(path.join(destination, "cli.json"), "utf8")).plugins).toEqual([
      "local-tui",
      "fixture-tui",
    ])
    const local = new Sqlite(target)
    try {
      expect(
        local.query("SELECT text FROM (SELECT json_extract(data,'$.text') AS text FROM session_message)").all(),
      ).toEqual([{ text: "hello" }])
      expect(local.query("SELECT id FROM project WHERE id = 'proj'").get()).toEqual({ id: "proj" })
      expect(local.query("SELECT integration_id FROM credential").all()).toEqual([{ integration_id: "fixture" }])
      local.run("UPDATE session_v2 SET title='keep' WHERE id='ses_first'")
      session.run("ses_second", root.path)
      db.run("INSERT INTO kv (key,value,time_created,time_updated) VALUES ('session.search','{}',1,1)")
      await write(
        globalFile,
        '{// keep this comment\n"plugins":["local-plugin","-disabled-plugin"],"providers":{"fixture":{"name":"local"}}}',
      )
      expect(await ok(root.path, profile(root.path))).toContain("new rows")
      expect(local.query("SELECT id,title FROM session_v2 ORDER BY id").all()).toEqual([
        { id: "ses_first", title: "keep" },
        { id: "ses_second", title: "source" },
      ])
      const merged = await fs.readFile(globalFile, "utf8")
      expect(merged).toContain("// keep this comment")
      expect(parse(merged)).toMatchObject({
        plugins: ["local-plugin", "-disabled-plugin", "fixture-plugin"],
        providers: { fixture: { name: "local" } },
      })
      expect(parse(merged).plugin).toBeUndefined()
      expect(await ok(root.path, profile(root.path))).toContain("0 new rows")
      expect(local.query("PRAGMA foreign_key_check").all()).toEqual([])
      expect(local.query("SELECT count(*) AS n FROM kv WHERE key='session.search'").get()).toEqual({ n: 0 })
      expect(db.query("SELECT title FROM session_v2 WHERE id='ses_first'").get()).toEqual({ title: "source" })
      expect(db.query("SELECT count(*) AS n FROM credential").get()).toEqual({ n: 0 })
      expect(await fs.readFile(path.join(data, "auth.json"), "utf8")).toBe(
        '{"fixture":{"type":"api","key":"fixture-value"}}',
      )
      // A message ID that belongs to different sessions is a conflict, not a duplicate import.
      local.run(
        "INSERT INTO session_message (id,session_id,type,seq,time_created,time_updated,data) SELECT 'msg_collision',session_id,type,2,time_created,time_updated,data FROM session_message WHERE id='msg_first'",
      )
      session.run("ses_conflict", root.path)
      db.run(
        "INSERT INTO session_message (id,session_id,type,seq,time_created,time_updated,data) SELECT 'msg_collision','ses_conflict',type,1,time_created,time_updated,data FROM session_message WHERE id='msg_first'",
      )
      expect((await cli(root.path, profile(root.path))).code).not.toBe(0)
      expect(local.query("SELECT id FROM session_v2 WHERE id='ses_conflict'").get()).toBeNull()
    } finally {
      local.close()
    }
  } finally {
    db.close()
  }
}, 30_000)

test("a channel database with legacy sessions is converted on a copy and its extra tables are archived once", async () => {
  await using root = await tmpdir()
  const data = path.join(root.path, "source/.local/share/sionscode")
  const source = path.join(data, "opencode-dev.db")
  const target = path.join(root.path, "opencode.db")
  await Promise.all([initialize(source), initialize(target)])
  const legacy = new Sqlite(source)
  const local = new Sqlite(target)
  try {
    legacy.run("INSERT INTO project (id,worktree,time_created,time_updated,sandboxes) VALUES ('proj',?,1,2,'[]')", [
      root.path,
    ])
    legacy.run(
      "INSERT INTO session_v2 (id,project_id,slug,directory,title,version,time_created,time_updated) VALUES ('ses_old','proj','old',?,'Legacy','1',1,2)",
      [root.path],
    )
    legacy.exec(`
      CREATE TABLE session AS SELECT * FROM session_v2;
      DELETE FROM session_v2;
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `)
    legacy.run("INSERT INTO message VALUES ('msg_old','ses_old',1,2,?)", [
      JSON.stringify({
        role: "user",
        agent: "build",
        model: { providerID: "fixture", modelID: "demo" },
        time: { created: 1 },
      }),
    ])
    legacy.run("INSERT INTO part VALUES ('prt_old','ses_old','msg_old',1,2,?)", [
      JSON.stringify({ type: "text", text: "Legacy question" }),
    ])
    const preview = await ok(root.path, [...profile(root.path), "--dry-run"])
    expect(preview).toContain("Additional tables")
    expect(local.query("SELECT count(*) AS n FROM session_v2").get()).toEqual({ n: 0 })
    const imported = await ok(root.path, profile(root.path))
    expect(imported).toContain("Additional tables")
    expect(local.query("SELECT id,project_id,title FROM session_v2").get()).toEqual({
      id: "ses_old",
      project_id: "proj",
      title: "Legacy",
    })
    expect(local.query("SELECT id FROM session_message").get()).toEqual({ id: "msg_old" })
    expect(legacy.query("SELECT count(*) AS n FROM session_v2").get()).toEqual({ n: 0 })
    expect(await ok(root.path, profile(root.path))).toContain("0 new rows")
    const archives = await fs.readdir(path.join(root.path, "data/sionscode/imports/sionscode"))
    expect(archives).toHaveLength(1)
    const archive = new Sqlite(path.join(root.path, "data/sionscode/imports/sionscode", archives[0]!), {
      readonly: true,
    })
    try {
      expect(archive.query("SELECT id FROM part").get()).toEqual({ id: "prt_old" })
    } finally {
      archive.close()
    }
  } finally {
    legacy.close()
    local.close()
  }
}, 30_000)

test("Claude and Codex conversations are imported through the server, including archived rollouts, and retries skip duplicates", async () => {
  await using root = await tmpdir()
  const source = path.join(root.path, "source")
  const timestamp = "2026-01-02T03:04:05.000Z"
  await write(
    path.join(source, "projects/demo/c.jsonl"),
    [
      { type: "user", sessionId: "claude", cwd: root.path, timestamp, message: { content: "Claude question" } },
      {
        type: "assistant",
        timestamp,
        message: { model: "claude-demo", content: [{ type: "text", text: "Claude answer" }] },
      },
    ]
      .map((x) => JSON.stringify(x))
      .join("\n"),
  )
  await write(
    path.join(source, "archived_sessions/rollout-x.jsonl"),
    [
      { type: "session_meta", payload: { id: "codex", cwd: root.path } },
      { type: "turn_context", payload: { turn_id: "first", model: "codex-demo" } },
      { type: "event_msg", payload: { type: "user_message", message: "Codex question" } },
      {
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex question" }] },
      },
      {
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Codex answer" }] },
      },
      { type: "turn_context", payload: { turn_id: "second", model: "codex-demo" } },
      { type: "event_msg", payload: { type: "agent_message", message: "Event-only follow-up" } },
    ]
      .map((x) => JSON.stringify({ ...x, timestamp }))
      .join("\n"),
  )
  const args = (sourceName: string) => ["import", sourceName, "--from", source]
  expect(await ok(root.path, [...args("claude"), "--dry-run"])).toContain("1 sessions, 2 messages")
  expect(await Bun.file(path.join(root.path, "opencode.db")).exists()).toBe(false)
  await using service = await server(root.path)
  expect(await service.cli(args("claude"))).toContain("1 sessions, 2 messages")
  expect(await service.cli(args("codex"))).toContain("1 sessions, 3 messages")
  expect(await service.cli(args("claude"))).toContain("1 already imported")
  const db = new Sqlite(path.join(root.path, "opencode.db"), { readonly: true })
  try {
    const rows = db.query("SELECT title,directory,time_created,time_archived FROM session_v2 ORDER BY title").all()
    const time = Date.parse(timestamp)
    const directory = root.path.split(path.sep).join("/")
    expect(rows).toEqual([
      { title: "Claude question", directory, time_created: time, time_archived: null },
      { title: "Codex question", directory, time_created: time, time_archived: time },
    ])
    expect(db.query("SELECT count(*) AS n FROM session_message").get()).toEqual({ n: 5 })
  } finally {
    db.close()
  }
}, 30_000)
