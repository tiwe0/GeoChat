import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  collectStartupChunks,
  collectStaticImportGraph,
  findStaticImportCycles,
} from "../scripts/lib/renderer-chunk-graph.mjs";
import viteConfig from "../vite.react.config";

type ChunkGroup = { name: string; test: RegExp; priority: number };

/** The group Rolldown assigns a module to: the matching one with the highest priority. */
function chunkGroupFor(moduleId: string) {
  const output = viteConfig.build?.rolldownOptions?.output as { codeSplitting: { groups: ChunkGroup[] } };
  return output.codeSplitting.groups
    .filter(({ test: pattern }) => pattern.test(moduleId))
    .sort((left, right) => right.priority - left.priority)[0]?.name;
}

describe("renderer chunk safety", () => {
  test("detects circular static imports while ignoring dynamic imports", () => {
    const graph = collectStaticImportGraph([
      { name: "entry.js", source: 'import { value } from "./runtime-a.js"; import("./lazy.js");' },
      { name: "runtime-a.js", source: 'export { value } from "./runtime-b.js";' },
      { name: "runtime-b.js", source: 'import "./runtime-a.js"; export const value = 1;' },
      { name: "lazy.js", source: 'import("./entry.js");' },
    ]);

    expect(findStaticImportCycles(graph)).toEqual([["runtime-a.js", "runtime-b.js"]]);
  });

  test("reads static imports from minified output, which has no space before `from`", () => {
    const graph = collectStaticImportGraph([
      { name: "entry.js", source: 'import{i as e}from"./vendor.js";import"./styles.js";const l=()=>import("./lazy.js");' },
      { name: "vendor.js", source: 'import e,{t as n}from"./runtime.js";export*from"./styles.js";export{e as i};' },
      { name: "runtime.js", source: "export{e as default,t};" },
      { name: "styles.js", source: "" },
      { name: "lazy.js", source: "" },
    ]);

    expect(graph.get("entry.js")).toEqual(["styles.js", "vendor.js"]);
    expect(graph.get("vendor.js")).toEqual(["runtime.js", "styles.js"]);
  });

  test("collects every chunk the entry needs before it can run, but not the lazy ones", () => {
    const graph = collectStaticImportGraph([
      { name: "entry.js", source: 'import{a}from"./vendor.js";import("./panel.js");' },
      { name: "vendor.js", source: 'import"./runtime.js";' },
      { name: "runtime.js", source: "" },
      { name: "panel.js", source: 'import"./vendor.js";import"./markdown.js";' },
      { name: "markdown.js", source: "" },
    ]);

    expect(collectStartupChunks(graph, "entry.js")).toEqual(["entry.js", "runtime.js", "vendor.js"]);
  });

  test("does not tie startup modules to the chunks of lazily loaded libraries", () => {
    // main.tsx imports both stylesheets; the entry also needs the preload helper and the zod-validated bridge.
    expect(chunkGroupFor("/app/node_modules/katex/dist/katex.min.css")).toBeUndefined();
    expect(chunkGroupFor("/app/node_modules/streamdown/styles.css")).toBeUndefined();
    expect(chunkGroupFor("\0vite/preload-helper.js")).toBe("preload-helper");
    expect(chunkGroupFor("/app/node_modules/zod/v4/classic/schemas.js")).toBe("zod");

    expect(chunkGroupFor("/app/node_modules/katex/dist/katex.mjs")).toBe("math-rendering");
    expect(chunkGroupFor("/app/node_modules/streamdown/dist/index.js")).toBe("markdown-ui");
    expect(chunkGroupFor("C:\\app\\node_modules\\ai\\dist\\index.mjs")).toBe("ai-sdk");
  });

  test("keeps runtime families whole instead of splitting them by maxSize", () => {
    const config = readFileSync(resolve(import.meta.dir, "../vite.react.config.ts"), "utf8");

    expect(config).not.toContain("maxSize:");
    expect(config).toContain('name: "mui-runtime"');
    expect(config).toContain('name: "markdown-core"');
    expect(config).toContain('name: "markdown-ui"');
    expect(config).toContain('name: "math-rendering"');
  });
});
