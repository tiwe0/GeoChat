import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CONFIG_STORAGE_KEY,
  DEFAULT_DESKTOP_CONFIG,
  installDesktopConfigStorage,
} from "../src/shared/desktop/desktop-config";
import type { DesktopConfig } from "../src/shared/desktop/workbench-types";
import {
  clearProblemBankSessionPages,
  invalidateProblemBankSession,
  loadProblemBankSnapshot,
  problemBankSession,
  requestProblemDetail,
  requestProblemPage,
} from "../src/renderer-react/src/features/problem-bank/problemBankStore";
import { LOCAL_MODEL_OPTIONS, loadModelCatalog } from "../src/renderer-react/src/features/models/modelCatalog";
import { resolveConversationModelId } from "../src/renderer-react/src/features/assistant-workspace/useAssistantModelState";
import { AssistantSessionController } from "../src/renderer-react/src/features/session/assistantSessionController";
import {
  previewChoiceScenario,
  resetChoiceScenarioBaselines,
} from "../src/renderer-react/src/features/geogebra/choiceScenario";
import type { GeoGebraRuntimePort } from "../src/renderer-react/src/geogebra/runtime";
import { measureCanvasLayout } from "../packages/geogebra-runtime/src/canvas-layout";
import { isSafeGeoGebraObjectName } from "../packages/geogebra-runtime/src/controller";
import type { GeoGebraApi } from "../packages/geogebra-runtime/src/ggbdeploy-wrapper";

const rendererRoot = join(import.meta.dir, "../src/renderer-react/src");
const readRenderer = (path: string) => readFileSync(join(rendererRoot, path), "utf8");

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
  invalidateProblemBankSession();
  resetChoiceScenarioBaselines();
});

