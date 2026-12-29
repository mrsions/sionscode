export * as Settings from "./settings.js"

import { Schema } from "effect"
import { ConfigPolicy } from "./config/policy.js"
import { Permission } from "./permission.js"
import { optional } from "./schema.js"

export interface ServiceUpdate extends Schema.Schema.Type<typeof ServiceUpdate> {}
export const ServiceUpdate = Schema.Struct({
  version: Schema.String,
  state: Schema.Literals(["available", "requested", "installed", "failed"]),
  automatic: Schema.Boolean,
}).annotate({ identifier: "Settings.ServiceUpdate" })

export const Scope = Schema.Literals(["global", "project", "personal"])
export type Scope = typeof Scope.Type

export const Control = Schema.Literals([
  "boolean",
  "number",
  "text",
  "multiline",
  "mcp-notes",
  "buffer",
  "model",
  "list",
  "websearch",
  "reference",
  "warming",
])
export type Control = typeof Control.Type

/** The alias is one JSON property, even when it contains a dot. The editor only creates local directory references. */
export function referenceKey(name: string) {
  if (!name || /[/\\\s`,{}\u0000-\u001f]/u.test(name) || ["__proto__", "constructor", "prototype"].includes(name))
    return
  return `references.${name}`
}

export function referenceName(key: string) {
  if (!key.startsWith("references.")) return
  const name = key.slice("references.".length)
  return referenceKey(name) === key ? name : undefined
}

/** Listing keys never requires reading credential values or returning a resolved config document. */
export class Field extends Schema.Class<Field>("Settings.Field")({
  key: Schema.String,
  paths: Schema.Array(Schema.String),
  /** Schema documentation indexed by nested path. Record names and array positions remain placeholders. */
  pathDescriptions: optional(Schema.Record(Schema.String, Schema.String)),
  aliases: optional(Schema.Array(Schema.String)),
  description: optional(Schema.String),
  access: Schema.Literals([
    "edit",
    "file",
    "managed",
    "compatibility",
    "metadata",
    "terminal",
    "operator",
    "existing",
    "flag",
  ]),
  control: optional(Control),
  defaultValue: optional(Schema.Json),
}) {}

export class Source extends Schema.Class<Source>("Settings.Source")({
  id: Schema.String,
  path: optional(Schema.String),
  kind: Schema.Literals(["global", "project", "personal", "managed", "explicit", "injected"]),
  /** Known schema paths present in this loaded source, including normalized legacy declarations. No dynamic names or values. */
  keys: Schema.Array(Schema.String),
}) {}

export class Target extends Schema.Class<Target>("Settings.Target")({
  id: Schema.String,
  path: Schema.String,
  revision: Schema.String,
  status: Schema.Literals(["ready", "invalid", "linked"]),
  errorOffset: optional(Schema.Number),
  values: Schema.Record(Schema.String, Schema.Json),
  hidden: Schema.Array(Schema.String),
}) {}

export class Inspection extends Schema.Class<Inspection>("Settings.Inspection")({
  scope: Scope,
  personalAvailable: optional(Schema.Boolean),
  /** Literal reference aliases from configuration files; never expanded variables or repository URLs. */
  referenceNames: optional(Schema.Array(Schema.String)),
  target: optional(Target),
  sources: Schema.Array(Source),
  /** Only fields whose consumer has a known selection rule get ordered source IDs. */
  origins: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  /** Literal, permitted values confirmed against the loaded documents; absence never reveals a substitution. */
  effective: Schema.Record(Schema.String, Schema.Json),
  locked: Schema.Array(Schema.String),
  flags: optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        enabled: Schema.Boolean,
        source: Schema.Literals(["env", "config", "default"]),
      }),
    ),
  ),
}) {}

export class Labs extends Schema.Class<Labs>("Settings.Labs")({
  revision: Schema.String,
  scope: optional(Schema.Literals(["global", "project"])),
  switches: Schema.Array(Schema.Struct({
    key: Schema.String,
    description: Schema.String,
    enabled: Schema.Boolean,
    writable: Schema.Boolean,
  })),
}) {}

export class Change extends Schema.Class<Change>("Settings.Change")({
  scope: Scope,
  source: Schema.String,
  revision: Schema.String,
  key: Schema.String,
  /** null removes this source's override. false, zero and an empty list are values. */
  value: Schema.NullOr(Schema.Json),
}) {}

export class Preview extends Schema.Class<Preview>("Settings.Preview")({
  path: Schema.String,
  before: Schema.NullOr(Schema.Json),
  after: Schema.NullOr(Schema.Json),
  changed: Schema.Boolean,
}) {}

export class Saved extends Schema.Class<Saved>("Settings.Saved")({
  reloaded: Schema.Boolean,
  inspection: Inspection,
}) {}

export const RuleExample = Schema.Union([
  Schema.Struct({ type: Schema.Literal("policy"), action: ConfigPolicy.Action, resource: Schema.NonEmptyString }),
  Schema.Struct({ type: Schema.Literal("permission"), action: Schema.NonEmptyString, resource: Schema.NonEmptyString }),
]).annotate({ identifier: "Settings.RuleExample" })
export type RuleExample = typeof RuleExample.Type

/** Decision at the configuration layer only. Never include the rule pattern, substituted values or tool output. */
export class RuleResult extends Schema.Class<RuleResult>("Settings.RuleResult")({
  effect: Permission.Effect,
  match: optional(Schema.Struct({ kind: Source.fields.kind, path: optional(Schema.String), ordinal: Schema.Int })),
}) {}
