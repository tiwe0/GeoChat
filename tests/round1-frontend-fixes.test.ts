import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ThemeProvider } from "@mui/material/styles";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import type { UIMessage } from "ai";
import {
  CONFIG_STORAGE_KEY,
  DEFAULT_DESKTOP_CONFIG,
  installDesktopConfigStorage,
} from "../src/shared/desktop/desktop-config";
import type { DesktopConfig } from "../src/shared/desktop/workbench-types";
import { completeInterruptedToolParts } from "../src/renderer-react/src/features/agent-run/nativeRunRequest";
import { convertToAssistantUiMessage } from "../src/renderer-react/src/features/assistant-ui/messageAdapter";
import { shouldExpandAssistantProcessGroup } from "../src/renderer-react/src/features/assistant-ui/GeoChatMessageParts";
import {
  LOCAL_MODEL_OPTIONS,
  customModelCatalogId,
  loadModelCatalog,
} from "../src/renderer-react/src/features/models/modelCatalog";
import { resolveCatalogSelection } from "../src/renderer-react/src/features/assistant-workspace/useAssistantModelState";
import {
  shouldAutoLaunchOnboardingTour,
  shouldShowFirstRunSetup,
} from "../src/renderer-react/src/features/assistant-workspace/useOnboardingState";
import {
  extractGeoGebraObjectNames,
  selectCanvasObject,
} from "../src/renderer-react/src/features/geogebra/CanvasObjectChips";
import {
  EMPTY_CONSTRUCTION_TIMELINE,
  recordConstructionTurnCheckpoints,
} from "../src/renderer-react/src/features/geogebra/useConstructionTimeline";
import {
  clearProblemBankSessionPages,
  loadProblemBankSnapshot,
  problemBankSession,
  updateProblemBankSessionCacheState,
  updateProblemBankSessionDownloadState,
} from "../src/renderer-react/src/features/problem-bank/problemBankStore";
import { AgentDisplayToolResult } from "../src/renderer-react/src/features/chat/AgentDisplayToolResult";
import {
  GeoGebraController,
  isSafeGeoGebraObjectName,
  perspectiveOmitsPrimary2D,
} from "../packages/geogebra-runtime/src/controller";
import type { GeoGebraApi } from "../packages/geogebra-runtime/src/ggbdeploy-wrapper";
import type { GeoGebraRuntimePort } from "../src/renderer-react/src/geogebra/runtime";
import { en } from "../src/renderer-react/src/i18n/locales/en";
import { zhCN } from "../src/renderer-react/src/i18n/locales/zh-CN";
import { copilotTheme } from "../src/renderer-react/src/theme";

const rendererRoot = join(import.meta.dir, "../src/renderer-react/src");
const readRenderer = (path: string) => readFileSync(join(rendererRoot, path), "utf8");

async function createTestI18n(lng: "zh-CN" | "en" = "en") {
  const instance = i18next.createInstance();
  await instance.init({
    lng,
    resources: {
      "zh-CN": { translation: zhCN },
      en: { translation: en },
    },
  });
  return instance;
}

const configStore = new Map<string, string>();
function setTestDesktopConfig(config: DesktopConfig) {
  configStore.set(CONFIG_STORAGE_KEY, JSON.stringify(config));
  installDesktopConfigStorage({
    getItem: (key) => configStore.get(key) ?? null,
    setItem: (key, value) => {
      configStore.set(key, value);
    },
  });
}

afterEach(() => {
  setTestDesktopConfig(DEFAULT_DESKTOP_CONFIG);
  problemBankSession.snapshot = null;
  problemBankSession.snapshotRequest = null;
  clearProblemBankSessionPages();
});

