import { type GeoGebraApi } from "./ggbdeploy-wrapper";
import { createStructuredLogger } from "@geochat-ai/app/structured-logger";

const logger = createStructuredLogger("geogebra.canvas-context");

type GeoGebraApplet = GeoGebraApi;

function callGeoGebraApplet(applet: GeoGebraApplet, method: string, ...args: unknown[]) {
  const fn = applet[method];
  if (typeof fn !== "function") throw new Error(`GeoGebra API ${method} 不可用。`);
  return Reflect.apply(fn, applet, args);
}

export type CanvasObject = { name: string; label: string; type: string; definition?: string };
export type CanvasContext = {
  ready: true;
  source: "geogebra-applet";
  /** Canonical GeoGebra perspective code (G, GEO, CAS, T, ...). */
  perspective: string | null;
  perspective_source: "suite-picker" | "applet" | "page" | "unknown";
  element_count: number;
  expression_count: number;
  selectedObjects: string[];
  selection_status?: "known" | "empty" | "unknown";
  selection_source?: "geogebra-api" | "unavailable";
  selection_observed_at?: string;
  objects: CanvasObject[];
  object_index: Record<string, string[]>;
  expressions: string[];
  xml?: string;
};

export function readCanvasContext(applet: GeoGebraApplet, includeXml: boolean): CanvasContext {
  const xml = getAppletXml(applet);
  if (!xml) throw capability("The current GeoGebra applet does not expose getXML.");
  const context = summarizeGeoGebraXml(xml, includeXml);
  const perspective = readActivePerspective(applet, xml);
  return { ...context, ...readSelectedObjects(applet), ...perspective };
}

export function readSelectedObjects(
  applet: GeoGebraApplet,
): Pick<CanvasContext, "selectedObjects" | "selection_status" | "selection_source" | "selection_observed_at"> {
  const count = applet.getSelectedObjectCount;
  const get = applet.getSelectedObject;
  if (typeof count !== "function" || typeof get !== "function") {
    return { selectedObjects: [], selection_status: "unknown", selection_source: "unavailable" };
  }
  try {
    const selectedCount = Number(Reflect.apply(count, applet, []));
    if (!Number.isFinite(selectedCount) || selectedCount < 0) {
      return { selectedObjects: [], selection_status: "unknown", selection_source: "unavailable" };
    }
    const selectedObjects: string[] = [];
    for (let index = 0; index < Math.min(Math.trunc(selectedCount), 256); index += 1) {
      const label = Reflect.apply(get, applet, [index]);
      if (typeof label === "string" && label.trim()) selectedObjects.push(label.trim());
    }
    return {
      selectedObjects,
      selection_status: selectedObjects.length ? "known" : "empty",
      selection_source: "geogebra-api",
      selection_observed_at: new Date().toISOString(),
    };
  } catch (caughtError) {
    logger.debug("selection_read_failed", "CANVAS_SELECTION_UNAVAILABLE", { error: caughtError });
    return { selectedObjects: [], selection_status: "unknown", selection_source: "unavailable" };
  }
}

export function summarizeGeoGebraXml(xml: string, includeXml: boolean): CanvasContext {
  if (typeof DOMParser === "undefined") throw new Error("DOMParser is unavailable in this runtime.");
  const document = new DOMParser().parseFromString(xml, "application/xml");
  if (document.querySelector("parsererror")) throw new Error("GeoGebra returned invalid XML.");
  const elements = [...document.querySelectorAll("construction > element")];
  const expressions = [...document.querySelectorAll("construction > expression")];
  const objects = elements
    .map((element) => {
      const label = element.getAttribute("label") ?? "";
      const type = element.getAttribute("type") ?? "unknown";
      const definition = element.getAttribute("exp") ?? element.querySelector("definition")?.textContent ?? undefined;
      return { name: label, label, type, ...(definition ? { definition } : {}) };
    })
    .filter((object) => object.label);
  const objectIndex: Record<string, string[]> = {};
  for (const object of objects) {
    if (!objectIndex[object.type]) objectIndex[object.type] = [];
    objectIndex[object.type].push(object.label);
  }
  const expressionLabels = expressions.map((expression) => expression.getAttribute("label") ?? "").filter(Boolean);
  return {
    ready: true,
    source: "geogebra-applet",
    perspective: null,
    perspective_source: "unknown",
    element_count: objects.length,
    expression_count: expressionLabels.length,
    selectedObjects: [],
    objects,
    object_index: objectIndex,
    expressions: expressionLabels,
    ...(includeXml ? { xml } : {}),
  };
}

