import {
  getFunctionCallBackendExecutableToolNames,
  isFunctionCallArgs,
  type CreateGeometryPlanArgs,
  type ExecuteAdvancedDrawingCommandArgs,
  type FunctionCallArgsByName,
  type FunctionCallLocale,
  type FunctionCallToolName,
  type ListSkillsArgs,
  type LoadSkillArgs,
  type SearchGeoGebraCommandsArgs,
  type SearchSkillsArgs,
  type ToolExecutionResult,
} from "@geochat-ai/app/functioncalls";
import { GEOGEBRA_SCRIPT_EXECUTION_RISK_TAG, isScriptExecutionRiskCommand } from "@geochat-ai/app/geogebra-commands";
import {
  compileGeometryPlanToExecuteArgs,
  compileGeometryPlanToGeoGebra,
  compileAdvancedDrawingCommand,
  createGeometryPlanFromRecipe,
  normalizeConstructionRecipeInputs,
  isAdvancedDrawingToolName,
  isConstructionRecipeId,
  searchGeoGebraCommandReference,
  type AdvancedDrawingToolName,
} from "@geochat-ai/app/geometry";
import type { AgentRunToolRecord } from "@geochat-ai/app/agent-run";
import type {
  BlackboardEntry,
  BlackboardPatchResult,
  PatchBlackboardArgs,
  ReadBlackboardArgs,
} from "@geochat-ai/app/blackboard";
import {
  activateAgentSkill,
  filterBusinessReadyAgentSkills,
  filterListedAgentSkills,
  listAvailableAgentSkills,
  searchAvailableAgentSkills,
  type AgentSkillSummary,
} from "./skills";
import { searchCurriculum } from "./curriculum";

export type BackendToolExecutionContext = {
  runId: string;
  conversationId: string;
  prompt?: string;
  enabledAdvancedTools?: readonly string[] | null;
  locale?: FunctionCallLocale | null;
  /** Latest renderer-reported canvas facts, used to validate display cards. */
  toolHistory?: readonly AgentRunToolRecord[];
  readBlackboard: (args: ReadBlackboardArgs) => BlackboardEntry[] | Promise<BlackboardEntry[]>;
  patchBlackboard: (
    args: PatchBlackboardArgs,
    context: { runId: string; toolCallId: string },
  ) => BlackboardPatchResult | Promise<BlackboardPatchResult>;
};

export type BackendToolRequest = {
  toolCallId: string;
  toolName: FunctionCallToolName;
  args: unknown;
  requestedAt?: string;
};

export function canExecuteBackendToolRequest(request: BackendToolRequest) {
  return getFunctionCallBackendExecutableToolNames().includes(request.toolName);
}

export async function executeBackendToolRequest(
  request: BackendToolRequest,
  context: BackendToolExecutionContext,
  startedAt = new Date().toISOString(),
): Promise<AgentRunToolRecord> {
  if (!canExecuteBackendToolRequest(request)) {
    throw new Error(`Backend executor does not support tool: ${request.toolName}`);
  }
  if (!isFunctionCallArgs(request.toolName, request.args)) {
    throw new Error(`Backend executor received invalid args for tool: ${request.toolName}`);
  }

  const completedAt = new Date().toISOString();
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    status: "succeeded",
    args: request.args,
    result: await executeBackendToolResult(request, context),
    error: null,
    startedAt,
    completedAt,
    durationMs: Math.max(0, new Date(completedAt).getTime() - new Date(startedAt).getTime()),
  };
}

