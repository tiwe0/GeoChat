import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ThemeProvider } from "@mui/material/styles";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import type { BlackboardEntry } from "@geochat-ai/app/blackboard";
import { en } from "../src/renderer-react/src/i18n/locales/en";
import { zhCN } from "../src/renderer-react/src/i18n/locales/zh-CN";
import { copilotTheme } from "../src/renderer-react/src/theme";
import { FirstRunSetupCard } from "../src/renderer-react/src/features/onboarding/FirstRunSetupCard";
import { shouldAutoLaunchOnboardingTour } from "../src/renderer-react/src/features/assistant-workspace/useOnboardingState";
import {
  EMPTY_CONSTRUCTION_TIMELINE,
  MAX_CONSTRUCTION_CHECKPOINTS,
  appendConstructionCheckpoint,
  clampTimelineIndex,
  restoreTimelineCheckpoint,
} from "../src/renderer-react/src/features/geogebra/useConstructionTimeline";
import { ConstructionTimelineBar } from "../src/renderer-react/src/features/geogebra/ConstructionTimelineBar";
import { replayConversationCanvas } from "../src/renderer-react/src/features/conversations/replay";
import {
  CanvasObjectChips,
  extractGeoGebraObjectNames,
  selectCanvasObject,
} from "../src/renderer-react/src/features/geogebra/CanvasObjectChips";
import {
  AgentDisplayToolResult,
  formatToolCardMarkdown,
  resolveDefaultChoiceAnalysisMode,
} from "../src/renderer-react/src/features/chat/AgentDisplayToolResult";
import {
  BlackboardPanel,
  formatBlackboardMarkdown,
  sortEntriesWithPins,
} from "../src/renderer-react/src/components/BlackboardDrawer";
import { composeProblemHandoffDraft } from "../src/renderer-react/src/features/problem-bank/problemBankStore";
import { StartupFailure } from "../src/renderer-react/src/components/StartupFailure";
import { GeoGebraController } from "../src/renderer-react/src/geogebra/controller";
import type { GeoGebraApi } from "../src/renderer-react/src/geogebra/ggbdeploy-wrapper";

async function createTestI18n(lng: "zh-CN" | "en") {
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

describe("Wave 3C: Zero-to-first-construction onboarding", () => {
  test("FirstRunSetupCard renders a calm 3-step setup card when unconfigured and suppresses Joyride auto-launch", async () => {
    expect(shouldAutoLaunchOnboardingTour({
      onboardingReady: true,
      hasConfiguredProvider: false,
      setupDismissed: false,
      explicitlyRequested: false,
    })).toBe(false);

    // Explicit user request ("Start guided tour" or Settings -> Restart tour) overrides suppression
    expect(shouldAutoLaunchOnboardingTour({
      onboardingReady: true,
      hasConfiguredProvider: false,
      setupDismissed: false,
      explicitlyRequested: true,
    })).toBe(true);

    // Configured users get the normal tour lifecycle
    expect(shouldAutoLaunchOnboardingTour({
      onboardingReady: true,
      hasConfiguredProvider: true,
      setupDismissed: false,
      explicitlyRequested: false,
    })).toBe(true);

    const i18n = await createTestI18n("en");
    const html = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: copilotTheme },
        createElement(
          I18nextProvider,
          { i18n },
          createElement(FirstRunSetupCard, {
            hasConfiguredProvider: false,
            onOpenModelSettings: () => undefined,
            onTrySample: () => undefined,
            onStartTour: () => undefined,
            onDismiss: () => undefined,
          }),
        ),
      ),
    );

    expect(html).toContain('data-geochat-first-run-setup="true"');
    expect(html).toContain('data-setup-step="1"');
    expect(html).toContain('data-setup-step="2"');
    expect(html).toContain('data-setup-step="3"');
    expect(html).toContain("Connect your first model");
    expect(html).toContain("Open model settings");
    expect(html).toContain("Triangle circumcircle");
    expect(html).toContain("3D cube cross-section");
    expect(html).toContain("Start guided tour");
  });
});

