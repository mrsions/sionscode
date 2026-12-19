import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261216133748_action_plans",
  statements: [
    `
        CREATE TABLE \`session_action_plan\` (
          \`session_id\` text NOT NULL,
          \`message_id\` text NOT NULL,
          \`seq\` integer NOT NULL,
          \`part\` integer NOT NULL,
          \`items\` text NOT NULL,
          \`owner\` text,
          \`terms\` text,
          CONSTRAINT \`session_action_plan_pk\` PRIMARY KEY(\`message_id\`, \`part\`),
          CONSTRAINT \`fk_session_action_plan_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_action_plan_message_id_session_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE
        );
      `,
    `
        CREATE TABLE \`__new_session_action\` (
          \`session_id\` text NOT NULL,
          \`goal_id\` text NOT NULL,
          \`message_id\` text NOT NULL,
          \`seq\` integer NOT NULL,
          \`part\` integer DEFAULT -1 NOT NULL,
          \`boundary\` integer,
          \`target\` text NOT NULL,
          \`evidence\` text NOT NULL,
          \`terms\` text NOT NULL,
          CONSTRAINT \`session_action_pk\` PRIMARY KEY(\`message_id\`, \`target\`, \`part\`),
          CONSTRAINT \`fk_session_action_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_action_goal_id_session_message_id_fk\` FOREIGN KEY (\`goal_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_action_message_id_session_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE
        );
      `,
    // Keep request grouping for old evidence: its part boundaries were not recorded.
    // Plan-only entries used to share the empty target with shell checks and reports.
    `INSERT INTO __new_session_action(session_id, goal_id, message_id, seq, target, evidence, terms)
      SELECT session_id, goal_id, message_id, seq, target, evidence, terms
      FROM session_action WHERE instr(evidence, '"todowrite"') = 0;`,
    `INSERT INTO __new_session_action(session_id, goal_id, message_id, seq, target, evidence, terms)
      SELECT a.session_id, a.goal_id, a.message_id, a.seq, a.target, json_group_array(json(e.value)),
        lower(coalesce(substr(json_extract(g.data, '$.text'), 1, 512), '') || char(10) || a.target || char(10) ||
          group_concat((SELECT group_concat(value, char(10)) FROM json_each(e.value) WHERE key <> 'index'), char(10)))
      FROM session_action AS a JOIN session_message AS g ON a.goal_id = g.id, json_each(a.evidence) AS e
      WHERE instr(a.evidence, '"todowrite"') > 0 AND json_extract(e.value, '$.tool') <> 'todowrite'
      GROUP BY a.message_id, a.target;`,
    `DROP TABLE \`session_action\`;`,
    `ALTER TABLE \`__new_session_action\` RENAME TO \`session_action\`;`,
    `CREATE INDEX \`session_action_goal_target_seq_idx\` ON \`session_action\` (\`goal_id\`,\`target\`,\`seq\`);`,
    `CREATE INDEX \`session_action_session_seq_idx\` ON \`session_action\` (\`session_id\`,\`seq\`);`,
    `CREATE UNIQUE INDEX \`session_action_plan_session_seq_part_idx\` ON \`session_action_plan\` (\`session_id\`,\`seq\`,\`part\`);`,
  ],
}

export default migration
