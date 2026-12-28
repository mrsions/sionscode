import { NodeFileSystem } from "@effect/platform-node"
import { expect, spyOn, test } from "bun:test"
import { Effect, FileSystem } from "effect"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { readdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { Service, type EnsureReason } from "../src/effect/service"
import {
  catchesSigterm,
  expectNotListening,
  serviceFixture,
  stopSignal,
  stoppedExitCode,
} from "./fixture/service-fixture"
import { accelerate, waitForExit } from "./fixture/service-timing"

const ensure = accelerate(Service.ensure)
const stop = accelerate(Service.stop)

test.each(["during", "after", "omitted"] as const)(
  "cleans up controlled contenders: %s disposal",
  async (admission) => {
    const fixture = await serviceFixture()
    const command = fixture.command("controlled")
    const first = spawn(command[0], command.slice(1), { detached: true, stdio: "ignore" })
    const firstClosed = new Promise((resolve) => first.once("close", resolve))
    const delayed = fixture.command("controlled", "hold-start")
    const late = spawn(delayed[0], delayed.slice(1), { detached: true, stdio: ["pipe", "pipe", "ignore"] })
    const lateClosed = new Promise((resolve) => late.once("close", resolve))
    const waiting = new Promise((resolve) => late.stdout.once("data", resolve))
    const kill = process.kill.bind(process)
    let admitted: Promise<unknown> | undefined
    const signal = spyOn(process, "kill").mockImplementation((pid, value) => {
      if (pid === first.pid && value === "SIGTERM" && admission === "during") {
        // The disposer has already read its PID snapshot. Admit the second contender before the first exits.
        late.stdin.end()
        admitted = fixture.waitForStarts(2).then(() => kill(pid, "SIGTERM"))
        return true
      }
      return kill(pid, value)
    })
    try {
      await fixture.waitForStarts(1)
      await waiting
      if (admission === "omitted") {
        late.stdin.end()
        await fixture.waitForStarts(2)
        // Model a removed fixture directory without any PID-based cleanup.
        await rm(fixture.directory, { recursive: true, force: true })
      } else await fixture[Symbol.asyncDispose]()
      if (admission === "during") expect(() => kill(late.pid!, 0)).toThrow()
      if (admission === "after") late.stdin.end()
      await admitted
      await waitForExit(first.pid!)
      await waitForExit(late.pid!)
      await lateClosed
      expect(existsSync(fixture.directory)).toBe(false)
      expect(() => kill(first.pid!, 0)).toThrow()
      expect(() => kill(late.pid!, 0)).toThrow()
      if (admission === "after") expect(late.exitCode).toBe(0)
    } finally {
      signal.mockRestore()
      for (const child of [first, late]) {
        try {
          kill(child.pid!, "SIGKILL")
        } catch {
          // The fixture has already stopped this child.
        }
      }
      await Promise.all([firstClosed, lateClosed])
      await admitted
      await fixture[Symbol.asyncDispose]()
    }
  },
)

test("a concurrent same-version start cannot invalidate a resolved endpoint", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  fixture.spawn("modern")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()

  const starts: EnsureReason[] = []
  const first = run(
    ensure({
      file: registration,
      version: "test",
      command: [],
      onStart: (reason) => starts.push(reason),
    }),
  )
  await fixture.waitForFile(registration + ".first-request")

  const resolved = await run(ensure({ file: registration, version: "test" }))
  expect(resolved.url).toBe(original.url)

  await writeFile(registration + ".release", "")
  await first

  expect(starts).toEqual([])
  expect(await Bun.file(registration).json()).toEqual(original)
  expect(await status(resolved.url)).toMatchObject({ version: "test", pid: original.pid })
})

test("reuses a compatible registered service", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("compatible")
  await fixture.waitForFile()

  const starts: EnsureReason[] = []
  const endpoint = await run(
    ensure({
      file: registration,
      version: (version) => version.startsWith("2."),
      command: [],
      onStart: (reason) => starts.push(reason),
    }),
  )

  expect(endpoint.url).toBe((await Bun.file(registration).json()).url)
  expect(starts).toEqual([])
  expect(existing.exitCode).toBe(null)
})

