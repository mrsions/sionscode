import { expect, test } from "bun:test"
import { transition, view } from "./machine"

test("a timeout releases the draft for retry; stale replies, edits while saving and completions after disposal are ignored", () => {
  const loading = transition({ status: "empty" }, { type: "start", job: "load", id: "first" })
  const failed = transition(loading, { type: "failure", id: "first", code: "request" })
  expect(view(failed).error).toBe("request")
  const retry = transition(failed, { type: "start", job: "load", id: "retry" })
  const value = { revision: 1, rules: [] }
  expect(transition(retry, { type: "settings", id: "first", value })).toBe(retry)
  const ready = transition(retry, { type: "settings", id: "retry", value })

  const rule = {
    id: "r",
    name: "demo",
    enabled: true,
    ignoreCase: false,
    mode: "literal",
    replacement: "",
    pattern: "key",
  } as const

  const draft = transition(ready, { type: "rules", value: [rule] })
  const saving = transition(draft, { type: "start", job: "save", id: "save" })
  expect(transition(saving, { type: "rules", value: [] })).toBe(saving)
  expect(transition(saving, { type: "start", job: "save", id: "duplicate" })).toBe(saving)
  const conflict = transition(saving, { type: "failure", id: "save", code: "conflict" })
  expect(view(conflict)).toMatchObject({ rules: [rule], canSave: true, error: "conflict" })
  const disposed = transition(saving, { type: "dispose" })
  expect(transition(disposed, { type: "settings", id: "save", value })).toBe(disposed)
  expect(view(disposed).draft).toBeUndefined()
})

test("preview uses the current draft and becomes obsolete as soon as the sample changes", () => {
  const loaded = { status: "ready", draft: { rules: [], revision: 1, sample: "abc", dirty: true } } as const
  const running = transition(loaded, { type: "start", job: "preview", id: "preview" })
  const result = transition(running, { type: "preview", id: "preview", masked: "123" })
  expect(view(result)).toMatchObject({ masked: "123", draft: loaded.draft, canSave: true })
  const next = transition(result, { type: "sample", value: "" })
  expect(view(next).masked).toBeUndefined()
  expect(view(next).canPreview).toBe(false)
})
