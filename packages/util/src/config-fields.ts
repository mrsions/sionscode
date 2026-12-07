export * as ConfigFields from "./config-fields.js"

import { Schema } from "effect"

interface Node {
  readonly $ref?: string
  readonly description?: string
  readonly properties?: Record<string, Node>
  readonly anyOf?: readonly Node[]
  readonly oneOf?: readonly Node[]
  readonly allOf?: readonly Node[]
  readonly items?: Node
  readonly additionalProperties?: Node | boolean
  readonly patternProperties?: Record<string, Node>
}

/** Encoded paths are what a user can put in a config file. Optional fields usually carry their description on the type side. */
export function inventory(schema: Schema.Top) {
  const paths = new Set<string>()
  const descriptions = new Map<string, string>()
  for (const source of [schema, Schema.toType(schema)]) {
    const document = Schema.toJsonSchemaDocument(source, { onExcessProperty: "error" })
    const definitions: Record<string, Node> = document.definitions
    const visit = (node: Node, key: string, seen: readonly string[]) => {
      if (key && source === schema) paths.add(key)
      if (key && node.description && !descriptions.has(key)) descriptions.set(key, node.description)
      if (node.$ref && !seen.includes(node.$ref)) {
        const next = definitions[node.$ref.slice("#/$defs/".length)]
        if (next) visit(next, key, [...seen, node.$ref])
      }
      for (const [name, child] of Object.entries(node.properties ?? {}))
        visit(child, key ? key + "." + name : name, seen)
      for (const child of [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])]) visit(child, key, seen)
      if (node.items) visit(node.items, key + "[]", seen)
      if (node.additionalProperties === true && key && source === schema) paths.add(key + ".*")
      if (typeof node.additionalProperties === "object") visit(node.additionalProperties, key + ".*", seen)
      for (const child of Object.values(node.patternProperties ?? {})) visit(child, key + ".*", seen)
    }
    visit(document.schema, "", [])
  }
  return {
    description: (key: string) => descriptions.get(key),
    children(key: string, prefix = "") {
      const nested = [...paths].filter((item) => item.startsWith(key + ".") || item.startsWith(key + "[]"))
      const documented = nested.flatMap((path) => {
        const description = descriptions.get(path)
        return description ? [[prefix + path, description] as const] : []
      })
      return {
        paths: nested.map((path) => prefix + path),
        pathDescriptions: documented.length ? Object.fromEntries(documented) : undefined,
      }
    },
  }
}
