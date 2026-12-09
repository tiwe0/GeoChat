import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import {
  GeoGebraController,
  evaluateCommand,
  mountGeoGebra,
  normalizeGeoGebraLanguage,
  readActivePerspective,
  readNativeErrorMessages,
  type GeoGebraApi,
} from "@geochat-ai/geogebra-runtime";
import { GeoGebraRuntimeProvider, type GeoGebraRuntimePort } from "../src/renderer-react/src/geogebra/runtime";
import { UNAVAILABLE_GEOGEBRA_CONTROLS } from "../src/renderer-react/src/geogebra/canvas-controls";
import { GeoGebraMenuBar } from "../src/renderer-react/src/features/geogebra/GeoGebraCanvasMenu";
import {
  bytesToBase64,
  saveCanvasExport,
  type CanvasDownloadPort,
  type SaveFilePickerOptions,
} from "../src/renderer-react/src/features/geogebra/canvasExport";

const originalGlobals = {
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  MutationObserver: globalThis.MutationObserver,
  ResizeObserver: globalThis.ResizeObserver,
  window: globalThis.window,
};

afterEach(() => {
  Object.assign(globalThis, originalGlobals);
});

describe("Wave 3A: GeoGebra dynamic locale & mount options", () => {
  test("normalizes locale strings to en or zh-CN with zh-CN default", () => {
    expect(normalizeGeoGebraLanguage("en")).toBe("en");
    expect(normalizeGeoGebraLanguage("en-US")).toBe("en");
    expect(normalizeGeoGebraLanguage("EN_GB")).toBe("en");
    expect(normalizeGeoGebraLanguage("zh-CN")).toBe("zh-CN");
    expect(normalizeGeoGebraLanguage("zh")).toBe("zh-CN");
    expect(normalizeGeoGebraLanguage("")).toBe("zh-CN");
    expect(normalizeGeoGebraLanguage(undefined)).toBe("zh-CN");
  });

  test("mountGeoGebra forwards normalized language to GGBApplet and App passes i18n.language", async () => {
    const capturedParams: Array<Record<string, unknown>> = [];

    class FakeElement {
      id = "";
      rel = "";
      href = "";
      name = "";
      content = "";
      async = false;
      src = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      parentElement: FakeElement | null = null;
      style: Record<string, string> = {};
      children: FakeElement[] = [];
      clientWidth = 900;
      clientHeight = 620;
      constructor(readonly tagName = "DIV") {}
      appendChild(child: FakeElement) {
        child.parentElement = this;
        this.children.push(child);
        return child;
      }
      remove() {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      }
      setAttribute() {}
      getBoundingClientRect() { return { width: this.clientWidth, height: this.clientHeight }; }
      querySelector() { return null; }
      querySelectorAll() { return []; }
      replaceChildren() { this.children.length = 0; }
    }

    const fakeDocument = {
      head: new FakeElement("HEAD"),
      getElementById(id: string) {
        return this.head.children.find((element) => element.id === id) ?? null;
      },
      createElement(tag: string) {
        return new FakeElement(tag.toUpperCase());
      },
    };

    class FakeGGBApplet {
      constructor(_version: number, params: Record<string, unknown>) {
        capturedParams.push(params);
      }
      setHTML5Codebase() {}
      inject() {}
      removeExistingApplet() {}
    }

    Object.assign(globalThis, {
      document: fakeDocument,
      HTMLElement: FakeElement,
      MutationObserver: undefined,
      ResizeObserver: undefined,
      window: {
        GGBApplet: FakeGGBApplet,
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });

    const hostEn = new FakeElement();
    const mountEnPromise = mountGeoGebra({
      container: hostEn as unknown as HTMLElement,
      assetBaseUrl: "/assets/",
      language: "en-US",
      onReady: () => {},
    });
    fakeDocument.head.children.find((el) => el.rel === "stylesheet")?.onload?.();
    const mountedEn = await mountEnPromise;
    expect(capturedParams[0]?.language).toBe("en");
    mountedEn.dispose();

    const hostZh = new FakeElement();
    const mountedZh = await mountGeoGebra({
      container: hostZh as unknown as HTMLElement,
      assetBaseUrl: "/assets/",
      language: "zh-CN",
      onReady: () => {},
    });
    expect(capturedParams[1]?.language).toBe("zh-CN");
    mountedZh.dispose();

    const appSource = readFileSync("src/renderer-react/src/App.tsx", "utf8");
    expect(appSource).toContain("language: i18n.language");
    expect(appSource).not.toContain('aria-label="GeoGebra 画板"');
    expect(appSource).not.toContain("正在加载 GeoGebra 画板");
    expect(appSource).not.toContain("GeoGebra 画板加载失败");
  });
});

describe("Wave 3A: container-scoped bilingual native error observer", () => {
  type FakeNode = {
    nodeType: number;
    tagName: string;
    className: string;
    role?: string;
    textContent: string;
    childNodes: FakeNode[];
    parent: FakeNode | null;
    matches: (selector: string) => boolean;
    closest: (selector: string) => FakeNode | null;
    getAttribute: (name: string) => string | null;
    querySelectorAll: (selector: string) => FakeNode[];
  };

  function makeFakeElement(
    tagName: string,
    opts: { className?: string; role?: string; textContent?: string; id?: string } = {},
  ): FakeNode {
    const classTokens = new Set((opts.className ?? "").split(/\s+/).filter(Boolean));
    const el: FakeNode = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      className: opts.className ?? "",
      role: opts.role,
      textContent: opts.textContent ?? "",
      childNodes: [],
      parent: null,
      matches(selector: string) {
        return selector.split(",").map((part) => part.trim()).some((part) => {
          if (part.startsWith(".")) return classTokens.has(part.slice(1));
          if (part.startsWith("#")) return opts.id === part.slice(1);
          if (part === '[role="alertdialog"]') return el.role === "alertdialog";
          return false;
        });
      },
      closest(selector: string) {
        let cursor: FakeNode | null = el;
        while (cursor) {
          if (cursor.matches(selector)) return cursor;
          cursor = cursor.parent;
        }
        return null;
      },
      getAttribute(name: string) {
        return name === "role" ? (el.role ?? null) : null;
      },
      querySelectorAll(selector: string) {
        const matched: FakeNode[] = [];
        const walk = (node: FakeNode) => {
          for (const child of node.childNodes) {
            if (child.nodeType === 1) {
              if (child.matches(selector)) matched.push(child);
              walk(child);
            }
          }
        };
        walk(el);
        return matched;
      },
    };
    return el;
  }

  test("matches both EN and ZH GeoGebra error dialogs without touching document.body.innerText or chat DOM", async () => {
    let bodyInnerTextReads = 0;
    const observedTargets: Array<{ target: unknown; options: MutationObserverInit }> = [];
    const containers: FakeNode[] = [];
    const frame = makeFakeElement("div", { className: "GeoGebraFrame" });
    const chatMessage = makeFakeElement("div", { id: "geochat-panel-host", textContent: "Syntax error: chat discussion" });
    containers.push(frame);

    const body = {
      get innerText() {
        bodyInnerTextReads += 1;
        throw new Error("document.body.innerText must NEVER be read!");
      },
    };

    const observerCallbacks: Array<(mutations: Array<{ addedNodes?: unknown[] }>) => void> = [];
    class FakeMutationObserver {
      constructor(callback: (mutations: Array<{ addedNodes?: unknown[] }>) => void) {
        observerCallbacks.push(callback);
      }
      observe(target: unknown, options: MutationObserverInit) {
        observedTargets.push({ target, options });
      }
      disconnect() {}
    }

    const fakeDocument = {
      documentElement: { tagName: "HTML" },
      body,
      querySelectorAll(selector: string) {
        return [...containers, chatMessage].filter((node) => node.matches(selector));
      },
    };

    Object.assign(globalThis, {
      document: fakeDocument,
      MutationObserver: FakeMutationObserver,
    });

    // Chat DOM text outside GeoGebra containers must be ignored
    expect(readNativeErrorMessages()).toEqual([]);
    expect(bodyInnerTextReads).toBe(0);

    // Chinese GeoGebra dialog
    const zhDialog = makeFakeElement("div", { className: "gwt-DialogBox", textContent: "未知命令：FooBar" });
    containers.push(zhDialog);
    expect(readNativeErrorMessages()).toEqual(["未知命令：FooBar"]);

    // Additional Chinese patterns: 语法错误 / 参数无效 / 循环定义 / 未定义
    zhDialog.textContent = "语法错误：缺少括号\n参数无效：半径必须大于 0\n循环定义：A\n未定义变量 x";
    expect(readNativeErrorMessages()).toEqual([
      "语法错误：缺少括号",
      "参数无效：半径必须大于 0",
      "循环定义：A",
      "未定义变量 x",
    ]);

    // English GeoGebra dialog
    containers.length = 1;
    const enDialog = makeFakeElement("div", { className: "gwt-PopupPanel", textContent: "Circular definition: A\nIllegal argument: Point B" });
    containers.push(enDialog);
    expect(readNativeErrorMessages()).toEqual(["Circular definition: A", "Illegal argument: Point B"]);

    // Verify evaluateCommand attaches container-scoped observer (never documentElement!) and captures newly added dialog
    containers.length = 1;
    const result = await evaluateCommand(
      {
        evalCommand: () => {
          const popup = makeFakeElement("div", { className: "gwt-DialogBox", textContent: "参数无效：圆半径不能为负" });
          containers.push(popup);
          for (const cb of observerCallbacks) cb([{ addedNodes: [popup] }]);
          return false;
        },
      } as GeoGebraApi,
      "Circle(A, -1)",
      { maxAttempts: 1 },
    );

    expect(result.success).toBe(false);
    expect(result.error).toBe("参数无效：圆半径不能为负");
    expect(bodyInnerTextReads).toBe(0);
    expect(observedTargets.some((entry) => entry.target === fakeDocument.documentElement)).toBe(false);
    const bodyObservation = observedTargets.find((entry) => entry.target === body);
    expect(bodyObservation?.options).toEqual({ childList: true });
  });
});

