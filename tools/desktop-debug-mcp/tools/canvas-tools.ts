import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { clampLimit } from "../config";
import { toolResult } from "../result";
import { databaseFileInfo } from "../sqlite";
import { idSchema, limitSchema, type RegisterOptions, safetySummary } from "./shared";

export function registerCanvasTools(server: McpServer, { config, actions }: RegisterOptions) {
  const queueGeoGebraTool = (toolName: string, args: Record<string, unknown>) => {
    const action = actions.enqueue({ type: "execute_geogebra_tool", toolName, args });
    return toolResult({
      ok: true,
      queued: true,
      action,
      note: `The Tauri renderer executes ${toolName} directly through the GeoGebra applet. Poll list_desktop_debug_actions for the result.`,
    });
  };

  server.registerTool(
    "get_desktop_runtime_diagnostics",
    {
      title: "Get GeoChat Desktop runtime diagnostics",
      description:
        "返回桌面调试 MCP 自身的运行诊断、SQLite 路径解析和安全配置。不会读取敏感环境变量值，也不会创建数据库文件。",
      inputSchema: {},
    },
    async () =>
      toolResult({
        ok: true,
        runtime: {
          platform: process.platform,
          arch: process.arch,
          bunVersion: Bun.version,
          cwd: process.cwd(),
          nodeEnv: process.env.NODE_ENV ?? null,
        },
        database: databaseFileInfo(config),
        backend: {
          baseUrl: config.backendBaseUrl,
          controlQueue: "in-memory; consumed by the Tauri renderer while the MCP switch is on",
        },
        limits: {
          defaultLimit: config.defaultLimit,
          maxLimit: config.maxLimit,
          defaultContentLimit: config.defaultContentLimit,
        },
        safety: safetySummary(config),
      }),
  );

  server.registerTool(
    "get_desktop_ui_status",
    {
      title: "Get desktop renderer UI status",
      description:
        "通过已打开的 Tauri renderer 查询当前 UI 状态，包括是否正在运行、GeoGebra 是否 ready、当前模型是否配置密钥。用于发送调试消息前确认桌面端已准备好。",
      inputSchema: {},
    },
    async () => {
      const action = actions.enqueue({ type: "get_ui_status" });
      return toolResult({
        ok: true,
        queued: true,
        action,
        note: "Poll list_desktop_debug_actions until this action succeeds, then read action.result.",
      });
    },
  );

  server.registerTool(
    "execute_geogebra_commands",
    {
      title: "Execute GeoGebra commands in the desktop canvas",
      description:
        "直接在已打开的桌面端 GeoGebra 画板执行命令数组，不经过模型或自然语言对话。可选择执行前清空画布，并在命令失败时恢复原构造。",
      inputSchema: {
        commands: z.array(z.string().min(1).max(5_000)).min(1).max(100),
        resetBefore: z.boolean().optional(),
        restoreOnError: z.boolean().optional(),
        perspective: z.string().min(1).max(80).optional(),
      },
    },
    async ({ commands, resetBefore, restoreOnError, perspective }) => {
      return queueGeoGebraTool("executeGeoGebraCommands", {
        commands,
        resetBefore,
        restoreOnError,
        perspective,
      });
    },
  );

  server.registerTool(
    "executeGeoGebraCommands",
    {
      title: "Execute GeoGebra commands",
      description: "内部同名工具的 MCP 映射：直接在当前 GeoGebra applet 执行命令，不经过模型。",
      inputSchema: {
        commands: z.array(z.string().min(1).max(5_000)).min(1).max(100),
        resetBefore: z.boolean().optional(),
        restoreOnError: z.boolean().optional(),
        perspective: z.string().min(1).max(80).optional(),
      },
    },
    async (args) => queueGeoGebraTool("executeGeoGebraCommands", args),
  );

  server.registerTool(
    "configureGeoGebraAnimation",
    {
      title: "Configure GeoGebra teaching animation",
      description:
        "配置基于 Applet setValue API 的平滑业务动画；支持单次、循环、往返和持续增长（continuous），不写 XML。",
      inputSchema: {
        object: z.string().min(1).max(180),
        from: z.number(),
        to: z.number(),
        durationMs: z.number().min(2_000).max(120_000).optional(),
        mode: z.enum(["once", "loop", "ping_pong", "continuous"]).optional(),
        easing: z.enum(["linear", "ease_in_out"]).optional(),
        autoplay: z.boolean().optional(),
      },
    },
    async (args) => queueGeoGebraTool("configureGeoGebraAnimation", args),
  );

  server.registerTool(
    "controlGeoGebraAnimation",
    {
      title: "Control GeoGebra teaching animation",
      description: "播放、暂停、停止或重置已配置的业务动画。",
      inputSchema: {
        action: z.enum(["play", "pause", "stop", "reset"]),
        objects: z.array(z.string().min(1).max(180)).min(1).max(16),
      },
    },
    async (args) => queueGeoGebraTool("controlGeoGebraAnimation", args),
  );

  server.registerTool(
    "inspectGeoGebraObjects",
    {
      title: "Inspect GeoGebra objects",
      description: "通过 GeoGebra Applet 公共 API 检查指定对象的值、坐标、可见性和动画状态。",
      inputSchema: { objects: z.array(z.string().min(1).max(180)).min(1).max(20) },
    },
    async (args) => queueGeoGebraTool("inspectGeoGebraObjects", args),
  );

  server.registerTool(
    "resetCanvas",
    {
      title: "Reset GeoGebra canvas",
      description: "内部同名工具的 MCP 映射：清空当前画布，可选切换视图。",
      inputSchema: { perspective: z.string().min(1).max(80).optional() },
    },
    async (args) => queueGeoGebraTool("resetCanvas", args),
  );

  server.registerTool(
    "getCanvasContext",
    {
      title: "Get GeoGebra canvas context",
      description: "内部同名工具的 MCP 映射：读取当前画布对象、表达式和选择状态。",
      inputSchema: { includeXml: z.boolean().optional() },
    },
    async (args) => queueGeoGebraTool("getCanvasContext", args),
  );

  server.registerTool(
    "getPNGBase64",
    {
      title: "Export GeoGebra canvas PNG",
      description: "内部同名工具的 MCP 映射：导出当前画布 PNG。",
      inputSchema: {
        exportScale: z.number().min(0.25).max(4).optional(),
        transparent: z.boolean().optional(),
        dpi: z.number().int().min(1).max(600).optional(),
      },
    },
    async (args) => queueGeoGebraTool("getPNGBase64", args),
  );

  server.registerTool(
    "setPerspective",
    {
      title: "Set GeoGebra perspective",
      description: "内部同名工具的 MCP 映射：切换 GeoGebra 视图布局。",
      inputSchema: {
        mode: z.string().min(1).max(80).optional(),
        perspective: z.string().min(1).max(80).optional(),
      },
    },
    async (args) => queueGeoGebraTool("setPerspective", args),
  );

  server.registerTool(
    "getValue",
    {
      title: "Get GeoGebra numeric value",
      description: "读取指定 GeoGebra 对象的数值。",
      inputSchema: { name: z.string().min(1).max(180) },
    },
    async (args) => queueGeoGebraTool("getValue", args),
  );

  server.registerTool(
    "getValueString",
    {
      title: "Get GeoGebra value string",
      description: "读取指定 GeoGebra 对象的格式化值。",
      inputSchema: { name: z.string().min(1).max(180) },
    },
    async (args) => queueGeoGebraTool("getValueString", args),
  );

  server.registerTool(
    "setValue",
    {
      title: "Set GeoGebra numeric value",
      description: "设置指定 GeoGebra 数值对象的值。",
      inputSchema: {
        name: z.string().min(1).max(180),
        value: z.number().finite(),
      },
    },
    async (args) => queueGeoGebraTool("setValue", args),
  );

  server.registerTool(
    "exists",
    {
      title: "Check GeoGebra object existence",
      description: "检查指定 GeoGebra 对象是否存在。",
      inputSchema: { name: z.string().min(1).max(180) },
    },
    async (args) => queueGeoGebraTool("exists", args),
  );

  server.registerTool(
    "getObjectType",
    {
      title: "Get GeoGebra object type",
      description: "读取指定 GeoGebra 对象的类型。",
      inputSchema: { name: z.string().min(1).max(180) },
    },
    async (args) => queueGeoGebraTool("getObjectType", args),
  );

  server.registerTool(
    "configure_deterministic_test_provider",
    {
      title: "Configure the deterministic debug provider",
      description:
        "仅供 debug desktop E2E：在 renderer 中保存一个仅指向 loopback 的假 provider 凭据，并选择指定测试模型。release 构建拒绝执行。",
      inputSchema: {
        baseUrl: z.string().url(),
        model: z.string().min(1).max(180),
        nonce: z.string().uuid(),
      },
    },
    async ({ baseUrl, model, nonce }) =>
      toolResult({
        ok: true,
        queued: true,
        action: actions.enqueue({ type: "configure_test_provider", baseUrl, model, nonce }),
        note: "Debug-only setup action. It never accepts or exposes a real provider credential.",
      }),
  );

  server.registerTool(
    "clear_deterministic_test_provider",
    {
      title: "Clear the deterministic debug provider credential",
      description: "仅供 debug desktop E2E：删除本次测试写入本机凭据存储的假 provider 凭据。",
      inputSchema: {
        nonce: z.string().uuid(),
        credentialRef: z.string().min(1).max(512),
        restoreConfigJson: z.string().min(2).max(65_536),
      },
    },
    async ({ nonce, credentialRef, restoreConfigJson }) =>
      toolResult({
        ok: true,
        queued: true,
        action: actions.enqueue({ type: "clear_test_provider", nonce, credentialRef, restoreConfigJson }),
      }),
  );

  server.registerTool(
    "probe_desktop_real_ui",
    {
      title: "Probe the real desktop WebView UI",
      description:
        "仅供已鉴权的 debug desktop E2E：执行固定枚举的真实 WebView UI 动作。每个动作都要求当前 deterministic provider 的运行 nonce；不提供任意 selector、脚本或 JavaScript eval。",
      inputSchema: {
        nonce: z.string().uuid(),
        operation: z.enum([
          "snapshot",
          "set_composer_text",
          "submit_composer",
          "switch_mode",
          "open_fusion_panel",
          "close_fusion_panel",
          "cycle_dialog_focus",
        ]),
        text: z.string().max(20_000).optional(),
        target: z.enum(["window", "fusion", "history", "settings", "transcript"]).optional(),
      },
    },
    async ({ nonce, operation, text, target }) =>
      toolResult({
        ok: true,
        queued: true,
        action: actions.enqueue({ type: "probe_real_ui", nonce, operation, text, target }),
        note: "Restricted debug-only WebView action; poll list_desktop_debug_actions for its result.",
      }),
  );

  server.registerTool(
    "restore_desktop_conversation",
    {
      title: "Restore a desktop conversation",
      description:
        "通过桌面 renderer 的真实会话选择链路恢复后端消息并回放 GeoGebra 画布。返回 conversationId、messageCount 和恢复状态。",
      inputSchema: {
        conversationId: idSchema,
      },
    },
    async ({ conversationId }) => {
      const action = actions.enqueue({ type: "restore_conversation", conversationId });
      return toolResult({
        ok: true,
        queued: true,
        action,
        note: "Poll list_desktop_debug_actions until this action succeeds, then inspect action.result recovery evidence.",
      });
    },
  );

  server.registerTool(
    "send_desktop_message",
    {
      title: "Send a message through the desktop UI",
      description:
        "把一条用户消息放入桌面端调试队列。打开 MCP 开关的 Tauri renderer 会消费该动作并调用真实 sendMessage，因此会触发当前模型、GeoGebra 画板工具和错误持久化。可选 conversationId 用于先恢复指定会话。",
      inputSchema: {
        content: z.string().min(1).max(20_000),
        conversationId: idSchema.optional(),
      },
    },
    async ({ content, conversationId }) => {
      const action = actions.enqueue({ type: "send_message", content, conversationId });
      return toolResult({
        ok: true,
        queued: true,
        action,
        note: "The Tauri renderer must be open with the MCP switch enabled to execute this message.",
      });
    },
  );

  server.registerTool(
    "export_desktop_canvas_png",
    {
      title: "Export current desktop GeoGebra canvas as PNG",
      description:
        "通过已打开且开启 MCP 的 Tauri renderer 调用真实 GeoGebra applet getPNGBase64，导出当前画布 PNG。用于检查 Agent 绘图视觉质量。返回 base64、dataUrl、byteEstimate 和导出参数；默认不写文件。",
      inputSchema: {
        exportScale: z.number().min(0.25).max(4).optional(),
        transparent: z.boolean().optional(),
        dpi: z.number().int().min(1).max(600).optional(),
      },
    },
    async ({ exportScale, transparent, dpi }) => {
      const action = actions.enqueue({ type: "export_png", exportScale, transparent, dpi });
      return toolResult({
        ok: true,
        queued: true,
        action,
        note: "Poll list_desktop_debug_actions until this action succeeds, then read action.result.base64 or action.result.dataUrl.",
      });
    },
  );

  server.registerTool(
    "list_desktop_debug_actions",
    {
      title: "List queued desktop debug actions",
      description: "查看 MCP 调试动作队列，包括消息与画板动作是否已被桌面 renderer 消费、成功或失败。",
      inputSchema: {
        limit: limitSchema,
      },
    },
    async ({ limit }) =>
      toolResult({
        ok: true,
        actions: actions.list(clampLimit(limit, config, 30)),
      }),
  );
}
