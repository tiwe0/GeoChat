import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { fetchProblemDetail, fetchProblems, fetchProblemSets } from "../backend-client";
import { clampLimit, type DesktopDebugMcpConfig } from "../config";
import type { DesktopDebugActionQueue } from "../debug-actions";
import { redactionContext, redactRow } from "../redaction";
import { blockedResult, toolResult } from "../result";
import { all, withReadonlyDatabase } from "../sqlite";
import { readLatestRunSummaryForConversation, waitForConversationRun } from "./run-review-tools";
import {
  desktopSubmissionEvidence,
  idSchema,
  includeSensitiveSchema,
  isTerminalAgentRunStatus,
  limitSchema,
  problemDifficultySchema,
  problemQuestionTypeSchema,
  problemTaskTypeSchema,
  readGroupedCount,
  type RegisterOptions,
  resultConversationId,
  tableExists,
  waitForDesktopDebugAction,
  waitForDesktopRendererReady,
} from "./shared";

export function registerProblemBankTools(server: McpServer, { config, actions }: RegisterOptions) {
  server.registerTool(
    "list_problem_bank_sets",
    {
      title: "List desktop problem bank sets",
      description:
        "通过本机后端列出题库题集。用于先选择 setId/slug，再调用 list_problem_bank_problems 或 run_single_problem_test。",
      inputSchema: {},
    },
    async () => {
      try {
        return toolResult({ ok: true, backendBaseUrl: config.backendBaseUrl, sets: await fetchProblemSets(config) });
      } catch (error) {
        return blockedResult(error instanceof Error ? error.message : "Problem set request failed.", {
          backendBaseUrl: config.backendBaseUrl,
        });
      }
    },
  );

  server.registerTool(
    "list_problem_bank_problems",
    {
      title: "Search desktop problem bank problems",
      description:
        "通过本机后端搜索题库题目，支持题集、关键词、题型、年份、卷别、难度、任务类型和仅可视化过滤。返回 problemId，可交给 run_single_problem_test。",
      inputSchema: {
        setIdOrSlug: z.string().min(1).max(180).optional(),
        query: z.string().min(1).max(300).optional(),
        difficulty: problemDifficultySchema,
        questionType: problemQuestionTypeSchema,
        year: z.string().min(1).max(40).optional(),
        paper: z.string().min(1).max(80).optional(),
        topic: z.string().min(1).max(120).optional(),
        taskType: problemTaskTypeSchema,
        visualOnly: z.boolean().optional(),
        limit: limitSchema,
        offset: z.number().int().min(0).max(20_000).optional(),
      },
    },
    async ({
      setIdOrSlug,
      query,
      difficulty,
      questionType,
      year,
      paper,
      topic,
      taskType,
      visualOnly,
      limit,
      offset,
    }) => {
      try {
        const result = await fetchProblems(config, {
          setIdOrSlug,
          query,
          difficulty,
          questionType,
          year,
          paper,
          topic,
          taskType,
          visualOnly,
          limit: clampLimit(limit, config, 20),
          offset,
        });
        return toolResult({
          ok: true,
          backendBaseUrl: config.backendBaseUrl,
          problemList: result,
        });
      } catch (error) {
        return blockedResult(error instanceof Error ? error.message : "Problem search failed.", {
          backendBaseUrl: config.backendBaseUrl,
        });
      }
    },
  );

  server.registerTool(
    "run_single_problem_test",
    {
      title: "Run one desktop problem test",
      description:
        "执行一题端到端桌面测试：可直接传 content 作为用户题目，或传 problemId/筛选条件从题库选择一题并发送。工具会等待 renderer 消费动作并读取最新 Agent run 摘要；可选导出最终画布 PNG。",
      inputSchema: {
        content: z.string().min(1).max(20_000).optional(),
        conversationId: idSchema.optional(),
        problemId: idSchema.optional(),
        setIdOrSlug: z.string().min(1).max(180).optional(),
        query: z.string().min(1).max(300).optional(),
        difficulty: problemDifficultySchema,
        questionType: problemQuestionTypeSchema,
        year: z.string().min(1).max(40).optional(),
        paper: z.string().min(1).max(80).optional(),
        topic: z.string().min(1).max(120).optional(),
        taskType: problemTaskTypeSchema,
        visualOnly: z.boolean().optional(),
        timeoutMs: z.number().int().min(1_000).max(900_000).optional(),
        pollIntervalMs: z.number().int().min(250).max(5_000).optional(),
        exportPng: z.boolean().optional(),
        exportScale: z.number().min(0.25).max(4).optional(),
        transparent: z.boolean().optional(),
        dpi: z.number().int().min(1).max(600).optional(),
        includeSensitive: includeSensitiveSchema,
      },
    },
    async (input) => {
      const timeoutMs = input.timeoutMs ?? 300_000;
      const pollIntervalMs = input.pollIntervalMs ?? 1_000;
      const testStartedAt = Date.now();
      try {
        const readyWait = await waitForDesktopRendererReady(actions, timeoutMs, pollIntervalMs);
        if (!readyWait.ready) {
          return blockedResult(readyWait.message, { action: readyWait.action, waitedMs: Date.now() - testStartedAt });
        }
        const launch = await enqueueSingleProblemTestAction({ config, actions, input });
        if (!launch.ok) return blockedResult(launch.message, launch.details);

        const action = await waitForDesktopDebugAction(actions, launch.action.id, timeoutMs, pollIntervalMs);
        const conversationId =
          resultConversationId(action.result) ?? launch.conversationId ?? input.conversationId ?? null;
        const submissionEvidence = desktopSubmissionEvidence(action.id, action.result);
        const runNotBeforeMs = submissionEvidence?.submittedAtMs ?? testStartedAt;
        const remainingAfterAction = Math.max(0, timeoutMs - (Date.now() - testStartedAt));
        const runWait =
          action.status === "succeeded" && conversationId && remainingAfterAction > 0
            ? await waitForConversationRun(config, conversationId, runNotBeforeMs, remainingAfterAction, pollIntervalMs)
            : { run: null, timedOut: action.status === "succeeded" };
        const redact = redactionContext(config, { includeSensitive: input.includeSensitive });
        const runSummary = conversationId ? readLatestRunSummaryForConversation(config, conversationId, redact) : null;
        const runStatus = runWait.run?.status ?? null;
        const runCompleted = runStatus !== null && isTerminalAgentRunStatus(runStatus);

        let pngAction: Awaited<ReturnType<typeof waitForDesktopDebugAction>> | null = null;
        let pngReadyWait: Awaited<ReturnType<typeof waitForDesktopRendererReady>> | null = null;
        if (input.exportPng && runCompleted) {
          const remainingBeforeExport = Math.max(0, timeoutMs - (Date.now() - testStartedAt));
          pngReadyWait = await waitForDesktopRendererReady(
            actions,
            Math.min(remainingBeforeExport, 60_000),
            pollIntervalMs,
          );
          if (pngReadyWait.ready) {
            const exportAction = actions.enqueue({
              type: "export_png",
              exportScale: input.exportScale,
              transparent: input.transparent,
              dpi: input.dpi,
            });
            pngAction = await waitForDesktopDebugAction(
              actions,
              exportAction.id,
              Math.min(remainingBeforeExport, 60_000),
              pollIntervalMs,
            );
          }
        }

        return toolResult({
          ok: action.status === "succeeded" && runStatus === "succeeded",
          completed: action.status === "succeeded" && runCompleted,
          timedOut: action.status === "queued" || action.status === "claimed" || runWait.timedOut,
          mode: launch.mode,
          problem: launch.problem ?? null,
          action,
          conversationId,
          submissionEvidence,
          runWait,
          runSummary,
          pngReadyWait,
          pngAction,
          note:
            action.status !== "succeeded"
              ? "Desktop renderer did not finish the action before timeout, or the action failed."
              : runWait.timedOut
                ? "The message was sent, but its Agent run did not reach a terminal state before timeout."
                : "Single problem test finished. Inspect runSummary and pngAction.result when exportPng is enabled.",
        });
      } catch (error) {
        return blockedResult(error instanceof Error ? error.message : "Single problem test failed.", {
          backendBaseUrl: config.backendBaseUrl,
        });
      }
    },
  );

  server.registerTool(
    "get_problem_bank_overview",
    {
      title: "Get desktop problem bank overview",
      description:
        "读取本地题库概览：题源、题集、统一题库分布、题型/年份/难度分布和最近作答。用于判断桌面产品题库数据是否导入完整。",
      inputSchema: {
        limit: limitSchema,
        includeSensitive: includeSensitiveSchema,
      },
    },
    async ({ limit, includeSensitive }) => {
      const redact = redactionContext(config, { includeSensitive });
      return toolResult(
        withReadonlyDatabase(config, (db) => ({
          ok: true,
          sources: tableExists(db, "problem_sources")
            ? all(
                db,
                "select id, kind, name, version, source_path, imported_at from problem_sources order by imported_at desc",
              ).map((row) => redactRow(row, redact))
            : [],
          sets: tableExists(db, "problem_sets")
            ? all(
                db,
                "select id, slug, title, description, kind, created_at from problem_sets order by created_at desc",
              ).map((row) => redactRow(row, redact))
            : [],
          unifiedSources: tableExists(db, "unified_problem_sources")
            ? all(
                db,
                "select id, repo_id, group_name, commit_sha, license, imported_at from unified_problem_sources order by imported_at desc",
              ).map((row) => redactRow(row, redact))
            : [],
          unifiedByGroup: readGroupedCount(db, "unified_problem_records", "group_name"),
          byQuestionType: readGroupedCount(db, "problems", "question_type"),
          byTaskType: readGroupedCount(db, "problems", "task_type"),
          byDifficulty: readGroupedCount(db, "problems", "difficulty"),
          byYear: tableExists(db, "problems")
            ? all(
                db,
                `
              select year, count(*) as count
              from problems
              where year is not null and year != ''
              group by year
              order by year desc
              limit 80
            `,
              )
            : [],
          recentAttempts: tableExists(db, "problem_attempts")
            ? all(
                db,
                `
              select
                a.id,
                a.problem_id,
                p.title as problem_title,
                a.conversation_id,
                a.run_id,
                a.status,
                a.model_provider,
                a.model_id,
                a.started_at,
                a.completed_at
              from problem_attempts a
              left join problems p on p.id = a.problem_id
              order by a.started_at desc
              limit ?
            `,
                [clampLimit(limit, config, 30)],
              ).map((row) => redactRow(row, redact))
            : [],
        })),
      );
    },
  );
}

