import { ArrowLeftIcon, LibraryBigIcon, RefreshCwIcon, SearchIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type UIEvent } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  Box,
  CircularProgress,
  IconButton,
  InputAdornment,
  MenuItem,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { createStructuredLogger } from "@geochat-ai/app/structured-logger";
import type {
  DesktopProblemBankCacheState,
  DesktopProblemBankCatalog,
  DesktopProblemBankDownloadState,
  DesktopProblemDetail,
} from "../../../shared/desktop-api";
import { useTranslation } from "react-i18next";
import { desktopProblemBankApi } from "../features/desktop/problemBankDesktop";
import { ProblemBankCatalog } from "../features/problem-bank/ProblemBankCatalog";
import { ProblemDetail } from "../features/problem-bank/ProblemDetail";
import { ProblemResultList } from "../features/problem-bank/ProblemResultList";
import {
  EMPTY_PROBLEM_FACET_FILTERS,
  appendProblemPage,
  catalogToProblemSets,
  clearProblemBankSessionPages,
  detailCacheKey,
  filterProblemSets,
  loadProblemBankSnapshot,
  networkAllowsPrefetch,
  normalizeProblemMarkdown,
  pageCacheKey,
  preloadProblemBankSidecar,
  problemBankSession,
  problemComposerText,
  requestProblemDetail,
  requestProblemPage,
  shouldPredictivelyPrefetch,
  updateProblemBankSessionCacheState,
  updateProblemBankSessionDownloadState,
  type ProblemBankListItem,
  type ProblemFacetFilters,
  type ProblemHandoffPayload,
  type ProblemLoadState,
  type ProblemPageState,
  type ProblemRow,
} from "../features/problem-bank/problemBankStore";

export {
  appendProblemPage,
  catalogToProblemSets,
  filterProblemSets,
  normalizeProblemMarkdown,
  preloadProblemBankSidecar,
  problemComposerText,
  shouldPredictivelyPrefetch,
  type ProblemBankListItem,
  type ProblemHandoffPayload,
};

const logger = createStructuredLogger("problem-bank.sidecar");

export type ProblemBankSidecarProps = {
  onClose: () => void;
  onUseProblem: (problem: string) => void;
  onHandoffProblem?: (payload: ProblemHandoffPayload) => void;
};

export type ProblemBankEscapeKeyEvent = {
  key: string;
  defaultPrevented: boolean;
  preventDefault: () => void;
};

export function handleProblemBankEscapeKey(
  event: ProblemBankEscapeKeyEvent,
  context: {
    hasSelectedBank: boolean;
    hasSelectedProblem: boolean;
    hasOpenPopupMenu: () => boolean;
    closeProblem: () => void;
    closeBank: () => void;
    onClose: () => void;
  },
): void {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  if (context.hasOpenPopupMenu()) return;
  event.preventDefault();
  if (context.hasSelectedBank) {
    if (context.hasSelectedProblem) {
      context.closeProblem();
      return;
    }
    context.closeBank();
    return;
  }
  context.onClose();
}

