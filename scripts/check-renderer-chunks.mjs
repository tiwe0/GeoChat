import { readFile, readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { collectStartupChunks, collectStaticImportGraph, findStaticImportCycles } from "./lib/renderer-chunk-graph.mjs";

const rendererDirectory = resolve(import.meta.dirname, "../dist/renderer");
const assetsDirectory = resolve(rendererDirectory, "assets");
const maximumChunkBytes = 500_000;
// The assistant panel and its Markdown, KaTeX and AI SDK chunks load on demand. A single static import is enough to
// pull them back into startup without any error, so the total the entry needs is budgeted too.
const maximumStartupBytes = 1_300_000;

const chunks = await Promise.all(
  (await readdir(assetsDirectory))
    .filter((name) => name.endsWith(".js"))
    .map(async (name) => ({
      name,
      size: (await stat(resolve(assetsDirectory, name))).size,
      source: await readFile(resolve(assetsDirectory, name), "utf8"),
    })),
);

const oversizedChunks = chunks.filter(({ size }) => size > maximumChunkBytes);
if (oversizedChunks.length > 0) {
  const details = oversizedChunks
    .sort((left, right) => right.size - left.size)
    .map(({ name, size }) => `${name}: ${(size / 1_000).toFixed(2)} kB`)
    .join("\n");
  throw new Error(`Renderer chunks exceed the 500 kB budget:\n${details}`);
}

const importGraph = collectStaticImportGraph(chunks);
const importCycles = findStaticImportCycles(importGraph);
if (importCycles.length > 0) {
  const details = importCycles.map((cycle) => cycle.join(" -> ")).join("\n");
  throw new Error(`Renderer chunks contain circular static imports:\n${details}`);
}

const indexHtml = await readFile(resolve(rendererDirectory, "index.html"), "utf8");
const entryChunk = indexHtml.match(/<script\b[^>]*\bsrc="\.\/assets\/([^"]+\.js)"/)?.[1];
if (!entryChunk) throw new Error("dist/renderer/index.html does not reference an entry chunk.");

chunks.sort((left, right) => right.size - left.size);
const startupChunkNames = new Set(collectStartupChunks(importGraph, entryChunk));
const startupChunks = chunks.filter(({ name }) => startupChunkNames.has(name));
const startupBytes = startupChunks.reduce((total, { size }) => total + size, 0);
if (startupBytes > maximumStartupBytes) {
  const details = startupChunks.map(({ name, size }) => `${name}: ${(size / 1_000).toFixed(2)} kB`).join("\n");
  throw new Error(
    `Startup loads ${(startupBytes / 1_000).toFixed(2)} kB of JavaScript, over the ${maximumStartupBytes / 1_000} kB budget:\n${details}`,
  );
}

const largestChunk = chunks[0];
if (largestChunk) {
  console.log(
    `Renderer chunk safety passed: startup loads ${(startupBytes / 1_000).toFixed(2)} kB, ${largestChunk.name} is the largest chunk at ${(largestChunk.size / 1_000).toFixed(2)} kB, and there are no circular static imports.`,
  );
}