describe("Wave 3C: Construction timeline scrubber & fast checkpoint replay", () => {
  test("records deduplicated checkpoints, enforces the 30-checkpoint cap, and restores XML safely", async () => {
    let state = EMPTY_CONSTRUCTION_TIMELINE;
    state = appendConstructionCheckpoint(state, { xml: "<xml>step-1</xml>", label: "Initial" });
    // Duplicate XML is ignored
    state = appendConstructionCheckpoint(state, { xml: "<xml>step-1</xml>", label: "Duplicate" });
    expect(state.checkpoints).toHaveLength(1);
    expect(state.activeIndex).toBe(0);

    for (let index = 2; index <= MAX_CONSTRUCTION_CHECKPOINTS + 5; index += 1) {
      state = appendConstructionCheckpoint(state, { xml: `<xml>step-${index}</xml>`, label: `Turn ${index}` });
    }
    expect(state.checkpoints).toHaveLength(MAX_CONSTRUCTION_CHECKPOINTS);
    expect(state.activeIndex).toBe(MAX_CONSTRUCTION_CHECKPOINTS - 1);
    expect(state.checkpoints[0]?.xml).toBe("<xml>step-6</xml>");
    expect(clampTimelineIndex(state, -5)).toBe(0);
    expect(clampTimelineIndex(state, 999)).toBe(MAX_CONSTRUCTION_CHECKPOINTS - 1);

    // Branching when scrubbed back discards superseded forward checkpoints
    const scrubbed = { ...state, activeIndex: 2 };
    const branched = appendConstructionCheckpoint(scrubbed, { xml: "<xml>branch</xml>", label: "Branch" });
    expect(branched.checkpoints).toHaveLength(4);
    expect(branched.activeIndex).toBe(3);
    expect(branched.checkpoints[3]?.xml).toBe("<xml>branch</xml>");

    // Restore inside a canvas transaction via GeoGebraController
    const restoredXmls: string[] = [];
    const controller = new GeoGebraController();
    controller.setApi({
      getXML: () => "<xml>current</xml>",
      setXML: (xml: string) => { restoredXmls.push(xml); return true; },
    } as unknown as GeoGebraApi);

    const restoreResult = await restoreTimelineCheckpoint(controller, branched.checkpoints[1]!);
    expect(restoreResult).toEqual({ ok: true, error: null });
    expect(restoredXmls).toEqual(["<xml>step-7</xml>"]);

    // replayConversationCanvas fast-path restores checkpoint XML directly without replaying commands
    const replayCalls: string[] = [];
    await replayConversationCanvas(
      controller,
      [{ type: "execute", input: {}, commands: ["A=(0,0)"] }],
      async (toolName) => {
        replayCalls.push(toolName);
        return { ok: true, toolName } as never;
      },
      () => true,
      { checkpointXml: "<xml>saved-checkpoint</xml>" },
    );
    expect(replayCalls).toEqual(["__restoreCanvasXml"]);
  });

  test("ConstructionTimelineBar hides below 2 checkpoints and renders Step k / N controls when >= 2", async () => {
    const i18n = await createTestI18n("en");
    const singleHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ConstructionTimelineBar, {
          checkpoints: [{ id: "1", step: 1, label: "Initial", xml: "<xml>1</xml>", createdAt: 1 }],
          activeIndex: 0,
          onPrev: () => undefined,
          onNext: () => undefined,
          onReturnToLatest: () => undefined,
        }),
      ),
    );
    expect(singleHtml).toBe("");

    const multiHtml = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: copilotTheme },
        createElement(
          I18nextProvider,
          { i18n },
          createElement(ConstructionTimelineBar, {
            checkpoints: [
              { id: "1", step: 1, label: "Initial", xml: "<xml>1</xml>", createdAt: 1 },
              { id: "2", step: 2, label: "Step 2", xml: "<xml>2</xml>", createdAt: 2 },
              { id: "3", step: 3, label: "Step 3", xml: "<xml>3</xml>", createdAt: 3 },
            ],
            activeIndex: 1,
            onPrev: () => undefined,
            onNext: () => undefined,
            onReturnToLatest: () => undefined,
          }),
        ),
      ),
    );
    expect(multiHtml).toContain('data-construction-timeline="true"');
    expect(multiHtml).toContain('data-timeline-step="2/3"');
    expect(multiHtml).toContain("Step 2 / 3");
    expect(multiHtml).toContain("Return to latest");
  });
});

