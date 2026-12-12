export * as ToolCatalog from "./catalog.js"

import type { ToolDefinition } from "@opencode/ai/effect"
import { toolExpression } from "@opencode/codemode"
import { Context, Effect, Schema } from "effect"
import { Instructions } from "../instructions/index.js"

export const name = "skill_search"

export const Input = Schema.Struct({
  query: Schema.optionalKey(Schema.String).annotate({
    description: "Words in a skill ID, name or description. Omit to browse.",
  }),
  offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
})
type Input = typeof Input.Type

export interface McpEntry {
  readonly id: string
  readonly server: string
  readonly codePath?: string
  readonly definition: ToolDefinition
}

interface SkillEntry {
  readonly id: string
  readonly name: string
  readonly description: string
}

export interface Source {
  readonly mcp: ReadonlyMap<string, McpEntry>
  /** Request definition through which this snapshot can list MCP resources (native or Code Mode). */
  readonly resourceListTool?: string
  readonly skills: ReadonlyArray<SkillEntry>
  readonly notes: ReadonlyMap<string, string>
  readonly overview?: {
    readonly render: (entries: readonly Entry[], primary: boolean, listResources: boolean) => Effect.Effect<string>
  }
}

export interface Entry {
  readonly kind: "mcp" | "skill"
  readonly id: string
  readonly name: string
  readonly description: string
  readonly server?: string
  readonly code?: { readonly execute: string; readonly path: string; readonly definition: ToolDefinition }
}

export const Current = Context.Reference<readonly SkillEntry[]>("@opencode/ToolCatalog/Skills", {
  defaultValue: () => [],
})

/** Inspect only definitions that survived this request's policy and hooks; native tools keep their published aliases. */
export function entries(source: Source | undefined, definitions: ReadonlyMap<string, ToolDefinition>): Entry[] {
  if (!source) return []
  const aliases = new Map(Array.from(definitions, ([alias, tool]) => [tool.name, alias]))
  const entries: Entry[] = aliases.has("skill") ? source.skills.map((skill) => ({ ...skill, kind: "skill" })) : []
  const executor = aliases.get("execute")
  for (const [original, entry] of source.mcp) {
    const alias = aliases.get(original)
    const code =
      entry.codePath && executor
        ? { execute: executor, path: toolExpression(entry.codePath), definition: entry.definition }
        : undefined
    if (entry.codePath ? !code : !alias) continue
    const definition = (alias && definitions.get(alias)) || entry.definition
    entries.push({
      id: entry.id,
      kind: "mcp",
      name: entry.codePath ?? alias!,
      server: entry.server,
      code,
      description: definition.description,
    })
  }
  return entries
}

const normalized = (value: string) => value.normalize("NFKC").toLowerCase()

export function lookup(entries: readonly SkillEntry[], input: Input) {
  const query = normalized(input.query ?? "").trim()
  const words = query.split(/\s+/u).filter(Boolean)
  const ranked = entries
    .flatMap((entry) => {
      const label = normalized(`${entry.id} ${entry.name}`)
      const text = normalized(entry.description)
      if (!words.every((word) => label.includes(word) || text.includes(word))) return []
      const exact = query !== "" && [entry.id, entry.name].some((key) => normalized(key) === query)
      return [{ entry, score: (exact ? words.length + 1 : 0) + words.filter((word) => label.includes(word)).length }]
    })
    .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
  const offset = input.offset ?? 0
  const limit = input.limit ?? 8
  const items = ranked.slice(offset, offset + limit).map(({ entry }) => {
    const description = Array.from(entry.description.trim().replace(/\s+/gu, " "))
    return {
      id: entry.id,
      name: entry.name,
      description: description.length > 200 ? description.slice(0, 199).join("") + "…" : description.join(""),
    }
  })
  return { items, total: ranked.length, next: offset + limit < ranked.length ? offset + limit : null }
}

/** Reuse the original instruction keys so changing modes supersedes the old baseline in existing sessions. */
export function guidance(key: string, count: number, text: string) {
  const render = (n: number) => `${n} ${text}`
  return Instructions.make({
    key: Instructions.Key.make(key),
    codec: Schema.toCodecJson(Schema.Int),
    read: Effect.succeed(count === 0 ? Instructions.removed : count),
    render: {
      initial: render,
      changed: (_, n) => render(n),
      removed: () => `The previous ${key} catalog is no longer available.`,
    },
  })
}