export function ProblemBankSidecar({ onClose, onUseProblem, onHandoffProblem }: ProblemBankSidecarProps) {
  const { t } = useTranslation();
  const reduceMotion = useReducedMotion();
  const initialSnapshot = problemBankSession.snapshot;
  const [localSets, setLocalSets] = useState<ProblemBankListItem[]>(initialSnapshot?.localSets ?? []);
  const [catalog, setCatalog] = useState<DesktopProblemBankCatalog | null>(initialSnapshot?.catalog ?? null);
  const [cacheState, setCacheState] = useState<DesktopProblemBankCacheState | null>(
    initialSnapshot?.cacheState ?? null,
  );
  const [downloadStates, setDownloadStates] = useState<Record<string, DesktopProblemBankDownloadState>>(
    initialSnapshot?.downloadStates ?? {},
  );
  const [query, setQuery] = useState("");
  const [resultFilters, setResultFilters] = useState<ProblemFacetFilters>(EMPTY_PROBLEM_FACET_FILTERS);
  const [loadState, setLoadState] = useState<ProblemLoadState>(initialSnapshot ? "ready" : "loading");
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  const [selectedBank, setSelectedBank] = useState<ProblemBankListItem | null>(null);
  const [problems, setProblems] = useState<ProblemRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [pageState, setPageState] = useState<ProblemPageState>("idle");
  const [pageError, setPageError] = useState<string | null>(null);
  const [selectedProblem, setSelectedProblem] = useState<ProblemRow | null>(null);
  const [problemDetail, setProblemDetail] = useState<DesktopProblemDetail | null>(null);
  const [detailState, setDetailState] = useState<ProblemLoadState>("ready");
  const [detailError, setDetailError] = useState<string | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const requestVersion = useRef(0);
  const pageRequestVersion = useRef(0);
  const detailRequestVersion = useRef(0);
  const pageLoadingRef = useRef(false);

  const load = useCallback(async (force = false) => {
    const version = ++requestVersion.current;
    if (force) clearProblemBankSessionPages();
    if (force || !problemBankSession.snapshot) setLoadState("loading");
    setError(null);
    try {
      const snapshot = await loadProblemBankSnapshot({ force });
      if (version !== requestVersion.current) return;
      setLocalSets(snapshot.localSets);
      setCacheState(snapshot.cacheState);
      setCatalog(snapshot.catalog);
      setDownloadStates(snapshot.downloadStates);
      setLoadState("ready");
    } catch (caughtError) {
      if (version !== requestVersion.current) return;
      logger.warn("sidecar_load_failed", "PROBLEM_BANK_SIDECAR_LOAD_FAILED", { error: caughtError });
      setError(caughtError instanceof Error ? caughtError.message : String(caughtError));
      setLoadState("error");
    }
  }, []);

  useEffect(() => {
    void load();
    closeButtonRef.current?.focus({ preventScroll: true });
    const desktopApi = desktopProblemBankApi();
    const disposeCache = desktopApi?.onProblemBankCacheState((nextState) => {
      updateProblemBankSessionCacheState(nextState);
      setCacheState(nextState);
    });
    const disposeDownloads = desktopApi?.onProblemBankDownloadState((state) => {
      updateProblemBankSessionDownloadState(state);
      setDownloadStates((current) => ({ ...current, [state.bankSlug]: state }));
    });
    const handleOnline = () => setOnline(true);
    const handleOffline = () => setOnline(false);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      requestVersion.current += 1;
      pageRequestVersion.current += 1;
      detailRequestVersion.current += 1;
      disposeCache?.();
      disposeDownloads?.();
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, [load]);

  const closeProblem = useCallback(() => {
    detailRequestVersion.current += 1;
    setSelectedProblem(null);
    setProblemDetail(null);
    setDetailState("ready");
    setDetailError(null);
  }, []);

  const closeBank = useCallback(() => {
    pageRequestVersion.current += 1;
    detailRequestVersion.current += 1;
    pageLoadingRef.current = false;
    setSelectedBank(null);
    setProblems([]);
    setResultFilters(EMPTY_PROBLEM_FACET_FILTERS);
    setNextCursor(null);
    setPageState("idle");
    setPageError(null);
    setSelectedProblem(null);
    setProblemDetail(null);
    setDetailError(null);
  }, []);

  const escapeHandlerRef = useRef<(event: ProblemBankEscapeKeyEvent) => void>(() => {});
  escapeHandlerRef.current = (event) => {
    handleProblemBankEscapeKey(event, {
      hasSelectedBank: Boolean(selectedBank),
      hasSelectedProblem: Boolean(selectedProblem),
      hasOpenPopupMenu: () => Boolean(document.querySelector('[role="menu"], [role="listbox"]')),
      closeProblem,
      closeBank,
      onClose,
    });
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => escapeHandlerRef.current(event);
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const syncCloudCatalog = useCallback(async () => {
    const desktopApi = desktopProblemBankApi();
    if (!desktopApi || syncing || !online) return;
    setSyncing(true);
    setError(null);
    try {
      const nextState = await desktopApi.syncProblemBankMetadata();
      const nextCatalog = await desktopApi.getProblemBankCatalog();
      problemBankSession.snapshot = {
        localSets,
        cacheState: nextState,
        catalog: nextCatalog,
        downloadStates,
      };
      clearProblemBankSessionPages();
      setCacheState(nextState);
      setCatalog(nextCatalog);
      setLoadState("ready");
    } catch (caughtError) {
      logger.warn("catalog_sync_failed", "PROBLEM_BANK_CATALOG_SYNC_FAILED", { error: caughtError });
      setError(caughtError instanceof Error ? caughtError.message : String(caughtError));
    } finally {
      setSyncing(false);
    }
  }, [downloadStates, localSets, online, syncing]);

  const prefetchBank = useCallback((bank: ProblemBankListItem) => {
    if (bank.source === "cloud" && !networkAllowsPrefetch()) return;
    void requestProblemPage(bank, "0").catch((caughtError) => {
      logger.debug("page_prefetch_skipped", "PROBLEM_BANK_PAGE_PREFETCH_SKIPPED", { error: caughtError });
    });
  }, []);

  const prefetchProblem = useCallback(
    (problem: ProblemRow) => {
      if (!selectedBank) return;
      if (selectedBank.source === "cloud" && !networkAllowsPrefetch()) return;
      void requestProblemDetail(selectedBank, problem).catch((caughtError) => {
        logger.debug("detail_prefetch_skipped", "PROBLEM_BANK_DETAIL_PREFETCH_SKIPPED", { error: caughtError });
      });
    },
    [selectedBank],
  );

  const loadProblemPage = useCallback(async (bank: ProblemBankListItem, cursor: string | null) => {
    if (pageLoadingRef.current) return;
    const version = ++pageRequestVersion.current;
    pageLoadingRef.current = true;
    setPageState("loading");
    setPageError(null);
    try {
      const page = await requestProblemPage(bank, cursor);
      if (version !== pageRequestVersion.current) return;
      setProblems((current) => appendProblemPage(current, page));
      setNextCursor(page.nextCursor);
      setPageState(page.nextCursor ? "idle" : "complete");
    } catch (caughtError) {
      if (version !== pageRequestVersion.current) return;
      logger.warn("page_load_failed", "PROBLEM_BANK_PAGE_LOAD_FAILED", { error: caughtError });
      setPageError(caughtError instanceof Error ? caughtError.message : String(caughtError));
      setPageState("error");
    } finally {
      if (version === pageRequestVersion.current) pageLoadingRef.current = false;
    }
  }, []);

  const openBank = useCallback(
    (bank: ProblemBankListItem) => {
      pageRequestVersion.current += 1;
      detailRequestVersion.current += 1;
      pageLoadingRef.current = false;
      setSelectedBank(bank);
      setResultFilters(EMPTY_PROBLEM_FACET_FILTERS);
      const cachedPage = problemBankSession.pageResults.get(pageCacheKey(bank, "0"));
      setProblems(cachedPage?.items ?? []);
      setNextCursor(cachedPage?.nextCursor ?? "0");
      setPageState(cachedPage ? (cachedPage.nextCursor ? "idle" : "complete") : "idle");
      setPageError(null);
      setSelectedProblem(null);
      setProblemDetail(null);
      setDetailError(null);
      if (!cachedPage) void loadProblemPage(bank, "0");
    },
    [loadProblemPage],
  );

  const cloudSets = useMemo(() => catalogToProblemSets(catalog), [catalog]);
  const sets = useMemo(() => [...localSets, ...cloudSets], [cloudSets, localSets]);

  const switchBank = useCallback(
    (bankId: string) => {
      const bank = sets.find((item) => item.id === bankId || item.bankSlug === bankId || item.slug === bankId);
      if (bank) openBank(bank);
    },
    [openBank, sets],
  );

  const openProblem = useCallback(
    async (problem: ProblemRow) => {
      if (!selectedBank) return;
      const version = ++detailRequestVersion.current;
      const cachedDetail = problemBankSession.detailResults.get(detailCacheKey(selectedBank, problem.id));
      setSelectedProblem(problem);
      setProblemDetail(cachedDetail ?? null);
      setDetailState(cachedDetail ? "ready" : "loading");
      setDetailError(null);
      if (cachedDetail) return;
      try {
        const detail = await requestProblemDetail(selectedBank, problem);
        if (version !== detailRequestVersion.current) return;
        setProblemDetail(detail);
        setDetailState("ready");
      } catch (caughtError) {
        if (version !== detailRequestVersion.current) return;
        logger.warn("detail_load_failed", "PROBLEM_BANK_DETAIL_LOAD_FAILED", { error: caughtError });
        setDetailError(caughtError instanceof Error ? caughtError.message : String(caughtError));
        setDetailState("error");
      }
    },
    [selectedBank],
  );

  const handleBodyScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      if (!selectedBank || selectedProblem || !nextCursor || pageState === "loading") return;
      const target = event.currentTarget;
      if (target.scrollHeight - target.scrollTop - target.clientHeight <= 180) {
        void loadProblemPage(selectedBank, nextCursor);
      }
    },
    [loadProblemPage, nextCursor, pageState, selectedBank, selectedProblem],
  );

  useEffect(() => {
    if (!selectedBank || selectedProblem || !nextCursor || pageState !== "idle") return;
    if (selectedBank.source === "cloud" && !networkAllowsPrefetch()) return;
    const timer = window.setTimeout(() => {
      void requestProblemPage(selectedBank, nextCursor).catch((caughtError) => {
        logger.debug("next_page_prefetch_skipped", "PROBLEM_BANK_PAGE_PREFETCH_SKIPPED", { error: caughtError });
      });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [nextCursor, pageState, selectedBank, selectedProblem]);

  const visibleSets = useMemo(() => filterProblemSets(sets, query), [query, sets]);
  const totalProblems = sets.reduce((total, set) => total + set.problemCount, 0);
  const loading = loadState === "loading";
  const cloudReady = cloudSets.length > 0;
  const viewTransitionKey = selectedProblem
    ? `detail:${selectedProblem.id}`
    : selectedBank
      ? `bank:${selectedBank.id}`
      : "catalog";

  useEffect(() => {
    const firstCloudBank = cloudSets[0];
    if (!firstCloudBank || selectedBank || loadState !== "ready" || !networkAllowsPrefetch()) return;
    const timer = window.setTimeout(() => prefetchBank(firstCloudBank), 500);
    return () => window.clearTimeout(timer);
  }, [cloudSets, loadState, prefetchBank, selectedBank]);

  return (
    <Box
      component="aside"
      id="copilot-problem-bank-sidecar"
      className="problem-bank-sidecar-content"
      role="complementary"
      aria-label={t("problemBank.drawerLabel")}
      aria-busy={loading || syncing || pageState === "loading" || detailState === "loading"}
      onKeyDown={(event) => escapeHandlerRef.current(event)}
    >
      <Box component="header" className="problem-bank-sidecar-header">
        <Stack direction="row" spacing={1} sx={{ minWidth: 0, alignItems: "center" }}>
          {selectedBank ? (
            <Tooltip title={selectedProblem ? t("problemBank.backToProblems") : t("problemBank.backToBanks")} arrow>
              <IconButton
                size="small"
                onClick={selectedProblem ? closeProblem : closeBank}
                aria-label={selectedProblem ? t("problemBank.backToProblems") : t("problemBank.backToBanks")}
              >
                <ArrowLeftIcon size={18} />
              </IconButton>
            </Tooltip>
          ) : (
            <Box className="problem-bank-sidecar-mark" aria-hidden="true">
              <LibraryBigIcon size={18} />
            </Box>
          )}
          <Box sx={{ minWidth: 0, flex: 1 }}>
            {selectedBank ? (
              <TextField
                select
                variant="standard"
                size="small"
                value={selectedBank.id}
                onChange={(event) => switchBank(event.target.value)}
                className="problem-bank-switcher"
                slotProps={{ htmlInput: { "aria-label": t("problemBank.switchBank") } }}
              >
                {sets.map((bank) => (
                  <MenuItem key={bank.id} value={bank.id}>
                    {bank.title}
                  </MenuItem>
                ))}
              </TextField>
            ) : (
              <Typography variant="subtitle2" sx={{ fontWeight: 760 }} noWrap>
                {t("problemBank.title")}
              </Typography>
            )}
            <Typography variant="caption" color="text.secondary" noWrap>
              {selectedProblem
                ? detailState === "loading"
                  ? t("problemBank.loadingDetail")
                  : t("problemBank.problemDetail")
                : selectedBank
                  ? pageState === "loading" && problems.length === 0
                    ? t("problemBank.loadingIndex")
                    : t("problemBank.loadedProblems", { loaded: problems.length, total: selectedBank.problemCount })
                  : loading
                    ? t("problemBank.loading")
                    : t("problemBank.summary", { sets: sets.length, problems: totalProblems })}
            </Typography>
          </Box>
        </Stack>
        <Stack direction="row" spacing={0.25}>
          {!selectedBank ? (
            <Tooltip title={t("problemBank.refresh")} arrow>
              <span>
                <IconButton
                  size="small"
                  disabled={loading || syncing}
                  onClick={() => void load(true)}
                  aria-label={t("problemBank.refresh")}
                >
                  {loading ? <CircularProgress size={16} /> : <RefreshCwIcon size={18} />}
                </IconButton>
              </span>
            </Tooltip>
          ) : null}
          <Tooltip title={t("problemBank.close")} arrow>
            <IconButton
              data-fusion-panel-close
              ref={closeButtonRef}
              size="small"
              onClick={onClose}
              aria-label={t("problemBank.close")}
            >
              <XIcon size={18} />
            </IconButton>
          </Tooltip>
        </Stack>
      </Box>

      {!selectedBank ? (
        <Box className="problem-bank-sidecar-search">
          <TextField
            fullWidth
            size="small"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("problemBank.searchPlaceholder")}
            slotProps={{
              htmlInput: { "aria-label": t("problemBank.searchLabel") },
              input: {
                startAdornment: (
                  <InputAdornment position="start">
                    <SearchIcon size={18} />
                  </InputAdornment>
                ),
              },
            }}
          />
        </Box>
      ) : null}

      <Box className="problem-bank-sidecar-body" onScroll={handleBodyScroll}>
        <AnimatePresence initial={false} mode="wait">
          <motion.div
            key={viewTransitionKey}
            className="problem-bank-view-transition"
            initial={reduceMotion ? false : { opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reduceMotion ? { opacity: 1 } : { opacity: 0, y: -4 }}
            transition={{ duration: reduceMotion ? 0 : 0.18, ease: [0.22, 1, 0.36, 1] }}
          >
            {selectedBank && selectedProblem ? (
              <ProblemDetail
                bank={selectedBank}
                summary={selectedProblem}
                detail={problemDetail}
                state={detailState}
                error={detailError}
                onRetry={() => void openProblem(selectedProblem)}
                onUseProblem={onUseProblem}
                onHandoffProblem={onHandoffProblem}
              />
            ) : selectedBank ? (
              <ProblemResultList
                problems={problems}
                filters={resultFilters}
                state={pageState}
                error={pageError}
                hasMore={Boolean(nextCursor)}
                onFiltersChange={setResultFilters}
                onRetry={() => void loadProblemPage(selectedBank, nextCursor ?? "0")}
                onOpenProblem={(problem) => void openProblem(problem)}
                onPrefetchProblem={prefetchProblem}
              />
            ) : (
              <ProblemBankCatalog
                sets={sets}
                visibleSets={visibleSets}
                loadState={loadState}
                error={error}
                online={online}
                hasDesktopApi={Boolean(desktopProblemBankApi())}
                cloudReady={cloudReady}
                cacheState={cacheState}
                downloadStates={downloadStates}
                syncing={syncing}
                onRetry={() => void load(true)}
                onSyncCloud={() => void syncCloudCatalog()}
                onOpenBank={openBank}
                onPrefetchBank={prefetchBank}
              />
            )}
          </motion.div>
        </AnimatePresence>
      </Box>
    </Box>
  );
}