describe("Round 1 Finding 1: resetCanvas approval denial & pending approval expansion", () => {
  test("completeInterruptedToolParts preserves approval-responded denial and reason while still marking interrupted parts", () => {
    const messages = [
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          {
            type: "tool-resetCanvas",
            toolCallId: "tc-deny",
            state: "approval-responded",
            input: {},
            approval: {
              id: "appr-1",
              approved: false,
              reason: "Keep my current triangle.",
            },
          },
          {
            type: "tool-executeGeoGebraCommands",
            toolCallId: "tc-interrupted",
            state: "input-available",
            input: { commands: ["A=(0,0)"] },
          },
        ],
      },
    ] as unknown as UIMessage[];

    const completed = completeInterruptedToolParts(messages);
    const parts = completed[0]!.parts as Array<Record<string, unknown>>;
    expect(parts[0]?.state).toBe("approval-responded");
    expect((parts[0]?.approval as { approved: boolean; reason?: string })?.approved).toBe(false);
    expect((parts[0]?.approval as { approved: boolean; reason?: string })?.reason).toBe("Keep my current triangle.");
    expect(parts[1]?.state).toBe("output-error");
    expect(parts[1]?.errorText).toBe("Tool execution was interrupted before a result was received.");
  });

  test("convertToAssistantUiMessage projects denied approval-responded tool parts as error results", () => {
    const message = {
      id: "assistant-2",
      role: "assistant",
      parts: [
        {
          type: "tool-resetCanvas",
          toolCallId: "tc-deny-2",
          state: "approval-responded",
          input: {},
          approval: {
            id: "appr-2",
            approved: false,
            reason: "User declined this action.",
          },
        },
        {
          type: "tool-resetCanvas",
          toolCallId: "tc-deny-default",
          state: "approval-responded",
          input: {},
          approval: {
            id: "appr-3",
            approved: false,
          },
        },
      ],
    } as unknown as UIMessage;

    const projected = convertToAssistantUiMessage(message);
    const content = projected.content as unknown as Array<Record<string, unknown>>;
    expect(content[0]).toMatchObject({
      type: "tool-call",
      toolCallId: "tc-deny-2",
      toolName: "resetCanvas",
      result: "User declined this action.",
      isError: true,
    });
    expect(content[1]).toMatchObject({
      type: "tool-call",
      toolCallId: "tc-deny-default",
      toolName: "resetCanvas",
      result: "Tool execution denied",
      isError: true,
    });
  });

  test("AssistantProcessGroup stays expanded when a pending tool approval exists even if chat is ready with final content", () => {
    expect(
      shouldExpandAssistantProcessGroup({
        active: false,
        hasFailure: false,
        hasPendingApproval: true,
        hasFinalContent: true,
      }),
    ).toBe(true);
    expect(
      shouldExpandAssistantProcessGroup({
        active: false,
        hasFailure: false,
        hasPendingApproval: false,
        hasFinalContent: true,
      }),
    ).toBe(false);
  });

  test("useAgentRunChat guards addToolApprovalResponse in catch with isCurrentRun()", () => {
    const source = readRenderer("hooks/useAgentRunChat.ts");
    const catchIndex = source.indexOf("} catch (error) {\n          if (!isCurrentRun()) return;");
    expect(catchIndex).toBeGreaterThan(-1);
  });
});