type PerspectiveState = Pick<CanvasContext, "perspective" | "perspective_source">;

/**
 * Read the active perspective from live applet state first (`getPerspective()`
 * and XML `<perspectives>`), falling back to the Suite app picker and finally
 * the static initial `data-param-perspective` attribute.
 */
export function readActivePerspective(applet?: GeoGebraApplet, xml?: string): PerspectiveState {
  for (const method of ["getPerspective", "getActivePerspective"]) {
    if (!applet || typeof applet[method] !== "function") continue;
    try {
      const raw = callGeoGebraApplet(applet, method);
      if (raw == null || raw === "") continue;
      const value = normalizePerspective(String(raw));
      if (value) return { perspective: value, perspective_source: "applet" };
    } catch (caughtError) {
      logger.debug("perspective_api_failed", "CANVAS_PERSPECTIVE_UNAVAILABLE", { error: caughtError, method });
      // Optional API; continue with the other discovery mechanisms.
    }
  }

  const xmlPerspective = readPerspectiveFromXml(xml ?? (applet ? getAppletXml(applet) : undefined));
  if (xmlPerspective) return { perspective: xmlPerspective, perspective_source: "applet" };

  if (typeof document !== "undefined") {
    const pickerKey = document
      .querySelector<HTMLElement>(
        "#suiteAppPicker .suiteAppPickerButton [data-trans-key], .suiteAppPickerButton [data-trans-key]",
      )
      ?.getAttribute("data-trans-key");
    const pickerPerspective = perspectiveFromKey(pickerKey);
    if (pickerPerspective) return { perspective: pickerPerspective, perspective_source: "suite-picker" };

    const initial = document.querySelector<HTMLElement>("#ggw, geogebraweb")?.getAttribute("data-param-perspective");
    const initialPerspective = normalizePerspective(initial);
    if (initialPerspective) return { perspective: initialPerspective, perspective_source: "page" };
  }

  return { perspective: null, perspective_source: "unknown" };
}

