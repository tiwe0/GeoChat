import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import type { UIMessage } from "ai";
import { createAgentRunLedger } from "@geochat-ai/app";
import { agentModelListRequest } from "../packages/app/src/model-discovery";
import { createDatabase } from "../backend/src/db/client";
import { initialMigration } from "../backend/src/db/migrations/0001_initial";
import { runSqliteMigrations } from "../backend/src/db/migrations";
import { createProblemBankRepository } from "../backend/src/db/problem-bank-repository";
import { filterAgentErrorEventsForScope, filterAgentRunsForScope } from "../backend/src/http/agent-run-scope";
import { readBoundedJson } from "../backend/src/http/response";
import { readBackendHttpSecurity } from "../backend/src/http/security";
import { createCredentialResolverFromEnvironment } from "../backend/src/credentials/resolver";
import { createBackendLanguageModel, createCredentialBoundFetch } from "../backend/src/agent/ai-sdk-models";
import { createNativeChatResponse, type NativeChatDependencies, type NativeChatRequest } from "../backend/src/agent/native-chat";
import { gateNativeChatTerminalEvents } from "../backend/src/agent/ai-sdk-sse-transport";
import { createHttpHarness } from "./agent-harness-http-utils";

const CREDENTIAL_REF = "9db97593-5568-40fa-b800-8d0febc67907";
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function createTrackedTempDir(label: string): string {
  const directory = mkdtempSync(join(tmpdir(), `geochat-wave4a-${label}-`));
  temporaryDirectories.push(directory);
  return directory;
}

function temporaryDatabasePath(label: string): string {
  return join(createTrackedTempDir(label), `${label}.sqlite`);
}

function makeNativeRequest(messages: UIMessage[], overrides: Partial<NativeChatRequest> = {}): NativeChatRequest {
  return {
    messages,
    runId: `wave4a-run-${crypto.randomUUID()}`,
    conversationId: `wave4a-conv-${crypto.randomUUID()}`,
    model: {
      provider: "deepseek",
      model: "deepseek-chat",
      credentialRef: CREDENTIAL_REF,
    },
    locale: "zh-CN",
    thinking: false,
    ...overrides,
  };
}

describe("Wave 4A: SQLite migrations, indexes & foreign keys", () => {
  test("creates migration 0002 indexes, enables PRAGMA foreign_keys, and upgrades legacy clean_slate v1 DBs", () => {
    const dbPath = temporaryDatabasePath("migrations-v2");
    const db = createDatabase({ databasePath: dbPath });
    try {
      const fkRow = (db as unknown as { $client: Database }).$client
        .query("PRAGMA foreign_keys")
        .get() as { foreign_keys: number };
      expect(fkRow.foreign_keys).toBe(1);

      const indexNames = new Set(
        ((db as unknown as { $client: Database }).$client
          .query(`PRAGMA index_list("agent_run_ledgers")`)
          .all() as Array<{ name: string }>)
          .map((row) => row.name)
      );
      expect(indexNames.has("agent_run_ledgers_conversation_status_idx")).toBe(true);
      expect(indexNames.has("agent_run_ledgers_started_at_idx")).toBe(true);
    } finally {
      db.close();
    }

    // Existing DB with version 1 recorded as clean_slate_<sha256> upgrades cleanly to version 2.
    const upgradePath = temporaryDatabasePath("clean-slate-upgrade");
    const legacySqlite = new Database(upgradePath);
    try {
      const legacyHashName = `clean_slate_${"a".repeat(64)}`;
      legacySqlite.run(`
        CREATE TABLE _geochat_schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at INTEGER NOT NULL
        )
      `);
      initialMigration.up(legacySqlite);
      legacySqlite
        .query("INSERT INTO _geochat_schema_migrations (version, name, applied_at) VALUES (1, ?, ?)")
        .run(legacyHashName, 1_700_000_000_000);

      runSqliteMigrations(legacySqlite);

      expect(
        legacySqlite.query("SELECT version, name FROM _geochat_schema_migrations ORDER BY version").all()
      ).toEqual([
        { version: 1, name: legacyHashName },
        { version: 2, name: "0002_indexes_and_constraints" },
      ]);
      const upgradedIndexes = new Set(
        (legacySqlite.query(`PRAGMA index_list("agent_run_ledgers")`).all() as Array<{ name: string }>)
          .map((row) => row.name)
      );
      expect(upgradedIndexes.has("agent_run_ledgers_conversation_status_idx")).toBe(true);
      expect(upgradedIndexes.has("agent_run_ledgers_started_at_idx")).toBe(true);
    } finally {
      legacySqlite.close();
    }
  });
});

