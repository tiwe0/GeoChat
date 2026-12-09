import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ThemeProvider } from "@mui/material/styles";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { createGeoChatAttachmentAdapter } from "../src/renderer-react/src/features/assistant-ui/attachmentAdapter";
import { ErrorToast, isCredentialOrApiKeyError } from "../src/renderer-react/src/components/ErrorToast";
import { handleProblemBankEscapeKey } from "../src/renderer-react/src/components/ProblemBankSidecar";
import { handleFusionPanelEscapeKey } from "../src/renderer-react/src/features/assistant-workspace/useAssistantFusionPanel";
import { GeoGebraController } from "../src/renderer-react/src/geogebra/controller";
import { mountGeoGebra, type GeoGebraApi } from "../src/renderer-react/src/geogebra/ggbdeploy-wrapper";
import { en } from "../src/renderer-react/src/i18n/locales/en";
import { zhCN } from "../src/renderer-react/src/i18n/locales/zh-CN";
import { copilotTheme } from "../src/renderer-react/src/theme";

const rendererRoot = join(import.meta.dir, "../src/renderer-react/src");
const readRenderer = (path: string) => readFileSync(join(rendererRoot, path), "utf8");

describe("Wave 1C: attachmentAdapter reservation cleanup on reset", () => {
  test("clearReservations() and reset() release duplicate, count, and total-size budgets", async () => {
    const adapter = createGeoChatAttachmentAdapter({
      duplicateFile: () => "duplicate",
      tooManyFiles: () => "too-many",
      totalTooLarge: "total-too-large",
    });

    const image = new File(["abc"], "diagram.png", { type: "image/png", lastModified: 100 });
    await adapter.add({ file: image });
    await expect(adapter.add({ file: image })).rejects.toThrow("duplicate");

    // Calling clearReservations releases the duplicate signature immediately.
    adapter.clearReservations();
    await expect(adapter.add({ file: image })).resolves.toBeDefined();

    // Fill remaining file-count slots (max 4).
    for (let i = 1; i < 4; i += 1) {
      await adapter.add({
        file: new File(["x"], `img-${i}.png`, { type: "image/png", lastModified: 200 + i }),
      });
    }
    await expect(
      adapter.add({ file: new File(["x"], "overflow.png", { type: "image/png", lastModified: 999 }) }),
    ).rejects.toThrow("too-many");

    // reset() clears all reservations so fresh attachments and aggregate size budget work again.
    adapter.reset();
    const bigFile = (name: string, size: number) => ({
      name,
      size,
      type: "image/png",
      lastModified: name.charCodeAt(0),
    }) as File;
    await adapter.add({ file: bigFile("a.png", 9 * 1024 * 1024) });
    await adapter.add({ file: bigFile("b.png", 9 * 1024 * 1024) });
    await expect(adapter.add({ file: bigFile("c.png", 5 * 1024 * 1024) })).rejects.toThrow("total-too-large");

    adapter.clearReservations();
    await expect(adapter.add({ file: bigFile("c.png", 5 * 1024 * 1024) })).resolves.toBeDefined();
  });

  test("workspace clears attachment reservations whenever the composer resets on new, delete, or switch", () => {
    const bridge = readRenderer("features/assistant-workspace/useAssistantRuntimeBridge.ts");
    const workspace = readRenderer("features/assistant-workspace/AssistantWorkspace.tsx");
    expect(bridge).toContain("attachmentAdapter.clearReservations()");
    expect(bridge).toContain("runtime.thread.composer.reset()");
    expect(workspace).toContain("resetComposer: resetAssistantComposer");
    expect(workspace.match(/resetAssistantComposer\(\)/g)?.length).toBeGreaterThanOrEqual(3);
  });
});

