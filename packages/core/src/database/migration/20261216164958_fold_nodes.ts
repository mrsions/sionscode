import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261216164958_fold_nodes",
  statements: [
    `
        CREATE TABLE \`session_fold_node\` (
          \`session_id\` text NOT NULL,
          \`node_id\` text NOT NULL,
          \`anchor_id\` text NOT NULL,
          \`level\` integer NOT NULL,
          \`topic\` text NOT NULL,
          \`children\` text NOT NULL,
          \`fingerprint\` text NOT NULL,
          \`replacement\` text NOT NULL,
          \`original_tokens\` integer NOT NULL,
          \`replacement_tokens\` integer NOT NULL,
          \`time_applied\` integer,
          \`generation_cost\` real,
          CONSTRAINT \`session_fold_node_pk\` PRIMARY KEY(\`session_id\`, \`node_id\`),
          CONSTRAINT \`fk_session_fold_node_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_fold_node_anchor_id_session_message_id_fk\` FOREIGN KEY (\`anchor_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE
        );
      `,
  ],
}

export default migration
