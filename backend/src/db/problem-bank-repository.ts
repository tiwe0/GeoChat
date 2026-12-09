import { existsSync } from "node:fs";
import { and, asc, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type {
  ProblemDetail,
  ProblemImportResponse,
  ProblemListResponse,
  ProblemSetSummary,
  ProblemSummary,
} from "@geochat-ai/app/problem-bank";
import type { GeoChatDatabaseRuntimeConfig } from "./runtime";
import type { createDatabase } from "./client";
import { buildLocalProblemBankImportPlan } from "../problem-bank/import-plan";
import { createProblemCaseSets } from "../problem-bank/set-builder";
import { normalizeProblemPrompt, normalizeProblemTitle } from "../problem-bank/transform";
import {
  problemBankSourceId,
  type ImportedProblem,
  type ProblemBankSourceSnapshot,
  type ProblemCaseSet,
} from "../problem-bank/types";
import {
  problemAttempts as sqliteProblemAttempts,
  problemSetItems as sqliteProblemSetItems,
  problemSets as sqliteProblemSets,
  problemSources as sqliteProblemSources,
  problemTags as sqliteProblemTags,
  problemTopics as sqliteProblemTopics,
  problems as sqliteProblems,
} from "./schema";

type SqliteDatabase = ReturnType<typeof createDatabase>;
type ProblemRow = typeof sqliteProblems.$inferSelect;
type ProblemSetRow = typeof sqliteProblemSets.$inferSelect;
type ProblemAttemptRow = typeof sqliteProblemAttempts.$inferSelect;

export type ProblemListFilters = {
  query?: string;
  difficulty?: string;
  questionType?: string;
  year?: string;
  paper?: string;
  topic?: string;
  taskType?: string;
  visualOnly?: boolean;
  limit?: number;
  offset?: number;
};

export type ProblemAttemptInput = {
  conversationId: string;
  ownerUserId?: string | null;
  runId?: string | null;
  modelProvider?: string | null;
  modelId?: string | null;
};

export type ProblemAttemptResponse = {
  attempt: {
    id: string;
    problemId: string;
    conversationId: string;
    ownerUserId: string | null;
    runId: string | null;
    status: "started";
    modelProvider: string | null;
    modelId: string | null;
    startedAt: string;
    completedAt: null;
    userRating: null;
    notes: null;
  };
};

export type ProblemAttemptScope = {
  ownerUserId?: string | null;
};

export type ProblemAttemptRecord = {
  id: string;
  problemId: string;
  conversationId: string;
  ownerUserId: string | null;
  runId: string | null;
  status: "started" | "completed" | "failed";
  modelProvider: string | null;
  modelId: string | null;
  startedAt: string;
  completedAt: string | null;
  userRating: number | null;
  notes: string | null;
};

export type ProblemBankRepository = {
  ensureSeeded(sourcePath: string): Promise<void>;
  importFromCases(sourcePath: string): Promise<ProblemImportResponse>;
  listProblemSets(): Promise<ProblemSetSummary[]>;
  listProblemsForSet(setIdOrSlug: string, filters?: ProblemListFilters): Promise<ProblemListResponse>;
  getProblemDetail(problemId: string): Promise<ProblemDetail | undefined>;
  listProblemAttempts(scope?: ProblemAttemptScope): Promise<ProblemAttemptRecord[]>;
  recordProblemAttempt(problemId: string, input: ProblemAttemptInput): Promise<ProblemAttemptResponse | undefined>;
};

export function createProblemBankRepository(
  config: GeoChatDatabaseRuntimeConfig,
  sqliteDb: SqliteDatabase,
): ProblemBankRepository {
  void config;
  return createSqliteProblemBankRepository(sqliteDb);
}

function createSqliteProblemBankRepository(db: SqliteDatabase): ProblemBankRepository {
  let seeded = false;
  let seedPromise: Promise<void> | null = null;

  return {
    async ensureSeeded(sourcePath) {
      if (seeded) return;
      if (seedPromise) return seedPromise;
      seedPromise = (async () => {
        if (db.select({ id: sqliteProblems.id }).from(sqliteProblems).limit(1).get()) {
          upsertSqliteDerivedSets(db);
          seeded = true;
          return;
        }
        const result = await this.importFromCases(sourcePath);
        if (!result.skipped || result.imported > 0 || existsSync(sourcePath)) {
          seeded = true;
        }
      })();
      try {
        await seedPromise;
      } finally {
        seedPromise = null;
      }
    },
    async importFromCases(sourcePath) {
      if (!existsSync(sourcePath)) return missingCasesResponse(sourcePath);
      const plan = buildLocalProblemBankImportPlan(sourcePath);
      const existing = db
        .select()
        .from(sqliteProblemSources)
        .where(eq(sqliteProblemSources.id, problemBankSourceId))
        .get();
      const existingProblemCount =
        db
          .select({ count: sql<number>`count(*)` })
          .from(sqliteProblems)
          .where(eq(sqliteProblems.sourceId, problemBankSourceId))
          .get()?.count ?? 0;
      if (existing?.sourceHash === plan.source.sourceHash && existingProblemCount > 0) {
        upsertSqliteDerivedSets(db);
        return {
          imported: existingProblemCount,
          sets: (await this.listProblemSets()).length,
          skipped: true,
          sourcePath,
        };
      }

      const now = new Date();
      db.transaction((tx) => {
        tx.insert(sqliteProblemSources)
          .values(problemSourceValues(plan.source, now))
          .onConflictDoUpdate({
            target: sqliteProblemSources.id,
            set: {
              sourcePath,
              sourceHash: plan.source.sourceHash,
              importedAt: now,
              rawMetadata: { fileCount: plan.source.fileCount, caseCount: plan.source.caseCount },
            },
          })
          .run();

        const importedIds = new Set(plan.problems.map((problem) => problem.id));
        const previousIds = tx
          .select({ id: sqliteProblems.id })
          .from(sqliteProblems)
          .where(eq(sqliteProblems.sourceId, problemBankSourceId))
          .all()
          .map((row) => row.id);
        const removedIds = previousIds.filter((id) => !importedIds.has(id));
        for (const chunk of chunkIds(removedIds)) {
          tx.delete(sqliteProblemTags).where(inArray(sqliteProblemTags.problemId, chunk)).run();
          tx.delete(sqliteProblemTopics).where(inArray(sqliteProblemTopics.problemId, chunk)).run();
          tx.delete(sqliteProblemSetItems).where(inArray(sqliteProblemSetItems.problemId, chunk)).run();
        }

        for (const problem of plan.problems) {
          tx.insert(sqliteProblems)
            .values(problemRowValues(problem, now))
            .onConflictDoUpdate({
              target: sqliteProblems.id,
              set: problemRowUpdateValues(problem, now),
            })
            .run();
          tx.delete(sqliteProblemTags).where(eq(sqliteProblemTags.problemId, problem.id)).run();
          for (const tag of problem.tags) {
            tx.insert(sqliteProblemTags).values({ problemId: problem.id, tag }).onConflictDoNothing().run();
          }
          tx.delete(sqliteProblemTopics).where(eq(sqliteProblemTopics.problemId, problem.id)).run();
          for (const topic of problem.topics) {
            tx.insert(sqliteProblemTopics).values({ problemId: problem.id, topic }).onConflictDoNothing().run();
          }
        }

        upsertSqliteProblemSets(tx, plan.sets, now);
      });

      return { imported: plan.problems.length, sets: plan.sets.length, skipped: false, sourcePath };
    },
    async listProblemSets() {
      const sets = db.select().from(sqliteProblemSets).orderBy(asc(sqliteProblemSets.createdAt)).all();
      const countRows = db
        .select({
          setId: sqliteProblemSetItems.setId,
          count: sql<number>`count(*)`,
        })
        .from(sqliteProblemSetItems)
        .groupBy(sqliteProblemSetItems.setId)
        .all();
      const countsBySetId = new Map(countRows.map((row) => [row.setId, Number(row.count) || 0]));
      return listProblemSetsFromRows(sets, countsBySetId);
    },
    async listProblemsForSet(setIdOrSlug, filters = {}) {
      const set =
        db.select().from(sqliteProblemSets).where(eq(sqliteProblemSets.id, setIdOrSlug)).get() ??
        db.select().from(sqliteProblemSets).where(eq(sqliteProblemSets.slug, setIdOrSlug)).get();
      if (!set) return emptyProblemList(filters);

      const limit = clampNumber(Number(filters.limit ?? 40), 1, 120);
      const offset = clampNumber(Number(filters.offset ?? 0), 0, 20_000);
      const whereClause = buildProblemListWhereClause(set.id, filters);

      const total = Number(
        db
          .select({ count: sql<number>`count(*)` })
          .from(sqliteProblemSetItems)
          .innerJoin(sqliteProblems, eq(sqliteProblemSetItems.problemId, sqliteProblems.id))
          .where(whereClause)
          .get()?.count ?? 0,
      );
      if (total === 0 || offset >= total) {
        return { problems: [], total, limit, offset };
      }

      const pageRows = db
        .select({ problem: sqliteProblems })
        .from(sqliteProblemSetItems)
        .innerJoin(sqliteProblems, eq(sqliteProblemSetItems.problemId, sqliteProblems.id))
        .where(whereClause)
        .orderBy(asc(sqliteProblemSetItems.sortOrder))
        .limit(limit)
        .offset(offset)
        .all()
        .map((entry) => entry.problem);

      const pageIds = pageRows.map((row) => row.id);
      const tagMap = sqliteProblemTagsByIds(db, pageIds);
      const topicMap = sqliteProblemTopicsByIds(db, pageIds);
      return {
        problems: pageRows.map((row) => problemSummaryFromRow(row, tagMap, topicMap)),
        total,
        limit,
        offset,
      };
    },
    async getProblemDetail(problemId) {
      const row = db.select().from(sqliteProblems).where(eq(sqliteProblems.id, problemId)).get();
      if (!row) return undefined;
      return problemDetailFromRow(
        row,
        sqliteProblemTagsForProblem(db, problemId),
        sqliteProblemTopicsForProblem(db, problemId),
      );
    },
    async listProblemAttempts(scope) {
      return db
        .select()
        .from(sqliteProblemAttempts)
        .where(sqliteProblemAttemptOwnerCondition(scope))
        .orderBy(desc(sqliteProblemAttempts.startedAt))
        .limit(500)
        .all()
        .map(problemAttemptFromRow);
    },
    async recordProblemAttempt(problemId, input) {
      const problem = db.select().from(sqliteProblems).where(eq(sqliteProblems.id, problemId)).get();
      if (!problem) return undefined;
      const now = new Date();
      const attempt = problemAttemptValues(problemId, input, now);
      db.insert(sqliteProblemAttempts)
        .values({ ...attempt, startedAt: now })
        .run();
      return { attempt: { ...attempt, startedAt: now.toISOString() } };
    },
  };
}

function missingCasesResponse(sourcePath: string): ProblemImportResponse {
  return {
    imported: 0,
    sets: 0,
    skipped: true,
    sourcePath,
    message: "GeoChat benchmark cases directory was not found.",
  };
}

function problemSourceValues(source: ProblemBankSourceSnapshot, now: Date) {
  return {
    id: source.id,
    kind: source.kind,
    name: source.name,
    version: source.version,
    sourcePath: source.sourcePath,
    sourceHash: source.sourceHash,
    importedAt: now,
    rawMetadata: { fileCount: source.fileCount, caseCount: source.caseCount },
  };
}

function problemRowValues(problem: ImportedProblem, now: Date) {
  return {
    id: problem.id,
    sourceId: problem.sourceId,
    sourceItemId: problem.sourceItemId,
    title: problem.title,
    prompt: problem.prompt,
    answer: problem.answer,
    analysis: problem.analysis,
    kind: problem.kind,
    taskType: problem.taskType,
    questionType: problem.questionType,
    paper: problem.paper,
    year: problem.year,
    score: problem.score,
    category: problem.category,
    difficulty: problem.difficulty,
    visualPotential: problem.visualPotential,
    rawPayload: problem.rawPayload,
    createdAt: now,
    updatedAt: now,
  };
}

function problemRowUpdateValues(problem: ImportedProblem, now: Date) {
  return {
    title: problem.title,
    prompt: problem.prompt,
    answer: problem.answer,
    analysis: problem.analysis,
    kind: problem.kind,
    taskType: problem.taskType,
    questionType: problem.questionType,
    paper: problem.paper,
    year: problem.year,
    score: problem.score,
    category: problem.category,
    difficulty: problem.difficulty,
    visualPotential: problem.visualPotential,
    rawPayload: problem.rawPayload,
    updatedAt: now,
  };
}

function problemAttemptValues(problemId: string, input: ProblemAttemptInput, now: Date) {
  void now;
  return {
    id: crypto.randomUUID(),
    problemId,
    conversationId: input.conversationId,
    ownerUserId: input.ownerUserId ?? null,
    runId: input.runId ?? null,
    status: "started" as const,
    modelProvider: input.modelProvider ?? null,
    modelId: input.modelId ?? null,
    completedAt: null,
    userRating: null,
    notes: null,
  };
}

function sqliteProblemAttemptOwnerCondition(scope?: ProblemAttemptScope) {
  const ownerUserId = scope?.ownerUserId ?? null;
  return ownerUserId ? eq(sqliteProblemAttempts.ownerUserId, ownerUserId) : isNull(sqliteProblemAttempts.ownerUserId);
}

function problemAttemptFromRow(row: ProblemAttemptRow): ProblemAttemptRecord {
  return {
    id: row.id,
    problemId: row.problemId,
    conversationId: row.conversationId,
    ownerUserId: row.ownerUserId,
    runId: row.runId,
    status: row.status,
    modelProvider: row.modelProvider,
    modelId: row.modelId,
    startedAt: row.startedAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    userRating: row.userRating,
    notes: row.notes,
  };
}

function upsertSqliteDerivedSets(db: SqliteDatabase) {
  const rows = db.select().from(sqliteProblems).all();
  if (!rows.length) return;
  const tagMap = sqliteProblemTagsById(db);
  const topicMap = sqliteProblemTopicsById(db);
  const importedProblems = rows.map((row) => importedProblemFromRow(row, tagMap, topicMap));
  upsertSqliteProblemSets(db, createProblemCaseSets(importedProblems), new Date());
}

function upsertSqliteProblemSets(
  store: SqliteDatabase | Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0],
  sets: ProblemCaseSet[],
  now: Date,
) {
  for (const set of sets) {
    store
      .insert(sqliteProblemSets)
      .values({
        id: set.id,
        slug: set.slug,
        title: set.title,
        description: set.description,
        sourceId: problemBankSourceId,
        kind: set.kind,
        createdAt: now,
      })
      .onConflictDoUpdate({
        target: sqliteProblemSets.id,
        set: { title: set.title, description: set.description, kind: set.kind },
      })
      .run();

    store.delete(sqliteProblemSetItems).where(eq(sqliteProblemSetItems.setId, set.id)).run();
    set.problemIds.forEach((problemId, index) => {
      store
        .insert(sqliteProblemSetItems)
        .values({ setId: set.id, problemId, sortOrder: index })
        .onConflictDoUpdate({
          target: [sqliteProblemSetItems.setId, sqliteProblemSetItems.problemId],
          set: { sortOrder: index },
        })
        .run();
    });
  }
}

