import type { SqliteMigration } from "./types";

const INDEX_STATEMENTS = [
  `CREATE INDEX IF NOT EXISTS agent_run_ledgers_conversation_status_idx ON agent_run_ledgers(conversation_id, status)`,
  `CREATE INDEX IF NOT EXISTS agent_run_ledgers_started_at_idx ON agent_run_ledgers(started_at DESC)`,
] as const;

export const indexesAndConstraintsMigration: SqliteMigration = {
  version: 2,
  name: "0002_indexes_and_constraints",
  up(sqlite) {
    for (const statement of INDEX_STATEMENTS) sqlite.run(statement);
  },
};