describe("Round 1 Findings 2 & 3: Manual Model ID & custom: namespace collision elimination", () => {
  test("loadModelCatalog appends non-builtin manual model ID for built-in providers and switches selection when config changes", () => {
    setTestDesktopConfig({
      ...DEFAULT_DESKTOP_CONFIG,
      model: {
        ...DEFAULT_DESKTOP_CONFIG.model,
        provider: "openai",
        model: "gpt-5.4-preview",
      },
    });

    const catalog = loadModelCatalog();
    const manualEntry = catalog.find((entry) => entry.provider === "openai" && entry.id === "gpt-5.4-preview");
    expect(manualEntry).toBeDefined();
    expect(manualEntry?.label).toBe("gpt-5.4-preview");

    const builtinModelId = LOCAL_MODEL_OPTIONS[0]!.id;

    // When config.model changes (user clicked Apply in ModelSettings), selection switches to the manual model.
    const switched = resolveCatalogSelection({
      models: catalog,
      currentModel: builtinModelId,
      configuredModel: { provider: "openai", model: "gpt-5.4-preview" },
      configModelChanged: true,
    });
    expect(switched?.id).toBe("gpt-5.4-preview");
    expect(switched?.provider).toBe("openai");

    // When config.model has NOT changed, keep the user's current chat dropdown selection.
    const preserved = resolveCatalogSelection({
      models: catalog,
      currentModel: builtinModelId,
      configuredModel: { provider: "openai", model: "gpt-5.4-preview" },
      configModelChanged: false,
    });
    expect(preserved?.id).toBe(builtinModelId);
  });

  test("customModelCatalogId always prefixes custom: so deepseek-chat and custom:deepseek-chat never collide", () => {
    expect(customModelCatalogId("deepseek-chat")).toBe("custom:deepseek-chat");
    expect(customModelCatalogId("custom:deepseek-chat")).toBe("custom:custom:deepseek-chat");
    expect(customModelCatalogId("my-private-model")).toBe("custom:my-private-model");

    setTestDesktopConfig({
      ...DEFAULT_DESKTOP_CONFIG,
      customProvider: {
        name: "My Gateway",
        baseUrl: "https://gateway.example.com/v1",
        credentialRef: "cred-custom",
        protocol: "openai-compatible",
        models: [
          { name: "Proxied DeepSeek", callName: "deepseek-chat", supportsImages: false },
          { name: "Prefixed Model", callName: "custom:deepseek-chat", supportsImages: true },
          { name: "Private Model", callName: "my-private-model", supportsImages: false },
        ],
      },
    });

    const catalog = loadModelCatalog();
    const customEntries = catalog.filter((entry) => entry.provider === "custom");
    const ids = customEntries.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(3);
    expect(customEntries.map((entry) => ({ id: entry.id, callName: entry.callName }))).toEqual([
      { id: "custom:deepseek-chat", callName: "deepseek-chat" },
      { id: "custom:custom:deepseek-chat", callName: "custom:deepseek-chat" },
      { id: "custom:my-private-model", callName: "my-private-model" },
    ]);

    // Interrupted-run restore matches either catalog id or raw wire callName.
    const workspaceSource = readRenderer("features/assistant-workspace/AssistantWorkspace.tsx");
    expect(workspaceSource).toContain(
      "(option.id === run.modelId || option.callName === run.modelId) && option.provider === run.modelProvider",
    );
  });
});

describe("Round 1 Finding 4: GeoGebraController.resetCanvas for compound 3D & non-2D perspectives", () => {
  test("perspectiveOmitsPrimary2D accurately classifies non-2D vs primary-2D perspectives", () => {
    for (const non2D of ["AT", "ST", "TP", "CAS", "PROBABILITY", "SCIENTIFIC", "3D", "G3D", "4", "5", "6", "C", "S", "T"]) {
      expect(perspectiveOmitsPrimary2D(non2D)).toBe(true);
    }
    for (const has2D of ["G", "AG", "GT", "G/T", "AG/T", "1", "2", "3", "GEO", "GEOMETRY", "+T", "-A", ""]) {
      expect(perspectiveOmitsPrimary2D(has2D)).toBe(false);
    }
  });

  test("resetCanvas resets 2D graphics view BEFORE switching to compound 3D / non-2D perspectives", async () => {
    for (const targetPerspective of ["AT", "ST", "TP", "CAS", "3D", "G3D", "4", "6"]) {
      let currentPerspective = "T";
      let view = { width: 1000, height: 600, xMin: 12, yMin: -8, invXscale: 0.1, invYscale: 0.2 };
      const calls: string[] = [];
      const api: GeoGebraApi = {
        getXML: () => JSON.stringify({ perspective: currentPerspective, view }),
        setXML: (xml: string) => {
          ({ perspective: currentPerspective, view } = JSON.parse(xml));
        },
        reset: () => {
          calls.push("reset");
        },
        setPerspective: (mode: string) => {
          currentPerspective = mode;
          calls.push(`setPerspective:${mode}`);
        },
        getViewProperties: (viewId?: number) => {
          if (viewId === 1 && perspectiveOmitsPrimary2D(currentPerspective)) {
            return JSON.stringify({ width: 0, height: 0, xMin: 0, yMin: 0, invXscale: 0, invYscale: 0 });
          }
          return JSON.stringify(view);
        },
        setCoordSystem: (xMin: number, xMax: number, yMin: number, yMax: number) => {
          view = {
            ...view,
            xMin,
            yMin,
            invXscale: (xMax - xMin) / view.width,
            invYscale: (yMax - yMin) / view.height,
          };
          calls.push(`setCoordSystem@${currentPerspective}`);
        },
        getAllObjectNames: () => [],
      };

      const controller = new GeoGebraController();
      controller.setApi(api);
      const result = (await controller.executeTool("resetCanvas", { perspective: targetPerspective })) as {
        ok: boolean;
        reset: boolean;
      };

      expect(result.ok).toBe(true);
      expect(result.reset).toBe(true);
      expect(currentPerspective).toBe(targetPerspective);
      const coordIndex = calls.indexOf("setCoordSystem@G");
      const switchIndex = calls.indexOf(`setPerspective:${targetPerspective}`);
      expect(coordIndex).toBeGreaterThan(-1);
      expect(switchIndex).toBeGreaterThan(coordIndex);
    }
  });
});

