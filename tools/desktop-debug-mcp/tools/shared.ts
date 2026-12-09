import * as z from "zod/v4";
import type { DesktopDebugMcpConfig } from "../config";
import type { DesktopDebugActionQueue } from "../debug-actions";
import { redactionContext, redactRow } from "../redaction";
import { all, get, quoteIdentifier, type SqliteBinding } from "../sqlite";

export type RegisterOptions = {
  config: DesktopDebugMcpConfig;
  actions: DesktopDebugActionQueue;
};

export const idSchema = z.string().min(1).max(180);
export const limitSchema = z.number().int().positive().max(1_000).optional();
export const includeSensitiveSchema = z.boolean().optional();
export const includeFullContentSchema = z.boolean().optional();
export const problemQuestionTypeSchema = z.enum(["mcq", "fill_blank", "open_ended", "curated"]).optional();
export const problemDifficultySchema = z.enum(["easy", "medium", "hard"]).optional();
export const problemTaskTypeSchema = z
  .enum(["draw", "solve", "explain", "construct", "diagnose", "revise", "mixed", "animation"])
  .optional();

export const knownTables = [
  "conversations",
  "geogebra_documents",
  "conversation_messages",
  "conversation_blackboard_entries",
  "agent_run_ledgers",
  "agent_error_events",
  "problem_sources",
  "problems",
  "problem_tags",
  "problem_topics",
  "problem_sets",
  "problem_set_items",
  "problem_attempts",
  "benchmark_runs",
  "benchmark_case_results",
  "unified_problem_sources",
  "unified_problem_records",
] as const;

export function safetySummary(config: DesktopDebugMcpConfig) {
  return {
    sqliteMode: "readonly",
    databaseWrites: false,
    desktopControlActions: "message/canvas action queue; renderer executes only while MCP switch is enabled",
    arbitrarySql: "SELECT/readonly PRAGMA only",
    sensitiveOutput: config.includeSensitiveByDefault ? "opt-in per tool" : "disabled",
  };
}

export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForDesktopDebugAction(
  actions: DesktopDebugActionQueue,
  actionId: string,
  timeoutMs: number,
  pollIntervalMs: number,
) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const action = actions.list(200).find((item) => item.id === actionId);
    if (!action) throw new Error(`Desktop debug action was not found: ${actionId}`);
    if (action.status === "succeeded" || action.status === "failed") return action;
    await sleep(pollIntervalMs);
  }
  const action = actions.list(200).find((item) => item.id === actionId);
  if (!action) throw new Error(`Desktop debug action was not found: ${actionId}`);
  return action;
}

type DesktopRendererStatus = {
  geogebra?: { ready?: boolean };
  running?: boolean;
};

export async function waitForDesktopRendererReady(
  actions: DesktopDebugActionQueue,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<
  | { ready: true; action: Awaited<ReturnType<typeof waitForDesktopDebugAction>> }
  | { ready: false; message: string; action: Awaited<ReturnType<typeof waitForDesktopDebugAction>> | null }
> {
  const startedAt = Date.now();
  let latest: Awaited<ReturnType<typeof waitForDesktopDebugAction>> | null = null;
  while (Date.now() - startedAt < timeoutMs) {
    const statusAction = actions.enqueue({ type: "get_ui_status" });
    const remaining = Math.max(1, timeoutMs - (Date.now() - startedAt));
    latest = await waitForDesktopDebugAction(
      actions,
      statusAction.id,
      Math.min(remaining, 10_000),
      Math.min(pollIntervalMs, remaining),
    );
    if (latest.status === "succeeded") {
      const status = latest.result as DesktopRendererStatus | undefined;
      if (status?.geogebra?.ready === true && status.running !== true) {
        return { ready: true, action: latest };
      }
    }
    const sleepMs = Math.min(pollIntervalMs, Math.max(0, timeoutMs - (Date.now() - startedAt)));
    if (sleepMs > 0) await sleep(sleepMs);
  }
  return {
    ready: false,
    message:
      latest?.status === "failed"
        ? (latest.error ?? "Desktop renderer readiness check failed.")
        : "The desktop renderer did not report a ready GeoGebra canvas before timeout.",
    action: latest,
  };
}

export function resultConversationId(result: unknown) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const value = (result as Record<string, unknown>).conversationId;
  return typeof value === "string" && value.trim() ? value : null;
}

