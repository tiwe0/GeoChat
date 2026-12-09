import { generateText, Output, type LanguageModel } from "ai";
import { z } from "zod";
import { createStructuredLogger } from "@geochat-ai/app/structured-logger";
import { agentRoutingPrompt } from "@geochat-ai/app/agent-policy";
import { agentThinkingProviderOptions, type AgentRunLedgerRecord, type AgentRunUsage } from "@geochat-ai/app/agent-run";
import { getAdvancedDrawingToolDefinitions } from "@geochat-ai/app/geometry";
import type { FunctionCallToolName } from "@geochat-ai/app/functioncalls";

const logger = createStructuredLogger("agent.skill-selector");
import {
  activateAgentSkill,
  createAgentSkillBrief,
  extractAgentSkillActionableGuidance,
  extractAgentSkillConstraintBrief,
  filterBusinessReadyAgentSkills,
  listAvailableAgentSkills,
  searchAvailableAgentSkills,
  type ActivatedAgentSkill,
  type AgentSkillBrief,
  type AgentSkillSearchResult,
  type AgentSkillSummary,
} from "./skills";
import { listCurriculumCatalogs, loadCurriculumNode, searchCurriculum, type CurriculumNode } from "./curriculum";

const SKILL_SELECTOR_TIMEOUT_MS = 30_000;
export const SKILL_SELECTION_CACHE_MAX_ENTRIES = 64;
export const SKILL_SELECTION_CACHE_TTL_MS = 15 * 60 * 1000;

export type AgentSkillSelectorMode = "deterministic" | "hybrid" | "model";

type SkillSelectionCacheEntry = {
  promise: Promise<AgentSkillSelectionPacket>;
  expiresAt: number;
};

const skillSelectionCache = new Map<string, SkillSelectionCacheEntry>();

export function clearSkillSelectionCache() {
  skillSelectionCache.clear();
}

export function getSkillSelectionCacheSize() {
  return skillSelectionCache.size;
}

export function getSkillSelectionCacheKeys() {
  return [...skillSelectionCache.keys()];
}

function getCachedSkillSelection(cacheKey: string, now = Date.now()): Promise<AgentSkillSelectionPacket> | undefined {
  const entry = skillSelectionCache.get(cacheKey);
  if (!entry) return undefined;
  if (now >= entry.expiresAt) {
    skillSelectionCache.delete(cacheKey);
    return undefined;
  }
  // Refresh LRU recency.
  skillSelectionCache.delete(cacheKey);
  skillSelectionCache.set(cacheKey, entry);
  return entry.promise;
}

function setCachedSkillSelection(cacheKey: string, promise: Promise<AgentSkillSelectionPacket>, now = Date.now()) {
  for (const [key, entry] of skillSelectionCache.entries()) {
    if (now >= entry.expiresAt) {
      skillSelectionCache.delete(key);
    }
  }
  if (skillSelectionCache.has(cacheKey)) {
    skillSelectionCache.delete(cacheKey);
  }
  while (skillSelectionCache.size >= SKILL_SELECTION_CACHE_MAX_ENTRIES) {
    const oldestKey = skillSelectionCache.keys().next().value;
    if (oldestKey === undefined) break;
    skillSelectionCache.delete(oldestKey);
  }
  skillSelectionCache.set(cacheKey, {
    promise,
    expiresAt: now + SKILL_SELECTION_CACHE_TTL_MS,
  });
}

function resolveSkillSelectorMode(explicitMode?: AgentSkillSelectorMode): AgentSkillSelectorMode {
  if (explicitMode === "deterministic" || explicitMode === "hybrid" || explicitMode === "model") {
    return explicitMode;
  }
  const envMode = process.env.GEOCHAT_SKILL_SELECTOR_MODE?.trim().toLowerCase();
  if (envMode === "deterministic" || envMode === "hybrid" || envMode === "model") {
    return envMode;
  }
  return "hybrid";
}
const skillSelectorOutputSchema = z.object({
  status: z.enum(["selected", "not_needed"]),
  curriculumNodes: z
    .array(
      z.object({
        id: z.string().min(1),
        reason: z.string().min(1),
      }),
    )
    .max(2),
  selectedSkills: z
    .array(
      z.object({
        name: z.string().min(1),
        reason: z.string().min(1),
      }),
    )
    .max(2),
  selectorReason: z.string().min(1),
});

export type AgentSkillRuntimePolicy = {
  enabled: boolean;
  autoActivate: boolean;
  allowedSkillNames: string[] | null;
  visualProfile?: string;
};

export type AgentSkillSelectionStatus = "disabled" | "not_needed" | "selected" | "failed";

export type AgentSkillSelectionItem = {
  name: string;
  category?: string;
  parent?: string;
  level?: number;
  recipes: string[];
  reason: string;
};

export type AgentCurriculumSelectionItem = {
  id: string;
  source: CurriculumNode["source"];
  stage: CurriculumNode["stage"];
  edition: CurriculumNode["edition"];
  book: string;
  chapter: string;
  section?: string;
  skillIds: string[];
  recipeIds: string[];
  visualProfiles: string[];
  reason: string;
};

