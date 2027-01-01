# Contributing to GeoChat Desktop

Thank you for contributing to GeoChat Desktop. This guide covers local development setup, quality checks, subprojects, and repository guardrails.

## Prerequisites

- **Bun**: the version pinned by `packageManager` in `package.json`
- **Rust toolchain**: `1.96.0` with `rustfmt` and `clippy` components:
  ```sh
  rustup component add rustfmt clippy
  ```
- **Node.js**: `>= 24` (required for `plugins/deepseek-harness` and Node helper scripts)
- **Platform system libraries**:
  - **macOS**: Xcode Command Line Tools (`xcode-select --install`)
  - **Windows**: Visual Studio Build Tools (Desktop development with C++ workload) and Microsoft Edge WebView2 Runtime
  - **Linux (Ubuntu/Debian)**:
    ```sh
    sudo apt-get update
    sudo apt-get install -y \
      libwebkit2gtk-4.1-dev \
      libappindicator3-dev \
      librsvg2-dev \
      patchelf
    ```

## Repository Layout

- `src-tauri/` — Tauri 2 Rust native shell (commands, credentials, sidecar supervision, app-bundle updater)
- `src/renderer-react/` — React 19 + Vite desktop frontend
- `backend/` — Local Bun HTTP/SSE backend, SQLite/Drizzle persistence, and agent runtime
- `packages/app/` & `packages/geogebra-runtime/` — Shared workspace packages (`@geochat-ai/app`, `@geochat-ai/geogebra-runtime`)
- `tools/desktop-debug-mcp/` — Local read-only SQLite + renderer-action MCP debugging server
- `plugins/deepseek-harness/` — Native GeoGebra plugin for DeepSeek Harness (`dsh-geochat-plugin`)
- `website/` — Standalone prerendered bilingual marketing site
- `docs/` — Architecture, design and release notes ([index](docs/README.md))
- `vendor/geogebra/` — Vendored custom GeoGebra build

> [!IMPORTANT]
> **`vendor/geogebra/` is a custom patched build and must not be overwritten** with an unmodified upstream GeoGebra distribution. It includes desktop-specific patches (such as WebView storage/cookie isolation verified by `tests/static-quality-gates.test.ts`).

## Local Development

Install dependencies from the frozen lockfile:

```sh
bun install --frozen-lockfile
```

Start the desktop app in development mode (isolated under bundle identifier `ai.geochat.desktop.dev` so your production profile is untouched):

```sh
bun run dev
```

To run the backend standalone with watch reload (local auth disabled for dev):

```sh
bun run backend:dev
```

## Quality Gates & Testing

Run the TypeScript formatting, lint, unused-symbol, dependency, and type checks:

```sh
bun run quality:check
```

Run the Bun test suite, or one file while you iterate:

```sh
bun test
bun test tests/react-geogebra-layout.test.ts
```

Run the Rust formatting, lint, and test checks (run `bun run tauri:prepare` first on a clean checkout because `src-tauri/build.rs` validates bundled resource paths):

```sh
cargo fmt --manifest-path src-tauri/Cargo.toml --check
bun run tauri:prepare
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

## Subprojects

### DeepSeek Harness Plugin (`plugins/deepseek-harness`)

The plugin has its own npm lockfile and runs on Node.js 24:

```sh
cd plugins/deepseek-harness
npm ci
npm run check
```

`npm run check` runs Biome checks, TypeScript typechecks (server + client), bundling, and the plugin test suite.

### Marketing Website (`website/`)

The marketing site is an independent Vite + React prerendered project:

```sh
cd website
bun install --frozen-lockfile
bun run typecheck
bun run check:contrast
bun run build
```

Use `bun run dev` inside `website/` for local iteration.

## Security & PR Hygiene

- Never commit API keys, signing certificates, keychains, or personal user-data SQLite files.
- Report vulnerabilities privately, as described in the [security policy](.github/SECURITY.md).
- Keep changes focused, verify with `bun run quality:check`, `bun test`, and relevant Rust/subproject checks before opening a pull request.
- Branch from `master` and open the pull request against it.
- Write commit subjects as [Conventional Commits](https://www.conventionalcommits.org/), like the existing history: `fix(ci): …`, `feat(skills): …`.
