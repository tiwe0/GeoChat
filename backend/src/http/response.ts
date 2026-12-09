import { CORS_ALLOWED_HEADERS, CORS_ALLOWED_METHODS, isAllowedOrigin, type BackendHttpSecurity } from "./security";
import { createStructuredLogger } from "@geochat-ai/app/structured-logger";
import { CORRELATION_ID_HEADER } from "@geochat-ai/app/request-correlation";

const logger = createStructuredLogger("http.response");

export function corsHeadersFor(request: Request, security: BackendHttpSecurity) {
  const origin = request.headers.get("origin");
  const headers = new Headers({
    vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
  });
  if (!isAllowedOrigin(origin, security)) return headers;

  headers.set("access-control-allow-origin", origin!);
  headers.set("access-control-allow-methods", [...CORS_ALLOWED_METHODS, "OPTIONS"].join(","));
  headers.set("access-control-allow-headers", CORS_ALLOWED_HEADERS.join(","));
  headers.set("access-control-expose-headers", `content-type,${CORRELATION_ID_HEADER}`);
  headers.set("access-control-max-age", "86400");
  return headers;
}

export function withCorrelationId(response: Response, correlationId: string) {
  const headers = new Headers(response.headers);
  headers.set(CORRELATION_ID_HEADER, correlationId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function withCors(response: Response, request: Request, security: BackendHttpSecurity) {
  const headers = new Headers(response.headers);
  for (const [key, value] of corsHeadersFor(request, security)) {
    headers.set(key, value);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function json(data: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...init?.headers,
    },
  });
}

export const DEFAULT_MAX_JSON_REQUEST_BYTES = 4 * 1024 * 1024;
export const MAX_CHAT_JSON_REQUEST_BYTES = 24 * 1024 * 1024;

export type BoundedJsonResult =
  | { status: "ok"; value: unknown }
  | { status: "empty" }
  | { status: "invalid" }
  | { status: "too_large" };

export function payloadTooLarge(message = "The request payload exceeds the maximum allowed size.") {
  return json({ error: "payload_too_large", message }, { status: 413 });
}

export async function readBoundedJson(
  request: Request,
  maximumBytes = DEFAULT_MAX_JSON_REQUEST_BYTES,
): Promise<BoundedJsonResult> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    if (!/^\d+$/.test(declaredLength.trim())) return { status: "invalid" };
    const parsedLength = Number(declaredLength.trim());
    if (!Number.isSafeInteger(parsedLength)) return { status: "invalid" };
    if (parsedLength > maximumBytes) return { status: "too_large" };
  }
  if (!request.body) return { status: "empty" };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maximumBytes) {
        await reader.cancel();
        return { status: "too_large" };
      }
      chunks.push(value);
    }
  } catch (caughtError) {
    logger.debug("request_body_read_failed", "HTTP_REQUEST_BODY_READ_FAILED", { error: caughtError });
    return { status: "invalid" };
  }

  if (totalBytes === 0) return { status: "empty" };

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let decodedText: string;
  try {
    decodedText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (caughtError) {
    logger.debug("request_utf8_decode_failed", "HTTP_REQUEST_UTF8_INVALID", { error: caughtError });
    return { status: "invalid" };
  }

  if (!decodedText.trim()) return { status: "empty" };

  try {
    return { status: "ok", value: JSON.parse(decodedText) };
  } catch (caughtError) {
    logger.debug("request_json_parse_failed", "HTTP_REQUEST_JSON_INVALID", { error: caughtError });
    return { status: "invalid" };
  }
}

export async function readJson(request: Request, maximumBytes = DEFAULT_MAX_JSON_REQUEST_BYTES) {
  const result = await readBoundedJson(request, maximumBytes);
  return result.status === "ok" ? result.value : undefined;
}
