import { jsonSchema, tool, type Tool } from "ai";
import {
  getFunctionCallModelInputJsonSchema,
  getFunctionCallPlanningToolNames,
  getFunctionCallSpec,
  isFunctionCallBackendExecutable,
  type FunctionCallArgsByName,
  type FunctionCallToolName,
} from "@geochat-ai/app/functioncalls";
import type { AgentRunLedgerRecord } from "@geochat-ai/app/agent-run";
import { skillRuntimePolicyFromPrompt, type AgentSkillSelectionPacket } from "./skill-selector";
import { validateNativeToolInput, type NativeToolPolicyContext } from "./native-tool-policy";

export type BackendPlanningToolsOptions = {
  supportsImages?: boolean;
  skillsEnabled?: boolean;
  executeBackendTool?: (
    toolName: FunctionCallToolName,
    args: unknown,
    context: { toolCallId: string },
  ) => Promise<unknown>;
};

const NON_VISION_VISUAL_INSPECTION_NOTE =
  "Current model does not support image input; use sceneReport and checkLayout for structured inspection.";

export function createBackendPlanningTools(
  locale?: AgentRunLedgerRecord["locale"],
  disabledToolNames: readonly FunctionCallToolName[] = [],
  skillSelection?: AgentSkillSelectionPacket,
  run?: Pick<AgentRunLedgerRecord, "tools"> & Partial<Pick<AgentRunLedgerRecord, "prompt">>,
  options: BackendPlanningToolsOptions = {},
) {
  const disabled = new Set(disabledToolNames);
  const prompt = run && "prompt" in run && typeof run.prompt === "string" ? run.prompt : "";
  const activeSkillNames = collectActiveSkillNames(skillSelection);
  return Object.fromEntries(
    getFunctionCallPlanningToolNames()
      .filter((toolName) => shouldExposeSkillDiscoveryTool(toolName, skillSelection, prompt, options.skillsEnabled))
      .filter(
        (toolName) =>
          toolName !== "executeAdvancedDrawingCommand" || Boolean(skillSelection?.enabledAdvancedTools.length),
      )
      .filter((toolName) => !disabled.has(toolName))
      .map((toolName) => [
        toolName,
        createBackendPlanningTool(
          toolName,
          locale,
          skillSelection,
          {
            prompt,
            locale,
            activeSkillNames,
          },
          options,
        ),
      ]),
  ) as Record<FunctionCallToolName, ReturnType<typeof createBackendPlanningTool>>;
}

function collectActiveSkillNames(skillSelection?: AgentSkillSelectionPacket): string[] {
  if (!skillSelection) return [];
  const names = new Set<string>();
  for (const skill of skillSelection.selectedSkills) {
    if (skill.name.trim()) names.add(skill.name.trim());
  }
  for (const skill of skillSelection.loadedSkills ?? []) {
    if (skill.name.trim()) names.add(skill.name.trim());
  }
  return [...names];
}

function shouldExposeSkillDiscoveryTool(
  toolName: FunctionCallToolName,
  skillSelection: AgentSkillSelectionPacket | undefined,
  prompt: string,
  skillsEnabled?: boolean,
) {
  if (!["listSkills", "searchSkills", "loadSkill"].includes(toolName)) return true;
  if (!skillSelection) return true;
  if (skillSelection.status !== "disabled") return true;
  return skillsEnabled ?? skillRuntimePolicyFromPrompt(prompt).enabled;
}