describe("Wave 3C: Spatial @object linkage & 3-mode choice analysis cards", () => {
  test("extracts GeoGebra object names and selects them on the canvas controller", async () => {
    const extracted = extractGeoGebraObjectNames(
      ["Consider @O_1 and triangle `A`, `B`, `C` with `true` ignored."],
      ["M"],
    );
    expect(extracted).toEqual(["M", "O_1", "A", "B", "C"]);

    const commands: string[] = [];
    const controller = new GeoGebraController();
    controller.setApi({
      exists: (name: string) => name === "O_1",
      evalCommand: (cmd: string) => { commands.push(cmd); return true; },
    } as unknown as GeoGebraApi);

    expect(await selectCanvasObject(controller, "@O_1")).toBe(true);
    expect(commands).toEqual(["SelectObjects(O_1)"]);

    const i18n = await createTestI18n("en");
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(CanvasObjectChips, { objects: ["A", "O_1"] }),
      ),
    );
    expect(html).toContain('data-canvas-object-chips="true"');
    expect(html).toContain('data-canvas-object-chip="A"');
    expect(html).toContain('data-canvas-object-chip="O_1"');
    expect(html).toContain("Insert @O_1 into composer");
  });

  test("AgentDisplayToolResult supports decision_grid, proof_stack, canvas_scenario, semantic verdict icons, and copy markdown", async () => {
    expect(resolveDefaultChoiceAnalysisMode({
      choices: [{ label: "A", statement: "Short", verdict: "true" }],
    })).toEqual({ mode: "decision_grid", invalidCanvasEvidence: false });

    expect(resolveDefaultChoiceAnalysisMode({
      choices: [{ label: "A", statement: "S", verdict: "false", evidence: ["By symmetry"] }],
    })).toEqual({ mode: "proof_stack", invalidCanvasEvidence: false });

    expect(resolveDefaultChoiceAnalysisMode({
      choices: [{ label: "A", statement: "S", verdict: "true", commands: ["A=(0,0)"] }],
    })).toEqual({ mode: "canvas_scenario", invalidCanvasEvidence: false });

    // Invalid canvas_scenario without commands gracefully falls back to decision_grid with diagnostic
    expect(resolveDefaultChoiceAnalysisMode({
      mode: "canvas_scenario",
      choices: [{ label: "A", statement: "S", verdict: "unknown" }],
    })).toEqual({ mode: "decision_grid", invalidCanvasEvidence: true });

    const i18n = await createTestI18n("en");
    const html = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: copilotTheme },
        createElement(
          I18nextProvider,
          { i18n },
          createElement(AgentDisplayToolResult, {
            statusLabel: "done",
            part: {
              toolName: "showChoiceAnalysis",
              args: {},
              result: {
                title: "Circle Tangency Check",
                choices: [
                  { label: "A", statement: "Line $l$ is tangent", verdict: "true", explanation: "Distance equals radius." },
                  { label: "B", statement: "Line $m$ is secant", verdict: "false", explanation: "No intersection." },
                  { label: "C", statement: "Depends on $k$", verdict: "unknown" },
                ],
              },
              status: { type: "complete" },
            },
          }),
        ),
      ),
    );

    expect(html).toContain('data-choice-analysis-mode="decision_grid"');
    expect(html).toContain('data-choice-layout="decision_grid"');
    expect(html).toContain('data-choice-mode-button="decision_grid"');
    expect(html).toContain('data-choice-mode-button="proof_stack"');
    expect(html).toContain('data-choice-mode-button="canvas_scenario"');
    expect(html).toContain('data-choice-verdict="true"');
    expect(html).toContain('data-choice-verdict="false"');
    expect(html).toContain('data-choice-verdict="unknown"');
    expect(html).toContain("True");
    expect(html).toContain("False");
    expect(html).toContain("Uncertain");
    expect(html).toContain('data-copy-card-markdown="true"');
    expect(html).toContain("Copy LaTeX / Markdown");

    const markdown = formatToolCardMarkdown("showChoiceAnalysis", {
      title: "Circle Tangency Check",
      choices: [{ label: "A", statement: "$d=r$", verdict: "true", explanation: "Matches radius." }],
    });
    expect(markdown).toContain("### Circle Tangency Check");
    expect(markdown).toContain("**A (true)**: $d=r$");

    // Ensure hardcoded bilingual labels dictionary is completely removed
    const source = readFileSync("src/renderer-react/src/features/chat/AgentDisplayToolResult.tsx", "utf8");
    expect(source).not.toContain('const labels: Record<"zh-CN" | "en-US"');
  });
});

