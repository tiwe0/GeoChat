import { timingSafeEqual } from "node:crypto";

const DEFAULT_BROWSER_DEV_ORIGIN = "http://127.0.0.1:1421";

export const CORS_ALLOWED_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export const CORS_ALLOWED_HEADERS = [
  "accept",
  "authorization",
  "content-type",
  "x-client-channel",
  "x-client-installation-id",
  "x-correlation-id",
  "x-guest-session-id",
] as const;

const CLIENT_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function resolveClientSessionId(request: Request): string | undefined {
  const value = request.headers.get("x-client-installation-id") ?? request.headers.get("x-guest-session-id");
  return value && CLIENT_SESSION_ID_PATTERN.test(value) ? value : undefined;
}

export type BackendAuthentication = { mode: "required"; token: string } | { mode: "disabled" };

export type BackendHttpSecurity = {
  authentication: BackendAuthentication;
  allowedOrigins: ReadonlySet<string>;
};

export function readBackendHttpSecurity(
  environment: Record<string, string | undefined> = Bun.env,
): BackendHttpSecurity {
  const mode = environment.GEOCHAT_DESKTOP_BACKEND_AUTH_MODE?.trim() || "required";
  if (mode !== "required" && mode !== "disabled") {
    throw new Error("GEOCHAT_DESKTOP_BACKEND_AUTH_MODE must be either 'required' or 'disabled'.");
  }

  const host = environment.GEOCHAT_DESKTOP_BACKEND_HOST?.trim() || "127.0.0.1";
  if (mode === "disabled" && !isLoopbackBindHost(host)) {
    throw new Error(
      `GEOCHAT_DESKTOP_BACKEND_AUTH_MODE=disabled is only allowed on loopback hosts (127.0.0.1, localhost, ::1); received '${host}'.`,
    );
  }

  const token = environment.GEOCHAT_DESKTOP_BACKEND_AUTH_TOKEN?.trim();
  if (mode === "required" && !token) {
    throw new Error(
      "GEOCHAT_DESKTOP_BACKEND_AUTH_TOKEN is required unless GEOCHAT_DESKTOP_BACKEND_AUTH_MODE=disabled is explicitly configured.",
    );
  }

  const configuredOrigins = parseCommaSeparated(environment.GEOCHAT_DESKTOP_ALLOWED_ORIGINS);
  return {
    authentication: mode === "required" ? { mode, token: token! } : { mode },
    allowedOrigins: new Set(
      configuredOrigins.length > 0 ? configuredOrigins : mode === "disabled" ? [DEFAULT_BROWSER_DEV_ORIGIN] : [],
    ),
  };
}

export function requestIsAuthorized(request: Request, authentication: BackendAuthentication) {
  if (authentication.mode === "disabled") return true;

  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) return false;
  const suppliedToken = authorization.slice("Bearer ".length).trim();
  if (!suppliedToken) return false;

  const expected = Buffer.from(authentication.token);
  const supplied = Buffer.from(suppliedToken);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

export function isAllowedOrigin(origin: string | null, security: BackendHttpSecurity) {
  return origin !== null && security.allowedOrigins.has(origin);
}

export function isLoopbackBindHost(hostname: string) {
  const normalized = hostname.trim().toLowerCase();
  if (normalized === "localhost" || normalized === "::1" || normalized === "[::1]") return true;
  const segments = normalized.split(".");
  return (
    segments.length === 4 &&
    segments[0] === "127" &&
    segments.every((segment) => /^\d{1,3}$/.test(segment) && Number(segment) <= 255)
  );
}

function parseCommaSeparated(value: string | undefined) {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}