function createBackendPlanningTool<TToolName extends FunctionCallToolName>(
  toolName: TToolName,
  locale?: AgentRunLedgerRecord["locale"],
  skillSelection?: AgentSkillSelectionPacket,
  policyContext: NativeToolPolicyContext = { prompt: "", locale },
  options: BackendPlanningToolsOptions = {},
): Tool {
  const spec = getFunctionCallSpec(toolName, locale);
  const execute =
    options.executeBackendTool && isFunctionCallBackendExecutable(toolName)
      ? async (args: unknown, context: { toolCallId: string }) => options.executeBackendTool!(toolName, args, context)
      : undefined;
  const toModelOutput = buildToolModelOutputMapper(toolName, options.supportsImages === true);
  return tool({
    title: spec.display.label,
    description: spec.description,
    inputSchema: jsonSchema<FunctionCallArgsByName[TToolName]>(
      asAiSdkJsonSchema(modelToolInputSchemaForRun(toolName, locale, skillSelection)),
      {
        validate: (value) => validateNativeToolInput(toolName, value, policyContext),
      },
    ),
    // Keep execution policy visible to tracing/telemetry consumers without
    // mixing it into the model-facing description. The backend still enforces
    // these values independently when the request is executed.
    metadata: {
      source: "geochat-functioncall-registry",
      executor: spec.executor,
      sideEffectLevel: spec.sideEffectLevel,
      approvalRequired: spec.approvalRequired ?? false,
      idempotency:
        spec.idempotency ??
        (spec.sideEffectLevel === "read"
          ? "idempotent"
          : spec.sideEffectLevel === "destructive"
            ? "non_idempotent"
            : "best_effort"),
      errorCodes: [...(spec.errorCodes ?? ["VALIDATION_ERROR", "EXECUTION_ERROR", "TIMEOUT", "CANCELLED"])],
      timeoutMs: spec.timeoutMs,
      rollbackPolicy: spec.rollbackPolicy,
    },
    ...(spec.approvalRequired ? { needsApproval: true } : {}),
    ...(toModelOutput ? { toModelOutput } : {}),
    // Backend tools execute inside ToolLoopAgent. Renderer tools intentionally
    // omit execute so AI SDK UI can deliver them through onToolCall/addToolOutput.
    outputSchema: jsonSchema({ type: "object", additionalProperties: true }),
    ...(execute ? { execute } : {}),
  } as any) as Tool;
}

function buildToolModelOutputMapper(toolName: FunctionCallToolName, supportsImages: boolean) {
  if (toolName === "getPNGBase64") {
    return ({ output }: { output: unknown }) => formatSingleImageToolOutput(output, supportsImages);
  }
  if (toolName === "captureFrames") {
    return ({ output }: { output: unknown }) => formatCaptureFramesToolOutput(output, supportsImages);
  }
  if (toolName === "executeGeoGebraCommands") {
    return ({ output }: { output: unknown }) => formatExecuteGeoGebraCommandsOutput(output);
  }
  return undefined;
}

function formatSingleImageToolOutput(output: unknown, supportsImages: boolean) {
  const root = asRecord(output);
  const nested = asRecord(root.result);
  const base64 = extractBase64Image(root) ?? extractBase64Image(nested);
  const mediaType = extractMediaType(root) ?? extractMediaType(nested) ?? "image/png";
  const sanitizedMeta = stripImageFields({
    ok: root.ok !== false && nested.ok !== false,
    ...nested,
    ...omitKey(root, "result"),
  });

  if (!supportsImages) {
    return {
      type: "json" as const,
      value: {
        ...sanitizedMeta,
        visualInspectionNote: NON_VISION_VISUAL_INSPECTION_NOTE,
      },
    };
  }

  if (!base64) {
    return {
      type: "json" as const,
      value: sanitizedMeta,
    };
  }

  return {
    type: "content" as const,
    value: [
      { type: "text" as const, text: JSON.stringify(sanitizedMeta) },
      {
        type: "file" as const,
        mediaType,
        data: { type: "data" as const, data: base64 },
      },
    ],
  };
}

function formatCaptureFramesToolOutput(output: unknown, supportsImages: boolean) {
  const root = asRecord(output);
  const nested = asRecord(root.result);
  const rawFrames = Array.isArray(root.frames) ? root.frames : Array.isArray(nested.frames) ? nested.frames : [];

  const frameMeta: Array<Record<string, unknown>> = [];
  const imageBlocks: Array<{
    type: "file";
    mediaType: string;
    data: { type: "data"; data: string };
    filename: string;
  }> = [];

  for (let index = 0; index < rawFrames.length; index += 1) {
    const frame = asRecord(rawFrames[index]);
    const frameIndex = typeof frame.index === "number" ? frame.index : index;
    const base64 = extractBase64Image(frame);
    const mediaType = extractMediaType(frame) ?? "image/png";
    frameMeta.push(stripImageFields(frame));
    if (base64) {
      imageBlocks.push({
        type: "file",
        mediaType,
        data: { type: "data", data: base64 },
        filename: `frame-${frameIndex}.png`,
      });
    }
  }

  const sanitizedMeta = stripImageFields({
    ok: root.ok !== false && nested.ok !== false,
    sampling: root.sampling ?? nested.sampling,
    limitations: root.limitations ?? nested.limitations,
    frameCount: frameMeta.length,
    frames: frameMeta,
    ...(typeof root.error === "string"
      ? { error: root.error }
      : typeof nested.error === "string"
        ? { error: nested.error }
        : {}),
  });

  if (!supportsImages) {
    return {
      type: "json" as const,
      value: {
        ...sanitizedMeta,
        visualInspectionNote: NON_VISION_VISUAL_INSPECTION_NOTE,
      },
    };
  }

  if (!imageBlocks.length) {
    return {
      type: "json" as const,
      value: sanitizedMeta,
    };
  }

  return {
    type: "content" as const,
    value: [{ type: "text" as const, text: JSON.stringify(sanitizedMeta) }, ...imageBlocks],
  };
}