describe("Wave 1C: ggbdeploy-wrapper retry after rejection", () => {
  type AppletOnLoad = (api: GeoGebraApi) => void;

  class FakeStyle {
    [property: string]: unknown;
  }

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
    readonly style = new FakeStyle();
    readonly children: FakeElement[] = [];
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

  class FakeDocument {
    readonly head = new FakeElement("HEAD");
    getElementById(id: string) {
      return this.head.children.find((element) => element.id === id) ?? null;
    }
    createElement(tagName: string) {
      return new FakeElement(tagName.toUpperCase());
    }
  }

  class FakeApplet {
    constructor(readonly parameters: { appletOnLoad: AppletOnLoad }) {}
    inject() {}
    setHTML5Codebase() {}
    removeExistingApplet() {}
  }

  class FakeWindow {
    GGBApplet?: new (version: number, params: { appletOnLoad: AppletOnLoad }) => FakeApplet;
    requestAnimationFrame() { return 1; }
    cancelAnimationFrame() {}
    addEventListener() {}
    removeEventListener() {}
  }

  const originalGlobals = {
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    window: globalThis.window,
  };

  let fakeDocument: FakeDocument;
  let fakeWindow: FakeWindow;

  beforeAll(() => {
    fakeDocument = new FakeDocument();
    fakeWindow = new FakeWindow();
    Object.assign(globalThis, {
      document: fakeDocument,
      HTMLElement: FakeElement,
      MutationObserver: undefined,
      ResizeObserver: undefined,
      window: fakeWindow,
    });
  });

  beforeEach(() => {
    fakeDocument.head.children.length = 0;
    fakeWindow.GGBApplet = undefined;
  });

  afterAll(() => {
    Object.assign(globalThis, originalGlobals);
  });

  function createHost() {
    const stage = new FakeElement();
    const host = new FakeElement();
    stage.appendChild(host);
    return host as unknown as HTMLElement;
  }

  test("recovers and retries cleanly after stylesheet load failure", async () => {
    fakeWindow.GGBApplet = class extends FakeApplet {
      constructor(_version: number, params: { appletOnLoad: AppletOnLoad }) {
        super(params);
      }
    };

    const firstAttempt = mountGeoGebra({
      container: createHost(),
      assetBaseUrl: "/retry-css-assets/",
      onReady: () => undefined,
    });
    const failedLink = fakeDocument.head.children.find((el) => el.tagName === "LINK");
    expect(failedLink).toBeDefined();
    failedLink!.onerror?.();

    await expect(firstAttempt).rejects.toThrow("无法加载 GeoGebra 样式表");
    expect(fakeDocument.getElementById("__geogebra_runtime_stylesheet__")).toBeNull();

    // Retry with the exact same URL must create a new <link> and succeed.
    const secondAttempt = mountGeoGebra({
      container: createHost(),
      assetBaseUrl: "/retry-css-assets/",
      onReady: () => undefined,
    });
    const retriedLink = fakeDocument.head.children.find((el) => el.tagName === "LINK");
    expect(retriedLink).toBeDefined();
    expect(retriedLink).not.toBe(failedLink);
    retriedLink!.onload?.();

    const mounted = await secondAttempt;
    expect(mounted.applet).toBeDefined();
    mounted.dispose();
  });

  test("recovers and retries cleanly after deployggb.js load failure", async () => {
    const firstAttempt = mountGeoGebra({
      container: createHost(),
      assetBaseUrl: "/retry-script-assets/",
      onReady: () => undefined,
    });
    const link = fakeDocument.head.children.find((el) => el.tagName === "LINK");
    link!.onload?.();
    await Promise.resolve();
    await Promise.resolve();

    const failedScript = fakeDocument.head.children.find((el) => el.tagName === "SCRIPT");
    expect(failedScript).toBeDefined();
    failedScript!.onerror?.();

    await expect(firstAttempt).rejects.toThrow("无法加载 /retry-script-assets/deployggb.js");
    expect(fakeDocument.getElementById("__geogebra_deployggb_script__")).toBeNull();

    // Retry must append a fresh <script> and succeed once window.GGBApplet is exported.
    const secondAttempt = mountGeoGebra({
      container: createHost(),
      assetBaseUrl: "/retry-script-assets/",
      onReady: () => undefined,
    });
    await Promise.resolve();
    await Promise.resolve();

    const retriedScript = fakeDocument.head.children.find((el) => el.tagName === "SCRIPT");
    expect(retriedScript).toBeDefined();
    expect(retriedScript).not.toBe(failedScript);
    fakeWindow.GGBApplet = class extends FakeApplet {
      constructor(_version: number, params: { appletOnLoad: AppletOnLoad }) {
        super(params);
      }
    };
    retriedScript!.onload?.();

    const mounted = await secondAttempt;
    expect(mounted.applet).toBeDefined();
    mounted.dispose();
  });
});

