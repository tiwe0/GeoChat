<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" width="112" alt="GeoChat 图标">
</p>

<h1 align="center">GeoChat Desktop</h1>

<p align="center">
  让 AI 对话真正融入 GeoGebra 画板。随处唤起、就地作图、空间化讲解。
</p>

<p align="center">
  <a href="README.en.md">English</a>
  ·
  <a href="https://chat-with-geogebra.com">官方网站</a>
  ·
  <a href="https://chat-with-geogebra.com/download">下载</a>
  ·
  <a href="docs/README.md">文档</a>
  ·
  <a href="CONTRIBUTING.md">参与贡献</a>
</p>

<p align="center">
  <a href="https://github.com/tiwe0/GeoChat/actions/workflows/tauri-package.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/tiwe0/GeoChat/tauri-package.yml?branch=master&label=CI"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/tiwe0/GeoChat"></a>
  <img alt="macOS" src="https://img.shields.io/badge/macOS-supported-black">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-supported-0078D4">
  <a href="https://github.com/tiwe0/GeoChat/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/tiwe0/GeoChat?style=social"></a>
</p>

<div align="center">

`v0.8.0` · 桌面端多模态视觉自纠、时间轴作图回放、双模式画布菜单与全栈安全性能升级

</div>

<p align="center">
  <img src="docs/media/readme/demo-zh.webp" width="860" alt="演示：输入“绘制正方体展开的动画”后，GeoChat 在三维画板上构造出可以反复折叠和展开的正方体，右侧列出每一步作图过程">
</p>

<p align="center">
  <sub>输入“绘制正方体展开的动画”，得到一个可以播放的构造。画面录制于早期版本，<a href="https://chat-with-geogebra.com/media/demo-zh.mp4">观看完整视频</a>。</sub>
</p>

## 认识 GeoChat

GeoChat 是一款面向数学学习、教学与探索的 AI GeoGebra 助手。

你只需要描述题目、图形或作图意图，GeoChat 就会理解当前画板，完成构造、验证结果，并把关键关系和解题过程展示在图形附近。对话不再与画板分离，而是成为画板的一部分。

