import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "../src/renderer-react/src/i18n/locales/en";
import { zhCN } from "../src/renderer-react/src/i18n/locales/zh-CN";
import { ProblemBankCatalog } from "../src/renderer-react/src/features/problem-bank/ProblemBankCatalog";
import { ProblemDetail } from "../src/renderer-react/src/features/problem-bank/ProblemDetail";
import {
  ProblemResultList,
  tokenizeProblemMathPreview,
} from "../src/renderer-react/src/features/problem-bank/ProblemResultList";
import {
  EMPTY_PROBLEM_FACET_FILTERS,
  buildProblemHandoffPayload,
  extractProblemFacets,
  filterProblemRows,
  localProblemDetailToDesktopDetail,
  localProblemListToPage,
  resolveProblemReusePolicy,
  type ProblemBankListItem,
  type ProblemRow,
} from "../src/renderer-react/src/features/problem-bank/problemBankStore";
import { SettingsPanel } from "../src/renderer-react/src/features/desktop/SettingsPanel";
import { ModelSettings } from "../src/renderer-react/src/features/desktop/settings/ModelSettings";
import { validateCustomProvider } from "../src/renderer-react/src/features/desktop/settings/CustomProviderEditor";
import { retireSavedProviderCredential } from "../src/renderer-react/src/features/desktop/settings/providerCredentialLifecycle";
import { customModelCatalogId } from "../src/renderer-react/src/features/models/modelCatalog";
import { DEFAULT_DESKTOP_CONFIG, updateProviderCredentials } from "../src/shared/desktop/desktop-config";
import type { McpController } from "../src/renderer-react/src/features/desktop/useMcpState";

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

const dummyMcp: McpController = {
  status: {
    available: true,
    enabled: false,
    running: false,
    endpoint: null,
    healthUrl: null,
    port: 0,
    pid: null,
    error: null,
  },
  busy: false,
  refresh: async () => undefined,
  setEnabled: async () => undefined,
};

const sampleLocalBank: ProblemBankListItem = {
  id: "local-geometry",
  slug: "local-geometry",
  title: "本地精选几何题库",
  description: "内置平面几何与解析几何例题",
  kind: "curated",
  problemCount: 18,
  source: "local",
  reusePolicy: "allowed",
};

const sampleCloudBank: ProblemBankListItem = {
  id: "cloud:r1:gaokao",
  slug: "gaokao",
  bankSlug: "gaokao",
  title: "GAOKAO Math",
  description: "Cloud benchmark dataset",
  kind: "imported",
  problemCount: 300,
  source: "cloud",
  releaseId: "r1",
  datasetId: "OpenLMLab/GAOKAO-Bench",
  reusePolicy: "restricted",
};

const sampleProblems: ProblemRow[] = [
  {
    id: "prob-1",
    promptPreview: "已知圆 $x^2 + y^2 = 4$，求切线方程。",
    difficulty: "medium",
    grade: "高二",
    datasetId: "conic10k",
    construction: "construct",
    modality: "multimodal",
    hasMedia: true,
    knowledge: ["圆的方程", "切线"],
  },
  {
    id: "prob-2",
    promptPreview: "证明三角形三条中线交于一点。",
    difficulty: "easy",
    grade: "初二",
    datasetId: "euclid-local",
    construction: "solve",
    modality: "text",
    hasMedia: false,
    knowledge: ["三角形重心"],
  },
];

