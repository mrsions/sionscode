import { Database as Sqlite } from "bun:sqlite"
import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { parse } from "jsonc-parser"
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