export type AgentSkillSelectionPacket = {
  status: AgentSkillSelectionStatus;
  visualProfile?: string;
  curriculumNodes: AgentCurriculumSelectionItem[];
  selectedSkills: AgentSkillSelectionItem[];
  /** Skills whose SKILL.md content was actually loaded for prompt injection. */
  loadedSkills?: AgentLoadedSkillItem[];
  /** Selected skills that could not be loaded and therefore were not injected. */
  failedSkillLoads?: AgentFailedSkillLoadItem[];
  enabledAdvancedTools: string[];
  selectorReason: string;
  injectedContext: string;
  error?: string;
  modelCallCount?: number;
  usage?: AgentRunUsage | null;
  cacheHit?: boolean;
};

export type AgentLoadedSkillItem = Pick<ActivatedAgentSkill, "name" | "source" | "maturity">;

export type AgentFailedSkillLoadItem = {
  name: string;
  error: string;
};

type SkillSelectorCandidateContext = {
  catalogs: ReturnType<typeof listCurriculumCatalogs>;
  curriculumNodes: AgentCurriculumSelectionItem[];
  skillBriefs: AgentSkillBrief[];
  allowedSkillNames: string[] | null;
  visualProfile?: string;
};

type SkillSelectorCandidateBundle = {
  context: SkillSelectorCandidateContext;
  curriculumScores: Map<string, number>;
  directSkillMatches: Map<string, AgentSkillSearchResult>;
  availableByName: Map<string, AgentSkillSummary>;
};

export async function selectAgentSkillsForRun(input: {
  run: AgentRunLedgerRecord;
  model: LanguageModel;
  temperature: number | undefined;
  timeout?: number;
  abortSignal?: AbortSignal;
  disabledToolNames?: readonly FunctionCallToolName[];
  mode?: AgentSkillSelectorMode;
}): Promise<AgentSkillSelectionPacket> {
  if (input.abortSignal?.aborted) {
    throw input.abortSignal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }
  const mode = resolveSkillSelectorMode(input.mode);
  const policy = skillRuntimePolicyFromPrompt(input.run.prompt);
  const cacheKey = `${input.run.runId}:${mode}:${input.run.prompt}`;
  const cached = getCachedSkillSelection(cacheKey);
  if (cached) {
    const packet = await cached;
    return { ...packet, modelCallCount: 0, usage: null, cacheHit: true };
  }

  const selection =
    !policy.enabled || !policy.autoActivate || skillSelectionToolsDisabled(input.disabledToolNames)
      ? Promise.resolve({
          status: "disabled",
          visualProfile: policy.visualProfile,
          curriculumNodes: [],
          selectedSkills: [],
          loadedSkills: [],
          failedSkillLoads: [],
          enabledAdvancedTools: [],
          selectorReason: !policy.enabled
            ? "Agent Skills are disabled for this run."
            : !policy.autoActivate
              ? "Automatic skill selection is disabled for this run."
              : "Skill selection tools are disabled for this run.",
          injectedContext: "",
        } satisfies AgentSkillSelectionPacket)
      : runSkillSelector(
          {
            ...input,
            mode,
            timeout: Math.min(input.timeout ?? 120_000, SKILL_SELECTOR_TIMEOUT_MS),
          },
          policy,
        );
  const loggedSelection = selection.then((packet) => {
    const completed = { ...packet, cacheHit: false };
    logger.info("selection_completed", "AGENT_SKILL_SELECTION_COMPLETED", {
      runId: input.run.runId,
      conversationId: input.run.conversationId,
      mode,
      status: completed.status,
      selectedSkills: completed.selectedSkills.map((skill) => skill.name),
      loadedSkills: completed.loadedSkills?.map((skill) => skill.name) ?? [],
      failedSkillLoads: completed.failedSkillLoads ?? [],
      curriculumNodes: completed.curriculumNodes.map((node) => node.id),
      enabledAdvancedTools: completed.enabledAdvancedTools,
    });
    return completed;
  });
  setCachedSkillSelection(cacheKey, loggedSelection);
  loggedSelection.catch(() => {
    if (skillSelectionCache.get(cacheKey)?.promise === loggedSelection) {
      skillSelectionCache.delete(cacheKey);
    }
  });
  return loggedSelection;
}

