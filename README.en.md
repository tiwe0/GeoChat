<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" width="112" alt="GeoChat logo">
</p>

<h1 align="center">GeoChat Desktop</h1>

<p align="center">
  AI conversation, drawing, and explanation—directly on the GeoGebra canvas.
</p>

<p align="center">
  <a href="README.md">简体中文</a>
  ·
  <a href="https://chat-with-geogebra.com/en">Website</a>
  ·
  <a href="https://chat-with-geogebra.com/en/download">Download</a>
  ·
  <a href="docs/README.md">Docs</a>
  ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <a href="https://github.com/tiwe0/GeoChat/actions/workflows/tauri-package.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/tiwe0/GeoChat/tauri-package.yml?branch=master&label=CI"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/tiwe0/GeoChat"></a>
  <img alt="macOS" src="https://img.shields.io/badge/macOS-supported-black">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-supported-0078D4">
  <a href="https://github.com/tiwe0/GeoChat/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/tiwe0/GeoChat?style=social"></a>
</p>

<div align="center">

`v0.8.0` · Multimodal canvas visual verification, construction timeline playback, dual-mode canvas controls & full-stack upgrades

</div>

<p align="center">
  <img src="docs/media/readme/demo-en.webp" width="860" alt="Demo: asked to draw a tetrahedron and its circumscribed sphere, GeoChat builds both on the 3D canvas. Dragging a vertex moves the sphere with it, and the solution steps appear beside the figure">
</p>

<p align="center">
  <sub>“Draw a triangular pyramid (tetrahedron) and then draw its circumscribed sphere.” Recorded with an earlier version and shortened, <a href="https://chat-with-geogebra.com/media/demo-en.mp4">watch the full video</a>.</sub>
</p>

## Meet GeoChat

GeoChat is an AI GeoGebra assistant for learning, teaching, and exploring mathematics.

Describe a problem, a figure, or a construction goal. GeoChat understands the current canvas,
builds and verifies the construction, and presents the important relationships and solution steps
next to the geometry itself. Conversation becomes part of the canvas instead of a separate window.

