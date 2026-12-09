import { ChevronDownIcon, CompassIcon, ImageIcon, MessageSquarePlusIcon, ShieldAlertIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Box, Button, Chip, Skeleton, Stack, Typography } from "@mui/material";
import { useTranslation } from "react-i18next";
import { Streamdown } from "streamdown";
import { createStructuredLogger } from "@geochat-ai/app/structured-logger";
import type { DesktopProblemDetail } from "../../../../shared/desktop-api";
import { STREAMDOWN_PLUGINS } from "../chat/streamdownPlugins";
import { useStreamdownTranslations } from "../../i18n/useStreamdownTranslations";
import { SettingsDisclosure } from "../desktop/settings/SettingsDisclosure";
import {
  buildProblemHandoffPayload,
  isRestrictedOrUnknownReuse,
  normalizeProblemMarkdown,
  resolveProblemLicenseName,
  resolveProblemReusePolicy,
  type ProblemBankListItem,
  type ProblemHandoffMode,
  type ProblemHandoffPayload,
  type ProblemLoadState,
  type ProblemRow,
} from "./problemBankStore";

const logger = createStructuredLogger("problem-bank.detail");

export function ProblemDetailSkeleton() {
  const { t } = useTranslation();
  return (
    <Stack
      className="problem-bank-loading-stack problem-bank-detail-skeleton"
      spacing={1.25}
      aria-label={t("problemBank.loadingDetail")}
      role="status"
    >
      <Box className="problem-bank-detail-section">
        <Skeleton animation="wave" variant="text" width="36%" />
        <Skeleton animation="wave" variant="text" width="94%" />
        <Skeleton animation="wave" variant="text" width="88%" />
        <Skeleton animation="wave" variant="text" width="64%" />
      </Box>
      <Skeleton animation="wave" variant="rounded" height={156} />
      <Box className="problem-bank-detail-section">
        <Skeleton animation="wave" variant="text" width="28%" />
        <Skeleton animation="wave" variant="text" width="78%" />
        <Skeleton animation="wave" variant="text" width="52%" />
      </Box>
    </Stack>
  );
}