describe("Wave 4A: Batch scope filtering without N+1", () => {
  test("batch-resolves conversation ownership in one call across multiple runs and error events", async () => {
    const { context, close } = await createHttpHarness();
    try {
      const now = new Date().toISOString();
      const upsertConv = async (conversationId: string, ownerUserId: string | null) => {
        await context.repositories.conversations.upsertConversationMessage({
          conversationId,
          message: {
            id: `${conversationId}-m1`,
            role: "user",
            content: `hello ${conversationId}`,
            createdAt: now,
            payload: {
              schemaVersion: 1,
              id: `${conversationId}-m1`,
              role: "user",
              content: `hello ${conversationId}`,
              createdAt: now,
            },
          },
        }, { ownerUserId });
      };

      await upsertConv("conv-alice-1", "alice");
      await upsertConv("conv-alice-2", "alice");
      await upsertConv("conv-bob-1", "bob");
      await upsertConv("conv-anon-1", null);

      const ledgers = ["conv-alice-1", "conv-alice-2", "conv-bob-1", "conv-anon-1", "conv-missing"].map((conversationId, index) =>
        createAgentRunLedger({
          runId: `batch-run-${index}`,
          conversationId,
          model: { provider: "openai", model: "gpt-5.5", credentialRef: "cred-openai" },
          prompt: `prompt-${index}`,
          attachmentCount: 0,
          startedAt: now,
        })
      );
      for (const ledger of ledgers) {
        await context.repositories.agentRuns.saveLedger(ledger);
      }

      let singleLookupCalls = 0;
      let batchLookupCalls = 0;
      const originalSingle = context.repositories.conversations.getConversationOwnerUserId.bind(context.repositories.conversations);
      const originalBatch = context.repositories.conversations.getConversationOwnersByIds.bind(context.repositories.conversations);
      context.repositories.conversations.getConversationOwnerUserId = async (id) => {
        singleLookupCalls += 1;
        return originalSingle(id);
      };
      context.repositories.conversations.getConversationOwnersByIds = async (ids) => {
        batchLookupCalls += 1;
        return originalBatch(ids);
      };

      const aliceRuns = await filterAgentRunsForScope(ledgers, { ownerUserId: "alice" }, context);
      expect(aliceRuns.map((run) => run.conversationId)).toEqual(["conv-alice-1", "conv-alice-2"]);
      expect(singleLookupCalls).toBe(0);
      expect(batchLookupCalls).toBe(1);

      const anonRuns = await filterAgentRunsForScope(ledgers, { ownerUserId: null }, context);
      expect(anonRuns.map((run) => run.conversationId)).toEqual(["conv-anon-1", "conv-missing"]);
      expect(singleLookupCalls).toBe(0);
      expect(batchLookupCalls).toBe(2);

      const errorEvents = ledgers.map((ledger, index) => ({
        eventId: `ev-${index}`,
        runId: ledger.runId,
        conversationId: index === 0 ? null : ledger.conversationId,
        source: "run" as const,
        code: "run_failed",
        severity: "error" as const,
        message: "boom",
        modelProvider: "openai",
        modelId: "gpt-5.5",
        toolCallId: null,
        toolName: null,
        createdAt: now,
        payload: {},
      }));
      const aliceEvents = await filterAgentErrorEventsForScope(errorEvents, { ownerUserId: "alice" }, context);
      expect(aliceEvents.map((event) => event.runId)).toEqual(["batch-run-0", "batch-run-1"]);
      expect(singleLookupCalls).toBe(0);
      expect(batchLookupCalls).toBe(3);
    } finally {
      close();
    }
  });
});