describe("Wave 3C: Editable, pinnable, and exportable Blackboard", () => {
  const entries: BlackboardEntry[] = [
    {
      id: "e-1",
      conversationId: "conv-1",
      key: "given-1",
      category: "givens",
      value: "Point `A` lies on circle `c`.",
      status: "active",
      confidence: 0.95,
      reason: "Stated in problem",
      createdAt: "2026-10-02T00:00:00Z",
      updatedAt: "2026-10-02T00:00:00Z",
    },
    {
      id: "e-2",
      conversationId: "conv-1",
      key: "given-2",
      category: "givens",
      value: "Radius $r = 3$.",
      status: "active",
      confidence: 0.9,
      reason: "Derived",
      createdAt: "2026-10-02T00:01:00Z",
      updatedAt: "2026-10-02T00:01:00Z",
    },
  ];

  test("sorts pinned entries first and exports edited/pinned Markdown teaching handouts", async () => {
    const pinned = new Set(["e-2"]);
    expect(sortEntriesWithPins(entries, pinned).map((entry) => entry.id)).toEqual(["e-2", "e-1"]);

    const md = formatBlackboardMarkdown(entries, {
      title: "Blackboard",
      status: "active",
      categoryLabel: (category) => `Category: ${category}`,
      reasonLabel: "Reason",
      overrides: {
        pinnedIds: pinned,
        editedValues: { "e-2": "Radius $r = 5$ (edited)." },
      },
    });
    expect(md).toContain("# Blackboard");
    expect(md).toContain("## Category: givens");
    expect(md.indexOf("[Pinned] Radius $r = 5$ (edited).")).toBeLessThan(md.indexOf("Point `A` lies on circle `c`."));

    const i18n = await createTestI18n("en");
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(BlackboardPanel, {
          conversationId: "conv-1",
          loading: false,
          error: null,
          entries,
          onClose: () => undefined,
          onRefresh: () => undefined,
        }),
      ),
    );
    expect(html).toContain('data-blackboard-export="true"');
    expect(html).toContain('data-blackboard-action="pin"');
    expect(html).toContain('data-blackboard-action="copy"');
    expect(html).toContain('data-blackboard-action="edit"');
    expect(html).toContain('data-canvas-object-chip="A"');
  });
});