describe("Wave 3B: Problem Bank experience", () => {
  test("renders both local and cloud problem banks as interactive cards without a cloud-only gate", async () => {
    const i18n = await createTestI18n("zh-CN");
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ProblemBankCatalog, {
          sets: [sampleLocalBank, sampleCloudBank],
          visibleSets: [sampleLocalBank, sampleCloudBank],
          loadState: "ready",
          error: null,
          online: true,
          hasDesktopApi: true,
          cloudReady: true,
          cacheState: null,
          downloadStates: {},
          syncing: false,
          onRetry: () => undefined,
          onSyncCloud: () => undefined,
          onOpenBank: () => undefined,
          onPrefetchBank: () => undefined,
        }),
      ),
    );

    expect(html).toContain('data-problem-bank-source="local"');
    expect(html).toContain('data-problem-bank-source="cloud"');
    expect(html).toContain('role="button"');
    expect(html).toContain("本地题库");
    expect(html).toContain("云端题库");
    expect(html).toContain("离线可用");
    expect(html).toContain("复用受限");

    const sidecarSource = readFileSync(
      new URL("../src/renderer-react/src/components/ProblemBankSidecar.tsx", import.meta.url),
      "utf8",
    );
    expect(sidecarSource).not.toContain('if (bank.source !== "cloud") return;');
  });

  test("maps local problem-set pages and details cleanly for local bank browsing", () => {
    const page = localProblemListToPage(
      sampleLocalBank,
      {
        problems: [
          {
            id: "local-1",
            sourceItemId: "local-1",
            title: "Triangle Medians",
            prompt: "Construct the centroid of $\\triangle ABC$.",
            kind: "math_problem",
            taskType: "construct",
            questionType: "open_ended",
            paper: null,
            year: "2024",
            score: null,
            category: "geometry",
            difficulty: "easy",
            visualPotential: true,
            media: [],
            tags: ["triangle"],
            topics: ["centroid"],
          },
        ],
        total: 50,
        limit: 40,
        offset: 0,
      },
      "0",
    );
    expect(page.nextCursor).toBe("1");
    expect(page.items[0]).toMatchObject({
      id: "local-1",
      construction: "construct",
      modality: "text",
      hasMedia: false,
    });

    const detail = localProblemDetailToDesktopDetail(sampleLocalBank, {
      id: "local-1",
      sourceItemId: "local-1",
      title: "Triangle Medians",
      prompt: "Construct the centroid of $\\triangle ABC$.",
      kind: "math_problem",
      taskType: "construct",
      questionType: "open_ended",
      paper: null,
      year: "2024",
      score: null,
      category: "geometry",
      difficulty: "easy",
      visualPotential: true,
      media: [],
      tags: ["triangle"],
      topics: ["centroid"],
      answer: "Centroid $G = (A+B+C)/3$",
      analysis: "Intersection of the three medians.",
      rawPayload: {},
    });
    expect(detail.problem.answer).toEqual({
      final: "Centroid $G = (A+B+C)/3$",
      analysis: "Intersection of the three medians.",
    });
  });

  test("ProblemResultList filters by query & facets, uses lightweight KaTeX preview, and avoids invalid button-wrapping-block markup", async () => {
    const facets = extractProblemFacets(sampleProblems);
    expect(facets).toEqual({
      datasets: ["conic10k", "euclid-local"],
      grades: ["初二", "高二"],
      constructions: ["construct", "solve"],
      modalities: ["multimodal", "text"],
      mediaCount: 1,
    });
    expect(filterProblemRows(sampleProblems, { ...EMPTY_PROBLEM_FACET_FILTERS, mediaOnly: true }).map((p) => p.id)).toEqual(["prob-1"]);
    expect(filterProblemRows(sampleProblems, { ...EMPTY_PROBLEM_FACET_FILTERS, grade: "初二" }).map((p) => p.id)).toEqual(["prob-2"]);
    expect(filterProblemRows(sampleProblems, { ...EMPTY_PROBLEM_FACET_FILTERS, query: "切线" }).map((p) => p.id)).toEqual(["prob-1"]);

    const tokens = tokenizeProblemMathPreview("圆 $x^2 + y^2 = 4$ 切线");
    expect(tokens.some((token) => token.kind === "math" && token.value === "x^2 + y^2 = 4")).toBe(true);

    const i18n = await createTestI18n("zh-CN");
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ProblemResultList, {
          problems: sampleProblems,
          filters: EMPTY_PROBLEM_FACET_FILTERS,
          state: "complete",
          error: null,
          hasMore: false,
          onFiltersChange: () => undefined,
          onRetry: () => undefined,
          onOpenProblem: () => undefined,
          onPrefetchProblem: () => undefined,
        }),
      ),
    );
    expect(html).toContain("在当前题库中搜索题目");
    expect(html).toContain("含配图");
    expect(html).toContain("katex");
    expect(html).toContain("<article");

    const listSource = readFileSync(
      new URL("../src/renderer-react/src/features/problem-bank/ProblemResultList.tsx", import.meta.url),
      "utf8",
    );
    expect(listSource).not.toContain("streamdown");
    expect(listSource).not.toContain('component="button"');
  });

  test("ProblemDetail collapses answer/analysis by default, shows restricted reuse warning, and exposes both chat and canvas handoff buttons", async () => {
    const i18n = await createTestI18n("zh-CN");
    const detail = {
      releaseId: "r1",
      bankSlug: "gaokao",
      problem: {
        id: "gk-2025-1",
        prompt: "已知椭圆 $\\frac{x^2}{4}+\\frac{y^2}{3}=1$。",
        answer: {
          final: "SECRET_FINAL_ANSWER_42",
          analysis: "SECRET_ANALYSIS_BODY",
        },
        taxonomy: { difficulty: "hard" },
        media: [{ r2Url: "https://cdn.example.com/fig1.png", alt: "椭圆示意图" }],
        source: { datasetId: "OpenLMLab/GAOKAO-Bench" },
        license: { name: "Academic-Only", reusePolicy: "restricted" },
      },
    };

    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ProblemDetail, {
          bank: sampleCloudBank,
          summary: sampleProblems[0]!,
          detail,
          state: "ready",
          error: null,
          onRetry: () => undefined,
          onUseProblem: () => undefined,
        }),
      ),
    );

    expect(html).toContain("发送到对话");
    expect(html).toContain("在画板中分析");
    expect(html).toContain("显示答案与解析");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("SECRET_FINAL_ANSWER_42");
    expect(html).not.toContain("SECRET_ANALYSIS_BODY");
    expect(html).toContain("复用受限");
    expect(html).toContain("Academic-Only");
    expect(html).toContain('role="note"');

    expect(resolveProblemReusePolicy(detail, sampleCloudBank, sampleProblems[0])).toBe("restricted");

    const canvasPayload = buildProblemHandoffPayload({
      mode: "canvas",
      summary: sampleProblems[0]!,
      detail,
      bank: sampleCloudBank,
      canvasInstruction: zhCN.problemBank.canvasAnalysisInstruction,
    });
    expect(canvasPayload.mode).toBe("canvas");
    expect(canvasPayload.problemId).toBe("gk-2025-1");
    expect(canvasPayload.mediaUrls).toEqual(["https://cdn.example.com/fig1.png"]);
    expect(canvasPayload.prompt).toContain("GeoGebra");
    expect(canvasPayload.prompt).toContain("gk-2025-1");
  });
});

