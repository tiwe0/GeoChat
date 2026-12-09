import { createStructuredLogger } from "@geochat-ai/app/structured-logger";
import type { GeoGebraApi as GeoGebraApplet } from "./ggbdeploy-wrapper";

const logger = createStructuredLogger("geogebra.command-executor");

function callGeoGebraApplet(applet: GeoGebraApplet, method: string, ...args: unknown[]) {
  const fn = applet[method];
  if (typeof fn !== "function") throw new Error(`GeoGebra API ${method} 不可用。`);
  return Reflect.apply(fn, applet, args);
}

export const COMMAND_METHODS = ["asyncEvalCommandResult", "evalCommandResult", "evalCommand"] as const;

export type CommandResult = {
  command: string;
  success: boolean;
  label: string;
  error: string | null;
  lastError: string | null;
  method: string;
  resultAvailable: boolean;
  result?: unknown;
  durationMs?: number;
  totalDurationMs?: number;
  attemptCount: number;
  retried: boolean;
  retryable: boolean;
  errorCode: CommandErrorCode | null;
  attempts: CommandAttemptDiagnostic[];
};

export type CommandErrorCode =
  | "APPLET_NOT_READY"
  | "BRIDGE_TIMEOUT"
  | "TEMPORARY_INVOCATION_FAILURE"
  | "COMMAND_REJECTED";

export type CommandAttemptDiagnostic = {
  attempt: number;
  method: string;
  success: boolean;
  durationMs: number;
  error: string | null;
  errorCode: CommandErrorCode | null;
  retryable: boolean;
};

export type EvaluateCommandOptions = {
  maxAttempts?: number;
  retryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
};

type CommandInvocation = { payload: unknown; nativeError: string | null };
type NativeErrorCapture = { finish: (waitForError?: boolean) => Promise<string | null>; stop: () => void };

export async function evaluateCommand(
  applet: GeoGebraApplet,
  command: string,
  options: EvaluateCommandOptions = {},
): Promise<CommandResult> {
  const maxAttempts = Math.max(1, Math.min(3, options.maxAttempts ?? 3));
  const retryDelaysMs = options.retryDelaysMs ?? [150, 400];
  const sleep = options.sleep ?? wait;
  const attempts: CommandAttemptDiagnostic[] = [];
  const startedAt = performance.now();

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const result = await evaluateCommandOnce(applet, command);
    const errorCode = result.success ? null : commandErrorCode(result.error);
    const retryable = errorCode !== null && errorCode !== "COMMAND_REJECTED";
    attempts.push({
      attempt,
      method: result.method,
      success: result.success,
      durationMs: result.durationMs ?? 0,
      error: result.error,
      errorCode,
      retryable,
    });
    const enriched = {
      ...result,
      totalDurationMs: Math.round(performance.now() - startedAt),
      attemptCount: attempt,
      retried: attempt > 1,
      retryable,
      errorCode,
      attempts: [...attempts],
    };
    if (result.success || !retryable || attempt === maxAttempts) return enriched;
    await sleep(Math.max(0, retryDelaysMs[attempt - 1] ?? retryDelaysMs.at(-1) ?? 0));
  }
  throw new Error("Command retry loop exited unexpectedly.");
}

async function evaluateCommandOnce(
  applet: GeoGebraApplet,
  command: string,
): Promise<Omit<CommandResult, "attemptCount" | "retried" | "retryable" | "errorCode" | "attempts">> {
  const nativeResult = evaluateNativeScriptingCommand(applet, command);
  if (nativeResult) return nativeResult;
  for (const method of COMMAND_METHODS) {
    if (typeof applet[method] !== "function") continue;
    const startedAt = performance.now();
    try {
      const invocation = await invokeCommand(applet, method, command);
      const result = normalizeCommandResult(command, invocation, method, Math.round(performance.now() - startedAt));
      return result;
    } catch (error) {
      logger.warn("command_invoke_failed", "GEOGEBRA_COMMAND_INVOKE_FAILED", { error, method });
      const message = error instanceof Error ? error.message : String(error);
      return {
        command,
        success: false,
        label: "",
        error: message,
        lastError: message,
        method,
        resultAvailable: false,
        durationMs: Math.round(performance.now() - startedAt),
      };
    }
  }
  throw capability("The current GeoGebra applet does not expose a supported command API.");
}