describe("Wave 4A: Problem bank SQL filtering, pagination & stale re-import pruning", () => {
  test("filters and paginates in SQL and prunes removed tags, topics, and set items on re-import", async () => {
    const casesDir = createTrackedTempDir("cases");
    const dbPath = temporaryDatabasePath("problem-bank");
    const db = createDatabase({ databasePath: dbPath });
    try {
      await writeFile(
        join(casesDir, "p1.json"),
        JSON.stringify({
          id: "p1",
          title: "Circle Tangency Alpha",
          input: { text: "Find the tangent to circle O." },
          tags: ["plane-geometry", "stale-tag", "visual-candidate"],
          difficulty: "easy",
          taskType: "construct",
          metadata: { sourceQuestionType: "open_ended", sourceYear: "2025", sourceTopics: ["circle", "stale-topic"], visualPotential: true },
        })
      );
      await writeFile(
        join(casesDir, "p2.json"),
        JSON.stringify({
          id: "p2",
          title: "Algebra Inequality Beta",
          input: { text: "Solve x^2 - 4x + 3 < 0." },
          tags: ["algebra"],
          difficulty: "hard",
          taskType: "solve",
          metadata: { sourceQuestionType: "mcq", sourceYear: "2024", sourceTopics: ["inequality"], visualPotential: false },
        })
      );
      await writeFile(
        join(casesDir, "p3.json"),
        JSON.stringify({
          id: "p3",
          title: "Ellipse Focus Gamma",
          input: { text: "Construct the foci of an ellipse." },
          tags: ["analytic-geometry", "visual-candidate"],
          difficulty: "medium",
          taskType: "draw",
          metadata: { sourceQuestionType: "open_ended", sourceYear: "2026", sourceTopics: ["ellipse"], visualPotential: true },
        })
      );

      const repo = createProblemBankRepository({ requestedDriver: "sqlite", sqlitePath: dbPath, migrationsSchema: "sqlite" }, db);
      const firstImport = await repo.importFromCases(casesDir);
      expect(firstImport.imported).toBe(3);
      expect(firstImport.skipped).toBe(false);

      // SQL pagination & filtering
      const page1 = await repo.listProblemsForSet("curated-agent", { limit: 2, offset: 0 });
      expect(page1.total).toBe(3);
      expect(page1.problems).toHaveLength(2);
      const page2 = await repo.listProblemsForSet("curated-agent", { limit: 2, offset: 2 });
      expect(page2.total).toBe(3);
      expect(page2.problems).toHaveLength(1);
      expect(page2.problems[0]?.id).not.toBe(page1.problems[0]?.id);
      expect(page2.problems[0]?.id).not.toBe(page1.problems[1]?.id);

      const visualOnly = await repo.listProblemsForSet("curated-agent", { visualOnly: true });
      expect(visualOnly.total).toBe(2);
      expect(visualOnly.problems.map((p) => p.id).sort()).toEqual(["p1", "p3"]);

      const byTopic = await repo.listProblemsForSet("curated-agent", { topic: "ellipse" });
      expect(byTopic.total).toBe(1);
      expect(byTopic.problems[0]?.id).toBe("p3");

      const byQuery = await repo.listProblemsForSet("curated-agent", { query: "tangency" });
      expect(byQuery.total).toBe(1);
      expect(byQuery.problems[0]?.id).toBe("p1");

      // Re-import with updated tags/topics and removed problem p2 -> stale rows must be pruned
      await writeFile(
        join(casesDir, "p1.json"),
        JSON.stringify({
          id: "p1",
          title: "Circle Tangency Alpha Updated",
          input: { text: "Find the tangent to circle O." },
          tags: ["plane-geometry", "fresh-tag"],
          difficulty: "easy",
          taskType: "construct",
          metadata: { sourceQuestionType: "open_ended", sourceYear: "2025", sourceTopics: ["circle"], visualPotential: false },
        })
      );
      await writeFile(join(casesDir, "p2.json"), JSON.stringify({ ignored: true }));

      const secondImport = await repo.importFromCases(casesDir);
      expect(secondImport.imported).toBe(2);
      expect(secondImport.skipped).toBe(false);

      const p1Detail = await repo.getProblemDetail("p1");
      expect([...(p1Detail?.tags ?? [])].sort()).toEqual(["fresh-tag", "plane-geometry"]);
      expect(p1Detail?.tags).not.toContain("stale-tag");
      expect(p1Detail?.topics).toEqual(["circle"]);
      expect(p1Detail?.topics).not.toContain("stale-topic");

      const curatedAfter = await repo.listProblemsForSet("curated-agent");
      expect(curatedAfter.total).toBe(2);
      expect(curatedAfter.problems.map((p) => p.id).sort()).toEqual(["p1", "p3"]);

      const visualAfter = await repo.listProblemsForSet("visual-candidates");
      expect(visualAfter.total).toBe(1);
      expect(visualAfter.problems.map((p) => p.id)).toEqual(["p3"]);
    } finally {
      db.close();
    }
  });
});

