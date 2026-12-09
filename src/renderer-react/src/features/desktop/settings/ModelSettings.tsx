import {
  BlocksIcon,
  BrainCircuitIcon,
  ChevronDownIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  Trash2Icon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Box,
  Button,
  Chip,
  FormControlLabel,
  IconButton,
  InputAdornment,
  MenuItem,
  Stack,
  Switch,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from "@mui/material";
import { useTranslation } from "react-i18next";
import { createStructuredLogger } from "@geochat-ai/app/structured-logger";
import {
  CUSTOM_AGENT_PROVIDER_ID,
  getAgentProviderDefinition,
  getAgentProviderOptions,
} from "@geochat-ai/app/model-registry";
import {
  DESKTOP_CONFIG_CHANGED_EVENT,
  acceptNativeDesktopConfigCommit,
  credentialsForProvider,
  normalizeCustomProviderConfig,
  readDesktopConfig,
  updateCustomProviderCredential,
  updateDesktopConfig,
  updateProviderCredentials,
} from "../../../../../shared/desktop/desktop-config";
import type { CustomProviderConfig, DesktopConfig } from "../../../../../shared/desktop/workbench-types";
import { installedDesktopApi } from "../../../../../shared/desktop/tauri-bridge";
import { isValidProviderEndpoint } from "../../../../../shared/desktop/provider-endpoint";
import type { ThinkingEffort } from "../../../components/ModelMenu";
import { nativePreferences } from "../../../lib/nativePreferences";
import { THINKING_PREFERENCES_CHANGED_EVENT } from "../../assistant-workspace/useAssistantModelState";
import { discoverProviderModels } from "../../models/modelDiscovery";
import { backendAuthToken, backendOrigin } from "../runtime";
import { CustomProviderEditor, CustomProviderIdentityFields, validateCustomProvider } from "./CustomProviderEditor";
import {
  CredentialCleanupRequiredError,
  credentialCleanupBlocksSave,
  credentialCleanupCanRetry,
  desktopConfigReferencesCredential,
  probeUnsavedProviderCredential,
  readCredentialAvailability,
  replaceProviderCredential,
  retireSavedProviderCredential,
  type CredentialAvailability,
  type CredentialCleanupPhase,
  type PendingCredentialCleanupState,
  type ReplaceProviderCredentialResult,
  type RetireProviderCredentialResult,
} from "./providerCredentialLifecycle";
import { SettingsDisclosure } from "./SettingsDisclosure";
import { SkillsSettings } from "./SkillsSettings";

export {
  CredentialCleanupRequiredError,
  credentialCleanupBlocksSave,
  credentialCleanupCanRetry,
  desktopConfigReferencesCredential,
  probeUnsavedProviderCredential,
  readCredentialAvailability,
  replaceProviderCredential,
  retireSavedProviderCredential,
  validateCustomProvider,
  type CredentialAvailability,
  type CredentialCleanupPhase,
  type PendingCredentialCleanupState,
  type ReplaceProviderCredentialResult,
  type RetireProviderCredentialResult,
};

const logger = createStructuredLogger("desktop.model-settings");

type CredentialSaveState =
  | { status: "idle" }
  | { status: "valid" }
  | { status: "saved-unverified"; message?: string }
  | { status: "removed" }
  | { status: "invalid"; message: string }
  | {
      status: "cleanup-required";
      operationId: string;
      phase: CredentialCleanupPhase;
    };

export type ModelSettingsProps = {
  thinkingEnabled?: boolean;
  thinkingSupported?: boolean;
  thinkingEffort?: ThinkingEffort;
  modelLabel?: string;
  onThinkingEnabledChange?: (enabled: boolean) => void;
  onThinkingEffortChange?: (effort: ThinkingEffort) => void;
};

function providerHasSavedRef(config: DesktopConfig, providerId: string): boolean {
  if (providerId === CUSTOM_AGENT_PROVIDER_ID) {
    return Boolean(config.customProvider.credentialRef.trim());
  }
  return Boolean(credentialsForProvider(config.providerCredentials, providerId).credentialRef.trim());
}

/**
 * Provider credentials, interactive thinking controls, and collapsible skills
 * configuration. Active model selection remains in the chat model picker.
 */
export function ModelSettings(props: ModelSettingsProps = {}) {
  const { t } = useTranslation();
  const providers = useMemo(
    () => [...getAgentProviderOptions(), { value: CUSTOM_AGENT_PROVIDER_ID, label: t("settings.customModel") }],
    [t],
  );
  const [configSnapshot, setConfigSnapshot] = useState<DesktopConfig>(() => readDesktopConfig());
  const [provider, setProvider] = useState(() => {
    const active = readDesktopConfig().model.provider;
    return active === CUSTOM_AGENT_PROVIDER_ID ? CUSTOM_AGENT_PROVIDER_ID : active;
  });
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [credentialRef, setCredentialRef] = useState("");
  const [credentialAvailability, setCredentialAvailability] = useState<CredentialAvailability>("missing");
  const [checkingCredential, setCheckingCredential] = useState(false);
  const [customProvider, setCustomProvider] = useState<CustomProviderConfig>(() => readDesktopConfig().customProvider);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [manualModelId, setManualModelId] = useState("");
  const [manualModelApplied, setManualModelApplied] = useState<string | null>(null);
  const [credentialSave, setCredentialSave] = useState<CredentialSaveState>({ status: "idle" });
  const [pendingCleanup, setPendingCleanup] = useState<PendingCredentialCleanupState>({ status: "loading" });
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [localThinkingEnabled, setLocalThinkingEnabled] = useState(props.thinkingEnabled ?? true);
  const [localThinkingEffort, setLocalThinkingEffort] = useState<ThinkingEffort>(props.thinkingEffort ?? "standard");

  useEffect(() => {
    if (typeof props.thinkingEnabled === "boolean") setLocalThinkingEnabled(props.thinkingEnabled);
  }, [props.thinkingEnabled]);

  useEffect(() => {
    if (props.thinkingEffort) setLocalThinkingEffort(props.thinkingEffort);
  }, [props.thinkingEffort]);

  useEffect(() => {
    const syncConfig = () => setConfigSnapshot(readDesktopConfig());
    globalThis.addEventListener?.(DESKTOP_CONFIG_CHANGED_EVENT, syncConfig);
    return () => globalThis.removeEventListener?.(DESKTOP_CONFIG_CHANGED_EVENT, syncConfig);
  }, []);

  const refreshPendingCredentialCleanup = useCallback(async (): Promise<PendingCredentialCleanupState> => {
    setPendingCleanup({ status: "loading" });
    const desktopApi = installedDesktopApi();
    if (!desktopApi) {
      const nextState: PendingCredentialCleanupState = { status: "error" };
      setPendingCleanup(nextState);
      return nextState;
    }
    try {
      const lifecycle = await desktopApi.reconcileProviderCredentials();
      acceptNativeDesktopConfigCommit(lifecycle.configJson);
      const nextState: PendingCredentialCleanupState =
        lifecycle.status === "ready" ? { status: "ready" } : { status: "pending", operationId: lifecycle.operationId };
      setPendingCleanup(nextState);
      return nextState;
    } catch {
      const nextState: PendingCredentialCleanupState = { status: "error" };
      setPendingCleanup(nextState);
      logger.warn("provider_credential_cleanup_list_failed", "MODEL_CREDENTIAL_CLEANUP_LIST_FAILED");
      return nextState;
    }
  }, []);

  const resetCredentialSave = useCallback(() => {
    setCredentialSave({ status: "idle" });
    setConfirmingRemove(false);
    setManualModelApplied(null);
  }, []);

  useEffect(() => {
    const config = readDesktopConfig();
    setConfigSnapshot(config);
    const activeProvider =
      config.model.provider === CUSTOM_AGENT_PROVIDER_ID ? CUSTOM_AGENT_PROVIDER_ID : config.model.provider;
    setProvider(activeProvider);
    setCustomProvider(config.customProvider);
    void refreshPendingCredentialCleanup();
    if (activeProvider === CUSTOM_AGENT_PROVIDER_ID) {
      setCredentialRef(config.customProvider.credentialRef);
      return;
    }
    const credentials = credentialsForProvider(config.providerCredentials, activeProvider);
    setCredentialRef(credentials.credentialRef);
  }, [refreshPendingCredentialCleanup]);

  useEffect(() => {
    let cancelled = false;
    setCheckingCredential(Boolean(credentialRef));
    setCredentialAvailability("missing");
    void readCredentialAvailability(installedDesktopApi(), credentialRef).then((availability) => {
      if (cancelled) return;
      setCredentialAvailability(availability);
      setCheckingCredential(false);
      if (availability === "unavailable") {
        logger.warn("provider_credential_status_failed", "MODEL_PROVIDER_CREDENTIAL_STATUS_FAILED", { provider });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [credentialRef, provider]);

  const selectProvider = useCallback(
    (nextProvider: string) => {
      const config = readDesktopConfig();
      setConfigSnapshot(config);
      setProvider(nextProvider);
      if (nextProvider === CUSTOM_AGENT_PROVIDER_ID) {
        setCustomProvider(config.customProvider);
        setCredentialRef(config.customProvider.credentialRef);
      } else {
        const credentials = credentialsForProvider(config.providerCredentials, nextProvider);
        setCredentialRef(credentials.credentialRef);
      }
      setApiKey("");
      setShowApiKey(false);
      setManualModelId("");
      setCredentialAvailability("missing");
      setSaved(false);
      resetCredentialSave();
    },
    [resetCredentialSave],
  );

  const isCustom = provider === CUSTOM_AGENT_PROVIDER_ID;
  const credentialConfigured = credentialAvailability === "configured";
  const customValidationError = isCustom
    ? validateCustomProvider(customProvider, apiKey, configSnapshot.customProvider, credentialConfigured)
    : null;

  const updateCustomProvider = useCallback(
    (next: CustomProviderConfig) => {
      setCustomProvider(next);
      setSaved(false);
      resetCredentialSave();
    },
    [resetCredentialSave],
  );

  const save = useCallback(async () => {
    if (saving || probing) return;
    if (credentialCleanupBlocksSave(pendingCleanup)) {
      setCredentialSave({ status: "invalid", message: t("settings.credentialCleanupRequired") });
      return;
    }
    const desktopApi = installedDesktopApi();
    if (!desktopApi) {
      setCredentialSave({ status: "invalid", message: t("settings.nativeCredentialUnavailable") });
      return;
    }
    setSaving(true);
    setSaved(false);
    setConfirmingRemove(false);
    setCredentialSave({ status: "idle" });
    try {
      const config = readDesktopConfig();
      const secret = apiKey.trim();
      if (!secret) {
        if (!credentialConfigured) {
          setCredentialSave({ status: "invalid", message: t("settings.keyReentryRequired") });
          return;
        }
        if (isCustom && customProvider.credentialRef) {
          await updateDesktopConfig((current) => ({
            ...current,
            customProvider: normalizeCustomProviderConfig(customProvider),
          }));
          setConfigSnapshot(readDesktopConfig());
        }
        setSaved(true);
        return;
      }
      const existing = isCustom ? config.customProvider : credentialsForProvider(config.providerCredentials, provider);
      const protocol = isCustom ? customProvider.protocol : existing.protocol;
      const baseUrl = isCustom
        ? customProvider.baseUrl
        : existing.baseUrl || getAgentProviderDefinition(provider)?.defaultBaseUrl || "";
      let discoveryResult: { verified: boolean; message?: string } = { verified: true };
      const replacement = await replaceProviderCredential({
        desktopApi,
        request: { provider, protocol, baseUrl, secret },
        onCredentialStored: () => {
          setApiKey("");
          setShowApiKey(false);
        },
        validate: async (nextCredentialRef) => {
          const outcome = await discoverProviderModels({
            apiOrigin: backendOrigin(),
            authToken: backendAuthToken(),
            credentialRef: nextCredentialRef,
            force: true,
          });
          if (outcome.status === "ok") {
            discoveryResult = { verified: true };
            return;
          }
          // Do not block saving when model discovery is unsupported or fails on custom gateways.
          discoveryResult = {
            verified: false,
            message: outcome.status === "failed" ? outcome.message : undefined,
          };
        },
        buildNextConfig: (metadata, authoritativeConfig) => {
          if (isCustom) {
            return updateCustomProviderCredential(
              authoritativeConfig,
              normalizeCustomProviderConfig({
                ...customProvider,
                baseUrl: metadata.canonicalBaseUrl,
                protocol: metadata.protocol,
                credentialRef: metadata.credentialRef,
              }),
            );
          }
          return updateProviderCredentials(authoritativeConfig, provider, {
            credentialRef: metadata.credentialRef,
            baseUrl: metadata.canonicalBaseUrl,
            protocol: metadata.protocol,
          });
        },
      });
      const metadata = replacement.metadata;
      const nextSnapshot = readDesktopConfig();
      setConfigSnapshot(nextSnapshot);
      setCredentialRef(metadata.credentialRef);
      setCredentialAvailability("configured");
      if (isCustom) setCustomProvider(nextSnapshot.customProvider);
      if (replacement.cleanup.status === "retry-required") {
        await refreshPendingCredentialCleanup();
        setCredentialSave({
          status: "cleanup-required",
          operationId: replacement.cleanup.operationId,
          phase: replacement.cleanup.phase,
        });
        logger.warn("provider_credential_cleanup_required", "MODEL_CREDENTIAL_CLEANUP_REQUIRED", { provider });
      } else {
        setCredentialSave(
          discoveryResult.verified
            ? { status: "valid" }
            : { status: "saved-unverified", message: discoveryResult.message },
        );
        setSaved(true);
        logger.info("provider_settings_saved", "MODEL_PROVIDER_SETTINGS_SAVED", {
          provider,
          verified: discoveryResult.verified,
        });
      }
    } catch (caughtError) {
      if (caughtError instanceof CredentialCleanupRequiredError) {
        await refreshPendingCredentialCleanup();
        setCredentialSave({
          status: "cleanup-required",
          operationId: caughtError.operationId,
          phase: caughtError.phase,
        });
        logger.warn("provider_credential_cleanup_required", "MODEL_CREDENTIAL_CLEANUP_REQUIRED", { provider });
        return;
      }
      const message = caughtError instanceof Error ? caughtError.message : String(caughtError);
      setCredentialSave({ status: "invalid", message });
      logger.warn("provider_credential_save_failed", "MODEL_PROVIDER_CREDENTIAL_SAVE_FAILED", { provider });
    } finally {
      setSaving(false);
    }
  }, [
    apiKey,
    credentialConfigured,
    customProvider,
    isCustom,
    pendingCleanup,
    probing,
    provider,
    refreshPendingCredentialCleanup,
    saving,
    t,
  ]);

  const removeSavedKey = useCallback(async () => {
    if (saving || probing || !credentialRef) return;
    if (credentialCleanupBlocksSave(pendingCleanup)) {
      setCredentialSave({ status: "invalid", message: t("settings.credentialCleanupRequired") });
      return;
    }
    const desktopApi = installedDesktopApi();
    if (!desktopApi) {
      setCredentialSave({ status: "invalid", message: t("settings.nativeCredentialUnavailable") });
      return;
    }
    setSaving(true);
    setConfirmingRemove(false);
    setSaved(false);
    try {
      const retirement = await retireSavedProviderCredential({
        desktopApi,
        credentialRef,
        readCurrentConfig: readDesktopConfig,
        buildNextConfig: (authoritativeConfig) => {
          if (isCustom) {
            return updateCustomProviderCredential(authoritativeConfig, {
              ...authoritativeConfig.customProvider,
              credentialRef: "",
            });
          }
          const existing = credentialsForProvider(authoritativeConfig.providerCredentials, provider);
          return updateProviderCredentials(authoritativeConfig, provider, {
            ...existing,
            credentialRef: "",
          });
        },
      });
      const nextSnapshot = readDesktopConfig();
      setConfigSnapshot(nextSnapshot);
      setCredentialRef("");
      setCredentialAvailability("missing");
      setApiKey("");
      if (isCustom) setCustomProvider(nextSnapshot.customProvider);
      if (retirement.cleanup.status === "retry-required") {
        await refreshPendingCredentialCleanup();
        setCredentialSave({
          status: "cleanup-required",
          operationId: retirement.cleanup.operationId,
          phase: retirement.cleanup.phase,
        });
      } else {
        setCredentialSave({ status: "removed" });
      }
      logger.info("provider_credential_removed", "MODEL_PROVIDER_CREDENTIAL_REMOVED", { provider });
    } catch (caughtError) {
      if (caughtError instanceof CredentialCleanupRequiredError) {
        await refreshPendingCredentialCleanup();
        setCredentialSave({
          status: "cleanup-required",
          operationId: caughtError.operationId,
          phase: caughtError.phase,
        });
        return;
      }
      const message = caughtError instanceof Error ? caughtError.message : String(caughtError);
      setCredentialSave({ status: "invalid", message });
      logger.warn("provider_credential_remove_failed", "MODEL_PROVIDER_CREDENTIAL_REMOVE_FAILED", { provider });
    } finally {
      setSaving(false);
    }
  }, [credentialRef, isCustom, pendingCleanup, probing, provider, refreshPendingCredentialCleanup, saving, t]);

  const probe = useCallback(async () => {
    if (saving || probing || credentialCleanupBlocksSave(pendingCleanup)) return;
    const secret = apiKey.trim();
    if (!secret && !credentialConfigured) return;
    const desktopApi = installedDesktopApi();
    if (!desktopApi) {
      setCredentialSave({ status: "invalid", message: t("settings.nativeCredentialUnavailable") });
      return;
    }
    const existing = isCustom
      ? readDesktopConfig().customProvider
      : credentialsForProvider(readDesktopConfig().providerCredentials, provider);
    const protocol = isCustom ? customProvider.protocol : existing.protocol;
    const baseUrl = isCustom
      ? customProvider.baseUrl
      : existing.baseUrl || getAgentProviderDefinition(provider)?.defaultBaseUrl || "";
    if (secret && !isValidProviderEndpoint(baseUrl)) {
      setCredentialSave({ status: "invalid", message: t("settings.customValidation.baseUrlInvalid") });
      return;
    }
    setProbing(true);
    setCredentialSave({ status: "idle" });
    try {
      const result = secret
        ? await probeUnsavedProviderCredential({
            desktopApi,
            request: { provider, protocol, baseUrl, secret },
            probe: (nextRef) =>
              discoverProviderModels({
                apiOrigin: backendOrigin(),
                authToken: backendAuthToken(),
                credentialRef: nextRef,
                force: true,
              }),
          })
        : await discoverProviderModels({
            apiOrigin: backendOrigin(),
            authToken: backendAuthToken(),
            credentialRef,
            force: true,
          });
      setCredentialSave(
        result.status === "ok"
          ? { status: "valid" }
          : {
              status: "invalid",
              message: result.status === "unsupported" ? t("settings.keyProbeUnsupported") : result.message,
            },
      );
    } catch (error) {
      if (error instanceof CredentialCleanupRequiredError) {
        const cleanup = await refreshPendingCredentialCleanup();
        setCredentialSave(
          cleanup.status === "ready"
            ? { status: "invalid", message: t("settings.credentialNotSaved") }
            : { status: "cleanup-required", operationId: error.operationId, phase: error.phase },
        );
      } else {
        setCredentialSave({ status: "invalid", message: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      setProbing(false);
    }
  }, [
    apiKey,
    credentialConfigured,
    credentialRef,
    customProvider.baseUrl,
    customProvider.protocol,
    isCustom,
    pendingCleanup,
    probing,
    provider,
    refreshPendingCredentialCleanup,
    saving,
    t,
  ]);

  const retryCredentialCleanup = useCallback(async () => {
    if (saving || probing) return;
    const desktopApi = installedDesktopApi();
    if (!desktopApi) return;
    setSaving(true);
    try {
      const lifecycle = await refreshPendingCredentialCleanup();
      if (lifecycle.status !== "ready") {
        logger.warn("provider_credential_cleanup_retry_failed", "MODEL_CREDENTIAL_CLEANUP_RETRY_FAILED", { provider });
        return;
      }
      if (credentialSave.status === "cleanup-required") {
        if (credentialSave.phase === "replaced") {
          setCredentialSave({ status: "valid" });
          setSaved(true);
        } else {
          setCredentialSave({ status: "invalid", message: t("settings.credentialNotSaved") });
        }
      }
      logger.info("provider_credential_cleanup_completed", "MODEL_CREDENTIAL_CLEANUP_COMPLETED", { provider });
    } catch {
      await refreshPendingCredentialCleanup();
      logger.warn("provider_credential_cleanup_retry_failed", "MODEL_CREDENTIAL_CLEANUP_RETRY_FAILED", { provider });
    } finally {
      setSaving(false);
    }
  }, [credentialSave, provider, probing, refreshPendingCredentialCleanup, saving, t]);

  const applyManualModelId = useCallback(async () => {
    const trimmed = manualModelId.trim();
    if (!trimmed || isCustom) return;
    const credentials = credentialsForProvider(readDesktopConfig().providerCredentials, provider);
    try {
      await updateDesktopConfig((current) => ({
        ...current,
        model: {
          ...current.model,
          provider,
          model: trimmed,
          credentialRef: credentials.credentialRef,
          protocol: credentials.protocol,
        },
      }));
      setConfigSnapshot(readDesktopConfig());
      setManualModelApplied(trimmed);
    } catch (caughtError) {
      logger.warn("manual_model_id_save_failed", "MODEL_MANUAL_ID_SAVE_FAILED", { error: caughtError });
    }
  }, [isCustom, manualModelId, provider]);

  const handleThinkingEnabledChange = useCallback(
    (enabled: boolean) => {
      setLocalThinkingEnabled(enabled);
      if (props.onThinkingEnabledChange) {
        props.onThinkingEnabledChange(enabled);
        return;
      }
      try {
        void nativePreferences()
          .set("geogebraCopilotThinkingEnabled", enabled)
          .then(() => {
            globalThis.dispatchEvent?.(new Event(THINKING_PREFERENCES_CHANGED_EVENT));
          });
      } catch {
        // Preferences may not be installed in isolated unit renders.
      }
    },
    [props],
  );

  const handleThinkingEffortChange = useCallback(
    (effort: ThinkingEffort) => {
      setLocalThinkingEffort(effort);
      if (props.onThinkingEffortChange) {
        props.onThinkingEffortChange(effort);
        return;
      }
      try {
        void nativePreferences()
          .set("geogebraCopilotThinkingEffort", effort)
          .then(() => {
            globalThis.dispatchEvent?.(new Event(THINKING_PREFERENCES_CHANGED_EVENT));
          });
      } catch {
        // Preferences may not be installed in isolated unit renders.
      }
    },
    [props],
  );

  const customValidationMessage = customValidationError ? t(`settings.customValidation.${customValidationError}`) : "";
  const activeProviderReady = credentialConfigured || (Boolean(credentialRef) && checkingCredential);
  const thinkingSupported = props.thinkingSupported ?? true;
  const thinkingEnabled = props.thinkingEnabled ?? localThinkingEnabled;
  const thinkingEffort = props.thinkingEffort ?? localThinkingEffort;

  return (
    <Box className="settings-page settings-model-page">
      <Stack className="settings-model-form" spacing={2.25}>
        <Stack direction="row" spacing={1.25} sx={{ alignItems: "center" }}>
          <TextField
            select
            fullWidth
            disabled={saving || probing}
            size="small"
            label={t("settings.provider")}
            value={provider}
            onChange={(event) => selectProvider(event.target.value)}
          >
            {providers.map((entry) => {
              const configured =
                entry.value === provider ? activeProviderReady : providerHasSavedRef(configSnapshot, entry.value);
              return (
                <MenuItem key={entry.value} value={entry.value}>
                  <Stack direction="row" spacing={1} sx={{ alignItems: "center", width: "100%" }}>
                    <Box
                      component="span"
                      aria-hidden="true"
                      sx={{
                        width: 8,
                        height: 8,
                        borderRadius: "50%",
                        flexShrink: 0,
                        bgcolor: configured ? "success.main" : "transparent",
                        border: configured ? "none" : "1.5px solid",
                        borderColor: "text.disabled",
                      }}
                    />
                    <Box component="span" sx={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
                      {entry.label}
                    </Box>
                    <Typography variant="caption" color={configured ? "success.main" : "text.disabled"}>
                      {configured ? t("settings.providerConfigured") : t("settings.providerUnconfigured")}
                    </Typography>
                  </Stack>
                </MenuItem>
              );
            })}
          </TextField>

          <Chip
            size="small"
            variant={activeProviderReady ? "filled" : "outlined"}
            color={activeProviderReady ? "success" : "default"}
            icon={<KeyRoundIcon size={13} />}
            label={activeProviderReady ? t("settings.providerConfigured") : t("settings.providerUnconfigured")}
            sx={{ flexShrink: 0 }}
          />
        </Stack>

        {isCustom ? (
          <CustomProviderIdentityFields
            customProvider={customProvider}
            validationError={customValidationError}
            validationMessage={customValidationMessage}
            disabled={saving || probing}
            onChange={updateCustomProvider}
          />
        ) : null}

        <ApiKeyField
          apiKey={apiKey}
          showApiKey={showApiKey}
          configured={credentialConfigured}
          hasSavedRef={Boolean(credentialRef)}
          credentialSave={credentialSave}
          disabled={saving || probing}
          probing={probing}
          confirmingRemove={confirmingRemove}
          probeDisabled={
            credentialCleanupBlocksSave(pendingCleanup) ||
            checkingCredential ||
            credentialSave.status === "cleanup-required" ||
            (!apiKey.trim() && (!credentialConfigured || (isCustom && customValidationError === "apiKeyRequired")))
          }
          onToggleShowApiKey={() => setShowApiKey((current) => !current)}
          onProbe={() => void probe()}
          onRequestRemove={() => setConfirmingRemove(true)}
          onCancelRemove={() => setConfirmingRemove(false)}
          onConfirmRemove={() => void removeSavedKey()}
          onRetryCleanup={() => {
            if (credentialSave.status === "cleanup-required") {
              void retryCredentialCleanup();
            }
          }}
          onChange={(value) => {
            setApiKey(value);
            setSaved(false);
            resetCredentialSave();
          }}
        />

        {!isCustom && credentialSave.status === "saved-unverified" ? (
          <Stack
            spacing={1}
            sx={{
              p: 1.5,
              border: 1,
              borderColor: "warning.light",
              borderRadius: 1.5,
              bgcolor: "rgba(245, 158, 11, 0.05)",
            }}
          >
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
              {t("settings.manualModelId")}
            </Typography>
            <Stack direction="row" spacing={1}>
              <TextField
                size="small"
                fullWidth
                value={manualModelId}
                placeholder={t("settings.manualModelIdPlaceholder")}
                onChange={(event) => {
                  setManualModelId(event.target.value);
                  setManualModelApplied(null);
                }}
              />
              <Button
                size="small"
                variant="outlined"
                disabled={!manualModelId.trim()}
                onClick={() => void applyManualModelId()}
                sx={{ whiteSpace: "nowrap" }}
              >
                {t("settings.manualModelIdApply")}
              </Button>
            </Stack>
            {manualModelApplied ? (
              <Typography variant="caption" color="success.main">
                {t("settings.manualModelIdApplied", { model: manualModelApplied })}
              </Typography>
            ) : null}
          </Stack>
        ) : null}

        {credentialRef && credentialAvailability === "missing" && !checkingCredential ? (
          <Typography variant="body2" color="warning.main">
            {t("settings.keyReentryRequired")}
          </Typography>
        ) : null}

        {pendingCleanup.status === "error" ? (
          <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
            <Typography variant="body2" color="error.main" sx={{ flex: 1 }}>
              {t("settings.credentialCleanupRequired")}
            </Typography>
            <Button
              disabled={saving || probing}
              size="small"
              variant="outlined"
              onClick={() => void retryCredentialCleanup()}
            >
              {t("settings.retryCredentialCleanup")}
            </Button>
          </Stack>
        ) : pendingCleanup.status === "loading" ? (
          <Typography variant="body2" color="text.secondary">
            {t("settings.pendingCredentialCleanup")}
          </Typography>
        ) : pendingCleanup.status === "pending" ? (
          <Stack spacing={1} sx={{ p: 1.5, border: 1, borderColor: "error.main", borderRadius: 1.5 }}>
            <Typography variant="body2" color="error.main">
              {t("settings.pendingCredentialCleanup")}
            </Typography>
            <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
              <Typography variant="caption" sx={{ flex: 1, fontFamily: "monospace", overflowWrap: "anywhere" }}>
                {pendingCleanup.operationId}
              </Typography>
              <Button
                disabled={saving || probing}
                size="small"
                variant="outlined"
                onClick={() => void retryCredentialCleanup()}
              >
                {t("settings.retryCredentialCleanup")}
              </Button>
            </Stack>
          </Stack>
        ) : null}

        {isCustom ? (
          <CustomProviderEditor
            customProvider={customProvider}
            validationError={customValidationError}
            validationMessage={customValidationMessage}
            disabled={saving || probing}
            onChange={updateCustomProvider}
          />
        ) : null}

        <Box className="settings-model-subsection" sx={{ p: 1.75, border: 1, borderColor: "divider", borderRadius: 2 }}>
          <Stack spacing={1.25}>
            <Stack direction="row" spacing={1.25} sx={{ alignItems: "center", justifyContent: "space-between" }}>
              <Stack direction="row" spacing={1} sx={{ alignItems: "center", minWidth: 0 }}>
                <BrainCircuitIcon size={18} />
                <Box sx={{ minWidth: 0 }}>
                  <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                    {t("settings.thinkingSectionTitle")}
                  </Typography>
                  <Typography variant="caption" color="text.secondary" noWrap>
                    {props.modelLabel || t("settings.thinkingSectionDescription")}
                  </Typography>
                </Box>
              </Stack>
              <FormControlLabel
                sx={{ m: 0 }}
                labelPlacement="start"
                control={
                  <Switch
                    size="small"
                    disabled={!thinkingSupported}
                    checked={thinkingSupported && thinkingEnabled}
                    onChange={(event) => handleThinkingEnabledChange(event.target.checked)}
                    slotProps={{ input: { "aria-label": t("model.thinkingEnabled") } }}
                  />
                }
                label={
                  <Typography variant="caption" color="text.secondary" sx={{ mr: 0.75 }}>
                    {!thinkingSupported
                      ? t("model.thinkingUnavailable")
                      : thinkingEnabled
                        ? t("model.thinkingEnabled")
                        : t("model.thinkingDisabled")}
                  </Typography>
                }
              />
            </Stack>

            {thinkingSupported && thinkingEnabled ? (
              <Stack
                direction="row"
                spacing={1}
                sx={{ alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", rowGap: 1 }}
              >
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                  {t("model.thinkingEffort")}
                </Typography>
                <ToggleButtonGroup
                  exclusive
                  size="small"
                  value={thinkingEffort}
                  aria-label={t("model.thinkingEffort")}
                  onChange={(_event, next: ThinkingEffort | null) => {
                    if (next) handleThinkingEffortChange(next);
                  }}
                >
                  {(["light", "standard", "extended"] as const).map((effort) => (
                    <ToggleButton key={effort} value={effort} sx={{ textTransform: "none", px: 1.5, py: 0.35 }}>
                      {t(`model.effort.${effort}`)}
                    </ToggleButton>
                  ))}
                </ToggleButtonGroup>
              </Stack>
            ) : null}
          </Stack>
        </Box>

        <Box
          className="settings-model-subsection"
          sx={{ border: 1, borderColor: "divider", borderRadius: 2, overflow: "hidden" }}
        >
          <Button
            fullWidth
            variant="text"
            aria-expanded={skillsOpen}
            onClick={() => setSkillsOpen((current) => !current)}
            sx={{
              px: 1.75,
              py: 1.25,
              justifyContent: "space-between",
              color: "text.primary",
              textTransform: "none",
            }}
            endIcon={
              <ChevronDownIcon
                size={16}
                style={{
                  transform: skillsOpen ? "rotate(180deg)" : "none",
                  transition: "transform 160ms ease",
                }}
              />
            }
          >
            <Stack direction="row" spacing={1} sx={{ alignItems: "center", textAlign: "left" }}>
              <BlocksIcon size={18} />
              <Box>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                  {t("settings.skillsSectionTitle")}
                </Typography>
                <Typography variant="caption" color="text.secondary" sx={{ display: "block" }}>
                  {t("settings.skillsSectionDescription")}
                </Typography>
              </Box>
            </Stack>
          </Button>
          <SettingsDisclosure open={skillsOpen}>
            {skillsOpen ? (
              <Box sx={{ px: 1.75, pb: 1.75, pt: 0.5, borderTop: 1, borderColor: "divider" }}>
                <SkillsSettings />
              </Box>
            ) : null}
          </SettingsDisclosure>
        </Box>
      </Stack>

      <Box className="settings-model-actions">
        <Button
          variant="contained"
          size="small"
          onClick={() => void save()}
          disabled={
            saving ||
            probing ||
            checkingCredential ||
            saved ||
            credentialSave.status === "cleanup-required" ||
            credentialCleanupBlocksSave(pendingCleanup) ||
            (!apiKey.trim() && !credentialConfigured) ||
            (isCustom && customValidationError !== null)
          }
          sx={{ minWidth: 120 }}
        >
          {saved ? t("settings.saved") : t("settings.save")}
        </Button>
      </Box>
    </Box>
  );
}

function ApiKeyField(props: {
  apiKey: string;
  showApiKey: boolean;
  configured: boolean;
  hasSavedRef: boolean;
  credentialSave: CredentialSaveState;
  disabled?: boolean;
  probing: boolean;
  confirmingRemove: boolean;
  probeDisabled: boolean;
  onToggleShowApiKey: () => void;
  onProbe: () => void;
  onRequestRemove: () => void;
  onCancelRemove: () => void;
  onConfirmRemove: () => void;
  onChange: (value: string) => void;
  onRetryCleanup: () => void;
}) {
  const { t } = useTranslation();
  const helperText = props.probing
    ? t("settings.keyProbing")
    : props.credentialSave.status === "valid"
      ? t("settings.keyValid")
      : props.credentialSave.status === "saved-unverified"
        ? props.credentialSave.message
          ? t("settings.keySavedUnverifiedDetail", { message: props.credentialSave.message })
          : t("settings.keySavedUnverified")
        : props.credentialSave.status === "removed"
          ? t("settings.keyRemoved")
          : props.credentialSave.status === "invalid"
            ? t("settings.keyInvalid", { message: props.credentialSave.message })
            : props.credentialSave.status === "cleanup-required"
              ? t("settings.credentialCleanupRequired")
              : props.apiKey
                ? t("settings.keyUnverified")
                : props.configured
                  ? t("settings.saved")
                  : t("settings.keyMissing");

  const helperColor =
    props.credentialSave.status === "valid" || (props.configured && !props.apiKey)
      ? "success.main"
      : props.credentialSave.status === "saved-unverified"
        ? "warning.main"
        : props.credentialSave.status === "invalid" || props.credentialSave.status === "cleanup-required"
          ? "error.main"
          : "text.secondary";

  return (
    <Stack spacing={1}>
      <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
        <TextField
          fullWidth
          sx={{ flex: 1, minWidth: 0 }}
          size="small"
          type={props.showApiKey ? "text" : "password"}
          disabled={props.disabled}
          label={t("settings.apiKey")}
          value={props.apiKey}
          onChange={(event) => props.onChange(event.target.value)}
          helperText={helperText}
          slotProps={{
            input: {
              endAdornment: (
                <InputAdornment position="end">
                  <Tooltip title={props.showApiKey ? t("settings.hideApiKey") : t("settings.showApiKey")} arrow>
                    <IconButton
                      size="small"
                      edge="end"
                      disabled={props.disabled}
                      aria-label={props.showApiKey ? t("settings.hideApiKey") : t("settings.showApiKey")}
                      onClick={props.onToggleShowApiKey}
                    >
                      {props.showApiKey ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
                    </IconButton>
                  </Tooltip>
                </InputAdornment>
              ),
            },
            formHelperText: { sx: { color: helperColor } },
          }}
        />
        <Button
          disabled={props.disabled || props.probeDisabled}
          size="small"
          variant="outlined"
          onClick={props.onProbe}
          sx={{ minWidth: 112, alignSelf: "flex-start", height: 40, whiteSpace: "nowrap" }}
        >
          {props.probing ? t("settings.keyProbing") : t("settings.probeKey")}
        </Button>
        {props.credentialSave.status === "cleanup-required" ? (
          <Button disabled={props.disabled} size="small" variant="outlined" onClick={props.onRetryCleanup}>
            {t("settings.retryCredentialCleanup")}
          </Button>
        ) : null}
      </Stack>

      {props.hasSavedRef ? (
        <Stack direction="row" spacing={1} sx={{ alignItems: "center", justifyContent: "flex-end" }}>
          {props.confirmingRemove ? (
            <>
              <Button
                size="small"
                variant="contained"
                color="error"
                disableElevation
                disabled={props.disabled}
                onClick={props.onConfirmRemove}
              >
                {t("settings.confirmRemoveKey")}
              </Button>
              <Button size="small" variant="outlined" disabled={props.disabled} onClick={props.onCancelRemove}>
                {t("settings.cancelRemoveKey")}
              </Button>
            </>
          ) : (
            <Button
              size="small"
              variant="text"
              color="error"
              disabled={props.disabled}
              startIcon={<Trash2Icon size={15} />}
              onClick={props.onRequestRemove}
            >
              {t("settings.removeKey")}
            </Button>
          )}
        </Stack>
      ) : null}
    </Stack>
  );
}