describe("Wave 3A: 3D perspective detection & view controls parity", () => {
  const xmlWithPerspectives = (views: Array<{ id: number; visible: boolean }>, extra = "") =>
    `<geogebra><gui><perspectives><perspective id="tmp"><views>${views
      .map((v) => `<view id="${v.id}" visible="${v.visible}"/>`)
      .join("")}</views></perspective></perspectives></gui>${extra}<construction/></geogebra>`;

  test("readActivePerspective prefers applet.getPerspective() then falls back to XML <perspectives> over stale page attributes", () => {
    Object.assign(globalThis, {
      document: {
        querySelector: (selector: string) =>
          selector.includes("ggw")
            ? { getAttribute: (name: string) => (name === "data-param-perspective" ? "G" : null) }
            : null,
      },
    });

    // 1. Direct applet.getPerspective() wins over stale data-param-perspective="G"
    expect(readActivePerspective({ getPerspective: () => "T" })).toEqual({
      perspective: "T",
      perspective_source: "applet",
    });

    // 2. XML <perspectives> fallback when getPerspective() is unavailable (pure 3D "T")
    expect(readActivePerspective({
      getXML: () => xmlWithPerspectives([{ id: 1, visible: false }, { id: 512, visible: true }]),
    })).toEqual({
      perspective: "T",
      perspective_source: "applet",
    });

    // 3. XML <perspectives> for split 2D+3D ("+T") -> "GT"
    expect(readActivePerspective({
      getXML: () => xmlWithPerspectives([{ id: 1, visible: true }, { id: 512, visible: true }]),
    })).toEqual({
      perspective: "GT",
      perspective_source: "applet",
    });

    // 4. XML <perspectives> for Algebra+Graphics ("+A") -> "AG"
    expect(readActivePerspective({
      getXML: () => xmlWithPerspectives([{ id: 1, visible: true }, { id: 2, visible: true }]),
    })).toEqual({
      perspective: "AG",
      perspective_source: "applet",
    });
  });

  test("readAxesVisible returns true when only one axis is visible (both options API and XML)", async () => {
    const axesWrites: Array<[number, boolean, boolean, boolean]> = [];
    const controller = new GeoGebraController();
    controller.setApi({
      getXML: () => "<geogebra><euclidianView><axis id=\"0\" show=\"true\"/><axis id=\"1\" show=\"false\"/></euclidianView><construction/></geogebra>",
      setXML: () => undefined,
      setAxesVisible: (view: number, x: boolean, y: boolean, z: boolean) => { axesWrites.push([view, x, y, z]); },
    } as GeoGebraApi);

    expect(controller.canvasControls.getSnapshot().axesVisible).toBe(true);
    expect(controller.canvasControls.getSnapshot().supportedActions).toContain("toggleAxes");
    await controller.canvasControls.performAction("toggleAxes");
    expect(axesWrites).toEqual([[1, false, false, false]]);
  });

  test("toggleGrid and toggleAxes target 3D view (512) in pure 3D perspective and both [1, 512] in split 2D+3D", async () => {
    let grid3D = false;
    let axes3D = true;
    const gridWrites: Array<[number, boolean]> = [];
    const axesWrites: Array<[number, boolean, boolean, boolean]> = [];

    const controller3D = new GeoGebraController();
    controller3D.setApi({
      getXML: () => xmlWithPerspectives(
        [{ id: 1, visible: false }, { id: 512, visible: true }],
        `<euclidianView3D><grid show="${grid3D}"/><axis id="0" show="${axes3D}"/><axis id="1" show="false"/><axis id="2" show="false"/></euclidianView3D>`,
      ),
      setXML: () => undefined,
      setGridVisible: (view: number, visible: boolean) => {
        gridWrites.push([view, visible]);
        if (view === 512) grid3D = visible;
      },
      setAxesVisible: (view: number, x: boolean, y: boolean, z: boolean) => {
        axesWrites.push([view, x, y, z]);
        if (view === 512) axes3D = x || y || z;
      },
    } as GeoGebraApi);

    expect(controller3D.canvasControls.getSnapshot()).toMatchObject({ gridVisible: false, axesVisible: true });
    await controller3D.canvasControls.performAction("toggleGrid");
    await controller3D.canvasControls.performAction("toggleAxes");
    expect(gridWrites).toEqual([[512, true]]);
    expect(axesWrites).toEqual([[512, false, false, false]]);
    expect(controller3D.canvasControls.getSnapshot()).toMatchObject({ gridVisible: true, axesVisible: false });

    // Split 2D + 3D perspective ("+T") targets both view 1 and view 512
    const splitGridWrites: Array<[number, boolean]> = [];
    const splitAxesWrites: Array<[number, boolean, boolean, boolean]> = [];
    const splitController = new GeoGebraController();
    splitController.setApi({
      getXML: () => xmlWithPerspectives([{ id: 1, visible: true }, { id: 512, visible: true }]),
      setXML: () => undefined,
      getGridVisible: () => true,
      getGraphicsOptions: () => ({ grid: true, axes: { x: { visible: false }, y: { visible: false }, z: { visible: false } } }),
      setGridVisible: (view: number, visible: boolean) => { splitGridWrites.push([view, visible]); },
      setAxesVisible: (view: number, x: boolean, y: boolean, z: boolean) => { splitAxesWrites.push([view, x, y, z]); },
    } as GeoGebraApi);

    await splitController.canvasControls.performAction("toggleGrid");
    await splitController.canvasControls.performAction("toggleAxes");
    expect(splitGridWrites).toEqual([[1, false], [512, false]]);
    expect(splitAxesWrites).toEqual([[1, true, true, false], [512, true, true, true]]);
  });

  test("performCanvasAction toggles Algebra, 3D, and Properties panes open and closed cleanly without resetting to G", async () => {
    const openViews = new Set<number>([1]);
    const calls: string[] = [];
    const controller = new GeoGebraController();
    controller.setApi({
      getXML: () => xmlWithPerspectives([
        { id: 1, visible: openViews.has(1) },
        { id: 2, visible: openViews.has(2) },
        { id: 512, visible: openViews.has(512) },
        { id: 4097, visible: openViews.has(4097) },
      ]),
      setXML: () => undefined,
      setPerspective: (code: string) => {
        calls.push(code);
        if (code === "+A") openViews.add(2);
        else if (code === "-A") openViews.delete(2);
        else if (code === "+T") openViews.add(512);
        else if (code === "-T") openViews.delete(512);
        else if (code === "+P") openViews.add(4097);
        else if (code === "-P") openViews.delete(4097);
      },
    } as GeoGebraApi);

    await controller.canvasControls.performAction("showAlgebra");
    expect(controller.canvasControls.getSnapshot().algebraVisible).toBe(true);
    await controller.canvasControls.performAction("show3D");
    expect(controller.canvasControls.getSnapshot().view3DVisible).toBe(true);
    await controller.canvasControls.performAction("showProperties");
    expect(controller.canvasControls.getSnapshot().propertiesVisible).toBe(true);

    // Toggle each pane closed independently
    await controller.canvasControls.performAction("showAlgebra");
    expect(controller.canvasControls.getSnapshot().algebraVisible).toBe(false);
    expect(controller.canvasControls.getSnapshot().view3DVisible).toBe(true);

    await controller.canvasControls.performAction("show3D");
    expect(controller.canvasControls.getSnapshot().view3DVisible).toBe(false);

    await controller.canvasControls.performAction("showProperties");
    expect(controller.canvasControls.getSnapshot().propertiesVisible).toBe(false);

    expect(calls).toEqual(["+A", "+T", "+P", "-A", "-T", "-P"]);
  });
});

