import { ChevronLeftIcon, ChevronRightIcon, HistoryIcon, SkipForwardIcon } from "lucide-react";
import { Box, Button, CircularProgress, IconButton, Paper, Stack, Tooltip, Typography } from "@mui/material";
import { useTranslation } from "react-i18next";
import { FLOATING_SURFACE_ELEVATION } from "../../theme";
import type { ConstructionCheckpoint } from "./useConstructionTimeline";

export type ConstructionTimelineBarProps = {
  checkpoints: readonly ConstructionCheckpoint[];
  activeIndex: number;
  busy?: boolean;
  error?: string | null;
  disabled?: boolean;
  variant?: "inline" | "floating";
  onPrev: () => void;
  onNext: () => void;
  onReturnToLatest: () => void;
};

export function ConstructionTimelineBar({
  checkpoints,
  activeIndex,
  busy = false,
  error = null,
  disabled = false,
  variant = "inline",
  onPrev,
  onNext,
  onReturnToLatest,
}: ConstructionTimelineBarProps) {
  const { t } = useTranslation();

  if (checkpoints.length < 2) return null;

  const safeIndex = Math.max(0, Math.min(checkpoints.length - 1, activeIndex));
  const currentCheckpoint = checkpoints[safeIndex];
  const isFirst = safeIndex <= 0;
  const isLatest = safeIndex >= checkpoints.length - 1;
  const controlsDisabled = disabled || busy;
  const isFloating = variant === "floating";

  return (
    <Paper
      role="region"
      aria-label={t("timeline.ariaLabel")}
      data-construction-timeline="true"
      data-timeline-step={`${safeIndex + 1}/${checkpoints.length}`}
      elevation={isFloating ? FLOATING_SURFACE_ELEVATION : 0}
      variant={isFloating ? "elevation" : "outlined"}
      sx={{
        px: 1,
        py: 0.45,
        borderRadius: isFloating ? 999 : 1.5,
        border: 1,
        borderColor: "divider",
        bgcolor: "rgba(255, 255, 255, 0.97)",
        pointerEvents: "auto",
      }}
    >
      <Stack spacing={0.25}>
        <Stack
          direction="row"
          spacing={0.5}
          sx={{ alignItems: "center", justifyContent: "space-between", minWidth: 0 }}
        >
          <Stack direction="row" spacing={0.5} sx={{ alignItems: "center", minWidth: 0 }}>
            {busy ? <CircularProgress size={13} /> : <HistoryIcon size={14} color="#526079" />}
            <Tooltip title={currentCheckpoint?.label ?? ""} arrow>
              <Typography
                variant="caption"
                noWrap
                sx={{
                  fontWeight: 700,
                  color: "text.primary",
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                {t("timeline.stepCounter", { current: safeIndex + 1, total: checkpoints.length })}
              </Typography>
            </Tooltip>
          </Stack>

          <Stack direction="row" spacing={0.25} sx={{ alignItems: "center", flexShrink: 0 }}>
            <Tooltip title={t("timeline.prev")} arrow>
              <span>
                <IconButton
                  size="small"
                  disabled={controlsDisabled || isFirst}
                  onClick={onPrev}
                  aria-label={t("timeline.prev")}
                  sx={{ width: 26, height: 26 }}
                >
                  <ChevronLeftIcon size={15} />
                </IconButton>
              </span>
            </Tooltip>
            <Tooltip title={t("timeline.next")} arrow>
              <span>
                <IconButton
                  size="small"
                  disabled={controlsDisabled || isLatest}
                  onClick={onNext}
                  aria-label={t("timeline.next")}
                  sx={{ width: 26, height: 26 }}
                >
                  <ChevronRightIcon size={15} />
                </IconButton>
              </span>
            </Tooltip>
            {!isLatest ? (
              <Button
                size="small"
                variant="text"
                disabled={controlsDisabled}
                onClick={onReturnToLatest}
                endIcon={<SkipForwardIcon size={13} />}
                sx={{
                  minHeight: 24,
                  minWidth: 0,
                  px: 0.75,
                  py: 0,
                  fontSize: "0.72rem",
                  lineHeight: 1.2,
                }}
              >
                {t("timeline.returnToLatest")}
              </Button>
            ) : null}
          </Stack>
        </Stack>
        {error ? (
          <Box>
            <Typography variant="caption" color="error.main" sx={{ display: "block", fontSize: "0.7rem" }}>
              {t("timeline.restoreFailed", { message: error })}
            </Typography>
          </Box>
        ) : null}
      </Stack>
    </Paper>
  );
}
