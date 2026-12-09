import type { GeoGebraDocumentMetadata } from "@geochat-ai/app/geogebra-documents";
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogContent,
  DialogTitle,
  IconButton,
  Paper,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { FilePlus2Icon, Trash2Icon, UploadIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { useTranslation } from "react-i18next";
import { backendAuthToken, backendOrigin } from "../desktop/runtime";
import type { GeoGebraController } from "../../geogebra/controller";
import { bytesToBase64 } from "./canvasExport";
import { resetChoiceScenarioBaselines } from "./choiceScenario";
import { GeoGebraDocumentWorkspace, mergeGeoGebraDocumentPages } from "./documentStorage";

const DOCUMENT_PAGE_SIZE = 100;
const DOCUMENT_FETCH_SIZE = DOCUMENT_PAGE_SIZE + 1;
const MAX_IMPORT_BYTES = 50 * 1024 * 1024;

type OpenFilePickerHandle = {
  getFile(): Promise<File>;
};

type ShowOpenFilePicker = (options?: {
  multiple?: boolean;
  types?: Array<{
    description?: string;
    accept: Record<string, string[]>;
  }>;
}) => Promise<OpenFilePickerHandle[]>;

type Props = {
  controller: GeoGebraController;
  open: boolean;
  blocked: boolean;
  onClose(): void;
};

export function GeoGebraDocumentPanel({ controller, open, blocked, onClose }: Props) {
  const { t } = useTranslation();
  const [documents, setDocuments] = useState<GeoGebraDocumentMetadata[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);

  const workspace = useMemo(
    () =>
      new GeoGebraDocumentWorkspace(backendOrigin(), backendAuthToken(), {
        captureDocumentBase64: () => controller.captureDocumentBase64(),
        restoreDocumentBase64: (base64) => controller.restoreDocumentBase64(base64),
      }),
    [controller],
  );

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const page = await workspace.list({ limit: DOCUMENT_FETCH_SIZE, offset: 0 });
      setDocuments(mergeGeoGebraDocumentPages([], page.slice(0, DOCUMENT_PAGE_SIZE)));
      setHasMore(page.length > DOCUMENT_PAGE_SIZE);
    } catch (caughtError) {
      setError(message(caughtError));
    }
  }, [workspace]);

  function loadMore() {
    void run(async () => {
      const page = await workspace.list({ limit: DOCUMENT_FETCH_SIZE, offset: documents.length });
      setDocuments((current) => mergeGeoGebraDocumentPages(current, page.slice(0, DOCUMENT_PAGE_SIZE)));
      setHasMore(page.length > DOCUMENT_PAGE_SIZE);
    });
  }

  useEffect(() => {
    if (open) {
      setPendingDeleteId(null);
      void refresh();
    }
  }, [open, refresh]);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (caughtError) {
      setError(message(caughtError));
    } finally {
      setBusy(false);
    }
  }

  function save() {
    const normalizedTitle = title.trim();
    if (!normalizedTitle) {
      setError(t("documents.titleRequired"));
      return;
    }
    void run(async () => {
      const document = await workspace.save({
        id: currentId ?? crypto.randomUUID(),
        title: normalizedTitle,
      });
      setCurrentId(document.id);
      setTitle(document.title);
      await refresh();
    });
  }

  function openDocument(document: GeoGebraDocumentMetadata) {
    setPendingDeleteId(null);
    void run(async () => {
      const loaded = await workspace.open(document.id);
      resetChoiceScenarioBaselines();
      setCurrentId(loaded.id);
      setTitle(loaded.title);
      onClose();
    });
  }

  function confirmDeleteDocument(document: GeoGebraDocumentMetadata) {
    setPendingDeleteId(null);
    void run(async () => {
      await workspace.delete(document.id);
      if (currentId === document.id) {
        setCurrentId(null);
        setTitle("");
      }
      await refresh();
    });
  }

  async function loadGgbFile(file: File) {
    if (file.size === 0) {
      throw new Error(t("documents.importEmpty", { defaultValue: "The selected .ggb file is empty." }));
    }
    if (file.size > MAX_IMPORT_BYTES) {
      throw new Error(
        t("documents.importTooLarge", { defaultValue: "The selected .ggb file exceeds the 50 MB limit." }),
      );
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const base64 = bytesToBase64(bytes);
    if (!base64) {
      throw new Error(t("documents.importEmpty", { defaultValue: "The selected .ggb file is empty." }));
    }
    await controller.restoreDocumentBase64(base64);
    resetChoiceScenarioBaselines();
    const derivedTitle = file.name.replace(/\.ggb$/i, "").trim();
    setCurrentId(null);
    if (derivedTitle) setTitle(derivedTitle);
    onClose();
  }

  async function importFromDisk() {
    if (busy || blocked || !controller.ready) return;
    setError(null);
    const openPicker = resolveWindowOpenFilePicker();
    if (openPicker) {
      try {
        const handles = await openPicker({
          multiple: false,
          types: [
            {
              description: "GeoGebra File",
              accept: { "application/vnd.geogebra.file": [".ggb"] },
            },
          ],
        });
        const file = await handles[0]?.getFile();
        if (!file) return;
        await run(() => loadGgbFile(file));
        return;
      } catch (caughtError) {
        if (isUserAbortError(caughtError)) return;
        // Fall back to the standard hidden file input when the native picker is
        // rejected by the WebView environment.
      }
    }
    fileInputRef.current?.click();
  }

  function handleFileInputChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void run(() => loadGgbFile(file));
  }

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) {
          setPendingDeleteId(null);
          onClose();
        }
      }}
      maxWidth="xs"
      fullWidth
      sx={{ zIndex: 1500 }}
      aria-labelledby="geogebra-documents-dialog-title"
      slotProps={{
        paper: {
          "data-geogebra-document-panel": "true",
          sx: { borderRadius: 3 },
        } as Record<string, unknown>,
      }}
    >
      <DialogTitle sx={{ pb: 1.25 }}>
        <Stack direction="row" spacing={1} sx={{ alignItems: "center", justifyContent: "space-between" }}>
          <Typography
            id="geogebra-documents-dialog-title"
            variant="subtitle1"
            component="span"
            sx={{ fontWeight: 700 }}
          >
            {t("documents.title")}
          </Typography>
          <Stack direction="row" spacing={0.5} sx={{ alignItems: "center" }}>
            <Button
              size="small"
              variant="text"
              startIcon={<FilePlus2Icon size={15} />}
              onClick={() => {
                setCurrentId(null);
                setTitle("");
                setError(null);
                setPendingDeleteId(null);
                titleInputRef.current?.focus();
              }}
              disabled={busy || blocked}
              sx={{ textTransform: "none" }}
            >
              {t("documents.new")}
            </Button>
            <IconButton
              size="small"
              onClick={() => {
                setPendingDeleteId(null);
                onClose();
              }}
              disabled={busy}
              aria-label={t("documents.close")}
            >
              <XIcon size={18} />
            </IconButton>
          </Stack>
        </Stack>
      </DialogTitle>
      <DialogContent sx={{ pt: "4px !important" }}>
        <Stack spacing={1.5}>
          <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
            <TextField
              inputRef={titleInputRef}
              size="small"
              fullWidth
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !busy && !blocked && controller.ready) {
                  event.preventDefault();
                  save();
                }
              }}
              placeholder={t("documents.name")}
              slotProps={{ htmlInput: { "aria-label": t("documents.name") } }}
              disabled={busy || blocked}
            />
            <Button
              variant="contained"
              size="small"
              disableElevation
              onClick={save}
              disabled={busy || blocked || !controller.ready}
              sx={{ flexShrink: 0, textTransform: "none", minHeight: 40, px: 2 }}
            >
              {t("documents.save")}
            </Button>
          </Stack>

          <Box>
            <input
              ref={fileInputRef}
              type="file"
              accept=".ggb,application/vnd.geogebra.file"
              data-geogebra-import-input="true"
              style={{ display: "none" }}
              onChange={handleFileInputChange}
            />
            <Button
              variant="outlined"
              size="small"
              fullWidth
              startIcon={<UploadIcon size={15} />}
              onClick={() => void importFromDisk()}
              disabled={busy || blocked || !controller.ready}
              sx={{ textTransform: "none" }}
            >
              {t("documents.importGgb", { defaultValue: "Import .ggb from disk" })}
            </Button>
          </Box>

          <Typography variant="caption" color="text.secondary">
            {t("documents.storageNote")}
          </Typography>

          {error && (
            <Alert severity="error" onClose={() => setError(null)}>
              {error}
            </Alert>
          )}

          {busy && (
            <Box sx={{ display: "flex", justifyContent: "center", py: 2 }}>
              <CircularProgress size={20} />
            </Box>
          )}

          {!busy && documents.length === 0 && (
            <Typography variant="body2" color="text.secondary" sx={{ textAlign: "center", py: 2 }}>
              {t("documents.empty")}
            </Typography>
          )}

          {documents.length > 0 && (
            <Stack
              component="ul"
              spacing={0.75}
              sx={{ m: 0, p: 0, listStyle: "none", maxHeight: 300, overflowY: "auto" }}
            >
              {documents.map((document) => {
                const isCurrent = document.id === currentId;
                const confirmingDelete = pendingDeleteId === document.id;
                return (
                  <Paper
                    key={document.id}
                    component="li"
                    variant="outlined"
                    sx={{
                      p: 0.75,
                      borderRadius: 2,
                      borderColor: isCurrent ? "primary.main" : "divider",
                      bgcolor: isCurrent ? "action.selected" : "background.paper",
                    }}
                  >
                    <Stack direction="row" spacing={1} sx={{ alignItems: "center", justifyContent: "space-between" }}>
                      <Button
                        fullWidth
                        onClick={() => openDocument(document)}
                        disabled={busy || blocked}
                        sx={{
                          justifyContent: "flex-start",
                          textAlign: "left",
                          textTransform: "none",
                          color: "text.primary",
                          minWidth: 0,
                          px: 1,
                          py: 0.5,
                        }}
                      >
                        <Stack sx={{ minWidth: 0, width: "100%" }}>
                          <Typography variant="body2" noWrap sx={{ fontWeight: isCurrent ? 700 : 500 }}>
                            {document.title}
                          </Typography>
                          <Typography variant="caption" color="text.secondary" noWrap>
                            {new Date(document.updatedAt).toLocaleString()}
                          </Typography>
                        </Stack>
                      </Button>
                      <IconButton
                        size="small"
                        color="error"
                        onClick={() => setPendingDeleteId(confirmingDelete ? null : document.id)}
                        disabled={busy || blocked}
                        aria-label={t("documents.deleteLabel", { title: document.title })}
                        aria-expanded={confirmingDelete}
                      >
                        <Trash2Icon size={16} />
                      </IconButton>
                    </Stack>
                    {confirmingDelete && (
                      <Stack
                        direction="row"
                        spacing={1}
                        role="region"
                        aria-label={t("documents.confirmDelete", { defaultValue: "Confirm delete" })}
                        sx={{
                          mt: 0.75,
                          pt: 0.75,
                          px: 1,
                          borderTop: 1,
                          borderColor: "divider",
                          alignItems: "center",
                          justifyContent: "space-between",
                        }}
                      >
                        <Typography variant="caption" color="error" sx={{ flex: 1, minWidth: 0 }}>
                          {t("documents.deleteConfirm", { title: document.title })}
                        </Typography>
                        <Stack direction="row" spacing={0.5} sx={{ flexShrink: 0 }}>
                          <Button
                            size="small"
                            variant="text"
                            onClick={() => setPendingDeleteId(null)}
                            disabled={busy}
                            sx={{ textTransform: "none", minWidth: 0, px: 1 }}
                          >
                            {t("geogebra.cancel")}
                          </Button>
                          <Button
                            size="small"
                            color="error"
                            variant="contained"
                            disableElevation
                            onClick={() => confirmDeleteDocument(document)}
                            disabled={busy || blocked}
                            sx={{ textTransform: "none", minWidth: 0, px: 1.25 }}
                          >
                            {t("documents.delete")}
                          </Button>
                        </Stack>
                      </Stack>
                    )}
                  </Paper>
                );
              })}
            </Stack>
          )}

          {hasMore && (
            <Button
              size="small"
              variant="text"
              onClick={loadMore}
              disabled={busy || blocked}
              fullWidth
              sx={{ textTransform: "none" }}
            >
              {t("documents.loadMore")}
            </Button>
          )}
        </Stack>
      </DialogContent>
    </Dialog>
  );
}

function resolveWindowOpenFilePicker(): ShowOpenFilePicker | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (window as Window & { showOpenFilePicker?: unknown }).showOpenFilePicker;
  return typeof candidate === "function" ? (candidate as ShowOpenFilePicker).bind(window) : undefined;
}

function isUserAbortError(error: unknown): boolean {
  return Boolean(error) && typeof error === "object" && (error as { name?: unknown }).name === "AbortError";
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
