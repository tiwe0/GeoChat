import type {
  ProblemDetail as LocalProblemDetail,
  ProblemListResponse,
  ProblemReusePolicy,
  ProblemSetSummary,
} from "@geochat-ai/app/problem-bank";
import { createStructuredLogger } from "@geochat-ai/app/structured-logger";
import type {
  DesktopProblemBankCacheState,
  DesktopProblemBankCatalog,
  DesktopProblemBankDownloadState,
  DesktopProblemBankPage,
  DesktopProblemDetail,
} from "../../../../shared/desktop-api";
import { desktopProblemBankApi } from "../desktop/problemBankDesktop";
import { backendAuthToken, backendOrigin } from "../desktop/runtime";
import {
  fetchLocalProblemDetail,
  fetchLocalProblemSetPage,
  fetchProblemSets,
} from "../desktop/settings/problemBankApi";

const logger = createStructuredLogger("problem-bank.store");

export type ProblemBankListItem = ProblemSetSummary & { source: "local" | "cloud" };
export type ProblemRow = DesktopProblemBankPage["items"][number];
export type ProblemLoadState = "loading" | "ready" | "error";
export type ProblemPageState = "idle" | "loading" | "error" | "complete";
export type NetworkInformationLike = { saveData?: boolean; effectiveType?: string };

export type ProblemHandoffMode = "chat" | "canvas";

export type ProblemHandoffPayload = {
  prompt: string;
  mode: ProblemHandoffMode;
  problemId?: string;
  title?: string;
  mediaUrls?: string[];
};

export type ProblemFacetFilters = {
  query: string;
  dataset: string | null;
  grade: string | null;
  construction: string | null;
  modality: string | null;
  mediaOnly: boolean;
};

export const EMPTY_PROBLEM_FACET_FILTERS: ProblemFacetFilters = {
  query: "",
  dataset: null,
  grade: null,
  construction: null,
  modality: null,
  mediaOnly: false,
};

export type ProblemFacetOptions = {
  datasets: string[];
  grades: string[];
  constructions: string[];
  modalities: string[];
  mediaCount: number;
};

const PAGE_PREFETCH_LIMIT = 8;
const DETAIL_PREFETCH_LIMIT = 12;
const LOCAL_PAGE_SIZE = 40;

export type ProblemBankSessionSnapshot = {
  localSets: ProblemBankListItem[];
  cacheState: DesktopProblemBankCacheState | null;
  catalog: DesktopProblemBankCatalog | null;
  downloadStates: Record<string, DesktopProblemBankDownloadState>;
};

export const problemBankSession = {
  snapshot: null as ProblemBankSessionSnapshot | null,
  snapshotRequest: null as Promise<ProblemBankSessionSnapshot> | null,
  pageRequests: new Map<string, Promise<DesktopProblemBankPage>>(),
  pageResults: new Map<string, DesktopProblemBankPage>(),
  detailRequests: new Map<string, Promise<DesktopProblemDetail>>(),
  detailResults: new Map<string, DesktopProblemDetail>(),
};

export function clearProblemBankSessionPages() {
  problemBankSession.pageRequests.clear();
  problemBankSession.pageResults.clear();
  problemBankSession.detailRequests.clear();
  problemBankSession.detailResults.clear();
}

export function invalidateProblemBankSession() {
  problemBankSession.snapshot = null;
  problemBankSession.snapshotRequest = null;
  clearProblemBankSessionPages();
}

export function updateProblemBankSessionCacheState(cacheState: DesktopProblemBankCacheState | null) {
  if (!problemBankSession.snapshot) return;
  problemBankSession.snapshot = {
    ...problemBankSession.snapshot,
    cacheState,
  };
}

export function updateProblemBankSessionDownloadState(state: DesktopProblemBankDownloadState) {
  if (!problemBankSession.snapshot) return;
  problemBankSession.snapshot = {
    ...problemBankSession.snapshot,
    downloadStates: {
      ...problemBankSession.snapshot.downloadStates,
      [state.bankSlug]: state,
    },
  };
}

