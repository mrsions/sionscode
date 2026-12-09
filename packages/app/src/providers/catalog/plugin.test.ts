import { expect, test } from "bun:test"
import type { PluginInfo } from "@opencode/client/promise"
import { pluginFiles } from "./plugin"

test("active plugin sources resolve to the declaring file on the server's filesystem", () => {
  const global = "/home/test/.config/sions/opencode.jsonc"
  const project = "D:\\projects\\example\\opencode.jsonc"

  const file = pluginFiles([
    { type: "document", path: global, info: { plugins: ["@demo/server", "file:///home/test/shared%20tools"] } },
    { type: "document", path: project, info: { plugins: ["-@demo/server", { package: "./tools/plugin" }] } },
  ])

  const source = (source: PluginInfo["source"]) => file({ source, features: {}, state: { status: "active" } })
  expect(source({ type: "package", target: "@demo/server" })).toBe(global)
  expect(source({ type: "local", path: "/home/test/shared tools" })).toBe(global)
  expect(source({ type: "local", path: "d:\\Projects\\example\\tools\\plugin" })).toBe(project)
  expect(source({ type: "local", path: "/unrelated/tools/plugin" })).toBeUndefined()
  expect(source({ type: "builtin" })).toBeUndefined()
})