describe("Round 2 Finding 1: Invalidate problemBankSession cache after Settings mutations", () => {
  test("invalidateProblemBankSession resets snapshot, snapshotRequest, and page/detail caches", () => {
    problemBankSession.snapshot = {
      localSets: [],
      cacheState: null,
      catalog: null,
      downloadStates: {},
    };
    problemBankSession.snapshotRequest = Promise.resolve(problemBankSession.snapshot);
    problemBankSession.pageRequests.set("k1", Promise.resolve({} as never));
    problemBankSession.pageResults.set("k1", {} as never);
    problemBankSession.detailRequests.set("d1", Promise.resolve({} as never));
    problemBankSession.detailResults.set("d1", {} as never);

    invalidateProblemBankSession();

    expect(problemBankSession.snapshot).toBeNull();
    expect(problemBankSession.snapshotRequest).toBeNull();
    expect(problemBankSession.pageRequests.size).toBe(0);
    expect(problemBankSession.pageResults.size).toBe(0);
    expect(problemBankSession.detailRequests.size).toBe(0);
    expect(problemBankSession.detailResults.size).toBe(0);
  });

  test("in-flight loadProblemBankSnapshot invalidated before settling does not repopulate stale snapshot", async () => {
    const originalFetch = globalThis.fetch;
    const windowObj = globalThis as unknown as {
      window?: { geochatDesktop?: Record<string, unknown> };
    };
    const previousWindow = windowObj.window;

    let releaseFirstFetch!: (value: Response) => void;
    let fetchCount = 0;

    try {
      globalThis.fetch = (async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return new Promise<Response>((resolve) => {
            releaseFirstFetch = resolve;
          });
        }
        return new Response(
          JSON.stringify({
            sets: [
              {
                id: "set-fresh",
                slug: "fresh-bank",
                title: "Fresh Bank",
                description: "",
                kind: "imported",
                problemCount: 9,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      windowObj.window = { geochatDesktop: undefined };

      const staleRequest = loadProblemBankSnapshot({ force: true });
      invalidateProblemBankSession();

      releaseFirstFetch(
        new Response(
          JSON.stringify({
            sets: [
              {
                id: "set-stale",
                slug: "stale-bank",
                title: "Stale Bank",
                description: "",
                kind: "imported",
                problemCount: 1,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await staleRequest;

      // Invalidated request must not repopulate cached session snapshot.
      expect(problemBankSession.snapshot).toBeNull();

      // Next load fetches fresh state.
      const fresh = await loadProblemBankSnapshot();
      expect(fresh.localSets.map((set) => set.slug)).toEqual(["fresh-bank"]);
      expect(problemBankSession.snapshot?.localSets.map((set) => set.slug)).toEqual(["fresh-bank"]);
    } finally {
      globalThis.fetch = originalFetch;
      if (previousWindow === undefined) {
        delete windowObj.window;
      } else {
        windowObj.window = previousWindow;
      }
      clearProblemBankSessionPages();
    }
  });

  test("ProblemBankCacheSettings and ProblemBankSettings call invalidateProblemBankSession after all mutations", () => {
    const cacheSettingsSource = readRenderer("features/desktop/settings/ProblemBankCacheSettings.tsx");
    expect(cacheSettingsSource).toContain("invalidateProblemBankSession");
    const clearBlockStart = cacheSettingsSource.indexOf("const next = await api.clearProblemBankCache();");
    expect(clearBlockStart).toBeGreaterThan(-1);
    expect(cacheSettingsSource.slice(clearBlockStart, clearBlockStart + 140)).toContain(
      "invalidateProblemBankSession();",
    );

    const settingsSource = readRenderer("features/desktop/settings/ProblemBankSettings.tsx");
    expect(settingsSource).toContain("invalidateProblemBankSession");

    const reindexStart = settingsSource.indexOf("await reindexProblemBank(");
    expect(reindexStart).toBeGreaterThan(-1);
    expect(settingsSource.slice(reindexStart, reindexStart + 160)).toContain("invalidateProblemBankSession();");

    const syncStart = settingsSource.indexOf("await api.syncProblemBankMetadata();");
    expect(syncStart).toBeGreaterThan(-1);
    expect(settingsSource.slice(syncStart, syncStart + 140)).toContain("invalidateProblemBankSession();");

    const downloadStart = settingsSource.indexOf("await api.downloadProblemBank(bankSlug);");
    expect(downloadStart).toBeGreaterThan(-1);
    expect(settingsSource.slice(downloadStart, downloadStart + 140)).toContain("invalidateProblemBankSession();");
  });

  test("in-flight requestProblemPage and requestProblemDetail invalidated before settling do not repopulate stale cache or clobber newer requests", async () => {
    const windowObj = globalThis as unknown as {
      window?: { geochatDesktop?: Record<string, unknown> };
    };
    const previousWindow = windowObj.window;

    let resolveStalePage!: (value: unknown) => void;
    let rejectStaleDetail!: (error: Error) => void;
    let resolveFreshDetail!: (value: unknown) => void;
    let detailCall = 0;

    try {
      windowObj.window = {
        geochatDesktop: {
          loadProblemBankPage: () =>
            new Promise((resolve) => {
              resolveStalePage = resolve;
            }),
          loadProblemDetail: () => {
            detailCall += 1;
            if (detailCall === 1) {
              return new Promise((_resolve, reject) => {
                rejectStaleDetail = reject;
              });
            }
            return new Promise((resolve) => {
              resolveFreshDetail = resolve;
            });
          },
        },
      };

      const bank = {
        id: "cloud:bank-a",
        slug: "bank-a",
        bankSlug: "bank-a",
        title: "Bank A",
        description: "",
        source: "cloud" as const,
        kind: "curated" as const,
        problemCount: 1,
        offlineReady: true,
      };
      const row = {
        id: "prob-1",
        title: "Problem 1",
        prompt: "Test",
      };

      const stalePagePromise = requestProblemPage(bank, null);
      const staleDetailPromise = requestProblemDetail(bank, row);

      invalidateProblemBankSession();

      // Start a fresh detail request for the exact same key before the stale request rejects.
      const freshDetailPromise = requestProblemDetail(bank, row);
      expect(problemBankSession.detailRequests.size).toBe(1);

      resolveStalePage({ items: [{ id: "stale-item" }], nextCursor: null });
      await stalePagePromise;
      expect(problemBankSession.pageResults.size).toBe(0);

      rejectStaleDetail(new Error("stale failure"));
      await expect(staleDetailPromise).rejects.toThrow("stale failure");
      // Stale rejection must NOT delete the newer in-flight detail request.
      expect(problemBankSession.detailRequests.size).toBe(1);

      resolveFreshDetail({ releaseId: "r1", bankSlug: "bank-a", problem: { id: "prob-1", prompt: "Fresh prompt" } });
      const freshDetail = await freshDetailPromise;
      expect(freshDetail.problem.prompt).toBe("Fresh prompt");
      expect(problemBankSession.detailResults.size).toBe(1);
    } finally {
      if (previousWindow === undefined) {
        delete windowObj.window;
      } else {
        windowObj.window = previousWindow;
      }
      invalidateProblemBankSession();
    }
  });
});

describe("Round 2 Finding 2: History conversation selection resolves custom:<callName> models", () => {
  test("resolveConversationModelId matches exact catalog id first, then custom callName, or returns undefined", () => {
    const builtinId = LOCAL_MODEL_OPTIONS[0]!.id;
    setTestDesktopConfig({
      ...DEFAULT_DESKTOP_CONFIG,
      customProvider: {
        name: "Private Gateway",
        baseUrl: "https://gateway.example.com/v1",
        credentialRef: "cred-custom",
        protocol: "openai-compatible",
        models: [
          { name: "Proxied Builtin", callName: builtinId, supportsImages: false },
          { name: "Custom Geometry Model", callName: "geo-pro-v2", supportsImages: true },
          { name: "Already Prefixed", callName: "custom:geo-pro-v2", supportsImages: false },
        ],
      },
    });

    const catalog = loadModelCatalog();

    // Exact id takes precedence over custom callName when a built-in shares the name.
    expect(resolveConversationModelId(catalog, builtinId)).toBe(builtinId);
    expect(resolveConversationModelId(catalog, `custom:${builtinId}`)).toBe(`custom:${builtinId}`);

    // Backend-stored wire callName resolves to its custom:<callName> catalog id.
    expect(resolveConversationModelId(catalog, "geo-pro-v2")).toBe("custom:geo-pro-v2");
    expect(resolveConversationModelId(catalog, "custom:geo-pro-v2")).toBe("custom:geo-pro-v2");
    expect(resolveConversationModelId(catalog, "custom:custom:geo-pro-v2")).toBe("custom:custom:geo-pro-v2");

    // Unrecognized or empty model identifiers return undefined so current model is preserved.
    expect(resolveConversationModelId(catalog, "removed-custom-model")).toBeUndefined();
    expect(resolveConversationModelId(catalog, "")).toBeUndefined();
    expect(resolveConversationModelId(catalog, "   ")).toBeUndefined();

    // Verify commitSelectConversation uses the resolved catalog id and preserves current model when undefined.
    const controller = new AssistantSessionController({ model: builtinId });
    const t1 = controller.beginSelectConversation("conv-custom");
    controller.commitSelectConversation(t1, {
      title: "Custom Model Chat",
      model: resolveConversationModelId(catalog, "geo-pro-v2"),
    });
    expect(controller.getSnapshot().model).toBe("custom:geo-pro-v2");

    const t2 = controller.beginSelectConversation("conv-removed");
    controller.commitSelectConversation(t2, {
      title: "Old Deleted Model Chat",
      model: resolveConversationModelId(catalog, "removed-custom-model"),
    });
    expect(controller.getSnapshot().model).toBe("custom:geo-pro-v2");
  });

  test("useConversations and AssistantWorkspace wire resolveModel into commitSelectConversation", () => {
    const conversationsSource = readRenderer("features/conversations/useConversations.ts");
    expect(conversationsSource).toContain("resolveModel?: (storedModel: string) => string | undefined;");
    const commitStart = conversationsSource.indexOf("sessionController.commitSelectConversation(transition,");
    expect(commitStart).toBeGreaterThan(-1);
    const commitBlock = conversationsSource.slice(commitStart, commitStart + 360);
    expect(commitBlock).toContain("resolveModel(conversation.model)");
    expect(commitBlock).toContain(": undefined");

    const workspaceSource = readRenderer("features/assistant-workspace/AssistantWorkspace.tsx");
    expect(workspaceSource).toContain("resolveConversationModelId");
    expect(workspaceSource).toContain("resolveConversationModelId(modelOptionsRef.current, storedModel)");
    expect(workspaceSource).toContain("resolveModel: resolveConversationModel,");
  });
});

describe("Round 2 Finding 3: measureCanvasLayout accepts valid primes and braced subscripts", () => {
  function createMockLayoutApi(options: {
    names: string[];
    types: Record<string, string>;
    textBounds?: Record<string, [{ x: number; y: number }, { x: number; y: number }]>;
  }) {
    const probes = new Map<string, { point?: { x: number; y: number } }>();
    const evaluated: string[] = [];
    const deleted: string[] = [];
    const api: GeoGebraApi = {
      getAllObjectNames: () => options.names,
      getViewProperties: () =>
        JSON.stringify({
          width: 200,
          height: 200,
          xMin: 0,
          yMin: 0,
          invXscale: 0.1,
          invYscale: 0.1,
        }),
      getObjectType: (name: string) => options.types[name] ?? "point",
      getLabelVisible: () => false,
      getVisible: () => true,
      exists: (name: string) => options.names.includes(name) || probes.has(name),
      evalCommand: (command: string) => {
        evaluated.push(command);
        const match = /^(gcLayoutProbe[\da-z]+) = Corner\((.+), ([13])\)$/.exec(command);
        if (!match) return false;
        const [, probe, target, corner] = match;
        const bounds = options.textBounds?.[target!];
        probes.set(probe!, { point: bounds?.[corner === "1" ? 0 : 1] });
        return true;
      },
      isDefined: (name: string) => Boolean(probes.get(name)?.point),
      getValue: () => 0,
      getXcoord: (name: string) => probes.get(name)?.point?.x,
      getYcoord: (name: string) => probes.get(name)?.point?.y,
      deleteObject: (name: string) => {
        deleted.push(name);
        probes.delete(name);
        return true;
      },
      getXML: () => "<element/>",
    };
    return { api, evaluated, deleted, probes };
  }

  test("measures texts and inspects objects named with primes (A', txt') and braced subscripts (A_{1}, txt_{1})", async () => {
    const fixture = createMockLayoutApi({
      names: ["A'", "A_{1}", "txt_{1}", "txt'", "α_{1}'"],
      types: {
        "A'": "point",
        "A_{1}": "point",
        "txt_{1}": "text",
        "txt'": "text",
        "α_{1}'": "text",
      },
      textBounds: {
        "txt_{1}": [
          { x: 1, y: 1 },
          { x: 3, y: 2 },
        ],
        "txt'": [
          { x: 5, y: 5 },
          { x: 7, y: 6 },
        ],
        "α_{1}'": [
          { x: 9, y: 9 },
          { x: 11, y: 10 },
        ],
      },
    });

    const result = await measureCanvasLayout(fixture.api, {
      objects: ["A'", "A_{1}", "txt_{1}", "txt'", "α_{1}'"],
    });

    expect(result.status).toBe("no_issues_in_checked_bounds");
    expect(result.boxes.map((box) => box.id)).toEqual(["txt_{1}", "txt'", "α_{1}'"]);
    expect(fixture.probes.size).toBe(0);
    expect(fixture.evaluated.some((cmd) => cmd.includes("Corner(txt_{1}, 1)"))).toBe(true);
    expect(fixture.evaluated.some((cmd) => cmd.includes("Corner(txt', 1)"))).toBe(true);
    expect(fixture.evaluated.some((cmd) => cmd.includes("Corner(α_{1}', 1)"))).toBe(true);
  });

  test("still rejects quotes, parens, commas, whitespace, and malformed subscripts before evalCommand", async () => {
    const unsafeNames = ['A"B', "A(1)", "A,B", "A B", "A_{1", "A_{}", "A);Delete(B"];
    for (const bad of unsafeNames) {
      expect(isSafeGeoGebraObjectName(bad)).toBe(false);
      const fixture = createMockLayoutApi({
        names: [bad],
        types: { [bad]: "text" },
      });
      const result = await measureCanvasLayout(fixture.api, { objects: [bad] });
      expect(result.status).toBe("unavailable");
      expect(result.coverage).toMatchObject({
        complete: false,
        unknown: [{ name: bad, reason: "unsafe object name" }],
      });
      expect(fixture.evaluated).toEqual([]);
    }
  });
});

describe("Round 2 Finding 4: GeoChatComposer blocks pasted images when supportsImages is false", () => {
  test("passes addAttachmentOnPaste={supportsImages} and guards the companion text-paste handler", () => {
    const source = readRenderer("features/assistant-ui/GeoChatComposer.tsx");
    const inputStart = source.indexOf("<ComposerPrimitive.Input");
    expect(inputStart).toBeGreaterThan(-1);
    const inputBlock = source.slice(inputStart, inputStart + 1100);

    const spreadIndex = inputBlock.indexOf("{...inputProps}");
    const pastePropIndex = inputBlock.indexOf("addAttachmentOnPaste={supportsImages}");
    expect(spreadIndex).toBeGreaterThan(-1);
    expect(pastePropIndex).toBeGreaterThan(spreadIndex);

    expect(inputBlock).toContain(
      "if (!supportsImages || event.defaultPrevented || event.clipboardData.files.length === 0) return;",
    );
    expect(source).toContain("disabled={disabled || isRunning || !supportsImages}");
  });
});

describe("Round 2 Finding 5: GeoGebraDocumentPanel resets ChoiceAnalysis baselines on document open and import", () => {
  test("resetChoiceScenarioBaselines causes subsequent choice preview to capture the newly opened document baseline", async () => {
    let currentXml = "<xml>doc-1-triangle</xml>";
    const recordedRestoreXmls: string[] = [];

    const runtime: GeoGebraRuntimePort = {
      ready: true,
      getCanvasXml: () => currentXml,
      runCanvasTransaction: async (_options, work) =>
        work(async (toolName, args) => {
          const payload = args as { restoreBeforeXml?: string; xml?: string };
          if (toolName === "executeGeoGebraCommands" && payload.restoreBeforeXml) {
            recordedRestoreXmls.push(payload.restoreBeforeXml);
          }
          if (toolName === "__restoreCanvasXml" && payload.xml) {
            recordedRestoreXmls.push(payload.xml);
          }
          return { ok: true };
        }),
      executeTool: async () => ({ ok: true }),
      selectObjects: async () => true,
      captureDocumentBase64: async () => "",
      restoreDocumentBase64: async () => {},
    };

    // First preview captures doc-1 baseline.
    const first = await previewChoiceScenario(
      runtime,
      { cardKey: "card-1", label: "A", commands: ["P = (1, 1)"] },
      "en-US",
    );
    expect(first.ok).toBe(true);
    expect(recordedRestoreXmls).toEqual(["<xml>doc-1-triangle</xml>"]);

    // User opens/imports doc-2 and resets scenario baselines.
    currentXml = "<xml>doc-2-circle</xml>";
    resetChoiceScenarioBaselines();

    // Next preview on the same card must use doc-2, NOT stale doc-1!
    const second = await previewChoiceScenario(
      runtime,
      { cardKey: "card-1", label: "B", commands: ["Q = (2, 2)"] },
      "en-US",
    );
    expect(second.ok).toBe(true);
    expect(recordedRestoreXmls).toEqual(["<xml>doc-1-triangle</xml>", "<xml>doc-2-circle</xml>"]);
  });

  test("GeoGebraDocumentPanel calls resetChoiceScenarioBaselines right after workspace.open and controller.restoreDocumentBase64", () => {
    const source = readRenderer("features/geogebra/GeoGebraDocumentPanel.tsx");
    expect(source).toContain('import { resetChoiceScenarioBaselines } from "./choiceScenario";');

    const openIndex = source.indexOf("const loaded = await workspace.open(document.id);");
    expect(openIndex).toBeGreaterThan(-1);
    expect(source.slice(openIndex, openIndex + 110)).toContain("resetChoiceScenarioBaselines();");

    const importIndex = source.indexOf("await controller.restoreDocumentBase64(base64);");
    expect(importIndex).toBeGreaterThan(-1);
    expect(source.slice(importIndex, importIndex + 110)).toContain("resetChoiceScenarioBaselines();");
  });
});
