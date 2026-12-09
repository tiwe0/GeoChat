import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, normalize, resolve, sep } from "node:path";
import type { BackendHttpContext } from "../context";
import { isGeoGebraAssetPath, safeDecodePathComponent } from "../paths";
import { json } from "../response";

const FALLBACK_BACKEND_VERSION = "0.8.0";
const MAX_REWRITTEN_JS_CACHE_ENTRIES = 64;
const rewrittenJsCache = new Map<string, { mtimeMs: number; bytes: Uint8Array<ArrayBuffer> }>();
const textEncoder = new TextEncoder();

function resolveBackendVersion(resourceRoot: string): string {
  const configured = Bun.env.GEOCHAT_DESKTOP_APP_VERSION?.trim();
  if (configured) return configured;
  for (const candidate of [
    resolve(resourceRoot, "package.json"),
    resolve(import.meta.dir, "../../../../package.json"),
  ]) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Packaged sidecar may not ship package.json alongside the bundle.
    }
  }
  return FALLBACK_BACKEND_VERSION;
}

export async function handleHealthAndAssetRoute(request: Request, url: URL, context: BackendHttpContext) {
  if (!isPublicHealthOrAssetRequest(request, url)) return undefined;

  if (isGeoGebraAssetPath(url.pathname)) {
    return serveGeoGebraAsset(url.pathname, request.method, context.resources.geogebraAssetRoot);
  }

  if (url.pathname === "/health") {
    return json({
      status: "ok",
      service: "geochat-desktop-backend",
      version: resolveBackendVersion(context.resources.root),
      database: {
        requestedDriver: context.databaseRuntime.requestedDriver,
        migrationsSchema: context.databaseRuntime.migrationsSchema,
      },
    });
  }
}

export function isPublicHealthOrAssetRequest(request: Request, url: URL) {
  return (
    (request.method === "GET" && url.pathname === "/health") ||
    ((request.method === "GET" || request.method === "HEAD") && isGeoGebraAssetPath(url.pathname))
  );
}

async function serveGeoGebraAsset(pathname: string, method: string, geogebraAssetRoot: string) {
  const decodedPathname = safeDecodePathComponent(pathname);
  if (decodedPathname === undefined) {
    return json({ error: "invalid_path", message: "The request path is not valid." }, { status: 400 });
  }

  const rawRelativePath = decodedPathname.replace(/^\/tools\/geogebra-assets-v2\/?/, "");
  if (
    !rawRelativePath ||
    rawRelativePath.includes("\0") ||
    rawRelativePath.includes("\\") ||
    rawRelativePath.split("/").some((segment) => segment === "..")
  ) {
    return json({ error: "invalid_asset_path" }, { status: 400 });
  }

  const relativePath = normalize(rawRelativePath);
  if (
    !relativePath ||
    relativePath === "." ||
    isAbsolute(relativePath) ||
    relativePath.startsWith("..") ||
    relativePath.includes(`${sep}..`)
  ) {
    return json({ error: "invalid_asset_path" }, { status: 400 });
  }

  let rootReal: string;
  try {
    rootReal = realpathSync(geogebraAssetRoot);
  } catch (error) {
    if (isNotFoundFsError(error)) {
      return json({ error: "asset_not_found", path: relativePath }, { status: 404 });
    }
    throw error;
  }

  const rootWithSep = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  const assetPath = resolve(rootReal, relativePath);
  if (!(assetPath === rootReal || assetPath.startsWith(rootWithSep))) {
    return json({ error: "invalid_asset_path" }, { status: 400 });
  }

  let assetReal: string;
  try {
    assetReal = realpathSync(assetPath);
  } catch (error) {
    if (isNotFoundFsError(error)) {
      return json({ error: "asset_not_found", path: relativePath }, { status: 404 });
    }
    throw error;
  }

  if (!(assetReal === rootReal || assetReal.startsWith(rootWithSep))) {
    return json({ error: "invalid_asset_path" }, { status: 400 });
  }

  let assetStat: ReturnType<typeof statSync>;
  try {
    assetStat = statSync(assetReal);
  } catch (error) {
    if (isNotFoundFsError(error)) {
      return json({ error: "asset_not_found", path: relativePath }, { status: 404 });
    }
    throw error;
  }
  if (!assetStat.isFile()) {
    return json({ error: "asset_not_found", path: relativePath }, { status: 404 });
  }

  const file = Bun.file(assetReal);
  if (!(await file.exists())) {
    return json({ error: "asset_not_found", path: relativePath }, { status: 404 });
  }

  const headers = {
    "content-type": file.type || contentTypeForPath(assetReal),
    "cache-control": "public, max-age=31536000, immutable",
    "cross-origin-resource-policy": "cross-origin",
  };

  if (method === "HEAD") {
    return new Response(null, { headers });
  }

  if (assetReal.endsWith(".js")) {
    const cached = rewrittenJsCache.get(assetReal);
    if (cached && cached.mtimeMs === assetStat.mtimeMs) {
      return new Response(cached.bytes, { headers });
    }
    const rewrittenBytes = textEncoder.encode(stripJavaScriptSourceMaps(await file.text()));
    if (rewrittenJsCache.size >= MAX_REWRITTEN_JS_CACHE_ENTRIES) {
      const oldestKey = rewrittenJsCache.keys().next().value;
      if (oldestKey !== undefined) rewrittenJsCache.delete(oldestKey);
    }
    rewrittenJsCache.set(assetReal, { mtimeMs: assetStat.mtimeMs, bytes: rewrittenBytes });
    return new Response(rewrittenBytes, { headers });
  }

  return new Response(file, { headers });
}

function isNotFoundFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

function stripJavaScriptSourceMaps(source: string) {
  return source
    .replace(/^[ \t]*\/\/# sourceMappingURL=.*(?:\r?\n)?/gm, "")
    .replace(/\\n\/\/# sourceMappingURL=.*?\\n/g, "\\n");
}

function contentTypeForPath(path: string) {
  if (path.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".json")) return "application/json; charset=utf-8";
  if (path.endsWith(".wasm")) return "application/wasm";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".gif")) return "image/gif";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".woff2")) return "font/woff2";
  if (path.endsWith(".ttf")) return "font/ttf";
  return "application/octet-stream";
}
