import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Flock } from "./flock.js"
import { Hash } from "./hash.js"

const key = "service-registration:service.json"

async function home() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "flock-registration-"))
  return {
    directory,
    async [Symbol.asyncDispose]() {
      await fs.rm(directory, { recursive: true, force: true })
    },
  }
}

test("registration recovery reclaims a SIGKILLed owner without changing default locks", async () => {
  await using root = await home()
  const script = `import { Flock } from ${JSON.stringify(new URL("./flock.ts", import.meta.url).href)};
    await Flock.withLock(${JSON.stringify(key)}, async () => {
      console.log("held"); for await (const _ of process.stdin) {}
    }, { dir: process.argv[1] });`
  await using child = Bun.spawn([process.execPath, "-e", script, root.directory], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  })
  const reader = child.stdout.getReader()
  const ready = await reader.read()
  reader.releaseLock()
  expect(new TextDecoder().decode(ready.value).trim()).toBe("held")
  const lock = path.join(root.directory, Hash.fast(key) + ".lock")
  const before = await Bun.file(path.join(lock, "meta.json")).json()
  expect(before.pid).toBe(child.pid)
  child.kill("SIGKILL")
  await child.exited
  await expect(Flock.acquire(key, { dir: root.directory, timeoutMs: 0 })).rejects.toThrow("Timed out")
  expect(await Bun.file(path.join(lock, "meta.json")).json()).toEqual(before)
  let active = 0
  await Promise.all(
    [0, 1].map(() =>
      Flock.withLock(
        key,
        async () => {
          expect(++active).toBe(1)
          const current = await Bun.file(path.join(lock, "meta.json")).json()
          expect(current.pid).toBe(process.pid)
          expect(current.token).not.toBe(before.token)
          active--
        },
        { dir: root.directory, recoverDeadOwner: true, timeoutMs: 1_000, baseDelayMs: 10 },
      ),
    ),
  )
  expect(await fs.readdir(root.directory)).toEqual([])
  // Another breaker wins first and installs a live successor. Even an ancient breaker must
  // not be stolen, nor may the waiting contender delete using its previous owner's snapshot.
  await fs.mkdir(lock)
  await fs.writeFile(path.join(lock, "meta.json"), JSON.stringify(before))
  const breaker = lock + ".breaker"
  await fs.mkdir(breaker)
  await fs.utimes(breaker, new Date(0), new Date(0))
  const successor = { ...before, token: "successor", pid: process.pid }
  let changed = false
  await expect(
    Flock.acquire(key, {
      dir: root.directory,
      recoverDeadOwner: true,
      timeoutMs: 100,
      baseDelayMs: 10,
      onWait: async () => {
        if (changed) return
        expect((await fs.lstat(breaker)).isDirectory()).toBe(true)
        expect(await Bun.file(path.join(lock, "meta.json")).json()).toEqual(before)
        await fs.writeFile(path.join(lock, "meta.json"), JSON.stringify(successor))
        await fs.rmdir(breaker)
        changed = true
      },
    }),
  ).rejects.toThrow("Timed out")
  expect(changed).toBe(true)
  expect(await Bun.file(path.join(lock, "meta.json")).json()).toEqual(successor)
})

test("registration recovery never evicts a live owner with an old heartbeat", async () => {
  await using root = await home()
  const lease = await Flock.acquire(key, { dir: root.directory })
  try {
    const lock = path.join(root.directory, Hash.fast(key) + ".lock")
    const before = await Bun.file(path.join(lock, "meta.json")).text()
    await fs.utimes(path.join(lock, "heartbeat"), new Date(0), new Date(0))
    await expect(
      Flock.acquire(key, { dir: root.directory, recoverDeadOwner: true, staleMs: 0, timeoutMs: 0 }),
    ).rejects.toThrow("Timed out")
    expect(await Bun.file(path.join(lock, "meta.json")).text()).toBe(before)
  } finally {
    await lease.release()
  }
})

test.each(["remote", "partial", "invalid", "missing"])(
  "registration recovery preserves %s owner evidence",
  async (kind) => {
    await using root = await home()
    await using child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "inherit" })
    await child.exited
    const lock = path.join(root.directory, Hash.fast(key) + ".lock")
    await fs.mkdir(lock)
    const meta = path.join(lock, "meta.json")
    const body =
      kind === "invalid"
        ? "{"
        : JSON.stringify({
            token: "unknown",
            pid: child.pid,
            hostname: kind === "remote" ? os.hostname() + "-other" : undefined,
            createdAt: "fixture",
          })
    if (kind !== "missing") await fs.writeFile(meta, body)
    await fs.utimes(lock, new Date(0), new Date(0))
    await expect(
      Flock.acquire(key, { dir: root.directory, recoverDeadOwner: true, staleMs: 0, timeoutMs: 0 }),
    ).rejects.toThrow("Timed out")
    expect(await fs.readdir(root.directory)).toEqual([Hash.fast(key) + ".lock"])
    if (kind !== "missing") expect(await fs.readFile(meta, "utf8")).toBe(body)
  },
)

test("dead-owner recovery cannot be enabled for unrelated locks", async () => {
  await using root = await home()
  await expect(Flock.acquire("startup", { dir: root.directory, recoverDeadOwner: true })).rejects.toThrow("restricted")
  expect(await fs.readdir(root.directory)).toEqual([])
})