describe("Wave 1C: Fusion error forwarding, Model Settings CTA, and restore pill", () => {
  test("detects API key and provider credential errors across English and Chinese messages", () => {
    expect(isCredentialOrApiKeyError("No API credential is configured; set one in Settings first.")).toBe(true);
    expect(isCredentialOrApiKeyError("401 Unauthorized: Incorrect API key provided")).toBe(true);
    expect(isCredentialOrApiKeyError("API 密钥无效，请检查后重试")).toBe(true);
    expect(isCredentialOrApiKeyError("未配置模型凭据")).toBe(true);
    expect(isCredentialOrApiKeyError("GeoGebra tool timed out before returning a result.")).toBe(false);
    expect(isCredentialOrApiKeyError(null)).toBe(false);
  });

  test("ErrorToast renders actionable Model Settings button only for credential errors", async () => {
    const i18n = i18next.createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: en } } });

    const withCta = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: copilotTheme },
        createElement(
          I18nextProvider,
          { i18n },
          createElement(ErrorToast, {
            message: "401 Unauthorized: Missing API key",
            onOpenModelSettings: () => undefined,
          }),
        ),
      ),
    );
    expect(withCta).toContain('data-error-toast-action="model-settings"');
    expect(withCta).toContain(en.common.openModelSettings);

    const withoutCta = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: copilotTheme },
        createElement(
          I18nextProvider,
          { i18n },
          createElement(ErrorToast, {
            message: "Network timeout",
            onOpenModelSettings: () => undefined,
          }),
        ),
      ),
    );
    expect(withoutCta).not.toContain('data-error-toast-action="model-settings"');
  });

  test("FusionModeSurface forwards error to FusionComposer, mounts ErrorToast, and shows bottom-center restore pill when hidden", () => {
    const surface = readRenderer("features/fusion-mode/FusionModeSurface.tsx");
    const controller = readRenderer("features/fusion-mode/useFusionModeController.ts");
    const workspace = readRenderer("features/assistant-workspace/AssistantWorkspace.tsx");

    expect(surface).toContain("error={props.error}");
    expect(surface).toContain("<ErrorToast message={props.error} onOpenModelSettings={props.onOpenModelSettings} />");
    expect(surface).toContain('data-fusion-composer-restore="true"');
    expect(surface).toContain("props.controller.summonComposer()");
    expect(surface).toContain('t("fusion.restoreComposer")');
    expect(controller).toContain("summonComposer");
    expect(workspace).toContain("onOpenModelSettings: openModelSettings");

    // Bilingual i18n parity for new keys.
    expect(en.fusion.restoreComposer).toBe("Ask GeoChat (⌘K)");
    expect(zhCN.fusion.restoreComposer).toBe("唤起对话 (⌘K)");
    expect(en.common.openModelSettings).toBe("Model settings");
    expect(zhCN.common.openModelSettings).toBe("模型设置");
  });
});