describe("Wave 4A: Bounded JSON, CORP scoping, health version, JS caching & error sanitization", () => {
  test("readBoundedJson rejects oversized payloads (413) and distinguishes empty vs malformed JSON (400)", async () => {
    const oversized = await readBoundedJson(
      new Request("http://127.0.0.1/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ data: "x".repeat(64) }),
      }),
      32
    );
    expect(oversized).toEqual({ status: "too_large" });

    const malformed = await readBoundedJson(
      new Request("http://127.0.0.1/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad json",
      }),
      1024
    );
    expect(malformed).toEqual({ status: "invalid" });

    const empty = await readBoundedJson(
      new Request("http://127.0.0.1/test", { method: "POST" }),
      1024
    );
    expect(empty).toEqual({ status: "empty" });

    // Benchmark action route returns 400 on malformed JSON instead of coercing to {}
    const { request, close } = await createHttpHarness();
    try {
      const created = await request("/v1/benchmark-runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          suiteId: "s",
          suiteVersion: "1",
          suiteHash: "h",
          configHash: "c",
          totalCases: 1,
          config: {},
        }),
      });
      const runId = created.json.run.id as string;

      const badCancel = await request(`/v1/benchmark-runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not-valid-json",
      });
      expect(badCancel.status).toBe(400);

      const oversizedCancel = await request(`/v1/benchmark-runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(5 * 1024 * 1024),
        },
        body: "{}",
      });
      expect(oversizedCancel.status).toBe(413);

      // Empty body on cancel still succeeds cleanly
      const emptyCancel = await request(`/v1/benchmark-runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
      });
      expect(emptyCancel.status).toBe(200);
      expect(emptyCancel.json.run.status).toBe("cancelled");
    } finally {
      close();
    }
  });

  test("scopes Cross-Origin-Resource-Policy: cross-origin to GeoGebra assets, syncs /health version, caches JS, and sanitizes 500s", async () => {
    const assetDir = createTrackedTempDir("assets");
    const jsPath = join(assetDir, "sample.js");
    await writeFile(jsPath, "const x = 1;\n//# sourceMappingURL=https://remote.example/sample.js.map\n");

    const { context, request, handleRequest, close } = await createHttpHarness({ geogebraAssetRoot: assetDir });
    try {
      const health = await request("/health");
      expect(health.status).toBe(200);
      const expectedVersion = (JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { version: string }).version;
      expect(health.json.version).toBe(expectedVersion);
      expect(health.response.headers.get("cross-origin-resource-policy")).toBeNull();

      const skills = await request("/v1/skills");
      expect(skills.status).toBe(200);
      expect(skills.response.headers.get("cross-origin-resource-policy")).toBeNull();

      const asset1 = await handleRequest(new Request("http://127.0.0.1:17365/tools/geogebra-assets-v2/sample.js"));
      expect(asset1.status).toBe(200);
      expect(asset1.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
      expect(await asset1.text()).toBe("const x = 1;\n");

      // Update file content + mtime -> cache invalidates automatically
      await writeFile(jsPath, "const x = 2;\n//# sourceMappingURL=https://remote.example/sample2.js.map\n");
      const future = new Date(Date.now() + 5_000);
      await utimes(jsPath, future, future);
      const asset2 = await handleRequest(new Request("http://127.0.0.1:17365/tools/geogebra-assets-v2/sample.js"));
      expect(asset2.status).toBe(200);
      expect(await asset2.text()).toBe("const x = 2;\n");

      // Uncaught 500 error returns generic message without leaking internal SQLite details
      context.repositories.conversations.listConversations = async () => {
        throw new Error("SQLITE_CORRUPT: /Users/secret/path/geochat.sqlite");
      };
      const failed = await request("/v1/conversations");
      expect(failed.status).toBe(500);
      expect(failed.json).toEqual({
        error: "internal_error",
        message: "Unexpected backend error",
      });
      expect(JSON.stringify(failed.json)).not.toContain("SQLITE_CORRUPT");
    } finally {
      close();
    }
  });
});

describe("Wave 4A: Security hardening (auth host, SSRF loopback ports, Google API key header)", () => {
  test("rejects AUTH_MODE=disabled on non-loopback hosts and permits loopback hosts", () => {
    expect(() => readBackendHttpSecurity({
      GEOCHAT_DESKTOP_BACKEND_AUTH_MODE: "disabled",
      GEOCHAT_DESKTOP_BACKEND_HOST: "0.0.0.0",
    })).toThrow("only allowed on loopback hosts");

    expect(() => readBackendHttpSecurity({
      GEOCHAT_DESKTOP_BACKEND_AUTH_MODE: "disabled",
      GEOCHAT_DESKTOP_BACKEND_HOST: "192.168.1.25",
    })).toThrow("only allowed on loopback hosts");

    for (const host of ["127.0.0.1", "localhost", "::1"]) {
      expect(readBackendHttpSecurity({
        GEOCHAT_DESKTOP_BACKEND_AUTH_MODE: "disabled",
        GEOCHAT_DESKTOP_BACKEND_HOST: host,
      }).authentication).toEqual({ mode: "disabled" });
    }
  });

  test("blocks provider fetch destinations targeting the credential broker port or backend port", async () => {
    const env = {
      GEOCHAT_CREDENTIAL_BROKER_URL: "http://127.0.0.1:17366/",
      GEOCHAT_CREDENTIAL_BROKER_TOKEN: "broker-token",
      GEOCHAT_DESKTOP_BACKEND_PORT: "17365",
    };

    for (const forbiddenUrl of ["http://127.0.0.1:17366/v1", "http://localhost:17365/v1", "http://[::1]:17366/v1"]) {
      const resolver = createCredentialResolverFromEnvironment(
        env,
        (async () => Response.json({
          schemaVersion: 1,
          secret: "provider-secret",
          provider: "openai",
          protocol: "openai-compatible",
          canonicalBaseUrl: forbiddenUrl,
        })) as unknown as typeof fetch
      );
      await expect(resolver.resolve(CREDENTIAL_REF)).rejects.toMatchObject({
        code: "credential_broker_invalid_response",
      });

      let fetched = false;
      const secureFetch = createCredentialBoundFetch({
        credentialRef: CREDENTIAL_REF,
        credentialResolver: {
          resolve: async () => ({
            schemaVersion: 1,
            secret: "provider-secret",
            provider: "openai",
            protocol: "openai-compatible",
            canonicalBaseUrl: forbiddenUrl,
          }),
        },
        binding: {
          schemaVersion: 1,
          provider: "openai",
          protocol: "openai-compatible",
          canonicalBaseUrl: forbiddenUrl,
        },
        environment: env,
        fetchImplementation: (async () => {
          fetched = true;
          return new Response("unexpected");
        }) as unknown as typeof fetch,
      });
      await expect(secureFetch(`${forbiddenUrl}/chat/completions`)).rejects.toMatchObject({
        code: "credential_destination_blocked",
      });
      expect(fetched).toBe(false);

      await expect(createBackendLanguageModel(
        { provider: "openai", model: "gpt-5.5", credentialRef: CREDENTIAL_REF },
        {
          resolve: async () => ({
            schemaVersion: 1,
            secret: "provider-secret",
            provider: "openai",
            protocol: "openai-compatible",
            canonicalBaseUrl: forbiddenUrl,
          }),
        },
        { environment: env }
      )).rejects.toMatchObject({ code: "credential_destination_blocked" });
    }
  });

  test("Google and custom-Google model discovery send x-goog-api-key header and never put key in query string", () => {
    const google = agentModelListRequest({
      provider: "google",
      secret: "secret-gemini-key",
      canonicalBaseUrl: "https://generativelanguage.googleapis.com",
    });
    expect(google).not.toBeNull();
    expect(google?.url).toBe("https://generativelanguage.googleapis.com/v1beta/models");
    expect(google?.url).not.toContain("key=");
    expect(google?.url).not.toContain("secret-gemini-key");
    expect(google?.headers["x-goog-api-key"]).toBe("secret-gemini-key");

    const customGoogle = agentModelListRequest({
      provider: "custom",
      protocol: "google",
      secret: "secret-custom-gemini",
      canonicalBaseUrl: "https://gemini.proxy.example",
    });
    expect(customGoogle).not.toBeNull();
    expect(customGoogle?.url).toBe("https://gemini.proxy.example/v1beta/models");
    expect(customGoogle?.url).not.toContain("key=");
    expect(customGoogle?.headers["x-goog-api-key"]).toBe("secret-custom-gemini");
  });
});

describe("Wave 4A: Live agent failure events & SSE keepalives", () => {
  test("records live agent failure events immediately without backend restart", async () => {
    const { context, request, close } = await createHttpHarness();
    try {
      const conversationId = `conv-live-fail-${crypto.randomUUID()}`;
      const runId = `run-live-fail-${crypto.randomUUID()}`;
      const user: UIMessage = {
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "trigger failure" }],
      };
      const model = new MockLanguageModelV3({
        doStream: async () => ({
          stream: simulateReadableStream({ chunks: [] }),
        }),
      });
      const dependencies: NativeChatDependencies = {
        runs: context.repositories.agentRuns,
        conversations: context.repositories.conversations,
        blackboard: context.repositories.blackboard,
        activeRuns: context.activeRuns,
        selectSkills: async () => {
          throw new Error("live selector failure");
        },
      };

      const chatResponse = await createNativeChatResponse(
        makeNativeRequest([user], { conversationId, runId }),
        dependencies,
        { model, dataScope: { ownerUserId: null }, clientSessionId: "test-installation" }
      );
      expect(chatResponse.status).toBe(500);

      // Immediately visible via GET /v1/agent-error-events without restarting backend
      const eventsResponse = await request(`/v1/agent-error-events?runId=${encodeURIComponent(runId)}`);
      expect(eventsResponse.status).toBe(200);
      expect(eventsResponse.json.events).toHaveLength(1);
      expect(eventsResponse.json.events[0]).toMatchObject({
        runId,
        conversationId,
        source: "run",
        code: "run_failed",
        severity: "error",
        message: "live selector failure",
      });
    } finally {
      close();
    }
  });

  test("emits SSE keepalive comments during pauses and cleans up timers on close and cancel", async () => {
    const encoder = new TextEncoder();
    const pauseStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await Bun.sleep(55);
        controller.enqueue(encoder.encode(`data: {"type":"text-delta","delta":"hello"}\n\n`));
        controller.enqueue(encoder.encode(`data: [DONE]\n\n`));
        controller.close();
      },
    });
    const gated = gateNativeChatTerminalEvents(
      new Response(pauseStream),
      Promise.resolve({ status: "succeeded", error: null }),
      { keepaliveIntervalMs: 15 }
    );
    const output = await gated.text();
    expect(output).toContain(": keepalive\n\n");
    expect(output).toContain(`"delta":"hello"`);
    expect(output).toContain("data: [DONE]");

    // Verify timer cleans up cleanly on cancel without leaking or throwing
    let cancelled = false;
    const hangingStream = new ReadableStream<Uint8Array>({
      start() {},
      cancel() {
        cancelled = true;
      },
    });
    const gatedCancel = gateNativeChatTerminalEvents(
      new Response(hangingStream),
      new Promise(() => {}),
      {
        keepaliveIntervalMs: 10,
        onCancel: () => {
          cancelled = true;
        },
      }
    );
    const reader = gatedCancel.body!.getReader();
    const firstChunk = await reader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toBe(": keepalive\n\n");
    await reader.cancel("client closed");
    expect(cancelled).toBe(true);
    // Wait past several keepalive intervals to verify no unhandled errors occur from dangling timers
    await Bun.sleep(40);
  });
});