export function ProblemDetail({
  bank,
  summary,
  detail,
  state,
  error,
  onRetry,
  onUseProblem,
  onHandoffProblem,
}: {
  bank: ProblemBankListItem | null;
  summary: ProblemRow;
  detail: DesktopProblemDetail | null;
  state: ProblemLoadState;
  error: string | null;
  onRetry: () => void;
  onUseProblem: (problem: string) => void;
  onHandoffProblem?: (payload: ProblemHandoffPayload) => void;
}) {
  const { t } = useTranslation();
  const [answerExpanded, setAnswerExpanded] = useState(false);

  useEffect(() => {
    setAnswerExpanded(false);
  }, [summary.id, detail?.problem.id]);

  if (state === "loading") return <ProblemDetailSkeleton />;
  if (state === "error" || !detail) {
    return (
      <Box className="problem-bank-sidecar-state" role="alert">
        <Typography variant="body2" sx={{ fontWeight: 700 }}>
          {t("problemBank.detailLoadFailed")}
        </Typography>
        <Typography variant="caption" color="text.secondary">
          {error}
        </Typography>
        <Button size="small" onClick={onRetry}>
          {t("problemBank.retry")}
        </Button>
      </Box>
    );
  }

  const problem = detail.problem;
  const answer = problem.answer;
  const hasAnswerContent = Boolean(answer && (answer.final || answer.analysis || answer.solution));
  const media = problem.media ?? [];
  const reusePolicy = resolveProblemReusePolicy(detail, bank, summary);
  const licenseName = resolveProblemLicenseName(detail, summary);
  const restrictedOrUnknown = isRestrictedOrUnknownReuse(reusePolicy);
  const datasetLabel = problem.source?.datasetId ?? bank?.datasetId ?? bank?.title ?? summary.id;
  const releaseLabel = detail.releaseId || bank?.releaseId || (bank?.source === "local" ? t("problemBank.local") : "");
  const reuseLabel =
    reusePolicy === "allowed"
      ? t("problemBank.reuseAllowed")
      : reusePolicy === "restricted"
        ? t("problemBank.reuseRestricted")
        : t("problemBank.reuseUnknown");

  const triggerHandoff = (mode: ProblemHandoffMode) => {
    const payload = buildProblemHandoffPayload({
      mode,
      summary,
      detail,
      bank,
      canvasInstruction: t("problemBank.canvasAnalysisInstruction"),
    });
    if (onHandoffProblem) {
      onHandoffProblem(payload);
    } else {
      onUseProblem(payload.prompt);
    }
  };

  return (
    <Stack className="problem-bank-detail" spacing={1.25}>
      <Box className="problem-bank-detail-section">
        <Stack direction="row" spacing={0.75} useFlexGap sx={{ alignItems: "center", flexWrap: "wrap", mb: 0.75 }}>
          {bank ? (
            <Chip
              size="small"
              variant="outlined"
              label={bank.source === "cloud" ? t("problemBank.cloudBank") : t("problemBank.localBank")}
            />
          ) : null}
          {problem.taxonomy?.difficulty ? (
            <Chip size="small" variant="outlined" label={problem.taxonomy.difficulty} />
          ) : null}
          <Typography variant="caption" color="text.secondary">
            {datasetLabel}
          </Typography>
        </Stack>
        <ProblemMarkdown>{problem.prompt || summary.promptPreview || summary.id}</ProblemMarkdown>
      </Box>

      {media.map((item, index) => {
        const src = item.r2Url || item.url || item.trackingUrl;
        return src ? (
          <ProblemMedia
            key={`${src}-${index}`}
            src={src}
            alt={item.alt || t("problemBank.problemImage", { index: index + 1 })}
          />
        ) : null;
      })}

      <Box className="problem-bank-detail-section problem-bank-detail-provenance">
        <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: "wrap", alignItems: "center" }}>
          <Typography variant="caption" color="text.secondary">
            {t("problemBank.provenanceDataset")}: {datasetLabel}
          </Typography>
          {releaseLabel ? (
            <Typography variant="caption" color="text.secondary">
              · {t("problemBank.provenanceRelease")}: {releaseLabel}
            </Typography>
          ) : null}
          {licenseName ? (
            <Typography variant="caption" color="text.secondary">
              · {t("problemBank.provenanceLicense")}: {licenseName}
            </Typography>
          ) : null}
          <Chip
            size="small"
            variant="outlined"
            color={reusePolicy === "allowed" ? "success" : reusePolicy === "restricted" ? "warning" : "default"}
            label={`${t("problemBank.provenanceReuse")}: ${reuseLabel}`}
          />
        </Stack>

        {restrictedOrUnknown ? (
          <Box
            role="note"
            className="problem-bank-reuse-warning"
            sx={{
              mt: 1,
              p: 1,
              borderRadius: 1.5,
              border: 1,
              borderColor: "warning.light",
              bgcolor: "rgba(245, 158, 11, 0.08)",
              display: "flex",
              alignItems: "flex-start",
              gap: 0.75,
            }}
          >
            <ShieldAlertIcon size={16} color="#b45309" style={{ flexShrink: 0, marginTop: 2 }} />
            <Typography variant="caption" color="text.secondary">
              {reusePolicy === "restricted"
                ? t("problemBank.reuseWarningRestricted")
                : t("problemBank.reuseWarningUnknown")}
            </Typography>
          </Box>
        ) : null}

        <Stack direction="row" spacing={1} useFlexGap sx={{ justifyContent: "flex-end", flexWrap: "wrap", mt: 1.25 }}>
          <Button
            size="small"
            variant="outlined"
            startIcon={<CompassIcon size={16} />}
            onClick={() => triggerHandoff("canvas")}
          >
            {t("problemBank.analyzeOnCanvas")}
          </Button>
          <Button
            size="small"
            variant="contained"
            disableElevation
            startIcon={<MessageSquarePlusIcon size={16} />}
            onClick={() => triggerHandoff("chat")}
          >
            {t("problemBank.sendToChat")}
          </Button>
        </Stack>
      </Box>

      {hasAnswerContent && answer ? (
        <Box className="problem-bank-detail-section problem-bank-detail-answer">
          <Button
            fullWidth
            size="small"
            variant="text"
            aria-expanded={answerExpanded}
            onClick={() => setAnswerExpanded((current) => !current)}
            endIcon={
              <ChevronDownIcon
                size={16}
                style={{
                  transform: answerExpanded ? "rotate(180deg)" : "none",
                  transition: "transform 160ms ease",
                }}
              />
            }
            sx={{
              justifyContent: "space-between",
              px: 0.5,
              py: 0.25,
              color: "text.primary",
              fontWeight: 700,
              textTransform: "none",
            }}
          >
            {answerExpanded ? t("problemBank.hideAnswer") : t("problemBank.showAnswer")}
          </Button>
          <SettingsDisclosure open={answerExpanded}>
            {answerExpanded ? (
              <Box sx={{ pt: 1 }}>
                {answer.final ? (
                  <>
                    <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                      {t("problemBank.answer")}
                    </Typography>
                    <ProblemMarkdown>{answer.final}</ProblemMarkdown>
                  </>
                ) : null}
                {answer.analysis || answer.solution ? (
                  <>
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ mt: 1, display: "block", fontWeight: 700 }}
                    >
                      {t("problemBank.analysis")}
                    </Typography>
                    <ProblemMarkdown>{answer.analysis || answer.solution || ""}</ProblemMarkdown>
                  </>
                ) : null}
              </Box>
            ) : null}
          </SettingsDisclosure>
        </Box>
      ) : null}
    </Stack>
  );
}

function ProblemMedia({ src, alt }: { src: string; alt: string }) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  if (failed) {
    return (
      <Box className="problem-bank-detail-image-fallback" role="alert">
        <ImageIcon color="#9ca3af" />
        <Typography variant="caption" color="text.secondary">
          {t("problemBank.imageLoadFailed")}
        </Typography>
        <Button
          size="small"
          onClick={() => {
            setAttempt((current) => current + 1);
            setFailed(false);
          }}
        >
          {t("problemBank.retry")}
        </Button>
      </Box>
    );
  }

  return (
    <Box
      key={attempt}
      component="img"
      className="problem-bank-detail-image"
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => {
        logger.warn("media_load_failed", "PROBLEM_BANK_MEDIA_LOAD_FAILED");
        setFailed(true);
      }}
    />
  );
}

function ProblemMarkdown({ children }: { children: string }) {
  const translations = useStreamdownTranslations();
  return (
    <Streamdown
      className="copilot-markdown problem-bank-problem-markdown"
      plugins={STREAMDOWN_PLUGINS}
      translations={translations}
    >
      {normalizeProblemMarkdown(children)}
    </Streamdown>
  );
}