test("adds configured environment variables when starting a service", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const endpoint = await run(
    ensure({
      file: registration,
      version: "test",
      command: fixture.command("environment"),
      env: { OPENCODE_SERVICE_ENV_TEST: "configured" },
    }),
  )
  const info = await Bun.file(registration).json()
  fixture.track(info.pid)

  expect(endpoint.url).toBe(info.url)
  expect(await Bun.file(registration + ".environment").text()).toBe("configured")
})

test("replaces an incompatible registered service", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("incompatible")
  await fixture.waitForFile()

  const starts: EnsureReason[] = []
  const endpoint = await run(
    ensure({
      file: registration,
      version: (version) => version.startsWith("2."),
      command: fixture.command("delayed-compatible", "10"),
      onStart: (reason) => starts.push(reason),
    }),
  )
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  expect(await existing.exited).toBe(stoppedExitCode)
  expect(replacement.version).toBe("2.1.0-next.1")
  expect(endpoint.url).toBe(replacement.url)
  expect(starts).toEqual(["version-mismatch"])
})

test("waits for a registered service to finish starting", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("starting")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()
  const fetchOriginal = globalThis.fetch
  const health = new URL("/api/info", original.url).href
  const waiting = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const statuses: number[] = []
  const transport = spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (String(input) !== health) return fetchOriginal(input, init)
    return fetchOriginal(input, init).then((response) => {
      statuses.push(response.status)
      if (response.status !== 503 || statuses.length !== 1) return response
      const json = response.json.bind(response)
      response.json = () =>
        json().then(async (body) => {
          // Gate only delivery of an already parsed HTTP body, not the request or its deadline.
          waiting.resolve()
          await release.promise
          return body
        })
      return response
    })
  })
  const lifetime = new AbortController()
  const starts: EnsureReason[] = []
  let settled = false
  const result = Effect.runPromise(
    ensure({ file: registration, version: "test", command: [], onStart: (reason) => starts.push(reason) }).pipe(
      Effect.provide(NodeFileSystem.layer),
    ),
    { signal: lifetime.signal },
  ).finally(() => {
    settled = true
  })
  try {
    await Promise.race([
      waiting.promise,
      result.then(() => {
        throw new Error("Service resolved before a starting response was observed")
      }),
    ])
    expect(settled).toBe(false)
    expect(statuses).toEqual([503])
    expect(existing.exitCode).toBe(null)
    expect(() => process.kill(original.pid, 0)).not.toThrow()
    expect(await Bun.file(registration).json()).toEqual(original)
    expect(starts).toEqual([])

    await writeFile(registration + ".release", "")
    release.resolve()
    const endpoint = await result
    expect(statuses).toEqual([503, 200])
    expect(endpoint.url).toBe(original.url)
    expect(existing.exitCode).toBe(null)
    expect(await Bun.file(registration).json()).toEqual(original)
    expect(starts).toEqual([])
    expect(await status(endpoint.url)).toMatchObject({ version: "test", pid: original.pid })
  } finally {
    release.resolve()
    lifetime.abort()
    await result.catch(() => {})
    transport.mockRestore()
  }
})

test("recovers when the starting service it waits for is stopped", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const starting = fixture.spawn("starting")
  await fixture.waitForFile()
  const result = run(ensure({ file: registration, version: "test", command: fixture.command("delayed", "10") }))

  await fixture.waitForFile(registration + ".status-request")
  await run(stop({ file: registration }))
  const endpoint = await result
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  expect(await starting.exited).toBe(stoppedExitCode)
  expect(replacement.pid).not.toBe(starting.pid)
  expect(endpoint.url).toBe(replacement.url)
})

