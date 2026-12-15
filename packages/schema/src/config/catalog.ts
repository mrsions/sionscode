export * as ConfigCatalog from "./catalog.js"

import { Schema } from "effect"
import { optional, PositiveInt } from "../schema.js"
import { ConfigModel } from "./model.js"

export const defaultSummaryPrompt = "Describe when to use each catalog entry."
export const defaultSummaryChars = 240

export class Info extends Schema.Class<Info>("Config.Catalog")({
  summary_prompt: Schema.NonEmptyString.pipe(optional).annotate({
    description:
      "Instructions for summarizing MCP servers and skills. The length limit and JSON format are enforced separately.",
  }),
  summary_model: ConfigModel.Selection.pipe(optional).annotate({
    description:
      "Model for writing MCP server and skill summaries (provider/model#variant). Without a model, use the published descriptions without making a model request.",
  }),
  summary_chars: PositiveInt.pipe(optional).annotate({
    description:
      "Maximum characters per MCP server or skill summary, excluding its name (default: 240). Full entries are not shortened.",
  }),
  full_mcp: Schema.Array(Schema.NonEmptyString).pipe(optional).annotate({
    description:
      "Exact MCP server names to expose in full, including server instructions and all available tool definitions.",
  }),
  pinned_tools: Schema.Array(Schema.NonEmptyString).pipe(optional).annotate({
    description:
      "MCP tools to list with their complete call details before search. Use server/tool IDs; permissions and execution mode still apply.",
  }),
  pinned_resources: Schema.Array(Schema.NonEmptyString).pipe(optional).annotate({
    description: "List selected MCP resource names and URIs before search. IDs use server/URI.",
  }),
  pinned_templates: Schema.Array(Schema.NonEmptyString).pipe(optional).annotate({
    description: "List selected MCP resource templates before search. IDs use server/URI-template.",
  }),
  pinned_prompts: Schema.Array(Schema.NonEmptyString).pipe(optional).annotate({
    description: "List selected MCP prompt commands and their arguments before search. IDs use server/prompt.",
  }),
  mcp_notes: Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString).pipe(optional).annotate({
    description:
      "Additional documentation by MCP server or server/tool ID, such as when to use a tool, required inputs or examples. Published descriptions are retained.",
  }),
  full_skills: Schema.Array(Schema.NonEmptyString).pipe(optional).annotate({
    description: "Exact skill IDs whose full instructions should be included before search when already permitted.",
  }),
}) {}
