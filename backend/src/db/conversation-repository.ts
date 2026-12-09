import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import type {
  DesktopConversationDetail,
  DesktopConversationMessage,
  DesktopConversationStoredMessage,
  DesktopConversationSummary,
  UpsertDesktopConversationMessageInput,
} from "@geochat-ai/app/desktop-contracts";
import { createStructuredLogger } from "@geochat-ai/app/structured-logger";
import type { GeoChatDatabaseRuntimeConfig } from "./runtime";
import type { createDatabase } from "./client";
import {
  agentErrorEvents as sqliteAgentErrorEvents,
  agentRunLedgers as sqliteAgentRunLedgers,
  conversationBlackboardEntries as sqliteConversationBlackboardEntries,
  conversationMessages as sqliteConversationMessages,
  conversations as sqliteConversations,
  problemAttempts as sqliteProblemAttempts,
} from "./schema";

const logger = createStructuredLogger("db.conversation-repository");

type SqliteDatabase = ReturnType<typeof createDatabase>;
type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
type SqliteExecutor = SqliteDatabase | SqliteTransaction;
type ConversationRow = typeof sqliteConversations.$inferSelect;
type ConversationMessageRow = typeof sqliteConversationMessages.$inferSelect;

export type ConversationDataScope = {
  ownerUserId?: string | null;
};

export class ConversationOwnershipError extends Error {
  constructor() {
    super("Conversation belongs to another data scope.");
    this.name = "ConversationOwnershipError";
  }
}

export class MessageIdConflictError extends Error {
  constructor() {
    super("Conversation message id already belongs to another conversation.");
    this.name = "MessageIdConflictError";
  }
}

export class ConversationRunActiveError extends Error {
  constructor() {
    super("Conversation has an active agent run.");
    this.name = "ConversationRunActiveError";
  }
}

export type ConversationRepository = {
  listConversations(scope?: ConversationDataScope): Promise<DesktopConversationSummary[]>;
  getConversationDetail(
    conversationId: string,
    scope?: ConversationDataScope,
  ): Promise<DesktopConversationDetail | undefined>;
  getConversationOwnerUserId(conversationId: string): Promise<string | null | undefined>;
  getConversationOwnersByIds(conversationIds: readonly string[]): Promise<Map<string, string | null>>;
  findMessageById(
    messageId: string,
    scope?: ConversationDataScope,
  ): Promise<DesktopConversationStoredMessage | undefined>;
  upsertConversationMessage(
    input: UpsertDesktopConversationMessageInput,
    scope?: ConversationDataScope,
  ): Promise<DesktopConversationDetail>;
  deleteConversation(conversationId: string, scope?: ConversationDataScope): Promise<void>;
};

export function createConversationRepository(
  config: GeoChatDatabaseRuntimeConfig,
  sqliteDb: SqliteDatabase,
): ConversationRepository {
  void config;
  return createSqliteConversationRepository(sqliteDb);
}

