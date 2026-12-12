import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"

// Identifiers and timestamps only: never retain search terms, tool arguments, or returned content.
export const McpObservationTable = sqliteTable(
  "mcp_tool_observation",
  {
    location: text().notNull(),
    session_id: text().notNull(),
    tool: text().notNull(),
    kind: text({ enum: ["search", "call", "shown"] }).notNull(),
    event_id: text().notNull(),
    time: integer().notNull(),
    after_search: integer({ mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.location, table.session_id, table.tool, table.kind, table.event_id] }),
    index("mcp_observation_location_time").on(table.location, table.time),
    index("mcp_observation_time").on(table.time),
  ],
)
