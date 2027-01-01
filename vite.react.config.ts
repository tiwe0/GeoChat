import { createRequire } from "node:module";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const require = createRequire(import.meta.url);
const packageJson = require("./package.json") as { version: string };

/**
 * Build config for the desktop React renderer.
 *
 * No GeoGebra asset proxy: the desktop app serves the vendored GeoGebra applet
 * from the local backend out of vendor/geogebra.
 */
export default defineConfig({
  root: resolve(import.meta.dirname, "src/renderer-react"),
  publicDir: resolve(import.meta.dirname, "public"),
  base: "./",
  define: {
    "import.meta.env.VITE_GEOCHAT_APP_VERSION": JSON.stringify(packageJson.version),
  },
  resolve: {
    dedupe: ["katex"],
  },
  server: {
    host: "127.0.0.1",
    port: 1421,
    strictPort: true,
    // Under WSL on a Windows-mounted drive (`/mnt/*`), native inotify events
    // do not reliably cross the host boundary, so enable modest polling only
    // in WSL environments without burning CPU on native macOS/Linux.
    ...(process.env.WSL_DISTRO_NAME
      ? {
          watch: {
            usePolling: true,
            interval: 200,
          },
        }
      : {}),
  },
  // The bridge reaches @tauri-apps/api only through dynamic imports, so Vite
  // does not see it during initial dependency scanning and answers the first
  // request with 504 Outdated Optimize Dep. Declaring it up front avoids the
  // re-optimize round trip.
  optimizeDeps: {
    include: ["@tauri-apps/api/core", "@tauri-apps/api/event", "@tauri-apps/api/window"],
  },
  plugins: [react()],
  build: {
    outDir: resolve(import.meta.dirname, "dist/renderer"),
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          // A group also captures the dependencies of its modules, and whatever the entry needs from a group makes the
          // whole chunk load at startup. Keep modules the entry uses out of the chunks that only the lazily loaded
          // assistant panel needs: `renderer:chunks:check` fails the build when startup outgrows its budget.
          groups: [
            {
              // Backs every dynamic import(), including the one in the entry.
              name: "preload-helper",
              test: /vite[\\/]preload-helper/,
              priority: 60,
            },
            {
              name: "react-runtime",
              test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
              priority: 50,
            },
            {
              name: "mui-runtime",
              test: /node_modules[\\/](?:@mui|@emotion)[\\/]/,
              priority: 40,
            },
            {
              // Scripts only: main.tsx imports streamdown/styles.css.
              name: "markdown-ui",
              test: /node_modules[\\/](?:streamdown|@streamdown|react-markdown|remark|rehype|unified|remend|marked)[\\/].*\.[cm]?js$/,
              priority: 35,
            },
            {
              // Scripts only: main.tsx imports katex.min.css.
              name: "math-rendering",
              test: /node_modules[\\/]katex[\\/].*\.[cm]?js$/,
              priority: 37,
            },
            {
              name: "markdown-core",
              test: /node_modules[\\/](?:hast-util|mdast-util|micromark|parse5|vfile|unist-util|property-information|entities|hastscript|style-to-js|style-to-object|inline-style-parser|decode-named-character-reference|character-entities|web-namespaces|comma-separated-tokens|space-separated-tokens|html-void-elements|trim-lines|trough|bail|extend|is-plain-obj|zwitch|ccount|longest-streak|markdown-table|get-east-asian-width|@ungap)[\\/]/,
              priority: 36,
            },
            {
              // The desktop bridge validates native payloads with zod before the first render.
              name: "zod",
              test: /node_modules[\\/]zod[\\/]/,
              priority: 30,
            },
            {
              name: "ai-sdk",
              test: /node_modules[\\/](?:ai|@ai-sdk)[\\/]/,
              priority: 25,
            },
            {
              name: "assistant-ui",
              test: /node_modules[\\/]@assistant-ui[\\/]/,
              priority: 24,
            },
            {
              name: "ui-utilities",
              test: /node_modules[\\/](?:react-i18next|i18next|react-joyride|@floating-ui|@gilbarbara|scroll|scrollparent|use-sync-external-store|@fastify)[\\/]/,
              priority: 15,
            },
            {
              name: "motion",
              test: /node_modules[\\/](?:motion|motion-dom|framer-motion)[\\/]/,
              priority: 20,
            },
          ],
        },
      },
    },
  },
});
