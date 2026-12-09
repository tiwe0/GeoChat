import { requiresFunctionCallApproval } from "./functioncall-registry";
import type { FunctionCallToolName } from "./functioncalls";
import type { AgentRunLocale, AgentRunToolRecord } from "./run-ledger";

export type AgentWorkflowPhase = "needs_canvas_read" | "planning" | "writing" | "verifying" | "explaining";

export type AgentWorkflowState = {
  phase: AgentWorkflowPhase;
  hasInitialCanvasRead: boolean;
  hasCommandReferenceSearch: boolean;
  hasGeometryPlan: boolean;
  hasCanvasWrite: boolean;
  hasVerificationAfterWrite: boolean;
};

export type AgentWorkflowDecision = {
  allowed: boolean;
  reason?: string;
};

const explanationTools = new Set<FunctionCallToolName>([
  "showSolutionSteps",
  "showTeachingHint",
  "showAnimationGuide",
  "showChoiceAnalysis",
  "showSelectedElements",
]);
export const agentWorkflowCanvasMutationTools = new Set<FunctionCallToolName>([
  "executeGeoGebraCommands",
  "configureGeoGebraAnimation",
  "controlGeoGebraAnimation",
  "setTextStyle",
]);
export const agentWorkflowCanvasVerificationTools = new Set<FunctionCallToolName>([
  "getCanvasContext",
  "getPNGBase64",
  "inspectGeoGebraObjects",
  "sceneReport",
  "checkLayout",
  "captureFrames",
]);
const blackboardTools = new Set<FunctionCallToolName>(["readBlackboard", "patchBlackboard"]);
const skillTools = new Set<FunctionCallToolName>(["listSkills", "searchSkills", "loadSkill"]);

const allowedToolsByPhase = {
  needs_canvas_read: new Set<FunctionCallToolName>([
    "readBlackboard",
    "patchBlackboard",
    "listSkills",
    "searchSkills",
    "loadSkill",
    "getCanvasContext",
  ]),
  planning: new Set<FunctionCallToolName>([
    "searchGeoGebraCommands",
    "readBlackboard",
    "patchBlackboard",
    "listSkills",
    "searchSkills",
    "loadSkill",
    "createGeometryPlan",
    "executeAdvancedDrawingCommand",
    "executeGeoGebraCommands",
    "configureGeoGebraAnimation",
    "controlGeoGebraAnimation",
    "inspectGeoGebraObjects",
    "sceneReport",
    "checkLayout",
    "captureFrames",
    "setTextStyle",
    "resetCanvas",
    "getCanvasContext",
    "getPNGBase64",
    "showSolutionSteps",
    "showTeachingHint",
    "showAnimationGuide",
    "showChoiceAnalysis",
    "showSelectedElements",
    "setFinished",
    "setPerspective",
  ]),
  writing: new Set<FunctionCallToolName>([]),
  verifying: new Set<FunctionCallToolName>(agentWorkflowCanvasVerificationTools),
  explaining: new Set<FunctionCallToolName>([
    "searchGeoGebraCommands",
    "readBlackboard",
    "patchBlackboard",
    "listSkills",
    "searchSkills",
    "loadSkill",
    "createGeometryPlan",
    "executeAdvancedDrawingCommand",
    "executeGeoGebraCommands",
    "configureGeoGebraAnimation",
    "controlGeoGebraAnimation",
    "inspectGeoGebraObjects",
    "sceneReport",
    "checkLayout",
    "captureFrames",
    "setTextStyle",
    "resetCanvas",
    "getCanvasContext",
    "getPNGBase64",
    "showSolutionSteps",
    "showTeachingHint",
    "showAnimationGuide",
    "showChoiceAnalysis",
    "showSelectedElements",
    "setFinished",
    "setPerspective",
  ]),
} satisfies Record<AgentWorkflowPhase, Set<FunctionCallToolName>>;

export function createInitialAgentWorkflowState(): AgentWorkflowState {
  return {
    phase: "needs_canvas_read",
    hasInitialCanvasRead: false,
    hasCommandReferenceSearch: false,
    hasGeometryPlan: false,
    hasCanvasWrite: false,
    hasVerificationAfterWrite: false,
  };
}

export function evaluateFunctionCallApproval(
  toolName: FunctionCallToolName,
  args: unknown,
  locale: AgentRunLocale = "zh-CN",
): AgentWorkflowDecision {
  if (!requiresFunctionCallApproval(toolName)) return { allowed: true };
  const confirmed = Boolean(
    args && typeof args === "object" && !Array.isArray(args) && (args as Record<string, unknown>).confirmed === true,
  );
  return confirmed
    ? { allowed: true }
    : {
        allowed: false,
        reason:
          locale === "en-US"
            ? "This action clears the current canvas and requires explicit user confirmation."
            : "该操作会清空当前画布，需要用户明确确认后才能执行。",
      };
}

