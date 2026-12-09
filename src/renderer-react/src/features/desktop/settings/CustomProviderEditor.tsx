import { PlusIcon, Trash2Icon } from "lucide-react";
import {
  Button,
  FormControlLabel,
  IconButton,
  MenuItem,
  Stack,
  Switch,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { useTranslation } from "react-i18next";
import type { AgentModelProtocol } from "@geochat-ai/app/model-registry";
import type { CustomProviderConfig } from "../../../../../shared/desktop/workbench-types";
import { isValidProviderEndpoint } from "../../../../../shared/desktop/provider-endpoint";
import { SettingsHint } from "./SettingsHint";

export const CUSTOM_PROTOCOLS: readonly AgentModelProtocol[] = ["openai-compatible", "anthropic", "google"];

export type CustomValidationError =
  | "nameRequired"
  | "baseUrlInvalid"
  | "apiKeyRequired"
  | "modelRequired"
  | "modelFieldsRequired"
  | "duplicateCallName"
  | null;

/**
 * Validates custom gateway configuration.
 *
 * Built-in model call names (such as `deepseek-chat` or `gpt-5`) are
 * intentionally allowed here so users can proxy flagship models through
 * custom OpenAI/Anthropic/Google-compatible gateways. All custom entries are
 * consistently namespaced as `custom:<callName>` in the model catalog, so
 * enforcing unique trimmed call names guarantees unique catalog IDs without
 * namespace collisions.
 */
export function validateCustomProvider(
  value: CustomProviderConfig,
  newSecret: string,
  persisted: CustomProviderConfig,
  credentialConfigured: boolean,
): CustomValidationError {
  if (!value.name.trim()) return "nameRequired";
  if (!isValidProviderEndpoint(value.baseUrl)) return "baseUrlInvalid";
  const bindingChanged =
    value.credentialRef.trim() !== "" &&
    (value.baseUrl.trim() !== persisted.baseUrl.trim() || value.protocol !== persisted.protocol);
  if ((!credentialConfigured || bindingChanged) && !newSecret.trim()) return "apiKeyRequired";
  if (!value.models.length) return "modelRequired";
  if (value.models.some((model) => !model.name.trim() || !model.callName.trim())) return "modelFieldsRequired";
  const callNames = value.models.map((model) => model.callName.trim());
  if (new Set(callNames).size !== callNames.length) return "duplicateCallName";
  return null;
}

function updateCustomModel(
  provider: CustomProviderConfig,
  index: number,
  patch: Partial<CustomProviderConfig["models"][number]>,
  update: (next: CustomProviderConfig) => void,
) {
  update({
    ...provider,
    models: provider.models.map((model, modelIndex) => (modelIndex === index ? { ...model, ...patch } : model)),
  });
}

function protocolLabel(protocol: AgentModelProtocol, t: ReturnType<typeof useTranslation>["t"]) {
  if (protocol === "anthropic") return t("settings.customProtocols.anthropic");
  if (protocol === "google") return t("settings.customProtocols.google");
  return t("settings.customProtocols.openaiCompatible");
}

export function CustomProviderIdentityFields({
  customProvider,
  validationError,
  validationMessage,
  disabled,
  onChange,
}: {
  customProvider: CustomProviderConfig;
  validationError: CustomValidationError;
  validationMessage: string;
  disabled: boolean;
  onChange: (next: CustomProviderConfig) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <TextField
        disabled={disabled}
        size="small"
        label={t("settings.customProviderName")}
        value={customProvider.name}
        error={validationError === "nameRequired"}
        onChange={(event) => onChange({ ...customProvider, name: event.target.value })}
      />
      <TextField
        disabled={disabled}
        size="small"
        type="url"
        label={t("settings.customBaseUrl")}
        value={customProvider.baseUrl}
        placeholder="https://api.example.com/v1"
        error={validationError === "baseUrlInvalid"}
        helperText={validationError === "baseUrlInvalid" ? validationMessage : undefined}
        onChange={(event) => onChange({ ...customProvider, baseUrl: event.target.value })}
      />
    </>
  );
}

export function CustomProviderEditor({
  customProvider,
  validationError,
  validationMessage,
  disabled,
  onChange,
}: {
  customProvider: CustomProviderConfig;
  validationError: CustomValidationError;
  validationMessage: string;
  disabled: boolean;
  onChange: (next: CustomProviderConfig) => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <TextField
        select
        disabled={disabled}
        size="small"
        label={t("settings.customProtocol")}
        value={customProvider.protocol}
        onChange={(event) =>
          onChange({
            ...customProvider,
            protocol: event.target.value as AgentModelProtocol,
          })
        }
      >
        {CUSTOM_PROTOCOLS.map((protocol) => (
          <MenuItem key={protocol} value={protocol}>
            {protocolLabel(protocol, t)}
          </MenuItem>
        ))}
      </TextField>

      <Stack spacing={1.25} sx={{ pt: 2, borderTop: 1, borderColor: "divider" }}>
        <Stack className="settings-custom-model-heading" direction="row" spacing={1}>
          <Stack spacing={0.25}>
            <SettingsHint text={t("settings.customModelsDescription")}>
              <Typography component="span" variant="subtitle2">
                {t("settings.customModels")}
              </Typography>
            </SettingsHint>
          </Stack>
          <Button
            disabled={disabled}
            size="small"
            variant="outlined"
            startIcon={<PlusIcon size={16} />}
            onClick={() =>
              onChange({
                ...customProvider,
                models: [...customProvider.models, { name: "", callName: "", supportsImages: false }],
              })
            }
          >
            {t("settings.addModel")}
          </Button>
        </Stack>

        {customProvider.models.map((model, index) => {
          const duplicateCallName =
            model.callName.trim() !== "" &&
            customProvider.models.some(
              (candidate, candidateIndex) =>
                candidateIndex !== index && candidate.callName.trim() === model.callName.trim(),
            );
          return (
            <Stack key={index} spacing={1} sx={{ p: 1.5, border: 1, borderColor: "divider", borderRadius: 1.5 }}>
              <Stack className="settings-custom-model-fields" direction="row" spacing={1}>
                <TextField
                  disabled={disabled}
                  fullWidth
                  size="small"
                  label={t("settings.customModelName")}
                  value={model.name}
                  error={validationError === "modelFieldsRequired" && !model.name.trim()}
                  onChange={(event) => updateCustomModel(customProvider, index, { name: event.target.value }, onChange)}
                />
                <TextField
                  disabled={disabled}
                  fullWidth
                  size="small"
                  label={t("settings.customModelCallName")}
                  value={model.callName}
                  error={duplicateCallName || (validationError === "modelFieldsRequired" && !model.callName.trim())}
                  helperText={duplicateCallName ? t("settings.customValidation.duplicateCallName") : undefined}
                  onChange={(event) =>
                    updateCustomModel(customProvider, index, { callName: event.target.value }, onChange)
                  }
                />
                <Tooltip title={t("settings.removeModel")}>
                  <IconButton
                    disabled={disabled}
                    aria-label={t("settings.removeModel")}
                    color="error"
                    onClick={() =>
                      onChange({
                        ...customProvider,
                        models: customProvider.models.filter((_, modelIndex) => modelIndex !== index),
                      })
                    }
                  >
                    <Trash2Icon size={18} />
                  </IconButton>
                </Tooltip>
              </Stack>
              <FormControlLabel
                control={
                  <Switch
                    disabled={disabled}
                    size="small"
                    checked={model.supportsImages}
                    onChange={(event) =>
                      updateCustomModel(customProvider, index, { supportsImages: event.target.checked }, onChange)
                    }
                  />
                }
                label={t("settings.customModelSupportsImages")}
              />
            </Stack>
          );
        })}

        {validationError ? (
          <Typography variant="caption" color="error.main">
            {validationMessage}
          </Typography>
        ) : null}
      </Stack>
    </>
  );
}
