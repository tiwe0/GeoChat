import { redactSensitiveText, sanitizeLogContext } from "@geochat-ai/app/structured-logger";
import type { DesktopDebugMcpConfig } from "./config";

export type RedactionOptions = {
  includeSensitive?: boolean;
  includeFullContent?: boolean;
  contentLimit?: number;
};

const REDACTED = "[REDACTED]";

const mcpSensitiveKeyPattern = /(^|_|-)(password_?hash|token_?hash|session_?token)(_|-|$)/i;
const bulkyKeyPattern =
  /(base64|dataurl|data_url|rawprovider|raw_provider|rawresponse|raw_response|image|attachment|filebytes|bytes)/i;
const inlineDataImagePattern = /data:image\/[a-zA-Z+.-]+;base64,[A-Za-z0-9+/=\r\n]*/gi;

export function redactionContext(config: DesktopDebugMcpConfig, options: RedactionOptions = {}) {
  return {
    includeSensitive: options.includeSensitive === true && config.includeSensitiveByDefault,
    includeFullContent: options.includeFullContent === true,
    contentLimit: Math.max(100, options.contentLimit ?? config.defaultContentLimit),
  };
}

export function redactRow<T>(row: T, options: ReturnType<typeof redactionContext>): T {
  return redactValue(row, options) as T;
}

export function redactValue(value: unknown, options: ReturnType<typeof redactionContext>, key = ""): unknown {
  if (value == null) return value;
  if (isSensitiveKey(key)) return REDACTED;
  if (!options.includeSensitive && bulkyKeyPattern.test(key)) return "[redacted bulky payload]";
  if (value instanceof Uint8Array) {
    return options.includeSensitive ? `[binary ${value.byteLength} bytes]` : "[redacted bulky payload]";
  }
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const parsed = maybeJson(value);
    if (parsed !== undefined) return redactValue(parsed, options, key);
    const sanitized = options.includeSensitive ? value : sanitizeSensitiveText(value);
    if (!options.includeFullContent && sanitized.length > options.contentLimit) {
      return `${sanitized.slice(0, options.contentLimit)}... [truncated ${sanitized.length - options.contentLimit} chars]`;
    }
    return sanitized;
  }
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => redactValue(item, options, key));

  const output: Record<string, unknown> = {};
  for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
    if (childKey === "email") {
      output[childKey] = redactEmail(childValue, options.includeSensitive);
      continue;
    }
    output[childKey] = redactValue(childValue, options, childKey);
  }
  return output;
}

function isSensitiveKey(key: string): boolean {
  if (!key) return false;
  if (mcpSensitiveKeyPattern.test(key)) return true;
  return sanitizeLogContext({ [key]: "probe" })[key] === REDACTED;
}

/**
 * Delegates secret detection to `@geochat-ai/app/structured-logger`'s `redactSensitiveText`
 * after stripping inline base64 images, without imposing the logger's 600-char truncation limit.
 */
export function sanitizeSensitiveText(value: string): string {
  const withoutInlineImages = value.replace(inlineDataImagePattern, REDACTED);
  return redactSensitiveText(withoutInlineImages);
}

function redactEmail(email: unknown, includeSensitive = false) {
  if (typeof email !== "string") return email;
  if (includeSensitive) return email;
  const [local, domain] = email.split("@");
  if (!local || !domain) return "***";
  return `${local.slice(0, Math.min(2, local.length))}***@${domain}`;
}

function maybeJson(value: string) {
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}