async function executeBackendToolResult(request: BackendToolRequest, context: BackendToolExecutionContext) {
  if (request.toolName === "searchGeoGebraCommands") {
    const args = request.args as SearchGeoGebraCommandsArgs;
    const requestedTopN = args.topN ?? 8;
    const candidates = searchGeoGebraCommandReference(args.query, Math.min(12, requestedTopN + 4), context.locale, {
      tags: args.tags ?? [],
      tagMatch: args.tagMatch ?? "any",
    })
      .filter(
        (entry) =>
          !isScriptExecutionRiskCommand(entry.command) &&
          !entry.tags.some((tag) => tag.toLowerCase() === GEOGEBRA_SCRIPT_EXECUTION_RISK_TAG),
      )
      .slice(0, requestedTopN);
    return okBackendToolResult(candidates, {
      source: "backend-command-reference",
      query: args.query,
      tags: args.tags ?? [],
      tagMatch: args.tagMatch ?? "any",
    });
  }
  if (request.toolName === "readBlackboard") {
    const args = request.args as ReadBlackboardArgs;
    return okBackendToolResult(
      {
        conversationId: context.conversationId,
        entries: await context.readBlackboard(args),
      },
      {
        source: "backend-blackboard",
        operation: "read",
        conversationId: context.conversationId,
      },
    );
  }
  if (request.toolName === "patchBlackboard") {
    const args = request.args as PatchBlackboardArgs;
    const sanitized = sanitizePatchBlackboardArgs(args);
    if (!sanitized.args.ops.length) {
      return okBackendToolResult(
        {
          conversationId: context.conversationId,
          entries: [],
          changed: 0,
          archived: 0,
          ignoredOps: sanitized.ignoredOps,
        },
        {
          source: "backend-blackboard",
          operation: "patch",
          conversationId: context.conversationId,
          warning: "ignored-system-maintained-blackboard-ops",
        },
      );
    }
    return okBackendToolResult(
      {
        conversationId: context.conversationId,
        ...(await context.patchBlackboard(sanitized.args, { runId: context.runId, toolCallId: request.toolCallId })),
        ignoredOps: sanitized.ignoredOps,
      },
      {
        source: "backend-blackboard",
        operation: "patch",
        conversationId: context.conversationId,
        ...(sanitized.ignoredOps > 0 ? { warning: "ignored-system-maintained-blackboard-ops" } : {}),
      },
    );
  }
  if (request.toolName === "listSkills") {
    const args = request.args as ListSkillsArgs;
    const skills = filterListedAgentSkills(await listAvailableAgentSkills(), args);
    return okBackendToolResult(
      {
        skills,
        count: skills.length,
        filters: {
          category: args.category ?? null,
          source: args.source ?? null,
        },
      },
      {
        source: "backend-agent-skill",
        operation: "list",
        count: skills.length,
      },
    );
  }
  if (request.toolName === "searchSkills") {
    const args = request.args as SearchSkillsArgs;
    const matches = await searchAvailableAgentSkills(args);
    return okBackendToolResult(
      {
        query: args.query,
        matches,
        count: matches.length,
      },
      {
        source: "backend-agent-skill",
        operation: "search",
        query: args.query,
        count: matches.length,
      },
    );
  }
  if (request.toolName === "loadSkill") {
    const args = request.args as LoadSkillArgs;
    const skill = await activateAgentSkill(args.name);
    return okBackendToolResult(skill, {
      source: "backend-agent-skill",
      operation: "load",
      name: skill.name,
    });
  }
  if (request.toolName === "createGeometryPlan") {
    const args = request.args as CreateGeometryPlanArgs;
    if (!isConstructionRecipeId(args.recipeId)) {
      throw new Error(`Unknown construction recipe: ${args.recipeId}`);
    }
    const inputNormalization = normalizeConstructionRecipeInputs({
      recipeId: args.recipeId,
      inputs: args.inputs,
      sourceText: args.sourceText ?? args.reason ?? "",
    });
    const plan = createGeometryPlanFromRecipe(args.recipeId, inputNormalization.inputs, context.locale);
    return okBackendToolResult(
      {
        plan,
        compilation: compileGeometryPlanToGeoGebra(plan),
        executeArgs: compileGeometryPlanToExecuteArgs(plan, context.locale),
        inputNormalization,
      },
      {
        source: "backend-geometry-plan",
        recipeId: args.recipeId,
        extractedFields: inputNormalization.extractedFields,
        missingRequiredInputs: inputNormalization.missingRequiredInputs,
      },
    );
  }
  if (request.toolName === "executeAdvancedDrawingCommand") {
    const args = request.args as ExecuteAdvancedDrawingCommandArgs;
    if (!isAdvancedDrawingToolName(args.name)) {
      throw new Error(`Unknown advanced drawing command: ${args.name}`);
    }
    const enabled = await enabledAdvancedDrawingToolNames(context);
    if (!enabled.has(args.name)) {
      throw new Error(`Advanced drawing command is not enabled by loaded skills: ${args.name}`);
    }
    const compilation = compileAdvancedDrawingCommand(args, context.locale);
    return okBackendToolResult(
      {
        ...compilation,
        enabledAdvancedTools: [...enabled].sort(),
        nextTool: {
          toolName: "executeGeoGebraCommands",
          args: compilation.executeArgs,
        },
      },
      {
        source: "backend-advanced-drawing-command",
        operation: "compile",
        name: args.name,
        expectedObjects: compilation.expectedObjects,
      },
    );
  }
  if (
    request.toolName === "showSolutionSteps" ||
    request.toolName === "showTeachingHint" ||
    request.toolName === "showAnimationGuide" ||
    request.toolName === "showChoiceAnalysis" ||
    request.toolName === "showSelectedElements"
  ) {
    if (request.toolName === "showSelectedElements") {
      validateSelectedElementsCard(request.args as FunctionCallArgsByName["showSelectedElements"], context.toolHistory);
    }
    return okBackendToolResult(request.args as FunctionCallArgsByName[typeof request.toolName], {
      source: "backend-display-card",
      ...(request.toolName === "showSelectedElements" ? { selectionValidated: true } : {}),
    });
  }
  throw new Error(`Backend executor does not support tool: ${request.toolName}`);
}