test("replaces a crashed service whose registration names a dead process", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const crashed = fixture.spawn("graceful", "hold-publication")
  await fixture.waitForFile(registration + ".published")
  const lockDirectory = path.join(fixture.directory, "locks")
  const [held] = await readdir(lockDirectory)
  if (held === undefined) throw new Error("Fixture did not hold its publication lease")
  const before = await Bun.file(path.join(lockDirectory, held, "meta.json")).json()
  expect(before.pid).toBe(crashed.pid)
  crashed.kill("SIGKILL")
  await crashed.exited
  expect(await Bun.file(registration + ".ready").exists()).toBe(false)
  expect(await Bun.file(path.join(lockDirectory, held, "meta.json")).json()).toEqual(before)

  const starts: EnsureReason[] = []
  const endpoint = await run(
    ensure(
      {
        file: registration,
        version: "test",
        command: fixture.command("delayed", "10"),
        onStart: (reason) => starts.push(reason),
      },
      { spawnDelay: 50 },
    ),
  )
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  expect(replacement.pid).not.toBe(crashed.pid)
  expect(endpoint.url).toBe(replacement.url)
  expect(starts).toEqual(["missing"])
})

test("reports a failed registered service without spawning", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const process = fixture.spawn("failed-owner")
  await fixture.waitForFile()

  await expect(run(ensure({ file: registration, version: "test", command: [] }))).rejects.toThrow(
    "Background service failed to start",
  )
  expect(process.exitCode).toBe(null)
})

test("evicts an unresponsive registered service before starting its replacement", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("hanging")
  await fixture.waitForFile(registration + ".ready")
  const original = await Bun.file(registration).json()
  const fetchOriginal = globalThis.fetch
  const health = new URL("/api/info", original.url).href
  const probes: { timedOut: boolean }[] = []
  const transport = spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (String(input) !== health) return fetchOriginal(input, init)
    const probe = { timedOut: false }
    probes.push(probe)
    return fetchOriginal(input, init).catch((cause) => {
      probe.timedOut = init?.signal?.aborted === true
      throw cause
    })
  })
  try {
    const endpoint = await run(
      ensure({
        file: registration,
        version: "test",
        command: fixture.command("delayed", "10"),
      }),
    )
    const replacement = await Bun.file(registration).json()
    fixture.track(replacement.pid)

    // A timeout need not reach the server, and SIGTERM can interrupt its async request log.
    // Observe the client's three timed-out probes without replacing the real HTTP transport.
    expect(probes.map((probe) => probe.timedOut)).toEqual([true, true, true])
    expect(await existing.exited).toBe(stoppedExitCode)
    expect(replacement.pid).not.toBe(original.pid)
    expect(endpoint.url).toBe(replacement.url)
    expect(await status(endpoint.url)).toMatchObject({ version: "test", pid: replacement.pid })
  } finally {
    transport.mockRestore()
  }
})

test("signals an unresponsive registered service process", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const process = fixture.spawn("hanging", "hold-publication")
  await fixture.waitForFile(registration + ".published")
  // Rename makes the registration visible before its publication lease is released. Windows
  // SIGTERM would kill the publisher mid-release and strand that lease, not exercise normal stop.
  expect(await Bun.file(registration).exists()).toBe(true)
  expect(await Bun.file(registration + ".ready").exists()).toBe(false)
  expect(await readdir(path.join(fixture.directory, "locks"))).toHaveLength(1)
  await writeFile(registration + ".release-publication", "")
  await fixture.waitForFile(registration + ".ready")
  expect(await readdir(path.join(fixture.directory, "locks"))).toEqual([])

  await run(Service.stop({ file: registration }))
  await process.exited
  expect(await fixture.signal()).toBe(stopSignal)
  expect(await Bun.file(registration).exists()).toBe(false)
  expect(await readdir(path.join(fixture.directory, "locks"))).toEqual([])
})

test("stop escalates when the registration disappears before the process exits", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("lingering", "5000")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()

  await run(stop({ file: registration }))

  expect(await fixture.signal()).toBe(stopSignal)
  expect(() => process.kill(original.pid, 0)).toThrow()
  await expectNotListening(original.url)
  expect(await Bun.file(registration).exists()).toBe(false)
  await existing.exited
})

