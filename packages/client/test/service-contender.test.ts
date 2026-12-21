import { expect, setSystemTime, test } from "bun:test"
import { ChildProcess } from "node:child_process"
import { contenderPool, type ServiceContender } from "../src/service-contender"
import { defaultEnsureTiming } from "../src/service-timing"

test("bounds live contenders and backs off clean lock probes up to the cap", () => {
  const pool = contenderPool({ ...defaultEnsureTiming, spawnDelay: 50, maxSpawnDelay: 200 })
  const winner = contender()
  const probe = contender()
  try {
    setSystemTime(1_000)
    expect(pool.shouldRecruit(false)).toBe(true)
    pool.add(winner)
    setSystemTime(1_049)
    expect(pool.shouldRecruit(false)).toBe(false)
    setSystemTime(1_050)
    expect(pool.shouldRecruit(false)).toBe(true)
    pool.add(probe)
    setSystemTime(1_149)
    expect(pool.shouldRecruit(false)).toBe(false)

    // A clean probe doubles the delay while leaving the slow winner alive throughout.
    probe.child.exitCode = 0
    expect(pool.reap()).toBeUndefined()
    expect(pool.shouldRecruit(false)).toBe(false)
    setSystemTime(1_150)
    expect(pool.shouldRecruit(false)).toBe(true)

    for (const started of [1_150, 1_350, 1_550]) {
      const next = contender()
      pool.add(next)
      next.child.exitCode = 0
      expect(pool.reap()).toBeUndefined()
      setSystemTime(started + 199)
      expect(pool.shouldRecruit(false)).toBe(false)
      setSystemTime(started + 200)
      expect(pool.shouldRecruit(false)).toBe(true)
    }
    expect(winner.child.exitCode).toBeNull()
  } finally {
    pool.releaseAll()
    setSystemTime()
  }
})

function contender(): ServiceContender {
  // No process is spawned: only the lifecycle fields consumed by the pool are needed.
  const child = new ChildProcess()
  return {
    child,
    error: () => undefined,
    exited: () => child.exitCode !== null,
    stderr: () => "",
    release: () => {},
  }
}