async function runSkillSelector(
  input: {
    run: AgentRunLedgerRecord;
    model: LanguageModel;
    temperature: number | undefined;
    timeout: number;
    abortSignal?: AbortSignal;
    mode: AgentSkillSelectorMode;
  },
  policy: AgentSkillRuntimePolicy,
): Promise<AgentSkillSelectionPacket> {
  let candidateBundle: SkillSelectorCandidateBundle | undefined;
  try {
    if (input.abortSignal?.aborted) {
      throw input.abortSignal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }
    candidateBundle = await buildSkillSelectorCandidateBundle(input.run, policy);
    const candidateContext = candidateBundle.context;
    if (input.abortSignal?.aborted) {
      throw input.abortSignal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }
    if (!candidateContext.curriculumNodes.length && !candidateContext.skillBriefs.length) {
      return {
        status: "not_needed",
        visualProfile: policy.visualProfile,
        curriculumNodes: [],
        selectedSkills: [],
        loadedSkills: [],
        failedSkillLoads: [],
        enabledAdvancedTools: [],
        selectorReason: "No curriculum node or skill candidate matched this run.",
        injectedContext: "",
        modelCallCount: 0,
        usage: null,
      };
    }

    if (input.mode === "deterministic" || input.mode === "hybrid") {
      const deterministic = selectSkillsDeterministically(candidateBundle, policy);
      if (deterministic) {
        return {
          ...(await enrichSkillSelectionPacket(deterministic, policy, candidateContext, input.run.locale)),
          modelCallCount: 0,
          usage: null,
        };
      }
      if (input.mode === "deterministic") {
        return {
          status: "not_needed",
          visualProfile: policy.visualProfile,
          curriculumNodes: [],
          selectedSkills: [],
          loadedSkills: [],
          failedSkillLoads: [],
          enabledAdvancedTools: [],
          selectorReason: "Deterministic skill retrieval did not find a high-confidence skill match.",
          injectedContext: "",
          modelCallCount: 0,
          usage: null,
        };
      }
    }

    const result = await generateText({
      model: input.model,
      system: skillSelectorSystemPrompt(input.run.locale),
      messages: [
        {
          role: "user",
          content: skillSelectorUserPrompt({
            prompt: input.run.prompt,
            locale: input.run.locale,
            attachmentCount: input.run.attachmentCount,
            policy,
            candidateContext,
          }),
        },
      ],
      // Skill selection has no side effects, so transient provider/network
      // failures are safe to retry using the AI SDK's native backoff.
      maxRetries: 3,
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      timeout: input.timeout,
      ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
      providerOptions: agentThinkingProviderOptions({
        provider: input.run.modelProvider,
        modelId: input.run.modelId,
        enabled: false,
        effort: "standard",
      }),
      output: Output.object({
        name: "geochat_skill_selection",
        description: "A compact selection of curriculum nodes and GeoChat skills for the current run.",
        schema: skillSelectorOutputSchema,
      }),
    });
    const packet = normalizeSkillSelectionPacket(result.output, policy);
    return {
      ...(await enrichSkillSelectionPacket(packet, policy, candidateContext, input.run.locale)),
      modelCallCount: 1,
      usage: {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        totalTokens: result.usage.totalTokens,
      },
    };
  } catch (error) {
    if (input.abortSignal?.aborted) {
      throw error;
    }
    logger.warn("selection_model_failed", "AGENT_SKILL_SELECTION_FAILED", {
      error,
      runId: input.run.runId,
      conversationId: input.run.conversationId,
    });
    if (candidateBundle) {
      return {
        ...(await enrichSkillSelectionPacket(
          failedSkillSelectionPacket(candidateBundle.context, policy, error),
          policy,
          candidateBundle.context,
          input.run.locale,
        )),
        modelCallCount: 1,
      };
    }
    return {
      status: "failed",
      visualProfile: policy.visualProfile,
      curriculumNodes: [],
      selectedSkills: [],
      loadedSkills: [],
      failedSkillLoads: [],
      enabledAdvancedTools: [],
      selectorReason: "Temporary skill selector failed; continue without a preloaded skill packet.",
      injectedContext: "",
      error: error instanceof Error ? error.message : String(error),
      modelCallCount: 0,
    };
  }
}

const STRONG_DIRECT_SKILL_FIELDS = new Set(["name", "tags", "category", "recipes", "advancedTools"]);