describe("Wave 3A: dual-mode GeoGebraCanvasMenu, MUI DocumentPanel, and native file export", () => {
  test("GeoGebraCanvasMenu renders in both fusion and window modes without colliding or duplicating reset in window mode", () => {
    const runtime = {
      ready: true,
      canvasControls: {
        getSnapshot: () => UNAVAILABLE_GEOGEBRA_CONTROLS,
        subscribe: () => () => {},
        setToolMode: async () => {},
        performAction: async () => {},
      },
    } as unknown as GeoGebraRuntimePort;

    const fusionMarkup = renderToStaticMarkup(
      createElement(GeoGebraRuntimeProvider, { runtime, children: createElement(GeoGebraMenuBar, { onOpenDocuments: () => {}, isFusion: true }) }),
    );
    expect(fusionMarkup).toContain('data-geogebra-canvas-menu="true"');
    expect(fusionMarkup).toContain('data-canvas-menu-mode="fusion"');
    expect(fusionMarkup).toContain("right:18px");
    expect(fusionMarkup).toContain("bottom:12px");

    const windowMarkup = renderToStaticMarkup(
      createElement(GeoGebraRuntimeProvider, { runtime, children: createElement(GeoGebraMenuBar, { onOpenDocuments: () => {}, isFusion: false }) }),
    );
    expect(windowMarkup).toContain('data-geogebra-canvas-menu="true"');
    expect(windowMarkup).toContain('data-canvas-menu-mode="window"');
    expect(windowMarkup).toContain("right:112px");
    expect(windowMarkup).toContain("bottom:18px");

    const source = readFileSync("src/renderer-react/src/features/geogebra/GeoGebraCanvasMenu.tsx", "utf8");
    expect(source).not.toMatch(/mode === "fusion"\s*\?[^;]*:\s*null/);
    expect(source).toContain('isFusion={mode === "fusion"}');
  });

  test("GeoGebraDocumentPanel uses MUI Dialog with inline delete confirmation (zero window.confirm) and .ggb disk import", () => {
    const source = readFileSync("src/renderer-react/src/features/geogebra/GeoGebraDocumentPanel.tsx", "utf8");
    expect(source).not.toContain("window.confirm");
    expect(source).not.toContain("confirm(");
    expect(source).toContain("<Dialog");
    expect(source).toContain("<TextField");
    expect(source).toContain('accept=".ggb,application/vnd.geogebra.file"');
    expect(source).toContain("showOpenFilePicker");
    expect(source).toContain("controller.restoreDocumentBase64");
    expect(source).toContain("documents.importGgb");
  });

  test("saveCanvasExport prefers native showSaveFilePicker, handles cancellation, and falls back to deferred-revoke download", async () => {
    const writtenBlobs: Blob[] = [];
    let closed = false;
    let pickerOptions: SaveFilePickerOptions | undefined;

    const pickerResult = await saveCanvasExport(
      { base64: bytesToBase64(new Uint8Array([0x50, 0x4b, 0x03, 0x04])), mimeType: "application/vnd.geogebra.file", filename: "GeoChat.ggb" },
      {
        saveFilePicker: async (opts) => {
          pickerOptions = opts;
          return {
            createWritable: async () => ({
              write: async (data) => { if (data instanceof Blob) writtenBlobs.push(data); },
              close: async () => { closed = true; },
            }),
          };
        },
      },
    );
    expect(pickerResult).toEqual({ saved: true, method: "file-picker" });
    expect(closed).toBe(true);
    expect(pickerOptions?.suggestedName).toBe("GeoChat.ggb");
    expect([...new Uint8Array(await writtenBlobs[0]!.arrayBuffer())]).toEqual([0x50, 0x4b, 0x03, 0x04]);

    // User cancellation should not fall back or throw
    const cancelledResult = await saveCanvasExport(
      { base64: btoa("PNG"), mimeType: "image/png", filename: "GeoChat.png" },
      {
        saveFilePicker: async () => {
          const err = new Error("User aborted");
          err.name = "AbortError";
          throw err;
        },
      },
    );
    expect(cancelledResult).toEqual({ saved: false, method: "cancelled" });

    // Fallback to deferred-revoke download when showSaveFilePicker is unavailable
    const events: string[] = [];
    let deferred: (() => void) | undefined;
    const downloadPort: CanvasDownloadPort = {
      createUrl: () => { events.push("create"); return "blob:fallback"; },
      download: (url, name) => { events.push(`download:${url}:${name}`); },
      revokeUrl: (url) => { events.push(`revoke:${url}`); },
      defer: (fn) => { events.push("defer"); deferred = fn; },
    };
    const fallbackResult = await saveCanvasExport(
      { base64: btoa("PNG"), mimeType: "image/png", filename: "GeoChat.png" },
      { downloadPort },
    );
    expect(fallbackResult).toEqual({ saved: true, method: "download" });
    expect(events).toEqual(["create", "download:blob:fallback:GeoChat.png", "defer"]);
    deferred?.();
    expect(events.at(-1)).toBe("revoke:blob:fallback");
  });
});