最近更新：GeoChat 画布现在也可以直接在 DeepSeek Harness 中使用，见 [DeepSeek Harness 插件](#deepseek-harness-插件)。

## 产品亮点

- **对着画板直接提问**：GeoChat 能读取当前画板和选中的对象。直接说“让这条线经过 A 点”或“解释这个交点为什么存在”，不必重新描述整个场景。
- **用自然语言完成 2D 与 3D 作图**：从函数、平面几何到空间几何，GeoChat 会组织作图步骤、调用 GeoGebra、检查结果，再给出说明。
- **看得见的工具过程**：过程卡片会显示 GeoChat 正在读取画板、执行构造还是检查结果，不必面对大段原始日志。
- **面向讲解的答案**：解题步骤、教学提示、动画操作说明和选项分析用卡片展示，公式支持 LaTeX 排版。
- **内置题库**：不离开画板就能浏览题目与解析，内容按需下载，每道题都可以作为新的对话起点。
- **数学技能自动匹配**：根据题目选择相关的数学与 GeoGebra 技能，也可以在设置中决定启用哪些技能以及偏好的可视化风格。
- **自选模型**：支持 DeepSeek、OpenAI、Anthropic Claude、Google Gemini、OpenRouter 和通义千问，也可以添加兼容 OpenAI、Anthropic 或 Google 协议的自定义服务。
- **中英文界面**：使用过程中可以随时切换。

## 两种界面模式

| 融合模式 | 窗口模式 |
| --- | --- |
| <img src="docs/media/readme/fusion-mode.webp" alt="融合模式：对话、工具过程和输入框直接分布在 GeoGebra 画板上"> | <img src="docs/media/readme/window-mode-zh.webp" alt="窗口模式：对话集中在画板右侧的聊天窗口中"> |
| 输入框可以在画板任意位置唤起，回答围绕对应的作图位置展开，较早的消息逐渐淡出。 | 保留传统聊天布局。切换时，当前对话、画板状态和正在使用的功能都会保留。 |

融合模式的基本操作：

1. 按 `⌘K`（macOS）或 `Ctrl+K`（Windows）在最近使用的位置唤起输入框。
2. 直接输入题目、作图要求或针对当前图形的问题。
3. 拖动输入框，或使用顶栏定位按钮，把下一轮对话放到合适位置。
4. 在回答卡片上收起、固定、关闭，或者从原位置继续追问。

顶栏可以随时打开完整对话、历史记录、黑板、题库和设置，也可以一键切换到窗口模式。

## 适合这些场景

| 场景 | GeoChat 可以做什么 |
| --- | --- |
| 数学学习 | 把抽象题目变成可观察、可操作的图形，并逐步解释。 |
| 课堂教学 | 快速生成构造、动画与讲解步骤，帮助展示关键关系。 |
| 几何探索 | 修改条件、移动对象、比较多种构造并观察结果变化。 |
| 题目分析 | 从题库或自定义题目出发，结合图形完成推导与验证。 |
| GeoGebra 使用 | 用自然语言调用常用和高阶功能，减少查找命令的成本。 |

## 下载与开始使用

| 平台 | 安装包 |
| --- | --- |
| macOS（Apple 芯片） | `.dmg` |
| Windows（x64） | `-setup.exe` 或 `.msi` |

1. 在[下载页面](https://chat-with-geogebra.com/download)获取安装包并完成安装。
2. 在设置中填写你所使用的模型服务 API Key。
3. 回到画板，输入题目或作图需求即可开始。

历史版本和预览版在 [GitHub Releases](https://github.com/tiwe0/GeoChat/releases)。其中以 `v` 开头的是桌面版，以 `dsh-plugin-` 开头的是 DeepSeek Harness 插件。

GeoChat 采用自带密钥模式，模型费用由所选择的模型服务商按照其规则收取。

### 本地优先

GeoChat 的核心桌面功能不要求登录在线账户。模型密钥、对话记录、题库缓存和个人设置由当前设备管理。只有在请求模型服务或主动获取在线内容时，相关数据才会发送到对应服务。

## DeepSeek Harness 插件

在 DeepSeek Harness 中直接使用 GeoChat 画布：Agent 通过原生工具打开右侧 GeoGebra 画布，完成数学构造、动画与对象检查。插件内置 55 个数学技能和离线画布资源，无需另行启动 GeoChat 桌面应用。

<img src="docs/media/readme/dsh-plugin.webp" alt="GeoChat DeepSeek Harness 插件：左侧对话验证太阳系构造，右侧原生 GeoGebra 画布展示行星与轨道">

插件支持场景与样式读回、文字字号设置、当前帧文字框重叠与越界检测，以及连续帧截图。检测会明确列出未覆盖项，不把数值检查或有限截图当作完整视觉验收。

安装方法、兼容版本和使用限制见 [DSH 插件文档](plugins/deepseek-harness/README.md)。

## 从源码运行

先按 [CONTRIBUTING](CONTRIBUTING.md#prerequisites) 安装 Bun、Rust 和所在平台的系统库，然后：

```sh
git clone https://github.com/tiwe0/GeoChat.git
cd GeoChat
bun install --frozen-lockfile
bun run dev
```

开发模式使用单独的数据目录，不会影响已经安装的 GeoChat。

## 架构

```mermaid
flowchart LR
  model["你选择的<br/>模型服务"]
  subgraph shell["Tauri 外壳（Rust）：窗口、密钥、应用更新"]
    backend["Bun 后端<br/>运行 Agent"]
    renderer["React 界面<br/>GeoGebra 画板"]
    database[("SQLite")]
  end

  model <-->|请求与工具调用| backend
  backend <-->|本机 HTTP / SSE| renderer
  backend <-->|对话与运行记录| database
```

模型发起的作图由界面直接在 GeoGebra 画板上执行，执行结果再经后端交回模型检查。各部分的设计说明见[文档索引](docs/README.md)。

## 参与贡献

欢迎提交 [issue](https://github.com/tiwe0/GeoChat/issues/new/choose) 和 pull request，开始之前请先看 [CONTRIBUTING](CONTRIBUTING.md)。请不要在 issue、日志或截图中公开 API Key 等敏感信息。

感谢每一位贡献者：

<a href="https://github.com/tiwe0/GeoChat/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=tiwe0/GeoChat" alt="GeoChat 的贡献者">
</a>

## 许可证与致谢

GeoChat 自有源代码和文档使用 [Apache License 2.0](LICENSE)。项目内包含的第三方组件遵循各自的许可证，详情见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

感谢 GeoGebra 提供强大的数学可视化能力，也感谢所有贡献者、测试者和支持者。

## Star History

如果 GeoChat 对你有帮助，欢迎给项目一个 Star。

[![Star History Chart](https://api.star-history.com/chart?repos=tiwe0/GeoChat&type=date&legend=top-left&sealed_token=oLgvpSYDuR0sPwlHMJv5pUNWFalPacI6ExWrttKg2zYQ9hin9c-CxY9b18RI0rfy97R4_bA4Z56afgMTJ9_-k_p_MoBqB6A3-mU4YUchikyRgRfD7JJO4mX6tqwCINW-sm4HPupk3C0Ku5H0vRNrOhbombQb7PDykT-gzkXxFPKRf6zBljrBAfOEEL3V)](https://www.star-history.com/?type=date&repos=tiwe0%2FGeoChat)