test.skipIf(process.platform === "win32")("stop fails when the process survives SIGKILL", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  fixture.spawnUnreaped("lingering", "60000")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()

  await expect(run(stop({ file: registration }))).rejects.toThrow(`Server process ${original.pid} is still running`)
  expect(await Bun.file(registration + ".signal").text()).toBe("SIGTERM")
})

// On Windows the original process cannot outlive SIGTERM, so no successor can register before it exits.
test.skipIf(!catchesSigterm)(
  "stop waits for the original process while preserving a newly registered successor",
  async () => {
    await using fixture = await serviceFixture()
    const registration = fixture.registration
    const existing = fixture.spawn("lingering", "15000")
    await fixture.waitForFile()
    const original = await Bun.file(registration).json()
    // Boot the successor before stopping so registering it does not race the accelerated grace window.
    const successor = fixture.spawn("controlled")
    await fixture.waitForStarts(1)
    const stopping = run(stop({ file: registration }, { stopPollAttempts: 50 }))

    try {
      await fixture.waitForFile(registration + ".unregistered")
      await fixture.release(successor.pid, "ready")
      await fixture.waitForFile()
      const replacement = await Bun.file(registration).json()
      expect(existing.exitCode).toBe(null)
      expect(replacement.pid).toBe(successor.pid)

      await stopping

      expect(() => process.kill(original.pid, 0)).toThrow()
      await expectNotListening(original.url)
      expect(await Bun.file(registration).json()).toEqual(replacement)
      expect(await status(replacement.url)).toMatchObject({ pid: successor.pid })
      expect(successor.exitCode).toBe(null)
    } finally {
      existing.kill("SIGKILL")
      await stopping
    }
  },
)

test("signals an incompatible service before starting its replacement", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("old")
  await fixture.waitForFile()
  const endpoint = await run(
    ensure({
      file: registration,
      version: "test",
      command: fixture.command("delayed", "10"),
    }),
  )
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  expect(await existing.exited).toBe(stoppedExitCode)
  expect(endpoint.url).toBe(replacement.url)
})

test("waits for a slow winner while bounding lock probes", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const endpoint = await run(
    ensure(
      {
        file: registration,
        version: "test",
        command: fixture.command("coordinated"),
      },
      { spawnDelay: 50 },
    ),
  )
  const info = await Bun.file(registration).json()
  fixture.track(info.pid)

  expect(endpoint.url).toBe(info.url)
  expect(await status(endpoint.url)).toMatchObject({ version: "test", pid: info.pid })
  expect((await Bun.file(registration + ".starts").text()).trim().split("\n")).toHaveLength(2)
})

test("waits for a live contender when another contender fails", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const endpoint = await run(
    ensure(
      {
        file: registration,
        version: "test",
        command: fixture.command("coordinated-failed-loser", "120"),
      },
      { spawnDelay: 50 },
    ),
  )
  const info = await Bun.file(registration).json()
  fixture.track(info.pid)

  expect(endpoint.url).toBe(info.url)
})

test("reports a contender that fails to start", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  await expect(
    run(
      ensure({
        file: registration,
        version: "test",
        command: fixture.command("failed"),
      }),
    ),
  ).rejects.toThrow("Server process exited with code 1")
})

test("reports overlapping contender failures without recruiting replacements", async () => {
  await using fixture = await serviceFixture()
  const pending = run(
    ensure({ file: fixture.registration, version: "test", command: fixture.command("controlled") }, { spawnDelay: 50 }),
  ).catch((error: unknown) => error)
  const [first, second] = await fixture.waitForStarts(2)
  await fixture.release(first, "fail")
  // Let discovery observe the exit across two accelerated spawn windows before the survivor exits.
  await Bun.sleep(150)
  await fixture.release(second, "fail")
  const error = await pending

  expect(error).toBeInstanceOf(Error)
  if (!(error instanceof Error)) throw error
  expect(error.message).toContain("Server process exited with code 23")
  expect(error.message).toContain("storage initialization denied")
  expect(await fixture.starts()).toHaveLength(2)
})