function selectSkillsDeterministically(
  bundle: SkillSelectorCandidateBundle,
  policy: AgentSkillRuntimePolicy,
): AgentSkillSelectionPacket | undefined {
  const { context, curriculumScores, directSkillMatches, availableByName } = bundle;
  const matchedCurriculumNodes = context.curriculumNodes.filter((node) => (curriculumScores.get(node.id) ?? 0) >= 14);
  const topCurriculumScore = matchedCurriculumNodes.reduce(
    (max, node) => Math.max(max, curriculumScores.get(node.id) ?? 0),
    0,
  );

  type RankedCandidate = {
    skill: AgentSkillSummary;
    combinedScore: number;
    directScore: number;
    hasStrongDirectSignal: boolean;
    hasStrongCurriculumSignal: boolean;
    reason: string;
  };

  const ranked: RankedCandidate[] = [];
  for (const brief of context.skillBriefs) {
    const skill = availableByName.get(brief.name.toLowerCase());
    if (!skill) continue;
    const direct = directSkillMatches.get(skill.name.toLowerCase());
    const directScore = direct?.score ?? 0;
    const directFields = direct?.matchedFields ?? [];
    const hasStrongDirectSignal =
      directFields.some((field) => STRONG_DIRECT_SKILL_FIELDS.has(field)) || directScore >= 6;

    let curriculumBoost = 0;
    const matchedNodeIds: string[] = [];
    for (const node of matchedCurriculumNodes) {
      const idx = node.skillIds.findIndex((id) => id.toLowerCase() === skill.name.toLowerCase());
      if (idx >= 0) {
        matchedNodeIds.push(node.id);
        curriculumBoost += idx === 0 ? 6 : 4;
      }
    }
    const hasStrongCurriculumSignal = matchedNodeIds.length > 0 && topCurriculumScore >= 14;
    const specificityBonus = skill.level === 2 ? 2 : 0;
    const combinedScore =
      directScore + curriculumBoost + (directScore > 0 || curriculumBoost > 0 ? specificityBonus : 0);

    const qualified =
      (hasStrongDirectSignal && directScore >= 5) ||
      (hasStrongCurriculumSignal && (directScore >= 2 || topCurriculumScore >= 20));
    if (!qualified) continue;

    const reasonParts: string[] = [];
    if (directFields.length > 0) {
      reasonParts.push(`direct match on ${directFields.slice(0, 3).join(", ")} (score ${directScore})`);
    }
    if (matchedNodeIds.length > 0) {
      reasonParts.push(`curriculum ${matchedNodeIds[0]}`);
    }
    ranked.push({
      skill,
      combinedScore,
      directScore,
      hasStrongDirectSignal,
      hasStrongCurriculumSignal,
      reason: `Deterministic fast path: ${reasonParts.join("; ") || "high-confidence domain match"}.`,
    });
  }

  if (ranked.length === 0) return undefined;

  ranked.sort((left, right) => {
    if (right.combinedScore !== left.combinedScore) return right.combinedScore - left.combinedScore;
    if ((right.skill.level ?? 1) !== (left.skill.level ?? 1)) return (right.skill.level ?? 1) - (left.skill.level ?? 1);
    return left.skill.name.localeCompare(right.skill.name);
  });

  const primary = ranked[0]!;
  const chosen: RankedCandidate[] = [primary];

  // Add at most one orthogonal secondary skill when it has strong direct evidence.
  for (const candidate of ranked.slice(1)) {
    if (candidate.directScore < 6 || !candidate.hasStrongDirectSignal) continue;
    const sameHierarchy =
      candidate.skill.name === primary.skill.parent ||
      candidate.skill.parent === primary.skill.name ||
      (candidate.skill.parent && primary.skill.parent && candidate.skill.parent === primary.skill.parent);
    if (sameHierarchy) continue;
    const orthogonalCategory =
      candidate.skill.category !== primary.skill.category ||
      candidate.skill.category === "geogebra-workflow" ||
      candidate.skill.category === "visual-post-processing";
    if (!orthogonalCategory) continue;
    chosen.push(candidate);
    break;
  }

  return {
    status: "selected",
    visualProfile: policy.visualProfile,
    curriculumNodes: matchedCurriculumNodes.slice(0, 2),
    selectedSkills: chosen.map(({ skill, reason }) => ({
      name: skill.name,
      ...(skill.category ? { category: skill.category } : {}),
      ...(skill.parent ? { parent: skill.parent } : {}),
      ...(skill.level ? { level: skill.level } : {}),
      recipes: skill.recipes,
      reason,
    })),
    enabledAdvancedTools: [],
    selectorReason: `Deterministic fast path selected ${chosen.map((item) => item.skill.name).join(", ")}.`,
    injectedContext: "",
  };
}