function createSqliteConversationRepository(db: SqliteDatabase): ConversationRepository {
  return {
    async listConversations(scope) {
      return db
        .select()
        .from(sqliteConversations)
        .where(sqliteOwnerCondition(scope))
        .orderBy(desc(sqliteConversations.updatedAt))
        .limit(80)
        .all()
        .map(conversationSummaryFromRow);
    },
    async getConversationDetail(conversationId, scope) {
      return getSqliteConversationDetail(db, conversationId, scope);
    },
    async getConversationOwnerUserId(conversationId) {
      return db
        .select({ ownerUserId: sqliteConversations.ownerUserId })
        .from(sqliteConversations)
        .where(eq(sqliteConversations.id, conversationId))
        .get()?.ownerUserId;
    },
    async getConversationOwnersByIds(conversationIds) {
      const owners = new Map<string, string | null>();
      const uniqueIds = [...new Set(conversationIds.filter(Boolean))];
      for (let index = 0; index < uniqueIds.length; index += 500) {
        const chunk = uniqueIds.slice(index, index + 500);
        const rows = db
          .select({ id: sqliteConversations.id, ownerUserId: sqliteConversations.ownerUserId })
          .from(sqliteConversations)
          .where(inArray(sqliteConversations.id, chunk))
          .all();
        for (const row of rows) owners.set(row.id, row.ownerUserId);
      }
      return owners;
    },
    async findMessageById(messageId, scope) {
      const row = db
        .select()
        .from(sqliteConversationMessages)
        .where(eq(sqliteConversationMessages.id, messageId))
        .get();
      if (row && !sqliteConversationOwnedByScope(db, row.conversationId, scope)) return undefined;
      return row ? conversationMessageFromRow(row) : undefined;
    },
    async upsertConversationMessage(input, scope) {
      const createdAt = parseConversationDateOrNow(input.message.createdAt);
      const now = new Date();
      const ownerUserId = scopeOwnerUserId(scope);
      return db.transaction((tx) => {
        const existing = tx
          .select()
          .from(sqliteConversations)
          .where(eq(sqliteConversations.id, input.conversationId))
          .get();
        if (existing && existing.ownerUserId !== ownerUserId) {
          throw new ConversationOwnershipError();
        }

        const existingMessage = tx
          .select({
            id: sqliteConversationMessages.id,
            conversationId: sqliteConversationMessages.conversationId,
          })
          .from(sqliteConversationMessages)
          .where(eq(sqliteConversationMessages.id, input.message.id))
          .get();
        if (existingMessage && existingMessage.conversationId !== input.conversationId) {
          throw new MessageIdConflictError();
        }

        tx.insert(sqliteConversations)
          .values({
            id: input.conversationId,
            model: input.model ?? existing?.model ?? null,
            title: existing?.title ?? conversationTitle(input.message.content),
            summary: existing?.summary ?? conversationSummary(input.message.content),
            ownerUserId,
            messageCount: existing?.messageCount ?? 0,
            createdAt: existing?.createdAt ?? createdAt,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: sqliteConversations.id,
            set: {
              updatedAt: now,
              ...(input.model ? { model: input.model } : {}),
            },
          })
          .run();

        if (existingMessage) {
          tx.update(sqliteConversationMessages)
            .set({
              role: input.message.role,
              content: input.message.content,
              createdAt,
              payload: JSON.stringify(input.message.payload),
            })
            .where(
              and(
                eq(sqliteConversationMessages.id, input.message.id),
                eq(sqliteConversationMessages.conversationId, input.conversationId),
              ),
            )
            .run();
        } else {
          tx.insert(sqliteConversationMessages)
            .values({
              id: input.message.id,
              conversationId: input.conversationId,
              role: input.message.role,
              content: input.message.content,
              createdAt,
              payload: JSON.stringify(input.message.payload),
            })
            .run();
        }

        refreshSqliteConversationSummary(tx, input.conversationId);
        const detail = getSqliteConversationDetail(tx, input.conversationId, scope);
        if (!detail) throw new Error("Conversation was not persisted.");
        return detail;
      });
    },
    async deleteConversation(conversationId, scope) {
      if (!sqliteConversationOwnedByScope(db, conversationId, scope)) return;
      db.transaction((tx) => {
        const hasActiveRun = Boolean(
          tx
            .select({ runId: sqliteAgentRunLedgers.runId })
            .from(sqliteAgentRunLedgers)
            .where(
              and(
                eq(sqliteAgentRunLedgers.conversationId, conversationId),
                eq(sqliteAgentRunLedgers.status, "running"),
              ),
            )
            .get(),
        );
        if (hasActiveRun) throw new ConversationRunActiveError();

        const runIds = tx
          .select({ runId: sqliteAgentRunLedgers.runId })
          .from(sqliteAgentRunLedgers)
          .where(eq(sqliteAgentRunLedgers.conversationId, conversationId))
          .all()
          .map((row) => row.runId);
        if (runIds.length) {
          tx.delete(sqliteAgentErrorEvents).where(inArray(sqliteAgentErrorEvents.runId, runIds)).run();
          tx.delete(sqliteAgentRunLedgers).where(inArray(sqliteAgentRunLedgers.runId, runIds)).run();
        }
        tx.delete(sqliteProblemAttempts).where(eq(sqliteProblemAttempts.conversationId, conversationId)).run();
        tx.delete(sqliteConversationBlackboardEntries)
          .where(eq(sqliteConversationBlackboardEntries.conversationId, conversationId))
          .run();
        tx.delete(sqliteConversationMessages)
          .where(eq(sqliteConversationMessages.conversationId, conversationId))
          .run();
        tx.delete(sqliteConversations).where(eq(sqliteConversations.id, conversationId)).run();
      });
    },
  };
}

