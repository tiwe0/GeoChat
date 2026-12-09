import {
  acceptNativeDesktopConfigCommit,
  normalizeDesktopConfigJson,
} from "../../../../../shared/desktop/desktop-config";
import type { DesktopConfig } from "../../../../../shared/desktop/workbench-types";
import type {
  DesktopProviderCredentialMetadata,
  DesktopSaveProviderCredentialRequest,
  GeoChatDesktopApi,
} from "../../../../../shared/desktop-api";
import type { DiscoveryOutcome } from "../../models/modelDiscovery";

export type PendingCredentialCleanupState =
  | { status: "loading" }
  | { status: "ready" }
  | { status: "pending"; operationId: string }
  | { status: "error" };

export type CredentialAvailability = "configured" | "missing" | "unavailable";

export type CredentialCleanupPhase = "uncommitted" | "replaced";

export class CredentialCleanupRequiredError extends Error {
  readonly operationId: string;
  readonly phase: CredentialCleanupPhase;

  constructor(operationId: string, phase: CredentialCleanupPhase, options?: ErrorOptions) {
    super("Credential cleanup must be retried before another credential can be saved.", options);
    this.name = "CredentialCleanupRequiredError";
    this.operationId = operationId;
    this.phase = phase;
  }
}

export type ReplaceProviderCredentialResult = Readonly<{
  metadata: DesktopProviderCredentialMetadata;
  cleanup: { status: "complete" } | { status: "retry-required"; operationId: string; phase: "replaced" };
}>;

export type RetireProviderCredentialResult = Readonly<{
  cleanup: { status: "complete" } | { status: "retry-required"; operationId: string; phase: "replaced" };
}>;

export async function readCredentialAvailability(
  desktopApi: Pick<GeoChatDesktopApi, "getProviderCredentialStatus"> | null | undefined,
  credentialRef: string,
): Promise<CredentialAvailability> {
  if (!credentialRef.trim()) return "missing";
  if (!desktopApi) return "unavailable";
  try {
    const status = await desktopApi.getProviderCredentialStatus(credentialRef);
    return status.configured ? "configured" : "missing";
  } catch {
    return "unavailable";
  }
}

export function credentialCleanupBlocksSave(state: PendingCredentialCleanupState): boolean {
  return state.status !== "ready";
}

export function credentialCleanupCanRetry(state: PendingCredentialCleanupState): boolean {
  return state.status === "pending" || state.status === "error";
}

export function desktopConfigReferencesCredential(config: DesktopConfig, credentialRef: string): boolean {
  if (!credentialRef) return false;
  return (
    config.model.credentialRef === credentialRef ||
    config.visionModel.credentialRef === credentialRef ||
    config.customProvider.credentialRef === credentialRef ||
    Object.values(config.providerCredentials).some((entry) => entry.credentialRef === credentialRef)
  );
}

async function abortAndReconcileDiscoveryCredential(
  desktopApi: Pick<GeoChatDesktopApi, "abortProviderCredential" | "reconcileProviderCredentials">,
  operationId: string,
  acceptConfig: (rawJson: string) => void,
) {
  try {
    const lifecycle = await desktopApi.abortProviderCredential(operationId);
    acceptConfig(lifecycle.configJson);
    if (lifecycle.status === "pending") {
      throw new CredentialCleanupRequiredError(lifecycle.operationId, "uncommitted");
    }
  } catch (abortError) {
    if (abortError instanceof CredentialCleanupRequiredError) throw abortError;
    try {
      const lifecycle = await desktopApi.reconcileProviderCredentials();
      acceptConfig(lifecycle.configJson);
      if (lifecycle.status === "pending") {
        throw new CredentialCleanupRequiredError(lifecycle.operationId, "uncommitted", { cause: abortError });
      }
    } catch (reconcileError) {
      if (reconcileError instanceof CredentialCleanupRequiredError) throw reconcileError;
      throw new CredentialCleanupRequiredError(operationId, "uncommitted", { cause: reconcileError });
    }
  }
}

