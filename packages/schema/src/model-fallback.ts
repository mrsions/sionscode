export * as ModelFallback from "./model-fallback.js"

import { Schema } from "effect"
import { Model } from "./model.js"
import { optional } from "./schema.js"

/** Secret-free identity. Absence of an account means a configured, keyless provider. */
export const Route = Schema.Struct({
  model: Model.Ref,
  account: optional(Schema.String),
}).annotate({ identifier: "ModelFallback.Route" })
export interface Route extends Schema.Schema.Type<typeof Route> {}

export const Preset = Schema.Literals(["performance", "price", "value", "custom"]).annotate({
  identifier: "ModelFallback.Preset",
})
export type Preset = typeof Preset.Type

export const Order = Schema.Struct({ preset: Preset, models: Schema.Array(Schema.String) }).annotate({
  identifier: "ModelFallback.Order",
})
export interface Order extends Schema.Schema.Type<typeof Order> {}

export const Benchmark = Schema.Struct({
  score: optional(Schema.Finite),
  price: optional(Schema.Finite),
}).annotate({ identifier: "ModelFallback.Benchmark" })
export interface Benchmark extends Schema.Schema.Type<typeof Benchmark> {}

const GroupID = Schema.String.check(Schema.isPattern(/^group:[\w-]+$/u))
const MemberID = Schema.String.check(Schema.isPattern(/^[^/]+\/.+$/u))
const TargetID = Schema.Union([GroupID, MemberID])
const Label = Schema.String.check(Schema.isPattern(/\S/u), Schema.isMaxLength(200))

export const Group = Schema.Struct({ name: Label, members: Schema.Array(MemberID) }).annotate({
  identifier: "ModelFallback.Group",
})
export interface Group extends Schema.Schema.Type<typeof Group> {}

export const Layout = Schema.Struct({
  groups: Schema.Record(GroupID, Group),
  labels: Schema.Record(MemberID, Label),
  excluded: Schema.Array(MemberID),
}).annotate({ identifier: "ModelFallback.Layout" })
export interface Layout extends Schema.Schema.Type<typeof Layout> {}

export const Edit = Schema.Union([
  Schema.Struct({ type: Schema.Literal("group"), id: GroupID, name: Label, members: Schema.Array(MemberID) }),
  Schema.Struct({ type: Schema.Literal("rename"), id: TargetID, name: Label }),
  Schema.Struct({ type: Schema.Literals(["remove", "restore"]), id: TargetID }),
  Schema.Struct({ type: Schema.Literal("ungroup"), id: GroupID }),
]).annotate({ identifier: "ModelFallback.Edit" })
export type Edit = typeof Edit.Type
export const Settings = Schema.Struct({
  order: Order,
  layout: optional(Layout),
  accounts: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  benchmarks: Schema.Record(Schema.String, Benchmark),
  keySource: Schema.Literals(["settings", "environment", "none"]),
  updatedAt: optional(Schema.Finite),
  error: optional(Schema.String),
}).annotate({ identifier: "ModelFallback.Settings" })
export interface Settings extends Schema.Schema.Type<typeof Settings> {}

export const Update = Schema.Struct({
  order: optional(Order),
  edit: optional(Edit),
  accounts: optional(Schema.Struct({ integrationID: Schema.String, ids: Schema.Array(Schema.String) })),
  /** Write-only. An empty string removes the saved key. */
  apiKey: optional(Schema.String),
}).annotate({ identifier: "ModelFallback.Update" })
export interface Update extends Schema.Schema.Type<typeof Update> {}

export const Window = Schema.Struct({
  name: Schema.Literals(["5h", "week", "month"]),
  remaining: Schema.Finite,
  /** Reported fraction for a non-percentage meter with known capacity. */
  percentRemaining: optional(Schema.Finite),
  unit: Schema.Literals(["percent", "USD", "requests", "credits"]),
  limited: Schema.Boolean,
  resetsAt: optional(Schema.Finite),
  category: optional(Schema.Literals(["chat", "premium"])),
  providerID: optional(Schema.String),
  /** Nonempty only when the provider explicitly says the meter is shared. */
  shared: optional(Schema.String),
}).annotate({ identifier: "ModelFallback.Window" })
export interface Window extends Schema.Schema.Type<typeof Window> {}

export const Allowance = Schema.Struct({
  status: Schema.Literals(["available", "unsupported", "failed"]),
  windows: Schema.Array(Window),
  updatedAt: optional(Schema.Finite),
}).annotate({ identifier: "ModelFallback.Allowance" })
export interface Allowance extends Schema.Schema.Type<typeof Allowance> {}