Latest update: the GeoChat canvas now also runs inside DeepSeek Harness. See the
[DeepSeek Harness plugin](#deepseek-harness-plugin).

## Highlights

- **Ask the canvas directly.** GeoChat reads the current construction and the selected objects. Ask it to
  move a line through point A or explain why an intersection exists without describing the scene again.
- **Draw in 2D and 3D with natural language.** From functions and plane geometry to solid geometry,
  GeoChat plans the construction, operates GeoGebra, checks the result, and explains what happened.
- **See progress without raw logs.** Compact process cards show whether GeoChat is reading the canvas,
  constructing objects, or verifying the result.
- **Read answers designed for teaching.** Solution steps, teaching hints, animation guides, and choice
  analysis appear as cards, with formulas rendered in LaTeX.
- **Explore the built-in problem library.** Browse problems and solutions without leaving the canvas,
  download collections only when needed, and start a conversation from any problem.
- **Match mathematical skills automatically.** GeoChat selects relevant mathematics and GeoGebra skills
  for each problem. You choose which skills are enabled and which visualization style you prefer.
- **Choose your model.** Use DeepSeek, OpenAI, Anthropic Claude, Google Gemini, OpenRouter, or Qwen, or
  add your own service through an OpenAI-compatible, Anthropic, or Google protocol.
- **Work in Chinese or English.** Switch the interface language at any time.

## Two ways to work

| Fusion Mode | Window Mode |
| --- | --- |
| <img src="docs/media/readme/fusion-mode.webp" alt="Fusion Mode, shown in Chinese: conversation, tool progress, and the composer sit directly on the GeoGebra canvas"> | <img src="docs/media/readme/window-mode-en.webp" alt="Window Mode: the conversation stays in a chat window on the right of the canvas"> |
| Summon the composer anywhere on the canvas. Each answer stays near its construction while older turns fade. | A familiar chat layout. Switching keeps the current conversation, canvas, and open workspace features. |

Using Fusion Mode:

1. Press `⌘K` on macOS or `Ctrl+K` on Windows to summon the composer near your latest position.
2. Enter a problem, construction request, or question about the current figure.
3. Drag the composer, or use the positioning button to place the next turn where it belongs.
4. Collapse, pin, dismiss, or continue a response from its original location.

The top toolbar keeps full conversation history, the blackboard, problem library, language settings,
and preferences close at hand. Window Mode is always one click away.

## Built for these workflows

| Scenario | What GeoChat helps you do |
| --- | --- |
| Learning mathematics | Turn abstract problems into visual, interactive explanations. |
| Teaching | Create constructions, animations, and structured explanations quickly. |
| Exploring geometry | Change conditions, move objects, compare constructions, and observe results. |
| Solving problems | Start from the library or your own question, then derive and verify visually. |
| Using GeoGebra | Access everyday and advanced capabilities through natural language. |

## Download and get started

| Platform | Installer |
| --- | --- |
| macOS (Apple silicon) | `.dmg` |
| Windows (x64) | `-setup.exe` or `.msi` |

1. Get the installer from the [download page](https://chat-with-geogebra.com/en/download) and install it.
2. Add the API key for your preferred model provider in Settings.
3. Return to the canvas and enter a problem or construction request.

Earlier versions and previews are on [GitHub Releases](https://github.com/tiwe0/GeoChat/releases). Tags that start
with `v` are the desktop app, and tags that start with `dsh-plugin-` are the DeepSeek Harness plugin.

GeoChat uses a bring-your-own-key model. Model usage is billed by the provider you choose according
to that provider's pricing.

### Local first

The core desktop experience does not require an online GeoChat account. Model credentials,
conversation history, problem-library cache, and preferences are managed on your device. Data is sent
to an external service only when you request a model response or intentionally load online content.

## DeepSeek Harness plugin

Use the GeoChat canvas directly inside DeepSeek Harness. The agent opens a native GeoGebra canvas
in the right sidebar to build constructions, run animations, and inspect objects. The plugin bundles
55 mathematical skills and offline canvas assets; the GeoChat desktop app is not required.

<img src="docs/media/readme/dsh-plugin.webp" alt="GeoChat DeepSeek Harness plugin: conversation-based solar-system verification beside a native GeoGebra canvas showing planets and orbits">

The plugin provides scene and style readback, text font sizing, current-frame text-box overlap and
overflow checks, and multi-frame captures. Reports explicitly identify unmeasured content;
numerical checks and sparse screenshots do not establish complete visual correctness.

See the [plugin documentation](plugins/deepseek-harness/README.md) (in Chinese) for installation,
compatible versions, and limitations.

## Run from source

Install Bun, Rust, and your platform's system libraries as described in
[CONTRIBUTING](CONTRIBUTING.md#prerequisites), then:

```sh
git clone https://github.com/tiwe0/GeoChat.git
cd GeoChat
bun install --frozen-lockfile
bun run dev
```

Development mode keeps its data in a separate directory, so an installed copy of GeoChat is not affected.

## Architecture

```mermaid
flowchart LR
  model["Your model<br/>provider"]
  subgraph shell["Tauri shell (Rust): windows, credentials, updates"]
    backend["Bun backend<br/>runs the agent"]
    renderer["React interface<br/>GeoGebra canvas"]
    database[("SQLite")]
  end

  model <-->|requests and tool calls| backend
  backend <-->|local HTTP / SSE| renderer
  backend <-->|chats and agent runs| database
```

When the model asks for a drawing, the interface runs it on the GeoGebra canvas and the result goes back
through the backend for the model to check. The [documentation index](docs/README.md) explains each part.

## Contributing

[Issues](https://github.com/tiwe0/GeoChat/issues/new/choose) and pull requests are welcome. Please read
[CONTRIBUTING](CONTRIBUTING.md) first, and never include API keys or other sensitive information in issues,
logs, or screenshots.

Thank you to everyone who has contributed:

<a href="https://github.com/tiwe0/GeoChat/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=tiwe0/GeoChat" alt="GeoChat contributors">
</a>

## License and acknowledgements

GeoChat-owned source code and documentation are available under the
[Apache License 2.0](LICENSE). Third-party components remain under their respective licenses; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for details.

Thank you to GeoGebra for its powerful mathematics platform, and to every contributor, tester, and supporter.

## Star History

If GeoChat is useful to you, consider giving the project a Star.

[![Star History Chart](https://api.star-history.com/chart?repos=tiwe0/GeoChat&type=date&legend=top-left&sealed_token=oLgvpSYDuR0sPwlHMJv5pUNWFalPacI6ExWrttKg2zYQ9hin9c-CxY9b18RI0rfy97R4_bA4Z56afgMTJ9_-k_p_MoBqB6A3-mU4YUchikyRgRfD7JJO4mX6tqwCINW-sm4HPupk3C0Ku5H0vRNrOhbombQb7PDykT-gzkXxFPKRf6zBljrBAfOEEL3V)](https://www.star-history.com/?type=date&repos=tiwe0%2FGeoChat)