export function shouldPredictivelyPrefetch(connection?: NetworkInformationLike, online = true) {
  if (!online || connection?.saveData) return false;
  return connection?.effectiveType !== "slow-2g" && connection?.effectiveType !== "2g";
}

function retainPrefetch<T>(
  cache: Map<string, Promise<T>>,
  results: Map<string, T>,
  key: string,
  request: Promise<T>,
  limit: number,
) {
  cache.set(key, request);
  while (cache.size > limit) {
    const oldest = cache.keys().next().value;
    if (typeof oldest !== "string") break;
    cache.delete(oldest);
    results.delete(oldest);
  }
  return request;
}

export function networkAllowsPrefetch() {
  if (typeof navigator === "undefined") return false;
  const connection = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  return shouldPredictivelyPrefetch(connection, navigator.onLine);
}

export function filterProblemSets<T extends ProblemSetSummary>(sets: T[], query: string): T[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return sets;
  return sets.filter((set) =>
    [set.title, set.description, set.slug, set.datasetId ?? ""].some((value) =>
      value.toLocaleLowerCase().includes(normalized),
    ),
  );
}

export function catalogToProblemSets(catalog: DesktopProblemBankCatalog | null): ProblemBankListItem[] {
  if (!catalog) return [];
  return catalog.banks.map((bank) => ({
    id: `cloud:${catalog.releaseId}:${bank.bankSlug}`,
    slug: bank.bankSlug,
    title: bank.title,
    description: bank.description ?? bank.datasetId ?? "",
    kind: "imported",
    problemCount: bank.problemCount,
    source: "cloud",
    releaseId: catalog.releaseId,
    releaseChannel: catalog.channel as "production" | "evaluation" | "internal",
    bankSlug: bank.bankSlug,
    cloudBaseUrl: catalog.cloudBaseUrl,
    datasetId: bank.datasetId,
    accessTier: "open",
    reusePolicy: bank.reusePolicy,
  }));
}

export function pageCacheKey(bank: ProblemBankListItem, cursor: string | null) {
  return `${bank.source}:${bank.releaseId ?? "local"}:${bank.bankSlug ?? bank.slug}:${cursor ?? "0"}`;
}

export function detailCacheKey(bank: ProblemBankListItem, problemId: string) {
  return `${bank.source}:${bank.releaseId ?? "local"}:${bank.bankSlug ?? bank.slug}:${problemId}`;
}

export function localProblemListToPage(
  bank: ProblemBankListItem,
  response: ProblemListResponse,
  cursor: string | null,
): DesktopProblemBankPage {
  const offset = response.offset ?? (Number(cursor ?? 0) || 0);
  const loadedEnd = offset + response.problems.length;
  const nextCursor = loadedEnd < response.total ? String(loadedEnd) : null;
  return {
    releaseId: bank.releaseId ?? "local",
    bankSlug: bank.bankSlug ?? bank.slug,
    cursor: cursor ?? "0",
    nextCursor,
    items: response.problems.map((problem) => ({
      id: problem.id,
      promptPreview: problem.prompt || problem.title || problem.id,
      difficulty: problem.difficulty,
      subject: problem.category ?? undefined,
      grade: problem.year ?? undefined,
      knowledge: [...problem.topics],
      tags: [...problem.tags],
      hasMedia: problem.media.length > 0,
      datasetId: problem.datasetId ?? bank.datasetId ?? bank.slug,
      datasetSlug: problem.datasetSlug ?? bank.slug,
      construction: problem.taskType,
      modality: problem.media.length > 0 ? "multimodal" : "text",
      license: problem.license ?? undefined,
      reusePolicy: problem.reusePolicy ?? bank.reusePolicy ?? undefined,
    })),
  };
}