export function readVisibleViewIdsFromXml(xml: string | undefined): Set<number> | null {
  if (!xml) return null;
  const perspectivesBlock = /<perspectives\b[\s\S]*?<\/perspectives>/i.exec(xml)?.[0];
  if (!perspectivesBlock) return null;
  const viewTags = perspectivesBlock.match(/<view\b[^>]*>/gi);
  if (!viewTags || viewTags.length === 0) return null;
  const visibleIds = new Set<number>();
  for (const tag of viewTags) {
    const idMatch = /\bid\s*=\s*["'](\d+)["']/i.exec(tag);
    const visibleMatch = /\bvisible\s*=\s*["'](true|false)["']/i.exec(tag);
    if (!idMatch || !visibleMatch) continue;
    if (visibleMatch[1]?.toLowerCase() === "true") {
      const viewId = Number(idMatch[1]);
      if (Number.isSafeInteger(viewId)) visibleIds.add(viewId);
    }
  }
  return visibleIds;
}

export function readPerspectiveFromXml(xml: string | undefined): string | null {
  if (!xml) return null;
  const perspectivesBlock = /<perspectives\b[\s\S]*?<\/perspectives>/i.exec(xml)?.[0];
  if (!perspectivesBlock) return null;

  const visibleIds = readVisibleViewIdsFromXml(xml);
  if (visibleIds && visibleIds.size > 0) {
    const has2D = visibleIds.has(1);
    const hasAlgebra = visibleIds.has(2);
    const hasSpreadsheet = visibleIds.has(4);
    const hasCAS = visibleIds.has(8);
    const hasGraphics2 = visibleIds.has(16);
    const hasProtocol = visibleIds.has(32);
    const hasProbability = visibleIds.has(64);
    const has3D = visibleIds.has(512);
    const hasProperties = visibleIds.has(4097);

    if (has3D && !has2D && !hasGraphics2 && !hasSpreadsheet && !hasCAS && !hasProbability) {
      return "T";
    }
    if (has2D && visibleIds.size === 1) {
      return "G";
    }
    if (hasCAS && !has2D && !has3D && !hasSpreadsheet && !hasProbability && !hasGraphics2) {
      return "CAS";
    }
    if (hasProbability && visibleIds.size === 1) {
      return "PROBABILITY";
    }

    const parts: string[] = [];
    if (hasAlgebra) parts.push("A");
    if (hasSpreadsheet) parts.push("S");
    if (hasCAS) parts.push("C");
    if (has2D) parts.push("G");
    if (hasGraphics2) parts.push("D");
    if (has3D) parts.push("T");
    if (hasProtocol) parts.push("L");
    if (hasProbability) parts.push("B");
    if (hasProperties) parts.push("P");
    if (parts.length > 0) return parts.join("");
  }

  const perspectiveIdMatch = /<perspective\b[^>]*\bid\s*=\s*["']([^"']+)["']/i.exec(perspectivesBlock);
  const rawId = perspectiveIdMatch?.[1]?.trim();
  if (rawId && rawId.toLowerCase() !== "tmp") {
    return normalizePerspective(rawId);
  }
  return null;
}

function perspectiveFromKey(key: string | null | undefined): string | null {
  if (!key) return null;
  switch (key) {
    case "GraphingCalculator.short":
      return "G";
    case "GeoGebra3DGrapher.short":
      return "T";
    case "Geometry":
      return "GEO";
    case "CAS":
      return "CAS";
    case "Probability":
      return "PROBABILITY";
    case "Scientific":
      return "SCIENTIFIC";
    default:
      return null;
  }
}

function normalizePerspective(value: string | null | undefined): string | null {
  if (!value) return null;
  const normalized = value
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .toUpperCase();
  if (!normalized) return null;
  switch (normalized) {
    case "1":
    case "GRAPHING":
    case "GRAPHINGCALCULATOR":
    case "G":
      return "G";
    case "2":
    case "GEOMETRY":
    case "GEO":
      return "GEO";
    case "4":
    case "CAS":
      return "CAS";
    case "5":
    case "3D":
    case "G3D":
    case "T":
      return "T";
    case "6":
    case "PROBABILITY":
      return "PROBABILITY";
    case "SCIENTIFIC":
      return "SCIENTIFIC";
    default:
      return normalized;
  }
}

export function tryReadCanvasContext(applet: GeoGebraApplet, includeXml: boolean) {
  if (typeof DOMParser === "undefined") {
    return undefined;
  }
  try {
    return readCanvasContext(applet, includeXml);
  } catch (caughtError) {
    logger.debug("context_read_failed", "CANVAS_CONTEXT_READ_FAILED", { error: caughtError });
    return undefined;
  }
}

export function getAppletXml(applet: GeoGebraApplet) {
  if (typeof applet.getXML !== "function") return undefined;
  try {
    const value = callGeoGebraApplet(applet, "getXML");
    return typeof value === "string" ? value : String(value ?? "");
  } catch (caughtError) {
    logger.debug("xml_read_failed", "CANVAS_XML_READ_FAILED", { error: caughtError });
    return undefined;
  }
}

export function canvasLabels(context: CanvasContext) {
  return context.objects.map((object) => object.label).filter(Boolean);
}

function capability(message: string) {
  const error = new Error(message);
  error.name = "GeoGebraCapabilityError";
  return error;
}
