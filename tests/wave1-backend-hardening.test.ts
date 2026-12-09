import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simulateReadableStream, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { createActiveRunRegistry } from "../backend/src/agent/active-run-registry";
import { gateNativeChatTerminalEvents } from "../backend/src/agent/ai-sdk-sse-transport";
import { nativeRunLeaseIsActive } from "../backend/src/agent/agent-run-lifecycle";
import {
  createNativeChatResponse,
  type NativeChatDependencies,
  type NativeChatRequest,
} from "../backend/src/agent/native-chat";
import {
  loadLocalProblemCaseBundle,
  ProblemCaseSourceError,
} from "../backend/src/problem-bank/case-source";
import { createHttpHarness } from "./agent-harness-http-utils";

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 2, text: 2, reasoning: 0 },
};

function makeNativeRequest(
  messages: UIMessage[],
  overrides: Partial<NativeChatRequest> = {},
): NativeChatRequest {
  return {
    conversationId: overrides.conversationId ?? `conv-wave1-${crypto.randomUUID()}`,
    runId: overrides.runId ?? `run-wave1-${crypto.randomUUID()}`,
    messages,
    model: overrides.model ?? {
      provider: "openai",
      model: "gpt-5.4",
      credentialRef: "cred-wave1",
    },
    locale: overrides.locale ?? "zh-CN",
    thinking: overrides.thinking ?? false,
    thinkingEffort: overrides.thinkingEffort ?? "standard",
  };
}

function makeUserMessage(id: string, text: string): UIMessage {
  return {
    id,
    role: "user",
    parts: [{ type: "text", text }],
  };
}

