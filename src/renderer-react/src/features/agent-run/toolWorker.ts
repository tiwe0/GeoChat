import type { FunctionCallToolName } from "@geochat-ai/app/functioncalls";
import type { ToolExecutionResult } from "@geochat-ai/app/geogebra-protocol";
import type { GeoGebraRuntimePort } from "../../geogebra/runtime";
import type { CanvasTransactionOptions } from "../../geogebra/canvas-transactions";

const VISUAL_INSPECTION_TOOLS = new Set<string>(["getPNGBase64", "captureFrames"]);
const LIFTED_RESULT_KEYS = new Set<string>([
  "ok",
  "success",
  "results",
  "canvasContext",
  "canvasBefore",
  "canvasAfter",
  "clientMeta",
  "error",
]);

function redactValue(value: unknown, key = ""): unknown {
  if (typeof value === "string") {
    if ((/(base64|dataurl|data_url)/i.test(key) || value.startsWith("data:image/")) && value.length > 512) {
      return `[redacted image payload: ${value.length} chars]`;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, key));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([childKey, childValue]) => [
      childKey,
      redactValue(childValue, childKey),
    ]),
  );
}

function omitKeys(record: Record<string, unknown>, keys: ReadonlySet<string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.has(key)));
}

export async function executeRendererTool(
  runtime: GeoGebraRuntimePort,
  toolName: FunctionCallToolName,
  args: unknown,
): Promise<ToolExecutionResult> {
  // The web build routed renderer tools through an extension native host
  // and gated on that mapping. This build executes them in-process.
  if (!runtime.ready) throw new Error("GeoGebra 画板尚未加载完成。");
  const value = await runtime.executeTool(toolName, args);
  return normalizeToolExecutionResult(runtime.ready, toolName, value);
}

export async function runRendererCanvasTransaction<T>(
  runtime: GeoGebraRuntimePort,
  options: CanvasTransactionOptions,
  work: (
    execute: (toolName: FunctionCallToolName | "__restoreCanvasXml", args: unknown) => Promise<ToolExecutionResult>,
  ) => T | PromiseLike<T>,
) {
  if (!runtime.ready) throw new Error("GeoGebra 画板尚未加载完成。");
  return runtime.runCanvasTransaction(options, (execute) =>
    work(async (toolName, args) => {
      const value = await execute(toolName, args);
      return normalizeToolExecutionResult(runtime.ready, toolName, value);
    }),
  );
}

export function normalizeToolExecutionResult(ready: boolean, toolName: string, value: unknown): ToolExecutionResult {
  const payload = asRecord(value);
  const ok = payload.ok !== false && payload.success !== false;
  const error = typeof payload.error === "string" && payload.error.trim() ? payload.error : undefined;
  const clientMeta = optionalRecord(payload.clientMeta) ?? { source: "geogebra-applet", ready };
  const results = Array.isArray(payload.results) ? (payload.results as ToolExecutionResult["results"]) : [];

  let normalized: ToolExecutionResult;
  if (toolName === "getCanvasContext") {
    const contextPayload = omitKeys(payload, new Set(["ok", "success", "clientMeta", "error"]));
    normalized = {
      ok,
      results,
      canvasContext: payload.canvasContext ?? contextPayload,
      clientMeta,
      ...(error ? { error } : {}),
    };
  } else {
    const nestedResult = omitKeys(payload, LIFTED_RESULT_KEYS);
    const canvasAfter = payload.canvasAfter;
    const canvasContext = canvasAfter !== undefined ? undefined : payload.canvasContext;
    normalized = {
      ok,
      results,
      ...(Object.keys(nestedResult).length ? { result: nestedResult } : {}),
      ...(canvasContext !== undefined ? { canvasContext } : {}),
      ...(payload.canvasBefore !== undefined ? { canvasBefore: payload.canvasBefore } : {}),
      ...(canvasAfter !== undefined ? { canvasAfter } : {}),
      clientMeta,
      ...(error ? { error } : {}),
    };
  }

  return VISUAL_INSPECTION_TOOLS.has(toolName) ? normalized : redactToolExecutionResult(normalized);
}

function redactToolExecutionResult(result: ToolExecutionResult): ToolExecutionResult {
  return redactValue(result) as ToolExecutionResult;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
function optionalRecord(value: unknown) {
  const record = asRecord(value);
  return Object.keys(record).length ? record : undefined;
}
