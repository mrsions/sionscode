import { expect, test } from "bun:test"
import { idlePress, transitionDiagramPress } from "./diagram-actions-machine"

const start = { type: "start", contact: { id: 1, x: 30, y: 40 } } as const

test("keeps a completed hold through pointer release until the touch ends", () => {
  const pending = transitionDiagramPress(idlePress, start)
  const steady = transitionDiagramPress(pending, { type: "move", contact: { id: 1, x: 33, y: 42 } })
  expect(steady).toBe(pending)
  const held = transitionDiagramPress(steady, { type: "elapsed" })
  expect(held.type).toBe("held")
  expect(transitionDiagramPress(held, { type: "release" })).toBe(held)
  expect(transitionDiagramPress(held, { type: "cancel" })).toBe(idlePress)
})

test("ignores a hold deadline after movement, release, or cancellation", () => {
  const pending = transitionDiagramPress(idlePress, start)

  const ended = [
    transitionDiagramPress(pending, { type: "move", contact: { id: 1, x: 42, y: 40 } }),
    transitionDiagramPress(pending, { type: "release" }),
    transitionDiagramPress(pending, { type: "cancel" }),
  ]

  for (const state of ended) {
    expect(transitionDiagramPress(state, { type: "elapsed" })).toBe(idlePress)
  }
})
