import { expect, test } from "bun:test"
import { installing, transition } from "./marketplace-machine"

test("serializes installs and ignores completions after a retry or server change", () => {
  const first = transition({ status: "idle", issued: 0 }, { type: "install", id: "guide" })

  expect(installing(first)).toBe("guide")
  expect(transition(first, { type: "install", id: "docs" })).toBe(first)

  const finished = transition(first, { type: "finished", attempt: 1 })

  expect(installing(finished)).toBeUndefined()

  const retry = transition(finished, { type: "install", id: "guide" })

  expect(transition(retry, { type: "finished", attempt: 1 })).toBe(retry)

  const disposed = transition(retry, { type: "disposed" })

  expect(transition(disposed, { type: "finished", attempt: 2 })).toBe(disposed)
  expect(installing(disposed)).toBeUndefined()
})