function formatExecuteGeoGebraCommandsOutput(output: unknown) {
  const root = asRecord(output);
  const nested = asRecord(root.result);
  const results = Array.isArray(root.results) ? root.results : Array.isArray(nested.results) ? nested.results : [];
  const canvasAfter = root.canvasAfter ?? nested.canvasAfter ?? root.canvasContext ?? nested.canvasContext;
  const visualCheckHint =
    typeof root.visualCheckHint === "string"
      ? root.visualCheckHint
      : typeof nested.visualCheckHint === "string"
        ? nested.visualCheckHint
        : undefined;
  const failedCommandIndex = root.failedCommandIndex ?? nested.failedCommandIndex;
  const failedCommand = root.failedCommand ?? nested.failedCommand;
  const error =
    typeof root.error === "string" && root.error.trim()
      ? root.error
      : typeof nested.error === "string" && nested.error.trim()
        ? nested.error
        : undefined;

  return {
    type: "json" as const,
    value: {
      ok: root.ok !== false && nested.ok !== false,
      results,
      ...(canvasAfter !== undefined ? { canvasAfter } : {}),
      ...(visualCheckHint ? { visualCheckHint } : {}),
      ...(failedCommandIndex !== undefined && failedCommandIndex !== null ? { failedCommandIndex } : {}),
      ...(failedCommand !== undefined && failedCommand !== null ? { failedCommand } : {}),
      ...(error ? { error } : {}),
    },
  };
}

function extractBase64Image(record: Record<string, unknown>): string | undefined {
  for (const key of ["base64", "dataUrl", "data_url"] as const) {
    const raw = record[key];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("[redacted")) continue;
    const stripped = trimmed.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").trim();
    if (stripped) return stripped;
  }
  return undefined;
}

function extractMediaType(record: Record<string, unknown>): string | undefined {
  if (typeof record.mediaType === "string" && record.mediaType.startsWith("image/")) {
    return record.mediaType;
  }
  for (const key of ["dataUrl", "data_url", "base64"] as const) {
    const raw = record[key];
    if (typeof raw !== "string") continue;
    const match = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(raw.trim());
    if (match?.[1]) return match[1].toLowerCase();
  }
  return undefined;
}

function stripImageFields(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    if (/(base64|dataurl|data_url)/i.test(key)) continue;
    if (typeof value === "string" && value.startsWith("data:image/") && value.length > 512) continue;
    out[key] = value;
  }
  return out;
}

function omitKey(record: Record<string, unknown>, omitted: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== omitted));
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asAiSdkJsonSchema(schema: ReturnType<typeof getFunctionCallModelInputJsonSchema>) {
  // The shared registry intentionally exposes readonly enum arrays. AI SDK's
  // JSONSchema7 type requires mutable arrays even though it only reads the
  // schema, so clone at this package boundary instead of weakening the shared
  // registry contract.
  return structuredClone(schema) as unknown as Parameters<typeof jsonSchema>[0];
}

function modelToolInputSchemaForRun(
  toolName: FunctionCallToolName,
  locale?: AgentRunLedgerRecord["locale"],
  skillSelection?: AgentSkillSelectionPacket,
) {
  const schema = getFunctionCallModelInputJsonSchema(toolName, locale);
  if (toolName === "executeAdvancedDrawingCommand" && skillSelection?.enabledAdvancedTools.length) {
    schema.properties.name = {
      ...schema.properties.name,
      enum: skillSelection.enabledAdvancedTools,
    };
  }
  return schema;
}