function getSqliteConversationDetail(
  db: SqliteExecutor,
  conversationId: string,
  scope?: ConversationDataScope,
): DesktopConversationDetail | undefined {
  const row = db
    .select()
    .from(sqliteConversations)
    .where(and(eq(sqliteConversations.id, conversationId), sqliteOwnerCondition(scope)))
    .get();
  if (!row) return undefined;
  return {
    ...conversationSummaryFromRow(row),
    messages: db
      .select()
      .from(sqliteConversationMessages)
      .where(eq(sqliteConversationMessages.conversationId, conversationId))
      .orderBy(asc(sqliteConversationMessages.createdAt))
      .all()
      .map(conversationMessageFromRow),
  };
}

function scopeOwnerUserId(scope?: ConversationDataScope) {
  return scope?.ownerUserId ?? null;
}

function sqliteOwnerCondition(scope?: ConversationDataScope) {
  const ownerUserId = scopeOwnerUserId(scope);
  return ownerUserId ? eq(sqliteConversations.ownerUserId, ownerUserId) : isNull(sqliteConversations.ownerUserId);
}

function sqliteConversationOwnedByScope(db: SqliteDatabase, conversationId: string, scope?: ConversationDataScope) {
  return Boolean(
    db
      .select({ id: sqliteConversations.id })
      .from(sqliteConversations)
      .where(and(eq(sqliteConversations.id, conversationId), sqliteOwnerCondition(scope)))
      .get(),
  );
}

function refreshSqliteConversationSummary(db: SqliteExecutor, conversationId: string) {
  const rows = db
    .select()
    .from(sqliteConversationMessages)
    .where(eq(sqliteConversationMessages.conversationId, conversationId))
    .orderBy(asc(sqliteConversationMessages.createdAt))
    .all();
  if (!rows.length) return;
  const firstUser = rows.find((row) => row.role === "user") ?? rows[0];
  const latest = rows[rows.length - 1];
  db.update(sqliteConversations)
    .set({
      title: conversationTitle(firstUser.content),
      summary: conversationSummary(latest.content),
      messageCount: rows.length,
      updatedAt: latest.createdAt,
    })
    .where(eq(sqliteConversations.id, conversationId))
    .run();
}

function conversationSummaryFromRow(row: ConversationRow): DesktopConversationSummary {
  return {
    id: row.id,
    model: row.model,
    title: row.title,
    summary: row.summary,
    messageCount: row.messageCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function conversationMessageFromRow(row: ConversationMessageRow): DesktopConversationStoredMessage {
  const payload = parseConversationJsonPayload(row);
  return {
    id: row.id,
    conversationId: row.conversationId,
    role: row.role,
    content: row.content,
    createdAt: row.createdAt.toISOString(),
    ...payload,
  };
}

function parseConversationJsonPayload(
  row: ConversationMessageRow,
):
  | { payload: DesktopConversationMessage["payload"] }
  | { payload: null; decodeFailure: { code: "conversation_payload_json_invalid" } } {
  if (typeof row.payload !== "string") return { payload: row.payload as DesktopConversationMessage["payload"] };
  try {
    return { payload: JSON.parse(row.payload) as DesktopConversationMessage["payload"] };
  } catch (caughtError) {
    logger.warn("message_payload_parse_failed", "CONVERSATION_PAYLOAD_JSON_INVALID", {
      error: caughtError,
      messageId: row.id,
      conversationId: row.conversationId,
    });
    return {
      payload: null,
      decodeFailure: { code: "conversation_payload_json_invalid" },
    };
  }
}

function parseConversationDateOrNow(value: string) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp) : new Date();
}

function conversationTitle(content: string) {
  const normalized = normalizeConversationText(content);
  return normalized ? truncateConversationText(normalized, 34) : "新的数学探索";
}

function conversationSummary(content: string) {
  const normalized = normalizeConversationText(content);
  return normalized ? truncateConversationText(normalized, 64) : "暂无内容";
}

function normalizeConversationText(content: string) {
  return content.replace(/\s+/g, " ").trim();
}

function truncateConversationText(value: string, maxLength: number) {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}