export function localProblemDetailToDesktopDetail(
  bank: ProblemBankListItem,
  detail: LocalProblemDetail,
): DesktopProblemDetail {
  const answer =
    detail.answer || detail.analysis
      ? {
          final: detail.answer ?? undefined,
          analysis: detail.analysis ?? undefined,
        }
      : undefined;
  return {
    releaseId: detail.releaseId ?? bank.releaseId ?? "local",
    bankSlug: bank.bankSlug ?? bank.slug,
    problem: {
      id: detail.id,
      prompt: detail.prompt || detail.title || detail.id,
      answer,
      taxonomy: {
        subject: detail.category ?? undefined,
        grade: detail.year ?? undefined,
        difficulty: detail.difficulty,
        knowledge: [...detail.topics],
        tags: [...detail.tags],
      },
      media: detail.media.map((item) => ({
        url: item.url ?? undefined,
        r2Url: item.r2Url ?? undefined,
        trackingUrl: item.trackingUrl ?? undefined,
        alt: item.alt ?? undefined,
      })),
      source: {
        datasetId: detail.datasetId ?? bank.datasetId ?? bank.slug,
        datasetSlug: detail.datasetSlug ?? bank.slug,
        ...(detail.license ? { license: detail.license } : {}),
      },
      license: {
        ...(detail.license ? { name: detail.license } : {}),
        ...((detail.reusePolicy ?? bank.reusePolicy)
          ? { reusePolicy: detail.reusePolicy ?? bank.reusePolicy ?? undefined }
          : {}),
      },
      construction: detail.taskType,
      modality: detail.media.length > 0 ? "multimodal" : "text",
    },
  };
}

export function preloadFirstProblemMedia(detail: DesktopProblemDetail) {
  if (typeof Image === "undefined" || !networkAllowsPrefetch()) return;
  const first = detail.problem.media?.find((item) => item.r2Url || item.url || item.trackingUrl);
  const src = first?.r2Url || first?.url || first?.trackingUrl;
  if (!src) return;
  const image = new Image();
  image.decoding = "async";
  image.src = src;
}

export function requestProblemPage(bank: ProblemBankListItem, cursor: string | null) {
  const key = pageCacheKey(bank, cursor);
  const cached = problemBankSession.pageResults.get(key);
  if (cached) return Promise.resolve(cached);
  const pending = problemBankSession.pageRequests.get(key);
  if (pending) return pending;

  const loader: Promise<DesktopProblemBankPage> =
    bank.source === "local"
      ? fetchLocalProblemSetPage(backendOrigin(), backendAuthToken(), bank.slug || bank.id, {
          limit: LOCAL_PAGE_SIZE,
          offset: Number(cursor ?? 0) || 0,
        }).then((response) => localProblemListToPage(bank, response, cursor))
      : (() => {
          const desktopApi = desktopProblemBankApi();
          if (!desktopApi) return Promise.reject(new Error("Problem-bank desktop API is unavailable"));
          return desktopApi.loadProblemBankPage(bank.bankSlug ?? bank.slug, cursor);
        })();

  const request = loader
    .then((page) => {
      if (problemBankSession.pageRequests.get(key) === request) {
        problemBankSession.pageResults.set(key, page);
      }
      return page;
    })
    .catch((caughtError) => {
      if (problemBankSession.pageRequests.get(key) === request) {
        problemBankSession.pageRequests.delete(key);
      }
      throw caughtError;
    });

  return retainPrefetch(
    problemBankSession.pageRequests,
    problemBankSession.pageResults,
    key,
    request,
    PAGE_PREFETCH_LIMIT,
  );
}

export function requestProblemDetail(bank: ProblemBankListItem, problem: ProblemRow) {
  const key = detailCacheKey(bank, problem.id);
  const cached = problemBankSession.detailResults.get(key);
  if (cached) return Promise.resolve(cached);
  const pending = problemBankSession.detailRequests.get(key);
  if (pending) return pending;

  const loader: Promise<DesktopProblemDetail> =
    bank.source === "local"
      ? fetchLocalProblemDetail(backendOrigin(), backendAuthToken(), problem.id).then((detail) =>
          localProblemDetailToDesktopDetail(bank, detail),
        )
      : (() => {
          const desktopApi = desktopProblemBankApi();
          if (!desktopApi) return Promise.reject(new Error("Problem-bank desktop API is unavailable"));
          return desktopApi.loadProblemDetail(bank.bankSlug ?? bank.slug, problem.id);
        })();

  const request = loader
    .then((detail) => {
      if (problemBankSession.detailRequests.get(key) === request) {
        problemBankSession.detailResults.set(key, detail);
        preloadFirstProblemMedia(detail);
      }
      return detail;
    })
    .catch((caughtError) => {
      if (problemBankSession.detailRequests.get(key) === request) {
        problemBankSession.detailRequests.delete(key);
      }
      throw caughtError;
    });

  return retainPrefetch(
    problemBankSession.detailRequests,
    problemBankSession.detailResults,
    key,
    request,
    DETAIL_PREFETCH_LIMIT,
  );
}