async function buildSkillSelectorCandidateBundle(
  run: Pick<AgentRunLedgerRecord, "prompt">,
  policy: AgentSkillRuntimePolicy,
): Promise<SkillSelectorCandidateBundle> {
  const routingPrompt = agentRoutingPrompt(run.prompt);
  const catalogs = listCurriculumCatalogs();
  const curriculumMatches = searchCurriculum({ query: routingPrompt, limit: 5 });
  const curriculumScores = new Map(curriculumMatches.map((match) => [match.id, match.score]));
  const curriculumNodes = curriculumMatches.slice(0, 2).map(
    (match): AgentCurriculumSelectionItem => ({
      id: match.id,
      source: match.source,
      stage: match.stage,
      edition: match.edition,
      book: match.book,
      chapter: match.chapter,
      ...(match.section ? { section: match.section } : {}),
      skillIds: match.skillIds,
      recipeIds: match.recipeIds,
      visualProfiles: match.visualProfiles,
      reason: `Matched ${match.matchedFields.slice(0, 4).join(", ") || "curriculum index"} with score ${match.score}.`,
    }),
  );
  const allowed = policy.allowedSkillNames?.length
    ? new Set(policy.allowedSkillNames.map((name) => name.toLowerCase()))
    : null;
  const availableSkills = filterBusinessReadyAgentSkills(await listAvailableAgentSkills()).filter(
    (skill) => !allowed || allowed.has(skill.name.toLowerCase()),
  );
  const availableByName = new Map(availableSkills.map((skill) => [skill.name.toLowerCase(), skill]));
  const curriculumSkillNames = curriculumNodes.flatMap((node) => node.skillIds);
  const curriculumRecipeNames = curriculumNodes.flatMap((node) => node.recipeIds);
  const directSearchedSkills = filterBusinessReadyAgentSkills(
    await searchAvailableAgentSkills({ query: routingPrompt, limit: 12 }),
  ).filter((skill) => !allowed || allowed.has(skill.name.toLowerCase()));
  const directSkillMatches = new Map(directSearchedSkills.map((skill) => [skill.name.toLowerCase(), skill]));
  const skillSearchQuery = [routingPrompt, ...curriculumSkillNames, ...curriculumRecipeNames]
    .filter(Boolean)
    .join("\n");
  const searchedSkills = filterBusinessReadyAgentSkills(
    await searchAvailableAgentSkills({ query: skillSearchQuery, limit: 12 }),
  );
  const candidates = new Map<string, AgentSkillSummary>();
  for (const skill of directSearchedSkills) {
    candidates.set(skill.name.toLowerCase(), skill);
  }
  for (const name of curriculumSkillNames) {
    const skill = availableByName.get(name.toLowerCase());
    if (skill) candidates.set(skill.name.toLowerCase(), skill);
  }
  for (const skill of searchedSkills) {
    if (!allowed || allowed.has(skill.name.toLowerCase())) candidates.set(skill.name.toLowerCase(), skill);
  }
  for (const skill of availableSkills) {
    if (candidates.size >= 12) break;
    if (skill.category && curriculumNodes.some((node) => node.skillIds.includes(skill.name)))
      candidates.set(skill.name.toLowerCase(), skill);
  }
  const skillBriefs = await Promise.all(
    [...candidates.values()].slice(0, 12).map(async (skill) => {
      const relatedNodes = curriculumNodes.filter((node) => node.skillIds.includes(skill.name));
      const visualProfiles = [
        ...(policy.visualProfile ? [policy.visualProfile] : []),
        ...relatedNodes.flatMap((node) => node.visualProfiles),
      ];
      let constraintsBrief: string[] = [];
      try {
        const activated = await activateAgentSkill(skill.name);
        constraintsBrief = extractAgentSkillConstraintBrief(activated.markdown);
      } catch (caughtError) {
        logger.debug("constraint_brief_load_failed", "AGENT_SKILL_CONSTRAINT_LOAD_FAILED", {
          error: caughtError,
          skillName: skill.name,
        });
        constraintsBrief = [];
      }
      return createAgentSkillBrief(skill, {
        curriculumIds: relatedNodes.map((node) => node.id),
        visualProfiles,
        constraintsBrief,
      });
    }),
  );
  return {
    context: {
      catalogs,
      curriculumNodes,
      skillBriefs,
      allowedSkillNames: policy.allowedSkillNames,
      ...(policy.visualProfile ? { visualProfile: policy.visualProfile } : {}),
    },
    curriculumScores,
    directSkillMatches,
    availableByName,
  };
}

export function skillRuntimePolicyFromPrompt(prompt: string): AgentSkillRuntimePolicy {
  const disabled = /Agent Skills are disabled for this run|本轮已关闭 Agent Skills/.test(prompt);
  if (disabled)
    return {
      enabled: false,
      autoActivate: false,
      allowedSkillNames: [],
      visualProfile: parseLastPolicyValue(prompt, [/Visual profile:\s*([^.\n]+)/g, /可视化表达策略：([^。\n]+)/g]),
    };
  const autoActivateValue = parseLastPolicyValue(prompt, [/Automatic loading:\s*([^.\n]+)/g, /自动加载：([^。\n]+)/g]);
  const allowedSkillsValue = parseLastPolicyValue(prompt, [
    /Allowed skills:\s*([^.\n]+)/g,
    /允许使用的技能：([^。\n]+)/g,
  ]);
  return {
    enabled: true,
    autoActivate: !/disabled|关闭/i.test(autoActivateValue ?? "enabled"),
    allowedSkillNames: allowedSkillsValue ? parseAllowedSkillNames(allowedSkillsValue) : null,
    visualProfile: parseLastPolicyValue(prompt, [/Visual profile:\s*([^.\n]+)/g, /可视化表达策略：([^。\n]+)/g]),
  };
}

function parseLastPolicyValue(prompt: string, patterns: RegExp[]) {
  let value: string | undefined;
  for (const pattern of patterns) {
    for (const match of prompt.matchAll(pattern)) {
      const candidate = match[1]?.trim();
      if (candidate) value = candidate;
    }
  }
  return value;
}

function parseAllowedSkillNames(value: string) {
  return value
    .split(/[,，、]/)
    .map((name) => name.trim())
    .filter(Boolean);
}

function skillSelectionToolsDisabled(disabledToolNames: readonly FunctionCallToolName[] | undefined) {
  const disabled = new Set(disabledToolNames ?? []);
  return ["listSkills", "searchSkills", "loadSkill"].some((toolName) => disabled.has(toolName as FunctionCallToolName));
}

