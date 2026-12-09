import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isAgentRunLedgerRecord, reviewAgentRunLedger, type AgentRunReviewReport } from "@geochat-ai/app";
import * as z from "zod/v4";
import { clampLimit, type DesktopDebugMcpConfig } from "../config";
import { redactionContext, redactRow } from "../redaction";
import { toolResult } from "../result";
import { all, get, withReadonlyDatabase, type SqliteBinding } from "../sqlite";
import {
  appendEquals,
  extractLedgerToolsFromRow,
  idSchema,
  includeFullContentSchema,
  includeSensitiveSchema,
  isTerminalAgentRunStatus,
  limitSchema,
  maybeRedact,
  sleep,
  summarizeLedgerToolStatus,
  tableExists,
} from "./shared";

export type ConversationRunState = {
  runId: string;
  status: string;
  startedAt: number;
  completedAt: number | null;
};

export function registerRunReviewTools(server: McpServer, { config }: { config: DesktopDebugMcpConfig }) {
  server.registerTool(
    "list_recent_conversations",
    {
      title: "List recent desktop conversations",
      description:
        "列出最近桌面会话，只返回摘要、消息数、最近 Agent run 状态和错误数量。用于选择要复盘的 conversationId。",
      inputSchema: {
        limit: limitSchema,
        ownerUserId: z.string().min(1).max(180).optional(),
        includeSensitive: includeSensitiveSchema,
      },
    },
    async ({ limit, ownerUserId, includeSensitive }) => {
      const redact = redactionContext(config, { includeSensitive });
      return toolResult(
        withReadonlyDatabase(config, (db) => {
          const where = ownerUserId ? "where c.owner_user_id = ?" : "";
          const params = ownerUserId ? [ownerUserId, clampLimit(limit, config, 30)] : [clampLimit(limit, config, 30)];
          const conversations = all(
            db,
            `
            select
              c.id,
              c.title,
              c.summary,
              c.owner_user_id,
              c.message_count,
              c.created_at,
              c.updated_at,
              (
                select l.run_id
                from agent_run_ledgers l
                where l.conversation_id = c.id
                order by l.started_at desc
                limit 1
              ) as latest_run_id,
              (
                select l.status
                from agent_run_ledgers l
                where l.conversation_id = c.id
                order by l.started_at desc
                limit 1
              ) as latest_run_status,
              (
                select count(*)
                from agent_error_events e
                where e.conversation_id = c.id
              ) as error_count
            from conversations c
            ${where}
            order by c.updated_at desc
            limit ?
          `,
            params,
          ).map((row) => redactRow(row, redact));

          return { ok: true, conversations };
        }),
      );
    },
  );

  server.registerTool(
    "get_conversation_debug_bundle",
    {
      title: "Get desktop conversation debug bundle",
      description:
        "读取一个会话的完整调试包：会话元数据、消息、黑板、Agent ledger（含内嵌工具调用记录）和错误事件。默认截断长内容并脱敏。",
      inputSchema: {
        conversationId: idSchema,
        messageLimit: limitSchema,
        includeFullContent: includeFullContentSchema,
        includeSensitive: includeSensitiveSchema,
      },
    },
    async ({ conversationId, messageLimit, includeFullContent, includeSensitive }) => {
      const redact = redactionContext(config, { includeFullContent, includeSensitive });
      return toolResult(
        withReadonlyDatabase(config, (db) => ({
          ok: true,
          conversation: maybeRedact(get(db, "select * from conversations where id = ?", [conversationId]), redact),
          messages: all(
            db,
            `
            select id, conversation_id, role, content, created_at, payload
            from conversation_messages
            where conversation_id = ?
            order by created_at asc
            limit ?
          `,
            [conversationId, clampLimit(messageLimit, config, 120)],
          ).map((row) => redactRow(row, redact)),
          blackboard: all(
            db,
            `
            select *
            from conversation_blackboard_entries
            where conversation_id = ?
            order by status asc, category asc, updated_at desc
          `,
            [conversationId],
          ).map((row) => redactRow(row, redact)),
          runs: all(
            db,
            `
            select *
            from agent_run_ledgers
            where conversation_id = ?
            order by started_at desc
            limit 30
          `,
            [conversationId],
          ).map((row) => redactRow(row, redact)),
          errors: all(
            db,
            `
            select *
            from agent_error_events
            where conversation_id = ?
            order by created_at desc
            limit 300
          `,
            [conversationId],
          ).map((row) => redactRow(row, redact)),
        })),
      );
    },
  );

  server.registerTool(
    "list_failed_agent_runs",
    {
      title: "List failed desktop agent runs",
      description:
        "列出失败/取消的桌面 Agent run，支持按 provider、工具名和开始时间过滤。用于定位工具预算、模型协议、画板构造等失败。",
      inputSchema: {
        limit: limitSchema,
        modelProvider: z.string().min(1).max(120).optional(),
        toolName: z.string().min(1).max(180).optional(),
        sinceIso: z.string().datetime().optional(),
        includeSensitive: includeSensitiveSchema,
      },
    },
    async ({ limit, modelProvider, toolName, sinceIso, includeSensitive }) => {
      const redact = redactionContext(config, { includeSensitive });
      return toolResult(
        withReadonlyDatabase(config, (db) => {
          const where = ["l.status in ('failed', 'cancelled')"];
          const params: SqliteBinding[] = [];
          if (modelProvider) {
            where.push("l.model_provider = ?");
            params.push(modelProvider);
          }
          if (sinceIso) {
            where.push("l.started_at >= ?");
            params.push(Date.parse(sinceIso));
          }
          if (toolName) {
            where.push(`(
            exists (
              select 1
              from json_each(
                case
                  when json_valid(l.payload) and json_type(l.payload, '$.tools') = 'array'
                    then json_extract(l.payload, '$.tools')
                  else '[]'
                end
              ) t
              where t.type = 'object' and json_extract(t.value, '$.toolName') = ?
            )
            or exists (
              select 1
              from agent_error_events e
              where e.run_id = l.run_id and e.tool_name = ?
            )
          )`);
            params.push(toolName, toolName);
          }
          params.push(clampLimit(limit, config, 50));

          const runs = all(
            db,
            `
            select
              l.run_id,
              l.conversation_id,
              l.status,
              case when json_valid(l.payload) then coalesce(json_extract(l.payload, '$.mode'), 'ai-sdk') else 'ai-sdk' end as mode,
              l.model_provider,
              l.model_id,
              l.started_at,
              l.completed_at,
              c.title as conversation_title,
              (
                select count(*)
                from agent_error_events e
                where e.run_id = l.run_id
              ) as error_count,
              (
                select e.code
                from agent_error_events e
                where e.run_id = l.run_id
                order by e.created_at desc
                limit 1
              ) as latest_error_code,
              (
                select e.message
                from agent_error_events e
                where e.run_id = l.run_id
                order by e.created_at desc
                limit 1
              ) as latest_error_message
            from agent_run_ledgers l
            left join conversations c on c.id = l.conversation_id
            where ${where.join(" and ")}
            order by l.started_at desc
            limit ?
          `,
            params,
          ).map((row) => redactRow(row, redact));

          return { ok: true, runs };
        }),
      );
    },
  );

  server.registerTool(
    "get_agent_run_debug_bundle",
    {
      title: "Get desktop agent run debug bundle",
      description:
        "读取单个 runId 的完整编排调试包：ledger、确定性复盘、关联会话、黑板、工具调用记录和错误事件。适合定位一轮失败的具体约束。",
      inputSchema: {
        runId: idSchema,
        includeFullContent: includeFullContentSchema,
        includeSensitive: includeSensitiveSchema,
      },
    },
    async ({ runId, includeFullContent, includeSensitive }) => {
      const redact = redactionContext(config, { includeFullContent, includeSensitive });
      return toolResult(
        withReadonlyDatabase(config, (db) => {
          const run = get(db, "select * from agent_run_ledgers where run_id = ?", [runId]);
          const review = agentRunReviewFromLedgerRow(run);
          const conversationId = typeof run?.conversation_id === "string" ? run.conversation_id : "";
          return {
            ok: true,
            run: maybeRedact(run, redact),
            review: review.ok ? review.report : null,
            reviewUnavailable: review.ok ? null : review.reason,
            conversation: conversationId
              ? maybeRedact(get(db, "select * from conversations where id = ?", [conversationId]), redact)
              : null,
            blackboard: conversationId
              ? all(
                  db,
                  `
                select *
                from conversation_blackboard_entries
                where conversation_id = ?
                order by status asc, category asc, updated_at desc
              `,
                  [conversationId],
                ).map((row) => redactRow(row, redact))
              : [],
            tools: extractLedgerToolsFromRow(run).map((tool) => redactRow(tool, redact)),
            errors: all(
              db,
              `
              select *
              from agent_error_events
              where run_id = ?
              order by created_at asc
            `,
              [runId],
            ).map((row) => redactRow(row, redact)),
          };
        }),
      );
    },
  );

  server.registerTool(
    "search_agent_errors",
    {
      title: "Search desktop agent errors",
      description:
        "搜索持久化的 Agent 错误事件，可按 run、conversation、source、code、severity、toolName 和消息片段过滤。默认脱敏并截断长 payload。",
      inputSchema: {
        limit: limitSchema,
        runId: idSchema.optional(),
        conversationId: idSchema.optional(),
        source: z.enum(["run", "tool"]).optional(),
        code: z.string().min(1).max(160).optional(),
        severity: z.enum(["warning", "error"]).optional(),
        toolName: z.string().min(1).max(180).optional(),
        messageContains: z.string().min(1).max(300).optional(),
        includeSensitive: includeSensitiveSchema,
      },
    },
    async ({ limit, runId, conversationId, source, code, severity, toolName, messageContains, includeSensitive }) => {
      const redact = redactionContext(config, { includeSensitive });
      return toolResult(
        withReadonlyDatabase(config, (db) => {
          const where: string[] = [];
          const params: SqliteBinding[] = [];
          appendEquals(where, params, "run_id", runId);
          appendEquals(where, params, "conversation_id", conversationId);
          appendEquals(where, params, "source", source);
          appendEquals(where, params, "code", code);
          appendEquals(where, params, "severity", severity);
          appendEquals(where, params, "tool_name", toolName);
          if (messageContains) {
            where.push("message like ?");
            params.push(`%${messageContains}%`);
          }
          params.push(clampLimit(limit, config, 80));
          const errors = all(
            db,
            `
            select *
            from agent_error_events
            ${where.length ? `where ${where.join(" and ")}` : ""}
            order by created_at desc
            limit ?
          `,
            params,
          ).map((row) => redactRow(row, redact));
          return { ok: true, errors };
        }),
      );
    },
  );
}

