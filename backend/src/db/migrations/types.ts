import type { Database } from "bun:sqlite";

export type SqliteMigration = {
  version: number;
  name: string;
  matchesRecordedName?: (recordedName: string) => boolean;
  up(sqlite: Database): void;
};
