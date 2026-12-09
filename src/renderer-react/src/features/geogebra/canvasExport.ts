export type CanvasExport = {
  base64: string;
  mimeType: "image/png" | "application/vnd.geogebra.file" | "text/markdown";
  filename: string;
};

export interface CanvasDownloadPort {
  createUrl(blob: Blob): string;
  revokeUrl(url: string): void;
  download(url: string, filename: string): void;
  defer(cleanup: () => void): void;
}

export interface SaveFileWritable {
  write(data: Blob | BufferSource | string): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

export interface SaveFileHandle {
  createWritable(): Promise<SaveFileWritable>;
}

export interface SaveFilePickerOptions {
  suggestedName?: string;
  types?: Array<{
    description?: string;
    accept: Record<string, string[]>;
  }>;
}

export type ShowSaveFilePicker = (options?: SaveFilePickerOptions) => Promise<SaveFileHandle>;

export type SaveCanvasExportResult = {
  saved: boolean;
  method: "file-picker" | "download" | "cancelled";
};

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  if (!binary.length) throw new Error("GeoGebra returned an empty export.");
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (!bytes.length) return "";
  const chunkSize = 0x8000;
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)));
  }
  return btoa(chunks.join(""));
}

/** Export through the shell, without enabling GeoGebra's browser-owned file store. */
export function downloadCanvasExport(file: CanvasExport, port: CanvasDownloadPort = browserDownloadPort()) {
  const bytes = base64ToBytes(file.base64);
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: file.mimeType });
  const url = port.createUrl(blob);
  try {
    port.download(url, file.filename);
  } finally {
    // Let the WebView consume the URL before releasing its backing bytes.
    port.defer(() => port.revokeUrl(url));
  }
}

/**
 * Save a `.ggb` or `.png` export using the native File System Access API save
 * dialog when supported by the host WebView, falling back cleanly to a blob
 * `<a download>` with deferred `URL.revokeObjectURL` cleanup.
 */
export async function saveCanvasExport(
  file: CanvasExport,
  options: {
    saveFilePicker?: ShowSaveFilePicker;
    downloadPort?: CanvasDownloadPort;
  } = {},
): Promise<SaveCanvasExportResult> {
  const bytes = base64ToBytes(file.base64);
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: file.mimeType });
  const picker = options.saveFilePicker ?? resolveWindowSaveFilePicker();
  if (typeof picker === "function") {
    try {
      const handle = await picker({
        suggestedName: file.filename,
        types: [filePickerTypeForExport(file.mimeType)],
      });
      const writable = await handle.createWritable();
      try {
        await writable.write(blob);
        await writable.close();
      } catch (writeError) {
        try {
          await writable.abort?.();
        } catch {
          /* best effort */
        }
        throw writeError;
      }
      return { saved: true, method: "file-picker" };
    } catch (caughtError) {
      if (isUserAbortError(caughtError)) {
        return { saved: false, method: "cancelled" };
      }
      // Fall back to standard download if the WebView rejects the picker
      // (e.g., SecurityError / NotAllowedError in a restricted frame).
    }
  }
  downloadCanvasExport(file, options.downloadPort);
  return { saved: true, method: "download" };
}

function filePickerTypeForExport(mimeType: CanvasExport["mimeType"]): {
  description: string;
  accept: Record<string, string[]>;
} {
  if (mimeType === "image/png") {
    return {
      description: "PNG Image",
      accept: { "image/png": [".png"] },
    };
  }
  if (mimeType === "text/markdown") {
    return {
      description: "Markdown Document",
      accept: { "text/markdown": [".md"] },
    };
  }
  return {
    description: "GeoGebra File",
    accept: { "application/vnd.geogebra.file": [".ggb"] },
  };
}

export async function saveMarkdownExport(
  markdown: string,
  filename: string,
  options: {
    saveFilePicker?: ShowSaveFilePicker;
    downloadPort?: CanvasDownloadPort;
  } = {},
): Promise<SaveCanvasExportResult> {
  const bytes = new TextEncoder().encode(markdown);
  const base64 = bytesToBase64(bytes);
  return saveCanvasExport(
    {
      base64,
      mimeType: "text/markdown",
      filename,
    },
    options,
  );
}

function resolveWindowSaveFilePicker(): ShowSaveFilePicker | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (window as Window & { showSaveFilePicker?: unknown }).showSaveFilePicker;
  return typeof candidate === "function" ? (candidate as ShowSaveFilePicker).bind(window) : undefined;
}

function isUserAbortError(error: unknown): boolean {
  return Boolean(error) && typeof error === "object" && (error as { name?: unknown }).name === "AbortError";
}

function browserDownloadPort(): CanvasDownloadPort {
  return {
    createUrl: (blob) => URL.createObjectURL(blob),
    revokeUrl: (url) => URL.revokeObjectURL(url),
    download: (url, filename) => {
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      document.body.append(anchor);
      try {
        anchor.click();
      } finally {
        anchor.remove();
      }
    },
    defer: (cleanup) => {
      globalThis.setTimeout(cleanup, 1000);
    },
  };
}
