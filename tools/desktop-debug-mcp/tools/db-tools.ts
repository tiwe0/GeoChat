import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { clampLimit, type DesktopDebugMcpConfig } from "../config";
import { redactionContext, redactRow } from "../redaction";
import { blockedResult, toolResult } from "../result";
import { all, databaseFileInfo, ensureSafeReadOnlySql, withReadonlyDatabase } from "../sqlite";
import {
  countKnownTable,
  includeFullContentSchema,
  includeSensitiveSchema,
  limitSchema,
  readGroupedCount,
  readTableCounts,
  safetySummary,
  tableExists,
} from "./shared";

export function registerDbTools(server: McpServer, { config }: { config: DesktopDebugMcpConfig }) {
  server.registerTool(
    "get_sqlite_overview",
    {
      title: "Get GeoChat Desktop SQLite overview",
      description:
        "读取桌面 SQLite 的只读概览：核心表计数、Agent run 状态、近期错误、画板文档和题库规模。适合先判断本地数据是否完整。",
      inputSchema: {
        includeSensitive: includeSensitiveSchema,
      },
    },
    async ({ includeSensitive }) => {
      const file = databaseFileInfo(config);
      if (!file.exists) {
        return blockedResult("SQLite database file does not exist.", { database: file, safety: safetySummary(config) });
      }

      const redact = redactionContext(config, { includeSensitive });
      return toolResult(
        withReadonlyDatabase(config, (db) => {
          const tableCounts = readTableCounts(db);
          return {
            ok: true,
            database: file,
            safety: safetySummary(config),
            tableCounts,
            runStatus: readGroupedCount(db, "agent_run_ledgers", "status"),
            recentErrors: tableExists(db, "agent_error_events")
              ? all(
                  db,
                  `
                select code, severity, source, tool_name, count(*) as count, max(created_at) as latest_at
                from agent_error_events
                group by code, severity, source, tool_name
                order by latest_at desc
                limit 30
              `,
                ).map((row) => redactRow(row, redact))
              : [],
            geogebraDocuments: countKnownTable(db, "geogebra_documents"),
            problemBank: {
              sources: countKnownTable(db, "problem_sources"),
              problems: countKnownTable(db, "problems"),
              sets: countKnownTable(db, "problem_sets"),
              attempts: countKnownTable(db, "problem_attempts"),
              unifiedSources: countKnownTable(db, "unified_problem_sources"),
              unifiedRecords: countKnownTable(db, "unified_problem_records"),
            },
          };
        }),
      );
    },
  );

  server.registerTool(
    "safe_sqlite_select",
    {
      title: "Run read-only SQLite SELECT",
      description:
        "执行受限的只读 SQLite 查询，仅允许单条 SELECT 或只读 PRAGMA，拒绝分号和 mutation 关键词。结果会按 limit 截断并脱敏。",
      inputSchema: {
        sql: z.string().min(1).max(10_000),
        limit: limitSchema,
        includeFullContent: includeFullContentSchema,
        includeSensitive: includeSensitiveSchema,
      },
    },
    async ({ sql, limit, includeFullContent, includeSensitive }) => {
      try {
        ensureSafeReadOnlySql(sql);
      } catch (error) {
        return blockedResult(error instanceof Error ? error.message : "Unsafe SQL rejected.");
      }
      const redact = redactionContext(config, { includeFullContent, includeSensitive });
      return toolResult(
        withReadonlyDatabase(config, (db) => {
          const maxRows = clampLimit(limit, config, 100);
          const rows = all(db, sql)
            .slice(0, maxRows)
            .map((row) => redactRow(row, redact));
          return { ok: true, rowCount: rows.length, truncatedAt: maxRows, rows };
        }),
      );
    },
  );
}
