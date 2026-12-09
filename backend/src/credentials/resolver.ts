import type { AgentModelProtocol } from "@geochat-ai/app/models";
import { normalizeCorrelationId } from "@geochat-ai/app/request-correlation";

const CREDENTIAL_BROKER_TIMEOUT_MS = 5_000;
const DEFAULT_BACKEND_PORT = 17365;

let activeBackendBoundPort: number | undefined;

export function setActiveBackendBoundPort(port: number | undefined) {
  if (typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535) {
    activeBackendBoundPort = port;
  } else {
    activeBackendBoundPort = undefined;
  }
}

export function getActiveBackendBoundPort(): number | undefined {
  return activeBackendBoundPort;
}

export type ResolvedCredentialEnvelope = {
  schemaVersion: 1;
  secret: string;
  provider: string;
  protocol: AgentModelProtocol;
  canonicalBaseUrl: string;
};

export type CredentialResolver = {
  resolve(
    credentialRef: string,
    signal?: AbortSignal,
    context?: CredentialResolutionContext,
  ): Promise<ResolvedCredentialEnvelope>;
};

export type CredentialResolutionContext = {
  correlationId?: string;
};

export class CredentialResolutionError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 502) {
    super(message);
    this.name = "CredentialResolutionError";
    this.code = code;
    this.status = status;
  }
}

export function createCredentialResolverFromEnvironment(
  environment: Record<string, string | undefined> = Bun.env,
  fetchImplementation: typeof fetch = fetch,
): CredentialResolver {
  const brokerUrl = parseBrokerUrl(environment.GEOCHAT_CREDENTIAL_BROKER_URL);
  const brokerToken = environment.GEOCHAT_CREDENTIAL_BROKER_TOKEN?.trim();

  return {
    async resolve(credentialRef, downstreamSignal, context) {
      const normalizedRef = normalizeCredentialRef(credentialRef);
      if (!brokerUrl || !brokerToken) {
        throw new CredentialResolutionError(
          "credential_broker_unavailable",
          "The native credential broker is unavailable.",
          503,
        );
      }

      const timeoutController = new AbortController();
      const timeout = setTimeout(
        () => timeoutController.abort(new DOMException("Credential broker request timed out.", "TimeoutError")),
        CREDENTIAL_BROKER_TIMEOUT_MS,
      );
      const abortFromDownstream = () => timeoutController.abort(downstreamSignal?.reason);
      if (downstreamSignal?.aborted) abortFromDownstream();
      else downstreamSignal?.addEventListener("abort", abortFromDownstream, { once: true });

      try {
        const correlationId = normalizeCorrelationId(context?.correlationId);
        const response = await fetchImplementation(new URL("/v1/credentials/resolve", brokerUrl), {
          method: "POST",
          headers: {
            authorization: `Bearer ${brokerToken}`,
            "cache-control": "no-store",
            "content-type": "application/json",
            ...(correlationId ? { "x-correlation-id": correlationId } : {}),
          },
          body: JSON.stringify({ credentialRef: normalizedRef }),
          redirect: "error",
          signal: timeoutController.signal,
        });
        const payload = await readBrokerPayload(response);
        if (!response.ok) {
          throw new CredentialResolutionError(
            typeof payload?.error === "string" ? payload.error : "credential_broker_failed",
            brokerFailureMessage(response.status),
            mapBrokerStatus(response.status),
          );
        }
        if (!isResolvedCredentialEnvelope(payload, environment)) {
          throw new CredentialResolutionError(
            "credential_broker_invalid_response",
            "The native credential broker returned an invalid response.",
          );
        }
        return payload;
      } catch (error) {
        if (error instanceof CredentialResolutionError) throw error;
        if (downstreamSignal?.aborted) {
          throw new CredentialResolutionError(
            "credential_resolution_aborted",
            "Credential resolution was cancelled.",
            499,
          );
        }
        if (timeoutController.signal.aborted) {
          throw new CredentialResolutionError(
            "credential_broker_timeout",
            "The native credential broker did not respond in time.",
            504,
          );
        }
        throw new CredentialResolutionError(
          "credential_broker_unavailable",
          "The native credential broker is unavailable.",
          503,
        );
      } finally {
        clearTimeout(timeout);
        downstreamSignal?.removeEventListener("abort", abortFromDownstream);
      }
    },
  };
}

function normalizeCredentialRef(value: string) {
  const normalized = value.trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(normalized)) {
    throw new CredentialResolutionError("invalid_credential_reference", "The credential reference is invalid.", 400);
  }
  return normalized;
}

