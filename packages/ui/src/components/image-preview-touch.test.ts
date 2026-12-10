import { expect, test } from "bun:test"
import { idleTouch, transitionPreviewTouch } from "./image-preview-touch"

test("a pinch scales around the previous midpoint and ignores the remaining finger until release", () => {
  const first = transitionPreviewTouch(idleTouch, {
    type: "start",
    points: [
      { x: 10, y: 10 },
      { x: 30, y: 10 },
    ],
    zoomed: false,
  })

  const pinch = transitionPreviewTouch(first.state, {
    type: "move",
    points: [
      { x: 5, y: 20 },
      { x: 45, y: 20 },
    ],
    zoomed: false,
  })

  expect(pinch.effect).toEqual({ type: "pinch", anchor: { x: 20, y: 10 }, delta: { x: 5, y: 10 }, factor: 2 })

  const tail = transitionPreviewTouch(pinch.state, { type: "end", points: [{ x: 45, y: 20 }], zoomed: true })
  expect(tail.state.type).toBe("blocked")
  const lifted = transitionPreviewTouch(tail.state, { type: "end", points: [], end: { x: 220, y: 20 }, zoomed: true })
  expect(lifted.effect).toBeUndefined()
  expect(lifted.state).toBe(idleTouch)
})

test("a zoomed drag pans; only a deliberate horizontal swipe at fit changes slides", () => {
  const start = { x: 160, y: 80 }
  const last = { x: 60, y: 84 }
  const zoomed = transitionPreviewTouch(idleTouch, { type: "start", points: [start], zoomed: true })
  const pan = transitionPreviewTouch(zoomed.state, { type: "move", points: [last], zoomed: true })
  expect(pan.effect).toEqual({ type: "pan", delta: { x: -100, y: 4 } })
  expect(transitionPreviewTouch(pan.state, { type: "end", end: last, points: [], zoomed: true }).effect).toBeUndefined()

  const fit = transitionPreviewTouch(idleTouch, { type: "start", points: [start], zoomed: false })

  const release = (x: number, y: number) =>
    transitionPreviewTouch(fit.state, {
      type: "end",
      points: [],
      end: { x, y },
      zoomed: false,
    }).effect

  expect(release(60, 84)).toEqual({ type: "swipe", direction: 1 })
  expect(release(260, 84)).toEqual({ type: "swipe", direction: -1 })
  expect(release(60, 200)).toBeUndefined()
  expect(release(152, 80)).toBeUndefined()
  expect(
    transitionPreviewTouch(fit.state, { type: "cancel", end: last, points: [], zoomed: false }).effect,
  ).toBeUndefined()
})