function validateSelectedElementsCard(
  args: FunctionCallArgsByName["showSelectedElements"],
  toolHistory: readonly AgentRunToolRecord[] | undefined,
) {
  const latestContext = [...(toolHistory ?? [])]
    .reverse()
    .find((tool) => tool.toolName === "getCanvasContext" && tool.status === "succeeded");
  if (!latestContext) return;
  const context = extractCanvasContext(latestContext);
  if (!context || (context.selection_status !== "known" && context.selection_status !== "empty")) return;
  const selected = new Set(context.selectedObjects);
  const invalid = args.elements.map((element) => element.label).filter((label) => !selected.has(label));
  if (invalid.length) {
    throw new Error(`showSelectedElements 包含当前未选中的对象：${invalid.join(", ")}`);
  }
}

function extractCanvasContext(
  tool: AgentRunToolRecord,
): { selectedObjects: string[]; selection_status?: string } | undefined {
  const result = tool.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const payload = result as Record<string, unknown>;
  const candidates = [payload.canvasContext, payload.result, payload];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const value = candidate as Record<string, unknown>;
    if (!Array.isArray(value.selectedObjects) || !value.selectedObjects.every((item) => typeof item === "string"))
      continue;
    return {
      selectedObjects: value.selectedObjects,
      selection_status: typeof value.selection_status === "string" ? value.selection_status : undefined,
    };
  }
  return undefined;
}

async function enabledAdvancedDrawingToolNames(
  context: BackendToolExecutionContext,
): Promise<Set<AdvancedDrawingToolName>> {
  if (Array.isArray(context.enabledAdvancedTools)) {
    return new Set(context.enabledAdvancedTools.filter(isAdvancedDrawingToolName));
  }
  if (!context.prompt?.trim()) return new Set();
  const skills = filterBusinessReadyAgentSkills(await listAvailableAgentSkills());
  const byName = new Map(skills.map((skill) => [skill.name.toLowerCase(), skill]));
  const curriculumSkillNames = searchCurriculum({ query: context.prompt, limit: 5 }).flatMap((node) => node.skillIds);
  const searched = await searchAvailableAgentSkills({
    query: [context.prompt, ...curriculumSkillNames].join("\n"),
    limit: 12,
  });
  const activeSkillNames = new Set([
    ...curriculumSkillNames.map((name) => name.toLowerCase()),
    ...searched.map((skill) => skill.name.toLowerCase()),
  ]);
  const enabled = new Set<AdvancedDrawingToolName>();
  for (const skillName of activeSkillNames) {
    const skill = byName.get(skillName);
    if (!skill) continue;
    for (const toolName of skill.advancedTools) {
      if (isAdvancedDrawingToolName(toolName)) enabled.add(toolName);
    }
  }
  const normalizedPrompt = normalizeAdvancedToolSearchText(context.prompt);
  for (const skill of skills) {
    const advancedToolNames = skill.advancedTools.filter(isAdvancedDrawingToolName);
    if (!advancedToolNames.length || !advancedSkillMatchesPrompt(skill, normalizedPrompt)) continue;
    activeSkillNames.add(skill.name.toLowerCase());
    for (const toolName of advancedToolNames) enabled.add(toolName);
  }
  return enabled;
}

function advancedSkillMatchesPrompt(skill: AgentSkillSummary, normalizedPrompt: string): boolean {
  const candidates = [
    skill.name,
    skill.description,
    skill.category ?? "",
    skill.parent ?? "",
    ...skill.tags,
    ...skill.recipes,
    ...skill.advancedTools,
  ]
    .map(normalizeAdvancedToolSearchText)
    .filter((text) => text.length >= 2);
  return candidates.some((candidate) => normalizedPrompt.includes(candidate) || candidate.includes(normalizedPrompt));
}

function normalizeAdvancedToolSearchText(value: string | null | undefined): string {
  return (value ?? "").toLowerCase().replace(/[\s,，。.:：;；、/\\()[\]{}"'`“”‘’_-]+/g, "");
}

function okBackendToolResult(result: unknown, clientMeta: Record<string, unknown>): ToolExecutionResult {
  return {
    ok: true,
    results: [],
    result,
    clientMeta,
  };
}

function sanitizePatchBlackboardArgs(args: PatchBlackboardArgs): { args: PatchBlackboardArgs; ignoredOps: number } {
  const ops = args.ops.filter((op) => op.category !== "canvas_state");
  return {
    args: { ...args, ops },
    ignoredOps: args.ops.length - ops.length,
  };
}
