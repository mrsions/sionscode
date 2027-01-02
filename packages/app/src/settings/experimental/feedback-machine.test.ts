import { expect, test } from "bun:test"
import { decodeBoard, decodeFeature, request, transition, view, type FeedbackState } from "./feedback-machine"

const server = { key: "machines", status: "option", likes: 7, dislikes: 1 }

const features = decodeBoard({ features: [server] }).features

const loading = () => transition({ type: "off" }, { type: "open" })

function attempt(state: FeedbackState) {
  const work = request(state)

  if (!work) throw new Error("Expected a board or vote request")

  return work.attempt
}

function ready() {
  const state = loading()

  return transition(state, { type: "loaded", attempt: attempt(state), features })
}

test("switching pages or turning voting off discards prior responses, including a late write", () => {
  const first = loading()
  const other = transition(first, { type: "open" })
  const failed = transition(other, { type: "error", attempt: attempt(other), problem: "unavailable" })

  expect(view(failed).unavailable).toBe(true)
  const retry = transition(failed, { type: "retry" })

  expect(transition(retry, { type: "loaded", attempt: attempt(first), features })).toBe(retry)
  const page = transition(retry, { type: "loaded", attempt: attempt(retry), features })
  const vote = { type: "vote", key: "machines", choice: "like" } as const
  const saving = transition(page, vote)

  expect(transition(saving, vote)).toBe(saving)
  const result = { type: "saved", attempt: attempt(saving), feature: decodeFeature({ ...server, likes: 8 }) } as const
  const off = transition(saving, { type: "off" })

  expect(transition(off, result)).toBe(off)
  const disposed = transition(saving, { type: "disposed" })

  expect(transition(disposed, result)).toBe(disposed)
  expect(transition(disposed, { type: "open" })).toBe(disposed)
})

test("only a matching, confirmed response replaces the counts and drops the pending opinion", () => {
  const survey = transition(ready(), { type: "survey", key: "machines", choice: "other" })
  const blank = transition(survey, { type: "note", note: "  " })

  expect(transition(blank, { type: "submit" })).toBe(blank)
  const draft = transition(blank, { type: "note", note: "  Keep the local view.  " })

  expect(view(transition(draft, { type: "cancel" })).survey).toBeUndefined()
  const sending = transition(draft, { type: "submit" })

  expect(request(sending)).toMatchObject({ vote: { choice: "other", note: "Keep the local view." } })
  const failure = transition(sending, { type: "error", attempt: attempt(sending), problem: "unavailable" })

  expect(view(failure).canSubmit).toBe(true)
  expect(view(failure).survey?.note).toBe("  Keep the local view.  ")
  const retry = transition(failure, { type: "submit" })
  const feature = decodeFeature({ ...server, dislikes: 2 })

  expect(transition(retry, { type: "saved", attempt: attempt(sending), feature })).toBe(retry)

  const unrelated = transition(retry, {
    type: "saved",
    attempt: attempt(retry),
    feature: decodeFeature({ ...server, key: "modelRoles", likes: 35 }),
  })

  expect(view(unrelated).board?.get("machines")?.dislikes).toBe(1)
  expect(view(unrelated).board?.has("modelRoles")).toBe(false)
  expect(view(unrelated).survey?.choice).toBe("other")
  const success = transition(retry, { type: "saved", attempt: attempt(retry), feature })

  expect(view(success).survey).toBeUndefined()
  expect(view(success).board?.get("machines")?.dislikes).toBe(2)
})
