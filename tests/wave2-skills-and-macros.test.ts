import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import {
  validateBenchmarkSuite,
  type AgentRunLedgerRecord,
  type BenchmarkSuite
} from "@geochat-ai/app";
import {
  ADVANCED_DRAWING_TOOL_NAMES,
  getAdvancedDrawingToolDefinitions
} from "@geochat-ai/app/geometry";
import {
  activateAgentSkill,
  clearSkillCatalogCache,
  extractAgentSkillActionableGuidance,
  extractAgentSkillConstraintBrief,
  fetchBoundedText,
  filterBusinessReadyAgentSkills,
  listAvailableAgentSkills
} from "../backend/src/agent/skills";
import {
  clearSkillSelectionCache,
  getSkillSelectionCacheKeys,
  getSkillSelectionCacheSize,
  selectAgentSkillsForRun,
  SKILL_SELECTION_CACHE_MAX_ENTRIES
} from "../backend/src/agent/skill-selector";

const ISOLATED_SKILL_ENV_KEYS = [
  "GEOCHAT_SKILLS_DIR",
  "GEOCHAT_SKILLS_DIRS",
  "GEOCHAT_BUILTIN_SKILLS_DIR",
  "GEOCHAT_BUILTIN_SKILLS_DIRS",
  "GEOCHAT_BUNDLED_SKILLS_DIRS",
  "GEOCHAT_BUNDLE_SKILLS_DIRS",
  "GEOCHAT_DESKTOP_RESOURCE_ROOT",
  "GEOCHAT_SKILLS_INCLUDE_DRAFT",
  "GEOCHAT_REMOTE_SKILL_MANIFEST_URLS",
  "GEOCHAT_REMOTE_SKILLS_MANIFEST_URLS",
  "GEOCHAT_REMOTE_SKILLS_CACHE_DIR",
  "GEOCHAT_REMOTE_SKILLS_CACHE_DIRS",
  "GEOCHAT_SKILL_SELECTOR_MODE"
] as const;

type IsolatedSkillEnvKey = (typeof ISOLATED_SKILL_ENV_KEYS)[number];

let savedSkillEnv: Partial<Record<IsolatedSkillEnvKey, string | undefined>> = {};
let isolatedRemoteSkillsCacheDir = "";
let isolatedSkillEnv: NodeJS.ProcessEnv = {};

function makeThrowingModel() {
  return new MockLanguageModelV3({
    doGenerate: async () => {
      throw new Error("LLM selector should not be called on deterministic fast path");
    }
  });
}

function makeRun(runId: string, prompt: string, locale: "zh-CN" | "en-US" = "zh-CN"): AgentRunLedgerRecord {
  return {
    runId,
    conversationId: `conv-${runId}`,
    prompt,
    locale,
    attachmentCount: 0,
    modelProvider: "deepseek"
  } as AgentRunLedgerRecord;
}