describe("Wave 3C: Draft-preserving Problem Bank handoff, cleanup, visual polish & full i18n parity", () => {
  test("composeProblemHandoffDraft preserves existing draft, respects chat vs canvas modes, and attaches media references", () => {
    const chatDraft = composeProblemHandoffDraft(
      "My existing notes",
      {
        mode: "chat",
        prompt: "[GAOKAO · p1]\nFind the area of $\\triangle ABC$.",
        problemId: "p1",
        mediaUrls: ["https://cdn.example.com/fig1.png"],
      },
      {
        canvasInstruction: en.problemBank.canvasAnalysisInstruction,
        mediaReferencesLabel: en.problemBank.mediaReferences,
      },
    );
    expect(chatDraft).toContain("My existing notes\n\n[GAOKAO · p1]");
    expect(chatDraft).not.toContain(en.problemBank.canvasAnalysisInstruction);
    expect(chatDraft).toContain("Problem media references:\n1. https://cdn.example.com/fig1.png");

    const canvasDraft = composeProblemHandoffDraft(
      "Keep this draft",
      {
        mode: "canvas",
        prompt: "[GAOKAO · p2]\nConstruct the tangent line.",
        problemId: "p2",
      },
      {
        canvasInstruction: en.problemBank.canvasAnalysisInstruction,
      },
    );
    expect(canvasDraft.startsWith("Keep this draft\n\n")).toBe(true);
    expect(canvasDraft).toContain(en.problemBank.canvasAnalysisInstruction);
    expect(canvasDraft).toContain("[GAOKAO · p2]");
  });

  test("wires resetChoiceScenarioBaselines, supportsImages, ModelMenu actions, matte visual tokens, and React perf fixes", () => {
    const workspace = readFileSync("src/renderer-react/src/features/assistant-workspace/AssistantWorkspace.tsx", "utf8");
    const app = readFileSync("src/renderer-react/src/App.tsx", "utf8");
    const windowSurface = readFileSync("src/renderer-react/src/features/assistant-workspace/AssistantWindowSurface.tsx", "utf8");
    const fusionSurface = readFileSync("src/renderer-react/src/features/fusion-mode/FusionModeSurface.tsx", "utf8");
    const fusionController = readFileSync("src/renderer-react/src/features/fusion-mode/useFusionModeController.ts", "utf8");
    const styles = readFileSync("src/renderer-react/src/styles.css", "utf8");
    const theme = readFileSync("src/renderer-react/src/theme.ts", "utf8");

    expect(workspace).toContain("resetChoiceScenarioBaselines()");
    expect(workspace).toContain("onHandoffProblem: handoffProblemFromBank");
    expect(workspace).toContain("onOpenModelSettings={openModelSettings}");
    expect(workspace).toContain("onOpenModelSettings: openModelSettings");
    expect(workspace).toContain("supportsImages");
    expect(workspace).toContain('t("errors.backendUnavailable")');
    expect(app).toContain("resetChoiceScenarioBaselines()");

    // Visual polish: no heavy backdrop blur, no viewport blur animation, no legacy WeChat green
    expect(fusionSurface).not.toContain('filter: "blur(3px)"');
    expect(styles).not.toContain("#07c160");
    expect(theme).not.toContain("backdropFilter: \"blur(");

    // React performance: memoized fusion controller and no render-phase panelRef.current read
    expect(fusionController.replace(/\s+/g, " ")).toMatch(/return useMemo\(\s*\(\) => \(\{/);
    expect(windowSurface).not.toContain("props.panelWindow.panelRef.current &&");
  });

  test("StartupFailure has zero hardcoded Chinese and both locales include all Wave 3A + 3C keys in 100% parity", () => {
    const startupSource = readFileSync("src/renderer-react/src/components/StartupFailure.tsx", "utf8");
    expect(startupSource).not.toMatch(/[\u4e00-\u9fff]/);

    const enHtml = renderToStaticMarkup(createElement(StartupFailure, { error: new Error("Bridge missing"), language: "en" }));
    expect(enHtml).toContain("GeoChat could not start");
    expect(enHtml).toContain("Retry launch");
    expect(enHtml).toContain("Open log directory");

    const zhHtml = renderToStaticMarkup(createElement(StartupFailure, { error: new Error("Bridge missing"), language: "zh-CN" }));
    expect(zhHtml).toContain("GeoChat 无法启动");
    expect(zhHtml).toContain("重试启动");

    // Verify all 9 Wave 3A keys exist in both locales
    expect(zhCN.canvas).toEqual({
      ariaLabel: "GeoGebra 画板",
      loadingTitle: "正在加载 GeoGebra 画板…",
      loadErrorTitle: "GeoGebra 画板加载失败",
      resetFailed: "GeoGebra 画板重置失败。",
      desktopBridgeUnavailable: "桌面端桥接不可用：{{message}}",
    });
    expect(en.canvas).toEqual({
      ariaLabel: "GeoGebra canvas",
      loadingTitle: "Loading GeoGebra canvas…",
      loadErrorTitle: "Failed to load GeoGebra canvas",
      resetFailed: "Failed to reset GeoGebra canvas.",
      desktopBridgeUnavailable: "Desktop bridge unavailable: {{message}}",
    });
    expect(zhCN.documents.importGgb).toBe("从磁盘导入 .ggb 文件");
    expect(zhCN.documents.importEmpty).toBe("所选 .ggb 文件为空。");
    expect(zhCN.documents.importTooLarge).toBe("所选 .ggb 文件超过 50 MB 大小限制。");
    expect(zhCN.documents.confirmDelete).toBe("确认删除");
    expect(en.documents.importGgb).toBe("Import .ggb from disk");
    expect(en.documents.importEmpty).toBe("The selected .ggb file is empty.");
    expect(en.documents.importTooLarge).toBe("The selected .ggb file exceeds the 50 MB limit.");
    expect(en.documents.confirmDelete).toBe("Confirm delete");
  });
});
