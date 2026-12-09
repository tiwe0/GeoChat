import {
  CheckCircle2Icon,
  CloudDownloadIcon,
  CloudIcon,
  LibraryBigIcon,
  ShieldAlertIcon,
  WifiOffIcon,
} from "lucide-react";
import type { KeyboardEvent } from "react";
import { Box, Button, Chip, CircularProgress, Skeleton, Stack, Typography } from "@mui/material";
import { useTranslation } from "react-i18next";
import type { DesktopProblemBankCacheState, DesktopProblemBankDownloadState } from "../../../../shared/desktop-api";
import { resolveBankOfflineReady, type ProblemBankListItem, type ProblemLoadState } from "./problemBankStore";

export function ProblemBankSkeleton() {
  const { t } = useTranslation();
  return (
    <Stack className="problem-bank-loading-stack" spacing={1} aria-label={t("problemBank.loading")} role="status">
      {[0, 1, 2].map((item) => (
        <Box key={item} className="problem-bank-sidecar-skeleton">
          <Skeleton animation="wave" variant="text" width="58%" />
          <Skeleton animation="wave" variant="text" width="82%" />
          <Skeleton animation="wave" variant="text" width="34%" />
        </Box>
      ))}
    </Stack>
  );
}

function reuseChipProps(policy: ProblemBankListItem["reusePolicy"], t: ReturnType<typeof useTranslation>["t"]) {
  if (policy === "allowed") {
    return { label: t("problemBank.reuseAllowed"), color: "success" as const, warning: false };
  }
  if (policy === "restricted") {
    return { label: t("problemBank.reuseRestricted"), color: "warning" as const, warning: true };
  }
  return { label: t("problemBank.reuseUnknown"), color: "default" as const, warning: true };
}

function handleCardKeyDown(event: KeyboardEvent<HTMLElement>, activate: () => void) {
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  activate();
}

