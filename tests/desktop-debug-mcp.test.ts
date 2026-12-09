import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRunLedger, finishAgentRunLedger } from "@geochat-ai/app";
import { createDatabase } from "../backend/src/db/client";
import { sqliteSchemaContract } from "../backend/src/db/schema";
import { createGeoChatDesktopDebugServer } from "../tools/desktop-debug-mcp/index";
import { redactionContext, redactRow, sanitizeSensitiveText } from "../tools/desktop-debug-mcp/redaction";
import {
  agentRunReviewFromLedgerRow,
  desktopSubmissionEvidence,
  knownTables,
  problemContentForDesktopRun,
  waitForConversationRun
} from "../tools/desktop-debug-mcp/tools";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("desktop debug MCP", () => {
  test("does not advertise the unsupported desktop problem-selection action", () => {
    const { server } = createGeoChatDesktopDebugServer();
    const registeredTools = (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools;

    expect(Object.keys(registeredTools)).not.toContain("select_desktop_problem");
    expect(Object.keys(registeredTools)).toContain("restore_desktop_conversation");
    expect(Object.keys(registeredTools)).toContain("configure_deterministic_test_provider");
    expect(Object.keys(registeredTools)).toContain("clear_deterministic_test_provider");
    expect(Object.keys(registeredTools)).toContain("probe_desktop_real_ui");
  });

  test("queues only the named restricted real-UI operation with its run nonce", async () => {
    const { server, actions } = createGeoChatDesktopDebugServer();
    const result = await callRegisteredTool(server, "probe_desktop_real_ui", {
      nonce: "123e4567-e89b-42d3-a456-426614174000",
      operation: "switch_mode",
      target: "fusion",
    });
    expect(result).toMatchObject({ ok: true, queued: true });
    expect(actions.list(1)[0]).toMatchObject({
      type: "probe_real_ui",
      nonce: "123e4567-e89b-42d3-a456-426614174000",
      operation: "switch_mode",
      target: "fusion",
      status: "queued",
    });
    expect(actions.list(1)[0]).not.toHaveProperty("selector");
    expect(actions.list(1)[0]).not.toHaveProperty("script");
  });

  test("resolves a local problem into the exact content sent through the real chat path", () => {
    expect(problemContentForDesktopRun({ prompt: "  构造一个圆。\n" })).toBe("构造一个圆。");
    expect(() => problemContentForDesktopRun({ title: "Only a title" })).toThrow(/non-empty prompt/);
  });

  test("only trusts submission timestamps correlated to the completed debug action", () => {
    expect(desktopSubmissionEvidence("action-1", {
      debugActionId: "action-1",
      submittedAt: "2026-09-24T08:00:00.000Z"
    })).toEqual({
      debugActionId: "action-1",
      submittedAt: "2026-09-24T08:00:00.000Z",
      submittedAtMs: Date.parse("2026-09-24T08:00:00.000Z")
    });
    expect(desktopSubmissionEvidence("action-1", {
      debugActionId: "another-action",
      submittedAt: "2026-09-24T08:00:00.000Z"
    })).toBeNull();
  });

  test("derives an agent run review from a persisted ledger row payload", () => {
    const run = finishAgentRunLedger(createAgentRunLedger({
      runId: "mcp-review-run",
      conversationId: "mcp-review-conversation",
      model: { provider: "openai", model: "gpt-5.5", credentialRef: "cred-openai" },
      prompt: "构造一个椭圆。",
      attachmentCount: 0,
      startedAt: "2026-06-06T00:00:00.000Z"
    }), {
      status: "succeeded",
      completedAt: "2026-06-06T00:00:01.000Z",
      usage: null,
      error: null
    });

    const review = agentRunReviewFromLedgerRow({ payload: JSON.stringify(run) });

    expect(review).toMatchObject({
      ok: true,
      report: {
        runId: "mcp-review-run",
        verdict: "warn",
        findings: [
          expect.objectContaining({
            role: "critic",
            code: "empty_successful_run"
          })
        ]
      }
    });
  });

  test("reports unavailable reviews for malformed ledger payloads", () => {
    expect(agentRunReviewFromLedgerRow({ payload: "{}" })).toMatchObject({
      ok: false,
      reason: "Agent run ledger payload does not match the current AgentRunLedgerRecord schema."
    });
    expect(agentRunReviewFromLedgerRow({ payload: "{" })).toMatchObject({
      ok: false,
      reason: "Agent run ledger payload is not valid JSON."
    });
  });

  test("keeps knownTables strictly aligned with backend/src/db/schema.ts", () => {
    const schemaTables = Object.keys(sqliteSchemaContract).sort();
    expect([...knownTables].sort() as string[]).toEqual(schemaTables);
    expect(knownTables).toContain("geogebra_documents");
    expect(knownTables).toContain("unified_problem_sources");
    expect(knownTables).toContain("unified_problem_records");
    for (const legacyTable of [
      "messages",
      "users",
      "registration_applications",
      "session_tokens",
      "web_inquiries",
      "agent_run_remote_tool_requests",
      "agent_run_policy_decisions",
      "agent_run_model_steps"
    ]) {
      expect(knownTables as readonly string[]).not.toContain(legacyTable);
    }
  });

  test("redacts secrets consistently with structured-logger while preserving long non-sensitive text", () => {
    const redact = redactionContext({
      databasePath: ":memory:",
      backendBaseUrl: "http://127.0.0.1:17365",
      defaultLimit: 30,
      maxLimit: 200,
      defaultContentLimit: 4_000,
      includeSensitiveByDefault: false
    });
    const longPrefix = "几何构造步骤说明：".repeat(90); // > 600 chars
    const row = redactRow({
      apiKey: "secret-value",
      password_hash: "bcrypt-hash",
      token_hash: "sha256-hash",
      authHeader: "Basic dXNlcjpwYXNz and Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      anthropic: "leak sk-ant-api03-1234567890abcdef",
      google: "leak AIzaSyA1234567890123456789012345",
      aws: "leak AKIAIOSFODNN7EXAMPLE",
      signedUrl: "https://bucket.example.com/file.png?x-amz-signature=deadbeef1234&keep=yes",
      longContent: `${longPrefix} key=sk-ant-api03-9999999999abcdef 结束`,
      binaryBlob: new Uint8Array([1, 2, 3, 4])
    }, redact);

    expect(row.apiKey).toBe("[REDACTED]");
    expect(row.password_hash).toBe("[REDACTED]");
    expect(row.token_hash).toBe("[REDACTED]");
    expect(row.authHeader).toBe("Basic [REDACTED] and Bearer [REDACTED]");
    expect(row.anthropic).toBe("leak [REDACTED]");
    expect(row.google).toBe("leak [REDACTED]");
    expect(row.aws).toBe("leak [REDACTED]");
    expect(row.signedUrl).toBe("https://bucket.example.com/file.png?x-amz-signature=[REDACTED]&keep=yes");
    expect(row.longContent).toContain("几何构造步骤说明：");
    expect(row.longContent).toContain("结束");
    expect(row.longContent).toContain("[REDACTED]");
    expect(row.longContent).not.toContain("sk-ant-api03-9999999999abcdef");
    expect(String(row.binaryBlob)).toBe("[redacted bulky payload]");
  });

  test("redacts secrets in >600-char URLs and unbroken strings without chunk-boundary leaks", () => {
    const longUrl = `https://example.com/${"a".repeat(578)}?token=my_super_secret_value_999`;
    const redactedUrl = sanitizeSensitiveText(longUrl);
    expect(redactedUrl).not.toContain("my_super_secret_value_999");
    expect(redactedUrl).toBe(`https://example.com/${"a".repeat(578)}?token=[REDACTED]`);

    const longUnbroken = `${"x".repeat(196)}sk-ant-1234567890abcdef${"y".repeat(450)}`;
    const redactedUnbroken = sanitizeSensitiveText(longUnbroken);
    expect(redactedUnbroken).not.toContain("sk-ant-1234567890abcdef");
    expect(redactedUnbroken).toContain("[REDACTED]");
    expect(redactedUnbroken.startsWith("x".repeat(196))).toBe(true);
  });

  test("preserves benign URLs containing @ in query or fragment while redacting URL userinfo", () => {
    const queryEmailUrl = "https://example.com?email=alice@example.com";
    const fragmentAtUrl = "https://example.com#section@foo";
    const userinfoUrl = "https://user:pass@example.com/path";

    expect(sanitizeSensitiveText(queryEmailUrl)).toBe(queryEmailUrl);
    expect(sanitizeSensitiveText(fragmentAtUrl)).toBe(fragmentAtUrl);
    expect(sanitizeSensitiveText(userinfoUrl)).toBe("https://[REDACTED]@example.com/path");

    const redact = redactionContext({
      databasePath: ":memory:",
      backendBaseUrl: "http://127.0.0.1:17365",
      defaultLimit: 30,
      maxLimit: 200,
      defaultContentLimit: 4_000,
      includeSensitiveByDefault: false
    });
    const row = redactRow({
      queryEmailUrl,
      fragmentAtUrl,
      userinfoUrl,
    }, redact);

    expect(row.queryEmailUrl).toBe(queryEmailUrl);
    expect(row.fragmentAtUrl).toBe(fragmentAtUrl);
    expect(row.userinfoUrl).toBe("https://[REDACTED]@example.com/path");
  });

  test("accepts mode: 'continuous' in configureGeoGebraAnimation schema and queues the action", async () => {
    const { server, actions } = createGeoChatDesktopDebugServer();
    const registeredTool = (server as unknown as {
      _registeredTools: Record<string, {
        description?: string;
        inputSchema?: { safeParse: (input: unknown) => { success: boolean; data?: Record<string, unknown> } };
      }>;
    })._registeredTools.configureGeoGebraAnimation!;

    const parsed = registeredTool.inputSchema!.safeParse({
      object: "t",
      from: 0,
      to: 10,
      durationMs: 12_000,
      mode: "continuous",
      easing: "linear",
      autoplay: true,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({ object: "t", mode: "continuous" });
    expect(registeredTool.description).toContain("continuous");

    const invalid = registeredTool.inputSchema!.safeParse({
      object: "t",
      from: 0,
      to: 10,
      mode: "unsupported_mode",
    });
    expect(invalid.success).toBe(false);

    const result = await callRegisteredTool(server, "configureGeoGebraAnimation", {
      object: "t",
      from: 0,
      to: 10,
      mode: "continuous",
      autoplay: true,
    });
    expect(result).toMatchObject({ ok: true, queued: true });
    expect(actions.list(1)[0]).toMatchObject({
      type: "execute_geogebra_tool",
      toolName: "configureGeoGebraAnimation",
      args: { object: "t", from: 0, to: 10, mode: "continuous", autoplay: true },
    });
  });

  test("list_failed_agent_runs handles malformed JSON payload without throwing SQLiteError", async () => {
    const directory = mkdtempSync(join(tmpdir(), "geochat-mcp-malformed-ledger-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "desktop.sqlite");
    createDatabase({ databasePath }).close();

    const db = new Database(databasePath);
    try {
      const now = Date.now();
      db.run(
        "insert into agent_run_ledgers (run_id, conversation_id, client_session_id, status, revision, model_provider, model_id, started_at, completed_at, payload) values (?, ?, null, ?, 1, ?, ?, ?, ?, ?)",
        ["malformed-run-1", "broken-conversation", "failed", "openai", "gpt-5.5", now, now + 500, "{broken"]
      );
    } finally {
      db.close(false);
    }

    const previousPath = process.env.GEOCHAT_DESKTOP_MCP_DB_PATH;
    process.env.GEOCHAT_DESKTOP_MCP_DB_PATH = databasePath;
    try {
      const { server } = createGeoChatDesktopDebugServer();
      const failedRuns = await callRegisteredTool(server, "list_failed_agent_runs", {});
      expect(failedRuns).toMatchObject({
        ok: true,
        runs: [
          expect.objectContaining({
            run_id: "malformed-run-1",
            conversation_id: "broken-conversation",
            status: "failed",
            mode: "ai-sdk",
          }),
        ],
      });

      const filteredRuns = await callRegisteredTool(server, "list_failed_agent_runs", {
        toolName: "executeGeoGebraCommands",
      });
      expect(filteredRuns).toMatchObject({ ok: true, runs: [] });
    } finally {
      if (previousPath === undefined) delete process.env.GEOCHAT_DESKTOP_MCP_DB_PATH;
      else process.env.GEOCHAT_DESKTOP_MCP_DB_PATH = previousPath;
    }
  });

  test("list_failed_agent_runs handles non-object elements in payload.tools without throwing SQLiteError", async () => {
    const directory = mkdtempSync(join(tmpdir(), "geochat-mcp-non-object-tools-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "desktop.sqlite");
    createDatabase({ databasePath }).close();

    const db = new Database(databasePath);
    try {
      const now = Date.now();
      const mixedToolsPayload = JSON.stringify({
        mode: "ai-sdk",
        tools: ["bad-string", 42, null, { toolName: "executeGeoGebraCommands" }],
      });
      db.run(
        "insert into agent_run_ledgers (run_id, conversation_id, client_session_id, status, revision, model_provider, model_id, started_at, completed_at, payload) values (?, ?, null, ?, 1, ?, ?, ?, ?, ?)",
        ["mixed-tools-run-1", "mixed-tools-conversation", "failed", "openai", "gpt-5.5", now, now + 500, mixedToolsPayload]
      );
    } finally {
      db.close(false);
    }

    const previousPath = process.env.GEOCHAT_DESKTOP_MCP_DB_PATH;
    process.env.GEOCHAT_DESKTOP_MCP_DB_PATH = databasePath;
    try {
      const { server } = createGeoChatDesktopDebugServer();
      const matchedRuns = await callRegisteredTool(server, "list_failed_agent_runs", {
        toolName: "executeGeoGebraCommands",
      });
      expect(matchedRuns).toMatchObject({
        ok: true,
        runs: [
          expect.objectContaining({
            run_id: "mixed-tools-run-1",
            conversation_id: "mixed-tools-conversation",
            status: "failed",
          }),
        ],
      });

      const unmatchedRuns = await callRegisteredTool(server, "list_failed_agent_runs", {
        toolName: "resetCanvas",
      });
      expect(unmatchedRuns).toMatchObject({ ok: true, runs: [] });
    } finally {
      if (previousPath === undefined) delete process.env.GEOCHAT_DESKTOP_MCP_DB_PATH;
      else process.env.GEOCHAT_DESKTOP_MCP_DB_PATH = previousPath;
    }
  });

  test("queries live schema tables cleanly on a fresh database without legacy tables", async () => {
    const directory = mkdtempSync(join(tmpdir(), "geochat-mcp-fresh-db-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "desktop.sqlite");
    createDatabase({ databasePath }).close();

    const db = new Database(databasePath);
    const now = Date.now();
    const failedRun = finishAgentRunLedger(createAgentRunLedger({
      runId: "failed-run-1",
      conversationId: "fresh-conversation",
      model: { provider: "openai", model: "gpt-5.5", credentialRef: "cred-openai" },
      prompt: "构造一个正三角形。",
      attachmentCount: 0,
      startedAt: new Date(now).toISOString()
    }), {
      status: "failed",
      completedAt: new Date(now + 1000).toISOString(),
      usage: null,
      error: "command failed"
    });
    failedRun.tools.push({
      toolCallId: "tc_1",
      toolName: "executeGeoGebraCommands",
      status: "failed",
      args: { commands: ["Polygon(A,B,C)"] },
      error: "syntax error",
      startedAt: new Date(now + 100).toISOString(),
      completedAt: new Date(now + 200).toISOString(),
      durationMs: 100
    });
    db.run(
      "insert into agent_run_ledgers (run_id, conversation_id, client_session_id, status, revision, model_provider, model_id, started_at, completed_at, payload) values (?, ?, null, ?, 1, ?, ?, ?, ?, ?)",
      ["failed-run-1", "fresh-conversation", "failed", "openai", "gpt-5.5", now, now + 1000, JSON.stringify(failedRun)]
    );
    db.close(false);

    const previousPath = process.env.GEOCHAT_DESKTOP_MCP_DB_PATH;
    process.env.GEOCHAT_DESKTOP_MCP_DB_PATH = databasePath;
    try {
      const { server } = createGeoChatDesktopDebugServer();
      const overview = await callRegisteredTool(server, "get_sqlite_overview", {});
      expect(overview).toMatchObject({ ok: true, geogebraDocuments: 0 });
      const tableCounts = overview.tableCounts as Array<{ table: string; exists: boolean }>;
      expect(tableCounts.every((entry) => entry.exists)).toBe(true);
      expect(tableCounts.map((entry) => entry.table).sort()).toEqual(Object.keys(sqliteSchemaContract).sort());

      const conversationBundle = await callRegisteredTool(server, "get_conversation_debug_bundle", {
        conversationId: "fresh-conversation"
      });
      expect(conversationBundle).toMatchObject({
        ok: true,
        messages: [],
        blackboard: [],
        errors: []
      });
      expect(conversationBundle).not.toHaveProperty("toolRequests");
      expect(conversationBundle).not.toHaveProperty("policyDecisions");
      expect(conversationBundle).not.toHaveProperty("modelSteps");

      const runBundle = await callRegisteredTool(server, "get_agent_run_debug_bundle", {
        runId: "failed-run-1"
      });
      expect(runBundle).toMatchObject({
        ok: true,
        tools: [expect.objectContaining({ toolName: "executeGeoGebraCommands", status: "failed" })],
        errors: []
      });
      expect(runBundle).not.toHaveProperty("toolRequests");
      expect(runBundle).not.toHaveProperty("policyDecisions");
      expect(runBundle).not.toHaveProperty("modelSteps");

      const filteredRuns = await callRegisteredTool(server, "list_failed_agent_runs", {
        toolName: "executeGeoGebraCommands"
      });
      expect(filteredRuns).toMatchObject({
        ok: true,
        runs: [expect.objectContaining({ run_id: "failed-run-1" })]
      });

      const unmatchedRuns = await callRegisteredTool(server, "list_failed_agent_runs", {
        toolName: "resetCanvas"
      });
      expect(unmatchedRuns).toMatchObject({ ok: true, runs: [] });
    } finally {
      if (previousPath === undefined) delete process.env.GEOCHAT_DESKTOP_MCP_DB_PATH;
      else process.env.GEOCHAT_DESKTOP_MCP_DB_PATH = previousPath;
    }
  });

  test("waits for the newly sent conversation run to reach a terminal state", async () => {
    const directory = mkdtempSync(join(tmpdir(), "geochat-mcp-run-wait-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "desktop.sqlite");
    const db = new Database(databasePath);
    db.run("create table agent_run_ledgers (run_id text primary key, conversation_id text not null, status text not null, started_at integer not null, completed_at integer)");
    db.run("insert into agent_run_ledgers values ('old-run', 'conversation-1', 'succeeded', 100, 200)");
    const notBeforeMs = Date.now();
    db.run("insert into agent_run_ledgers values ('new-run', 'conversation-1', 'running', ?, null)", [notBeforeMs + 1]);

    setTimeout(() => {
      db.run("update agent_run_ledgers set status = 'succeeded', completed_at = ? where run_id = 'new-run'", [notBeforeMs + 20]);
      db.close(false);
    }, 30);

    const result = await waitForConversationRun({
      databasePath,
      backendBaseUrl: "http://127.0.0.1:17365",
      defaultLimit: 30,
      maxLimit: 200,
      defaultContentLimit: 4_000,
      includeSensitiveByDefault: false
    }, "conversation-1", notBeforeMs, 1_000, 10);

    expect(result).toEqual({
      run: {
        runId: "new-run",
        status: "succeeded",
        startedAt: notBeforeMs + 1,
        completedAt: notBeforeMs + 20
      },
      timedOut: false
    });
  });
});

async function callRegisteredTool(
  server: unknown,
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const registeredTools = (server as {
    _registeredTools: Record<string, {
      handler: (args: Record<string, unknown>) => Promise<{ structuredContent?: Record<string, unknown> }>;
    }>;
  })._registeredTools;
  const result = await registeredTools[name]!.handler(args);
  return result.structuredContent ?? {};
}