export function skillSelectorSystemPrompt(locale?: AgentRunLedgerRecord["locale"]) {
  if (isEnglishLocale(locale)) {
    return [
      "You are GeoChat's temporary SkillSelector.",
      "Your job is to choose from a compact Candidate Skill Context before the main agent solves the problem.",
      "The backend has already run the deterministic list/search/load pipeline: curriculum search, skill inventory filtering, skill search, and short SKILL.md constraint extraction. Do not ask for tools and do not invent skills outside the provided skillBriefs.",
      "Default to one precise domain skill. Add one secondary skill only when it contributes a distinct orthogonal capability such as animation or verification. Never select a broad parent merely to accompany a precise child skill.",
      "The main agent must not receive the full catalog. The backend will load selected SKILL.md files and build the compressed guidance after your choice.",
      "Do not solve the problem. Do not plan concrete GeoGebra command batches. Do not include chain-of-thought.",
      "Fill the requested structured output fields with a compact selection.",
      "Select at most two curriculum nodes and at most two skills. If the base GeoGebra workflow is sufficient, use status not_needed; skills must supplement rather than replace the base drawing workflow.",
    ].join("\n");
  }
  return [
    "你是 GeoChat 的临时 SkillSelector。",
    "你的任务是在主 agent 解题前，从压缩 Candidate Skill Context 中选择技能。",
    "后端已经用代码完成确定性的 list/search/load 流程：教材章节检索、技能库存过滤、技能检索，以及从 SKILL.md 提取短约束。不要请求工具，也不要选择 skillBriefs 之外的技能。",
    "默认只选择一个最精确的领域技能；仅当第二个技能提供动画、验证等独立正交能力时才追加。不要为了陪衬精确子技能而选择宽泛父技能。",
    "主 agent 不应收到完整技能目录；后端会在你选择后读取对应 SKILL.md 并生成压缩指导。",
    "不要解题，不要规划具体 GeoGebra 命令批次，不要输出思维链。",
    "按请求的结构化输出字段返回精简的选择结果。",
    "最多选择两个教材节点和两个技能；基础 GeoGebra 工作流已足够时返回 status=not_needed。技能只能补充领域约束，不能替代基础作图流程。",
  ].join("\n");
}

function skillSelectorUserPrompt(input: {
  prompt: string;
  locale?: AgentRunLedgerRecord["locale"];
  attachmentCount: number;
  policy: AgentSkillRuntimePolicy;
  candidateContext: SkillSelectorCandidateContext;
}) {
  const allowedSkills = input.policy.allowedSkillNames?.length
    ? input.policy.allowedSkillNames.join(", ")
    : "all available skills";
  const contextJson = JSON.stringify(input.candidateContext, null, 2);
  if (isEnglishLocale(input.locale)) {
    return [
      `Locale: ${input.locale ?? "unknown"}`,
      `Attachment count: ${input.attachmentCount}`,
      `Allowed skills: ${allowedSkills}`,
      `Visual profile: ${input.policy.visualProfile ?? "unspecified"}`,
      "",
      "Candidate Skill Context:",
      contextJson,
      "",
      "Problem:",
      agentRoutingPrompt(input.prompt),
    ].join("\n");
  }
  return [
    `语言：${input.locale ?? "unknown"}`,
    `附件数量：${input.attachmentCount}`,
    `允许技能：${allowedSkills}`,
    `可视化表达策略：${input.policy.visualProfile ?? "未指定"}`,
    "",
    "Candidate Skill Context：",
    contextJson,
    "",
    "题目：",
    agentRoutingPrompt(input.prompt),
  ].join("\n");
}

function normalizeSkillSelectionPacket(value: unknown, policy: AgentSkillRuntimePolicy): AgentSkillSelectionPacket {
  const record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const curriculumNodes = Array.isArray(record.curriculumNodes)
    ? record.curriculumNodes
        .map(normalizeSelectedCurriculumNode)
        .filter((item): item is AgentCurriculumSelectionItem => Boolean(item))
        .slice(0, 2)
    : [];
  const selectedSkills = Array.isArray(record.selectedSkills)
    ? record.selectedSkills
        .map(normalizeSelectedSkill)
        .filter((skill): skill is AgentSkillSelectionItem => Boolean(skill))
        .slice(0, 2)
    : [];
  const status = selectedSkills.length || curriculumNodes.length ? "selected" : "not_needed";
  return {
    status,
    visualProfile: policy.visualProfile,
    curriculumNodes,
    selectedSkills,
    enabledAdvancedTools: [],
    selectorReason:
      stringValue(record.selectorReason) ??
      (status === "selected" ? "A matching skill was selected." : "No skill was clearly needed."),
    injectedContext: stringValue(record.injectedContext) ?? "",
  };
}

function failedSkillSelectionPacket(
  _context: SkillSelectorCandidateContext,
  policy: AgentSkillRuntimePolicy,
  error?: unknown,
): AgentSkillSelectionPacket {
  return {
    status: "failed",
    visualProfile: policy.visualProfile,
    curriculumNodes: [],
    selectedSkills: [],
    loadedSkills: [],
    failedSkillLoads: [],
    enabledAdvancedTools: [],
    selectorReason:
      "Temporary skill selector failed; continue with the base GeoGebra workflow without injecting candidate skills.",
    injectedContext: "",
    error: error instanceof Error ? error.message : error ? String(error) : undefined,
  };
}

