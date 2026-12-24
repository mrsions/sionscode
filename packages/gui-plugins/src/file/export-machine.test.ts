import { expect, test } from "bun:test"
import { activeJob, transition } from "./export-machine"

test("an export owns the toolbar until it settles, and a late result cannot unlock its successor", () => {
  const first = new AbortController()
  const second = new AbortController()
  const working = transition({ type: "idle" }, { type: "start", job: first })
  expect(transition(working, { type: "start", job: second })).toBe(working)

  const ready = transition(working, { type: "finish", job: first })
  expect(activeJob(ready)).toBeUndefined()
  const retry = transition(ready, { type: "start", job: second })
  expect(activeJob(transition(retry, { type: "finish", job: first }))).toBe(second)

  const disposed = transition(retry, { type: "dispose" })
  expect(activeJob(disposed)).toBeUndefined()
  expect(transition(disposed, { type: "finish", job: second })).toBe(disposed)
  expect(transition(disposed, { type: "start", job: first })).toBe(disposed)
})
