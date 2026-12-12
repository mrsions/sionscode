export * as SkillSearchTool from "./skill-search.js"

import { Effect } from "effect"
import { Flag } from "../../flag.js"
import { Permission } from "../../permission.js"
import { Tool } from "../../tool.js"
import { ToolCatalog } from "../catalog.js"
import { toolFailure } from "../runtime.js"

export const Plugin = {
  id: "sions.tool.skill-search",
  effect: Effect.fn("SkillSearchTool.Plugin")(function* () {
    const flags = yield* Flag.Service
    const tools = yield* Tool.Service
    const permission = yield* Permission.Service
    yield* tools.transform((editor) => {
      if (!flags.current().catalog_discovery.enabled) return
      editor.add({
        name: ToolCatalog.name,
        options: { codemode: false },
        description:
          "Find available skills by keyword or browse without a query. Pass a returned ID to the skill tool to load its instructions.",
        input: ToolCatalog.Input,
        execute: (input, context) =>
          Effect.gen(function* () {
            yield* permission.assert({
              action: ToolCatalog.name,
              resources: ["*"],
              save: ["*"],
              ...Permission.invocation(context),
            })
            const entries = yield* ToolCatalog.Current
            const result = ToolCatalog.lookup(entries, input)
            return { content: JSON.stringify(result) }
          }).pipe(Effect.mapError(toolFailure("Unable to search skills"))),
      })
    })
  }),
}