export function loadProblemBankSnapshot(options: { force?: boolean } = {}) {
  if (!options.force && problemBankSession.snapshot) return Promise.resolve(problemBankSession.snapshot);
  if (!options.force && problemBankSession.snapshotRequest) return problemBankSession.snapshotRequest;
  const desktopApi = desktopProblemBankApi();
  let localFetchError: unknown = null;
  let catalogReadError: unknown = null;
  const request: Promise<ProblemBankSessionSnapshot> = Promise.all([
    fetchProblemSets(backendOrigin(), backendAuthToken()).catch((caughtError) => {
      localFetchError = caughtError;
      logger.warn("local_sets_read_failed", "PROBLEM_BANK_LOCAL_SETS_READ_FAILED", { error: caughtError });
      return null;
    }),
    desktopApi?.getProblemBankCacheState().catch((caughtError) => {
      logger.warn("cache_state_read_failed", "PROBLEM_BANK_CACHE_STATE_READ_FAILED", { error: caughtError });
      return null;
    }) ?? Promise.resolve(null),
    desktopApi?.getProblemBankCatalog().catch((caughtError) => {
      catalogReadError = caughtError;
      logger.warn("cached_catalog_read_failed", "PROBLEM_BANK_CACHED_CATALOG_READ_FAILED", { error: caughtError });
      return null;
    }) ?? Promise.resolve(null),
    desktopApi?.getProblemBankDownloadStates().catch((caughtError) => {
      logger.warn("download_states_read_failed", "PROBLEM_BANK_DOWNLOAD_STATES_READ_FAILED", { error: caughtError });
      return [] as DesktopProblemBankDownloadState[];
    }) ?? Promise.resolve([] as DesktopProblemBankDownloadState[]),
  ])
    .then(([localResult, cacheState, catalog, downloads]) => {
      if (!localResult && !catalog) {
        throw localFetchError ?? catalogReadError ?? new Error("Failed to load problem banks.");
      }
      const downloadStates = Object.fromEntries(downloads.map((state) => [state.bankSlug, state]));
      const snapshot: ProblemBankSessionSnapshot = {
        localSets: (localResult?.sets ?? []).map((set) => ({ ...set, source: "local" as const })),
        cacheState,
        catalog,
        downloadStates,
      };
      if (problemBankSession.snapshotRequest === request) {
        problemBankSession.snapshot = snapshot;
      }
      return snapshot;
    })
    .finally(() => {
      if (problemBankSession.snapshotRequest === request) {
        problemBankSession.snapshotRequest = null;
      }
    });
  problemBankSession.snapshotRequest = request;
  return request;
}

export async function preloadProblemBankSidecar() {
  try {
    const snapshot = await loadProblemBankSnapshot();
    const firstCloudBank = catalogToProblemSets(snapshot.catalog)[0];
    if (firstCloudBank && networkAllowsPrefetch()) {
      await requestProblemPage(firstCloudBank, "0");
    }
  } catch (caughtError) {
    logger.debug("preload_skipped", "PROBLEM_BANK_PRELOAD_SKIPPED", { error: caughtError });
  }
}

export function appendProblemPage(existing: ProblemRow[], page: DesktopProblemBankPage): ProblemRow[] {
  const ids = new Set(existing.map((item) => item.id));
  return [...existing, ...page.items.filter((item) => !ids.has(item.id))];
}