export async function probeUnsavedProviderCredential(input: {
  desktopApi: Pick<
    GeoChatDesktopApi,
    "beginProviderCredential" | "abortProviderCredential" | "reconcileProviderCredentials"
  >;
  request: DesktopSaveProviderCredentialRequest;
  probe: (credentialRef: string) => Promise<DiscoveryOutcome>;
  acceptConfig?: (rawJson: string) => void;
}): Promise<DiscoveryOutcome> {
  const acceptConfig = input.acceptConfig ?? acceptNativeDesktopConfigCommit;
  let begun: Awaited<ReturnType<typeof input.desktopApi.beginProviderCredential>>;
  try {
    begun = await input.desktopApi.beginProviderCredential(input.request);
  } catch (beginError) {
    try {
      const lifecycle = await input.desktopApi.reconcileProviderCredentials();
      acceptConfig(lifecycle.configJson);
      if (lifecycle.status === "pending") {
        throw new CredentialCleanupRequiredError(lifecycle.operationId, "uncommitted", { cause: beginError });
      }
    } catch (reconcileError) {
      if (reconcileError instanceof CredentialCleanupRequiredError) throw reconcileError;
      throw new CredentialCleanupRequiredError("", "uncommitted", { cause: reconcileError });
    }
    throw beginError;
  }

  try {
    return await input.probe(begun.metadata.credentialRef);
  } finally {
    await abortAndReconcileDiscoveryCredential(input.desktopApi, begun.operationId, acceptConfig);
  }
}

export async function replaceProviderCredential(input: {
  desktopApi: Pick<
    GeoChatDesktopApi,
    "beginProviderCredential" | "commitProviderCredential" | "abortProviderCredential" | "reconcileProviderCredentials"
  >;
  request: DesktopSaveProviderCredentialRequest;
  onCredentialStored: () => void;
  validate: (credentialRef: string) => Promise<void>;
  buildNextConfig: (metadata: DesktopProviderCredentialMetadata, authoritativeConfig: DesktopConfig) => DesktopConfig;
  acceptCommittedConfig?: (rawJson: string) => void;
}): Promise<ReplaceProviderCredentialResult> {
  const acceptCommittedConfig = input.acceptCommittedConfig ?? acceptNativeDesktopConfigCommit;
  let begun: Awaited<ReturnType<typeof input.desktopApi.beginProviderCredential>>;
  try {
    begun = await input.desktopApi.beginProviderCredential(input.request);
  } catch (beginError) {
    try {
      const lifecycle = await input.desktopApi.reconcileProviderCredentials();
      acceptCommittedConfig(lifecycle.configJson);
      if (lifecycle.status === "pending") {
        throw new CredentialCleanupRequiredError(lifecycle.operationId, "uncommitted", { cause: beginError });
      }
    } catch (reconcileError) {
      if (reconcileError instanceof CredentialCleanupRequiredError) throw reconcileError;
      throw new CredentialCleanupRequiredError("", "uncommitted", {
        cause: new AggregateError([beginError, reconcileError], "Credential creation outcome could not be reconciled."),
      });
    }
    throw beginError;
  }
  const metadata = begun.metadata;
  const authoritativeConfig = normalizeDesktopConfigJson(begun.configJson);
  input.onCredentialStored();

  let nextConfigJson: string;
  try {
    await input.validate(metadata.credentialRef);
    nextConfigJson = JSON.stringify(input.buildNextConfig(metadata, authoritativeConfig));
  } catch (error) {
    try {
      const lifecycle = await input.desktopApi.abortProviderCredential(begun.operationId);
      acceptCommittedConfig(lifecycle.configJson);
      if (lifecycle.status === "pending") {
        throw new CredentialCleanupRequiredError(lifecycle.operationId, "uncommitted", { cause: error });
      }
    } catch (cleanupError) {
      if (cleanupError instanceof CredentialCleanupRequiredError) throw cleanupError;
      throw new CredentialCleanupRequiredError(begun.operationId, "uncommitted", {
        cause: new AggregateError([error, cleanupError], "Credential validation and cleanup both failed."),
      });
    }
    throw error;
  }

  try {
    const lifecycle = await input.desktopApi.commitProviderCredential(begun.operationId, nextConfigJson);
    acceptCommittedConfig(lifecycle.configJson);
    if (!desktopConfigReferencesCredential(normalizeDesktopConfigJson(lifecycle.configJson), metadata.credentialRef)) {
      throw new Error("Native credential commit did not activate the new credential reference.");
    }
    return lifecycle.status === "ready"
      ? { metadata, cleanup: { status: "complete" } }
      : { metadata, cleanup: { status: "retry-required", operationId: lifecycle.operationId, phase: "replaced" } };
  } catch (commitError) {
    let lifecycle: Awaited<ReturnType<typeof input.desktopApi.reconcileProviderCredentials>>;
    try {
      lifecycle = await input.desktopApi.reconcileProviderCredentials();
      acceptCommittedConfig(lifecycle.configJson);
    } catch (reconcileError) {
      throw new CredentialCleanupRequiredError(begun.operationId, "replaced", {
        cause: new AggregateError([commitError, reconcileError], "Credential commit outcome could not be reconciled."),
      });
    }
    const reconciledConfig = normalizeDesktopConfigJson(lifecycle.configJson);
    if (desktopConfigReferencesCredential(reconciledConfig, metadata.credentialRef)) {
      return lifecycle.status === "ready"
        ? { metadata, cleanup: { status: "complete" } }
        : { metadata, cleanup: { status: "retry-required", operationId: lifecycle.operationId, phase: "replaced" } };
    }
    if (lifecycle.status === "pending") {
      throw new CredentialCleanupRequiredError(lifecycle.operationId, "uncommitted", { cause: commitError });
    }
    throw commitError;
  }
}

