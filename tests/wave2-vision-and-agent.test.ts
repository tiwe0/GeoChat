import { describe, expect, test } from "bun:test";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import type { ModelMessage, UIMessage } from "ai";
import {
  advanceAgentWorkflowState,
  agentWorkflowCanvasMutationTools,
  agentWorkflowCanvasVerificationTools,
  createInitialAgentWorkflowState,
  evaluateAgentWorkflowToolCall,
} from "@geochat-ai/app/agent-policy";
import {
  compactAgentRunLedgerForStorage,
  createAgentRunLedger,
  type AgentRunLedgerRecord,
} from "@geochat-ai/app/agent-run";
import {
  getFunctionCallSpec,
  isFunctionCallArgs,
  isFunctionCallRendererExecutable,
  isFunctionCallToolName,
  requiresFunctionCallApproval,
} from "@geochat-ai/app/functioncalls";
import {
  AGENT_MODEL_REGISTRY,
  CUSTOM_MODEL_MAX_TOOL_STEPS,
  agentModelSupportsReasoning,
  getAgentModelPolicy,
} from "@geochat-ai/app/models";
import { createBackendPlanningTools } from "../backend/src/agent/ai-sdk-tools";
import { executeBackendToolRequest } from "../backend/src/agent/backend-tools";
import { encodeConversationMessagePayload } from "../backend/src/agent/conversation-message-encoder";
import {
  createNativeToolExecutionContext,
  mergeCompletedNativeUITools,
} from "../backend/src/agent/agent-tool-orchestrator";
import {
  createNativeChatResponse,
  lastToolFailed,
  pruneNativeStepMessages,
  resolveAgentModelTemperature,
  systemInstructionsForModel,
  type NativeChatDependencies,
  type NativeChatRequest,
} from "../backend/src/agent/native-chat";
import { validateNativeToolInput } from "../backend/src/agent/native-tool-policy";
import { normalizeToolExecutionResult } from "../src/renderer-react/src/features/agent-run/toolWorker";
import {
  collectPendingToolApprovals,
  shouldAutomaticallyContinueNativeRun,
} from "../src/renderer-react/src/hooks/useAgentRunChat";
import {
  BUILTIN_AGENT_SKILL_NAMES,
  DEFAULT_BUSINESS_AGENT_SKILL_NAMES,
} from "../src/shared/desktop/desktop-config";

const LARGE_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==".repeat(12);

const MOCK_USAGE = {
  inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 3, text: 3, reasoning: 0 },
};

function makeLedgerStore() {
  const ledgers = new Map<string, AgentRunLedgerRecord>();
  const deps: NativeChatDependencies = {
    runs: {
      getLedger: async (runId) => ledgers.get(runId),
      createLedger: async (record) => {
        const created = { ...record, revision: 0 };
        ledgers.set(record.runId, structuredClone(created));
        return created;
      },
      compareAndSwapLedger: async (record, expectedRevision) => {
        const current = ledgers.get(record.runId);
        if (!current || current.revision !== expectedRevision) {
          throw new Error("Agent run ledger revision conflict");
        }
        const next = { ...record, revision: expectedRevision + 1 };
        ledgers.set(record.runId, structuredClone(next));
        return next;
      },
    },
    blackboard: {
      listEntries: async () => [],
      patchEntries: async () => ({ entries: [], changed: 0, archived: 0 }),
    },
  };
  return { deps, ledgers };
}