export function normalizeProblemMarkdown(value: string) {
  const normalized = value
    .replace(/\r\n?/g, "\n")
    .replace(/[＼﹨]/g, "\\")
    .replace(/\\textbf\{([^{}]+)\}/g, "**$1**")
    .replace(/\\\\[ \t]*\n/g, "\n")
    .replace(/\\\{x\|\|\s*x\s*\\mid\s*\\leqslant/g, "\\{x \\mid |x| \\leqslant")
    .replace(
      /=\s*[，,]\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\\mathrm\{~,\s*~\s*则\s*~\}/g,
      "=($1,$2)\\text{，则 }",
    );

  return normalized
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.replace(/\n/g, "  \n"))
    .join("\n\n");
}

export function problemComposerText(prompt?: string | null, preview?: string | null, fallback = "") {
  return normalizeProblemMarkdown(prompt?.trim() || preview?.trim() || fallback.trim());
}

function readStringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function problemRowDataset(row: ProblemRow): string | null {
  return readStringField(row, "datasetId") ?? readStringField(row, "datasetSlug");
}

export function problemRowGrade(row: ProblemRow): string | null {
  return readStringField(row, "grade") ?? readStringField(row, "subject");
}

export function problemRowConstruction(row: ProblemRow): string | null {
  return readStringField(row, "construction") ?? readStringField(row, "taskType");
}

export function problemRowModality(row: ProblemRow): string | null {
  return readStringField(row, "modality");
}

export function extractProblemFacets(problems: readonly ProblemRow[]): ProblemFacetOptions {
  const datasets = new Set<string>();
  const grades = new Set<string>();
  const constructions = new Set<string>();
  const modalities = new Set<string>();
  let mediaCount = 0;

  for (const row of problems) {
    const dataset = problemRowDataset(row);
    if (dataset) datasets.add(dataset);
    const grade = problemRowGrade(row);
    if (grade) grades.add(grade);
    const construction = problemRowConstruction(row);
    if (construction) constructions.add(construction);
    const modality = problemRowModality(row);
    if (modality) modalities.add(modality);
    if (row.hasMedia) mediaCount += 1;
  }

  return {
    datasets: Array.from(datasets).sort((a, b) => a.localeCompare(b)),
    grades: Array.from(grades).sort((a, b) => a.localeCompare(b)),
    constructions: Array.from(constructions).sort((a, b) => a.localeCompare(b)),
    modalities: Array.from(modalities).sort((a, b) => a.localeCompare(b)),
    mediaCount,
  };
}

export function hasActiveProblemFilters(filters: ProblemFacetFilters): boolean {
  return Boolean(
    filters.query.trim() ||
      filters.dataset ||
      filters.grade ||
      filters.construction ||
      filters.modality ||
      filters.mediaOnly,
  );
}

export function filterProblemRows(problems: readonly ProblemRow[], filters: ProblemFacetFilters): ProblemRow[] {
  const query = filters.query.trim().toLocaleLowerCase();
  return problems.filter((row) => {
    if (filters.mediaOnly && !row.hasMedia) return false;
    if (filters.dataset && problemRowDataset(row) !== filters.dataset) return false;
    if (filters.grade && problemRowGrade(row) !== filters.grade) return false;
    if (filters.construction && problemRowConstruction(row) !== filters.construction) return false;
    if (filters.modality && problemRowModality(row) !== filters.modality) return false;
    if (!query) return true;
    const haystack = [
      row.id,
      row.promptPreview ?? "",
      row.difficulty ?? "",
      row.subject ?? "",
      row.grade ?? "",
      problemRowDataset(row) ?? "",
      problemRowConstruction(row) ?? "",
      problemRowModality(row) ?? "",
      ...(row.knowledge ?? []),
      ...(row.tags ?? []),
    ]
      .join(" ")
      .toLocaleLowerCase();
    return haystack.includes(query);
  });
}

export function resolveBankOfflineReady(
  bank: ProblemBankListItem,
  downloadStates: Record<string, DesktopProblemBankDownloadState>,
): boolean {
  if (bank.source === "local") return true;
  const slug = bank.bankSlug ?? bank.slug;
  const state = downloadStates[slug];
  return Boolean(state && state.status === "complete" && (!bank.releaseId || state.releaseId === bank.releaseId));
}

