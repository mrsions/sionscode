import { expect, test } from "bun:test"
import { $ } from "bun"
import path from "node:path"
import { mkdir, readdir, symlink, utimes } from "node:fs/promises"
import { Effect, Schedule } from "effect"
import { Database } from "@opencode/core/database/database"
import { SessionTable } from "@opencode/core/session/sql"
import { eq } from "drizzle-orm"
import { TestClock } from "effect/testing"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { SessionTemp } from "@opencode/core/session/temporary"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { AbsolutePath } from "@opencode/core/schema"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"
import { drain } from "./lib/clock"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdir, tmpdirScoped } from "./fixture/tmpdir"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Session.node, Global.node, Database.node]), [
    Global.node.replace(tempGlobalLayer),
    SessionExecution.node.replace(SessionExecution.noopLayer),
    offlineModels,
  ]),
)

it.effect(
  "the scheduled sweep respects archive time and unarchive",
  () =>
    Effect.gen(function* () {
      const project = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const global = yield* Global.Service
      const location = { directory: AbsolutePath.make(project.path) }
      const archived = yield* sessions.create({ location })
      const restored = yield* sessions.create({ location })
      for (const session of [archived, restored]) {
        const root = yield* SessionTemp.resolve(global, project.path, session.id)
        if (!root) throw new Error("Expected session scratch directory")
        yield* sessions.archive(session.id)
      }
      yield* sessions.unarchive(restored.id)
      const { db } = yield* Database.Service
      yield* TestClock.adjust("1 hour")
      const remaining = () => Effect.promise(() => SessionTemp.managedOwners(global))
      expect((yield* remaining()).has(archived.id)).toBe(true)
      yield* db
        .update(SessionTable)
        .set({ time_archived: -SessionTemp.retention })
        .where(eq(SessionTable.id, archived.id))
        .run()
      yield* TestClock.adjust("1 hour")
      // Cleanup crosses real filesystem promises; virtual hours alone can outrun them on a loaded runner.
      const deadline = performance.now() + 15_000
      while ((yield* remaining()).has(archived.id) && performance.now() < deadline) {
        yield* drain
        yield* TestClock.adjust("1 hour")
      }
      expect(yield* remaining()).toEqual(new Set([restored.id]))
    }),
  20000,
)

it.live("enabling compaction removes dependencies on archive without waiting for expiry", () =>
  Effect.gen(function* () {
    const project = yield* tmpdirScoped()
    yield* Effect.promise(() =>
      Bun.write(
        path.join(project.path, "opencode.json"),
        JSON.stringify({
          experimental: { archive_temp_compaction: true },
        }),
      ),
    )
    const sessions = yield* Session.Service
    const global = yield* Global.Service
    const session = yield* sessions.create({ location: { directory: AbsolutePath.make(project.path) } })
    const root = yield* SessionTemp.prepare(global.tmp, session.id)
    if (!root) throw new Error("Expected session scratch directory")
    const cached = path.join(root, "node_modules", "dep", "index.js")
    const keep = path.join(root, "notes")
    yield* Effect.promise(() => Promise.all([Bun.write(cached, "cache"), Bun.write(keep, "notes")]))
    yield* sessions.archive(session.id)
    yield* Effect.promise(() => Bun.file(cached).exists()).pipe(
      Effect.repeat({ while: Boolean, times: 100, schedule: Schedule.spaced("20 millis") }),
    )
    expect(yield* Effect.promise(() => Bun.file(cached).exists())).toBe(false)
    expect(yield* Effect.promise(() => Bun.file(keep).text())).toBe("notes")
  }),
)