function evaluateNativeScriptingCommand(
  applet: GeoGebraApplet,
  command: string,
): Omit<CommandResult, "attemptCount" | "retried" | "retryable" | "errorCode" | "attempts"> | undefined {
  const showLabel = command.match(/^\s*ShowLabel\s*\(\s*([\p{L}_][\p{L}\p{N}_]*)\s*,\s*(true|false)\s*\)\s*$/iu);
  if (showLabel && typeof applet.setLabelVisible === "function") {
    const label = showLabel[1]!;
    const visible = showLabel[2]!.toLowerCase() === "true";
    return invokeNativeScriptingCommand(applet, command, label, "setLabelVisible", [label, visible]);
  }

  const setCaption = command.match(
    /^\s*SetCaption\s*\(\s*([\p{L}_][\p{L}\p{N}_]*)\s*,\s*"((?:\\.|[^"\\])*)"\s*\)\s*$/iu,
  );
  if (setCaption && typeof applet.setCaption === "function") {
    const caption = decodeGeoGebraString(setCaption[2]!);
    if (caption !== undefined) {
      const label = setCaption[1]!;
      return invokeNativeScriptingCommand(applet, command, label, "setCaption", [label, caption]);
    }
  }

  return undefined;
}

function invokeNativeScriptingCommand(
  applet: GeoGebraApplet,
  command: string,
  label: string,
  method: string,
  args: unknown[],
): Omit<CommandResult, "attemptCount" | "retried" | "retryable" | "errorCode" | "attempts"> {
  const startedAt = performance.now();
  try {
    callGeoGebraApplet(applet, method, ...args);
    return {
      command,
      success: true,
      label,
      error: null,
      lastError: null,
      method,
      resultAvailable: true,
      result: { ok: true, result: label, labels: label, error: null },
      durationMs: Math.round(performance.now() - startedAt),
    };
  } catch (error) {
    logger.warn("native_command_failed", "GEOGEBRA_NATIVE_COMMAND_FAILED", { error, method });
    const message = error instanceof Error ? error.message : String(error);
    return {
      command,
      success: false,
      label: "",
      error: message,
      lastError: message,
      method,
      resultAvailable: false,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }
}

function decodeGeoGebraString(value: string) {
  try {
    const decoded = JSON.parse(`"${value}"`) as unknown;
    return typeof decoded === "string" ? decoded : undefined;
  } catch (caughtError) {
    logger.debug("string_decode_failed", "GEOGEBRA_STRING_DECODE_FAILED", { error: caughtError });
    return undefined;
  }
}

export function normalizeCommandResult(
  command: string,
  invocation: CommandInvocation,
  method: string,
  durationMs: number,
): Omit<CommandResult, "attemptCount" | "retried" | "retryable" | "errorCode" | "attempts"> {
  const { payload, nativeError } = invocation;
  const parsed = typeof payload === "string" && payload.trim().startsWith("{") ? tryParseJson(payload) : payload;
  if (parsed && typeof parsed === "object" && "ok" in parsed) {
    const value = parsed as { ok?: boolean; result?: unknown; labels?: unknown; error?: unknown };
    const success = value.ok === true && !nativeError;
    const error = nativeError ?? (value.error == null || value.error === "" ? null : String(value.error));
    return {
      command,
      success,
      label: value.labels == null ? String(value.result ?? "") : String(value.labels),
      error: success ? null : error || String(value.result ?? `${method} failed`),
      lastError: success ? null : error || String(value.result ?? `${method} failed`),
      method,
      resultAvailable: value.result !== undefined || value.labels !== undefined || value.ok !== undefined,
      result: parsed,
      durationMs,
    };
  }
  const resultAvailable = payload !== undefined;
  const success = payload !== undefined && payload !== false && !nativeError;
  const fallbackError =
    nativeError ??
    (payload === undefined ? "GeoGebra rejected the command without returning a result." : "GeoGebra command failed");
  return {
    command,
    success,
    label: payload == null || typeof payload === "boolean" ? "" : String(payload),
    error: success ? null : fallbackError,
    lastError: success ? null : fallbackError,
    method,
    resultAvailable,
    result: payload,
    durationMs,
  };
}

async function invokeCommand(applet: GeoGebraApplet, method: string, command: string): Promise<CommandInvocation> {
  const errorCapture = createNativeErrorCapture();
  try {
    const payload = await Promise.resolve(callGeoGebraApplet(applet, method, command));
    const mayHaveFailed = payload === false || payload === undefined || isPotentialFailurePayload(payload);
    return { payload, nativeError: await errorCapture.finish(mayHaveFailed) };
  } finally {
    errorCapture.stop();
  }
}

const GEOGEBRA_ERROR_ROOT_SELECTOR = '.GeoGebraFrame, .gwt-DialogBox, .gwt-PopupPanel, [role="alertdialog"]';
const GEOGEBRA_OWNED_CONTAINER_SELECTOR = ".GeoGebraFrame, .gwt-DialogBox, .gwt-PopupPanel";
const NON_GEOGEBRA_HOST_SELECTOR = "#geochat-panel-host, .MuiDialog-root";
const BLOCK_ELEMENT_TAGS = new Set([
  "DIV",
  "P",
  "LI",
  "TR",
  "TD",
  "TH",
  "BUTTON",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "BR",
  "SECTION",
  "HEADER",
  "FOOTER",
  "PRE",
  "BLOCKQUOTE",
]);

export const GEOGEBRA_NATIVE_ERROR_PATTERN = new RegExp(
  [
    // English GeoGebra error dialogs
    "unknown command",
    "invalid input",
    "illegal argument",
    "illegal number of arguments",
    "illegal assignment",
    "undefined variable",
    "undefined object",
    "unknown variable",
    "not defined",
    "command not found",
    "syntax error",
    "malformed command",
    "circular definition",
    "redefinition failed",
    "please check your input",
    "one or more references are invalid",
    "error\\s*:",
    // Chinese GeoGebra error dialogs
    "语法错误",
    "未知命令",
    "未知变量",
    "参数无效",
    "无效参数",
    "非法参数",
    "参数个数无效",
    "参数数量无效",
    "参数数量错误",
    "无效输入",
    "输入无效",
    "未定义",
    "循环定义",
    "重定义失败",
    "重新定义失败",
    "请检查您的输入",
    "请检查输入",
    "命令未找到",
    "找不到命令",
    "引用无效",
    "无效引用",
    "错误\\s*[:：]",
  ].join("|"),
  "i",
);

function createNativeErrorCapture(): NativeErrorCapture {
  const seen = new Set(readNativeErrorMessages());
  let detected: string | null = null;
  let stopped = false;
  const observedContainers = new Set<Node>();
  const containerObserver = typeof MutationObserver === "function" ? new MutationObserver(() => scan()) : undefined;

  const observeContainer = (node: Node) => {
    if (!containerObserver || observedContainers.has(node)) return;
    observedContainers.add(node);
    containerObserver.observe(node, { subtree: true, childList: true, characterData: true });
  };

  for (const container of queryGeoGebraErrorContainers()) {
    observeContainer(container);
  }

  // Observe direct child insertions on document.body only (subtree: false) so
  // newly appended GWT error dialogs (.gwt-DialogBox / .gwt-PopupPanel /
  // [role="alertdialog"]) are captured immediately without reacting to React UI
  // subtree mutations.
  const bodyChildObserver =
    typeof MutationObserver === "function" && typeof document !== "undefined" && document.body
      ? new MutationObserver((mutations) => {
          if (stopped || detected) return;
          let matched = false;
          for (const mutation of mutations) {
            for (const added of Array.from(mutation.addedNodes ?? [])) {
              if (!isElementLike(added)) continue;
              if (isGeoGebraErrorContainer(added)) {
                observeContainer(added);
                matched = true;
                continue;
              }
              if (typeof added.querySelectorAll === "function") {
                for (const nested of Array.from(added.querySelectorAll(GEOGEBRA_ERROR_ROOT_SELECTOR))) {
                  if (isGeoGebraErrorContainer(nested)) {
                    observeContainer(nested);
                    matched = true;
                  }
                }
              }
            }
          }
          if (matched) scan();
        })
      : undefined;
  if (bodyChildObserver && typeof document !== "undefined" && document.body) {
    bodyChildObserver.observe(document.body, { childList: true });
  }

  function scan() {
    if (stopped || detected) return;
    detected = readNativeErrorMessages().find((message) => !seen.has(message)) ?? null;
  }

  return {
    async finish(waitForError = true) {
      scan();
      if (!waitForError || detected) return detected;
      for (const delay of [0, 35, 100, 180]) {
        if (detected) break;
        await wait(delay);
        scan();
      }
      return detected;
    },
    stop() {
      stopped = true;
      containerObserver?.disconnect();
      bodyChildObserver?.disconnect();
      observedContainers.clear();
    },
  };
}

function isPotentialFailurePayload(payload: unknown) {
  if (!payload || typeof payload !== "object" || !("ok" in payload)) return false;
  const value = payload as { ok?: unknown; result?: unknown; labels?: unknown };
  return (
    value.ok !== true || value.result == null || value.result === "" || value.labels == null || value.labels === ""
  );
}

export function readNativeErrorMessages(): string[] {
  const containers = queryGeoGebraErrorContainers();
  if (!containers.length) return [];
  const messages = new Set<string>();
  for (const container of containers) {
    for (const line of extractElementTextLines(container)) {
      if (line.length <= 500 && GEOGEBRA_NATIVE_ERROR_PATTERN.test(line)) {
        messages.add(line);
      }
    }
  }
  return [...messages];
}

function queryGeoGebraErrorContainers(): Element[] {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return [];
  try {
    const candidates = Array.from(document.querySelectorAll(GEOGEBRA_ERROR_ROOT_SELECTOR));
    return candidates.filter((element) => isGeoGebraErrorContainer(element));
  } catch {
    return [];
  }
}

function isElementLike(node: unknown): node is Element {
  return Boolean(node) && typeof node === "object" && (node as { nodeType?: unknown }).nodeType === 1;
}

function isGeoGebraErrorContainer(element: Element): boolean {
  const matches = typeof element.matches === "function" ? (selector: string) => element.matches(selector) : null;
  const closest = typeof element.closest === "function" ? (selector: string) => element.closest(selector) : null;
  if (matches && matches(GEOGEBRA_OWNED_CONTAINER_SELECTOR)) return true;
  if (closest && closest(GEOGEBRA_OWNED_CONTAINER_SELECTOR)) return true;
  if (closest && closest(NON_GEOGEBRA_HOST_SELECTOR)) return false;
  if (matches && matches('[role="alertdialog"]')) return true;
  const role = typeof element.getAttribute === "function" ? element.getAttribute("role") : null;
  if (role === "alertdialog") return true;
  const className = typeof element.className === "string" ? element.className : "";
  return /\b(?:GeoGebraFrame|gwt-DialogBox|gwt-PopupPanel)\b/.test(className);
}

function extractElementTextLines(root: Element): string[] {
  const childNodes = root.childNodes ? Array.from(root.childNodes) : [];
  if (childNodes.length === 0) {
    return splitNonEmptyLines(root.textContent ?? "");
  }
  const lines: string[] = [];
  let buffer = "";
  const flush = () => {
    for (const line of splitNonEmptyLines(buffer)) {
      lines.push(line);
    }
    buffer = "";
  };
  const visit = (node: Node) => {
    if (node.nodeType === 3) {
      buffer += node.textContent ?? "";
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    const tag = (element.tagName ?? "").toUpperCase();
    const isBlock = BLOCK_ELEMENT_TAGS.has(tag);
    if (isBlock) flush();
    const nested = element.childNodes ? Array.from(element.childNodes) : [];
    if (nested.length === 0) {
      buffer += element.textContent ?? "";
    } else {
      for (const child of nested) visit(child);
    }
    if (isBlock) flush();
  };
  for (const child of childNodes) visit(child);
  flush();
  return lines;
}

function splitNonEmptyLines(text: string): string[] {
  if (!text) return [];
  return text
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function tryParseJson(value: string) {
  try {
    return JSON.parse(value) as unknown;
  } catch (caughtError) {
    logger.debug("result_json_parse_failed", "GEOGEBRA_RESULT_JSON_INVALID", { error: caughtError });
    return value;
  }
}

function capability(message: string) {
  const error = new Error(message);
  error.name = "GeoGebraCapabilityError";
  return error;
}

function commandErrorCode(message: string | null): CommandErrorCode {
  const normalized = message?.toLowerCase() ?? "";
  if (/applet.*not ready|not ready.*applet|applet.*initializ|still loading/.test(normalized)) return "APPLET_NOT_READY";
  if (/bridge.*time(?:d out|out)|time(?:d out|out).*bridge/.test(normalized)) return "BRIDGE_TIMEOUT";
  if (
    /temporary|temporarily|try again|invocation.*(?:unavailable|failed)|connection.*(?:closed|reset)/.test(normalized)
  ) {
    return "TEMPORARY_INVOCATION_FAILURE";
  }
  return "COMMAND_REJECTED";
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
