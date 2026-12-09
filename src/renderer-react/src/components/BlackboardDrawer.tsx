import {
  CheckIcon,
  ClipboardCheckIcon,
  CopyIcon,
  DownloadIcon,
  PencilIcon,
  PinIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react";
import {
  Alert,
  Box,
  Button,
  Drawer,
  IconButton,
  Skeleton,
  Stack,
  Tab,
  Tabs,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { FLOATING_SURFACE_ELEVATION } from "../theme";
import { Streamdown } from "streamdown";
import {
  BLACKBOARD_CATEGORIES,
  type BlackboardCategory,
  type BlackboardEntry,
  type BlackboardEntryStatus,
} from "@geochat-ai/app/blackboard";
import { STREAMDOWN_PLUGINS } from "../features/chat/streamdownPlugins";
import { useStreamdownTranslations } from "../i18n/useStreamdownTranslations";
import { saveMarkdownExport } from "../features/geogebra/canvasExport";
import { CanvasObjectChips, extractGeoGebraObjectNames } from "../features/geogebra/CanvasObjectChips";

type BlackboardPanelProps = {
  conversationId: string | null;
  loading: boolean;
  error: string | null;
  entries: BlackboardEntry[];
  onClose: () => void;
  onRefresh: () => void;
};

export type BlackboardLocalOverrides = {
  editedValues: Record<string, string>;
  pinnedIds: ReadonlySet<string>;
};

export function sortEntriesWithPins(
  entries: readonly BlackboardEntry[],
  pinnedIds: ReadonlySet<string>,
): BlackboardEntry[] {
  return [...entries].sort((left, right) => {
    const leftPinned = pinnedIds.has(left.id) ? 1 : 0;
    const rightPinned = pinnedIds.has(right.id) ? 1 : 0;
    return rightPinned - leftPinned;
  });
}

export function formatBlackboardMarkdown(
  entries: readonly BlackboardEntry[],
  options: {
    title?: string;
    status?: BlackboardEntryStatus;
    categoryLabel?: (category: BlackboardCategory) => string;
    overrides?: BlackboardLocalOverrides;
    reasonLabel?: string;
  } = {},
): string {
  const status = options.status ?? "active";
  const pinnedIds = options.overrides?.pinnedIds ?? new Set<string>();
  const editedValues = options.overrides?.editedValues ?? {};
  const lines: string[] = [];
  if (options.title) lines.push(`# ${options.title}`);

  for (const category of BLACKBOARD_CATEGORIES) {
    const matching = sortEntriesWithPins(
      entries.filter((entry) => entry.status === status && entry.category === category),
      pinnedIds,
    );
    if (!matching.length) continue;
    lines.push(`## ${options.categoryLabel ? options.categoryLabel(category) : category}`);
    for (const entry of matching) {
      const value = editedValues[entry.id] ?? entry.value;
      const pinMark = pinnedIds.has(entry.id) ? "[Pinned] " : "";
      lines.push(`- ${pinMark}${value}`);
      if (entry.reason) {
        lines.push(`  > ${options.reasonLabel ? `${options.reasonLabel}: ` : ""}${entry.reason}`);
      }
    }
  }

  return lines.join("\n\n").trim();
}

export function BlackboardDrawer(props: BlackboardPanelProps & { open: boolean }) {
  const { t } = useTranslation();
  return (
    <Drawer
      anchor="left"
      open={props.open}
      onClose={props.onClose}
      variant="temporary"
      ModalProps={{ keepMounted: true, disablePortal: true }}
      onKeyDown={(event) => {
        if (event.key === "Escape") props.onClose();
      }}
      slotProps={{
        backdrop: { sx: { position: "absolute", bgcolor: "rgba(15, 23, 42, 0.22)" } },
        paper: {
          role: "complementary",
          "aria-label": t("blackboard.title"),
          className: "geochat-blackboard",
          sx: {
            position: "absolute",
            width: "min(380px, calc(100% - 72px))",
            maxWidth: "100%",
            borderRight: 1,
            borderColor: "#092920",
            boxShadow: FLOATING_SURFACE_ELEVATION,
            bgcolor: "#173f35",
          },
        },
      }}
      sx={{
        position: "absolute",
        inset: 0,
        zIndex: 4,
        "& .MuiDrawer-paper": { position: "absolute" },
        "& .MuiModal-backdrop": { position: "absolute" },
      }}
    >
      <BlackboardPanel {...props} />
    </Drawer>
  );
}

export function BlackboardPanel({ conversationId, loading, error, entries, onClose, onRefresh }: BlackboardPanelProps) {
  const { t, i18n } = useTranslation();
  const streamdownTranslations = useStreamdownTranslations();
  const [status, setStatus] = useState<BlackboardEntryStatus>("active");
  const [pinnedByConversation, setPinnedByConversation] = useState<Record<string, string[]>>({});
  const [editsByConversation, setEditsByConversation] = useState<Record<string, Record<string, string>>>({});
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const convKey = conversationId ?? "__none__";
  const pinnedIds = useMemo(() => new Set(pinnedByConversation[convKey] ?? []), [convKey, pinnedByConversation]);
  const editedValues = useMemo(() => editsByConversation[convKey] ?? {}, [convKey, editsByConversation]);

  const activeCount = entries.filter((entry) => entry.status === "active").length;
  const archivedCount = entries.length - activeCount;
  const groups = useMemo(() => groupEntries(entries, status, pinnedIds), [entries, status, pinnedIds]);
  const chalkFont = '"Chalkboard SE", "Segoe Print", "Bradley Hand", "Kaiti SC", STKaiti, KaiTi, cursive';
  const chalk = "#f4f1df";
  const mutedChalk = "rgba(244, 241, 223, 0.74)";
  const chalkLine = "rgba(244, 241, 223, 0.2)";

  useEffect(() => {
    setStatus("active");
    setEditingEntryId(null);
    setEditingDraft("");
  }, [conversationId]);

  const togglePin = (entryId: string) => {
    setPinnedByConversation((current) => {
      const existing = current[convKey] ?? [];
      const next = existing.includes(entryId) ? existing.filter((id) => id !== entryId) : [entryId, ...existing];
      return { ...current, [convKey]: next };
    });
  };

  const startEditing = (entry: BlackboardEntry) => {
    setEditingEntryId(entry.id);
    setEditingDraft(editedValues[entry.id] ?? entry.value);
  };

  const saveEdit = (entryId: string) => {
    const trimmed = editingDraft.trim();
    if (trimmed) {
      setEditsByConversation((current) => ({
        ...current,
        [convKey]: { ...(current[convKey] ?? {}), [entryId]: trimmed },
      }));
    }
    setEditingEntryId(null);
    setEditingDraft("");
  };

  const copyEntry = async (entryId: string, content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedId(entryId);
      globalThis.setTimeout(() => setCopiedId((current) => (current === entryId ? null : current)), 1400);
    } catch {
      // Clipboard access can be refused in restricted contexts.
    }
  };

  const exportMarkdown = async () => {
    const markdown = formatBlackboardMarkdown(entries, {
      title: t("blackboard.title"),
      status,
      categoryLabel: (category) => t(`blackboard.categories.${category}`),
      reasonLabel: t("blackboard.reason", { defaultValue: "Reason" }),
      overrides: { editedValues, pinnedIds },
    });
    if (!markdown) return;
    await saveMarkdownExport(markdown, t("blackboard.exportFilename", { defaultValue: "GeoChat-Blackboard.md" }));
  };

  const exportLabel = t("blackboard.exportMarkdown", { defaultValue: "Export Markdown" });
  const canExport = Boolean(conversationId) && groups.length > 0;

  return (
    <Box
      id="copilot-blackboard-drawer"
      sx={{
        height: "100%",
        minHeight: 0,
        color: chalk,
        "& .blackboard-markdown": {
          color: chalk,
          fontFamily: chalkFont,
          fontSize: 17,
          lineHeight: 1.7,
        },
        "& .blackboard-markdown :is(h1, h2, h3, h4)": {
          color: chalk,
          fontFamily: chalkFont,
          fontWeight: 700,
        },
        "& .blackboard-markdown :is(a, blockquote)": { color: "#d8e9cf" },
        "& .blackboard-markdown .katex": { color: chalk },
        "& .blackboard-markdown :not(pre) > code": {
          color: "#f7e7a8",
          bgcolor: "rgba(4, 24, 18, 0.34)",
        },
        "& .blackboard-markdown [data-streamdown='code-block']": {
          borderColor: chalkLine,
          background: "rgba(4, 24, 18, 0.34)",
        },
        "& .blackboard-markdown [data-streamdown='code-block-header']": { color: mutedChalk },
        "& .blackboard-markdown [data-streamdown='code-block-body']": {
          borderColor: chalkLine,
          background: "rgba(4, 24, 18, 0.28)",
        },
        "& .blackboard-markdown [data-streamdown='code-block-body'] pre": { color: chalk },
        "& .blackboard-markdown [data-streamdown='code-block-actions'] button": { color: mutedChalk },
        "& .blackboard-markdown [data-streamdown='code-block-actions'] button:hover": {
          color: chalk,
          background: "rgba(244, 241, 223, 0.1)",
        },
      }}
    >
      <Stack sx={{ height: "100%", minHeight: 0 }}>
        <Stack
          component="header"
          direction="row"
          spacing={0.5}
          sx={{
            minHeight: 56,
            px: 1.5,
            alignItems: "center",
            borderBottom: 1,
            borderColor: chalkLine,
            bgcolor: "#12362e",
          }}
        >
          <ClipboardCheckIcon size={20} color="#f7e7a8" />
          <Typography
            variant="subtitle2"
            sx={{ minWidth: 0, flex: 1, pl: 0.5, fontFamily: chalkFont, fontSize: 17, fontWeight: 700 }}
          >
            {t("blackboard.title")}
          </Typography>
          <Tooltip title={exportLabel} arrow>
            <span>
              <IconButton
                type="button"
                data-blackboard-export="true"
                disabled={!canExport}
                onClick={() => void exportMarkdown()}
                aria-label={exportLabel}
                title={exportLabel}
                sx={{
                  width: 36,
                  height: 36,
                  color: chalk,
                  "&.Mui-disabled": { color: "rgba(255, 255, 255, 0.42)" },
                  "&:hover": { bgcolor: "rgba(244, 241, 223, 0.1)" },
                }}
              >
                <DownloadIcon size={17} />
              </IconButton>
            </span>
          </Tooltip>
          <IconButton
            type="button"
            disabled={loading || !conversationId}
            onClick={onRefresh}
            aria-label={t("blackboard.refresh")}
            title={t("blackboard.refresh")}
            sx={{
              width: 36,
              height: 36,
              color: "#ffffff",
              "&.Mui-disabled": { color: "rgba(255, 255, 255, 0.52)" },
              "&:hover": { bgcolor: "rgba(244, 241, 223, 0.1)" },
            }}
          >
            <RefreshCwIcon size={17} style={{ animation: loading ? "copilot-spin 900ms linear infinite" : "none" }} />
          </IconButton>
          <IconButton
            data-fusion-panel-close
            type="button"
            onClick={onClose}
            aria-label={t("blackboard.close")}
            title={t("blackboard.close")}
            sx={{ width: 36, height: 36, color: chalk, "&:hover": { bgcolor: "rgba(244, 241, 223, 0.1)" } }}
          >
            <XIcon size={18} />
          </IconButton>
        </Stack>

        <Tabs
          value={status}
          onChange={(_event, value: BlackboardEntryStatus) => setStatus(value)}
          variant="fullWidth"
          aria-label={t("blackboard.views")}
          sx={{
            minHeight: 40,
            borderBottom: 1,
            borderColor: chalkLine,
            "& .MuiTabs-indicator": { bgcolor: "#f7e7a8", height: 2 },
            "& .MuiTab-root": { minHeight: 40, py: 0.5, color: mutedChalk, fontFamily: chalkFont, fontSize: 15 },
            "& .MuiTab-root.Mui-selected": { color: chalk },
          }}
        >
          <Tab value="active" label={t("blackboard.current", { count: activeCount })} />
          <Tab value="archived" label={t("blackboard.archived", { count: archivedCount })} />
        </Tabs>

        <Box sx={{ minHeight: 0, flex: 1, overflowY: "auto", px: 1.5, py: 2 }}>
          {loading && entries.length === 0 ? (
            <Stack spacing={2} aria-label={t("blackboard.loading")}>
              {Array.from({ length: 3 }, (_, index) => (
                <Stack key={index} spacing={1}>
                  <Skeleton width="34%" height={18} sx={{ bgcolor: "rgba(244, 241, 223, 0.16)" }} />
                  <Skeleton variant="rounded" height={54} sx={{ bgcolor: "rgba(244, 241, 223, 0.12)" }} />
                </Stack>
              ))}
            </Stack>
          ) : error ? (
            <Alert severity="error" sx={{ bgcolor: "rgba(255, 244, 242, 0.94)" }}>
              {error}
            </Alert>
          ) : !conversationId ? (
            <Typography variant="body2" sx={{ py: 1, color: mutedChalk, fontFamily: chalkFont, fontSize: 16 }}>
              {t("blackboard.emptyNoConversation")}
            </Typography>
          ) : groups.length === 0 ? (
            <Typography variant="body2" sx={{ py: 1, color: mutedChalk, fontFamily: chalkFont, fontSize: 16 }}>
              {t(status === "active" ? "blackboard.emptyCurrent" : "blackboard.emptyArchived")}
            </Typography>
          ) : (
            <Stack spacing={2}>
              {groups.map((group) => (
                <Box component="section" key={group.category} aria-labelledby={`blackboard-${group.category}`}>
                  <Typography
                    id={`blackboard-${group.category}`}
                    variant="caption"
                    sx={{
                      display: "block",
                      mb: 0.5,
                      color: "#f7e7a8",
                      fontFamily: chalkFont,
                      fontSize: 14,
                      fontWeight: 700,
                      letterSpacing: 0,
                    }}
                  >
                    {t(`blackboard.categories.${group.category}`)}
                  </Typography>
                  <Box sx={{ borderTop: 1, borderColor: chalkLine }}>
                    {group.entries.map((entry) => {
                      const effectiveValue = editedValues[entry.id] ?? entry.value;
                      const isPinned = pinnedIds.has(entry.id);
                      const isEdited = Object.hasOwn(editedValues, entry.id);
                      const isEditing = editingEntryId === entry.id;
                      const referencedObjects = extractGeoGebraObjectNames([effectiveValue, entry.reason]);
                      const pinLabel = isPinned
                        ? t("blackboard.unpin", { defaultValue: "Unpin" })
                        : t("blackboard.pin", { defaultValue: "Pin to top" });
                      const copyLabel =
                        copiedId === entry.id
                          ? t("blackboard.copied", { defaultValue: "Copied" })
                          : t("blackboard.copy", { defaultValue: "Copy" });
                      const editLabel = t("blackboard.edit", { defaultValue: "Edit" });

                      return (
                        <Box
                          key={entry.id}
                          data-blackboard-entry={entry.id}
                          data-blackboard-pinned={isPinned ? "true" : "false"}
                          sx={{
                            py: 1.5,
                            borderBottom: 1,
                            borderColor: chalkLine,
                            bgcolor: isPinned ? "rgba(247, 231, 168, 0.06)" : undefined,
                            px: isPinned ? 0.75 : 0,
                            borderRadius: isPinned ? 1 : 0,
                          }}
                        >
                          <Stack direction="row" spacing={0.5} sx={{ justifyContent: "flex-end", mb: 0.5 }}>
                            {isPinned ? (
                              <Typography
                                variant="caption"
                                sx={{ mr: "auto", color: "#f7e7a8", fontFamily: chalkFont, fontWeight: 700 }}
                              >
                                {t("blackboard.pinned", { defaultValue: "Pinned" })}
                              </Typography>
                            ) : isEdited ? (
                              <Typography
                                variant="caption"
                                sx={{ mr: "auto", color: mutedChalk, fontFamily: chalkFont }}
                              >
                                {t("blackboard.edited", { defaultValue: "Edited" })}
                              </Typography>
                            ) : null}
                            <Tooltip title={pinLabel} arrow>
                              <IconButton
                                size="small"
                                data-blackboard-action="pin"
                                aria-label={pinLabel}
                                onClick={() => togglePin(entry.id)}
                                sx={{
                                  width: 26,
                                  height: 26,
                                  color: isPinned ? "#f7e7a8" : mutedChalk,
                                  "&:hover": { bgcolor: "rgba(244, 241, 223, 0.1)" },
                                }}
                              >
                                <PinIcon size={13} />
                              </IconButton>
                            </Tooltip>
                            <Tooltip title={copyLabel} arrow>
                              <IconButton
                                size="small"
                                data-blackboard-action="copy"
                                aria-label={copyLabel}
                                onClick={() => void copyEntry(entry.id, effectiveValue)}
                                sx={{
                                  width: 26,
                                  height: 26,
                                  color: copiedId === entry.id ? "#86efac" : mutedChalk,
                                  "&:hover": { bgcolor: "rgba(244, 241, 223, 0.1)" },
                                }}
                              >
                                {copiedId === entry.id ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                              </IconButton>
                            </Tooltip>
                            <Tooltip title={editLabel} arrow>
                              <IconButton
                                size="small"
                                data-blackboard-action="edit"
                                aria-label={editLabel}
                                onClick={() => startEditing(entry)}
                                sx={{
                                  width: 26,
                                  height: 26,
                                  color: isEditing ? "#f7e7a8" : mutedChalk,
                                  "&:hover": { bgcolor: "rgba(244, 241, 223, 0.1)" },
                                }}
                              >
                                <PencilIcon size={13} />
                              </IconButton>
                            </Tooltip>
                          </Stack>

                          {isEditing ? (
                            <Stack spacing={0.75}>
                              <TextField
                                multiline
                                minRows={2}
                                fullWidth
                                size="small"
                                value={editingDraft}
                                onChange={(event) => setEditingDraft(event.target.value)}
                                sx={{
                                  "& .MuiOutlinedInput-root": {
                                    color: chalk,
                                    bgcolor: "rgba(4, 24, 18, 0.4)",
                                    "& fieldset": { borderColor: chalkLine },
                                    "&.Mui-focused": { bgcolor: "rgba(4, 24, 18, 0.55)" },
                                  },
                                }}
                              />
                              <Stack direction="row" spacing={0.75} sx={{ justifyContent: "flex-end" }}>
                                <Button
                                  size="small"
                                  variant="text"
                                  onClick={() => {
                                    setEditingEntryId(null);
                                    setEditingDraft("");
                                  }}
                                  sx={{ minHeight: 28, color: mutedChalk }}
                                >
                                  {t("blackboard.cancel", { defaultValue: "Cancel" })}
                                </Button>
                                <Button
                                  size="small"
                                  variant="contained"
                                  onClick={() => saveEdit(entry.id)}
                                  sx={{
                                    minHeight: 28,
                                    bgcolor: "#f7e7a8",
                                    color: "#12362e",
                                    "&:hover": { bgcolor: "#f3dc85" },
                                  }}
                                >
                                  {t("blackboard.save", { defaultValue: "Save" })}
                                </Button>
                              </Stack>
                            </Stack>
                          ) : (
                            <Streamdown
                              className="copilot-markdown blackboard-markdown"
                              plugins={STREAMDOWN_PLUGINS}
                              translations={streamdownTranslations}
                            >
                              {effectiveValue}
                            </Streamdown>
                          )}

                          {referencedObjects.length > 0 ? (
                            <Box sx={{ mt: 0.75 }}>
                              <CanvasObjectChips objects={referencedObjects} tone="chalk" />
                            </Box>
                          ) : null}

                          {entry.reason && (
                            <Typography
                              variant="caption"
                              sx={{
                                display: "block",
                                mt: 1,
                                color: mutedChalk,
                                fontFamily: chalkFont,
                                fontSize: 14,
                                lineHeight: 1.55,
                                letterSpacing: 0,
                                overflowWrap: "anywhere",
                              }}
                            >
                              <Box component="span" sx={{ fontWeight: 600 }}>
                                {t("blackboard.reason")}:{" "}
                              </Box>
                              {entry.reason}
                            </Typography>
                          )}
                          <Stack direction="row" sx={{ mt: 0.5, flexWrap: "wrap", columnGap: 1, rowGap: 0.25 }}>
                            <Typography
                              variant="caption"
                              sx={{ color: mutedChalk, fontFamily: chalkFont, fontWeight: 600, letterSpacing: 0 }}
                            >
                              {t("blackboard.confidence", { value: Math.round(entry.confidence * 100) })}
                            </Typography>
                            <Typography
                              variant="caption"
                              sx={{
                                color: mutedChalk,
                                fontFamily: chalkFont,
                                letterSpacing: 0,
                                fontVariantNumeric: "tabular-nums",
                              }}
                            >
                              {t("blackboard.updated", { value: formatUpdatedAt(entry.updatedAt, i18n.language) })}
                            </Typography>
                          </Stack>
                        </Box>
                      );
                    })}
                  </Box>
                </Box>
              ))}
            </Stack>
          )}
        </Box>
      </Stack>
    </Box>
  );
}

function groupEntries(entries: BlackboardEntry[], status: BlackboardEntryStatus, pinnedIds: ReadonlySet<string>) {
  return BLACKBOARD_CATEGORIES.flatMap((category) => {
    const categoryEntries = sortEntriesWithPins(
      entries.filter((entry) => entry.status === status && entry.category === category),
      pinnedIds,
    );
    return categoryEntries.length ? [{ category, entries: categoryEntries }] : [];
  }) satisfies Array<{ category: BlackboardCategory; entries: BlackboardEntry[] }>;
}

function formatUpdatedAt(value: string, locale: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}
