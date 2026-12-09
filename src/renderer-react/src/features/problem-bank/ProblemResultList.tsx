import katex from "katex";
import { ImageIcon, SearchIcon, XIcon } from "lucide-react";
import { memo, useMemo, type KeyboardEvent } from "react";
import {
  Box,
  Button,
  Chip,
  CircularProgress,
  InputAdornment,
  Skeleton,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { useTranslation } from "react-i18next";
import {
  EMPTY_PROBLEM_FACET_FILTERS,
  extractProblemFacets,
  filterProblemRows,
  hasActiveProblemFilters,
  normalizeProblemMarkdown,
  type ProblemFacetFilters,
  type ProblemPageState,
  type ProblemRow,
} from "./problemBankStore";

export function ProblemIndexSkeleton() {
  const { t } = useTranslation();
  return (
    <Stack
      className="problem-bank-loading-stack"
      spacing={0.75}
      aria-label={t("problemBank.loadingIndex")}
      role="status"
    >
      {[0, 1, 2, 3].map((item) => (
        <Box key={item} className="problem-bank-problem-card problem-bank-index-skeleton">
          <Skeleton animation="wave" variant="text" width="24%" />
          <Skeleton animation="wave" variant="text" width={item % 2 === 0 ? "92%" : "84%"} />
          <Skeleton animation="wave" variant="text" width="68%" />
        </Box>
      ))}
    </Stack>
  );
}

type PreviewToken = { kind: "text"; value: string } | { kind: "math"; value: string; displayMode: boolean };

const MATH_SEGMENT_PATTERN = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$([^$\n]+?)\$/g;

export function tokenizeProblemMathPreview(raw: string): PreviewToken[] {
  const normalized = normalizeProblemMarkdown(raw)
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  const clipped = normalized.length > 260 ? `${normalized.slice(0, 260).trimEnd()}…` : normalized;
  const tokens: PreviewToken[] = [];
  let cursor = 0;

  for (const match of clipped.matchAll(MATH_SEGMENT_PATTERN)) {
    const index = match.index ?? 0;
    if (index > cursor) {
      tokens.push({ kind: "text", value: clipped.slice(cursor, index) });
    }
    const displayExpr = match[1] ?? match[2];
    const inlineExpr = match[3] ?? match[4];
    if (displayExpr !== undefined) {
      tokens.push({ kind: "math", value: displayExpr.trim(), displayMode: false });
    } else if (inlineExpr !== undefined) {
      tokens.push({ kind: "math", value: inlineExpr.trim(), displayMode: false });
    }
    cursor = index + match[0].length;
  }

  if (cursor < clipped.length) {
    tokens.push({ kind: "text", value: clipped.slice(cursor) });
  }
  return tokens;
}

/**
 * Lightweight plain + KaTeX preview for result list rows.
 * Avoids mounting N full Streamdown + Shiki instances in long problem lists.
 */
export const ProblemMathPreview = memo(function ProblemMathPreview({ text }: { text: string }) {
  const rendered = useMemo(() => {
    return tokenizeProblemMathPreview(text).map((token, index) => {
      if (token.kind === "text") {
        return { key: `t-${index}`, text: token.value, html: null };
      }
      try {
        const html = katex.renderToString(token.value, {
          displayMode: token.displayMode,
          throwOnError: false,
          strict: "ignore",
          trust: false,
        });
        return { key: `m-${index}`, text: null, html };
      } catch {
        return { key: `f-${index}`, text: `$${token.value}$`, html: null };
      }
    });
  }, [text]);

  return (
    <Box className="problem-bank-problem-preview">
      {rendered.map((segment) =>
        segment.html !== null ? (
          <span
            key={segment.key}
            className="problem-bank-katex-inline"
            dangerouslySetInnerHTML={{ __html: segment.html }}
          />
        ) : (
          <span key={segment.key}>{segment.text}</span>
        ),
      )}
    </Box>
  );
});

function handleRowKeyDown(event: KeyboardEvent<HTMLElement>, activate: () => void) {
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  activate();
}

export function ProblemResultList({
  problems,
  filters,
  state,
  error,
  hasMore,
  onFiltersChange,
  onRetry,
  onOpenProblem,
  onPrefetchProblem,
}: {
  problems: ProblemRow[];
  filters: ProblemFacetFilters;
  state: ProblemPageState;
  error: string | null;
  hasMore: boolean;
  onFiltersChange: (next: ProblemFacetFilters) => void;
  onRetry: () => void;
  onOpenProblem: (problem: ProblemRow) => void;
  onPrefetchProblem: (problem: ProblemRow) => void;
}) {
  const { t } = useTranslation();
  const facets = useMemo(() => extractProblemFacets(problems), [problems]);
  const filteredProblems = useMemo(() => filterProblemRows(problems, filters), [problems, filters]);
  const filtering = hasActiveProblemFilters(filters);

  if (state === "loading" && problems.length === 0) return <ProblemIndexSkeleton />;

  const toggleFacet = (key: "dataset" | "grade" | "construction" | "modality", value: string) => {
    onFiltersChange({
      ...filters,
      [key]: filters[key] === value ? null : value,
    });
  };

  const facetChips: Array<{
    key: string;
    label: string;
    active: boolean;
    onClick: () => void;
  }> = [
    ...(facets.mediaCount > 0 || filters.mediaOnly
      ? [
          {
            key: "mediaOnly",
            label: `${t("problemBank.filterMedia")} (${facets.mediaCount})`,
            active: filters.mediaOnly,
            onClick: () => onFiltersChange({ ...filters, mediaOnly: !filters.mediaOnly }),
          },
        ]
      : []),
    ...facets.datasets.slice(0, 4).map((value) => ({
      key: `dataset:${value}`,
      label: `${t("problemBank.filterDataset")}: ${value}`,
      active: filters.dataset === value,
      onClick: () => toggleFacet("dataset", value),
    })),
    ...facets.grades.slice(0, 4).map((value) => ({
      key: `grade:${value}`,
      label: `${t("problemBank.filterGrade")}: ${value}`,
      active: filters.grade === value,
      onClick: () => toggleFacet("grade", value),
    })),
    ...facets.constructions.slice(0, 4).map((value) => ({
      key: `construction:${value}`,
      label: `${t("problemBank.filterConstruction")}: ${value}`,
      active: filters.construction === value,
      onClick: () => toggleFacet("construction", value),
    })),
    ...facets.modalities.slice(0, 3).map((value) => ({
      key: `modality:${value}`,
      label: `${t("problemBank.filterModality")}: ${value}`,
      active: filters.modality === value,
      onClick: () => toggleFacet("modality", value),
    })),
  ];

  return (
    <Stack className="problem-bank-waterfall" spacing={1}>
      <Box className="problem-bank-results-toolbar">
        <TextField
          fullWidth
          size="small"
          value={filters.query}
          onChange={(event) => onFiltersChange({ ...filters, query: event.target.value })}
          placeholder={t("problemBank.searchProblemsPlaceholder")}
          slotProps={{
            htmlInput: { "aria-label": t("problemBank.searchProblemsLabel") },
            input: {
              startAdornment: (
                <InputAdornment position="start">
                  <SearchIcon size={16} />
                </InputAdornment>
              ),
              endAdornment: filters.query ? (
                <InputAdornment position="end">
                  <Button
                    size="small"
                    sx={{ minWidth: 0, p: 0.25 }}
                    aria-label={t("problemBank.filterClear")}
                    onClick={() => onFiltersChange({ ...filters, query: "" })}
                  >
                    <XIcon size={14} />
                  </Button>
                </InputAdornment>
              ) : undefined,
            },
          }}
        />

        {facetChips.length > 0 || filtering ? (
          <Stack
            direction="row"
            spacing={0.5}
            useFlexGap
            className="problem-bank-facet-chips"
            sx={{ mt: 0.75, flexWrap: "wrap", alignItems: "center" }}
          >
            {facetChips.map((chip) => (
              <Chip
                key={chip.key}
                size="small"
                clickable
                color={chip.active ? "primary" : "default"}
                variant={chip.active ? "filled" : "outlined"}
                label={chip.label}
                onClick={chip.onClick}
              />
            ))}
            {filtering ? (
              <Chip
                size="small"
                clickable
                variant="outlined"
                color="secondary"
                label={t("problemBank.filterClear")}
                onClick={() => onFiltersChange(EMPTY_PROBLEM_FACET_FILTERS)}
              />
            ) : null}
          </Stack>
        ) : null}

        {filtering ? (
          <Typography variant="caption" color="text.secondary" aria-live="polite" sx={{ mt: 0.5, display: "block" }}>
            {t("problemBank.filteredCount", { shown: filteredProblems.length, loaded: problems.length })}
          </Typography>
        ) : null}
      </Box>

      {filteredProblems.length === 0 && problems.length > 0 ? (
        <Box className="problem-bank-sidecar-state problem-bank-sidecar-state-compact">
          <Typography variant="body2" sx={{ fontWeight: 700 }}>
            {t("problemBank.noFilterMatches")}
          </Typography>
          <Button size="small" onClick={() => onFiltersChange(EMPTY_PROBLEM_FACET_FILTERS)}>
            {t("problemBank.filterClear")}
          </Button>
        </Box>
      ) : null}

      {filteredProblems.map((problem, index) => (
        <Box
          key={problem.id}
          component="article"
          role="button"
          tabIndex={0}
          className="problem-bank-problem-card problem-bank-problem-card-action"
          onClick={() => onOpenProblem(problem)}
          onKeyDown={(event) => handleRowKeyDown(event, () => onOpenProblem(problem))}
          onPointerEnter={() => onPrefetchProblem(problem)}
          onFocus={() => onPrefetchProblem(problem)}
        >
          <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", mb: 0.55, flexWrap: "wrap" }}>
            <Typography variant="caption" color="text.secondary">
              #{index + 1}
            </Typography>
            {problem.difficulty ? <Chip size="small" variant="outlined" label={problem.difficulty} /> : null}
            {problem.grade ? <Chip size="small" variant="outlined" label={problem.grade} /> : null}
            {problem.hasMedia ? (
              <ImageIcon color="#6b7280" size={15} aria-label={t("problemBank.filterMedia")} />
            ) : null}
          </Stack>
          <ProblemMathPreview text={problem.promptPreview || problem.id} />
          {problem.knowledge?.length ? (
            <Typography variant="caption" color="text.secondary" sx={{ mt: 0.65, display: "block" }}>
              {problem.knowledge.slice(0, 3).join(" · ")}
            </Typography>
          ) : null}
        </Box>
      ))}

      {state === "loading" ? (
        <Box className="problem-bank-page-status" aria-live="polite">
          <CircularProgress size={18} />
          <Typography variant="caption">{t("problemBank.loadingNextPage")}</Typography>
        </Box>
      ) : state === "error" ? (
        <Box className="problem-bank-page-status" role="alert">
          <Typography variant="caption" color="error.main">
            {error ?? t("problemBank.pageLoadFailed")}
          </Typography>
          <Button size="small" onClick={onRetry}>
            {t("problemBank.retry")}
          </Button>
        </Box>
      ) : !hasMore && problems.length > 0 ? (
        <Typography className="problem-bank-page-end" variant="caption" color="text.secondary">
          {t("problemBank.allLoaded")}
        </Typography>
      ) : null}
    </Stack>
  );
}