describe("Round 1 Finding 5: Greek/subscript/Unicode GeoGebra names & rejection safety", () => {
  test("accepts Unicode, Greek, CJK, and safe subscript braces while rejecting unsafe characters", async () => {
    for (const valid of ["A", "O'", "α", "β", "A_{1}", "P_{0}", "点A", "直线_{AB}", "α_{1}'"]) {
      expect(isSafeGeoGebraObjectName(valid)).toBe(true);
    }
    for (const invalid of ["", "A B", "A,B", 'A"B', "A(1)", "A_{1", "A_1}", "A_{{1}}", "A_{}", "1A", "A);Delete(B"]) {
      expect(isSafeGeoGebraObjectName(invalid)).toBe(false);
    }

    const extracted = extractGeoGebraObjectNames(
      ["连接 @点A 和 @A_{1}，角度 @α 与 `P_{0}` 以及 `β`，忽略 @A_{1 和 `A(1)`。"],
      ["点B"],
    );
    expect(extracted).toContain("点B");
    expect(extracted).toContain("点A");
    expect(extracted).toContain("A_{1}");
    expect(extracted).toContain("α");
    expect(extracted).toContain("P_{0}");
    expect(extracted).toContain("β");
    expect(extracted).not.toContain("A_{1");
    expect(extracted).not.toContain("A(1)");

    const evalCommands: string[] = [];
    const api: GeoGebraApi = {
      exists: () => true,
      evalCommand: (cmd: string) => {
        evalCommands.push(cmd);
        return true;
      },
    };
    const controller = new GeoGebraController();
    controller.setApi(api);
    expect(await controller.selectObjects(["α", "A_{1}", "点A", "A);Delete(B"])).toBe(true);
    expect(evalCommands).toEqual(["SelectObjects(α, A_{1}, 点A)"]);
  });

  test("selectCanvasObject catches rejections from runtime.selectObjects without unhandled rejection", async () => {
    const rejectingRuntime = {
      ready: true,
      selectObjects: async () => {
        throw new Error("Applet detached");
      },
      executeTool: async () => ({ ok: false }),
    } as unknown as GeoGebraRuntimePort;

    await expect(selectCanvasObject(rejectingRuntime, "α")).resolves.toBe(false);
    await expect(selectCanvasObject(rejectingRuntime, "A_{1}")).resolves.toBe(false);
  });
});