function listProblemSetsFromRows(sets: ProblemSetRow[], countsBySetId: Map<string, number>): ProblemSetSummary[] {
  return sets.map((set) => ({
    id: set.id,
    slug: set.slug,
    title: set.title,
    description: set.description,
    kind: set.kind,
    problemCount: countsBySetId.get(set.id) ?? 0,
  }));
}

function buildProblemListWhereClause(setId: string, filters: ProblemListFilters) {
  const conditions: SQL[] = [eq(sqliteProblemSetItems.setId, setId)];
  const query = filters.query?.trim().toLowerCase() ?? "";
  if (query) {
    const pattern = `%${escapeLikePattern(query)}%`;
    conditions.push(
      or(
        sql`lower(${sqliteProblems.title}) LIKE ${pattern} ESCAPE '\\'`,
        sql`lower(${sqliteProblems.prompt}) LIKE ${pattern} ESCAPE '\\'`,
        sql`EXISTS (SELECT 1 FROM ${sqliteProblemTags} WHERE ${sqliteProblemTags.problemId} = ${sqliteProblems.id} AND lower(${sqliteProblemTags.tag}) LIKE ${pattern} ESCAPE '\\')`,
        sql`EXISTS (SELECT 1 FROM ${sqliteProblemTopics} WHERE ${sqliteProblemTopics.problemId} = ${sqliteProblems.id} AND lower(${sqliteProblemTopics.topic}) LIKE ${pattern} ESCAPE '\\')`,
      )!,
    );
  }
  if (filters.difficulty) {
    conditions.push(eq(sqliteProblems.difficulty, filters.difficulty as ProblemRow["difficulty"]));
  }
  if (filters.questionType) {
    conditions.push(eq(sqliteProblems.questionType, filters.questionType as ProblemRow["questionType"]));
  }
  if (filters.year) {
    conditions.push(eq(sqliteProblems.year, filters.year));
  }
  if (filters.paper) {
    conditions.push(eq(sqliteProblems.paper, filters.paper));
  }
  if (filters.taskType) {
    conditions.push(eq(sqliteProblems.taskType, filters.taskType as ProblemRow["taskType"]));
  }
  if (filters.topic) {
    conditions.push(
      or(
        sql`EXISTS (SELECT 1 FROM ${sqliteProblemTopics} WHERE ${sqliteProblemTopics.problemId} = ${sqliteProblems.id} AND ${sqliteProblemTopics.topic} = ${filters.topic})`,
        sql`EXISTS (SELECT 1 FROM ${sqliteProblemTags} WHERE ${sqliteProblemTags.problemId} = ${sqliteProblems.id} AND ${sqliteProblemTags.tag} = ${filters.topic})`,
      )!,
    );
  }
  if (filters.visualOnly) {
    conditions.push(eq(sqliteProblems.visualPotential, true));
  }
  return and(...conditions);
}