export async function retireSavedProviderCredential(input: {
  desktopApi: Pick<GeoChatDesktopApi, "retireProviderCredential" | "reconcileProviderCredentials">;
  credentialRef: string;
  buildNextConfig: (authoritativeConfig: DesktopConfig) => DesktopConfig;
  readCurrentConfig: () => DesktopConfig;
  acceptCommittedConfig?: (rawJson: string) => void;
}): Promise<RetireProviderCredentialResult> {
  const acceptCommittedConfig = input.acceptCommittedConfig ?? acceptNativeDesktopConfigCommit;
  const nextConfigJson = JSON.stringify(input.buildNextConfig(input.readCurrentConfig()));
  try {
    const lifecycle = await input.desktopApi.retireProviderCredential(input.credentialRef, nextConfigJson);
    acceptCommittedConfig(lifecycle.configJson);
    return lifecycle.status === "ready"
      ? { cleanup: { status: "complete" } }
      : { cleanup: { status: "retry-required", operationId: lifecycle.operationId, phase: "replaced" } };
  } catch (retireError) {
    let lifecycle: Awaited<ReturnType<typeof input.desktopApi.reconcileProviderCredentials>>;
    try {
      lifecycle = await input.desktopApi.reconcileProviderCredentials();
      acceptCommittedConfig(lifecycle.configJson);
    } catch (reconcileError) {
      throw new CredentialCleanupRequiredError("", "replaced", {
        cause: new AggregateError([retireError, reconcileError], "Credential removal outcome could not be reconciled."),
      });
    }
    const reconciledConfig = normalizeDesktopConfigJson(lifecycle.configJson);
    if (!desktopConfigReferencesCredential(reconciledConfig, input.credentialRef)) {
      return lifecycle.status === "ready"
        ? { cleanup: { status: "complete" } }
        : { cleanup: { status: "retry-required", operationId: lifecycle.operationId, phase: "replaced" } };
    }
    if (lifecycle.status === "pending") {
      throw new CredentialCleanupRequiredError(lifecycle.operationId, "replaced", { cause: retireError });
    }
    throw retireError;
  }
}