for (const enabled of [true, false]) {
  it.live(`session deletion respects cleanup=${enabled} and never touches the working directory`, () =>
    Effect.gen(function* () {
      const project = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const global = yield* Global.Service
      if (!enabled)
        yield* Effect.promise(() =>
          Bun.write(
            path.join(project.path, "opencode.json"),
            JSON.stringify({ experimental: { session_temp_cleanup: false } }),
          ),
        )
      const session = yield* sessions.create({ location: { directory: AbsolutePath.make(project.path) } })
      const scratch = yield* SessionTemp.prepare(global.tmp, session.id)
      expect(scratch).toBeDefined()
      const local = yield* SessionTemp.resolve(global, project.path, session.id)
      expect(local).toBe(path.join(project.path, ".sionscode", "TEMP", "sessions", session.id))
      const files = [
        path.join(scratch!, "build.tmp"),
        path.join(local!, "build.tmp"),
        ...["images", "videos"].map((bucket) => path.join(global.tmp, bucket, session.id, "generated")),
      ]
      const keep = [path.join(project.path, "work"), path.join(global.tmp, "sessions", "ses_other", "data")]
      yield* Effect.promise(() => Promise.all([...files, ...keep].map((file) => Bun.write(file, "abc"))))
      yield* sessions.remove(session.id)
      for (const file of files) expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(!enabled)
      for (const file of keep) expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("abc")
    }),
  )
}

it.live("a linked workspace TEMP falls back to the global session directory", () =>
  Effect.gen(function* () {
    const project = yield* tmpdirScoped()
    const outside = yield* tmpdirScoped()
    const global = yield* Global.Service
    const config = path.join(project.path, ".sionscode")
    yield* Effect.promise(async () => {
      await mkdir(config)
      await symlink(outside.path, path.join(config, "TEMP"), "junction")
    })
    const result = yield* SessionTemp.resolve(global, project.path, "ses_safe")
    expect(result).toBe(path.join(global.tmp, "sessions", "ses_safe"))
    expect(yield* Effect.promise(() => readdir(outside.path))).toEqual([])
  }),
)

test("expiry retains recent files and removes the last empty directory without following junctions", async () => {
  await using tmp = await tmpdir()
  const root = path.join(tmp.path, "sessions", "ses_test")
  const older = path.join(root, "nested", "old")
  const recent = path.join(root, "new")
  const outside = path.join(tmp.path, "outside")
  await Bun.write(older, "old")
  await Bun.write(recent, "recent")
  await Bun.write(path.join(outside, "keep"), "keep")
  await symlink(outside, path.join(root, "link"), "junction")
  await symlink(outside, path.join(tmp.path, "videos"), "junction")
  const now = Date.now()
  await utimes(older, new Date(0), new Date(0))
  expect(await SessionTemp.roots(tmp.path, "ses_../../outside")).toEqual([])
  expect(await SessionTemp.roots(tmp.path, "ses_test")).toEqual([root])
  await SessionTemp.clean(root, "expire", now, new AbortController().signal)
  expect(await Bun.file(older).exists()).toBe(false)
  expect(await Bun.file(recent).exists()).toBe(true)
  await SessionTemp.clean(root, "expire", now + SessionTemp.retention + 5000, new AbortController().signal)
  expect(await readdir(path.dirname(root))).toEqual([])
  expect(await Bun.file(path.join(outside, "keep")).text()).toBe("keep")
})

test("archive compaction drops only generated trees and byte-identical committed files", async () => {
  await using tmp = await tmpdir()
  // Scope cwd to each command: $.cwd mutates the shared shell even after this directory is removed.
  await $`git init -q`.cwd(tmp.path)
  for (const name of ["unchanged", "changed", "vendored/node_modules/local"])
    await Bun.write(path.join(tmp.path, name), "base")
  await $`git add -f .`.cwd(tmp.path)
  await $`git -c user.name=test -c user.email=test@example.org commit -qm base`.cwd(tmp.path)
  for (const name of [
    "changed",
    "vendored/node_modules/local",
    "new",
    "Library/keep",
    "node_modules/dep",
    "unity/Temp/generated",
    "unity/Library/generated",
  ])
    await Bun.write(path.join(tmp.path, name), "local")
  for (const dir of ["Assets", "ProjectSettings"]) await mkdir(path.join(tmp.path, "unity", dir))
  await SessionTemp.clean(tmp.path, "compact", Date.now(), new AbortController().signal)
  for (const name of ["unchanged", "node_modules", "unity"]) expect(await readdir(tmp.path)).not.toContain(name)
  for (const name of ["changed", "new", "Library/keep", "vendored/node_modules/local"])
    expect(await Bun.file(path.join(tmp.path, name)).text()).toBe("local")
  expect(await $`git show HEAD:unchanged`.cwd(tmp.path).text()).toBe("base")
})
