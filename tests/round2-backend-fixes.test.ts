import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simulateReadableStream, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import {
  agentThinkingProviderOptions,
  isOpenAiDisallowsNoneReasoningEffort,
  type AgentRunLedgerRecord,
} from "@geochat-ai/app/agent-run";
import { createBackendPlanningTools } from "../backend/src/agent/ai-sdk-tools";
import {
  createNativeChatResponse,
  resolveAgentModelTemperature,
  type NativeChatDependencies,
  type NativeChatRequest,
} from "../backend/src/agent/native-chat";
import {
  clearSkillSelectionCache,
  selectAgentSkillsForRun,
  type AgentSkillSelectionPacket,
} from "../backend/src/agent/skill-selector";
import { clearSkillCatalogCache, ensureAllowedRemoteSkillUrl } from "../backend/src/agent/skills";
import {
  CredentialResolutionError,
  createCredentialResolverFromEnvironment,
  isLoopbackHostname,
  isReservedInternalLoopbackUrl,
  isUnspecifiedHostname,
  setActiveBackendBoundPort,
} from "../backend/src/credentials/resolver";
import { createDatabase } from "../backend/src/db/client";
import {
  createProblemBankRepository,
  problemMediaFromRawPayload,
} from "../backend/src/db/problem-bank-repository";
import { problemSources, problems } from "../backend/src/db/schema";

const CREDENTIAL_REF = "9db97593-5568-40fa-b800-8d0febc67907";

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
    ...overrides,
  };
  return { deps, ledgers };
}

function makeNativeRequest(
  messages: UIMessage[],
  overrides: Partial<NativeChatRequest> = {},
): NativeChatRequest {
  return {
    conversationId: overrides.conversationId ?? `conv-r2-${crypto.randomUUID()}`,
    runId: overrides.runId ?? `run-r2-${crypto.randomUUID()}`,
    messages,
    ...(overrides.providerMessages ? { providerMessages: overrides.providerMessages } : {}),
    model: overrides.model ?? {
      provider: "openai",
      model: "gpt-5.6-terra",
      credentialRef: "cred-r2",
    },
    locale: overrides.locale ?? "zh-CN",
    thinking: overrides.thinking ?? false,
    thinkingEffort: overrides.thinkingEffort ?? "standard",
  };
}

