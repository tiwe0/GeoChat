import type { AgentRunLedgerRecord } from "@geochat-ai/app/agent-run";
import { sanitizeProviderError } from "./provider-error";

export type NativeChatTerminalPersistence = Pick<AgentRunLedgerRecord, "status" | "error">;

const DEFAULT_SSE_KEEPALIVE_INTERVAL_MS = 30_000;
const SSE_KEEPALIVE_COMMENT = ": keepalive\n\n";

export function gateNativeChatTerminalEvents(
  response: Response,
  terminalPersistence: Promise<NativeChatTerminalPersistence>,
  options: {
    onCancel?: (reason?: unknown) => void;
    keepaliveIntervalMs?: number;
  } = {},
) {
  // Ensure terminalPersistence always has a rejection handler attached so stream
  // cancellation or early termination without terminal events never causes an
  // UnhandledPromiseRejection.
  void terminalPersistence.catch(() => {});
  if (!response.body) return response;
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const encoder = new TextEncoder();
  const keepaliveChunk = encoder.encode(SSE_KEEPALIVE_COMMENT);
  const keepaliveIntervalMs = options.keepaliveIntervalMs ?? DEFAULT_SSE_KEEPALIVE_INTERVAL_MS;
  let buffer = "";
  let terminalEvents = "";
  let streamClosed = false;
  let activeClearKeepalive: (() => void) | null = null;

  const stopKeepalive = () => {
    activeClearKeepalive?.();
    activeClearKeepalive = null;
  };

  const readNextChunk = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const clear = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    if (keepaliveIntervalMs > 0) {
      timer = setInterval(() => {
        if (streamClosed) {
          clear();
          return;
        }
        try {
          controller.enqueue(keepaliveChunk);
        } catch {
          clear();
        }
      }, keepaliveIntervalMs);
      activeClearKeepalive = clear;
    }
    try {
      return await reader.read();
    } finally {
      clear();
      if (activeClearKeepalive === clear) activeClearKeepalive = null;
    }
  };

  const flushTerminal = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (!terminalEvents) return;
    try {
      const terminal = await terminalPersistence;
      if (streamClosed) return;
      if (terminal.status === "failed") {
        const errorText = terminal.error ?? "Agent run failed.";
        controller.enqueue(encoder.encode(errorEvent(errorText)));
      } else {
        controller.enqueue(encoder.encode(terminalEvents));
      }
    } catch (error) {
      if (streamClosed) return;
      controller.enqueue(
        encoder.encode(errorEvent(sanitizeProviderError(error) || "Failed to persist the completed agent run.")),
      );
    }
    terminalEvents = "";
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const { value, done } = await readNextChunk(controller);
          if (streamClosed) return;
          if (done) {
            stopKeepalive();
            if (buffer && isTerminalSseEvent(buffer)) terminalEvents += buffer;
            else if (buffer) controller.enqueue(encoder.encode(buffer));
            await flushTerminal(controller);
            if (streamClosed) return;
            streamClosed = true;
            controller.close();
            return;
          }
          buffer += value;
          let boundary = nextSseBoundary(buffer);
          while (boundary) {
            const event = buffer.slice(0, boundary.index + boundary.length);
            buffer = buffer.slice(boundary.index + boundary.length);
            if (isTerminalSseEvent(event)) {
              terminalEvents += event;
              if (sseDataValues(event).includes("[DONE]")) {
                await flushTerminal(controller);
                if (streamClosed) return;
              }
            } else {
              if (streamClosed) return;
              controller.enqueue(encoder.encode(event));
            }
            boundary = nextSseBoundary(buffer);
          }
          if (controller.desiredSize !== null && controller.desiredSize <= 0) return;
        }
      } catch (error) {
        streamClosed = true;
        stopKeepalive();
        throw error;
      }
    },
    cancel(reason) {
      streamClosed = true;
      stopKeepalive();
      options.onCancel?.(reason);
      return reader.cancel(reason);
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function errorEvent(errorText: string) {
  return `data: ${JSON.stringify({ type: "error", errorText })}\n\ndata: [DONE]\n\n`;
}

function nextSseBoundary(value: string) {
  const match = /\r?\n\r?\n/.exec(value);
  return match ? { index: match.index, length: match[0].length } : null;
}

function sseDataValues(event: string) {
  return event.split(/\r?\n/).flatMap((line) => {
    if (!line.startsWith("data:")) return [];
    return [line.slice(5).trimStart()];
  });
}

function isTerminalSseEvent(event: string) {
  return sseDataValues(event).some((data) => {
    if (data === "[DONE]") return true;
    try {
      const parsed = JSON.parse(data) as { type?: unknown };
      return parsed.type === "finish";
    } catch {
      return false;
    }
  });
}
