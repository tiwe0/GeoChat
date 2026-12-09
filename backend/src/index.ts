import { z } from "zod";
import { createBackendHttpContext } from "./http/context";
import { createBackendHttpHandler } from "./http";
import { readBackendHttpSecurity } from "./http/security";
import { setActiveBackendBoundPort } from "./credentials/resolver";
import { createStructuredLogger } from "@geochat-ai/app/structured-logger";

const logger = createStructuredLogger("backend.lifecycle");
const SHUTDOWN_DRAIN_TIMEOUT_MS = 10_000;

const Environment = z.object({
  GEOCHAT_DESKTOP_BACKEND_PORT: z.preprocess(
    (value) =>
      value === undefined
        ? undefined
        : typeof value === "string" && value.trim().length > 0
          ? Number(value)
          : Number.NaN,
    z.number().int().min(0).max(65535).default(17365),
  ),
  GEOCHAT_DESKTOP_BACKEND_HOST: z.string().default("127.0.0.1"),
  GEOCHAT_DESKTOP_BACKEND_AUTH_MODE: z.string().optional(),
  GEOCHAT_DESKTOP_BACKEND_AUTH_TOKEN: z.string().optional(),
});

const env = Environment.parse(Bun.env);
const security = readBackendHttpSecurity({
  ...Bun.env,
  GEOCHAT_DESKTOP_BACKEND_HOST: env.GEOCHAT_DESKTOP_BACKEND_HOST,
});
const context = createBackendHttpContext({ reconcileInterruptedRuntimeState: true });
const handler = createBackendHttpHandler(context, { security });

function startServer() {
  return Bun.serve({
    hostname: env.GEOCHAT_DESKTOP_BACKEND_HOST,
    port: env.GEOCHAT_DESKTOP_BACKEND_PORT,
    idleTimeout: 180,
    fetch: handler.handleRequest,
  });
}

let instance: ReturnType<typeof Bun.serve>;
try {
  instance = startServer();
  if (typeof instance.port === "number" && instance.port > 0) {
    Bun.env.GEOCHAT_DESKTOP_BACKEND_PORT = String(instance.port);
    setActiveBackendBoundPort(instance.port);
  }
} catch (error) {
  context.close();
  throw error;
}

const stdinWatchdogEnabled = process.env.GEOCHAT_DESKTOP_PARENT_WATCHDOG === "stdin";
let shuttingDown = false;

async function shutdown(reason: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("server_shutting_down", "BACKEND_SERVER_SHUTTING_DOWN", { reason });
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      instance.stop(false),
      new Promise<void>((resolve) => {
        drainTimer = setTimeout(() => {
          logger.warn("server_shutdown_drain_timeout", "BACKEND_SERVER_SHUTDOWN_DRAIN_TIMEOUT", {
            reason,
            timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
          });
          void instance.stop(true);
          resolve();
        }, SHUTDOWN_DRAIN_TIMEOUT_MS);
        drainTimer.unref?.();
      }),
    ]);
  } catch (error) {
    logger.warn("server_stop_failed", "BACKEND_SERVER_STOP_FAILED", { reason, error });
  } finally {
    setActiveBackendBoundPort(undefined);
    if (drainTimer !== undefined) clearTimeout(drainTimer);
    if (stdinWatchdogEnabled) {
      process.stdin.pause();
      process.stdin.destroy();
    }
    context.close();
  }
}

process.once("SIGINT", () => {
  void shutdown("SIGINT");
});
process.once("SIGTERM", () => {
  void shutdown("SIGTERM");
});

if (stdinWatchdogEnabled) {
  const onParentExit = () => {
    void shutdown("parent_stdin_eof");
  };
  process.stdin.resume();
  process.stdin.once("end", onParentExit);
  process.stdin.once("close", onParentExit);
  process.stdin.on("error", onParentExit);
}

logger.info("server_listening", "BACKEND_SERVER_LISTENING", { hostname: instance.hostname, port: instance.port });
