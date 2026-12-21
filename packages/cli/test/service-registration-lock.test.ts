import { NodeFileSystem } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { Flock } from "@opencode/util/flock"
import { expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, FileSystem } from "effect"
import { NetAddress } from "effect/net"
import fs from "node:fs/promises"
import path from "node:path"
import { testEffect } from "../../core/test/lib/effect"
import { serviceFixture } from "../../client/test/fixture/service-fixture"
import { ServiceRegistration } from "../src/services/service-registration"

const it = testEffect(NodeFileSystem.layer)

it.live("CLI publication recovers a fixture killed while holding the registration lease", () =>
  Effect.gen(function* () {
    const fixture = yield* Effect.acquireRelease(
      Effect.promise(() => serviceFixture()),
      (fixture) => Effect.promise(() => fixture[Symbol.asyncDispose]()),
    )
    yield* Effect.promise(async () => {
      const child = fixture.spawn("hanging", "hold-publication")
      await fixture.waitForFile(fixture.registration + ".published")
      child.kill("SIGKILL")
      await child.exited
      expect(await Bun.file(fixture.registration + ".ready").exists()).toBe(false)
    })
    const cleanup = yield* register(fixture.registration)
    expect((yield* Effect.promise(() => Bun.file(fixture.registration).json())).id).toBe("owner")
    yield* cleanup
    expect(yield* Effect.promise(() => Bun.file(fixture.registration).exists())).toBe(false)
    expect(yield* Effect.promise(() => fs.readdir(path.join(fixture.directory, "locks")))).toEqual([])
  }),
)

function lock(file: string) {
  return {
    key: `service-registration:${path.basename(file)}`,
    options: { dir: path.join(path.dirname(file), "locks"), timeoutMs: 1_000, baseDelayMs: 10, maxDelayMs: 50 },
  }
}

function register(file: string) {
  return ServiceRegistration.register({
    address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 4321),
    password: "fixture",
    id: "owner",
    file,
    shutdown: Effect.never,
  })
}

const contended = (file: string) =>
  Effect.promise(async () => {
    const { key, options } = lock(file)
    try {
      const lease = await Flock.acquire(key, { ...options, timeoutMs: 0 })
      await lease.release()
      throw new Error("registration operation did not hold its lock")
    } catch (error) {
      expect(String(error)).toContain("Timed out waiting for lock")
    }
  })

it.live("publish holds the registration lock and releases it before watching", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const file = path.join(yield* fileSystem.makeTempDirectoryScoped(), "service.json")
    let renames = 0
    const cleanup = yield* register(file).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        rename: (source, target) =>
          Effect.gen(function* () {
            yield* contended(file)
            renames++
            return yield* fileSystem.rename(source, target)
          }),
      }),
    )
    expect(renames).toBe(1)
    const { key, options } = lock(file)
    yield* Effect.promise(() => Flock.withLock(key, async () => {}, options))
    yield* cleanup
    expect(yield* fileSystem.exists(file)).toBe(false)
  }),
)

// This writer must report actual lock contention before cleanup may remove the old registration.
// With the old read/remove implementation it publishes immediately, and the assertion fails.
function competing(file: string, fileSystem: FileSystem.FileSystem) {
  const successor = { id: "successor", version: "test", url: "http://127.0.0.1:2", pid: 2 }
  let pending: Promise<void> | undefined
  return {
    successor,
    service: {
      ...fileSystem,
      remove: (target: string, options?: Parameters<typeof fileSystem.remove>[1]) =>
        target !== file
          ? fileSystem.remove(target, options)
          : Effect.gen(function* () {
              const waiting = Promise.withResolvers<boolean>()
              const shared = lock(file)
              pending = Flock.withLock(
                shared.key,
                async () => {
                  waiting.resolve(false)
                  await fs.writeFile(file + ".successor.tmp", JSON.stringify(successor), { mode: 0o600 })
                  await fs.rename(file + ".successor.tmp", file)
                },
                {
                  ...shared.options,
                  onWait: () => {
                    waiting.resolve(true)
                  },
                },
              )
              expect(yield* Effect.promise(() => waiting.promise)).toBe(true)
              return yield* fileSystem.remove(target, options)
            }),
    },
    joined: () =>
      Effect.promise(async () => {
        expect(pending).toBeDefined()
        await pending
      }),
  }
}