describe("Wave 2C: Visual/Layout Tools Registration & Workflow Policy", () => {
  test("registers sceneReport, checkLayout, captureFrames, and setTextStyle in FUNCTION_CALL_REGISTRY", () => {
    for (const toolName of ["sceneReport", "checkLayout", "captureFrames", "setTextStyle"] as const) {
      expect(isFunctionCallToolName(toolName)).toBe(true);
      expect(isFunctionCallRendererExecutable(toolName)).toBe(true);
      const zh = getFunctionCallSpec(toolName, "zh-CN");
      const en = getFunctionCallSpec(toolName, "en-US");
      expect(zh.executor).toBe("frontend");
      expect(zh.description.length).toBeGreaterThan(10);
      expect(en.description.length).toBeGreaterThan(10);
      expect(zh.display.label.length).toBeGreaterThan(0);
      expect(en.display.label.length).toBeGreaterThan(0);
    }

    expect(getFunctionCallSpec("sceneReport").sideEffectLevel).toBe("read");
    expect(getFunctionCallSpec("checkLayout").sideEffectLevel).toBe("read");
    expect(getFunctionCallSpec("captureFrames").sideEffectLevel).toBe("read");
    expect(getFunctionCallSpec("setTextStyle").sideEffectLevel).toBe("write");

    expect(isFunctionCallArgs("sceneReport", { include: ["viewport", "style"], objects: ["A"] })).toBe(true);
    expect(isFunctionCallArgs("sceneReport", { include: ["invalid"] })).toBe(false);
    expect(isFunctionCallArgs("checkLayout", { objects: ["caption"] })).toBe(true);
    expect(isFunctionCallArgs("captureFrames", { count: 4, intervalMs: 500 })).toBe(true);
    expect(isFunctionCallArgs("captureFrames", { count: 1 })).toBe(false);
    expect(isFunctionCallArgs("setTextStyle", { objects: ["t1"], fontSize: 16, bold: true })).toBe(true);
    expect(isFunctionCallArgs("setTextStyle", { objects: ["t1"], fontSize: 4 })).toBe(false);
  });

  test("accepts sceneReport, checkLayout, and captureFrames as verification tools and setTextStyle as mutation tool", () => {
    expect(agentWorkflowCanvasVerificationTools.has("sceneReport")).toBe(true);
    expect(agentWorkflowCanvasVerificationTools.has("checkLayout")).toBe(true);
    expect(agentWorkflowCanvasVerificationTools.has("captureFrames")).toBe(true);
    expect(agentWorkflowCanvasMutationTools.has("setTextStyle")).toBe(true);

    for (const verifier of ["sceneReport", "checkLayout", "captureFrames"] as const) {
      let state = createInitialAgentWorkflowState();
      state = advanceAgentWorkflowState(state, "getCanvasContext", true);
      state = advanceAgentWorkflowState(state, "setTextStyle", true);
      expect(state.phase).toBe("verifying");
      expect(evaluateAgentWorkflowToolCall(state, "showSolutionSteps").allowed).toBe(false);
      expect(evaluateAgentWorkflowToolCall(state, verifier).allowed).toBe(true);
      state = advanceAgentWorkflowState(state, verifier, true);
      expect(state.phase).toBe("explaining");
      expect(evaluateAgentWorkflowToolCall(state, "showSolutionSteps").allowed).toBe(true);
    }
  });
});