type SingleProblemTestInput = {
  content?: string;
  conversationId?: string;
  problemId?: string;
  setIdOrSlug?: string;
  query?: string;
  difficulty?: "easy" | "medium" | "hard";
  questionType?: "mcq" | "fill_blank" | "open_ended" | "curated";
  year?: string;
  paper?: string;
  topic?: string;
  taskType?: "draw" | "solve" | "explain" | "construct" | "diagnose" | "revise" | "mixed" | "animation";
  visualOnly?: boolean;
};

async function enqueueSingleProblemTestAction(input: {
  config: DesktopDebugMcpConfig;
  actions: DesktopDebugActionQueue;
  input: SingleProblemTestInput;
}): Promise<
  | {
      ok: true;
      mode: "content" | "problem";
      action: ReturnType<DesktopDebugActionQueue["enqueue"]>;
      conversationId?: string;
      problem?: unknown;
    }
  | { ok: false; message: string; details?: Record<string, unknown> }
> {
  const content = input.input.content?.trim();
  if (content) {
    return {
      ok: true,
      mode: "content",
      conversationId: input.input.conversationId,
      action: input.actions.enqueue({
        type: "send_message",
        content,
        conversationId: input.input.conversationId,
      }),
    };
  }

  let selectedProblemId = input.input.problemId;
  let problem: unknown;
  if (!selectedProblemId) {
    const list = (await fetchProblems(input.config, {
      setIdOrSlug: input.input.setIdOrSlug,
      query: input.input.query,
      difficulty: input.input.difficulty,
      questionType: input.input.questionType,
      year: input.input.year,
      paper: input.input.paper,
      topic: input.input.topic,
      taskType: input.input.taskType,
      visualOnly: input.input.visualOnly,
      limit: 1,
    })) as { problems?: Array<{ id?: unknown }> };
    const first = list.problems?.[0];
    if (!first || typeof first.id !== "string") {
      return {
        ok: false,
        message: "No matching problem was found.",
        details: { backendBaseUrl: input.config.backendBaseUrl },
      };
    }
    selectedProblemId = first.id;
  }
  problem = await fetchProblemDetail(input.config, selectedProblemId);

  let problemContent: string;
  try {
    problemContent = problemContentForDesktopRun(problem);
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Problem does not contain a usable prompt.",
      details: { problemId: selectedProblemId, backendBaseUrl: input.config.backendBaseUrl },
    };
  }

  return {
    ok: true,
    mode: "problem",
    conversationId: input.input.conversationId,
    problem,
    action: input.actions.enqueue({
      type: "send_message",
      content: problemContent,
      conversationId: input.input.conversationId,
    }),
  };
}

export function problemContentForDesktopRun(problem: unknown) {
  if (!problem || typeof problem !== "object") {
    throw new Error("Selected problem does not contain a non-empty prompt.");
  }
  const prompt = "prompt" in problem && typeof problem.prompt === "string" ? problem.prompt.trim() : "";
  if (!prompt) throw new Error("Selected problem does not contain a non-empty prompt.");
  return prompt;
}
