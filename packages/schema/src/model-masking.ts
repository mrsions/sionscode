export * as ModelMasking from "./model-masking.js"

import { Schema } from "effect"
import { optional } from "./schema.js"

export const Rule = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  enabled: Schema.Boolean,
  mode: Schema.Literals(["literal", "regex"]),
  ignoreCase: Schema.Boolean,
  /** Append a request-local number to a nonempty replacement. */
  numbered: optional(Schema.Boolean),
  /** Empty means a new opaque alias per distinct match and request. */
  replacement: Schema.String,
}).annotate({ identifier: "ModelMasking.Rule" })
export interface Rule extends Schema.Schema.Type<typeof Rule> {}

export const Settings = Schema.Struct({
  revision: Schema.Int,
  rules: Schema.Array(Rule),
}).annotate({ identifier: "ModelMasking.Settings" })
export interface Settings extends Schema.Schema.Type<typeof Settings> {}

export const Edit = Schema.Struct({
  ...Rule.fields,
  /** Write-only. Omit to keep the saved pattern for this ID. */
  pattern: optional(Schema.String),
}).annotate({ identifier: "ModelMasking.Edit" })
export interface Edit extends Schema.Schema.Type<typeof Edit> {}

export const Update = Schema.Struct({
  revision: Schema.Int,
  rules: Schema.Array(Edit),
}).annotate({ identifier: "ModelMasking.Update" })
export interface Update extends Schema.Schema.Type<typeof Update> {}

export const Preview = Schema.Struct({
  ...Update.fields,
  sample: Schema.String,
}).annotate({ identifier: "ModelMasking.Preview" })
export interface Preview extends Schema.Schema.Type<typeof Preview> {}

/** Public, editable dictionary. Separate from write-only, reversible masking rules. */
export const Filter = Schema.Struct({
  revision: Schema.Int,
  requests: Schema.Boolean,
  replies: Schema.Boolean,
  wholeBlock: Schema.Boolean,
  /** Number explicit dictionary replacements on their way to the model. */
  numbered: optional(Schema.Boolean),
  /** Send bare dictionary terms as request-local secret_ aliases instead of the display marker. */
  secretAliases: optional(Schema.Boolean),
  mosaicImages: optional(Schema.Boolean),
  mosaicVideos: optional(Schema.Boolean),
  mosaicAll: optional(Schema.Boolean),
  replacement: Schema.String,
  dictionary: Schema.String,
}).annotate({ identifier: "ModelMasking.Filter" })
export interface Filter extends Schema.Schema.Type<typeof Filter> {}
