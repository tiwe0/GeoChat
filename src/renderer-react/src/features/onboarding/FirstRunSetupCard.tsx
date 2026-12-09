import { CheckCircle2Icon, CompassIcon, KeyRoundIcon, SparklesIcon, XIcon } from "lucide-react";
import { Box, Button, Chip, Divider, IconButton, Paper, Stack, Typography } from "@mui/material";
import { useTranslation } from "react-i18next";
import { FLOATING_SURFACE_ELEVATION } from "../../theme";

export type FirstRunSetupCardProps = {
  hasConfiguredProvider: boolean;
  onOpenModelSettings: () => void;
  onTrySample: (prompt: string) => void;
  onStartTour: () => void;
  onDismiss: () => void;
  compact?: boolean;
};

export function FirstRunSetupCard({
  hasConfiguredProvider,
  onOpenModelSettings,
  onTrySample,
  onStartTour,
  onDismiss,
  compact = false,
}: FirstRunSetupCardProps) {
  const { t } = useTranslation();

  const samples = [
    {
      id: "circumcircle",
      label: t("onboarding.step2SampleCircle"),
      prompt: t("onboarding.step2SampleCirclePrompt"),
    },
    {
      id: "cube-section",
      label: t("onboarding.step2SampleCube"),
      prompt: t("onboarding.step2SampleCubePrompt"),
    },
  ];

  return (
    <Paper
      data-geochat-first-run-setup="true"
      elevation={compact ? FLOATING_SURFACE_ELEVATION : 0}
      variant={compact ? "elevation" : "outlined"}
      sx={{
        width: "100%",
        borderRadius: 2,
        border: 1,
        borderColor: "divider",
        bgcolor: "rgba(255, 255, 255, 0.97)",
        overflow: "hidden",
      }}
    >
      <Stack
        direction="row"
        spacing={1}
        sx={{
          px: 1.75,
          py: 1.25,
          alignItems: "flex-start",
          justifyContent: "space-between",
          borderBottom: 1,
          borderColor: "divider",
        }}
      >
        <Stack spacing={0.35} sx={{ minWidth: 0, flex: 1 }}>
          <Stack direction="row" spacing={0.75} sx={{ alignItems: "center" }}>
            <SparklesIcon size={15} color="#2563eb" />
            <Typography variant="caption" color="primary.main" sx={{ fontWeight: 700 }}>
              {t("onboarding.badge")}
            </Typography>
          </Stack>
          <Typography variant="subtitle2" sx={{ fontWeight: 750, lineHeight: 1.3 }}>
            {t("onboarding.title")}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ lineHeight: 1.45 }}>
            {t("onboarding.description")}
          </Typography>
        </Stack>
        <IconButton
          size="small"
          onClick={onDismiss}
          aria-label={t("onboarding.dismiss")}
          title={t("onboarding.dismiss")}
          sx={{ mt: -0.25, mr: -0.5 }}
        >
          <XIcon size={16} />
        </IconButton>
      </Stack>

      <Stack divider={<Divider flexItem />} sx={{ px: 1.75 }}>
        {/* Step 1: Connect your first model */}
        <Stack
          direction="row"
          spacing={1.25}
          data-setup-step="1"
          sx={{ py: 1.25, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", rowGap: 1 }}
        >
          <Stack direction="row" spacing={1} sx={{ alignItems: "center", minWidth: 0, flex: 1 }}>
            <Box
              aria-hidden="true"
              sx={{
                width: 24,
                height: 24,
                flexShrink: 0,
                borderRadius: "50%",
                display: "grid",
                placeItems: "center",
                bgcolor: hasConfiguredProvider ? "rgba(22, 163, 74, 0.12)" : "primary.light",
                color: hasConfiguredProvider ? "success.main" : "primary.dark",
                fontSize: "0.75rem",
                fontWeight: 750,
              }}
            >
              {hasConfiguredProvider ? <CheckCircle2Icon size={15} /> : "1"}
            </Box>
            <Stack spacing={0.25} sx={{ minWidth: 0 }}>
              <Typography variant="body2" sx={{ fontWeight: 700 }}>
                {t("onboarding.step1Title")}
              </Typography>
              <Chip
                size="small"
                variant="outlined"
                color={hasConfiguredProvider ? "success" : "default"}
                label={hasConfiguredProvider ? t("onboarding.step1Configured") : t("onboarding.step1Pending")}
                sx={{ alignSelf: "flex-start", height: 20, fontSize: "0.68rem" }}
              />
            </Stack>
          </Stack>
          <Button
            size="small"
            variant={hasConfiguredProvider ? "outlined" : "contained"}
            startIcon={<KeyRoundIcon size={14} />}
            onClick={onOpenModelSettings}
            sx={{ minHeight: 30, px: 1.25, fontSize: "0.78rem" }}
          >
            {t("onboarding.step1Action")}
          </Button>
        </Stack>

        {/* Step 2: 1-click sample construction */}
        <Stack spacing={0.85} data-setup-step="2" sx={{ py: 1.25 }}>
          <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
            <Box
              aria-hidden="true"
              sx={{
                width: 24,
                height: 24,
                flexShrink: 0,
                borderRadius: "50%",
                display: "grid",
                placeItems: "center",
                bgcolor: "primary.light",
                color: "primary.dark",
                fontSize: "0.75rem",
                fontWeight: 750,
              }}
            >
              2
            </Box>
            <Stack spacing={0.15} sx={{ minWidth: 0 }}>
              <Typography variant="body2" sx={{ fontWeight: 700 }}>
                {t("onboarding.step2Title")}
              </Typography>
              <Typography variant="caption" color="text.secondary">
                {t("onboarding.step2Description")}
              </Typography>
            </Stack>
          </Stack>
          <Stack direction="row" spacing={0.75} useFlexGap sx={{ pl: 4, flexWrap: "wrap" }}>
            {samples.map((sample) => (
              <Button
                key={sample.id}
                size="small"
                variant="outlined"
                data-setup-sample={sample.id}
                onClick={() => onTrySample(sample.prompt)}
                sx={{ minHeight: 28, px: 1.1, py: 0.25, fontSize: "0.76rem" }}
              >
                {sample.label}
              </Button>
            ))}
          </Stack>
        </Stack>

        {/* Step 3: Optional guided tour */}
        <Stack
          direction="row"
          spacing={1.25}
          data-setup-step="3"
          sx={{ py: 1.15, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", rowGap: 0.75 }}
        >
          <Stack direction="row" spacing={1} sx={{ alignItems: "center", minWidth: 0 }}>
            <Box
              aria-hidden="true"
              sx={{
                width: 24,
                height: 24,
                flexShrink: 0,
                borderRadius: "50%",
                display: "grid",
                placeItems: "center",
                bgcolor: "action.hover",
                color: "text.secondary",
                fontSize: "0.75rem",
                fontWeight: 750,
              }}
            >
              3
            </Box>
            <Typography variant="body2" color="text.secondary" sx={{ fontWeight: 600 }}>
              {t("onboarding.step3Title")}
            </Typography>
          </Stack>
          <Button
            size="small"
            variant="text"
            startIcon={<CompassIcon size={14} />}
            onClick={onStartTour}
            sx={{ minHeight: 28, px: 1, fontSize: "0.76rem" }}
          >
            {t("onboarding.step3Action")}
          </Button>
        </Stack>
      </Stack>
    </Paper>
  );
}