describe("Wave 2C: Vision Closed-Loop, Payload Deduplication & DB Stripping", () => {
  test("toolWorker preserves PNG base64 for visual tools, redacts others, and deduplicates canvas payloads", () => {
    const pngRes = normalizeToolExecutionResult(true, "getPNGBase64", {
      ok: true,
      base64: LARGE_PNG_BASE64,
      mediaType: "image/png",
      exportScale: 1,
      transparent: true,
    });
    expect((pngRes.result as Record<string, unknown>).base64).toBe(LARGE_PNG_BASE64);

    const framesRes = normalizeToolExecutionResult(true, "captureFrames", {
      ok: true,
      frames: [
        { ok: true, index: 0, elapsedMs: 0, base64: LARGE_PNG_BASE64, mediaType: "image/png" },
        { ok: true, index: 1, elapsedMs: 500, base64: LARGE_PNG_BASE64, mediaType: "image/png" },
      ],
      sampling: { count: 2, requestedIntervalMs: 500 },
    });
    const frames = (framesRes.result as { frames: Array<{ base64: string }> }).frames;
    expect(frames[0]?.base64).toBe(LARGE_PNG_BASE64);
    expect(frames[1]?.base64).toBe(LARGE_PNG_BASE64);

    const otherRes = normalizeToolExecutionResult(true, "inspectGeoGebraObjects", {
      ok: true,
      accidentalBase64: LARGE_PNG_BASE64,
    });
    expect(String((otherRes.result as Record<string, unknown>).accidentalBase64)).toContain("[redacted image payload:");

    const canvasObj = { objectCount: 2, objects: [{ name: "A" }, { name: "B" }] };
    const execRes = normalizeToolExecutionResult(true, "executeGeoGebraCommands", {
      ok: true,
      results: [{ command: "A=(0,0)", success: true }],
      canvasBefore: { objectCount: 0, objects: [] },
      canvasAfter: canvasObj,
      canvasContext: canvasObj,
      visualCheckHint: "Use sceneReport and getPNGBase64.",
      failedCommandIndex: null,
    });
    expect(execRes.canvasAfter).toEqual(canvasObj);
    expect(execRes.canvasContext).toBeUndefined();
    const nested = execRes.result as Record<string, unknown>;
    expect(nested.canvasAfter).toBeUndefined();
    expect(nested.canvasBefore).toBeUndefined();
    expect(nested.canvasContext).toBeUndefined();
    expect(nested.results).toBeUndefined();
    expect(nested.visualCheckHint).toBe("Use sceneReport and getPNGBase64.");

    const ctxRes = normalizeToolExecutionResult(true, "getCanvasContext", {
      ok: true,
      objectCount: 2,
      objects: [{ name: "A" }],
    });
    expect(ctxRes.canvasContext).toEqual({ objectCount: 2, objects: [{ name: "A" }] });
    expect(ctxRes.result).toBeUndefined();
    expect(ctxRes.canvasAfter).toBeUndefined();
  });

  test("getPNGBase64 and captureFrames toModelOutput emit multimodal image blocks for vision models and fallback text for non-vision models", async () => {
    const visionTools = createBackendPlanningTools("zh-CN", [], undefined, undefined, { supportsImages: true });
    const textOnlyTools = createBackendPlanningTools("zh-CN", [], undefined, undefined, { supportsImages: false });

    const pngToolOutput = {
      ok: true,
      results: [],
      result: {
        base64: `data:image/png;base64,${LARGE_PNG_BASE64}`,
        mediaType: "image/png",
        exportScale: 1,
        transparent: true,
        byteEstimate: 900,
      },
    };
    const visionPng = await visionTools.getPNGBase64.toModelOutput?.({
      toolCallId: "tc-png-1",
      input: { reason: "check visual" },
      output: pngToolOutput,
    });
    expect(visionPng?.type).toBe("content");
    if (visionPng?.type === "content") {
      expect(visionPng.value).toHaveLength(2);
      const textBlock = visionPng.value[0];
      expect(textBlock?.type).toBe("text");
      if (textBlock?.type === "text") {
        expect(typeof textBlock.text).toBe("string");
        expect(textBlock.text).not.toContain(LARGE_PNG_BASE64);
        expect(JSON.parse(textBlock.text)).toMatchObject({ ok: true, mediaType: "image/png" });
      }
      expect(visionPng.value[1]).toEqual({
        type: "file",
        mediaType: "image/png",
        data: { type: "data", data: LARGE_PNG_BASE64 },
      });
    }

    const textOnlyPng = await textOnlyTools.getPNGBase64.toModelOutput?.({
      toolCallId: "tc-png-2",
      input: { reason: "check visual" },
      output: pngToolOutput,
    });
    expect(textOnlyPng).toMatchObject({
      type: "json",
      value: {
        ok: true,
        visualInspectionNote: expect.stringContaining("sceneReport and checkLayout"),
      },
    });
    expect(JSON.stringify(textOnlyPng)).not.toContain(LARGE_PNG_BASE64);

    const framesToolOutput = {
      ok: true,
      results: [],
      result: {
        frames: [
          { ok: true, index: 0, elapsedMs: 0, base64: LARGE_PNG_BASE64, mediaType: "image/png" },
          { ok: true, index: 1, elapsedMs: 500, base64: `data:image/png;base64,${LARGE_PNG_BASE64}`, mediaType: "image/png" },
        ],
        sampling: { requestedIntervalMs: 500, count: 2 },
        limitations: "finite samples",
      },
    };
    const visionFrames = await visionTools.captureFrames.toModelOutput?.({
      toolCallId: "tc-frames-1",
      input: { count: 2, reason: "check animation" },
      output: framesToolOutput,
    });
    expect(visionFrames?.type).toBe("content");
    if (visionFrames?.type === "content") {
      expect(visionFrames.value).toHaveLength(3);
      expect(visionFrames.value[1]).toMatchObject({
        type: "file",
        mediaType: "image/png",
        filename: "frame-0.png",
        data: { type: "data", data: LARGE_PNG_BASE64 },
      });
      expect(visionFrames.value[2]).toMatchObject({
        type: "file",
        mediaType: "image/png",
        filename: "frame-1.png",
        data: { type: "data", data: LARGE_PNG_BASE64 },
      });
    }

    const textOnlyFrames = await textOnlyTools.captureFrames.toModelOutput?.({
      toolCallId: "tc-frames-2",
      input: { count: 2, reason: "check animation" },
      output: framesToolOutput,
    });
    expect(textOnlyFrames).toMatchObject({
      type: "json",
      value: {
        ok: true,
        frameCount: 2,
        visualInspectionNote: expect.stringContaining("sceneReport and checkLayout"),
      },
    });
    expect(JSON.stringify(textOnlyFrames)).not.toContain(LARGE_PNG_BASE64);
  });

  test("executeGeoGebraCommands toModelOutput deduplicates redundant canvas copies", async () => {
    const tools = createBackendPlanningTools("zh-CN");
    const canvasSnapshot = { objectCount: 1, objects: [{ name: "A", type: "point" }] };
    const mapped = await tools.executeGeoGebraCommands.toModelOutput?.({
      toolCallId: "tc-exec-1",
      input: { commands: ["A=(0,0)"], reason: "plot A" },
      output: {
        ok: true,
        results: [{ command: "A=(0,0)", success: true }],
        result: {
          results: [{ command: "A=(0,0)", success: true }],
          canvasBefore: { objectCount: 0, objects: [] },
          canvasAfter: canvasSnapshot,
          canvasContext: canvasSnapshot,
          visualCheckHint: "Check with sceneReport.",
        },
        canvasBefore: { objectCount: 0, objects: [] },
        canvasAfter: canvasSnapshot,
        canvasContext: canvasSnapshot,
        clientMeta: { source: "geogebra-applet" },
      },
    });
    expect(mapped).toEqual({
      type: "json",
      value: {
        ok: true,
        results: [{ command: "A=(0,0)", success: true }],
        canvasAfter: canvasSnapshot,
        visualCheckHint: "Check with sceneReport.",
      },
    });
  });

  test("strips large PNG base64 payloads before persisting conversation messages and run ledgers", () => {
    const assistantMsg: UIMessage = {
      id: "msg-assistant-1",
      role: "assistant",
      parts: [
        {
          type: "tool-getPNGBase64",
          toolCallId: "tc-png-persist",
          state: "output-available",
          input: { reason: "inspect" },
          output: {
            ok: true,
            results: [],
            result: { base64: LARGE_PNG_BASE64, mediaType: "image/png" },
          },
        } as UIMessage["parts"][number],
      ],
    };

    const encoded = encodeConversationMessagePayload({
      message: assistantMsg,
      content: "Done",
      createdAt: "2026-12-08T00:00:00.000Z",
    });
    expect(JSON.stringify(encoded)).not.toContain(LARGE_PNG_BASE64);
    expect(JSON.stringify(encoded)).toContain("[redacted image payload:");

    const ledger = createAgentRunLedger({
      runId: "run_strip_test",
      conversationId: "conv_strip_test",
      assistantMessageId: "msg-assistant-1",
      model: { provider: "openai", model: "gpt-5.6-terra", credentialRef: "" },
      prompt: "test",
      attachmentCount: 0,
    });
    const merged = mergeCompletedNativeUITools(ledger, [assistantMsg]);
    expect(JSON.stringify(merged.tools)).not.toContain(LARGE_PNG_BASE64);
    expect(JSON.stringify(merged.tools)).toContain("[redacted image payload:");

    const ledgerWithRawPng: AgentRunLedgerRecord = {
      ...ledger,
      tools: [
        {
          toolCallId: "tc-raw",
          toolName: "getPNGBase64",
          status: "succeeded",
          args: {},
          result: { ok: true, result: { base64: LARGE_PNG_BASE64 } },
          startedAt: "2026-12-08T00:00:00.000Z",
          completedAt: "2026-12-08T00:00:01.000Z",
          durationMs: 1000,
        },
      ],
    };
    const compacted = compactAgentRunLedgerForStorage(ledgerWithRawPng);
    expect(JSON.stringify(compacted)).not.toContain(LARGE_PNG_BASE64);
    expect(JSON.stringify(compacted)).toContain("[redacted image payload:");
  });
});