describe("Wave 1C: Escape coordination, non-modal panels, and tour restart", () => {
  test("useAssistantFusionPanel uses bubble phase with defaultPrevented check and never hijacks ProblemBankSidecar Escape", () => {
    const fusionPanel = readRenderer("features/assistant-workspace/useAssistantFusionPanel.ts");
    const sidecar = readRenderer("components/ProblemBankSidecar.tsx");
    const card = readRenderer("features/fusion-mode/FusionViewportCard.tsx");
    const controller = readRenderer("features/fusion-mode/useFusionModeController.ts");

    expect(fusionPanel).not.toContain("capture: true");
    expect(fusionPanel).not.toContain("stopImmediatePropagation()");
    expect(fusionPanel).toContain("event.defaultPrevented");
    expect(card).not.toContain("FocusTrap");
    expect(card).toContain("event.defaultPrevented");
    expect(sidecar).toContain("escapeHandlerRef");
    expect(sidecar).toContain("if (event.key !== \"Escape\" || event.defaultPrevented) return;");
    expect(controller).toContain('[data-fusion-panel]:not([inert])');
  });

  test("real Escape handlers step back Detail -> Results -> Catalog -> Close before fusion panel closes and respect open menus", () => {
    const target = new EventTarget();
    let hasSelectedBank = true;
    let hasSelectedProblem = true;
    let popupMenuOpen = false;
    let sidecarCloses = 0;
    let fusionPanelCloses = 0;

    // 1. ProblemBankSidecar bubble listener invoking the real exported handler.
    target.addEventListener("keydown", (event) => {
      handleProblemBankEscapeKey(event as unknown as KeyboardEvent, {
        hasSelectedBank,
        hasSelectedProblem,
        hasOpenPopupMenu: () => popupMenuOpen,
        closeProblem: () => {
          hasSelectedProblem = false;
        },
        closeBank: () => {
          hasSelectedBank = false;
          hasSelectedProblem = false;
        },
        onClose: () => {
          sidecarCloses += 1;
        },
      });
    });

    // 2. useAssistantFusionPanel bubble listener invoking the real exported handler.
    target.addEventListener("keydown", (event) => {
      handleFusionPanelEscapeKey(event as unknown as KeyboardEvent, {
        hasOpenPopupMenu: () => popupMenuOpen,
        close: () => {
          fusionPanelCloses += 1;
        },
      });
    });

    const pressEscape = () => {
      const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
      target.dispatchEvent(event);
      return event;
    };

    // When a menu/listbox is open, neither handler consumes Escape.
    popupMenuOpen = true;
    const menuEvent = pressEscape();
    expect(menuEvent.defaultPrevented).toBe(false);
    expect(hasSelectedProblem).toBe(true);
    expect(hasSelectedBank).toBe(true);
    expect(sidecarCloses).toBe(0);
    expect(fusionPanelCloses).toBe(0);
    popupMenuOpen = false;

    // 1st Escape: Problem Detail -> Results (fusion panel must stay open).
    const first = pressEscape();
    expect(first.defaultPrevented).toBe(true);
    expect(hasSelectedProblem).toBe(false);
    expect(hasSelectedBank).toBe(true);
    expect(sidecarCloses).toBe(0);
    expect(fusionPanelCloses).toBe(0);

    // 2nd Escape: Results -> Catalog (fusion panel must stay open).
    const second = pressEscape();
    expect(second.defaultPrevented).toBe(true);
    expect(hasSelectedProblem).toBe(false);
    expect(hasSelectedBank).toBe(false);
    expect(sidecarCloses).toBe(0);
    expect(fusionPanelCloses).toBe(0);

    // 3rd Escape: Catalog -> Close sidecar (preventDefault stops duplicate fusion panel close).
    const third = pressEscape();
    expect(third.defaultPrevented).toBe(true);
    expect(sidecarCloses).toBe(1);
    expect(fusionPanelCloses).toBe(0);

    // Standalone fusion panel Escape (no sidecar mounted) closes the fusion panel directly.
    const standaloneTarget = new EventTarget();
    let standaloneClosed = 0;
    standaloneTarget.addEventListener("keydown", (event) => {
      handleFusionPanelEscapeKey(event as unknown as KeyboardEvent, {
        hasOpenPopupMenu: () => false,
        close: () => {
          standaloneClosed += 1;
        },
      });
    });
    const standaloneEvent = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
    standaloneTarget.dispatchEvent(standaloneEvent);
    expect(standaloneEvent.defaultPrevented).toBe(true);
    expect(standaloneClosed).toBe(1);
  });

  test("restartOnboardingTour closes active Fusion settings card before restarting the tour", () => {
    const workspace = readRenderer("features/assistant-workspace/AssistantWorkspace.tsx");
    const start = workspace.indexOf("function restartOnboardingTour()");
    expect(start).toBeGreaterThan(-1);
    const body = workspace.slice(start, workspace.indexOf("\n  }", start) + 4);
    expect(body).toContain("closeFusionPanel({ restoreFocus: false })");
    expect(body).toContain("onboarding.restart()");
  });
});

