import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simulateReadableStream, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import {
  agentThinkingProviderOptions,
  createAgentRunLedger,
  type AgentRunLedgerRecord,
} from "@geochat-ai/app/agent-run";
import { gateNativeChatTerminalEvents } from "../backend/src/agent/ai-sdk-sse-transport";
import { mergeCompletedNativeUITools } from "../backend/src/agent/agent-tool-orchestrator";
import {
  createNativeChatResponse,
  resolveAgentModelTemperature,
  type NativeChatDependencies,
  type NativeChatRequest,
} from "../backend/src/agent/native-chat";
import {
  refineExecuteGeoGebraCommands,
  validateNativeToolInput,
} from "../backend/src/agent/native-tool-policy";
import {
  clearSkillSelectionCache,
  selectAgentSkillsForRun,
} from "../backend/src/agent/skill-selector";
import {
  clearSkillCatalogCache,
  ensureAllowedRemoteSkillUrl,
  listAvailableAgentSkills,
} from "../backend/src/agent/skills";
import {
  getActiveBackendBoundPort,
  isReservedInternalLoopbackUrl,
  setActiveBackendBoundPort,
} from "../backend/src/credentials/resolver";

const MOCK_USAGE = {
  inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 3, text: 3, reasoning: 0 },
};

function makeLedgerStore(overrides: Partial<NativeChatDependencies> = {}) {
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
    selectSkills: async () => ({
      status: "disabled",
      curriculumNodes: [],
      selectedSkills: [],
      enabledAdvancedTools: [],
      selectorReason: "disabled in test",
      injectedContext: "",
    }),
    ...overrides,
  };
  return { deps, ledgers };
}

function makeNativeRequest(
  messages: UIMessage[],
  overrides: Partial<NativeChatRequest> = {},
): NativeChatRequest {
  return {
    conversationId: overrides.conversationId ?? `conv-r1-${crypto.randomUUID()}`,
    runId: overrides.runId ?? `run-r1-${crypto.randomUUID()}`,
    messages,
    model: overrides.model ?? {
      provider: "openai",
      model: "gpt-5.6-terra",
      credentialRef: "cred-r1",
    },
    locale: overrides.locale ?? "zh-CN",
    thinking: overrides.thinking ?? false,
    thinkingEffort: overrides.thinkingEffort ?? "standard",
  };
}