export async function waitForConversationRun(
  config: DesktopDebugMcpConfig,
  conversationId: string,
  notBeforeMs: number,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<{ run: ConversationRunState | null; timedOut: boolean }> {
  const startedAt = Date.now();
  let latest: ConversationRunState | null = null;
  while (Date.now() - startedAt < timeoutMs) {
    latest = readConversationRunState(config, conversationId, notBeforeMs);
    if (latest && isTerminalAgentRunStatus(latest.status)) {
      return { run: latest, timedOut: false };
    }
    await sleep(Math.min(pollIntervalMs, Math.max(1, timeoutMs - (Date.now() - startedAt))));
  }
  latest = readConversationRunState(config, conversationId, notBeforeMs) ?? latest;
  return {
    run: latest,
    timedOut: !latest || !isTerminalAgentRunStatus(latest.status),
  };
}

function readConversationRunState(
  config: DesktopDebugMcpConfig,
  conversationId: string,
  notBeforeMs: number,
): ConversationRunState | null {
  return withReadonlyDatabase(config, (db) => {
    if (!tableExists(db, "agent_run_ledgers")) return null;
    const row = get(
      db,
      `
        select run_id, status, started_at, completed_at
        from agent_run_ledgers
        where conversation_id = ? and started_at >= ?
        order by started_at desc
        limit 1
      `,
      [conversationId, notBeforeMs],
    );
    if (typeof row?.run_id !== "string" || typeof row.status !== "string" || typeof row.started_at !== "number")
      return null;
    return {
      runId: row.run_id,
      status: row.status,
      startedAt: row.started_at,
      completedAt: typeof row.completed_at === "number" ? row.completed_at : null,
    };
  });
}

export function readLatestRunSummaryForConversation(
  config: DesktopDebugMcpConfig,
  conversationId: string,
  redact: ReturnType<typeof redactionContext>,
) {
  return withReadonlyDatabase(config, (db) => {
    if (!tableExists(db, "agent_run_ledgers")) {
      return {
        conversationId,
        run: null,
        review: null,
        reviewUnavailable: "agent_run_ledgers table does not exist.",
        errors: [],
        toolStatus: [],
      };
    }
    const run = get(
      db,
      `
        select *
        from agent_run_ledgers
        where conversation_id = ?
        order by started_at desc
        limit 1
      `,
      [conversationId],
    );
    const runId = typeof run?.run_id === "string" ? run.run_id : null;
    const review = agentRunReviewFromLedgerRow(run);
    return {
      conversationId,
      run: maybeRedact(run, redact),
      review: review.ok ? review.report : null,
      reviewUnavailable: review.ok ? null : review.reason,
      errors:
        runId && tableExists(db, "agent_error_events")
          ? all(
              db,
              `
            select code, severity, source, tool_name, message, created_at
            from agent_error_events
            where run_id = ?
            order by created_at desc
            limit 20
          `,
              [runId],
            ).map((row) => redactRow(row, redact))
          : [],
      toolStatus: summarizeLedgerToolStatus(run),
    };
  });
}

export function agentRunReviewFromLedgerRow(
  row: unknown,
): { ok: true; report: AgentRunReviewReport } | { ok: false; reason: string } {
  if (!row || typeof row !== "object") {
    return { ok: false, reason: "Agent run ledger row was not found." };
  }
  const payload = (row as Record<string, unknown>).payload;
  if (typeof payload !== "string") {
    return { ok: false, reason: "Agent run ledger payload is unavailable." };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return { ok: false, reason: "Agent run ledger payload is not valid JSON." };
  }

  if (!isAgentRunLedgerRecord(parsed)) {
    return { ok: false, reason: "Agent run ledger payload does not match the current AgentRunLedgerRecord schema." };
  }
  return { ok: true, report: reviewAgentRunLedger(parsed) };
}