describe("Wave 1C: GeoGebra 3D resetCanvas and Window-mode confirmation", () => {
  function create3DFixture(initialPerspective: "T" | "G" = "T") {
    let perspective: string = initialPerspective;
    let objects = ["Cube1"];
    let view = { width: 1000, height: 600, xMin: 12, yMin: -8, invXscale: 0.1, invYscale: 0.2 };
    const calls: string[] = [];

    const api: GeoGebraApi = {
      getXML: () => JSON.stringify({ perspective, objects, view }),
      setXML: (xml: string) => {
        ({ perspective, objects, view } = JSON.parse(xml));
        calls.push("rollback");
      },
      reset: () => {
        objects = [];
        calls.push("reset");
      },
      setPerspective: (mode: string) => {
        perspective = mode;
        calls.push(`perspective:${mode}`);
      },
      getViewProperties: (id: number) => {
        expect(id).toBe(1);
        // Pure 3D perspective hides Graphics View 1 and returns zero dimensions.
        if (perspective === "T") return JSON.stringify({ width: 0, height: 0 });
        return JSON.stringify(view);
      },
      setCoordSystem: (...bounds: number[]) => {
        if (perspective === "T") return false;
        const [xMin, xMax, yMin, yMax] = bounds;
        view = {
          ...view,
          xMin,
          yMin,
          invXscale: (xMax - xMin) / view.width,
          invYscale: (yMax - yMin) / view.height,
        };
        calls.push("coordinates");
      },
    };

    const controller = new GeoGebraController();
    controller.setApi(api);
    return { controller, calls, getPerspective: () => perspective, getObjects: () => objects, getView: () => view };
  }

  test("restores 2D perspective G before reading/resetting bounds when starting from pure 3D perspective T", async () => {
    const f = create3DFixture("T");
    const result = await f.controller.executeTool("resetCanvas", {});
    expect(result).toMatchObject({ ok: true, reset: true });
    expect(f.getObjects()).toEqual([]);
    expect(f.getPerspective()).toBe("G");
    expect(f.calls).toEqual(["perspective:G", "reset", "coordinates"]);
    expect(f.getView()).toMatchObject({ xMin: -10, yMin: -6, invXscale: 0.02, invYscale: 0.02 });
  });

  test("resets 2D viewport bounds before switching back to an explicitly requested pure 3D perspective T", async () => {
    const f = create3DFixture("T");
    const result = await f.controller.executeTool("resetCanvas", { perspective: "T" });
    expect(result).toMatchObject({ ok: true, reset: true });
    expect(f.getObjects()).toEqual([]);
    expect(f.getPerspective()).toBe("T");
    expect(f.calls).toEqual(["perspective:G", "reset", "coordinates", "perspective:T"]);
    expect(f.getView()).toMatchObject({ xMin: -10, yMin: -6, invXscale: 0.02, invYscale: 0.02 });
  });

  test("Window-mode reset control in App.tsx uses an accessible confirmation Dialog and surfaces errors", () => {
    const app = readRenderer("App.tsx");
    expect(app).toContain("confirmResetOpen");
    expect(app).toContain("setConfirmResetOpen(true)");
    expect(app).toContain("<Dialog");
    expect(app).toContain('t("geogebra.resetTitle")');
    expect(app).toContain('t("geogebra.resetDescription")');
    expect(app).toContain('t("geogebra.confirmReset")');
    expect(app).toContain("setResetError(");
    expect(app).toContain('severity="error"');
    expect(app).not.toContain("window.confirm");
  });
});