async function enrichSkillSelectionPacket(
  packet: AgentSkillSelectionPacket,
  policy: AgentSkillRuntimePolicy,
  candidateContext?: SkillSelectorCandidateContext,
  locale?: AgentRunLedgerRecord["locale"],
): Promise<AgentSkillSelectionPacket> {
  if (!packet.selectedSkills.length && !packet.curriculumNodes.length) return packet;
  const allowed = policy.allowedSkillNames?.length
    ? new Set(policy.allowedSkillNames.map((name) => name.toLowerCase()))
    : null;
  const summaries = new Map(
    filterBusinessReadyAgentSkills(await listAvailableAgentSkills()).map((skill) => [skill.name.toLowerCase(), skill]),
  );
  const curriculumNodes = packet.curriculumNodes
    .map((selected): AgentCurriculumSelectionItem | undefined => {
      try {
        const item = loadCurriculumNode(selected.id);
        return {
          id: item.id,
          source: item.source,
          stage: item.stage,
          edition: item.edition,
          book: item.book,
          chapter: item.chapter,
          ...(item.section ? { section: item.section } : {}),
          skillIds: item.skillIds,
          recipeIds: item.recipeIds,
          visualProfiles: item.visualProfiles,
          reason: selected.reason,
        };
      } catch (caughtError) {
        logger.debug("curriculum_item_normalize_failed", "AGENT_CURRICULUM_ITEM_INVALID", {
          error: caughtError,
          curriculumId: selected.id,
        });
        return undefined;
      }
    })
    .filter((item): item is AgentCurriculumSelectionItem => Boolean(item));
  const selectedSkillInputs = packet.selectedSkills.length
    ? packet.selectedSkills
    : candidateSkillSelectionsFromCurriculum(curriculumNodes, summaries, allowed, candidateContext);
  const selectedSkills = selectedSkillInputs
    .map((selected): AgentSkillSelectionItem | undefined => {
      const summary = summaries.get(selected.name.toLowerCase());
      if (!summary || (allowed && !allowed.has(summary.name.toLowerCase()))) return undefined;
      const enriched: AgentSkillSelectionItem = {
        name: summary.name,
        recipes: summary.recipes,
        reason: selected.reason,
      };
      if (summary.category) enriched.category = summary.category;
      if (summary.parent) enriched.parent = summary.parent;
      if (summary.level) enriched.level = summary.level;
      return enriched;
    })
    .filter((skill): skill is AgentSkillSelectionItem => Boolean(skill));
  const activatedSkills = await Promise.all(
    selectedSkills.map(async (skill) => {
      try {
        const activated = await activateAgentSkill(skill.name);
        return activated
          ? { ok: true as const, skill: activated }
          : { ok: false as const, name: skill.name, error: "Skill definition was not found." };
      } catch (caughtError) {
        logger.warn("skill_activation_failed", "AGENT_SKILL_ACTIVATION_FAILED", {
          error: caughtError,
          skillName: skill.name,
        });
        return {
          ok: false as const,
          name: skill.name,
          error: caughtError instanceof Error ? caughtError.message : String(caughtError),
        };
      }
    }),
  );
  const loadedSkillDefinitions = activatedSkills.flatMap((result) => (result.ok ? [result.skill] : []));
  const loadedSkills = loadedSkillDefinitions.map(({ name, source, maturity }) => ({ name, source, maturity }));
  const failedSkillLoads = activatedSkills.flatMap((result) =>
    !result.ok ? [{ name: result.name, error: result.error }] : [],
  );
  const enabledAdvancedTools = enabledAdvancedToolsFromActivatedSkills(loadedSkillDefinitions);
  if (!selectedSkills.length) {
    if (curriculumNodes.length) {
      return {
        ...packet,
        status: "selected",
        curriculumNodes,
        selectedSkills: [],
        loadedSkills: [],
        failedSkillLoads: [],
        enabledAdvancedTools: [],
        injectedContext: buildSkillSelectionInjectedContext({
          locale,
          activatedSkills: [],
        }),
      };
    }
    return {
      ...packet,
      status: "not_needed",
      curriculumNodes,
      selectedSkills: [],
      loadedSkills: [],
      failedSkillLoads: [],
      enabledAdvancedTools: [],
      selectorReason: "The selector did not return a valid allowed skill.",
      injectedContext: "",
    };
  }
  const status =
    loadedSkills.length || curriculumNodes.length ? "selected" : failedSkillLoads.length ? "failed" : "not_needed";
  return {
    ...packet,
    status,
    curriculumNodes,
    selectedSkills,
    loadedSkills,
    failedSkillLoads,
    enabledAdvancedTools,
    injectedContext: buildSkillSelectionInjectedContext({
      locale,
      activatedSkills: loadedSkillDefinitions,
    }),
  };
}