it.live("CLI cleanup preserves a successor competing after its identity check", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const file = path.join(yield* fileSystem.makeTempDirectoryScoped(), "service.json")
    const race = competing(file, fileSystem)
    const cleanup = yield* register(file).pipe(Effect.provideService(FileSystem.FileSystem, race.service))
    yield* cleanup
    yield* race.joined()
    expect(JSON.parse(yield* fileSystem.readFileString(file))).toEqual(race.successor)
  }),
)

it.live("client stop preserves a successor competing after its identity check", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const file = path.join(yield* fileSystem.makeTempDirectoryScoped(), "service.json")
    // Outside process.kill's PID range: Node rejects it before any OS signal can be sent.
    const old = { id: "old", url: "http://127.0.0.1:1", pid: Number.MAX_SAFE_INTEGER }
    yield* fileSystem.writeFileString(file, JSON.stringify(old))
    const race = competing(file, fileSystem)
    yield* Service.stop({ file }).pipe(Effect.provideService(FileSystem.FileSystem, race.service))
    yield* race.joined()
    expect(JSON.parse(yield* fileSystem.readFileString(file))).toEqual(race.successor)
  }),
)

it.live("client stop deletes a stopped registration and preserves a prior successor", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const file = path.join(yield* fileSystem.makeTempDirectoryScoped(), "service.json")
    const old = { id: "old", url: "http://127.0.0.1:1", pid: Number.MAX_SAFE_INTEGER }
    yield* fileSystem.writeFileString(file, JSON.stringify(old))
    yield* Service.stop({ file })
    expect(yield* fileSystem.exists(file)).toBe(false)
    const cleanup = yield* register(file)
    const successor = { ...old, id: "successor" }
    yield* fileSystem.writeFileString(file, JSON.stringify(successor))
    yield* cleanup
    expect(JSON.parse(yield* fileSystem.readFileString(file))).toEqual(successor)
  }),
)

it.live("failed publication releases its lock", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const file = path.join(yield* fileSystem.makeTempDirectoryScoped(), "service.json")
    yield* fileSystem.makeDirectory(file)
    expect(Exit.isFailure(yield* Effect.exit(register(file)))).toBe(true)
    const { key, options } = lock(file)
    yield* Effect.promise(() => Flock.withLock(key, async () => {}, options))
  }),
)

it.live("lock contention bounds publication and leaves cleanup non-destructive", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const file = path.join(yield* fileSystem.makeTempDirectoryScoped(), "service.json")
    const cleanup = yield* register(file)
    const original = yield* fileSystem.readFileString(file)
    const { key, options } = lock(file)
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.promise(() => Flock.acquire(key, options)),
          (lease) => Effect.promise(() => lease.release()),
        )
        expect(Exit.isFailure(yield* Effect.exit(register(file)))).toBe(true)
        yield* cleanup
        expect(yield* fileSystem.readFileString(file)).toBe(original)
      }),
    )
    yield* cleanup
    expect(yield* fileSystem.exists(file)).toBe(false)
  }),
)

it.live("lock filesystem errors preserve the previous registration", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const file = path.join(yield* fileSystem.makeTempDirectoryScoped(), "service.json")
    const original = JSON.stringify({ id: "old", url: "http://127.0.0.1:1", pid: 2 })
    yield* fileSystem.writeFileString(file, original)
    yield* fileSystem.writeFileString(path.join(path.dirname(file), "locks"), "not a directory")
    expect(Exit.isFailure(yield* Effect.exit(register(file)))).toBe(true)
    expect(yield* fileSystem.readFileString(file)).toBe(original)
  }),
)

it.live("cancellation releases the lock after the in-flight rename finishes", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const file = path.join(yield* fileSystem.makeTempDirectoryScoped(), "service.json")
    const entered = yield* Deferred.make<void>()
    const finish = yield* Deferred.make<void>()
    const publishing = yield* register(file).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        rename: (source, target) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(finish)
            return yield* fileSystem.rename(source, target)
          }),
      }),
      Effect.forkChild,
    )
    yield* Deferred.await(entered)
    const interrupting = yield* Fiber.interrupt(publishing).pipe(Effect.forkChild)
    yield* contended(file)
    yield* Deferred.succeed(finish, undefined)
    yield* Fiber.join(interrupting)
    const { key, options } = lock(file)
    yield* Effect.promise(() => Flock.withLock(key, async () => {}, options))
  }),
)
