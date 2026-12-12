import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261209123410_mcp_tool_observation",
  statements: [
    `
        CREATE TABLE \`mcp_tool_observation\` (
          \`location\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`tool\` text NOT NULL,
          \`kind\` text NOT NULL,
          \`event_id\` text NOT NULL,
          \`time\` integer NOT NULL,
          \`after_search\` integer DEFAULT false NOT NULL,
          CONSTRAINT \`mcp_tool_observation_pk\` PRIMARY KEY(\`location\`, \`session_id\`, \`tool\`, \`kind\`, \`event_id\`)
        );
      `,
    `CREATE INDEX \`mcp_observation_location_time\` ON \`mcp_tool_observation\` (\`location\`,\`time\`);`,
    `CREATE INDEX \`mcp_observation_time\` ON \`mcp_tool_observation\` (\`time\`);`,
  ],
}

export default migration