describe("Round 1 Findings 6 & 7: FirstRunSetupCard dismissal, mount flash, and Fusion width", () => {
  test("dismissing FirstRunSetupCard suppresses auto-launching Joyride while preserving explicit tour start", () => {
    expect(
      shouldAutoLaunchOnboardingTour({
        onboardingReady: true,
        hasConfiguredProvider: false,
        setupDismissed: true,
        explicitlyRequested: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoLaunchOnboardingTour({
        onboardingReady: true,
        hasConfiguredProvider: true,
        setupDismissed: true,
        explicitlyRequested: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoLaunchOnboardingTour({
        onboardingReady: true,
        hasConfiguredProvider: false,
        setupDismissed: true,
        explicitlyRequested: true,
      }),
    ).toBe(true);
  });

  test("shouldShowFirstRunSetup prevents mount flash while onboarding readiness is hydrating", () => {
    expect(
      shouldShowFirstRunSetup({
        onboardingReady: null,
        hasConfiguredProvider: false,
        setupDismissed: false,
      }),
    ).toBe(false);
    expect(
      shouldShowFirstRunSetup({
        onboardingReady: true,
        hasConfiguredProvider: false,
        setupDismissed: false,
      }),
    ).toBe(true);
    expect(
      shouldShowFirstRunSetup({
        onboardingReady: true,
        hasConfiguredProvider: false,
        setupDismissed: true,
      }),
    ).toBe(false);

    const onboardingSource = readRenderer("features/assistant-workspace/useOnboardingState.ts");
    expect(onboardingSource).toContain("useState<boolean>(readInitialSetupDismissed)");
  });

  test("FusionModeSurface sizes FirstRunSetupCard using conversationLayout.width", () => {
    const fusionSurface = readRenderer("features/fusion-mode/FusionModeSurface.tsx");
    expect(fusionSurface).toContain('data-fusion-first-run-setup="true"');
    expect(fusionSurface).not.toContain('min(380px, calc(100vw - 96px))');
    const setupBlockStart = fusionSurface.indexOf('data-fusion-first-run-setup="true"');
    const setupBlock = fusionSurface.slice(setupBlockStart, setupBlockStart + 300);
    expect(setupBlock).toContain("width: conversationLayout.width");
  });
});

describe("Round 1 Finding 8: ProblemBankSidecar offline resilience & session cache synchronization", () => {
  test("loadProblemBankSnapshot falls back to cached cloud catalog when local backend fetch fails", async () => {
    const originalFetch = globalThis.fetch;
    const windowObj = globalThis as unknown as {
      window?: { geochatDesktop?: Record<string, unknown> };
    };
    const previousWindow = windowObj.window;

    try {
      globalThis.fetch = (async () => {
        throw new TypeError("Failed to fetch local backend");
      }) as unknown as typeof fetch;

      windowObj.window = {
        geochatDesktop: {
          getProblemBankCacheState: async () => ({
            status: "ready",
            configured: true,
            manifestUrl: "https://banks.example.com/manifest.json",
            activeReleaseId: "rel-1",
            availableReleaseId: "rel-1",
            activeChannel: "production",
            availableChannel: "production",
            updateAvailable: false,
            checkedAt: "2026-12-08T00:00:00Z",
            activatedAt: "2026-12-08T00:00:00Z",
            cachedBytes: 1024,
            cacheDirectory: "/tmp/banks",
            error: null,
            errorCode: null,
          }),
          getProblemBankCatalog: async () => ({
            releaseId: "rel-1",
            channel: "production",
            cloudBaseUrl: "https://banks.example.com",
            banks: [
              {
                bankId: "bank-1",
                bankSlug: "gaokao-geo",
                title: "Gaokao Geometry",
                description: "Offline cached bank",
                kind: "geometry",
                problemCount: 42,
                datasetId: "gaokao",
                reusePolicy: "allowed",
              },
            ],
          }),
          getProblemBankDownloadStates: async () => [],
        },
      };

      const snapshot = await loadProblemBankSnapshot({ force: true });
      expect(snapshot.localSets).toEqual([]);
      expect(snapshot.catalog?.banks).toHaveLength(1);
      expect(snapshot.catalog?.banks[0]?.bankSlug).toBe("gaokao-geo");

      // Event listener helpers keep problemBankSession.snapshot synchronized.
      updateProblemBankSessionCacheState({
        status: "ready",
        configured: true,
        manifestUrl: "https://banks.example.com/manifest.json",
        activeReleaseId: "rel-1",
        availableReleaseId: "rel-1",
        activeChannel: "production",
        availableChannel: "production",
        updateAvailable: false,
        checkedAt: "2026-12-08T01:00:00Z",
        activatedAt: "2026-12-08T01:00:00Z",
        cachedBytes: 2048,
        cacheDirectory: "/tmp/banks",
        error: null,
        errorCode: null,
      });
      updateProblemBankSessionDownloadState({
        bankSlug: "gaokao-geo",
        releaseId: "rel-1",
        status: "complete",
        phase: "complete",
        completedItems: 42,
        totalItems: 42,
        downloadedBytes: 2048,
        totalBytes: 2048,
        updatedAt: "2026-12-08T01:00:00Z",
        error: null,
      });
      expect(problemBankSession.snapshot?.cacheState?.cachedBytes).toBe(2048);
      expect(problemBankSession.snapshot?.downloadStates["gaokao-geo"]?.status).toBe("complete");

      // When BOTH local backend AND cached cloud catalog fail/return null, loadProblemBankSnapshot throws.
      windowObj.window.geochatDesktop = {
        getProblemBankCacheState: async () => null,
        getProblemBankCatalog: async () => null,
        getProblemBankDownloadStates: async () => [],
      };
      await expect(loadProblemBankSnapshot({ force: true })).rejects.toThrow("Failed to fetch local backend");
    } finally {
      globalThis.fetch = originalFetch;
      if (previousWindow === undefined) {
        delete windowObj.window;
      } else {
        windowObj.window = previousWindow;
      }
    }
  });

  test("ProblemBankSidecar clears page/detail caches on forced refresh and updates session snapshot from events", () => {
    const sidecarSource = readRenderer("components/ProblemBankSidecar.tsx");
    expect(sidecarSource).toContain("if (force) clearProblemBankSessionPages();");
    expect(sidecarSource).toContain("updateProblemBankSessionCacheState(nextState);");
    expect(sidecarSource).toContain("updateProblemBankSessionDownloadState(state);");
  });
});

describe("Round 1 Finding 9: Construction timeline step numbering, retry capture, Fusion @object focus & reset baseline", () => {
  test("recordConstructionTurnCheckpoints produces Initial + Step 1 on Turn 1, Step 2 on Turn 2, Step 3 on Turn 3", () => {
    let timeline = EMPTY_CONSTRUCTION_TIMELINE;
    timeline = recordConstructionTurnCheckpoints(timeline, {
      preXml: "<xml>empty</xml>",
      postXml: "<xml>turn-1</xml>",
      initialLabel: "Initial",
      formatTurnLabel: (step) => `Step ${step}`,
    });
    expect(timeline.checkpoints.map((cp) => ({ step: cp.step, label: cp.label }))).toEqual([
      { step: 0, label: "Initial" },
      { step: 1, label: "Step 1" },
    ]);

    timeline = recordConstructionTurnCheckpoints(timeline, {
      preXml: "<xml>turn-1</xml>",
      postXml: "<xml>turn-2</xml>",
      initialLabel: "Initial",
      formatTurnLabel: (step) => `Step ${step}`,
    });
    expect(timeline.checkpoints.map((cp) => ({ step: cp.step, label: cp.label }))).toEqual([
      { step: 0, label: "Initial" },
      { step: 1, label: "Step 1" },
      { step: 2, label: "Step 2" },
    ]);

    timeline = recordConstructionTurnCheckpoints(timeline, {
      preXml: "<xml>turn-2</xml>",
      postXml: "<xml>turn-3</xml>",
      initialLabel: "Initial",
      formatTurnLabel: (step) => `Step ${step}`,
    });
    expect(timeline.checkpoints.map((cp) => ({ step: cp.step, label: cp.label }))).toEqual([
      { step: 0, label: "Initial" },
      { step: 1, label: "Step 1" },
      { step: 2, label: "Step 2" },
      { step: 3, label: "Step 3" },
    ]);

    // Scrubbing back to Step 1 and branching creates a new Step 2.
    const branched = recordConstructionTurnCheckpoints(
      { ...timeline, activeIndex: 1 },
      {
        preXml: "<xml>turn-1</xml>",
        postXml: "<xml>turn-2-alt</xml>",
        initialLabel: "Initial",
        formatTurnLabel: (step) => `Step ${step}`,
      },
    );
    expect(branched.checkpoints.map((cp) => ({ step: cp.step, label: cp.label }))).toEqual([
      { step: 0, label: "Initial" },
      { step: 1, label: "Step 1" },
      { step: 2, label: "Step 2" },
    ]);
  });

  test("AssistantWorkspace wraps retry for timeline capture, summons Fusion composer on @object insert, and GeoGebraCanvasMenu resets scenario baselines", () => {
    const workspace = readRenderer("features/assistant-workspace/AssistantWorkspace.tsx");
    expect(workspace).toContain("const retryAssistantRun = useCallback(async () => {");
    expect(workspace).toContain("retry: retryAssistantRun,");
    const insertStart = workspace.indexOf("const insertComposerSnippet = useCallback(");
    const insertBlock = workspace.slice(insertStart, insertStart + 700);
    expect(insertBlock).toContain('if (interaction.mode === "fusion") {');
    expect(insertBlock).toContain("focusActiveComposerSurface();");

    const menuSource = readRenderer("features/geogebra/GeoGebraCanvasMenu.tsx");
    expect(menuSource).toContain("resetChoiceScenarioBaselines();");
  });
});

describe("Round 1 Finding 10: ChoiceAnalysis streaming mode & diagnostic behavior", () => {
  test("suppresses invalidCanvasEvidence diagnostic while streaming and switches to canvas_scenario when commands arrive", async () => {
    const i18n = await createTestI18n("en");
    const renderCard = (statusType: "running" | "complete", withCommands: boolean) =>
      renderToStaticMarkup(
        createElement(
          ThemeProvider,
          { theme: copilotTheme },
          createElement(
            I18nextProvider,
            { i18n },
            createElement(AgentDisplayToolResult, {
              statusLabel: statusType === "running" ? "Running" : "Done",
              part: {
                toolName: "showChoiceAnalysis",
                status: { type: statusType },
                args: {
                  title: "Choice Comparison",
                  displayMode: "canvas_scenario",
                  choices: [
                    {
                      label: "A",
                      verdict: "true",
                      explanation: "Matches condition.",
                      ...(withCommands ? { commands: ["A=(0,0)", "B=(1,0)"] } : {}),
                    },
                  ],
                },
              },
            }),
          ),
        ),
      );

    // 1. Streaming without canvasCommands yet: falls back visually to decision_grid WITHOUT premature diagnostic.
    const streamingHtml = renderCard("running", false);
    expect(streamingHtml).toContain('data-choice-analysis-mode="decision_grid"');
    expect(streamingHtml).not.toContain(en.displayTools.invalidCanvasEvidence);

    // 2. Complete WITH canvasCommands: resolves cleanly to canvas_scenario with no diagnostic.
    const completeWithCommandsHtml = renderCard("complete", true);
    expect(completeWithCommandsHtml).toContain('data-choice-analysis-mode="canvas_scenario"');
    expect(completeWithCommandsHtml).not.toContain(en.displayTools.invalidCanvasEvidence);

    // 3. Complete WITHOUT canvasCommands: falls back to decision_grid AND shows diagnostic.
    const completeWithoutCommandsHtml = renderCard("complete", false);
    expect(completeWithoutCommandsHtml).toContain('data-choice-analysis-mode="decision_grid"');
    expect(completeWithoutCommandsHtml).toContain(en.displayTools.invalidCanvasEvidence);
  });
});
