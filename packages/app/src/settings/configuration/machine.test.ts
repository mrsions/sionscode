import { expect, test } from "bun:test"
import { transitionRule, type RuleExample } from "./rule-machine"
import {
  configurationView,
  transitionConfiguration,
  type ConfigurationState,
  type SettingsField,
  type SettingsInspection,
} from "./machine"

const field: SettingsField = {
  key: "compaction.auto",
  paths: [],
  access: "edit",
  control: "boolean",
  defaultValue: true,
}

test("rule checks ignore duplicate requests and stale results, and clear the decision on edit", () => {
  const example: RuleExample = { type: "policy", action: "provider.use", resource: "team" }
  const pending = transitionRule({ status: "editing", example }, { type: "check" })
  expect(transitionRule(pending, { type: "check" })).toBe(pending)
  expect(transitionRule(pending, { type: "failed", example: { ...example } })).toBe(pending)
  const failure = transitionRule(pending, { type: "failed", example })
  expect(failure.status).toBe("failed")
  const retry = transitionRule(failure, { type: "check" })
  const result = { effect: "deny" as const }
  const done = transitionRule(retry, { type: "checked", example, result })
  expect(done).toMatchObject({ status: "checked", result })
  const blank = transitionRule(done, { type: "edit", example: { ...example, resource: "" } })
  expect(transitionRule(blank, { type: "check" })).toBe(blank)
  expect(blank).not.toHaveProperty("result")
  const disposed = transitionRule(retry, { type: "dispose" })
  expect(transitionRule(disposed, { type: "checked", example, result })).toBe(disposed)
})

function catalog(revision: string, values: Record<string, boolean>) {
  const inspection: SettingsInspection = {
    scope: "project",
    origins: {},
    effective: {},
    locked: [],
    sources: [],
    target: { id: "source", path: "/workspace/opencode.jsonc", revision, status: "ready", values, hidden: [] },
  }

  return { fields: [field], inspection }
}

test("a conflicting preview requires reading again, keeps the typed draft, and ignores results after disposal", () => {
  const ready: ConfigurationState = { status: "ready", data: catalog("1", {}) }
  const opened = transitionConfiguration(ready, { type: "select", field })
  const edited = transitionConfiguration(opened, { type: "input", value: "false" })
  const pending = transitionConfiguration(edited, { type: "preview", inherit: false })

  if (pending.status !== "previewing") throw new Error("Expected a preview request")
  expect(pending.change.value).toBe(false)
  const conflict = transitionConfiguration(pending, { type: "failed", change: pending.change, problem: "conflict" })
  expect(configurationView(conflict).needsRead).toBe(true)
  expect(transitionConfiguration(conflict, { type: "preview", inherit: false })).toBe(conflict)
  const refreshing = transitionConfiguration(conflict, { type: "load" })
  const fresh = catalog("2", { [field.key]: true })
  const restored = transitionConfiguration(refreshing, { type: "loaded", data: fresh })
  expect(configurationView(restored).form?.draft).toBe("false")
  const next = transitionConfiguration(restored, { type: "preview", inherit: false })
  expect(next).toMatchObject({ status: "previewing", change: { revision: "2", value: false } })
  expect(transitionConfiguration(next, { type: "failed", change: pending.change, problem: "invalid" })).toBe(next)
  const disposed = transitionConfiguration(refreshing, { type: "dispose" })
  expect(transitionConfiguration(disposed, { type: "loaded", data: fresh })).toBe(disposed)
})

test("undo of a saved override previews inheritance against the saved revision; it does not write or erase the whole file", () => {
  const ready: ConfigurationState = { status: "ready", data: catalog("1", {}) }
  const opened = transitionConfiguration(ready, { type: "select", field })
  const edited = transitionConfiguration(opened, { type: "input", value: "false" })
  const pending = transitionConfiguration(edited, { type: "preview", inherit: false })

  if (pending.status !== "previewing") throw new Error("Expected a preview request")

  const review = transitionConfiguration(pending, {
    type: "previewed",
    change: pending.change,
    preview: { before: null, after: false, changed: true, path: "/workspace/opencode.jsonc" },
  })

  const saving = transitionConfiguration(review, { type: "save" })

  const saved = transitionConfiguration(saving, {
    type: "saved",
    change: pending.change,
    saved: { reloaded: true, inspection: catalog("2", { [field.key]: false }).inspection },
  })

  expect(transitionConfiguration(saved, { type: "undo" })).toMatchObject({
    status: "previewing",
    change: { source: "source", scope: "project", key: field.key, revision: "2", value: null },
  })

  const overwritten = transitionConfiguration(saving, {
    type: "saved",
    change: pending.change,
    saved: { reloaded: true, inspection: catalog("3", { [field.key]: true }).inspection },
  })

  expect(transitionConfiguration(overwritten, { type: "undo" })).toBe(overwritten)
})
