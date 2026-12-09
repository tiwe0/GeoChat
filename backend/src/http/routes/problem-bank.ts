import type { ProblemSetListResponse } from "@geochat-ai/app/problem-bank";
import type { ProblemListFilters } from "../../db/problem-bank-repository";
import {
  InvalidProblemCasesSourcePathError,
  problemCasesRootFromUrl as resolveProblemCasesRootFromUrl,
} from "../../problem-cases";
import type { BackendHttpContext } from "../context";
import { problemAttemptPath, problemDetailPath, problemSetProblemsPath } from "../paths";
import { json, payloadTooLarge, readBoundedJson } from "../response";
import type { DataScopeResolver } from "../scope";

export async function handleProblemBankRoute(
  request: Request,
  url: URL,
  context: BackendHttpContext,
  authenticatedDataScope: DataScopeResolver,
) {
  const problemBankRepository = context.repositories.problemBank;
  const conversationRepository = context.repositories.conversations;

  if (request.method === "POST" && url.pathname === "/v1/problem-bank/import") {
    const resolved = problemCasesRootResultFromUrl(url, context);
    if (!resolved.ok) return resolved.response;
    return json(await problemBankRepository.importFromCases(resolved.root));
  }

  if (request.method === "GET" && url.pathname === "/v1/problem-sets") {
    const resolved = problemCasesRootResultFromUrl(url, context);
    if (!resolved.ok) return resolved.response;
    await problemBankRepository.ensureSeeded(resolved.root);
    return json({ sets: await problemBankRepository.listProblemSets() } satisfies ProblemSetListResponse);
  }

  const problemSetPath = problemSetProblemsPath(url.pathname);
  if (request.method === "GET" && problemSetPath) {
    const resolved = problemCasesRootResultFromUrl(url, context);
    if (!resolved.ok) return resolved.response;
    await problemBankRepository.ensureSeeded(resolved.root);
    return json(await problemBankRepository.listProblemsForSet(problemSetPath, problemListFiltersFromUrl(url)));
  }

  const problemId = problemDetailPath(url.pathname);
  if (request.method === "GET" && problemId) {
    const resolved = problemCasesRootResultFromUrl(url, context);
    if (!resolved.ok) return resolved.response;
    await problemBankRepository.ensureSeeded(resolved.root);
    const problem = await problemBankRepository.getProblemDetail(problemId);
    if (!problem) return json({ error: "not_found", message: "Problem was not found." }, { status: 404 });
    return json({ problem });
  }

  const attemptProblemId = problemAttemptPath(url.pathname);
  if (request.method === "POST" && attemptProblemId) {
    const dataScope = await authenticatedDataScope(request);
    if ("response" in dataScope) return dataScope.response;
    const body = await readBoundedJson(request);
    if (body.status === "too_large") return payloadTooLarge();
    const payload = (body.status === "ok" ? body.value : undefined) as
      | { conversationId?: unknown; runId?: unknown; modelProvider?: unknown; modelId?: unknown }
      | undefined;
    if (typeof payload?.conversationId !== "string" || !payload.conversationId.trim()) {
      return json({ error: "invalid_request", message: "conversationId is required." }, { status: 400 });
    }
    const conversation = await conversationRepository.getConversationDetail(payload.conversationId, dataScope.scope);
    if (!conversation) return json({ error: "not_found", message: "Conversation was not found." }, { status: 404 });
    const attempt = await problemBankRepository.recordProblemAttempt(attemptProblemId, {
      conversationId: payload.conversationId,
      ownerUserId: dataScope.scope.ownerUserId,
      runId: typeof payload.runId === "string" ? payload.runId : null,
      modelProvider: typeof payload.modelProvider === "string" ? payload.modelProvider : null,
      modelId: typeof payload.modelId === "string" ? payload.modelId : null,
    });
    if (!attempt) return json({ error: "not_found", message: "Problem was not found." }, { status: 404 });
    return json(attempt, { status: 201 });
  }

  return undefined;
}

function problemCasesRootResultFromUrl(
  url: URL,
  context: BackendHttpContext,
): { ok: true; root: string } | { ok: false; response: Response } {
  try {
    return {
      ok: true,
      root: resolveProblemCasesRootFromUrl(url, {
        defaultRoot: context.resources.problemCasesDefaultRoot,
        env: { GEOCHAT_PROBLEM_CASES_DIR: Bun.env.GEOCHAT_PROBLEM_CASES_DIR },
      }),
    };
  } catch (error) {
    if (error instanceof InvalidProblemCasesSourcePathError) {
      return {
        ok: false,
        response: json({ error: "invalid_source_path", message: error.message }, { status: 400 }),
      };
    }
    throw error;
  }
}

function problemListFiltersFromUrl(url: URL): ProblemListFilters {
  return {
    query: url.searchParams.get("query")?.trim() || undefined,
    difficulty: url.searchParams.get("difficulty")?.trim() || undefined,
    questionType: url.searchParams.get("questionType")?.trim() || undefined,
    year: url.searchParams.get("year")?.trim() || undefined,
    paper: url.searchParams.get("paper")?.trim() || undefined,
    topic: url.searchParams.get("topic")?.trim() || undefined,
    taskType: url.searchParams.get("taskType")?.trim() || undefined,
    visualOnly: url.searchParams.get("visualOnly") === "true",
    limit: clampNumber(Number(url.searchParams.get("limit") ?? 40), 1, 120),
    offset: clampNumber(Number(url.searchParams.get("offset") ?? 0), 0, 20_000),
  };
}

function clampNumber(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(Math.trunc(value), min), max);
}