export function resolveProblemReusePolicy(
  detail: DesktopProblemDetail | null,
  bank: ProblemBankListItem | null,
  summary?: ProblemRow | null,
): ProblemReusePolicy {
  const problemRecord = detail?.problem as Record<string, unknown> | undefined;
  const licenseObj =
    problemRecord?.license && typeof problemRecord.license === "object"
      ? (problemRecord.license as Record<string, unknown>)
      : null;
  const candidates = [
    licenseObj?.reusePolicy,
    problemRecord?.reusePolicy,
    summary ? (summary as Record<string, unknown>).reusePolicy : undefined,
    bank?.reusePolicy,
  ];
  for (const candidate of candidates) {
    if (candidate === "allowed" || candidate === "restricted" || candidate === "unknown") {
      return candidate;
    }
  }
  return "unknown";
}

export function resolveProblemLicenseName(
  detail: DesktopProblemDetail | null,
  summary?: ProblemRow | null,
): string | null {
  const problemRecord = detail?.problem as Record<string, unknown> | undefined;
  const licenseObj =
    problemRecord?.license && typeof problemRecord.license === "object"
      ? (problemRecord.license as Record<string, unknown>)
      : null;
  const sourceObj =
    problemRecord?.source && typeof problemRecord.source === "object"
      ? (problemRecord.source as Record<string, unknown>)
      : null;
  const candidates = [
    licenseObj?.name,
    sourceObj?.license,
    summary ? (summary as Record<string, unknown>).license : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return null;
}

export function isRestrictedOrUnknownReuse(policy: ProblemReusePolicy): boolean {
  return policy === "restricted" || policy === "unknown";
}

export function problemMediaUrls(detail: DesktopProblemDetail | null): string[] {
  if (!detail?.problem.media) return [];
  const urls: string[] = [];
  for (const item of detail.problem.media) {
    const src = item.r2Url || item.url || item.trackingUrl;
    if (src && !urls.includes(src)) urls.push(src);
  }
  return urls;
}

export function buildProblemHandoffPayload(input: {
  mode: ProblemHandoffMode;
  summary: ProblemRow;
  detail: DesktopProblemDetail;
  bank: ProblemBankListItem | null;
  canvasInstruction: string;
}): ProblemHandoffPayload {
  const problem = input.detail.problem;
  const body = problemComposerText(problem.prompt, input.summary.promptPreview, input.summary.id);
  const dataset = problem.source?.datasetId ?? input.bank?.datasetId ?? input.bank?.title ?? "";
  const headerRef = dataset ? `[${dataset} · ${problem.id}]` : `[${problem.id}]`;
  const prompt =
    input.mode === "canvas" ? `${input.canvasInstruction}\n\n${headerRef}\n${body}` : `${headerRef}\n${body}`;
  return {
    prompt,
    mode: input.mode,
    problemId: problem.id,
    title: dataset ? `${dataset} · ${problem.id}` : problem.id,
    mediaUrls: problemMediaUrls(input.detail),
  };
}

export function composeProblemHandoffDraft(
  existingDraft: string,
  payload: ProblemHandoffPayload,
  options: {
    canvasInstruction?: string;
    mediaReferencesLabel?: string;
  } = {},
): string {
  const sections: string[] = [];
  const trimmedPrompt = payload.prompt.trim();
  const canvasInstruction = options.canvasInstruction?.trim() ?? "";

  if (payload.mode === "canvas" && canvasInstruction && !trimmedPrompt.includes(canvasInstruction)) {
    sections.push(canvasInstruction);
  }
  if (trimmedPrompt) {
    sections.push(trimmedPrompt);
  }
  const mediaUrls = (payload.mediaUrls ?? []).map((url) => url.trim()).filter(Boolean);
  if (mediaUrls.length > 0) {
    const label = options.mediaReferencesLabel?.trim() || "Media";
    const lines = mediaUrls.map((url, index) => `${index + 1}. ${url}`);
    sections.push(`${label}:\n${lines.join("\n")}`);
  }

  const handoffBlock = sections.join("\n\n").trim();
  if (!handoffBlock) return existingDraft;
  const trimmedExisting = existingDraft.trimEnd();
  if (!trimmedExisting.trim()) return handoffBlock;
  return `${trimmedExisting}\n\n${handoffBlock}`;
}