describe("Wave 2C: Script-Execution Risk Guard, Dynamic Text Policy & enabledAdvancedTools", () => {
  test("native-tool-policy rejects risk:script-execution commands and searchGeoGebraCommands filters them", async () => {
    const blocked1 = validateNativeToolInput(
      "executeGeoGebraCommands",
      { commands: ["A = (0, 0)", "RunClickScript(A)"] },
      { prompt: "draw point", locale: "zh-CN" },
    );
    expect(blocked1.success).toBe(false);
    if (!blocked1.success) expect(blocked1.error.message).toContain("risk:script-execution");

    const blocked2 = validateNativeToolInput(
      "executeGeoGebraCommands",
      { commands: ['Execute({"A = (1, 1)"})'] },
      { prompt: "draw point", locale: "zh-CN" },
    );
    expect(blocked2.success).toBe(false);

    const searchRecord = await executeBackendToolRequest(
      {
        toolCallId: "search-script-1",
        toolName: "searchGeoGebraCommands",
        args: { query: "RunClickScript Execute RunUpdateScript", topN: 10 },
      },
      {
        runId: "run-1",
        conversationId: "conv-1",
        locale: "zh-CN",
        readBlackboard: async () => [],
        patchBlackboard: async () => ({ entries: [], changed: 0, archived: 0 }),
      },
    );
    const matches = (searchRecord.result as { result: Array<{ command: string; tags: string[] }> }).result;
    expect(matches.some((entry) => entry.tags.includes("risk:script-execution"))).toBe(false);
    expect(matches.some((entry) => ["Execute", "RunClickScript", "RunUpdateScript"].includes(entry.command))).toBe(false);
  });

  test("allows dynamic Text(... + x(...)) only when dynamic-text-feedback skill is active", () => {
    const args = { commands: ['t1 = Text("x = " + x(P), (1, 1))'] };
    const denied = validateNativeToolInput("executeGeoGebraCommands", args, {
      prompt: "显示动态坐标反馈",
      locale: "zh-CN",
    });
    expect(denied.success).toBe(false);

    const allowed = validateNativeToolInput("executeGeoGebraCommands", args, {
      prompt: "显示动态坐标反馈",
      locale: "zh-CN",
      activeSkillNames: ["dynamic-text-feedback"],
    });
    expect(allowed.success).toBe(true);
  });

  test("forwards enabledAdvancedTools into NativeToolExecutionContext and honors it authoritatively", async () => {
    const ledger = createAgentRunLedger({
      runId: "run_adv",
      conversationId: "conv_adv",
      model: { provider: "openai", model: "gpt-5.6-terra", credentialRef: "" },
      prompt: "画一个正四面体并作出它的外接球",
      attachmentCount: 0,
    });
    const ctx = createNativeToolExecutionContext(
      () => ledger,
      {
        listEntries: async () => [],
        patchEntries: async () => ({ entries: [], changed: 0, archived: 0 }),
      },
      ["drawTetrahedronCircumsphere"],
    );
    expect(ctx.enabledAdvancedTools).toEqual(["drawTetrahedronCircumsphere"]);

    const deniedCtx = createNativeToolExecutionContext(
      () => ledger,
      {
        listEntries: async () => [],
        patchEntries: async () => ({ entries: [], changed: 0, archived: 0 }),
      },
      [],
    );
    await expect(
      executeBackendToolRequest(
        {
          toolCallId: "adv-1",
          toolName: "executeAdvancedDrawingCommand",
          args: { name: "drawTetrahedronCircumsphere" },
        },
        deniedCtx,
      ),
    ).rejects.toThrow("Advanced drawing command is not enabled by loaded skills");
  });
});