describe("Wave 3B: Consolidated 4-tab lazy Settings & Model Management UX", () => {
  test("SettingsPanel exposes exactly 4 tabs without Sponsor placeholder and lazily mounts only the active tab", async () => {
    const i18n = await createTestI18n("en");
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(SettingsPanel, {
          mcp: dummyMcp,
          onRestartTour: () => undefined,
          thinkingEnabled: true,
          thinkingSupported: true,
          thinkingEffort: "standard",
          modelLabel: "DeepSeek Chat",
          requestedTab: { tab: "model", version: 1 },
        }),
      ),
    );

    expect(html).toContain('id="settings-tab-model"');
    expect(html).toContain('id="settings-tab-problemBank"');
    expect(html).toContain('id="settings-tab-general"');
    expect(html).toContain('id="settings-tab-about"');
    expect(html).not.toContain('id="settings-tab-sponsor"');
    expect(html).not.toContain('id="settings-tab-skills"');
    expect(html).not.toContain('id="settings-tab-thinking"');

    // Only the active tab panel is mounted
    expect(html).toContain('id="settings-panel-model"');
    expect(html).not.toContain('id="settings-panel-problemBank"');
    expect(html).not.toContain('id="settings-panel-general"');
    expect(html).not.toContain('id="settings-panel-about"');
    expect(existsSync(new URL("../src/renderer-react/src/features/desktop/settings/SponsorSettings.tsx", import.meta.url))).toBe(false);
  });

  test("validateCustomProvider allows built-in model call names on custom gateways and namespaces colliding IDs", () => {
    const customConfig = {
      name: "My Gateway",
      baseUrl: "https://gateway.example.com/v1",
      credentialRef: "cred-custom",
      protocol: "openai-compatible" as const,
      models: [
        { name: "Proxied DeepSeek", callName: "deepseek-chat", supportsImages: false },
        { name: "Proxied GPT-5", callName: "gpt-5", supportsImages: true },
      ],
    };

    expect(validateCustomProvider(customConfig, "sk-test", customConfig, true)).toBeNull();

    const builtinIds = new Set(["deepseek-chat", "gpt-5"]);
    expect(customModelCatalogId("deepseek-chat", builtinIds)).toBe("custom:deepseek-chat");
    expect(customModelCatalogId("gpt-5", builtinIds)).toBe("custom:gpt-5");
    expect(customModelCatalogId("my-private-model", builtinIds)).toBe("custom:my-private-model");
    expect(customModelCatalogId("custom:deepseek-chat", builtinIds)).toBe("custom:custom:deepseek-chat");
  });

  test("ModelSettings renders provider status badge, visibility toggle, interactive thinking controls, collapsible skills, and localized errors", async () => {
    const i18n = await createTestI18n("en");
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        {
          i18n,
          children: createElement(ModelSettings as (props: NonNullable<Parameters<typeof ModelSettings>[0]>) => ReturnType<typeof ModelSettings>, {
            thinkingEnabled: true,
            thinkingSupported: true,
            thinkingEffort: "extended",
            modelLabel: "DeepSeek Chat",
            onThinkingEnabledChange: () => {},
            onThinkingEffortChange: () => {},
          }),
        },
      ),
    );

    expect(html).toContain("Not configured");
    expect(html).toContain("Show API key");
    expect(html).toContain("Reasoning &amp; thinking");
    expect(html).toContain("Extended");
    expect(html).toContain("Skills &amp; visual style");
    // Skills is collapsed by default so SkillsSettings does not mount eagerly
    expect(html).not.toContain("settings-skills-page");

    const modelSource = readFileSync(
      new URL("../src/renderer-react/src/features/desktop/settings/ModelSettings.tsx", import.meta.url),
      "utf8",
    );
    expect(modelSource).not.toContain('"Native credential storage is unavailable."');
    expect(modelSource).toContain('t("settings.nativeCredentialUnavailable")');
    expect(modelSource).toContain('status: "saved-unverified"');
    expect(modelSource).toContain("retireSavedProviderCredential");
  });

  test("retireSavedProviderCredential invokes native retirement and publishes the updated config", async () => {
    const events: string[] = [];
    const withCred = updateProviderCredentials(DEFAULT_DESKTOP_CONFIG, "deepseek", {
      credentialRef: "stored-ref",
      baseUrl: "https://api.deepseek.com",
      protocol: "openai-compatible",
    });
    const result = await retireSavedProviderCredential({
      desktopApi: {
        retireProviderCredential: async (ref, nextJson) => {
          events.push(`retire:${ref}`);
          return { status: "ready", configJson: nextJson };
        },
        reconcileProviderCredentials: async () => ({ status: "ready", configJson: JSON.stringify(DEFAULT_DESKTOP_CONFIG) }),
      },
      credentialRef: "stored-ref",
      readCurrentConfig: () => withCred,
      buildNextConfig: (current) => updateProviderCredentials(current, "deepseek", {
        credentialRef: "",
        baseUrl: "https://api.deepseek.com",
        protocol: "openai-compatible",
      }),
      acceptCommittedConfig: () => events.push("accept"),
    });

    expect(result).toEqual({ cleanup: { status: "complete" } });
    expect(events).toEqual(["retire:stored-ref", "accept"]);
  });

  test("ModelMenu distinguishes configured vs unconfigured providers and GeoChatComposer disables image attach when supportsImages is false", () => {
    const menuSource = readFileSync(
      new URL("../src/renderer-react/src/components/ModelMenu.tsx", import.meta.url),
      "utf8",
    );
    expect(menuSource).toContain('data-provider-configured={configured ? "true" : "false"}');
    expect(menuSource).toContain('bgcolor: configured ? "success.main" : "transparent"');
    expect(menuSource).toContain('t("model.apiKeyNeeded")');
    expect(menuSource).toContain('t("model.configureKey")');

    const composerSource = readFileSync(
      new URL("../src/renderer-react/src/features/assistant-ui/GeoChatComposer.tsx", import.meta.url),
      "utf8",
    );
    expect(composerSource).toContain("supportsImages?: boolean");
    expect(composerSource).toContain("supportsImages = true");
    expect(composerSource).toContain('t("composer.imagesUnsupported"');
    expect(composerSource).toContain("disabled || isRunning || attachmentPending || !supportsImages");
    expect(composerSource).toContain('data-supports-images={supportsImages ? "true" : "false"}');
  });
});
