import { CopyIcon, SlidersHorizontalIcon } from "lucide-react";
import { Alert, Button, IconButton, Snackbar, Stack, Tooltip, Typography } from "@mui/material";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { createStructuredLogger } from "@geochat-ai/app/structured-logger";

const logger = createStructuredLogger("renderer.error-toast");

const CREDENTIAL_ERROR_PATTERN =
  /(?:api[\s_-]?key|apikey|credential|unauthorized|authentication|invalid[\s_-]?token|\b401\b|api\s*密钥|未配置.*(?:密钥|凭据|api)|(?:密钥|凭据).*(?:无效|缺失|错误|未配置|过期)|没有配置.*(?:密钥|凭据))/i;

export function isCredentialOrApiKeyError(message: string | null | undefined): boolean {
  if (!message) return false;
  return CREDENTIAL_ERROR_PATTERN.test(message);
}

type ErrorToastProps = {
  message: string | null | undefined;
  onOpenModelSettings?: () => void;
};

/** A single, copyable diagnostic surface for renderer and backend failures. */
export function ErrorToast({ message, onOpenModelSettings }: ErrorToastProps) {
  const { t } = useTranslation();
  const [dismissedMessage, setDismissedMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const visible = Boolean(message && message !== dismissedMessage);
  const showModelSettingsCta = Boolean(onOpenModelSettings && isCredentialOrApiKeyError(message));

  useEffect(() => {
    setDismissedMessage(null);
    setCopied(false);
  }, [message]);

  async function copyError() {
    if (!message) return;
    try {
      await navigator.clipboard.writeText(message);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch (caughtError) {
      logger.warn("clipboard_copy_failed", "ERROR_TOAST_COPY_FAILED", { error: caughtError });
      // Clipboard access is permission-controlled; the error remains visible.
    }
  }

  return (
    <Snackbar
      open={visible}
      autoHideDuration={12000}
      onClose={() => setDismissedMessage(message ?? null)}
      anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
      sx={{ zIndex: (theme) => theme.zIndex.snackbar + 1, pointerEvents: "auto" }}
    >
      <Alert
        severity="error"
        variant="filled"
        onClose={() => setDismissedMessage(message ?? null)}
        action={
          <Stack direction="row" spacing={0.5} sx={{ alignItems: "center" }}>
            {showModelSettingsCta && (
              <Button
                type="button"
                size="small"
                color="inherit"
                variant="outlined"
                data-error-toast-action="model-settings"
                startIcon={<SlidersHorizontalIcon size={14} />}
                onClick={() => {
                  setDismissedMessage(message ?? null);
                  onOpenModelSettings?.();
                }}
                sx={{
                  whiteSpace: "nowrap",
                  borderColor: "rgba(255, 255, 255, 0.55)",
                  textTransform: "none",
                  fontWeight: 700,
                  px: 1,
                  py: 0.25,
                  minHeight: 28,
                }}
              >
                {t("common.openModelSettings")}
              </Button>
            )}
            <Tooltip title={copied ? t("common.copied") : t("common.copyError")}>
              <IconButton
                color="inherit"
                size="small"
                aria-label={copied ? t("common.copied") : t("common.copyError")}
                onClick={() => void copyError()}
              >
                <CopyIcon size={18} />
              </IconButton>
            </Tooltip>
          </Stack>
        }
        sx={{
          alignItems: "flex-start",
          maxWidth: "min(680px, calc(100vw - 32px))",
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
        }}
      >
        <Stack spacing={0.25} sx={{ minWidth: 0 }}>
          <Typography variant="caption" sx={{ fontWeight: 800 }}>
            {t("common.error")}
          </Typography>
          <Typography variant="body2" component="div" sx={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {message}
          </Typography>
        </Stack>
      </Alert>
    </Snackbar>
  );
}