describe("Wave 2C: Context Pruning, Prompt Caching, Temperature, Repair Mode & Approval", () => {
  test("prunes older getCanvasContext snapshots and visual inspection images while keeping recent steps intact", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "画图" },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "old-ctx",
            toolName: "getCanvasContext",
            output: { type: "json", value: { ok: true, canvasContext: { objects: Array(50).fill({ name: "P" }) } } },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "old-png",
            toolName: "getPNGBase64",
            output: {
              type: "content",
              value: [
                { type: "text", text: '{"ok":true}' },
                { type: "file", mediaType: "image/png", data: { type: "data", data: LARGE_PNG_BASE64 } },
              ],
            },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "recent-ctx",
            toolName: "getCanvasContext",
            output: { type: "json", value: { ok: true, canvasContext: { objects: [{ name: "Latest" }] } } },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "recent-png",
            toolName: "getPNGBase64",
            output: {
              type: "content",
              value: [
                { type: "text", text: '{"ok":true}' },
                { type: "file", mediaType: "image/png", data: { type: "data", data: LARGE_PNG_BASE64 } },
              ],
            },
          },
        ],
      },
    ];

    const { messages: pruned, changed } = pruneNativeStepMessages(messages, 2);
    expect(changed).toBe(true);
    const oldCtxPart = (pruned[1] as Extract<ModelMessage, { role: "tool" }>).content[0];
    expect(oldCtxPart?.type === "tool-result" && oldCtxPart.output).toMatchObject({
      type: "json",
      value: { ok: true, pruned: true },
    });
    const oldPngPart = (pruned[2] as Extract<ModelMessage, { role: "tool" }>).content[0];
    expect(oldPngPart?.type === "tool-result" && oldPngPart.output.type === "content").toBe(true);
    if (oldPngPart?.type === "tool-result" && oldPngPart.output.type === "content") {
      expect(oldPngPart.output.value.some((item) => item.type === "file")).toBe(false);
    }
    // Recent 2 tool messages remain untouched.
    expect(pruned[3]).toEqual(messages[3]);
    expect(pruned[4]).toEqual(messages[4]);
  });

  test("omits temperature when thinking is enabled on Anthropic and OpenAI reasoning models and applies Anthropic cacheControl", async () => {
    expect(resolveAgentModelTemperature({ provider: "anthropic", model: "claude-sonnet-5" }, true)).toBeUndefined();
    expect(resolveAgentModelTemperature({ provider: "anthropic", model: "claude-sonnet-5" }, false)).toBe(0.2);
    expect(resolveAgentModelTemperature({ provider: "openai", model: "gpt-5.6-terra" }, true)).toBeUndefined();
    expect(resolveAgentModelTemperature({ provider: "openai", model: "gpt-5.6-terra" }, false)).toBe(0.2);
    expect(resolveAgentModelTemperature({ provider: "openai", model: "o3-mini" }, false)).toBeUndefined();
    expect(resolveAgentModelTemperature({ provider: "openrouter", model: "anthropic/claude-sonnet-5" }, true)).toBeUndefined();
    expect(resolveAgentModelTemperature({ provider: "deepseek", model: "deepseek-v4-pro" }, true)).toBe(0.2);

    const anthropicSystem = systemInstructionsForModel("Hello", { provider: "anthropic", model: "claude-sonnet-5" });
    expect(anthropicSystem).toEqual({
      role: "system",
      content: "Hello",
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    });
    const openrouterClaude = systemInstructionsForModel("Hello", { provider: "openrouter", model: "anthropic/claude-sonnet-5" });
    expect(openrouterClaude).toEqual({
      role: "system",
      content: "Hello",
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    });
    expect(systemInstructionsForModel("Hello", { provider: "deepseek", model: "deepseek-flash" })).toBe("Hello");

    const { deps } = makeLedgerStore();
    let capturedTemperature: number | undefined = 999;
    const mockModel = new MockLanguageModelV3({
      doStream: async (options) => {
        capturedTemperature = options.temperature;
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "ok" },
              { type: "text-end", id: "t1" },
              { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });
    const req: NativeChatRequest = {
      messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "本轮已关闭 Agent Skills。hi" }] }],
      runId: "run_temp_test",
      conversationId: "conv_temp_test",
      model: { provider: "anthropic", model: "claude-sonnet-5", credentialRef: "" },
      locale: "zh-CN",
      thinking: true,
      thinkingEffort: "standard",
    };
    const res = await createNativeChatResponse(req, deps, { model: mockModel });
    await res.text();
    expect(capturedTemperature).toBeUndefined();
  });

  test("detects lastToolFailed and marks resetCanvas as requiring approval end-to-end", () => {
    expect(lastToolFailed([])).toBe(false);
    expect(lastToolFailed([{ status: "succeeded" }])).toBe(false);
    expect(lastToolFailed([{ status: "succeeded" }, { status: "failed" }])).toBe(true);

    expect(requiresFunctionCallApproval("resetCanvas")).toBe(true);
    const tools = createBackendPlanningTools("zh-CN");
    expect((tools.resetCanvas as unknown as { needsApproval?: unknown }).needsApproval).toBe(true);

    const pendingMessages: UIMessage[] = [
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-resetCanvas",
            toolCallId: "tc-reset-1",
            state: "approval-requested",
            input: { reason: "start fresh" },
            approval: { id: "appr-1" },
          } as UIMessage["parts"][number],
        ],
      },
    ];
    const approvals = collectPendingToolApprovals(pendingMessages);
    expect(approvals.get("tc-reset-1")).toMatchObject({
      toolCallId: "tc-reset-1",
      approvalId: "appr-1",
      toolName: "resetCanvas",
    });

    // Denied approval continues automatically so model receives the denial.
    expect(shouldAutomaticallyContinueNativeRun({
      messages: [
        {
          id: "a1",
          role: "assistant",
          parts: [
            {
              type: "tool-resetCanvas",
              toolCallId: "tc-reset-1",
              state: "approval-responded",
              input: { reason: "start fresh" },
              approval: { id: "appr-1", approved: false, reason: "denied" },
            } as UIMessage["parts"][number],
          ],
        },
      ],
    })).toBe(true);

    // Approved renderer tool waits for addToolOutput before continuing.
    expect(shouldAutomaticallyContinueNativeRun({
      messages: [
        {
          id: "a1",
          role: "assistant",
          parts: [
            {
              type: "tool-resetCanvas",
              toolCallId: "tc-reset-1",
              state: "approval-responded",
              input: { reason: "start fresh" },
              approval: { id: "appr-1", approved: true },
            } as UIMessage["parts"][number],
          ],
        },
      ],
    })).toBe(false);
  });
});

