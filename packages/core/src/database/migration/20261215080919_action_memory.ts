import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261215080919_action_memory",
  statements: [
    `
        CREATE TABLE \`session_action\` (
          \`session_id\` text NOT NULL,
          \`goal_id\` text NOT NULL,
          \`message_id\` text NOT NULL,
          \`seq\` integer NOT NULL,
          \`target\` text NOT NULL,
          \`evidence\` text NOT NULL,
          \`terms\` text NOT NULL,
          CONSTRAINT \`session_action_pk\` PRIMARY KEY(\`message_id\`, \`target\`),
          CONSTRAINT \`fk_session_action_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_action_goal_id_session_message_id_fk\` FOREIGN KEY (\`goal_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_action_message_id_session_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE
        );
      `,
    `CREATE INDEX \`session_action_goal_target_seq_idx\` ON \`session_action\` (\`goal_id\`,\`target\`,\`seq\`);`,
    `CREATE INDEX \`session_action_session_seq_idx\` ON \`session_action\` (\`session_id\`,\`seq\`);`,
  ],
}

export default migration
