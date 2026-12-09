import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  verifyAuthenticationBoundary,
  verifyBuiltinSkillsCatalog,
  writePackagedBackendSmokeEvidence,
} from "../scripts/smoke-packaged-backend-runtime.mjs";

describe("packaged backend smoke", () => {
  test("proves missing, incorrect, and injected bearer-token behavior", async () => {
    const seenAuthorization: Array<string | null> = [];
    const token = "packaged-test-token";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const authorization = request.headers.get("authorization");
        seenAuthorization.push(authorization);
        if (authorization !== `Bearer ${token}`) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        return Response.json({ conversations: [] });
      },
    });

    try {
      await expect(
        verifyAuthenticationBoundary(`http://${server.hostname}:${server.port}`, token),
      ).resolves.toEqual({
        missingTokenStatus: 401,
        incorrectTokenStatus: 401,
        authorizedStatus: 200,
      });
      expect(seenAuthorization).toEqual([
        null,
        "Bearer incorrect-packaged-smoke-token",
        `Bearer ${token}`,
      ]);
    } finally {
      server.stop(true);
    }
  });

  test("fails when a protected packaged route accepts an unauthenticated request", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ conversations: [] }),
    });

    try {
      await expect(
        verifyAuthenticationBoundary(`http://${server.hostname}:${server.port}`, "token"),
      ).rejects.toThrow("without authentication");
    } finally {
      server.stop(true);
    }
  });

  test("writes machine-readable evidence without claiming signing or notarization", () => {
    const root = mkdtempSync(join(tmpdir(), "geochat-package-smoke-test-"));
    const path = join(root, "nested", "backend.json");
    const evidence = {
      kind: "geochat-packaged-backend-smoke-evidence",
      status: "complete",
      checks: [{ authentication: { missingTokenStatus: 401, incorrectTokenStatus: 401, authorizedStatus: 200 } }],
    };

    try {
      writePackagedBackendSmokeEvidence(path, evidence);
      const written = JSON.parse(readFileSync(path, "utf8"));
      expect(written).toEqual(evidence);
      expect(written.signing).toBeUndefined();
      expect(written.notarization).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("verifies /v1/skills returns at least 50 built-in skills with bearer auth", async () => {
    const token = "packaged-skills-token";
    const builtInSkills = Array.from({ length: 52 }, (_, index) => ({
      name: `skill-${index + 1}`,
      source: "built-in",
    }));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname !== "/v1/skills") {
          return new Response("not found", { status: 404 });
        }
        if (request.headers.get("authorization") !== `Bearer ${token}`) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        return Response.json({ skills: builtInSkills, count: builtInSkills.length });
      },
    });

    try {
      await expect(
        verifyBuiltinSkillsCatalog(`http://${server.hostname}:${server.port}`, token),
      ).resolves.toEqual({
        status: 200,
        totalCount: 52,
        builtInCount: 52,
      });
    } finally {
      server.stop(true);
    }
  });

  test("fails when /v1/skills returns fewer than 50 built-in skills", async () => {
    const token = "packaged-skills-token";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (request.headers.get("authorization") !== `Bearer ${token}`) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        return Response.json({
          skills: [{ name: "plane-geometry", source: "built-in" }],
          count: 1,
        });
      },
    });

    try {
      await expect(
        verifyBuiltinSkillsCatalog(`http://${server.hostname}:${server.port}`, token),
      ).rejects.toThrow("only 1 built-in skills");
    } finally {
      server.stop(true);
    }
  });
});