test("retains a contender failure until the deadline while its survivor stalls", async () => {
  await using fixture = await serviceFixture()
  const deadline = 500
  const started = Date.now()
  const pending = run(
    ensure(
      { file: fixture.registration, version: "test", command: fixture.command("controlled") },
      { spawnDelay: 50, promiseTimeout: deadline },
    ),
  ).catch((error: unknown) => error)
  const [first, second] = await fixture.waitForStarts(2)
  await fixture.release(first, "fail")
  const error = await pending

  expect(Date.now() - started).toBeGreaterThanOrEqual(deadline)
  expect(error).toBeInstanceOf(Error)
  if (!(error instanceof Error)) throw error
  expect(error.message).toContain("Server process exited with code 23")
  expect(error.message).toContain("storage initialization denied")
  expect(await fixture.starts()).toHaveLength(2)
  expect(() => process.kill(second, 0)).not.toThrow()
})

test("accepts a surviving contender after a failure without recruiting replacements", async () => {
  await using fixture = await serviceFixture()
  const pending = run(
    ensure({ file: fixture.registration, version: "test", command: fixture.command("controlled") }, { spawnDelay: 50 }),
  )
  const [first, second] = await fixture.waitForStarts(2)
  await fixture.release(first, "fail")
  await Bun.sleep(150)
  await fixture.release(second, "ready")
  const endpoint = await pending

  expect((await run(Service.discover({ file: fixture.registration, version: "test" })))?.url).toBe(endpoint.url)
  expect((await Bun.file(fixture.registration).json()).pid).toBe(second)
  expect(await fixture.starts()).toHaveLength(2)
})

test("recovers when an unresponsive contender is evicted after a prior failure", async () => {
  await using fixture = await serviceFixture()
  const pending = run(
    ensure({ file: fixture.registration, version: "test", command: fixture.command("controlled") }, { spawnDelay: 50 }),
  )
  const [first, second] = await fixture.waitForStarts(2)
  await fixture.release(second, "hang")
  await fixture.waitForFile()
  await fixture.release(first, "fail")
  const [, , third] = await fixture.waitForStarts(3)
  await fixture.release(third, "ready")
  const endpoint = await pending
  fixture.track(third)

  expect((await run(Service.discover({ file: fixture.registration, version: "test" })))?.url).toBe(endpoint.url)
  expect((await Bun.file(fixture.registration).json()).pid).toBe(third)
})

test("reports a bounded contender stderr tail", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const error = await run(
    Service.ensure({
      file: registration,
      version: "test",
      command: fixture.command("stderr-failed"),
    }),
  ).catch((error: unknown) => error)

  expect(error).toBeInstanceOf(Error)
  if (!(error instanceof Error)) throw error
  expect(error.message).toContain("actionable startup failure")
  expect(error.message.length).toBeLessThan(9_000)
}, 10_000)

test("reports a contender terminated by a signal", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  await expect(
    run(
      ensure({
        file: registration,
        version: "test",
        command: fixture.command("signal"),
      }),
    ),
  ).rejects.toThrow(/Server process (terminated by|exited with code)/)
})

test("reports a slow contender that eventually fails", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  await expect(
    run(
      ensure(
        {
          file: registration,
          version: "test",
          command: fixture.command("delayed-failed", "150"),
        },
        { spawnDelay: 50 },
      ),
    ),
  ).rejects.toThrow("Server process exited with code 1")
})

test("replaces an incompatible owner that appears during startup", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const starting = run(
    ensure({
      file: registration,
      version: "test",
      command: fixture.command("delayed", "500"),
    }),
  )
  await fixture.waitForFile(registration + ".starts")
  const old = fixture.spawn("old")
  await fixture.waitForFile()
  const endpoint = await starting
  const info = await Bun.file(registration).json()
  fixture.track(info.pid)

  expect(endpoint.url).toBe(info.url)
  expect(info.version).toBe("test")
  await old.exited
})

function run<A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) {
  return Effect.runPromise(effect.pipe(Effect.provide(NodeFileSystem.layer)))
}

async function status(url: string) {
  return fetch(new URL("/api/info", url), { signal: AbortSignal.timeout(1_000) }).then((response) => response.json())
}