describe("Wave 2B: Skills engine, macro activation, rich guidance & benchmarks v2", () => {
  beforeEach(async () => {
    savedSkillEnv = {};
    for (const key of ISOLATED_SKILL_ENV_KEYS) {
      savedSkillEnv[key] = process.env[key];
      delete process.env[key];
    }
    isolatedRemoteSkillsCacheDir = await mkdtemp(join(tmpdir(), "geochat-wave2-remote-skills-cache-"));
    process.env.GEOCHAT_REMOTE_SKILLS_CACHE_DIR = isolatedRemoteSkillsCacheDir;
    isolatedSkillEnv = {
      ...process.env,
      GEOCHAT_REMOTE_SKILLS_CACHE_DIR: isolatedRemoteSkillsCacheDir
    };
    clearSkillSelectionCache();
    clearSkillCatalogCache();
  });

  afterEach(async () => {
    clearSkillSelectionCache();
    clearSkillCatalogCache();
    for (const key of ISOLATED_SKILL_ENV_KEYS) {
      const previousValue = savedSkillEnv[key];
      if (previousValue === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previousValue;
      }
    }
    if (isolatedRemoteSkillsCacheDir) {
      await rm(isolatedRemoteSkillsCacheDir, { recursive: true, force: true });
      isolatedRemoteSkillsCacheDir = "";
    }
  });

  test("loads all 55 built-in skills as active (validated or default), including visual post-processing skills", async () => {
    const builtIns = await listAvailableAgentSkills(isolatedSkillEnv);
    const active = filterBusinessReadyAgentSkills(builtIns);

    expect(builtIns).toHaveLength(55);
    expect(active).toHaveLength(55);
    expect(builtIns.every((skill) => skill.maturity === "validated" || skill.maturity === "default")).toBe(true);

    for (const postSkill of ["camera-framing", "viewport-scale-composition", "visual-post-processing"]) {
      const found = active.find((skill) => skill.name === postSkill);
      expect(found, `Expected ${postSkill} to be business-ready`).toBeDefined();
      expect(found?.maturity).toBe("default");
    }
  });

  test("declares all 8 advanced drawing macros on matching built-in skills and surfaces them in enabledAdvancedTools", async () => {
    const builtIns = await listAvailableAgentSkills(isolatedSkillEnv);
    const byName = new Map(builtIns.map((skill) => [skill.name, skill]));

    const definitionsByName = new Map(getAdvancedDrawingToolDefinitions().map((def) => [def.name, def]));
    const coveredMacros = new Set<string>();
    for (const macroName of ADVANCED_DRAWING_TOOL_NAMES) {
      const meta = definitionsByName.get(macroName);
      expect(meta, `Missing metadata for ${macroName}`).toBeDefined();
      for (const requiredSkill of meta!.requiredSkills) {
        const skill = byName.get(requiredSkill);
        expect(skill, `Missing required skill ${requiredSkill} for ${macroName}`).toBeDefined();
        expect(
          skill?.advancedTools,
          `Expected skill ${requiredSkill} to declare advanced tool ${macroName}`
        ).toContain(macroName);
        coveredMacros.add(macroName);
      }
    }
    expect([...coveredMacros].sort()).toEqual([...ADVANCED_DRAWING_TOOL_NAMES].sort());

    const macroPrompts: Array<{ prompt: string; expectedMacro: (typeof ADVANCED_DRAWING_TOOL_NAMES)[number] }> = [
      { prompt: "画一个三棱柱骨架，标出上下底面和侧棱。", expectedMacro: "drawTriangularPrismSkeleton" },
      { prompt: "画一个四棱锥骨架，标出底面中心和高，属于立体几何。", expectedMacro: "drawSquarePyramidSkeleton" },
      { prompt: "画一个正四面体并作出它的外接球，标出外接球心和半径。", expectedMacro: "drawTetrahedronCircumsphere" },
      { prompt: "画一个正四面体的内切球，标出内心和垂直半径。", expectedMacro: "drawTetrahedronInsphere" },
      { prompt: "用单位圆展示 45 度任意角的正弦和余弦投影。", expectedMacro: "drawUnitCircleTrigProjection" },
      { prompt: "构造抛物线的焦点和准线，验证抛物线上点到焦点与准线等距。", expectedMacro: "drawParabolaFocusDirectrix" },
      { prompt: "画出二次函数顶点式图像，标出顶点和对称轴。", expectedMacro: "drawQuadraticVertexDiagram" },
      { prompt: "用古典概型样本空间网格展示两枚骰子点数和为 7 的概率。", expectedMacro: "drawClassicalProbabilityGrid" }
    ];

    const model = makeThrowingModel();
    for (const { prompt, expectedMacro } of macroPrompts) {
      const packet = await selectAgentSkillsForRun({
        run: makeRun(`macro-${expectedMacro}-${crypto.randomUUID()}`, prompt),
        model,
        temperature: 0,
        mode: "hybrid"
      });
      expect(packet.status).toBe("selected");
      expect(packet.modelCallCount).toBe(0);
      expect(packet.enabledAdvancedTools).toContain(expectedMacro);
      expect(packet.injectedContext.length).toBeGreaterThan(250);
    }
  });

  test("extracts rich actionable GeoGebra guidance rather than bare official URLs", async () => {
    const checks = [
      {
        name: "triangle-circle-geometry",
        expectedTerms: ["Circle", "Tangent", "自由对象"],
        forbiddenTerms: ["https://geogebra.github.io"]
      },
      {
        name: "solid-geometry",
        expectedTerms: ["Pyramid", "Plane", "骨架"],
        forbiddenTerms: ["https://geogebra.github.io"]
      },
      {
        name: "mathematical-animation-design",
        expectedTerms: ["configureGeoGebraAnimation", "autoplay", "时间轴"],
        forbiddenTerms: ["https://geogebra.github.io"]
      }
    ] as const;

    for (const item of checks) {
      const activated = await activateAgentSkill(item.name, isolatedSkillEnv);
      const brief = extractAgentSkillConstraintBrief(activated.markdown, 6);
      expect(brief.length).toBeGreaterThanOrEqual(3);
      for (const line of brief) {
        expect(line).not.toMatch(/^官方(?:参考|来源|依据)[:：]/);
        expect(line).not.toContain("https://geogebra.github.io");
      }

      const guidance = extractAgentSkillActionableGuidance(activated.markdown, 900);
      expect(guidance.length).toBeGreaterThanOrEqual(350);
      expect(guidance.length).toBeLessThanOrEqual(900);
      for (const term of item.expectedTerms) {
        expect(guidance, `${item.name} guidance should include ${term}`).toContain(term);
      }
      for (const forbidden of item.forbiddenTerms) {
        expect(guidance, `${item.name} guidance should strip ${forbidden}`).not.toContain(forbidden);
      }
    }
  });

  test("caches parsed local skills by directory/file mtime fingerprint and reacts immediately to edits", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "geochat-skill-cache-"));
    try {
      const skillDir = join(tempDir, "cached-custom");
      const skillFile = join(skillDir, "SKILL.md");
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        skillFile,
        [
          "---",
          "name: cached-custom",
          "description: Version one description.",
          "maturity: default",
          "tags: [custom-v1]",
          "tools: [executeGeoGebraCommands]",
          "---",
          "",
          "# Cached Custom v1",
          "",
          "必须保留自由点依赖构造。"
        ].join("\n"),
        "utf8"
      );

      const customEnv: NodeJS.ProcessEnv = {
        ...isolatedSkillEnv,
        GEOCHAT_SKILLS_DIR: tempDir
      };

      const first = await listAvailableAgentSkills(customEnv);
      expect(first.find((skill) => skill.name === "cached-custom")?.description).toBe("Version one description.");

      // Second read hits cache cleanly.
      const second = await activateAgentSkill("cached-custom", customEnv);
      expect(second.markdown).toContain("Cached Custom v1");

      // Modify SKILL.md (changes size & mtime) and confirm immediate cache invalidation.
      await writeFile(
        skillFile,
        [
          "---",
          "name: cached-custom",
          "description: Version two updated description with longer text.",
          "maturity: default",
          "tags: [custom-v2]",
          "tools: [executeGeoGebraCommands]",
          "---",
          "",
          "# Cached Custom v2",
          "",
          "必须保留自由点依赖构造，并在更新后重新验证。"
        ].join("\n"),
        "utf8"
      );

      const third = await listAvailableAgentSkills(customEnv);
      expect(third.find((skill) => skill.name === "cached-custom")?.description).toBe(
        "Version two updated description with longer text."
      );
      const activatedV2 = await activateAgentSkill("cached-custom", customEnv);
      expect(activatedV2.markdown).toContain("Cached Custom v2");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("enforces bounded LRU eviction on skillSelectionCache and never caches aborted rejections", async () => {
    clearSkillSelectionCache();
    const model = makeThrowingModel();

    // Populate more than SKILL_SELECTION_CACHE_MAX_ENTRIES entries.
    const total = SKILL_SELECTION_CACHE_MAX_ENTRIES + 12;
    for (let index = 0; index < total; index += 1) {
      await selectAgentSkillsForRun({
        run: makeRun(`lru-run-${index}`, `本轮已关闭 Agent Skills。Prompt #${index}`),
        model,
        temperature: 0,
        mode: "deterministic"
      });
    }

    expect(getSkillSelectionCacheSize()).toBe(SKILL_SELECTION_CACHE_MAX_ENTRIES);
    const keys = getSkillSelectionCacheKeys();
    expect(keys.some((key) => key.startsWith("lru-run-0:"))).toBe(false);
    expect(keys.some((key) => key.startsWith(`lru-run-${total - 1}:`))).toBe(true);

    // Touch the oldest surviving key so it becomes most-recently-used and survives the next eviction.
    const oldestSurvivingIndex = total - SKILL_SELECTION_CACHE_MAX_ENTRIES;
    const hit = await selectAgentSkillsForRun({
      run: makeRun(`lru-run-${oldestSurvivingIndex}`, `本轮已关闭 Agent Skills。Prompt #${oldestSurvivingIndex}`),
      model,
      temperature: 0,
      mode: "deterministic"
    });
    expect(hit.cacheHit).toBe(true);

    await selectAgentSkillsForRun({
      run: makeRun("lru-run-extra", "本轮已关闭 Agent Skills。Extra prompt"),
      model,
      temperature: 0,
      mode: "deterministic"
    });
    expect(getSkillSelectionCacheSize()).toBe(SKILL_SELECTION_CACHE_MAX_ENTRIES);
    expect(getSkillSelectionCacheKeys().some((key) => key.startsWith(`lru-run-${oldestSurvivingIndex}:`))).toBe(true);

    // Aborted calls must not enter the cache.
    const controller = new AbortController();
    controller.abort(new DOMException("aborted", "AbortError"));
    await expect(
      selectAgentSkillsForRun({
        run: makeRun("lru-aborted", "画一个三角形外接圆。"),
        model,
        temperature: 0,
        abortSignal: controller.signal
      })
    ).rejects.toThrow();
    expect(getSkillSelectionCacheKeys().some((key) => key.startsWith("lru-aborted:"))).toBe(false);
  });

  test("fetchBoundedText rejects redirects and oversized streams without buffering full body", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/redirect") {
          return new Response(null, {
            status: 302,
            headers: { location: "/ok" }
          });
        }
        if (url.pathname === "/ok") {
          return new Response("hello bounded world", { status: 200 });
        }
        if (url.pathname === "/oversized") {
          return new Response("A".repeat(4096), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }
    });

    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;

      // Normal bounded fetch succeeds.
      expect(await fetchBoundedText(`${baseUrl}/ok`, 64)).toBe("hello bounded world");

      // Real HTTP 302 redirect is rejected via redirect: "error".
      await expect(fetchBoundedText(`${baseUrl}/redirect`, 1024)).rejects.toThrow();

      // Oversized HTTP response is rejected.
      await expect(fetchBoundedText(`${baseUrl}/oversized`, 1000)).rejects.toThrow(/exceeds 1000 bytes/);
    } finally {
      server.stop(true);
    }

    // Controlled streaming Response proves fetchBoundedText cancels early without buffering remaining chunks.
    const originalFetch = globalThis.fetch;
    let pulledChunks = 0;
    let cancelled = false;
    let observedRedirectMode: RequestRedirect | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      observedRedirectMode = init?.redirect;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulledChunks >= 100) {
            controller.close();
            return;
          }
          pulledChunks += 1;
          controller.enqueue(new Uint8Array(256).fill(65));
        },
        cancel() {
          cancelled = true;
        }
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;

    try {
      await expect(fetchBoundedText("https://skills.example/huge.md", 1000)).rejects.toThrow(/exceeds 1000 bytes/);
      expect(observedRedirectMode).toBe("error");
      // 4 chunks = 1024 bytes (> 1000); ReadableStream may pre-pull at most 1 queued chunk, never all 100.
      expect(pulledChunks).toBeLessThanOrEqual(6);
      expect(cancelled).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("ships valid core-v1 and core-v2 benchmark suites with diverse scenarios and canvas assertions", async () => {
    const v1 = JSON.parse(await readFile("benchmarks/core-v1/suite.json", "utf8")) as BenchmarkSuite;
    const v2 = JSON.parse(await readFile("benchmarks/core-v2/suite.json", "utf8")) as BenchmarkSuite;

    expect(validateBenchmarkSuite(v1).valid).toBe(true);
    expect(validateBenchmarkSuite(v2).valid).toBe(true);

    expect(v1.cases).toHaveLength(12);
    expect(v1.cases.every((c) => (c.oracle.canvasObjects?.length ?? 0) > 0)).toBe(true);

    expect(v2.cases.length).toBeGreaterThanOrEqual(20);
    expect(v2.cases.every((c) => (c.oracle.canvasObjects?.length ?? 0) > 0)).toBe(true);

    const v2Tags = new Set(v2.cases.flatMap((c) => c.publicTask.tags));
    const v2RequiredTools = new Set(v2.cases.flatMap((c) => c.oracle.requiredTools ?? []));
    expect(v2Tags.has("zh-CN")).toBe(true);
    expect(v2Tags.has("3d")).toBe(true);
    expect(v2Tags.has("animation")).toBe(true);
    expect(v2Tags.has("layout")).toBe(true);
    expect(v2Tags.has("choice")).toBe(true);
    expect(v2Tags.has("error-recovery")).toBe(true);
    expect(v2RequiredTools.has("checkLayout")).toBe(true);
    expect(v2RequiredTools.has("showChoiceAnalysis")).toBe(true);
    expect(v2RequiredTools.has("configureGeoGebraAnimation")).toBe(true);
  });
});
