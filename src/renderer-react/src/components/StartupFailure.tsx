import { useState } from "react";
import { Alert, Button, CssBaseline, Paper, Stack, ThemeProvider, Typography } from "@mui/material";
import { installedDesktopApi } from "../../../shared/desktop/tauri-bridge";
import i18n, { resolveAppLanguage } from "../i18n";
import { en } from "../i18n/locales/en";
import { zhCN } from "../i18n/locales/zh-CN";
import { copilotTheme, FLOATING_SURFACE_ELEVATION } from "../theme";

export function StartupFailure({ error, language }: { error: unknown; language?: string }) {
  const [logError, setLogError] = useState<string | null>(null);
  const resolvedLanguage = resolveAppLanguage(
    language ??
      (i18n.isInitialized ? (i18n.resolvedLanguage ?? i18n.language) : undefined) ??
      (typeof navigator !== "undefined" ? navigator.language : "en"),
  );
  const copy = resolvedLanguage === "zh-CN" ? zhCN.startupFailure : en.startupFailure;
  const message = error instanceof Error && error.message.trim() ? error.message : String(error || copy.unknownError);
  const api = typeof window !== "undefined" ? installedDesktopApi() : undefined;

  return (
    <ThemeProvider theme={copilotTheme}>
      <CssBaseline />
      <Stack
        sx={{ minHeight: "100vh", alignItems: "center", justifyContent: "center", p: 3, bgcolor: "background.default" }}
      >
        <Paper elevation={FLOATING_SURFACE_ELEVATION} sx={{ width: "min(560px, 100%)", p: 3 }}>
          <Stack spacing={2}>
            <Typography variant="h5" component="h1">
              {copy.title}
            </Typography>
            <Typography color="text.secondary">{copy.description}</Typography>
            <Alert severity="error" sx={{ overflowWrap: "anywhere" }}>
              {message}
            </Alert>
            {logError ? <Alert severity="warning">{logError}</Alert> : null}
            <Stack direction={{ xs: "column", sm: "row" }} spacing={1}>
              <Button variant="contained" onClick={() => window.location.reload()}>
                {copy.retry}
              </Button>
              <Button
                variant="outlined"
                disabled={!api}
                onClick={() => {
                  setLogError(null);
                  void api?.openLogDirectory().catch((caught) => {
                    setLogError(caught instanceof Error ? caught.message : String(caught));
                  });
                }}
              >
                {copy.openLogDirectory}
              </Button>
            </Stack>
          </Stack>
        </Paper>
      </Stack>
    </ThemeProvider>
  );
}
