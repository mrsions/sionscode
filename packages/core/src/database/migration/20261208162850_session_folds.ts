import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261208162850_session_folds",
  statements: [
    `
        CREATE TABLE \`session_fold\` (
          \`session_id\` text NOT NULL,
          \`first_id\` text NOT NULL,
          \`source_ids\` text NOT NULL,
          \`fingerprint\` text NOT NULL,
          \`replacement\` text NOT NULL,
          \`original_tokens\` integer NOT NULL,
          \`preparation_key\` text,
          \`time_applied\` integer,
          CONSTRAINT \`session_fold_pk\` PRIMARY KEY(\`session_id\`, \`first_id\`),
          CONSTRAINT \`fk_session_fold_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_fold_first_id_session_message_id_fk\` FOREIGN KEY (\`first_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE
        );
      `,
  ],
}

export default migration
