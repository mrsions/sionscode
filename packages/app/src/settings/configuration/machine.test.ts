import { expect, test } from "bun:test"
import type { JsonValue } from "@opencode/client/promise"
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

function catalog(revision: string, values: Record<string, JsonValue>) {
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

test("warming saves booleans and custom settings without rewriting existing object defaults", () => {
  const warming: SettingsField = { key: "warming", paths: [], access: "edit", control: "warming", defaultValue: false }

  const open = (value?: JsonValue) =>
    transitionConfiguration(
      { status: "ready", data: catalog("1", value === undefined ? {} : { warming: value }) },
      { type: "select", field: warming },
    )

  const save = (state: ConfigurationState) => transitionConfiguration(state, { type: "save", inherit: false })

  const defaults = transitionConfiguration(open(false), { type: "input", value: { enabled: true } })
  expect(save(defaults)).toMatchObject({ change: { value: true } })
  expect(configurationView(open()).warming).toEqual({ enabled: false })
  expect(save(open({}))).toMatchObject({ change: { value: {} } })
  const options = { interval: "auto", duration: "15 minutes", prompt: "Only reply:\nOK" }
  const custom = open(options)
  expect(configurationView(custom).warming).toEqual({ enabled: true, ...options })
  expect(save(custom)).toMatchObject({ change: { value: options } })
  const off = transitionConfiguration(custom, { type: "input", value: { enabled: false, ...options } })
  expect(save(off)).toMatchObject({ change: { value: false } })
  expect(transitionConfiguration(custom, { type: "save", inherit: true })).toMatchObject({ change: { value: null } })
})

test("a conflicting save requires reading again, keeps the typed draft, and ignores results after disposal", () => {
  const ready: ConfigurationState = { status: "ready", data: catalog("1", {}) }
  const opened = transitionConfiguration(ready, { type: "select", field })
  const edited = transitionConfiguration(opened, { type: "input", value: "false" })
  const pending = transitionConfiguration(edited, { type: "save", inherit: false })

  if (pending.status !== "saving") throw new Error("Expected a save request")
  expect(pending.change.value).toBe(false)
  const conflict = transitionConfiguration(pending, { type: "failed", change: pending.change, problem: "conflict" })
  expect(configurationView(conflict).needsRead).toBe(true)
  expect(transitionConfiguration(conflict, { type: "save", inherit: false })).toBe(conflict)
  const refreshing = transitionConfiguration(conflict, { type: "load" })
  const fresh = catalog("2", { [field.key]: true })
  const restored = transitionConfiguration(refreshing, { type: "loaded", data: fresh })
  expect(configurationView(restored).form?.draft).toBe("false")
  const next = transitionConfiguration(restored, { type: "save", inherit: false })
  expect(next).toMatchObject({ status: "saving", change: { revision: "2", value: false } })
  expect(transitionConfiguration(next, { type: "failed", change: pending.change, problem: "invalid" })).toBe(next)
  const disposed = transitionConfiguration(refreshing, { type: "dispose" })
  expect(transitionConfiguration(disposed, { type: "loaded", data: fresh })).toBe(disposed)
})

test("a failed immediate choice rolls back and reloads the latest value before retry", () => {
  const ready: ConfigurationState = { status: "ready", data: catalog("1", { [field.key]: true }) }
  const opened = transitionConfiguration(ready, { type: "select", field })
  const pending = transitionConfiguration(opened, { type: "save", choice: "false" })

  if (pending.status !== "saving") throw new Error("Expected an immediate save")
  expect(configurationView(pending).text).toBe("false")
  const conflict = transitionConfiguration(pending, { type: "failed", change: pending.change, problem: "conflict" })
  expect(configurationView(conflict)).toMatchObject({ text: "true", needsRead: true })
  const loading = transitionConfiguration(conflict, { type: "load" })
  const restored = transitionConfiguration(loading, { type: "loaded", data: catalog("2", { [field.key]: false }) })
  expect(configurationView(restored)).toMatchObject({ text: "false", needsRead: false })
})

test("undo of a saved override saves inheritance against the saved revision; it does not replace the whole file", () => {
  const ready: ConfigurationState = { status: "ready", data: catalog("1", {}) }
  const opened = transitionConfiguration(ready, { type: "select", field })
  const edited = transitionConfiguration(opened, { type: "input", value: "false" })
  const pending = transitionConfiguration(edited, { type: "save", inherit: false })

  if (pending.status !== "saving") throw new Error("Expected a save request")

  const saved = transitionConfiguration(pending, {
    type: "saved",
    change: pending.change,
    saved: { reloaded: true, inspection: catalog("2", { [field.key]: false }).inspection },
  })

  expect(transitionConfiguration(saved, { type: "undo" })).toMatchObject({
    status: "saving",
    change: { source: "source", scope: "project", key: field.key, revision: "2", value: null },
  })

  const overwritten = transitionConfiguration(pending, {
    type: "saved",
    change: pending.change,
    saved: { reloaded: true, inspection: catalog("3", { [field.key]: true }).inspection },
  })

  expect(transitionConfiguration(overwritten, { type: "undo" })).toBe(overwritten)
})
