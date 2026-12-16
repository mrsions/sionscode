import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { discoverPluginTargets, localPluginDirectories, mergePluginTargets } from "../src/plugin/discovery"
import { tmpdir } from "./fixture/fixture"

test("only .sionscode plugins are discovered across project and nested directories", async () => {
  await using tmp = await tmpdir()
  const cwd = path.join(tmp.path, "src")
  const global = path.join(tmp.path, "global")
  const plugin = path.join(cwd, ".sionscode", "plugins", "active")
  await mkdir(path.join(tmp.path, ".git"), { recursive: true })
  await mkdir(path.join(tmp.path, ".opencode", "plugins", "legacy"), { recursive: true })
  await mkdir(path.join(cwd, ".opencode", "plugins", "nested"), { recursive: true })
  const targets = async () => discoverPluginTargets(await localPluginDirectories(cwd, global))
  expect(await targets()).toEqual([])
  await mkdir(plugin, { recursive: true })
  expect(await targets()).toEqual([plugin])
})

test("deduplicates equivalent local plugin targets while retaining the final source", () => {
  const directory = "/project"
  const discovered = { entry: "/project/.sionscode/plugins/example", install: true, optional: true }
  const server = { entry: "./.sionscode/plugins/example", install: false, optional: true }

  expect(mergePluginTargets([discovered, server], directory)).toEqual([server])
})

test("preserves the first target position when a later source overrides it", () => {
  const first = { entry: "example", install: true, optional: true }
  const other = { entry: "other", install: true, optional: true }
  const configured = { entry: { package: "example", options: { enabled: true } }, install: true, optional: false }

  expect(mergePluginTargets([first, other, configured], "/project")).toEqual([configured, other])
})