function escapeLikePattern(value: string) {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function chunkIds(ids: readonly string[], chunkSize = 500): string[][] {
  const chunks: string[][] = [];
  for (let index = 0; index < ids.length; index += chunkSize) {
    chunks.push(ids.slice(index, index + chunkSize));
  }
  return chunks;
}

function emptyProblemList(filters: ProblemListFilters): ProblemListResponse {
  return {
    problems: [],
    total: 0,
    limit: clampNumber(Number(filters.limit ?? 40), 1, 120),
    offset: clampNumber(Number(filters.offset ?? 0), 0, 20_000),
  };
}

function problemDetailFromRow(
  row: ProblemRow,
  tagMap: Map<string, string[]>,
  topicMap: Map<string, string[]>,
): ProblemDetail {
  return {
    ...problemSummaryFromRow(row, tagMap, topicMap),
    answer: row.answer,
    analysis: row.analysis,
    rawPayload: row.rawPayload,
  };
}

function problemSummaryFromRow(
  row: ProblemRow,
  tagMap: Map<string, string[]>,
  topicMap: Map<string, string[]>,
): ProblemSummary {
  return {
    id: row.id,
    sourceItemId: row.sourceItemId,
    title: normalizeProblemTitle(row.title),
    prompt: normalizeProblemPrompt(row.prompt),
    kind: row.kind,
    taskType: row.taskType,
    questionType: row.questionType,
    paper: row.paper,
    year: row.year,
    score: row.score,
    category: row.category,
    difficulty: row.difficulty,
    visualPotential: row.visualPotential,
    media: problemMediaFromRawPayload(row.rawPayload),
    tags: tagMap.get(row.id) ?? [],
    topics: topicMap.get(row.id) ?? [],
  };
}

function importedProblemFromRow(
  row: ProblemRow,
  tagMap: Map<string, string[]>,
  topicMap: Map<string, string[]>,
): ImportedProblem {
  const summary = problemSummaryFromRow(row, tagMap, topicMap);
  return {
    ...summary,
    sourceId: row.sourceId,
    answer: row.answer,
    analysis: row.analysis,
    tags: [...summary.tags],
    topics: [...summary.topics],
    rawPayload: row.rawPayload,
  };
}

function sqliteProblemTagsById(db: SqliteDatabase) {
  return groupStringRows(
    db.select().from(sqliteProblemTags).all(),
    (row) => row.problemId,
    (row) => row.tag,
  );
}

function sqliteProblemTopicsById(db: SqliteDatabase) {
  return groupStringRows(
    db.select().from(sqliteProblemTopics).all(),
    (row) => row.problemId,
    (row) => row.topic,
  );
}

function sqliteProblemTagsByIds(db: SqliteDatabase, problemIds: readonly string[]) {
  if (!problemIds.length) return new Map<string, string[]>();
  const rows = chunkIds(problemIds).flatMap((chunk) =>
    db.select().from(sqliteProblemTags).where(inArray(sqliteProblemTags.problemId, chunk)).all(),
  );
  return groupStringRows(
    rows,
    (row) => row.problemId,
    (row) => row.tag,
  );
}

function sqliteProblemTopicsByIds(db: SqliteDatabase, problemIds: readonly string[]) {
  if (!problemIds.length) return new Map<string, string[]>();
  const rows = chunkIds(problemIds).flatMap((chunk) =>
    db.select().from(sqliteProblemTopics).where(inArray(sqliteProblemTopics.problemId, chunk)).all(),
  );
  return groupStringRows(
    rows,
    (row) => row.problemId,
    (row) => row.topic,
  );
}

function sqliteProblemTagsForProblem(db: SqliteDatabase, problemId: string) {
  return groupStringRows(
    db.select().from(sqliteProblemTags).where(eq(sqliteProblemTags.problemId, problemId)).all(),
    (row) => row.problemId,
    (row) => row.tag,
  );
}

function sqliteProblemTopicsForProblem(db: SqliteDatabase, problemId: string) {
  return groupStringRows(
    db.select().from(sqliteProblemTopics).where(eq(sqliteProblemTopics.problemId, problemId)).all(),
    (row) => row.problemId,
    (row) => row.topic,
  );
}

function groupStringRows<T>(rows: readonly T[], getKey: (row: T) => string, getValue: (row: T) => string) {
  const map = new Map<string, string[]>();
  for (const row of rows) {
    const key = getKey(row);
    const list = map.get(key);
    if (list) list.push(getValue(row));
    else map.set(key, [getValue(row)]);
  }
  return map;
}

function clampNumber(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

export function problemMediaFromRawPayload(rawPayload: unknown): ProblemSummary["media"] {
  const root =
    rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload)
      ? (rawPayload as Record<string, unknown>)
      : undefined;
  const metadata =
    root?.metadata && typeof root.metadata === "object" && !Array.isArray(root.metadata)
      ? (root.metadata as Record<string, unknown>)
      : undefined;
  const candidates = [root?.media, root?.sourceMedia, metadata?.sourceMedia];

  for (const candidate of candidates) {
    const media = normalizeProblemMedia(candidate);
    if (media.length) return media;
  }

  return [];
}

function normalizeProblemMedia(value: unknown): ProblemSummary["media"] {
  const items = Array.isArray(value) ? value : [];
  return items.map(normalizeProblemMediaItem).filter((item): item is ProblemSummary["media"][number] => Boolean(item));
}

function normalizeProblemMediaItem(value: unknown): ProblemSummary["media"][number] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  if (item.kind !== "image") return undefined;
  const path = stringifyMediaText(item.path);
  const url = stringifyMediaText(item.url);
  if (!path && !url) return undefined;
  return {
    kind: "image",
    path,
    url,
    r2Key: stringifyMediaText(item.r2Key),
    r2Url: stringifyMediaText(item.r2Url),
    trackingUrl: stringifyMediaText(item.trackingUrl),
    sha256: stringifyMediaText(item.sha256),
    byteSize: normalizeMediaNumber(item.byteSize),
    contentType: stringifyMediaText(item.contentType),
    width: normalizeMediaNumber(item.width),
    height: normalizeMediaNumber(item.height),
    alt: stringifyMediaText(item.alt),
  };
}

function stringifyMediaText(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeMediaNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