describe("Round 2 Backend Fixes", () => {
  afterEach(() => {
    clearSkillCatalogCache();
    clearSkillSelectionCache();
    setActiveBackendBoundPort(undefined);
  });

  describe("Fix 1: disabled Agent Skills via providerMessages hides skill discovery tools", () => {
    const disabledSelection: AgentSkillSelectionPacket = {
      status: "disabled",
      curriculumNodes: [],
      selectedSkills: [],
      enabledAdvancedTools: [],
      selectorReason: "Disabled by runtime policy",
      injectedContext: "",
    };

    test("createBackendPlanningTools honors options.skillsEnabled without contaminating policyContext.prompt", () => {
      const cleanRun = { prompt: "画一个二维圆。", tools: [] };

      const hiddenTools = createBackendPlanningTools("zh-CN", [], disabledSelection, cleanRun, {
        skillsEnabled: false,
      });
      expect("listSkills" in hiddenTools).toBe(false);
      expect("searchSkills" in hiddenTools).toBe(false);
      expect("loadSkill" in hiddenTools).toBe(false);
      expect("executeGeoGebraCommands" in hiddenTools).toBe(true);

      const fallbackTools = createBackendPlanningTools("zh-CN", [], disabledSelection, cleanRun);
      expect("listSkills" in fallbackTools).toBe(true);
      expect("searchSkills" in fallbackTools).toBe(true);
      expect("loadSkill" in fallbackTools).toBe(true);

      const explicitlyEnabledTools = createBackendPlanningTools("zh-CN", [], disabledSelection, cleanRun, {
        skillsEnabled: true,
      });
      expect("listSkills" in explicitlyEnabledTools).toBe(true);
      expect("searchSkills" in explicitlyEnabledTools).toBe(true);
      expect("loadSkill" in explicitlyEnabledTools).toBe(true);
    });

    test("createNativeChatResponse hides listSkills/searchSkills/loadSkill when disabled only via providerMessages", async () => {
      for (const policySuffix of [
        "Agent Skills are disabled for this run.",
        "本轮已关闭 Agent Skills。",
      ]) {
        const observedToolNames: string[] = [];
        const { deps, ledgers } = makeLedgerStore({
          selectSkills: (input) => selectAgentSkillsForRun({ ...input, mode: "deterministic" }),
        });

        const model = new MockLanguageModelV3({
          doStream: async (options) => {
            observedToolNames.push(...(options.tools ?? []).map((t) => t.name));
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: "text-start", id: "t1" },
                  { type: "text-delta", id: "t1", delta: "已完成。" },
                  { type: "text-end", id: "t1" },
                  { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: MOCK_USAGE },
                ],
              }),
            };
          },
        });

        const visiblePrompt = "画一个三角形外接圆";
        const visibleMessage: UIMessage = {
          id: `u-vis-${crypto.randomUUID()}`,
          role: "user",
          parts: [{ type: "text", text: visiblePrompt }],
        };
        const providerMessage: UIMessage = {
          ...visibleMessage,
          parts: [{ type: "text", text: `${visiblePrompt}\n\n${policySuffix}` }],
        };

        const runId = `run-r2-skills-disabled-${crypto.randomUUID()}`;
        const res = await createNativeChatResponse(
          makeNativeRequest([visibleMessage], {
            runId,
            providerMessages: [providerMessage],
          }),
          deps,
          { model },
        );
        expect(res.status).toBe(200);
        await res.text();

        expect(observedToolNames.length).toBeGreaterThan(0);
        expect(observedToolNames).not.toContain("listSkills");
        expect(observedToolNames).not.toContain("searchSkills");
        expect(observedToolNames).not.toContain("loadSkill");

        // Persisted ledger prompt stays clean (uncontaminated by provider-only policy text)
        expect(ledgers.get(runId)?.prompt).toBe(visiblePrompt);
        expect(ledgers.get(runId)?.skillSelection?.status).toBe("disabled");
      }
    });
  });

  describe("Fix 2: hardened loopback & unspecified-address SSRF defenses", () => {
    test("isLoopbackHostname handles trailing dots, *.localhost, and IPv4-mapped IPv6 loopback", () => {
      for (const host of [
        "localhost",
        "LOCALHOST",
        "localhost.",
        "localhost...",
        "sub.localhost",
        "deep.sub.localhost.",
        "::1",
        "[::1]",
        "127.0.0.1",
        "127.0.0.1.",
        "127.255.255.254",
        "::ffff:127.0.0.1",
        "[::ffff:127.0.0.1]",
        "::ffff:7f00:1",
        "[::ffff:7f00:1]",
        "[::ffff:7fff:fffe]",
        new URL("http://[::ffff:127.0.0.1]:17365/").hostname,
        new URL("http://localhost.:17365/").hostname,
        new URL("http://api.localhost:17365/").hostname,
      ]) {
        expect(isLoopbackHostname(host), host).toBe(true);
      }

      for (const host of [
        "",
        "128.0.0.1",
        "127.0.0.256",
        "::ffff:127.0.0.256",
        "[::ffff:8000:1]",
        "localhost.example",
        "notlocalhost",
        "[::2]",
        "0.0.0.0",
        "::",
        "[::]",
        "api.openai.com",
      ]) {
        expect(isLoopbackHostname(host), host).toBe(false);
      }
    });

    test("isUnspecifiedHostname matches 0.0.0.0 and :: (bracketed/unbracketed/trailing-dot)", () => {
      for (const host of [
        "0.0.0.0",
        "0.0.0.0.",
        "::",
        "[::]",
        " [::] ",
        "::ffff:0:0",
        "[::ffff:0:0]",
        "[::ffff:0.0.0.0]",
        new URL("http://0.0.0.0:17365/").hostname,
        new URL("http://[::]:17365/").hostname,
        new URL("http://[::ffff:0.0.0.0]:17365/").hostname,
      ]) {
        expect(isUnspecifiedHostname(host), host).toBe(true);
      }

      for (const host of ["127.0.0.1", "[::1]", "localhost", "0.0.0.1", "example.com"]) {
        expect(isUnspecifiedHostname(host), host).toBe(false);
      }
    });

    test("isReservedInternalLoopbackUrl and credential resolver reject loopback aliases and unspecified addresses", async () => {
      const env = {
        GEOCHAT_DESKTOP_BACKEND_PORT: "17365",
        GEOCHAT_CREDENTIAL_BROKER_URL: "http://127.0.0.1:41234/",
        GEOCHAT_CREDENTIAL_BROKER_TOKEN: "broker-token",
      };

      for (const reservedUrl of [
        "http://localhost.:17365/v1/health",
        "http://sub.localhost:17365/v1/health",
        "http://[::ffff:127.0.0.1]:17365/v1/health",
        "http://[::ffff:7f00:1]:41234/v1/credentials/resolve",
        "http://0.0.0.0:17365/v1/health",
        "http://[::]:17365/v1/health",
        "https://0.0.0.0:41234/v1/credentials/resolve",
        "https://[::]:41234/v1/credentials/resolve",
      ]) {
        expect(isReservedInternalLoopbackUrl(reservedUrl, env), reservedUrl).toBe(true);
      }

      // isCanonicalProviderUrl inside credential resolver must reject unspecified addresses on ANY port/protocol
      // as well as reserved internal loopback aliases
      for (const unsafeBaseUrl of [
        "https://0.0.0.0/",
        "https://0.0.0.0:8443/v1",
        "http://0.0.0.0:8080/v1",
        "https://[::]/v1",
        "http://[::]:8080/v1",
        "http://localhost.:17365/",
        "http://sub.localhost:17365/",
        "http://[::ffff:127.0.0.1]:17365/",
        "http://[::ffff:127.0.0.1]:41234/",
      ]) {
        const resolver = createCredentialResolverFromEnvironment(
          env,
          (async () =>
            Response.json({
              schemaVersion: 1,
              secret: "provider-secret",
              provider: "custom",
              protocol: "openai-compatible",
              canonicalBaseUrl: unsafeBaseUrl,
            })) as unknown as typeof fetch,
        );
        await expect(resolver.resolve(CREDENTIAL_REF)).rejects.toMatchObject({
          code: "credential_broker_invalid_response",
        });
        await expect(resolver.resolve(CREDENTIAL_REF)).rejects.toBeInstanceOf(CredentialResolutionError);
      }
    });

    test("ensureAllowedRemoteSkillUrl unconditionally blocks unspecified hosts and blocks loopback aliases from remote manifests", () => {
      const env = {
        GEOCHAT_DESKTOP_BACKEND_PORT: "17365",
        GEOCHAT_CREDENTIAL_BROKER_URL: "http://127.0.0.1:41234/",
      };

      // Unspecified addresses are never allowed as top-level or manifest entry URLs (http or https)
      for (const unspecifiedUrl of [
        "http://0.0.0.0:9000/manifest.json",
        "https://0.0.0.0/manifest.json",
        "http://[::]:9000/manifest.json",
        "https://[::]/manifest.json",
        "http://[::ffff:0.0.0.0]:9000/manifest.json",
      ]) {
        expect(() => ensureAllowedRemoteSkillUrl(unspecifiedUrl, { env }), unspecifiedUrl).toThrow(/unspecified/i);
        expect(
          () =>
            ensureAllowedRemoteSkillUrl(unspecifiedUrl, {
              parentManifestUrl: "http://127.0.0.1:9000/manifest.json",
              env,
            }),
          `child ${unspecifiedUrl}`,
        ).toThrow(/unspecified/i);
      }

      // Remote manifest must not reference loopback bypass variants
      for (const bypassTarget of [
        "http://localhost.:9000/skill.md",
        "https://localhost.:9000/skill.md",
        "http://sub.localhost:9000/skill.md",
        "https://sub.localhost:9000/skill.md",
        "http://[::ffff:127.0.0.1]:9000/skill.md",
        "https://[::ffff:127.0.0.1]:9000/skill.md",
      ]) {
        expect(
          () =>
            ensureAllowedRemoteSkillUrl(bypassTarget, {
              parentManifestUrl: "https://skills.example/manifest.json",
              env,
            }),
          bypassTarget,
        ).toThrow(/loopback/i);
      }

      // Reserved internal ports via loopback aliases are also blocked even at top level
      for (const reservedAlias of [
        "http://localhost.:17365/v1/health",
        "http://sub.localhost:17365/v1/health",
        "http://[::ffff:127.0.0.1]:17365/v1/health",
      ]) {
        expect(() => ensureAllowedRemoteSkillUrl(reservedAlias, { env }), reservedAlias).toThrow(
          /reserved internal loopback/i,
        );
      }
    });
  });

  describe("Fix 3: gemini-3.5-flash-lite thinkingLevel & OpenAI reasoning-only effort/temperature sync", () => {
    test("gemini-3.5-flash-lite uses thinkingLevel: low instead of thinkingBudget: 0 when thinking is disabled", () => {
      for (const modelId of [
        "gemini-3.5-flash-lite",
        "google/gemini-3.5-flash-lite",
        "gemini-3.5-flash-lite-preview",
        "gemini-3.1-pro-preview",
        "gemini-2.5-pro",
      ]) {
        expect(
          agentThinkingProviderOptions({
            provider: "google",
            modelId,
            enabled: false,
            effort: "standard",
          }),
          modelId,
        ).toEqual({ google: { thinkingConfig: { thinkingLevel: "low" } } });
      }

      // Enabled thinking on gemini-3.5-flash-lite still uses thinkingBudget + includeThoughts
      expect(
        agentThinkingProviderOptions({
          provider: "google",
          modelId: "gemini-3.5-flash-lite",
          enabled: true,
          effort: "standard",
        }),
      ).toEqual({ google: { thinkingConfig: { thinkingBudget: 8192, includeThoughts: true } } });

      // Other flash models keep thinkingBudget: 0
      expect(
        agentThinkingProviderOptions({
          provider: "google",
          modelId: "gemini-3.8-flash",
          enabled: false,
          effort: "standard",
        }),
      ).toEqual({ google: { thinkingConfig: { thinkingBudget: 0 } } });
    });

    test("isOpenAiDisallowsNoneReasoningEffort, agentThinkingProviderOptions, and resolveAgentModelTemperature stay in sync", () => {
      const disallowsNone = [
        "o1",
        "o1-preview",
        "o3",
        "o3-mini",
        "o4-mini",
        "gpt-6-astra",
        "gpt-6.1-astra",
        "gpt-6-sol",
        "gpt-6.2-sol",
        "gpt-5",
        "gpt-5-2025-08-07",
        "gpt-5-mini",
        "gpt-5-mini-2025-08-07",
        "gpt-5-nano",
        "gpt-5-pro",
        "gpt-5-codex",
        "gpt-5.2-pro",
        "gpt-5.4-pro",
        "gpt-5.2-codex",
        "openai/gpt-6.1-sol",
        "openai/gpt-5-mini",
      ];

      for (const modelId of disallowsNone) {
        expect(isOpenAiDisallowsNoneReasoningEffort(modelId), modelId).toBe(true);
        expect(
          agentThinkingProviderOptions({
            provider: "openai",
            modelId,
            enabled: false,
            effort: "standard",
          }),
          `thinking off: ${modelId}`,
        ).toEqual({ openai: { reasoningEffort: "low" } });
        expect(
          resolveAgentModelTemperature({ provider: "openai", model: modelId }, false),
          `openai temp: ${modelId}`,
        ).toBeUndefined();
        expect(
          resolveAgentModelTemperature(
            { provider: "openrouter", model: modelId.includes("/") ? modelId : `openai/${modelId}` },
            false,
          ),
          `openrouter temp: ${modelId}`,
        ).toBeUndefined();
      }

      const allowsNone = [
        "gpt-5.6",
        "gpt-5.6-mini",
        "gpt-5.6-terra",
        "gpt-5.6-luna",
        "gpt-5.6-sol",
        "gpt-5.1",
        "gpt-5.4",
        "gpt-4o",
      ];

      for (const modelId of allowsNone) {
        expect(isOpenAiDisallowsNoneReasoningEffort(modelId), modelId).toBe(false);
        expect(
          agentThinkingProviderOptions({
            provider: "openai",
            modelId,
            enabled: false,
            effort: "standard",
          }),
          `thinking off: ${modelId}`,
        ).toEqual({ openai: { reasoningEffort: "none" } });
        expect(
          resolveAgentModelTemperature({ provider: "openai", model: modelId }, false),
          `openai temp: ${modelId}`,
        ).toBeDefined();
      }
    });
  });

  describe("Fix 4: Claude 5 adaptive thinking effort mapping", () => {
    test("uses adaptive thinking + effort for claude-sonnet-5 / claude-opus-5 / claude-fable-5*", () => {
      for (const modelId of ["claude-sonnet-5", "claude-opus-5", "claude-fable-5-1", "anthropic/claude-sonnet-5"]) {
        expect(
          agentThinkingProviderOptions({
            provider: "anthropic",
            modelId,
            enabled: true,
            effort: "light",
          }),
          `${modelId} light`,
        ).toEqual({ anthropic: { thinking: { type: "adaptive" }, effort: "low" } });
        expect(
          agentThinkingProviderOptions({
            provider: "anthropic",
            modelId,
            enabled: true,
            effort: "standard",
          }),
          `${modelId} standard`,
        ).toEqual({ anthropic: { thinking: { type: "adaptive" }, effort: "medium" } });
        expect(
          agentThinkingProviderOptions({
            provider: "anthropic",
            modelId,
            enabled: true,
            effort: "extended",
          }),
          `${modelId} extended`,
        ).toEqual({ anthropic: { thinking: { type: "adaptive" }, effort: "high" } });
        expect(
          agentThinkingProviderOptions({
            provider: "anthropic",
            modelId,
            enabled: false,
            effort: "standard",
          }),
          `${modelId} disabled`,
        ).toEqual({ anthropic: { thinking: { type: "disabled" } } });
      }
    });

    test("keeps enabled + budgetTokens for legacy Anthropic models and omitted modelId", () => {
      for (const modelId of ["claude-haiku-4-5-20251001", undefined]) {
        expect(
          agentThinkingProviderOptions({
            provider: "anthropic",
            ...(modelId ? { modelId } : {}),
            enabled: true,
            effort: "light",
          }),
        ).toEqual({ anthropic: { thinking: { type: "enabled", budgetTokens: 2048 } } });
        expect(
          agentThinkingProviderOptions({
            provider: "anthropic",
            ...(modelId ? { modelId } : {}),
            enabled: true,
            effort: "standard",
          }),
        ).toEqual({ anthropic: { thinking: { type: "enabled", budgetTokens: 8192 } } });
        expect(
          agentThinkingProviderOptions({
            provider: "anthropic",
            ...(modelId ? { modelId } : {}),
            enabled: true,
            effort: "extended",
          }),
        ).toEqual({ anthropic: { thinking: { type: "enabled", budgetTokens: 24576 } } });
      }
    });
  });

  describe("Fix 5: problemMediaFromRawPayload guards null/array rawPayload and metadata", () => {
    test("does not crash on metadata: null or malformed rawPayload shapes and still reads valid media", () => {
      expect(problemMediaFromRawPayload({ metadata: null })).toEqual([]);
      expect(problemMediaFromRawPayload({ metadata: [] })).toEqual([]);
      expect(problemMediaFromRawPayload({ metadata: "not-an-object" })).toEqual([]);
      expect(problemMediaFromRawPayload(null)).toEqual([]);
      expect(problemMediaFromRawPayload(undefined)).toEqual([]);
      expect(problemMediaFromRawPayload([])).toEqual([]);

      expect(
        problemMediaFromRawPayload({
          metadata: {
            sourceMedia: [{ kind: "image", url: "https://cdn.example/diagram.png", width: 640, height: 480 }],
          },
        }),
      ).toEqual([
        {
          kind: "image",
          path: null,
          url: "https://cdn.example/diagram.png",
          r2Key: null,
          r2Url: null,
          trackingUrl: null,
          sha256: null,
          byteSize: null,
          contentType: null,
          width: 640,
          height: 480,
          alt: null,
        },
      ]);
    });

    test("ProblemBankRepository.getProblemDetail handles stored rawPayload with metadata: null", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "geochat-r2-problem-bank-"));
      const db = createDatabase({ databasePath: join(tempDir, "test.sqlite") });
      try {
        const now = new Date();
        db.insert(problemSources)
          .values({
            id: "src-r2-null-meta",
            kind: "manual",
            name: "Round 2 Test Source",
            version: "1",
            sourcePath: null,
            sourceHash: "hash-r2",
            importedAt: now,
            rawMetadata: {},
          })
          .run();
        db.insert(problems)
          .values({
            id: "prob-r2-null-meta",
            sourceId: "src-r2-null-meta",
            sourceItemId: "item-1",
            title: "Null metadata problem",
            prompt: "Draw a square.",
            answer: null,
            analysis: null,
            kind: "math_problem",
            taskType: "draw",
            questionType: "open_ended",
            paper: null,
            year: null,
            score: null,
            category: "geometry",
            difficulty: "easy",
            visualPotential: true,
            rawPayload: { metadata: null },
            createdAt: now,
            updatedAt: now,
          })
          .run();

        const repo = createProblemBankRepository(
          {
            requestedDriver: "sqlite",
            sqlitePath: join(tempDir, "test.sqlite"),
            migrationsSchema: "sqlite",
          },
          db,
        );
        const detail = await repo.getProblemDetail("prob-r2-null-meta");
        expect(detail).toBeDefined();
        expect(detail?.id).toBe("prob-r2-null-meta");
        expect(detail?.media).toEqual([]);
      } finally {
        db.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });
});