describe("Wave 1B backend security, SQLite integrity, and agent concurrency hardening", () => {
  test("rejects arbitrary sourcePath query parameter on all problem-bank HTTP routes", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "geochat-pb-http-"));
    try {
      const { request } = await createHttpHarness({ problemCasesDefaultRoot: tempDir });
      const endpoints: Array<{ path: string; method?: string }> = [
        { path: "/v1/problem-bank/import?sourcePath=/etc", method: "POST" },
        { path: "/v1/problem-sets?sourcePath=../../etc" },
        { path: "/v1/problem-sets/curated-agent/problems?sourcePath=/tmp/other" },
        { path: "/v1/problems/p-1?sourcePath=/tmp/other" },
      ];

      for (const endpoint of endpoints) {
        const res = await request(endpoint.path, { method: endpoint.method ?? "GET" });
        expect(res.status).toBe(400);
        expect(res.json).toMatchObject({ error: "invalid_source_path" });
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("case-source rejects symlinks, symlink loops, excessive depth, file count, and file size", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "geochat-case-source-"));
    try {
      // 1. External symlink
      const externalDir = join(baseDir, "external");
      const symlinkCaseDir = join(baseDir, "symlink-cases");
      await mkdir(externalDir, { recursive: true });
      await mkdir(symlinkCaseDir, { recursive: true });
      const externalFile = join(externalDir, "secret.json");
      await writeFile(externalFile, JSON.stringify({ id: "secret", input: { text: "secret" } }));
      await symlink(externalFile, join(symlinkCaseDir, "escape.json"));
      expect(() => loadLocalProblemCaseBundle(symlinkCaseDir)).toThrow(ProblemCaseSourceError);

      // 2. Symlink loop
      const loopDir = join(baseDir, "loop-cases");
      await mkdir(loopDir, { recursive: true });
      await symlink(loopDir, join(loopDir, "self-loop"));
      expect(() => loadLocalProblemCaseBundle(loopDir)).toThrow(ProblemCaseSourceError);

      // 3. Max recursion depth
      const deepDir = join(baseDir, "deep-cases");
      let current = deepDir;
      for (let i = 0; i < 4; i += 1) {
        current = join(current, `level-${i}`);
      }
      await mkdir(current, { recursive: true });
      await writeFile(join(current, "case.json"), JSON.stringify({ id: "deep", input: { text: "deep" } }));
      expect(() => loadLocalProblemCaseBundle(deepDir, { maxDepth: 2 })).toThrow(ProblemCaseSourceError);
      expect(loadLocalProblemCaseBundle(deepDir, { maxDepth: 5 }).files).toHaveLength(1);

      // 4. Max file count
      const manyDir = join(baseDir, "many-cases");
      await mkdir(manyDir, { recursive: true });
      for (let i = 0; i < 3; i += 1) {
        await writeFile(join(manyDir, `case-${i}.json`), JSON.stringify({ id: `c-${i}`, input: { text: "ok" } }));
      }
      expect(() => loadLocalProblemCaseBundle(manyDir, { maxFiles: 2 })).toThrow(ProblemCaseSourceError);

      // 5. Max file size
      const bigDir = join(baseDir, "big-cases");
      await mkdir(bigDir, { recursive: true });
      await writeFile(
        join(bigDir, "big.json"),
        JSON.stringify({ id: "big", input: { text: "x".repeat(512) } }),
      );
      expect(() => loadLocalProblemCaseBundle(bigDir, { maxFileBytes: 128 })).toThrow(ProblemCaseSourceError);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  test("public /tools/geogebra-assets-v2/ rejects .. segments, prefix sibling escapes, and symlink escapes", async () => {
    const parentDir = await mkdtemp(join(tmpdir(), "geochat-ggb-assets-"));
    try {
      const assetRoot = join(parentDir, "geogebra");
      const siblingRoot = join(parentDir, "geogebra-secret");
      await mkdir(join(assetRoot, "subdir"), { recursive: true });
      await mkdir(siblingRoot, { recursive: true });

      await writeFile(join(assetRoot, "ok.js"), "console.log('ok');");
      await writeFile(join(assetRoot, "subdir", "nested.js"), "console.log('nested');");
      await writeFile(join(siblingRoot, "secret.js"), "console.log('SECRET');");
      await symlink(join(siblingRoot, "secret.js"), join(assetRoot, "escape-symlink.js"));
      await symlink(join(siblingRoot, "does-not-exist.js"), join(assetRoot, "dangling-symlink.js"));

      const { rawHandleRequest } = await createHttpHarness({ geogebraAssetRoot: assetRoot });

      // Valid asset succeeds
      const ok = await rawHandleRequest(new Request("http://127.0.0.1:17365/tools/geogebra-assets-v2/ok.js"));
      expect(ok.status).toBe(200);
      expect(await ok.text()).toContain("ok");

      // Encoded ..%2f traversal to prefix sibling directory rejected with 400
      const siblingTraversal = await rawHandleRequest(
        new Request("http://127.0.0.1:17365/tools/geogebra-assets-v2/..%2fgeogebra-secret%2fsecret.js"),
      );
      expect(siblingTraversal.status).toBe(400);
      expect(await siblingTraversal.json()).toMatchObject({ error: "invalid_asset_path" });

      // Raw .. segment inside subpath rejected before normalization
      const nestedDotDot = await rawHandleRequest(
        new Request("http://127.0.0.1:17365/tools/geogebra-assets-v2/subdir%2f..%2fok.js"),
      );
      expect(nestedDotDot.status).toBe(400);
      expect(await nestedDotDot.json()).toMatchObject({ error: "invalid_asset_path" });

      // Symlink escaping to prefix sibling directory rejected with 400
      const symlinkEscape = await rawHandleRequest(
        new Request("http://127.0.0.1:17365/tools/geogebra-assets-v2/escape-symlink.js"),
      );
      expect(symlinkEscape.status).toBe(400);
      expect(await symlinkEscape.json()).toMatchObject({ error: "invalid_asset_path" });

      // Dangling symlink returns clean 404
      const dangling = await rawHandleRequest(
        new Request("http://127.0.0.1:17365/tools/geogebra-assets-v2/dangling-symlink.js"),
      );
      expect(dangling.status).toBe(404);
      expect(await dangling.json()).toMatchObject({ error: "asset_not_found" });

      // Directory request returns 404
      const dirRes = await rawHandleRequest(
        new Request("http://127.0.0.1:17365/tools/geogebra-assets-v2/subdir"),
      );
      expect(dirRes.status).toBe(404);
    } finally {
      await rm(parentDir, { recursive: true, force: true });
    }
  });

  test("cross-scope message upsert with colliding message.id returns 409 and never overwrites the other scope", async () => {
    const { request } = await createHttpHarness({
      authenticatedDataScope: async (req) => ({
        scope: { ownerUserId: req.headers.get("x-test-owner-user-id") || null },
      }),
    });

    const convA = `conv-a-${crypto.randomUUID()}`;
    const convB = `conv-b-${crypto.randomUUID()}`;
    const sharedMessageId = `msg-shared-${crypto.randomUUID()}`;

    const createA = await request(`/v1/conversations/${encodeURIComponent(convA)}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-owner-user-id": "user-alpha",
      },
      body: JSON.stringify({
        conversationId: convA,
        message: {
          id: sharedMessageId,
          role: "user",
          content: "Alpha private content",
          createdAt: "2026-06-06T01:00:00.000Z",
          payload: {
            schemaVersion: 1,
            id: sharedMessageId,
            role: "user",
            content: "Alpha private content",
            createdAt: "2026-06-06T01:00:00.000Z",
          },
        },
      }),
    });
    expect(createA.status).toBe(201);

    // Scope B tries to write into its own conversation using Alpha's message ID
    const collisionB = await request(`/v1/conversations/${encodeURIComponent(convB)}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-owner-user-id": "user-beta",
      },
      body: JSON.stringify({
        conversationId: convB,
        message: {
          id: sharedMessageId,
          role: "user",
          content: "OVERWRITTEN BY BETA",
          createdAt: "2026-06-06T02:00:00.000Z",
          payload: {
            schemaVersion: 1,
            id: sharedMessageId,
            role: "user",
            content: "OVERWRITTEN BY BETA",
            createdAt: "2026-06-06T02:00:00.000Z",
          },
        },
      }),
    });
    expect(collisionB.status).toBe(409);
    expect(collisionB.json).toMatchObject({ error: "conflict" });

    // Scope B's conversation must NOT have been created (atomic transaction rollback)
    const detailB = await request(`/v1/conversations/${encodeURIComponent(convB)}`, {
      headers: { "x-test-owner-user-id": "user-beta" },
    });
    expect(detailB.status).toBe(404);

    // Scope A's message must remain completely untouched
    const detailA = await request(`/v1/conversations/${encodeURIComponent(convA)}`, {
      headers: { "x-test-owner-user-id": "user-alpha" },
    });
    expect(detailA.status).toBe(200);
    expect(detailA.json.conversation.messages).toHaveLength(1);
    expect(detailA.json.conversation.messages[0]).toMatchObject({
      id: sharedMessageId,
      conversationId: convA,
      content: "Alpha private content",
    });

    // Updating the same message within Scope A's own conversation still works
    const updateA = await request(`/v1/conversations/${encodeURIComponent(convA)}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-owner-user-id": "user-alpha",
      },
      body: JSON.stringify({
        conversationId: convA,
        message: {
          id: sharedMessageId,
          role: "user",
          content: "Alpha updated content",
          createdAt: "2026-06-06T01:00:00.000Z",
          payload: {
            schemaVersion: 1,
            id: sharedMessageId,
            role: "user",
            content: "Alpha updated content",
            createdAt: "2026-06-06T01:00:00.000Z",
          },
        },
      }),
    });
    expect(updateA.status).toBe(201);
    expect(updateA.json.conversation.messages[0].content).toBe("Alpha updated content");
  });

  test("pre-stream failure in native-chat releases continuation lease immediately and unregisters active run", async () => {
    const { context, request } = await createHttpHarness();
    const conversationId = `conv-prestream-${crypto.randomUUID()}`;
    const runId = `run-prestream-${crypto.randomUUID()}`;
    const user = makeUserMessage(`user-${runId}`, "画一个圆。");
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "ok" },
            { type: "text-end", id: "t1" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
          ],
        }),
      }),
    });

    const dependencies: NativeChatDependencies = {
      runs: context.repositories.agentRuns,
      conversations: context.repositories.conversations,
      blackboard: context.repositories.blackboard,
      activeRuns: context.activeRuns,
      selectSkills: async () => {
        throw new Error("skill selector crashed unexpectedly");
      },
    };

    const failedResponse = await createNativeChatResponse(
      makeNativeRequest([user], { conversationId, runId }),
      dependencies,
      { model, dataScope: { ownerUserId: null }, clientSessionId: "test-installation" },
    );
    expect(failedResponse.status).toBe(500);
    expect(context.activeRuns.has(runId)).toBe(false);

    const ledger = await context.repositories.agentRuns.getLedger(runId);
    expect(ledger).toBeDefined();
    expect(ledger?.status).toBe("failed");
    expect(ledger?.continuationLeaseId).toBeNull();
    expect(ledger?.continuationLeaseExpiresAt).toBeNull();
    expect(nativeRunLeaseIsActive(ledger!)).toBe(false);

    // Recovery cancel must NOT hit 409 agent_run_active
    const recoveryCancel = await request(`/v1/agent-runs/${encodeURIComponent(runId)}/cancel?source=recovery`, {
      method: "POST",
    });
    expect(recoveryCancel.status).toBe(200);

    // A retry with a fresh runId on the same conversation succeeds immediately
    const retryRunId = `run-prestream-retry-${crypto.randomUUID()}`;
    const retryResponse = await createNativeChatResponse(
      makeNativeRequest([user], { conversationId, runId: retryRunId }),
      {
        ...dependencies,
        selectSkills: async () => ({
          status: "disabled",
          curriculumNodes: [],
          selectedSkills: [],
          enabledAdvancedTools: [],
          selectorReason: "disabled in test",
          injectedContext: "",
        }),
      },
      { model, dataScope: { ownerUserId: null }, clientSessionId: "test-installation" },
    );
    expect(retryResponse.status).toBe(200);
    await retryResponse.text();
    expect(context.activeRuns.has(retryRunId)).toBe(false);
  });

  test("aborting during pre-stream selectSkills forwards abortSignal and releases lease so same-runId retry does not hit 409", async () => {
    const { context } = await createHttpHarness();
    const conversationId = `conv-prestream-abort-${crypto.randomUUID()}`;
    const runId = `run-prestream-abort-${crypto.randomUUID()}`;
    const user = makeUserMessage(`user-${runId}`, "画一个三角形。");
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "完成" },
            { type: "text-end", id: "t1" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
          ],
        }),
      }),
    });

    const abortController = new AbortController();
    let observedSignal: AbortSignal | undefined;

    const abortedResponse = await createNativeChatResponse(
      makeNativeRequest([user], { conversationId, runId }),
      {
        runs: context.repositories.agentRuns,
        conversations: context.repositories.conversations,
        blackboard: context.repositories.blackboard,
        activeRuns: context.activeRuns,
        selectSkills: async (input) => {
          observedSignal = input.abortSignal;
          return await new Promise((_, reject) => {
            input.abortSignal?.addEventListener("abort", () => {
              reject(input.abortSignal?.reason ?? new DOMException("Aborted", "AbortError"));
            }, { once: true });
            queueMicrotask(() => abortController.abort());
          });
        },
      },
      {
        model,
        abortSignal: abortController.signal,
        dataScope: { ownerUserId: null },
        clientSessionId: "test-installation",
      },
    );

    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(true);
    expect(abortedResponse.status).toBe(499);
    expect(context.activeRuns.has(runId)).toBe(false);

    const ledgerAfterAbort = await context.repositories.agentRuns.getLedger(runId);
    expect(ledgerAfterAbort?.status).toBe("running");
    expect(ledgerAfterAbort?.continuationLeaseId).toBeNull();
    expect(ledgerAfterAbort?.continuationLeaseExpiresAt).toBeNull();

    // Immediate retry with the EXACT SAME runId succeeds (no 409 lease conflict)
    const retryResponse = await createNativeChatResponse(
      makeNativeRequest([user], { conversationId, runId }),
      {
        runs: context.repositories.agentRuns,
        conversations: context.repositories.conversations,
        blackboard: context.repositories.blackboard,
        activeRuns: context.activeRuns,
        selectSkills: async () => ({
          status: "disabled",
          curriculumNodes: [],
          selectedSkills: [],
          enabledAdvancedTools: [],
          selectorReason: "disabled in test",
          injectedContext: "",
        }),
      },
      { model, dataScope: { ownerUserId: null }, clientSessionId: "test-installation" },
    );
    expect(retryResponse.status).toBe(200);
    await retryResponse.text();
    const finalLedger = await context.repositories.agentRuns.getLedger(runId);
    expect(finalLedger?.status).toBe("succeeded");
  });

  test("POST /v1/agent-runs/:id/cancel aborts live AbortSignal in ActiveRunRegistry and SSE cancel produces no unhandled rejections", async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      const { context, request } = await createHttpHarness();
      const conversationId = `conv-live-cancel-${crypto.randomUUID()}`;
      const runId = `run-live-cancel-${crypto.randomUUID()}`;
      const user = makeUserMessage(`user-${runId}`, "构造一个复杂的几何图形。");

      let modelAbortSignal: AbortSignal | undefined;
      let resolveStreamStarted!: () => void;
      const streamStarted = new Promise<void>((resolve) => {
        resolveStreamStarted = resolve;
      });

      const liveModel = new MockLanguageModelV3({
        doStream: async (options) => {
          modelAbortSignal = options.abortSignal;
          resolveStreamStarted();
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "text-start", id: "live-1" });
              controller.enqueue({ type: "text-delta", id: "live-1", delta: "正在构造..." });
              const onAbort = () => {
                try {
                  controller.error(options.abortSignal?.reason ?? new DOMException("Aborted", "AbortError"));
                } catch {
                  // Stream already closed/errored
                }
              };
              if (options.abortSignal?.aborted) {
                onAbort();
              } else {
                options.abortSignal?.addEventListener("abort", onAbort, { once: true });
              }
            },
          });
          return { stream: stream as never };
        },
      });

      const chatResponse = await createNativeChatResponse(
        makeNativeRequest([user], { conversationId, runId }),
        {
          runs: context.repositories.agentRuns,
          conversations: context.repositories.conversations,
          blackboard: context.repositories.blackboard,
          activeRuns: context.activeRuns,
          selectSkills: async () => ({
            status: "disabled",
            curriculumNodes: [],
            selectedSkills: [],
            enabledAdvancedTools: [],
            selectorReason: "disabled in test",
            injectedContext: "",
          }),
        },
        {
          model: liveModel,
          dataScope: { ownerUserId: null },
          clientSessionId: "test-installation",
        },
      );

      expect(chatResponse.status).toBe(200);
      const reader = chatResponse.body!.getReader();
      // Pull at least once to start the underlying stream
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      await streamStarted;

      expect(context.activeRuns.has(runId)).toBe(true);
      expect(modelAbortSignal).toBeDefined();
      expect(modelAbortSignal?.aborted).toBe(false);

      // Cancel via HTTP route
      const cancelRes = await request(`/v1/agent-runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
      });
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.json.run).toMatchObject({
        runId,
        status: "cancelled",
        error: "Stopped by user.",
      });

      // Live upstream AbortSignal must be aborted immediately
      expect(modelAbortSignal?.aborted).toBe(true);

      // Cancel the SSE reader to simulate client disconnect / SSE cancellation
      await reader.cancel("client cancelled");
      // Allow any async onEnd / persistence promises to settle
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(context.activeRuns.has(runId)).toBe(false);
      const ledger = await context.repositories.agentRuns.getLedger(runId);
      expect(ledger?.status).toBe("cancelled");
      expect(ledger?.continuationLeaseId).toBeNull();

      // Also directly verify gateNativeChatTerminalEvents does not emit unhandledRejection
      // when terminalPersistence rejects after SSE stream cancellation.
      let rejectTerminal!: (err: Error) => void;
      const terminalPromise = new Promise<{ status: "cancelled"; error: string | null }>((_, reject) => {
        rejectTerminal = reject;
      });
      const sseBody = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: {\"type\":\"text-delta\",\"delta\":\"hi\"}\n\n"));
        },
      });
      const gated = gateNativeChatTerminalEvents(new Response(sseBody), terminalPromise);
      await gated.body!.cancel();
      rejectTerminal(new Error("simulated CAS conflict after cancel"));
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(unhandledRejections).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  test("ActiveRunRegistry links parentSignal and avoids stale unregister clobbering", () => {
    const registry = createActiveRunRegistry();
    const parent = new AbortController();
    const first = registry.register("run-1", parent.signal);
    expect(registry.has("run-1")).toBe(true);
    expect(first.signal.aborted).toBe(false);

    parent.abort("parent-aborted");
    expect(first.signal.aborted).toBe(true);
    expect(first.signal.reason).toBe("parent-aborted");

    const second = registry.register("run-1");
    // Unregistering the older controller must NOT remove the newer registration
    registry.unregister("run-1", first);
    expect(registry.has("run-1")).toBe(true);

    expect(registry.abort("run-1")).toBe(true);
    expect(second.signal.aborted).toBe(true);
    registry.unregister("run-1", second);
    expect(registry.has("run-1")).toBe(false);
    expect(registry.abort("run-1")).toBe(false);
  });
});