export function evaluateAgentWorkflowToolCall(
  state: AgentWorkflowState,
  toolName: FunctionCallToolName,
): AgentWorkflowDecision {
  const allowedTools = allowedToolsByPhase[state.phase];
  if (!allowedTools.has(toolName)) {
    if (state.phase === "needs_canvas_read") {
      return {
        allowed: false,
        reason: "工作流要求第一步必须读取 GeoGebra 画布上下文。",
      };
    }
    if (state.phase === "verifying") {
      return {
        allowed: false,
        reason:
          "画布写入后必须先通过 getCanvasContext、getPNGBase64 或 inspectGeoGebraObjects 验证，再继续构造或生成解释。",
      };
    }
    return {
      allowed: false,
      reason: `当前工作流阶段 ${state.phase} 不允许调用 ${toolName}。`,
    };
  }
  if (state.hasCanvasWrite && !state.hasVerificationAfterWrite && !agentWorkflowCanvasVerificationTools.has(toolName)) {
    return {
      allowed: false,
      reason:
        "画布写入后必须先通过 getCanvasContext、getPNGBase64 或 inspectGeoGebraObjects 验证，再继续构造或生成解释。",
    };
  }
  return { allowed: true };
}

export function advanceAgentWorkflowState(
  state: AgentWorkflowState,
  toolName: FunctionCallToolName,
  succeeded: boolean,
): AgentWorkflowState {
  if (!succeeded) return state;
  if (toolName === "getCanvasContext") {
    return {
      ...state,
      phase: state.hasCanvasWrite ? "explaining" : "planning",
      hasInitialCanvasRead: true,
      hasVerificationAfterWrite: state.hasCanvasWrite ? true : state.hasVerificationAfterWrite,
    };
  }
  if (agentWorkflowCanvasVerificationTools.has(toolName)) {
    return {
      ...state,
      phase: state.hasCanvasWrite ? "explaining" : state.phase,
      hasVerificationAfterWrite: state.hasCanvasWrite ? true : state.hasVerificationAfterWrite,
    };
  }
  if (agentWorkflowCanvasMutationTools.has(toolName)) {
    return {
      ...state,
      phase: "verifying",
      hasCanvasWrite: true,
      hasVerificationAfterWrite: false,
    };
  }
  if (toolName === "resetCanvas") {
    return state.phase === "needs_canvas_read"
      ? state
      : {
          ...state,
          phase: "planning",
          hasCanvasWrite: false,
          hasVerificationAfterWrite: true,
        };
  }
  if (toolName === "searchGeoGebraCommands") {
    return state.phase === "needs_canvas_read"
      ? state
      : { ...state, phase: "planning", hasCommandReferenceSearch: true };
  }
  if (toolName === "createGeometryPlan" || toolName === "executeAdvancedDrawingCommand") {
    return state.phase === "needs_canvas_read" ? state : { ...state, phase: "planning", hasGeometryPlan: true };
  }
  if (toolName === "setPerspective") {
    return state.phase === "needs_canvas_read" ? state : { ...state, phase: "planning" };
  }
  if (explanationTools.has(toolName)) {
    return {
      ...state,
      phase: "explaining",
    };
  }
  if (blackboardTools.has(toolName)) {
    return state.phase === "needs_canvas_read" ? state : { ...state };
  }
  if (skillTools.has(toolName)) {
    return state.phase === "needs_canvas_read" ? state : { ...state };
  }
  return state.phase === "needs_canvas_read" ? state : { ...state, phase: "planning" };
}

export function deriveAgentWorkflowStateFromTools(
  tools: readonly Pick<AgentRunToolRecord, "toolName" | "status">[],
): AgentWorkflowState {
  return tools.reduce(
    (state, toolRecord) => advanceAgentWorkflowState(state, toolRecord.toolName, toolRecord.status === "succeeded"),
    createInitialAgentWorkflowState(),
  );
}

export function evaluateAgentWorkflowToolRecord(
  tools: readonly Pick<AgentRunToolRecord, "toolCallId" | "toolName" | "status">[],
  toolRecord: Pick<AgentRunToolRecord, "toolCallId" | "toolName">,
) {
  const priorTools = tools.filter((item) => item.toolCallId !== toolRecord.toolCallId);
  return evaluateAgentWorkflowToolCall(deriveAgentWorkflowStateFromTools(priorTools), toolRecord.toolName);
}
