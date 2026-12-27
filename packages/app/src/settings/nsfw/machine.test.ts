import { expect, test } from "bun:test"
import { transition, view } from "./machine"

test("the filter keeps unsaved dictionary edits on conflict, rejects stale loads and drops them on disposal", () => {
  const value = {
    revision: 1,
    dictionary: "word",
    requests: true,
    replies: false,
    wholeBlock: false,
    replacement: "***",
  }

  const load = transition({ status: "empty" }, { type: "start", id: "a", job: "load" })
  const timeout = transition(load, { type: "failure", id: "a", code: "request" })
  expect(view(timeout)).toMatchObject({ busy: false, error: "request" })
  const retry = transition(timeout, { type: "start", id: "b", job: "load" })
  expect(transition(retry, { type: "success", id: "a", value })).toBe(retry)
  const ready = transition(retry, { type: "success", id: "b", value })
  const edited = transition(ready, { type: "edit", patch: { dictionary: "word => text" } })
  const save = transition(edited, { type: "start", job: "save", id: "c" })
  expect(transition(save, { type: "start", job: "load", id: "d" })).toBe(save)
  const conflict = transition(save, { type: "failure", id: "c", code: "conflict" })
  expect(view(conflict)).toMatchObject({ canSave: true, error: "conflict", value: { dictionary: "word => text" } })
  const reload = transition(conflict, { type: "start", job: "load", id: "e" })
  expect(view(transition(reload, { type: "success", id: "e", value }))).toMatchObject({ value, dirty: false })
  const disposed = transition(reload, { type: "dispose" })
  expect(transition(disposed, { type: "success", id: "e", value })).toBe(disposed)
  expect(view(disposed).value).toBeUndefined()
})