function candidateSkillSelectionsFromCurriculum(
  curriculumNodes: readonly AgentCurriculumSelectionItem[],
  summaries: ReadonlyMap<string, AgentSkillSummary>,
  allowed: Set<string> | null,
  candidateContext?: SkillSelectorCandidateContext,
) {
  const candidateNames = [
    ...curriculumNodes.flatMap((node) => node.skillIds),
    ...(candidateContext?.skillBriefs.map((skill) => skill.name) ?? []),
  ];
  const selections: AgentSkillSelectionItem[] = [];
  for (const name of candidateNames) {
    const summary = summaries.get(name.toLowerCase());
    if (!summary || (allowed && !allowed.has(summary.name.toLowerCase()))) continue;
    if (selections.some((selection) => selection.name.toLowerCase() === summary.name.toLowerCase())) continue;
    selections.push({
      name: summary.name,
      ...(summary.category ? { category: summary.category } : {}),
      ...(summary.parent ? { parent: summary.parent } : {}),
      ...(summary.level ? { level: summary.level } : {}),
      recipes: summary.recipes,
      reason: "Selected from matched curriculum node skillIds.",
    });
    if (selections.length >= 2) break;
  }
  return selections;
}

function enabledAdvancedToolsFromActivatedSkills(skills: readonly { advancedTools: readonly string[] }[]) {
  const registered = new Set<string>(getAdvancedDrawingToolDefinitions().map((definition) => definition.name));
  return [...new Set(skills.flatMap((skill) => skill.advancedTools))].filter((name) => registered.has(name)).sort();
}

function buildSkillSelectionInjectedContext(input: {
  locale?: AgentRunLedgerRecord["locale"];
  activatedSkills: readonly { name: string; markdown: string }[];
}) {
  const sections = input.activatedSkills
    .slice(0, 2)
    .map((skill) => {
      const guidance = extractAgentSkillActionableGuidance(skill.markdown, 900);
      if (!guidance) return "";
      const heading = isEnglishLocale(input.locale)
        ? `### Skill guidance: ${skill.name}`
        : `### 技能指导：${skill.name}`;
      return `${heading}\n${guidance}`;
    })
    .filter(Boolean);
  if (isEnglishLocale(input.locale)) {
    return [
      ...sections,
      "These constraints supplement the base GeoGebra workflow; when they conflict, preserve a verifiable dependency-based construction.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  return [...sections, "这些约束只补充基础 GeoGebra 工作流；发生冲突时，优先保持可验证、基于依赖关系的构造。"]
    .filter(Boolean)
    .join("\n\n");
}

function normalizeSelectedCurriculumNode(value: unknown): AgentCurriculumSelectionItem | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const id = stringValue(record.id);
  if (!id) return undefined;
  return {
    id,
    source: "pep",
    stage: "senior",
    edition: "人教A版",
    book: "",
    chapter: "",
    skillIds: [],
    recipeIds: [],
    visualProfiles: [],
    reason: stringValue(record.reason) ?? "Matched by the temporary skill selector.",
  };
}

function normalizeSelectedSkill(value: unknown): AgentSkillSelectionItem | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const name = stringValue(record.name);
  if (!name) return undefined;
  return {
    name,
    ...(stringValue(record.category) ? { category: stringValue(record.category) } : {}),
    ...(stringValue(record.parent) ? { parent: stringValue(record.parent) } : {}),
    ...(typeof record.level === "number" && Number.isFinite(record.level) ? { level: Math.floor(record.level) } : {}),
    recipes: Array.isArray(record.recipes)
      ? record.recipes.filter((recipe): recipe is string => typeof recipe === "string")
      : [],
    reason: stringValue(record.reason) ?? "Selected by the temporary skill selector.",
  };
}

export function formatSkillSelectionPacketPrompt(
  packet: AgentSkillSelectionPacket,
  locale?: AgentRunLedgerRecord["locale"],
) {
  if (
    packet.status !== "selected" ||
    (!packet.selectedSkills.length && !packet.enabledAdvancedTools.length && !packet.injectedContext)
  ) {
    if (packet.status === "failed") {
      return isEnglishLocale(locale)
        ? "Skill preselection was unavailable. Continue with the base GeoGebra workflow and do not inject guessed skills."
        : "技能预选不可用。本轮直接使用基础 GeoGebra 工作流，不注入猜测的技能。";
    }
    return "";
  }
  if (isEnglishLocale(locale)) {
    return [
      "[Agent Skill supplement]",
      packet.selectedSkills.length
        ? ["Selected skills:", ...packet.selectedSkills.map((skill) => `- ${skill.name}: ${skill.reason}`)].join("\n")
        : "",
      packet.enabledAdvancedTools.length ? `Available advanced tools: ${packet.enabledAdvancedTools.join(", ")}.` : "",
      packet.injectedContext,
      "Use this supplement only for domain constraints. The base GeoGebra construction and verification workflow remains authoritative.",
    ]
      .filter(Boolean)
      .join("\n");
  }
  return [
    "【Agent Skill 补充】",
    packet.selectedSkills.length
      ? ["已选技能：", ...packet.selectedSkills.map((skill) => `- ${skill.name}：${skill.reason}`)].join("\n")
      : "",
    packet.enabledAdvancedTools.length ? `可用高级工具：${packet.enabledAdvancedTools.join("、")}。` : "",
    packet.injectedContext,
    "技能只补充领域约束，基础 GeoGebra 构造与验证流程仍具有优先级。",
  ]
    .filter(Boolean)
    .join("\n");
}

function isEnglishLocale(locale: AgentRunLedgerRecord["locale"] | undefined) {
  return locale === "en-US";
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.trim() ? value : undefined;
}