describe("Wave 2C: Model Catalog & 55 Default Skills Sync", () => {
  test("bumps CUSTOM_MODEL_MAX_TOOL_STEPS to 20, updates OpenRouter Claude Sonnet 5, and infers capabilities for discovered models", () => {
    expect(CUSTOM_MODEL_MAX_TOOL_STEPS).toBe(20);
    expect(AGENT_MODEL_REGISTRY.some((m) => m.provider === "openrouter" && m.id === "anthropic/claude-sonnet-5")).toBe(true);
    expect(AGENT_MODEL_REGISTRY.some((m) => m.provider === "openrouter" && m.id === "anthropic/claude-sonnet-4.6")).toBe(false);

    expect(getAgentModelPolicy({ provider: "openai", model: "gpt-5.9-discovered" })).toMatchObject({
      supportsImages: true,
      maxToolSteps: 20,
      isCustomModel: true,
    });
    expect(getAgentModelPolicy({ provider: "anthropic", model: "claude-sonnet-5-20261201" })).toMatchObject({
      supportsImages: true,
      maxToolSteps: 20,
    });
    expect(getAgentModelPolicy({ provider: "google", model: "gemini-3.9-pro" })).toMatchObject({
      supportsImages: true,
      maxToolSteps: 20,
    });
    expect(getAgentModelPolicy({ provider: "qwen", model: "qwen3.9-plus" })).toMatchObject({
      supportsImages: true,
      maxToolSteps: 20,
    });
    expect(agentModelSupportsReasoning("openai", "gpt-5.9-discovered")).toBe(true);
    expect(agentModelSupportsReasoning("openai", "o3-mini")).toBe(true);
    expect(agentModelSupportsReasoning("deepseek", "deepseek-r2")).toBe(true);
    expect(agentModelSupportsReasoning("anthropic", "claude-sonnet-5-20261201")).toBe(true);
  });

  test("includes all 55 built-in skills in DEFAULT_BUSINESS_AGENT_SKILL_NAMES", () => {
    expect(BUILTIN_AGENT_SKILL_NAMES).toHaveLength(55);
    expect(DEFAULT_BUSINESS_AGENT_SKILL_NAMES).toHaveLength(55);
    expect([...DEFAULT_BUSINESS_AGENT_SKILL_NAMES].sort()).toEqual([...BUILTIN_AGENT_SKILL_NAMES].sort());
    expect(DEFAULT_BUSINESS_AGENT_SKILL_NAMES).toContain("camera-framing");
    expect(DEFAULT_BUSINESS_AGENT_SKILL_NAMES).toContain("viewport-scale-composition");
    expect(DEFAULT_BUSINESS_AGENT_SKILL_NAMES).toContain("visual-post-processing");
  });
});