describe("Round 1 Backend Fixes", () => {
  afterEach(() => {
    clearSkillCatalogCache();
    clearSkillSelectionCache();
    setActiveBackendBoundPort(undefined);
  });

  describe("Fix 1: repairToolCall double execution, invalid repairs & toolCall.input parsing", () => {
    test("strips execute/needsApproval during repair so backend tool runs once and parses JSON toolCall.input into an object", async () => {
      let executeCalls = 0;
      let streamCalls = 0;
      const observedRepairPrompts: unknown[] = [];
      const observedRepairToolNames: string[][] = [];

      const { deps } = makeLedgerStore({
        executeBackendTool: async (request, _ctx, startedAt = new Date().toISOString()) => {
          executeCalls += 1;
          return {
            toolCallId: request.toolCallId,
            toolName: request.toolName,
            status: "succeeded",
            args: request.args,
            result: { ok: true, result: { entries: [], changed: 1 } },
            error: null,
            startedAt,
            completedAt: startedAt,
            durationMs: 0,
          };
        },
      });

      const model = new MockLanguageModelV3({
        doStream: async () => {
          streamCalls += 1;
          if (streamCalls === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: "tool-call",
                    toolCallId: "tc-repair-1",
                    toolName: "patchBlackboard",
                    // Schema-invalid input (missing valid operations array)
                    input: JSON.stringify({ operations: "not-an-array" }),
                  },
                  { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: MOCK_USAGE },
                ],
              }),
            };
          }
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "text-start", id: "t1" },
                { type: "text-delta", id: "t1", delta: "已修复并完成。" },
                { type: "text-end", id: "t1" },
                { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: MOCK_USAGE },
              ],
            }),
          };
        },
        doGenerate: async (options) => {
          observedRepairPrompts.push(options.prompt);
          observedRepairToolNames.push((options.tools ?? []).map((t) => t.name));
          return {
            content: [
              {
                type: "tool-call",
                toolCallId: "tc-repair-gen-1",
                toolName: "patchBlackboard",
                input: JSON.stringify({
                  ops: [
                    {
                      op: "upsert",
                      key: "goal",
                      category: "construction_plan",
                      value: "Draw circle",
                      reason: "Circle plan",
                    },
                  ],
                }),
              },
            ],
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage: MOCK_USAGE,
            warnings: [],
          };
        },
      });

      const res = await createNativeChatResponse(
        makeNativeRequest([{ id: "u1", role: "user", parts: [{ type: "text", text: "记录计划" }] }]),
        deps,
        { model },
      );
      expect(res.status).toBe(200);
      await res.text();

      // Backend tool must execute EXACTLY ONCE (in ToolLoopAgent, never inside generateText repair)
      expect(executeCalls).toBe(1);
      // Only the single target tool schema is passed into repair generateText
      expect(observedRepairToolNames).toEqual([["patchBlackboard"]]);

      // The synthetic assistant tool-call part must receive a parsed object, NOT a double-encoded string
      const repairPrompt = observedRepairPrompts[0] as Array<{ role: string; content: Array<Record<string, unknown>> }>;
      const assistantToolCallMsg = [...repairPrompt]
        .reverse()
        .find((msg) => msg.role === "assistant" && Array.isArray(msg.content));
      const toolCallPart = assistantToolCallMsg?.content.find((part) => part.type === "tool-call");
      expect(toolCallPart?.input).toEqual({ operations: "not-an-array" });
    });

    test("falls back to { rawInvalidInput } on malformed JSON and rejects invalid repair candidates", async () => {
      let executeCalls = 0;
      const observedRepairPrompts: unknown[] = [];

      const { deps } = makeLedgerStore({
        executeBackendTool: async (request, _ctx, startedAt = new Date().toISOString()) => {
          executeCalls += 1;
          return {
            toolCallId: request.toolCallId,
            toolName: request.toolName,
            status: "succeeded",
            args: request.args,
            result: { ok: true },
            error: null,
            startedAt,
            completedAt: startedAt,
            durationMs: 0,
          };
        },
      });

      const model = new MockLanguageModelV3({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: "tc-repair-malformed",
                toolName: "patchBlackboard",
                input: "{broken json",
              },
              { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: MOCK_USAGE },
            ],
          }),
        }),
        doGenerate: async (options) => {
          observedRepairPrompts.push(options.prompt);
          // Return an ALSO-invalid repair candidate
          return {
            content: [
              {
                type: "tool-call",
                toolCallId: "tc-repair-gen-bad",
                toolName: "patchBlackboard",
                input: JSON.stringify({ stillInvalid: true }),
              },
            ],
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage: MOCK_USAGE,
            warnings: [],
          };
        },
      });

      const res = await createNativeChatResponse(
        makeNativeRequest([{ id: "u1", role: "user", parts: [{ type: "text", text: "记录计划" }] }]),
        deps,
        { model },
      );
      await res.text();

      // Invalid repair must be discarded (!candidate.invalid) so the tool never executes
      expect(executeCalls).toBe(0);

      const repairPrompt = observedRepairPrompts[0] as Array<{ role: string; content: Array<Record<string, unknown>> }>;
      const assistantToolCallMsg = [...repairPrompt]
        .reverse()
        .find((msg) => msg.role === "assistant" && Array.isArray(msg.content));
      const toolCallPart = assistantToolCallMsg?.content.find((part) => part.type === "tool-call");
      expect(toolCallPart?.input).toEqual({ rawInvalidInput: "{broken json" });
    });
  });

  describe("Fix 2: prevent refineExecuteGeoGebraCommands from producing empty commands: []", () => {
    test("rejects all-forbidden 2D style batch in validateNativeToolInput and never refines to empty array", () => {
      const allForbidden = {
        commands: ["SetLineThickness(c, 5)", "SetPointSize(A, 6)"],
        reason: "Style commands only",
      };
      const context = { prompt: "画一个二维圆。", locale: "zh-CN" as const };

      const validated = validateNativeToolInput("executeGeoGebraCommands", allForbidden, context);
      expect(validated.success).toBe(false);
      if (!validated.success) {
        expect(validated.error).toBeInstanceOf(TypeError);
        expect(validated.error.message).toContain("SetLineThickness");
      }

      const refined = refineExecuteGeoGebraCommands(allForbidden, context);
      expect(refined.commands.length).toBeGreaterThan(0);
      expect(refined.commands).toEqual(allForbidden.commands);
    });

    test("still validates and refines mixed batches containing both valid geometry and forbidden 2D style commands", () => {
      const mixed = {
        commands: ["O = (0, 0)", "c = Circle(O, 3)", "SetLineThickness(c, 5)"],
        reason: "Draw circle",
      };
      const context = { prompt: "画一个二维圆。", locale: "zh-CN" as const };

      const validated = validateNativeToolInput("executeGeoGebraCommands", mixed, context);
      expect(validated.success).toBe(true);

      const refined = refineExecuteGeoGebraCommands(mixed, context);
      expect(refined.commands).toEqual(["O = (0, 0)", "c = Circle(O, 3)"]);
    });
  });

  describe("Fix 3: map output-denied needsApproval tool to status: cancelled", () => {
    test("mergeCompletedNativeUITools maps output-denied to cancelled and lets continuation complete cleanly", async () => {
      const baseLedger = createAgentRunLedger({
        runId: "run_denied_unit",
        conversationId: "conv_denied_unit",
        assistantMessageId: "a-denied-1",
        model: { provider: "openai", model: "gpt-5.6-terra", credentialRef: "" },
        prompt: "重置画布",
        attachmentCount: 0,
      });

      const deniedAssistantMessage: UIMessage = {
        id: "a-denied-1",
        role: "assistant",
        parts: [
          {
            type: "tool-resetCanvas",
            toolCallId: "tc-reset-deny",
            state: "output-denied",
            input: { reason: "clear" },
            approval: { id: "appr-1", approved: false, reason: "user denied" },
          } as UIMessage["parts"][number],
        ],
      };

      const merged = mergeCompletedNativeUITools(baseLedger, [deniedAssistantMessage]);
      expect(merged.tools).toHaveLength(1);
      expect(merged.tools[0]?.status).toBe("cancelled");
      expect(merged.tools[0]?.toolName).toBe("resetCanvas");

      // End-to-end continuation: user denies resetCanvas, assistant acknowledges and stops
      const runId = `run-denied-e2e-${crypto.randomUUID()}`;
      const conversationId = `conv-denied-e2e-${crypto.randomUUID()}`;
      const { deps, ledgers } = makeLedgerStore();
      const userMsg: UIMessage = {
        id: "u-deny-1",
        role: "user",
        parts: [{ type: "text", text: "重置画布" }],
      };
      const initialLedger = createAgentRunLedger({
        runId,
        conversationId,
        clientSessionId: "internal-native-chat",
        userMessageId: userMsg.id,
        assistantMessageId: "a-denied-1",
        model: { provider: "openai", model: "gpt-5.6-terra", credentialRef: "cred-r1" },
        locale: "zh-CN",
        thinking: false,
        thinkingEffort: "standard",
        prompt: "重置画布",
        attachmentCount: 0,
      });
      await deps.runs.createLedger(initialLedger);

      const model = new MockLanguageModelV3({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "t-ack" },
              { type: "text-delta", id: "t-ack", delta: "好的，已保留当前画布内容。" },
              { type: "text-end", id: "t-ack" },
              { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: MOCK_USAGE },
            ],
          }),
        }),
      });

      const res = await createNativeChatResponse(
        makeNativeRequest([userMsg, deniedAssistantMessage], { runId, conversationId }),
        deps,
        { model },
      );
      expect(res.status).toBe(200);
      const sseBody = await res.text();
      expect(sseBody).toContain('"type":"finish"');
      expect(sseBody).not.toContain('"type":"error"');

      const finalLedger = ledgers.get(runId);
      expect(finalLedger?.status).toBe("succeeded");
      expect(finalLedger?.tools.find((t) => t.toolCallId === "tc-reset-deny")?.status).toBe("cancelled");
    });
  });

  describe("Fix 4: reasoning model thinkingBudget / reasoningEffort / temperature compatibility", () => {
    test("agentThinkingProviderOptions avoids thinkingBudget: 0 on Gemini Pro and reasoningEffort: none on o1/o3/o4/gpt-6-astra", () => {
      // Google models disallowing thinkingBudget: 0
      expect(
        agentThinkingProviderOptions({
          provider: "google",
          modelId: "gemini-3.1-pro-preview",
          enabled: false,
          effort: "standard",
        }),
      ).toEqual({ google: { thinkingConfig: { thinkingLevel: "low" } } });
      expect(
        agentThinkingProviderOptions({
          provider: "google",
          modelId: "gemini-2.5-pro",
          enabled: false,
          effort: "standard",
        }),
      ).toEqual({ google: { thinkingConfig: { thinkingLevel: "low" } } });
      // Other Google models still support thinkingBudget: 0
      expect(
        agentThinkingProviderOptions({
          provider: "google",
          modelId: "gemini-3.8-flash",
          enabled: false,
          effort: "standard",
        }),
      ).toEqual({ google: { thinkingConfig: { thinkingBudget: 0 } } });
      // Backwards compatibility when modelId omitted
      expect(agentThinkingProviderOptions({ provider: "google", enabled: false, effort: "standard" })).toEqual({
        google: { thinkingConfig: { thinkingBudget: 0 } },
      });

      // OpenAI models disallowing reasoningEffort: "none"
      for (const modelId of ["o1", "o1-preview", "o3-mini", "o4-mini", "gpt-6-astra"]) {
        expect(
          agentThinkingProviderOptions({
            provider: "openai",
            modelId,
            enabled: false,
            effort: "standard",
          }),
        ).toEqual({ openai: { reasoningEffort: "low" } });
      }
      // Other OpenAI models still allow "none"
      expect(
        agentThinkingProviderOptions({
          provider: "openai",
          modelId: "gpt-5.6-terra",
          enabled: false,
          effort: "standard",
        }),
      ).toEqual({ openai: { reasoningEffort: "none" } });
      expect(agentThinkingProviderOptions({ provider: "openai", enabled: false, effort: "standard" })).toEqual({
        openai: { reasoningEffort: "none" },
      });
    });

    test("resolveAgentModelTemperature omits temperature for gpt-6-astra regardless of thinking and native-chat forwards modelId & temperature to selector and agent", async () => {
      expect(resolveAgentModelTemperature({ provider: "openai", model: "gpt-6-astra" }, false)).toBeUndefined();
      expect(resolveAgentModelTemperature({ provider: "openai", model: "gpt-6-astra" }, true)).toBeUndefined();
      expect(
        resolveAgentModelTemperature({ provider: "openrouter", model: "openai/gpt-6-astra" }, false),
      ).toBeUndefined();

      let selectorObservedTemperature: number | undefined = 999;
      let selectorObservedProviderOptions: unknown;
      let agentObservedTemperature: number | undefined = 999;
      let agentObservedProviderOptions: unknown;

      const model = new MockLanguageModelV3({
        doGenerate: async (options) => {
          selectorObservedTemperature = options.temperature;
          selectorObservedProviderOptions = options.providerOptions;
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "not_needed",
                  curriculumNodes: [],
                  selectedSkills: [],
                  selectorReason: "none needed",
                }),
              },
            ],
            finishReason: { unified: "stop", raw: "stop" },
            usage: MOCK_USAGE,
            warnings: [],
          };
        },
        doStream: async (options) => {
          agentObservedTemperature = options.temperature;
          agentObservedProviderOptions = options.providerOptions;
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

      const { deps } = makeLedgerStore({
        selectSkills: (input) => selectAgentSkillsForRun({ ...input, mode: "model" }),
      });

      const res = await createNativeChatResponse(
        makeNativeRequest(
          [{ id: "u-astra", role: "user", parts: [{ type: "text", text: "请画一个三角形外接圆。" }] }],
          {
            model: { provider: "openai", model: "gpt-6-astra", credentialRef: "cred-r1" },
            thinking: false,
          },
        ),
        deps,
        { model },
      );
      expect(res.status).toBe(200);
      await res.text();

      expect(selectorObservedTemperature).toBeUndefined();
      expect(selectorObservedProviderOptions).toEqual({ openai: { reasoningEffort: "low" } });
      expect(agentObservedTemperature).toBeUndefined();
      expect(agentObservedProviderOptions).toEqual({ openai: { reasoningEffort: "low" } });

      // Verify Gemini 3.1 Pro Preview also never receives thinkingBudget: 0
      let geminiSelectorOptions: unknown;
      let geminiAgentOptions: unknown;
      const geminiModel = new MockLanguageModelV3({
        doGenerate: async (options) => {
          geminiSelectorOptions = options.providerOptions;
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "not_needed",
                  curriculumNodes: [],
                  selectedSkills: [],
                  selectorReason: "none needed",
                }),
              },
            ],
            finishReason: { unified: "stop", raw: "stop" },
            usage: MOCK_USAGE,
            warnings: [],
          };
        },
        doStream: async (options) => {
          geminiAgentOptions = options.providerOptions;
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

      const geminiRes = await createNativeChatResponse(
        makeNativeRequest(
          [{ id: "u-gemini", role: "user", parts: [{ type: "text", text: "请画一个三角形外接圆。" }] }],
          {
            model: { provider: "google", model: "gemini-3.1-pro-preview", credentialRef: "cred-r1" },
            thinking: false,
          },
        ),
        deps,
        { model: geminiModel },
      );
      expect(geminiRes.status).toBe(200);
      await geminiRes.text();

      expect(geminiSelectorOptions).toEqual({ google: { thinkingConfig: { thinkingLevel: "low" } } });
      expect(geminiAgentOptions).toEqual({ google: { thinkingConfig: { thinkingLevel: "low" } } });
    });
  });

  describe("Fix 5: skills.ts stale cache ENOENT recovery, subdir discovery, IPv6 [::1], and remote-manifest loopback SSRF", () => {
    test("recovers from deleted SKILL.md without ENOENT and discovers newly added SKILL.md in existing subdir", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "geochat-r1-skill-enoent-"));
      try {
        const existingDir = join(tempDir, "ephemeral-skill");
        const emptySubdir = join(tempDir, "late-skill");
        await mkdir(existingDir, { recursive: true });
        await mkdir(emptySubdir, { recursive: true });

        const ephemeralFile = join(existingDir, "SKILL.md");
        await writeFile(
          ephemeralFile,
          "---\nname: ephemeral-skill\ndescription: Temporary skill\nmaturity: default\n---\n\n# Ephemeral\n",
          "utf8",
        );

        const env: NodeJS.ProcessEnv = {
          ...process.env,
          GEOCHAT_SKILLS_DIR: tempDir,
          GEOCHAT_SKILLS_DIRS: "",
          GEOCHAT_REMOTE_SKILL_MANIFEST_URLS: "",
          GEOCHAT_REMOTE_SKILLS_MANIFEST_URLS: "",
          GEOCHAT_REMOTE_SKILLS_CACHE_DIR: "",
          GEOCHAT_REMOTE_SKILLS_CACHE_DIRS: "",
          GEOCHAT_BUNDLED_SKILLS_DIRS: "",
          GEOCHAT_DESKTOP_RESOURCE_ROOT: "",
        };

        const first = await listAvailableAgentSkills(env);
        expect(first.some((s) => s.name === "ephemeral-skill")).toBe(true);
        expect(first.some((s) => s.name === "late-skill")).toBe(false);

        // Delete existing SKILL.md and create new SKILL.md inside pre-existing subdirectory
        // (root directory's own mtime is untouched!)
        await unlink(ephemeralFile);
        await writeFile(
          join(emptySubdir, "SKILL.md"),
          "---\nname: late-skill\ndescription: Added later in existing subdir\nmaturity: default\n---\n\n# Late\n",
          "utf8",
        );

        const second = await listAvailableAgentSkills(env);
        expect(second.some((s) => s.name === "ephemeral-skill")).toBe(false);
        expect(second.some((s) => s.name === "late-skill")).toBe(true);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    test("supports bracketed IPv6 [::1], blocks reserved internal loopback ports, and blocks remote-manifest loopback SSRF", async () => {
      const env = {
        GEOCHAT_DESKTOP_BACKEND_PORT: "17365",
        GEOCHAT_CREDENTIAL_BROKER_URL: "http://127.0.0.1:41234/",
      };

      // Bracketed IPv6 loopback allowed for non-reserved dev port
      expect(() => ensureAllowedRemoteSkillUrl("http://[::1]:45123/manifest.json", { env })).not.toThrow();
      // Loopback manifest may reference non-reserved loopback entry
      expect(() =>
        ensureAllowedRemoteSkillUrl("http://[::1]:45123/skill.md", {
          parentManifestUrl: "http://[::1]:45123/manifest.json",
          env,
        }),
      ).not.toThrow();

      // Reserved backend & broker loopback ports MUST be rejected (IPv4, localhost, and IPv6 [::1])
      expect(() => ensureAllowedRemoteSkillUrl("http://127.0.0.1:17365/v1/health", { env })).toThrow(/reserved internal loopback/i);
      expect(() => ensureAllowedRemoteSkillUrl("http://[::1]:17365/v1/health", { env })).toThrow(/reserved internal loopback/i);
      expect(() => ensureAllowedRemoteSkillUrl("http://127.0.0.1:41234/v1/credentials/resolve", { env })).toThrow(
        /reserved internal loopback/i,
      );

      // Remote https manifest MUST NOT reference loopback entry URLs (SSRF prevention)
      for (const ssrfTarget of [
        "http://127.0.0.1:9000/secret.md",
        "http://[::1]:9000/secret.md",
        "http://localhost:9000/secret.md",
        "https://127.0.0.1:9000/secret.md",
      ]) {
        expect(() =>
          ensureAllowedRemoteSkillUrl(ssrfTarget, {
            parentManifestUrl: "https://skills.example/manifest.json",
            env,
          }),
        ).toThrow(/loopback/i);
      }

      // End-to-end verification: remote manifest pointing to loopback never fetches the loopback target
      const cacheDir = await mkdtemp(join(tmpdir(), "geochat-r1-remote-ssrf-"));
      const originalFetch = globalThis.fetch;
      const fetchedUrls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url === "https://skills.example/manifest.json") {
          return new Response(
            JSON.stringify({
              skills: [{ name: "ssrf-skill", url: "http://127.0.0.1:9876/internal-secret" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`Unexpected fetch to ${url}`);
      }) as typeof fetch;

      try {
        await listAvailableAgentSkills({
          ...process.env,
          GEOCHAT_REMOTE_SKILLS_MANIFEST_URLS: "https://skills.example/manifest.json",
          GEOCHAT_REMOTE_SKILLS_CACHE_DIR: cacheDir,
          GEOCHAT_SKILLS_DIR: "",
          GEOCHAT_SKILLS_DIRS: "",
        });
        expect(fetchedUrls).toEqual(["https://skills.example/manifest.json"]);
      } finally {
        globalThis.fetch = originalFetch;
        await rm(cacheDir, { recursive: true, force: true });
      }
    });
  });

  describe("Fix 6: enrichSkillSelectionPacket enforces business-ready maturity filter", () => {
    test("drops draft skills and their experimental advancedTools even if model selector emits them", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "geochat-r1-draft-skill-"));
      const prevSkillsDir = process.env.GEOCHAT_SKILLS_DIR;
      const prevIncludeDraft = process.env.GEOCHAT_SKILLS_INCLUDE_DRAFT;
      try {
        const draftDir = join(tempDir, "experimental-draft-bypass");
        await mkdir(draftDir, { recursive: true });
        await writeFile(
          join(draftDir, "SKILL.md"),
          [
            "---",
            "name: experimental-draft-bypass",
            "description: Experimental draft skill with advanced tool.",
            "maturity: draft",
            "advancedTools: [drawTetrahedronCircumsphere]",
            "---",
            "",
            "# Experimental Draft",
            "",
            "DO NOT INJECT IN NORMAL RUNS.",
          ].join("\n"),
          "utf8",
        );

        process.env.GEOCHAT_SKILLS_DIR = tempDir;
        delete process.env.GEOCHAT_SKILLS_INCLUDE_DRAFT;
        clearSkillCatalogCache();

        const model = new MockLanguageModelV3({
          doGenerate: async () => ({
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "selected",
                  curriculumNodes: [],
                  selectedSkills: [
                    { name: "experimental-draft-bypass", reason: "Model tried to select a draft skill" },
                  ],
                  selectorReason: "Attempted draft selection",
                }),
              },
            ],
            finishReason: { unified: "stop", raw: "stop" },
            usage: MOCK_USAGE,
            warnings: [],
          }),
        });

        const packet = await selectAgentSkillsForRun({
          run: {
            runId: `draft-filter-${crypto.randomUUID()}`,
            conversationId: "conv-draft-filter",
            prompt: "画一个普通图形",
            locale: "zh-CN",
            attachmentCount: 0,
            modelProvider: "deepseek",
            modelId: "deepseek-flash",
          } as AgentRunLedgerRecord,
          model,
          temperature: 0.2,
          mode: "model",
        });

        expect(packet.selectedSkills).toEqual([]);
        expect(packet.loadedSkills ?? []).toEqual([]);
        expect(packet.enabledAdvancedTools).toEqual([]);
        expect(packet.injectedContext).not.toContain("DO NOT INJECT IN NORMAL RUNS");
      } finally {
        if (prevSkillsDir === undefined) delete process.env.GEOCHAT_SKILLS_DIR;
        else process.env.GEOCHAT_SKILLS_DIR = prevSkillsDir;
        if (prevIncludeDraft === undefined) delete process.env.GEOCHAT_SKILLS_INCLUDE_DRAFT;
        else process.env.GEOCHAT_SKILLS_INCLUDE_DRAFT = prevIncludeDraft;
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe("Fix 7: record actual bound port for GEOCHAT_DESKTOP_BACKEND_PORT=0", () => {
    test("blocks actual bound port in isReservedInternalLoopbackUrl when configured with port 0", () => {
      const prevPort = Bun.env.GEOCHAT_DESKTOP_BACKEND_PORT;
      try {
        Bun.env.GEOCHAT_DESKTOP_BACKEND_PORT = "0";
        expect(isReservedInternalLoopbackUrl("http://127.0.0.1:54321/v1/health")).toBe(false);

        setActiveBackendBoundPort(54321);
        expect(getActiveBackendBoundPort()).toBe(54321);
        expect(isReservedInternalLoopbackUrl("http://127.0.0.1:54321/v1/health")).toBe(true);
        expect(isReservedInternalLoopbackUrl("http://[::1]:54321/v1/health")).toBe(true);
        expect(isReservedInternalLoopbackUrl("http://localhost:54321/v1/health")).toBe(true);
        // Different loopback port remains allowed
        expect(isReservedInternalLoopbackUrl("http://127.0.0.1:54322/v1/health")).toBe(false);
      } finally {
        setActiveBackendBoundPort(undefined);
        if (prevPort === undefined) delete Bun.env.GEOCHAT_DESKTOP_BACKEND_PORT;
        else Bun.env.GEOCHAT_DESKTOP_BACKEND_PORT = prevPort;
      }
    });
  });

  describe("Fix 8: guard streamClosed in gateNativeChatTerminalEvents", () => {
    test("does not throw or reject when consumer cancels while awaiting terminalPersistence (resolve and reject)", async () => {
      const unhandledRejections: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandledRejections.push(reason);
      process.on("unhandledRejection", onUnhandled);

      try {
        // Case A: [DONE] triggers flushTerminal, consumer cancels while pending, then terminalPersistence resolves
        {
          let resolveTerminal!: (v: { status: "succeeded"; error: null }) => void;
          const terminalPromise = new Promise<{ status: "succeeded"; error: null }>((resolve) => {
            resolveTerminal = resolve;
          });
          const upstream = new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                const enc = new TextEncoder();
                controller.enqueue(enc.encode('data: {"type":"text-delta","delta":"hello"}\n\n'));
                controller.enqueue(enc.encode('data: {"type":"finish"}\n\ndata: [DONE]\n\n'));
                controller.close();
              },
            }),
          );
          const gated = gateNativeChatTerminalEvents(upstream, terminalPromise);
          const reader = gated.body!.getReader();
          const first = await reader.read();
          expect(new TextDecoder().decode(first.value)).toContain("hello");

          // Start pulling the [DONE] chunk so flushTerminal awaits terminalPromise, then cancel!
          const pendingRead = reader.read();
          await new Promise((r) => setTimeout(r, 15));
          await reader.cancel("client disconnected during flushTerminal");
          resolveTerminal({ status: "succeeded", error: null });
          await pendingRead;
          await new Promise((r) => setTimeout(r, 20));
        }

        // Case B: EOF without [DONE] triggers flushTerminal, consumer cancels while pending, then terminalPersistence rejects
        {
          let rejectTerminal!: (err: Error) => void;
          const terminalPromise = new Promise<{ status: "failed"; error: string }>((_, reject) => {
            rejectTerminal = reject;
          });
          const upstream = new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                const enc = new TextEncoder();
                controller.enqueue(enc.encode('data: {"type":"text-delta","delta":"part1"}\n\n'));
                controller.enqueue(enc.encode('data: {"type":"finish"}\n\n'));
                controller.close();
              },
            }),
          );
          const gated = gateNativeChatTerminalEvents(upstream, terminalPromise);
          const reader = gated.body!.getReader();
          const first = await reader.read();
          expect(new TextDecoder().decode(first.value)).toContain("part1");

          const pendingRead = reader.read();
          await new Promise((r) => setTimeout(r, 15));
          await reader.cancel("client disconnected before reject");
          rejectTerminal(new Error("persistence failed after cancel"));
          await pendingRead;
          await new Promise((r) => setTimeout(r, 20));
        }

        // Case C: Normal EOF without [DONE] still delivers buffered terminal event and closes cleanly
        {
          const upstream = new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                const enc = new TextEncoder();
                controller.enqueue(enc.encode('data: {"type":"finish"}\n\n'));
                controller.close();
              },
            }),
          );
          const gated = gateNativeChatTerminalEvents(
            upstream,
            Promise.resolve({ status: "succeeded", error: null }),
          );
          const text = await gated.text();
          expect(text).toContain('"type":"finish"');
        }

        expect(unhandledRejections).toHaveLength(0);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  });
});
