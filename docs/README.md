# Documentation

New here? The README ([English](../README.en.md), [中文](../README.md)) covers using GeoChat, and [CONTRIBUTING](../CONTRIBUTING.md) covers building it.
The documents below explain how the parts work and why. Those marked 中文 are written in Chinese.

## Product and design

| Document | What it covers |
| --- | --- |
| [Product](../PRODUCT.md) | Who GeoChat is for and the principles behind it |
| [Design](../DESIGN.md) | Visual and interaction rules for the desktop app |
| [Problem bank UI](problem-bank-ui-interaction-plan.md) 中文 | Screens, states and navigation of the problem bank |

## Architecture

| Document | What it covers |
| --- | --- |
| [Desktop shell](tauri2-shell-migration-plan.md) | What the Tauri shell owns, app-bundle updates and core commands |
| [GeoGebra runtime](geogebra-applet.md) | The vendored applet and how its assets are served |
| [AI SDK boundary](ai-sdk-native-migration.md) | What the AI SDK handles and what GeoChat keeps for itself |
| [Agent constraints](agent-constraint-taxonomy.md) | Whether an agent rule is global, belongs to a skill or is only visual |
| [Advanced drawing commands](advanced-drawing-command-semantics.md) | The contract every drawing macro has to meet |
| [GeoGebra skill research](geogebra-skill-research.md) | Sources and decisions behind the skill catalogue |
| [Agent library inventory](agent-development-stack.md) | Libraries considered for the agent runtime |
| [Problem bank cache](problem-bank-versioned-cache-design.md) 中文 | Versioned downloads, verification and offline use |
| [Shared contracts](../packages/app/README.md) | What `@geochat-ai/app` exports and who may import it |
| [Dependency classification](dependency-classification.md) | Why the root `dependencies` section is empty |

## Testing and release

| Document | What it covers |
| --- | --- |
| [Benchmark suite](v0.5.7-stability-benchmark.md) 中文 | Scoring rules and how to run the benchmark on the real app |
| [Desktop debug MCP](../tools/desktop-debug-mcp/README.md) | Inspecting and driving a running desktop app over MCP |
| [macOS signing](macos-signing.md) | Developer ID signing and notarization in CI |
| [Release boundaries](release-boundaries.md) | What release checks prove; the release workflow adds it to the notes |

## Subprojects

- [DeepSeek Harness plugin](../plugins/deepseek-harness/README.md) 中文
- [Marketing website](../website/README.md)

## Archive

[`archive/`](archive/) keeps finished plans and dated reports. They record why things were built the way they were and
are not updated, so check them against the code before relying on them.