function parseBrokerUrl(value: string | undefined) {
  if (!value?.trim()) return undefined;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" || !isLoopbackHostname(parsed.hostname)) return undefined;
    if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

async function readBrokerPayload(response: Response) {
  try {
    const payload = (await response.json()) as unknown;
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function isResolvedCredentialEnvelope(
  value: unknown,
  environment: Record<string, string | undefined> = Bun.env,
): value is ResolvedCredentialEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const payload = value as Record<string, unknown>;
  return (
    payload.schemaVersion === 1 &&
    typeof payload.secret === "string" &&
    Boolean(payload.secret.trim()) &&
    typeof payload.provider === "string" &&
    Boolean(payload.provider.trim()) &&
    (payload.protocol === "openai-compatible" || payload.protocol === "anthropic" || payload.protocol === "google") &&
    isCanonicalProviderUrl(payload.canonicalBaseUrl, environment)
  );
}

function isCanonicalProviderUrl(value: unknown, environment: Record<string, string | undefined> = Bun.env) {
  if (typeof value !== "string") return false;
  try {
    const parsed = new URL(value);
    if (isUnspecifiedHostname(parsed.hostname)) return false;
    const loopback = isLoopbackHostname(parsed.hostname);
    return (
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash &&
      (parsed.protocol === "https:" || (loopback && parsed.protocol === "http:")) &&
      !isReservedInternalLoopbackUrl(parsed, environment)
    );
  } catch {
    return false;
  }
}

export function isReservedInternalLoopbackUrl(
  value: string | URL,
  environment: Record<string, string | undefined> = Bun.env,
): boolean {
  let parsed: URL;
  try {
    parsed = value instanceof URL ? value : new URL(value);
  } catch {
    return false;
  }
  if (!isLoopbackHostname(parsed.hostname) && !isUnspecifiedHostname(parsed.hostname)) return false;
  const targetPort = effectiveUrlPort(parsed);
  if (targetPort === undefined) return false;

  const reservedPorts = new Set<number>();
  const brokerUrl = parseBrokerUrl(environment.GEOCHAT_CREDENTIAL_BROKER_URL);
  if (brokerUrl) {
    const brokerPort = effectiveUrlPort(brokerUrl);
    if (brokerPort !== undefined) reservedPorts.add(brokerPort);
  }

  const rawBackendPort = environment.GEOCHAT_DESKTOP_BACKEND_PORT?.trim();
  const backendPort = rawBackendPort ? Number(rawBackendPort) : DEFAULT_BACKEND_PORT;
  if (Number.isInteger(backendPort) && backendPort > 0 && backendPort <= 65535) {
    reservedPorts.add(backendPort);
  }
  if (environment === Bun.env && activeBackendBoundPort !== undefined) {
    reservedPorts.add(activeBackendBoundPort);
  }

  return reservedPorts.has(targetPort);
}

function effectiveUrlPort(url: URL): number | undefined {
  if (url.port) {
    const parsed = Number(url.port);
    return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : undefined;
  }
  if (url.protocol === "http:") return 80;
  if (url.protocol === "https:") return 443;
  return undefined;
}

function normalizeHostname(hostname: string) {
  const trimmed = hostname.trim().toLowerCase();
  const unwrapped = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return unwrapped.replace(/\.+$/, "");
}

function isIpv4LoopbackAddress(host: string) {
  const segments = host.split(".");
  return (
    segments.length === 4 &&
    segments[0] === "127" &&
    segments.every((segment) => /^\d{1,3}$/.test(segment) && Number(segment) <= 255)
  );
}

export function isLoopbackHostname(hostname: string) {
  const normalized = normalizeHostname(hostname);
  if (!normalized) return false;
  if (normalized === "localhost" || normalized.endsWith(".localhost") || normalized === "::1") {
    return true;
  }
  if (isIpv4LoopbackAddress(normalized)) return true;
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(normalized)) return true;
  if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)) {
    return isIpv4LoopbackAddress(normalized.slice("::ffff:".length));
  }
  return false;
}

export function isUnspecifiedHostname(hostname: string) {
  const normalized = normalizeHostname(hostname);
  return (
    normalized === "0.0.0.0" || normalized === "::" || normalized === "::ffff:0:0" || normalized === "::ffff:0.0.0.0"
  );
}

function mapBrokerStatus(status: number) {
  if (status === 400) return 400;
  if (status === 404 || status === 410) return 409;
  if (status === 429) return 503;
  return 502;
}

function brokerFailureMessage(status: number) {
  if (status === 404 || status === 410) return "The saved credential is unavailable.";
  if (status === 429) return "The native credential broker is busy.";
  return "The native credential broker rejected the request.";
}
