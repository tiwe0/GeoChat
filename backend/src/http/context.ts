import { resolve } from "node:path";
import { createActiveRunRegistry } from "../agent/active-run-registry";
import { createBlackboardRepository } from "../db/blackboard-repository";
import { createDatabase } from "../db/client";
import { createConversationRepository } from "../db/conversation-repository";
import { createProblemBankRepository } from "../db/problem-bank-repository";
import { createAgentRunRepository } from "../db/agent-run-repository";
import { createBenchmarkRepository } from "../db/benchmark-repository";
import { readDatabaseRuntimeConfig } from "../db/runtime";
import { defaultProblemCasesRoot } from "../problem-cases";
import { createCredentialResolverFromEnvironment } from "../credentials/resolver";
import { createGeoGebraDocumentRepository } from "../db/geogebra-document-repository";

export type BackendHttpContextOptions = {
  databasePath?: string;
  reconcileInterruptedRuntimeState?: boolean;
  geogebraAssetRoot?: string;
  problemCasesDefaultRoot?: string;
};

export function createBackendHttpContext(options: BackendHttpContextOptions = {}) {
  const database = createDatabase(options);
  const databaseRuntime = {
    ...readDatabaseRuntimeConfig(),
    ...(options.databasePath ? { sqlitePath: resolve(options.databasePath) } : {}),
  };
  const resourceRoot = resolve(Bun.env.GEOCHAT_DESKTOP_RESOURCE_ROOT ?? resolve(import.meta.dir, "../../.."));
  const activeRuns = createActiveRunRegistry();

  let closed = false;
  return {
    database,
    databaseRuntime,
    credentials: createCredentialResolverFromEnvironment(),
    activeRuns,
    repositories: {
      conversations: createConversationRepository(databaseRuntime, database),
      geogebraDocuments: createGeoGebraDocumentRepository(database),
      blackboard: createBlackboardRepository(databaseRuntime, database),
      problemBank: createProblemBankRepository(databaseRuntime, database),
      agentRuns: createAgentRunRepository(databaseRuntime, database),
      benchmarks: createBenchmarkRepository(database),
    },
    resources: {
      root: resourceRoot,
      geogebraAssetRoot: options.geogebraAssetRoot
        ? resolve(options.geogebraAssetRoot)
        : resolve(resourceRoot, "vendor/geogebra"),
      problemCasesDefaultRoot: options.problemCasesDefaultRoot
        ? resolve(options.problemCasesDefaultRoot)
        : defaultProblemCasesRoot(resourceRoot),
    },
    routeLimits: {
      maxProviderRequestBodyBytes: 24 * 1024 * 1024,
      maxProviderResponseBodyBytes: 48 * 1024 * 1024,
    },
    close() {
      if (closed) return;
      closed = true;
      activeRuns.abortAll();
      database.close();
    },
  };
}

export type BackendHttpContext = ReturnType<typeof createBackendHttpContext>;