export function desktopSubmissionEvidence(actionId: string, result: unknown) {
  if (!result || typeof result !== "object") return null;
  const value = result as { debugActionId?: unknown; submittedAt?: unknown };
  if (value.debugActionId !== actionId || typeof value.submittedAt !== "string") return null;
  const submittedAtMs = Date.parse(value.submittedAt);
  if (!Number.isFinite(submittedAtMs)) return null;
  return { debugActionId: actionId, submittedAt: value.submittedAt, submittedAtMs };
}

export function isTerminalAgentRunStatus(status: string) {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

export function readTableCounts(db: Parameters<typeof all>[0]) {
  const existing = new Set(
    all(db, "select name from sqlite_master where type = 'table'")
      .map((row) => row.name)
      .filter((name): name is string => typeof name === "string"),
  );
  return knownTables.map((table) => ({
    table,
    exists: existing.has(table),
    count: existing.has(table) ? countTable(db, table) : null,
  }));
}

export function countTable(db: Parameters<typeof all>[0], table: string) {
  const row = get(db, `select count(*) as count from ${quoteIdentifier(table)}`);
  return Number(row?.count ?? 0);
}

export function countKnownTable(db: Parameters<typeof all>[0], table: string) {
  return tableExists(db, table) ? countTable(db, table) : 0;
}

export function readGroupedCount(db: Parameters<typeof all>[0], table: string, column: string) {
  if (!tableExists(db, table)) return [];
  return all(
    db,
    `
      select ${quoteIdentifier(column)} as value, count(*) as count
      from ${quoteIdentifier(table)}
      group by ${quoteIdentifier(column)}
      order by count desc, ${quoteIdentifier(column)} asc
    `,
  );
}

export function tableExists(db: Parameters<typeof all>[0], table: string) {
  return Boolean(get(db, "select 1 as present from sqlite_master where type = 'table' and name = ?", [table]));
}

export function appendEquals(
  where: string[],
  params: SqliteBinding[],
  column: string,
  value: SqliteBinding | undefined,
) {
  if (value === undefined || value === null || value === "") return;
  where.push(`${quoteIdentifier(column)} = ?`);
  params.push(value);
}

export function maybeRedact<T>(row: T | undefined, redact: ReturnType<typeof redactionContext>) {
  return row ? redactRow(row, redact) : null;
}

export type LedgerToolSummary = {
  tool_name: string;
  status: string;
  count: number;
};

export function extractLedgerToolsFromRow(row: unknown): Array<Record<string, unknown>> {
  if (!row || typeof row !== "object") return [];
  const payload = (row as Record<string, unknown>).payload;
  let parsed: unknown = payload;
  if (typeof payload === "string") {
    try {
      parsed = JSON.parse(payload);
    } catch {
      return [];
    }
  }
  if (!parsed || typeof parsed !== "object") return [];
  const tools = (parsed as Record<string, unknown>).tools;
  if (!Array.isArray(tools)) return [];
  return tools.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object");
}

export function summarizeLedgerToolStatus(row: unknown): LedgerToolSummary[] {
  const counts = new Map<string, LedgerToolSummary>();
  for (const tool of extractLedgerToolsFromRow(row)) {
    const toolName = typeof tool.toolName === "string" ? tool.toolName : "";
    const status = typeof tool.status === "string" ? tool.status : "unknown";
    if (!toolName) continue;
    const key = `${toolName}\0${status}`;
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, { tool_name: toolName, status, count: 1 });
    }
  }
  return [...counts.values()].sort(
    (left, right) => left.tool_name.localeCompare(right.tool_name) || left.status.localeCompare(right.status),
  );
}