export function ProblemBankCatalog({
  sets,
  visibleSets,
  loadState,
  error,
  online,
  hasDesktopApi,
  cloudReady,
  cacheState,
  downloadStates,
  syncing,
  onRetry,
  onSyncCloud,
  onOpenBank,
  onPrefetchBank,
}: {
  sets: ProblemBankListItem[];
  visibleSets: ProblemBankListItem[];
  loadState: ProblemLoadState;
  error: string | null;
  online: boolean;
  hasDesktopApi: boolean;
  cloudReady: boolean;
  cacheState: DesktopProblemBankCacheState | null;
  downloadStates: Record<string, DesktopProblemBankDownloadState>;
  syncing: boolean;
  onRetry: () => void;
  onSyncCloud: () => void;
  onOpenBank: (bank: ProblemBankListItem) => void;
  onPrefetchBank: (bank: ProblemBankListItem) => void;
}) {
  const { t } = useTranslation();
  const cloudActionLabel =
    cloudReady && cacheState?.updateAvailable ? t("problemBank.updateCloud") : t("problemBank.loadCloud");

  if (loadState === "loading") return <ProblemBankSkeleton />;

  return (
    <>
      {!online ? (
        <Box className="problem-bank-offline-notice" role="status">
          <Stack direction="row" spacing={0.75} sx={{ alignItems: "center" }}>
            <WifiOffIcon size={15} />
            <Typography variant="caption" sx={{ fontWeight: 600 }}>
              {t("problemBank.offlineNotice")}
            </Typography>
          </Stack>
        </Box>
      ) : null}

      {hasDesktopApi && (!cloudReady || cacheState?.updateAvailable) ? (
        <Box className="problem-bank-cloud-loader" role="status">
          <Stack direction="row" spacing={1} sx={{ minWidth: 0, alignItems: "center" }}>
            <CloudDownloadIcon color="#2563eb" size={18} />
            <Typography variant="body2" sx={{ minWidth: 0, flex: 1, fontWeight: 700 }}>
              {cloudReady ? t("problemBank.cloudUpdateAvailable") : t("problemBank.cloudNotLoaded")}
            </Typography>
            <Button
              size="small"
              variant="contained"
              disableElevation
              disabled={syncing || !online}
              onClick={onSyncCloud}
            >
              {syncing ? <CircularProgress size={15} color="inherit" /> : cloudActionLabel}
            </Button>
          </Stack>
        </Box>
      ) : null}

      {error ? (
        <Box className="problem-bank-sidecar-state problem-bank-sidecar-state-compact" role="alert">
          <Typography variant="body2" sx={{ fontWeight: 700 }}>
            {t("problemBank.loadFailed")}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {error}
          </Typography>
          <Button size="small" onClick={onRetry}>
            {t("problemBank.retry")}
          </Button>
        </Box>
      ) : sets.length === 0 ? (
        <Box className="problem-bank-sidecar-state">
          <LibraryBigIcon color="#9ca3af" />
          <Typography variant="body2" sx={{ fontWeight: 700 }}>
            {t("problemBank.emptyTitle")}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {t("problemBank.emptyDescription")}
          </Typography>
          <Button size="small" onClick={onRetry}>
            {t("problemBank.retry")}
          </Button>
        </Box>
      ) : visibleSets.length === 0 ? (
        <Box className="problem-bank-sidecar-state">
          <Typography variant="body2" sx={{ fontWeight: 700 }}>
            {t("problemBank.noMatches")}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {t("problemBank.tryAnotherSearch")}
          </Typography>
        </Box>
      ) : (
        <Stack className="problem-bank-sidecar-list" spacing={0.75}>
          {visibleSets.map((set) => {
            const offlineReady = resolveBankOfflineReady(set, downloadStates);
            const reuse =
              set.reusePolicy || set.source === "cloud" ? reuseChipProps(set.reusePolicy ?? "unknown", t) : null;
            return (
              <Box
                key={set.id}
                component="article"
                role="button"
                tabIndex={0}
                data-problem-bank-source={set.source}
                data-problem-bank-slug={set.bankSlug ?? set.slug}
                className="problem-bank-sidecar-item problem-bank-sidecar-item-action"
                onClick={() => onOpenBank(set)}
                onKeyDown={(event) => handleCardKeyDown(event, () => onOpenBank(set))}
                onPointerEnter={() => onPrefetchBank(set)}
                onFocus={() => onPrefetchBank(set)}
              >
                <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
                  <Box className="problem-bank-sidecar-source" aria-hidden="true">
                    {set.source === "cloud" ? <CloudIcon size={18} /> : <LibraryBigIcon size={18} />}
                  </Box>
                  <Box sx={{ minWidth: 0, flex: 1, textAlign: "left" }}>
                    <Stack direction="row" spacing={0.75} sx={{ alignItems: "center" }}>
                      <Typography
                        variant="body2"
                        sx={{ minWidth: 0, flex: 1, fontWeight: 720 }}
                        noWrap
                        title={set.title}
                      >
                        {set.title}
                      </Typography>
                      <Chip
                        size="small"
                        variant="outlined"
                        label={set.source === "cloud" ? t("problemBank.cloudBank") : t("problemBank.localBank")}
                      />
                    </Stack>
                    {set.description ? (
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        sx={{
                          mt: 0.35,
                          display: "-webkit-box",
                          overflow: "hidden",
                          WebkitBoxOrient: "vertical",
                          WebkitLineClamp: 2,
                        }}
                      >
                        {set.description}
                      </Typography>
                    ) : null}
                    <Stack
                      direction="row"
                      spacing={0.5}
                      useFlexGap
                      sx={{ mt: 0.7, flexWrap: "wrap", alignItems: "center" }}
                    >
                      <Typography variant="caption" color="text.secondary">
                        {t("problemBank.problemCount", { count: set.problemCount })}
                      </Typography>
                      {offlineReady ? (
                        <Chip
                          size="small"
                          color="success"
                          variant="outlined"
                          icon={<CheckCircle2Icon size={12} />}
                          label={t("problemBank.offlineReady")}
                        />
                      ) : null}
                      {reuse ? (
                        <Chip
                          size="small"
                          color={reuse.color}
                          variant="outlined"
                          icon={reuse.warning ? <ShieldAlertIcon size={12} /> : undefined}
                          label={reuse.label}
                        />
                      ) : null}
                    </Stack>
                  </Box>
                </Stack>
              </Box>
            );
          })}
        </Stack>
      )}
    </>
  );
}
