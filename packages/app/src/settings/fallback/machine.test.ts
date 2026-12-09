import { expect, test } from "bun:test"
import { saving, transition, writable } from "./machine"

test("settling a write enables edits again unless the settings page was closed", () => {
  const pending = transition("ready", "save")
  expect(saving(pending)).toBe(true)
  expect(writable(pending)).toBe(false)
  expect(transition(pending, "save")).toBe(pending)
  expect(writable(transition(pending, "settled"))).toBe(true)

  const closed = transition(pending, "dispose")
  expect(saving(closed)).toBe(false)
  expect(transition(closed, "settled")).toBe(closed)
  expect(transition(closed, "save")).toBe(closed)
})
