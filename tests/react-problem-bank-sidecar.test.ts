import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ProblemSetSummary } from "@geochat-ai/app";
import {
  appendProblemPage,
  catalogToProblemSets,
  filterProblemSets,
  normalizeProblemMarkdown,
  problemComposerText,
  shouldPredictivelyPrefetch,
} from "../src/renderer-react/src/components/ProblemBankSidecar";

const sets: ProblemSetSummary[] = [
  {
    id: "geometry",
    slug: "geometry-local",
    title: "几何构造精选",
    description: "本地几何题",
    kind: "curated",
    problemCount: 24,
    source: "local",
  },
  {
    id: "cloud-algebra",
    slug: "cloud-algebra",
    title: "Cloud Algebra",
    description: "Remote exercises",
    kind: "imported",
    problemCount: 120,
    source: "cloud",
  },
];

describe("problem-bank sidecar", () => {
  test("filters title, description, and slug without changing the original order", () => {
    expect(filterProblemSets(sets, "几何")).toEqual([sets[0]]);
    expect(filterProblemSets(sets, "REMOTE")).toEqual([sets[1]]);
    expect(filterProblemSets(sets, "cloud-algebra")).toEqual([sets[1]]);
    expect(filterProblemSets(sets, "   ")).toEqual(sets);
  });

  test("is wired as an animated, retractable companion card", () => {
    const workspaceSource = readFileSync(
      new URL("../src/renderer-react/src/features/assistant-workspace/AssistantWorkspace.tsx", import.meta.url),
      "utf8",
    );
    const surfaceSource = readFileSync(
      new URL("../src/renderer-react/src/features/assistant-workspace/AssistantWindowSurface.tsx", import.meta.url),
      "utf8",
    );
    const panelStateSource = readFileSync(
      new URL("../src/renderer-react/src/features/assistant-workspace/useProblemBankPanel.ts", import.meta.url),
      "utf8",
    );
    const windowChromeSource = readFileSync(
      new URL("../src/renderer-react/src/features/assistant-workspace/AssistantWindowChrome.tsx", import.meta.url),
      "utf8",
    );
    const sidecarSource = readFileSync(
      new URL("../src/renderer-react/src/components/ProblemBankSidecar.tsx", import.meta.url),
      "utf8",
    );
    const storeSource = readFileSync(
      new URL("../src/renderer-react/src/features/problem-bank/problemBankStore.ts", import.meta.url),
      "utf8",
    );
    const catalogSource = readFileSync(
      new URL("../src/renderer-react/src/features/problem-bank/ProblemBankCatalog.tsx", import.meta.url),
      "utf8",
    );
    const resultListSource = readFileSync(
      new URL("../src/renderer-react/src/features/problem-bank/ProblemResultList.tsx", import.meta.url),
      "utf8",
    );
    const detailSource = readFileSync(
      new URL("../src/renderer-react/src/features/problem-bank/ProblemDetail.tsx", import.meta.url),
      "utf8",
    );
    expect(surfaceSource).toContain("<LibraryBigIcon");
    expect(surfaceSource).toContain('aria-expanded={props.problemBankOpen}');
    expect(sidecarSource).toContain('id="copilot-problem-bank-sidecar"');
    expect(surfaceSource).toContain("<AnimatePresence");
    expect(surfaceSource).toContain('height: "100%"');
    expect(surfaceSource).toContain("<ProblemBankSidecar");
    expect(surfaceSource).toContain("onClose={props.problemBank.close}");
    expect(surfaceSource).toContain("onUseProblem={props.problemBank.useProblem}");
    expect(surfaceSource).toContain("onHandoffProblem={props.problemBank.handoffProblem}");
    expect(windowChromeSource).toContain("onPointerDown={props.panelWindow.startDragging}");
    expect(workspaceSource).toContain("onHeaderPointerMove={movePanel}");
    expect(windowChromeSource).toContain("onPointerMove={props.onHeaderPointerMove}");
    expect(panelStateSource).toContain("restorePositionRef.current = null;");
    expect(panelStateSource).toContain("resolvePanelWindowHost(panel)");
    expect(panelStateSource).not.toContain("const host = panel?.parentElement;");
    expect(storeSource).toContain("loadProblemBankPage");
    expect(sidecarSource).toContain("onScroll={handleBodyScroll}");
    expect(sidecarSource).toContain("syncProblemBankMetadata");
    expect(detailSource).toContain("<ProblemMarkdown>");
    expect(detailSource).toContain("plugins={STREAMDOWN_PLUGINS}");
    expect(storeSource).toContain("loadProblemDetail");
    expect(detailSource).toContain('loading="lazy"');
    expect(detailSource).toContain('className="problem-bank-detail-image-fallback"');
    expect(sidecarSource).toContain('select\n                variant="standard"');
    expect(sidecarSource).toContain("<ProblemDetail");
    expect(sidecarSource).toContain('<AnimatePresence initial={false} mode="wait">');
    expect(resultListSource).toContain("<ProblemIndexSkeleton />");
    expect(detailSource).toContain("<ProblemDetailSkeleton />");
    expect(resultListSource).toContain("onPointerEnter={() => onPrefetchProblem(problem)}");
    expect(storeSource).toContain("problemBankSession.pageResults");
    expect(storeSource).toContain("problemBankSession.detailResults");
    expect(storeSource).toContain("export async function preloadProblemBankSidecar");
    expect(panelStateSource).toContain("void preloadProblemBankSidecar()");
    expect(detailSource).toContain('t("problemBank.sendToChat")');
    expect(detailSource).toContain('t("problemBank.analyzeOnCanvas")');
    expect(catalogSource).not.toContain('set.source === "cloud" ? () =>');
    expect(workspaceSource).toContain("fusionController.summonAt(fusionController.composerPoint)");
    expect(panelStateSource).toContain("restoreComposerFocusRef.current = true");
    expect(sidecarSource).not.toContain('t("problemBank.cloudLazyDescription")');
  });

  test("avoids predictive downloads on constrained or offline connections", () => {
    expect(shouldPredictivelyPrefetch(undefined, true)).toBe(true);
    expect(shouldPredictivelyPrefetch({ effectiveType: "4g" }, true)).toBe(true);
    expect(shouldPredictivelyPrefetch({ saveData: true }, true)).toBe(false);
    expect(shouldPredictivelyPrefetch({ effectiveType: "2g" }, true)).toBe(false);
    expect(shouldPredictivelyPrefetch({ effectiveType: "slow-2g" }, true)).toBe(false);
    expect(shouldPredictivelyPrefetch({ effectiveType: "4g" }, false)).toBe(false);
  });

  test("maps the lightweight cloud catalog without eagerly loading problem pages", () => {
    const mapped = catalogToProblemSets({
      releaseId: "r1",
      channel: "internal",
      cloudBaseUrl: "https://problem-bank.example.com",
      banks: [{
        bankId: "geometry",
        bankSlug: "geometry",
        title: "Geometry",
        description: null,
        kind: "dataset",
        problemCount: 400,
        datasetId: "example/geometry",
        reusePolicy: "allowed",
      }],
    });
    expect(mapped).toHaveLength(1);
    expect(mapped[0]).toMatchObject({
      id: "cloud:r1:geometry",
      source: "cloud",
      problemCount: 400,
      bankSlug: "geometry",
    });
  });

  test("appends waterfall pages while de-duplicating retried rows", () => {
    const existing = [{ id: "p1", promptPreview: "one" }];
    const next = appendProblemPage(existing, {
      releaseId: "r1",
      bankSlug: "geometry",
      cursor: "1",
      nextCursor: null,
      items: [
        { id: "p1", promptPreview: "duplicate" },
        { id: "p2", promptPreview: "two" },
      ],
    });
    expect(next.map((item) => item.id)).toEqual(["p1", "p2"]);
  });

  test("repairs common dataset math artifacts and preserves problem line breaks", () => {
    expect(normalizeProblemMarkdown(
      "2. $2 \\vec{a}+\\vec{b}=， 3,18 ＼mathrm{~, ~ 则 ~} \\vec{a}$\nA. $1$\nB. $2$",
    )).toBe(
      "2. $2 \\vec{a}+\\vec{b}=(3,18)\\text{，则 } \\vec{a}$  \nA. $1$  \nB. $2$",
    );
    expect(normalizeProblemMarkdown("\\textbf{Solution:} result\\\\\nnext"))
      .toBe("**Solution:** result  \nnext");
    expect(normalizeProblemMarkdown("$A=\\{x|| x \\mid \\leqslant 2\\}$"))
      .toBe("$A=\\{x \\mid |x| \\leqslant 2\\}$");
  });

  test("keeps the problem view stable while cached content replaces its loader", () => {
    const sidecarSource = readFileSync(
      new URL("../src/renderer-react/src/components/ProblemBankSidecar.tsx", import.meta.url),
      "utf8",
    );
    const styles = readFileSync(
      new URL("../src/renderer-react/src/styles.css", import.meta.url),
      "utf8",
    );
    expect(sidecarSource).toContain('`bank:${selectedBank.id}`');
    expect(sidecarSource).not.toContain('problems.length === 0 ? pageState : "ready"');
    expect(styles).toContain(".problem-bank-sidecar-body,");
    expect(styles).toContain("overflow-x: hidden;");
    expect(styles).not.toContain(".problem-bank-problem-markdown .katex-display {\n  margin: .65em 0;\n  overflow-x: auto;");
  });

  test("prepares a complete problem prompt for the composer with sensible fallbacks", () => {
    expect(problemComposerText("  $x=1$  ", "preview", "fallback")).toBe("$x=1$");
    expect(problemComposerText("", "  preview  ", "fallback")).toBe("preview");
    expect(problemComposerText(null, null, "  fallback  ")).toBe("fallback");
  });
});
