import { describe, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import type { AgentRunLedgerRecord, FunctionCallToolName } from "@geochat-ai/app";
import type { AgentModelConfig } from "@geochat-ai/app/models";
import { activeNativeToolNames, countVerifiedCanvasMutationCycles, nativeConvergenceInstruction } from "../backend/src/agent/native-chat";
import { createBackendLanguageModel } from "../backend/src/agent/ai-sdk-models";
import { selectAgentSkillsForRun } from "../backend/src/agent/skill-selector";
import { createBackendPlanningTools } from "../backend/src/agent/ai-sdk-tools";
import { refineExecuteGeoGebraCommands, validateNativeToolInput } from "../backend/src/agent/native-tool-policy";

const availableTools: FunctionCallToolName[] = [
  "getCanvasContext",
  "createGeometryPlan",
  "executeGeoGebraCommands",
  "showSolutionSteps",
  "setFinished",
];

function runWithTools(tools: AgentRunLedgerRecord["tools"]): Pick<AgentRunLedgerRecord, "tools"> {
  return { tools };
}

function succeededTool(toolName: FunctionCallToolName, index: number) {
  return {
    toolCallId: `tool-${index}`,
    toolName,
    status: "succeeded" as const,
    args: {},
    result: { ok: true },
    startedAt: "2026-09-22T00:00:00.000Z",
    completedAt: "2026-09-22T00:00:01.000Z",
    durationMs: 1_000,
  };
}

describe("AI SDK native integration boundaries", () => {
  test("keeps every registered native tool visible and enforces workflow policy during execution", () => {
    expect(activeNativeToolNames(runWithTools([]), availableTools)).toEqual(availableTools);

    const afterRead = [succeededTool("getCanvasContext", 1)];
    expect(activeNativeToolNames(runWithTools(afterRead), availableTools)).toEqual([
      "getCanvasContext",
      "createGeometryPlan",
      "executeGeoGebraCommands",
      "showSolutionSteps",
      "setFinished",
    ]);

    const afterPlan = [...afterRead, succeededTool("createGeometryPlan", 2)];
    expect(activeNativeToolNames(runWithTools(afterPlan), availableTools)).toContain("executeGeoGebraCommands");

    const afterWrite = [...afterPlan, succeededTool("executeGeoGebraCommands", 3)];
    expect(activeNativeToolNames(runWithTools(afterWrite), availableTools)).toContain("setFinished");

    const afterVerification = [...afterWrite, succeededTool("getCanvasContext", 4)];
    expect(activeNativeToolNames(runWithTools(afterVerification), availableTools)).toContain("setFinished");
  });

  test("does not turn documented native tools into unavailable tool errors", () => {
    const afterRead = [succeededTool("getCanvasContext", 1)];
    expect(activeNativeToolNames({ tools: afterRead }, availableTools)).toContain("executeGeoGebraCommands");
  });

  test("adds a convergence guard after repeated verified canvas mutation cycles", () => {
    const tools = Array.from({ length: 6 }).flatMap((_, index) => [
      succeededTool("executeGeoGebraCommands", index * 2),
      succeededTool("getCanvasContext", index * 2 + 1),
    ]);
    expect(countVerifiedCanvasMutationCycles(tools)).toBe(6);
    expect(nativeConvergenceInstruction({
      locale: "zh-CN",
      modelStepCount: 18,
      tools,
    }, 32)).toContain("收敛保护");
    expect(nativeConvergenceInstruction({
      locale: "en-US",
      modelStepCount: 1,
      tools: tools.slice(0, 2),
    }, 32)).toBe("");
  });

  test("uses AI SDK schemas for runtime tool-input validation", async () => {
    const tools = createBackendPlanningTools("zh-CN", [], undefined, {
      tools: [],
      prompt: "画出函数与 x 轴的交点。",
    });
    const schema = tools.executeGeoGebraCommands.inputSchema as {
      validate?: (value: unknown) => Promise<{ success: true } | { success: false; error: Error }>;
    };
    const invalid = await schema.validate?.({ commands: ["xAxis = 0.5"] });
    expect(invalid?.success).toBe(false);
    if (invalid && !invalid.success) expect(invalid.error.message).toContain("内置固定坐标轴");
    const valid = await schema.validate?.({ commands: ["f(x) = x^2 - 1", "Z = Root(f, -2, 0)"] });
    expect(valid?.success).toBe(true);
  });

  test("uses AI SDK input refinement for safe style and viewport normalization", () => {
    const refined = refineExecuteGeoGebraCommands({
      commands: [
        "O = (0, 0)",
        "c = Circle(O, 3)",
        "SetLineThickness(c, 3)",
        "ZoomIn(-3, -1.2, 3, 3.4)",
      ],
      reason: "Draw and frame the circle.",
    }, {
      prompt: "画一个二维圆并标出圆心。",
      locale: "zh-CN",
    });
    expect(refined.commands).toEqual([
      "O = (0, 0)",
      "c = Circle(O, 3)",
      "ZoomIn(-3, -1.9, 3, 4.1)",
    ]);
    expect(refined.reason).toContain("违规命令：SetLineThickness");
    expect(refined.reason).toContain("1:1 比例");
    expect(validateNativeToolInput("executeGeoGebraCommands", {
      commands: Array.from({ length: 101 }, (_, index) => `P${index} = (${index}, 0)`),
    }, { prompt: "画点", locale: "zh-CN" })).toMatchObject({ success: false });
  });

  const providerRegistryCases: Array<[AgentModelConfig, string]> = [
    [{ provider: "openai", model: "gpt-5.1", credentialRef: "9db97593-5568-40fa-b800-8d0febc67907" }, "openai.responses"],
    [{ provider: "openrouter", model: "openai/gpt-5.1", credentialRef: "9db97593-5568-40fa-b800-8d0febc67907" }, "openrouter"],
    [{ provider: "qwen", model: "qwen-max", credentialRef: "9db97593-5568-40fa-b800-8d0febc67907" }, "alibaba.chat"],
    [{ provider: "anthropic", model: "claude-sonnet-4-5", credentialRef: "9db97593-5568-40fa-b800-8d0febc67907" }, "anthropic.messages"],
    [{ provider: "google", model: "gemini-2.5-pro", credentialRef: "9db97593-5568-40fa-b800-8d0febc67907" }, "google.generative-ai"],
    [{ provider: "deepseek", model: "deepseek-chat", credentialRef: "9db97593-5568-40fa-b800-8d0febc67907" }, "deepseek.chat"],
    [{ provider: "custom", model: "private-model", credentialRef: "9db97593-5568-40fa-b800-8d0febc67907", protocol: "openai-compatible" }, "openai.chat"],
  ];

  test.each(providerRegistryCases)(
    "resolves $provider through an AI SDK provider registry",
    async (config, expectedProvider) => {
      const protocol = config.protocol ?? (config.provider === "anthropic" ? "anthropic" : config.provider === "google" ? "google" : "openai-compatible");
      const model = await createBackendLanguageModel(config, {
        resolve: async () => ({
          schemaVersion: 1,
          secret: "test",
          provider: config.provider,
          protocol,
          canonicalBaseUrl: config.provider === "custom" ? "https://example.invalid/v1" : `https://${config.provider}.example/v1`,
        }),
      });
      expect(typeof model).toBe("object");
      if (typeof model === "string") throw new Error("Expected resolved language model object");
      expect(model.modelId).toBe(config.model);
      expect(model.provider).toBe(expectedProvider);
    },
  );

  test("requests schema-validated skill selection through Output.object", async () => {
    let responseFormat: unknown;
    let providerOptions: unknown;
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        responseFormat = options.responseFormat;
        providerOptions = options.providerOptions;
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              status: "not_needed",
              curriculumNodes: [],
              selectedSkills: [],
              selectorReason: "The deterministic candidate context is sufficient.",
            }),
          }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        };
      },
    });

    const packet = await selectAgentSkillsForRun({
      run: {
        runId: `structured-skill-${crypto.randomUUID()}`,
        prompt: "请用圆与三角形相关技能画一个三角形外接圆。",
        locale: "zh-CN",
        attachmentCount: 0,
        modelProvider: "deepseek",
      } as AgentRunLedgerRecord,
      model,
      temperature: 0,
      mode: "model",
    });

    expect(packet.status).toBe("not_needed");
    expect(packet.modelCallCount).toBe(1);
    expect(packet.usage).toEqual({ inputTokens: 1, outputTokens: 1, totalTokens: 2 });
    expect(responseFormat).toMatchObject({
      type: "json",
      name: "geochat_skill_selection",
      schema: expect.objectContaining({ type: "object" }),
    });
    expect(providerOptions).toEqual({ deepseek: { thinking: { type: "disabled" } } });
  });

  test("fails open to the base GeoGebra workflow when skill selection fails", async () => {
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        throw new Error("skill selector provider unavailable");
      },
    });

    const packet = await selectAgentSkillsForRun({
      run: {
        runId: `failed-skill-${crypto.randomUUID()}`,
        prompt: "绘制一个正方体展开折叠动画。",
        locale: "zh-CN",
        attachmentCount: 0,
        modelProvider: "deepseek",
      } as AgentRunLedgerRecord,
      model,
      temperature: 0,
      mode: "model",
    });

    expect(packet).toMatchObject({
      status: "failed",
      curriculumNodes: [],
      selectedSkills: [],
      loadedSkills: [],
      failedSkillLoads: [],
      enabledAdvancedTools: [],
      injectedContext: "",
    });
    expect(packet.selectorReason).toContain("base GeoGebra workflow");
  });
});
