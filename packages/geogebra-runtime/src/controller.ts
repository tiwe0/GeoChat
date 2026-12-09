import { DEFAULT_GEOGEBRA_TOOLBAR_VISIBLE, type GeoGebraApi } from "./ggbdeploy-wrapper";
import {
  canvasLabels,
  getAppletXml,
  readActivePerspective,
  readCanvasContext,
  readVisibleViewIdsFromXml,
  tryReadCanvasContext,
  type CanvasContext,
} from "./canvas-context";
import {
  normalizeGeoGebraCommandSyntax,
  normalizeGeoGebraFreeParameterCommands,
} from "@geochat-ai/app/geogebra-commands";
import { createStructuredLogger } from "@geochat-ai/app/structured-logger";
import { evaluateCommand, type CommandResult } from "./command-executor";
import { captureCanvasFrames } from "./canvas-frames";
import { readSceneReport } from "./canvas-scene";
import { measureCanvasLayout } from "./canvas-layout";
import {
  GeoGebraAnimationRuntime,
  type AnimationScheduler,
  type GeoGebraAnimationEasing,
  type GeoGebraAnimationMode,
} from "./animation-runtime";
import {
  UNAVAILABLE_GEOGEBRA_CONTROLS,
  type GeoGebraCanvasAction,
  type GeoGebraCanvasControls,
  type GeoGebraControlsSnapshot,
} from "./canvas-controls";
import {
  CanvasMutationStateUnknownError,
  CanvasTransactionCoordinator,
  type CanvasRecoveryState,
  type CanvasTransactionContext,
  type CanvasTransactionOptions,
} from "./canvas-transactions";

const logger = createStructuredLogger("geogebra.controller");

const COMMAND_DELAY_MS = 0;
const DOCUMENT_IO_TIMEOUT_MS = 15_000;
const DEFAULT_PIXELS_PER_UNIT = 50;

export type GeoGebraToolNameHints = {
  sceneReport?: string;
  captureCanvas?: string;
  checkLayout?: string;
};

export type GeoGebraControllerOptions = {
  animationScheduler?: AnimationScheduler;
  documentIoTimeoutMs?: number;
  toolNameHints?: GeoGebraToolNameHints;
};

const DEFAULT_TOOL_NAME_HINTS: Required<GeoGebraToolNameHints> = {
  sceneReport: "sceneReport",
  captureCanvas: "getPNGBase64",
  checkLayout: "checkLayout",
};

export class GeoGebraController {
  private api: GeoGebraApi | null = null;
  private appletEpoch = 0;
  private controlsSnapshot: GeoGebraControlsSnapshot = UNAVAILABLE_GEOGEBRA_CONTROLS;
  private readonly controlsListeners = new Set<() => void>();
  private clientListenerApi: GeoGebraApi | null = null;
  private clientListener: ((event: unknown) => void) | null = null;
  private readonly animations: GeoGebraAnimationRuntime;
  private readonly documentIoTimeoutMs: number;
  private readonly toolNameHints: Required<GeoGebraToolNameHints>;
  private readonly transactions = new CanvasTransactionCoordinator({
    epoch: () => this.appletEpoch,
    capture: () => (this.api ? getAppletXml(this.api) : undefined),
    restore: async (snapshot) => {
      if (!this.api || typeof this.api.setXML !== "function") return false;
      const raw = await Promise.resolve(this.call("setXML", snapshot));
      return raw !== false;
    },
  });

  constructor(options?: GeoGebraControllerOptions);
  constructor(
    animationScheduler?: AnimationScheduler,
    documentIoTimeoutMs?: number,
    options?: Pick<GeoGebraControllerOptions, "toolNameHints">,
  );
  constructor(
    schedulerOrOptions?: AnimationScheduler | GeoGebraControllerOptions,
    documentIoTimeoutMs = DOCUMENT_IO_TIMEOUT_MS,
    extraOptions?: Pick<GeoGebraControllerOptions, "toolNameHints">,
  ) {
    const isOptionsObject = isControllerOptions(schedulerOrOptions);
    const animationScheduler = isOptionsObject ? schedulerOrOptions.animationScheduler : schedulerOrOptions;
    this.documentIoTimeoutMs = isOptionsObject
      ? (schedulerOrOptions.documentIoTimeoutMs ?? DOCUMENT_IO_TIMEOUT_MS)
      : documentIoTimeoutMs;
    const hints = isOptionsObject ? schedulerOrOptions.toolNameHints : extraOptions?.toolNameHints;
    this.toolNameHints = {
      sceneReport: hints?.sceneReport?.trim() || DEFAULT_TOOL_NAME_HINTS.sceneReport,
      captureCanvas: hints?.captureCanvas?.trim() || DEFAULT_TOOL_NAME_HINTS.captureCanvas,
      checkLayout: hints?.checkLayout?.trim() || DEFAULT_TOOL_NAME_HINTS.checkLayout,
    };
    this.animations = new GeoGebraAnimationRuntime(
      (object, value) => this.call("setValue", object, value),
      animationScheduler,
    );
    this.transactions.subscribeRecovery(() => this.refreshCanvasControls());
  }

  readonly canvasControls: GeoGebraCanvasControls = Object.freeze({
    getSnapshot: () => this.controlsSnapshot,
    subscribe: (listener: () => void) => {
      this.controlsListeners.add(listener);
      return () => this.controlsListeners.delete(listener);
    },
    setToolMode: (mode: number) => this.setCanvasToolMode(mode),
    performAction: (action: GeoGebraCanvasAction) => this.performCanvasAction(action),
  });

  setApi(api: GeoGebraApi | null) {
    if (api !== this.api) {
      this.detachCanvasControlsListener();
      this.animations.dispose();
      this.appletEpoch += 1;
      this.api = api;
      if (api) this.transactions.clearRecoveryForAppletReplacement();
      this.attachCanvasControlsListener(api);
      this.refreshCanvasControls();
      return;
    }
    this.api = api;
    this.refreshCanvasControls();
  }
  get ready() {
    return Boolean(this.api);
  }
  get canvasRecoveryState(): CanvasRecoveryState | null {
    return this.transactions.recoveryState;
  }

  subscribeCanvasRecovery(listener: () => void) {
    return this.transactions.subscribeRecovery(listener);
  }

  retryCanvasRecovery() {
    return this.transactions.retryRecovery();
  }

  runCanvasTransaction<T>(
    options: CanvasTransactionOptions,
    work: (execute: (toolName: string, args: unknown) => Promise<unknown>) => T | PromiseLike<T>,
  ) {
    return this.transactions.run(options, (transaction) =>
      work((toolName, args) => transaction.wait(() => this.executeToolWithinTransaction(toolName, args, transaction))),
    );
  }

  private async setCanvasToolMode(mode: number) {
    if (!Number.isSafeInteger(mode) || mode < 0) {
      throw new Error("GeoGebra 工具模式必须是非负安全整数。");
    }
    this.assertCanvasControlsAvailable();
    if (!this.controlsSnapshot.supportsToolModes) {
      throw new Error("当前 GeoGebra applet 不提供工具模式切换 API。");
    }
    try {
      await this.transactions.run({ label: "controls:set-mode" }, async (transaction) => {
        const result = await transaction.wait(() => Promise.resolve(this.call("setMode", mode)));
        if (result === false) throw new Error("GeoGebra 拒绝了工具模式切换。");
      });
    } finally {
      this.refreshCanvasControls();
    }
  }

  private async performCanvasAction(action: GeoGebraCanvasAction) {
    this.assertCanvasControlsAvailable();
    if (!this.controlsSnapshot.supportedActions.includes(action)) {
      throw new Error(`当前 GeoGebra applet 不支持画布操作 ${action}。`);
    }
    try {
      await this.transactions.run({ label: `controls:${action}` }, async (transaction) => {
        switch (action) {
          case "undo":
          case "redo": {
            const result = await transaction.wait(() => Promise.resolve(this.call(action)));
            if (result === false) throw new Error(`GeoGebra 拒绝了${action === "undo" ? "撤销" : "重做"}操作。`);
            break;
          }
          case "toggleGrid": {
            const targetViews = resolveTargetGraphicsViews(this.api!);
            const current = readGridVisible(this.api!, targetViews);
            if (current === null) throw new Error("无法可靠读取 GeoGebra 网格状态。");
            for (const viewId of targetViews) {
              const result = await transaction.wait(() =>
                Promise.resolve(this.call("setGridVisible", viewId, !current)),
              );
              if (result === false) throw new Error("GeoGebra 拒绝了网格切换。");
            }
            break;
          }
          case "toggleAxes": {
            const targetViews = resolveTargetGraphicsViews(this.api!);
            const current = readAxesVisible(this.api!, targetViews);
            if (current === null) throw new Error("无法可靠读取 GeoGebra 坐标轴状态。");
            for (const viewId of targetViews) {
              const showZ = viewId === VIEW_3D_ID ? !current : false;
              const result = await transaction.wait(() =>
                Promise.resolve(this.call("setAxesVisible", viewId, !current, !current, showZ)),
              );
              if (result === false) throw new Error("GeoGebra 拒绝了坐标轴切换。");
            }
            break;
          }
          case "showAlgebra":
          case "show3D":
          case "showProperties":
          case "showGraphics": {
            const perspective = resolvePaneActionPerspective(this.api!, action);
            const result = await this.setPerspective(perspective, transaction);
            if (!result.success) throw new Error(result.error ?? "GeoGebra 拒绝了视图切换。");
            break;
          }
        }
      });
    } finally {
      this.refreshCanvasControls();
    }
  }

  private assertCanvasControlsAvailable() {
    if (!this.api) throw new Error("GeoGebra 画板尚未加载完成。");
    if (this.transactions.recoveryState) throw new Error("GeoGebra 画板正在等待恢复，暂时不能执行操作。");
  }

  async executeTool(toolName: string, args: unknown) {
    if (isCanvasMutationTool(toolName)) {
      try {
        return await this.runCanvasTransaction({ label: `tool:${toolName}` }, async (execute) => {
          const result = await execute(toolName, args);
          if (mutationResultFailed(result)) throw new CanvasToolResultError(result);
          return result;
        });
      } catch (error) {
        if (error instanceof CanvasToolResultError) return error.result;
        throw error;
      } finally {
        this.refreshCanvasControls();
      }
    }
    return this.executeToolWithinTransaction(toolName, args);
  }

  private async executeToolWithinTransaction(toolName: string, args: unknown, transaction?: CanvasTransactionContext) {
    const input = record(args);
    if (!this.api) throw new Error("GeoGebra 画板尚未加载完成。");
    switch (toolName) {
      case "executeGeoGebraCommands":
        return this.executeCommands(input, transaction);
      case "configureGeoGebraAnimation":
        return this.configureAnimation(input);
      case "controlGeoGebraAnimation":
        return this.controlAnimation(input);
      case "inspectGeoGebraObjects":
        return this.inspectObjects(input);
      case "resetCanvas":
        return this.resetCanvas(input, transaction);
      case "getCanvasContext":
        return { ok: true, ...readCanvasContext(this.api, input.includeXml === true) };
      case "sceneReport":
        return {
          ...readSceneReport(this.api, input, { toolNameHints: this.toolNameHints }),
          businessAnimations: this.animations.snapshots(),
        };
      case "checkLayout":
        return measureCanvasLayout(this.api, input, () => transaction?.assertCurrent());
      case "captureFrames":
        return captureCanvasFrames(
          input,
          (options) => this.getPngBase64(options),
          (ms) => waitForTransaction(transaction, () => wait(ms)),
        );
      case "setTextStyle":
        return this.setTextStyle(input);
      case "getPNGBase64":
        return this.getPngBase64(input);
      case "setPerspective":
        return this.setPerspective(requiredString(input.mode, "mode"), transaction);
      case "getValue": {
        const name = requiredString(input.name, "name");
        const value = Number(this.call("getValue", name));
        if (!Number.isFinite(value)) throw new Error(`GeoGebra 返回了非数字值：${name}。`);
        return { ok: true, name, value };
      }
      case "getValueString": {
        const name = requiredString(input.name, "name");
        return { ok: true, name, value: String(this.call("getValueString", name)) };
      }
      case "setValue": {
        const name = requiredString(input.name, "name");
        const value = requiredNumber(input.value, "value");
        this.animations.dispose();
        this.call("setValue", name, value);
        this.refreshVisuals();
        return { ok: true, name, value };
      }
      case "__restoreCanvasXml": {
        const xml = requiredString(input.xml, "xml");
        if (typeof this.api.setXML !== "function") throw new Error("当前 GeoGebra applet 不提供 XML 恢复 API。");
        this.animations.dispose();
        const raw = await waitForTransaction(transaction, () => Promise.resolve(this.call("setXML", xml)));
        if (raw === false) return { ok: false, error: "GeoGebra rejected the XML snapshot." };
        this.restoreShellChrome();
        this.refreshCanvasControls();
        return { ok: true };
      }
      case "exists": {
        const name = requiredString(input.name, "name");
        return { ok: true, name, exists: Boolean(this.call("exists", name)) };
      }
      case "getObjectType": {
        const name = requiredString(input.name, "name");
        return { ok: true, name, objectType: String(this.call("getObjectType", name)) };
      }
      default:
        throw new Error(`GeoChat 不支持工具 ${toolName}。`);
    }
  }

  /** The construction as GeoGebra currently holds it, for callers that need to restore it later. */
  getCanvasXml() {
    return this.api ? getAppletXml(this.api) : undefined;
  }

  async selectObjects(names: readonly string[]): Promise<boolean> {
    if (!this.api) return false;
    const valid = names
      .map((name) => name.trim())
      .filter((name) => isSafeGeoGebraObjectName(name))
      .filter((name) => {
        if (typeof this.api?.exists !== "function") return true;
        try {
          return Boolean(this.call("exists", name));
        } catch {
          return false;
        }
      });
    if (!valid.length) return false;
    if (typeof this.api.evalCommand !== "function") return false;
    try {
      const ok = this.call("evalCommand", `SelectObjects(${valid.join(", ")})`);
      this.refreshVisuals();
      return ok !== false;
    } catch (error) {
      logger.debug("select_objects_failed", "GEOGEBRA_SELECT_OBJECTS_FAILED", { error, names: valid });
      return false;
    }
  }

  private setTextStyle(input: Record<string, unknown>) {
    const names = requiredStringArray(input.objects, "objects", 32);
    const size = requiredNumber(input.fontSize, "fontSize");
    if (!names.length || names.length > 32 || size < 8 || size > 96)
      throw new Error("文字对象数量需为 1–32，字号需为 8–96。");
    if (typeof this.api!.setFont !== "function") throw new Error("当前 Applet 不支持对象字号设置。");
    for (const key of ["bold", "italic", "serif"]) {
      if (input[key] !== undefined && typeof input[key] !== "boolean") throw new Error(`${key} 必须是布尔值。`);
    }
    // Validate the whole batch before writing; setFont silently ignores non-text objects.
    for (const name of names) {
      if (!this.call("exists", name) || this.call("getObjectType", name) !== "text") {
        throw new Error(`${name} 不是已有文字对象；普通对象标签不支持此字号接口。`);
      }
    }
    const objects = names.map((name) => {
      if (
        this.call("setFont", name, size, input.bold === true, input.italic === true, input.serif === true) === false
      ) {
        throw new Error(`GeoGebra 拒绝了 ${name} 的字体设置。`);
      }
      return { name, styleXml: this.optionalCall("getStyleXML", name) ?? null };
    });
    this.refreshVisuals();
    return {
      ok: true,
      requested: {
        fontSize: size,
        bold: input.bold === true,
        italic: input.italic === true,
        serif: input.serif === true,
      },
      objects,
      visualCheckHint: `调用 ${this.toolNameHints.captureCanvas} 检查文字清晰度；字体 XML 是读回结果，不是渲染像素字号证明。`,
    };
  }

  async restoreCanvasXml(xml: string) {
    try {
      const result = await this.executeTool("__restoreCanvasXml", { xml });
      if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== true) {
        throw new Error("GeoGebra rejected the stored document snapshot.");
      }
    } finally {
      this.refreshCanvasControls();
    }
  }

  captureDocumentBase64(): Promise<string> {
    return this.transactions.run({ label: "document:capture", readOnly: true }, (transaction) =>
      transaction.wait(() => this.captureDocumentBase64Raw()),
    );
  }

  private captureDocumentBase64Raw(): Promise<string> {
    if (!this.api || typeof this.api.getBase64 !== "function") {
      throw new Error("当前 GeoGebra applet 不提供完整文档导出 API。");
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(
        () => finish(() => reject(new Error("GeoGebra document export timed out."))),
        this.documentIoTimeoutMs,
      );
      const finish = (complete: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        complete();
      };
      try {
        const returned = this.call("getBase64", (base64: unknown) => {
          if (typeof base64 !== "string" || !base64) {
            finish(() => reject(new Error("GeoGebra 返回了空文档。")));
            return;
          }
          finish(() => resolve(base64));
        });
        if (typeof returned === "string" && returned) finish(() => resolve(returned));
      } catch (error) {
        finish(() => reject(error));
      }
    });
  }

  async restoreDocumentBase64(base64: string): Promise<void> {
    try {
      await this.transactions.run(
        {
          label: "document:restore",
          supersedeKey: "document:restore",
          captureSnapshot: () => this.captureDocumentBase64Raw(),
          restoreSnapshot: (snapshot) => this.applyDocumentBase64(snapshot),
        },
        async (transaction) => {
          this.animations.dispose();
          await transaction.wait(() => this.applyDocumentBase64(base64));
          this.restoreShellChrome();
        },
      );
    } finally {
      this.refreshCanvasControls();
    }
  }

  private applyDocumentBase64(base64: string): Promise<void> {
    if (!this.api || typeof this.api.setBase64 !== "function") {
      throw new Error("当前 GeoGebra applet 不提供完整文档恢复 API。");
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let underlyingSettled = false;
      const timer = setTimeout(
        () =>
          finish(() =>
            reject(
              new CanvasMutationStateUnknownError(
                "GeoGebra document restore timed out while the applet may still be loading it.",
                () => underlyingSettled,
              ),
            ),
          ),
        this.documentIoTimeoutMs,
      );
      const finish = (complete: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        complete();
      };
      try {
        const returned = this.call("setBase64", base64, () => {
          underlyingSettled = true;
          finish(resolve);
        });
        if (returned === false) {
          underlyingSettled = true;
          finish(() => reject(new Error("GeoGebra rejected the stored document file.")));
        }
      } catch (error) {
        underlyingSettled = true;
        finish(() => reject(error));
      }
    });
  }

  private async executeCommands(input: Record<string, unknown>, transaction?: CanvasTransactionContext) {
    // Command batches and business-animation frames must never write the same
    // construction concurrently. A command transaction takes ownership of the
    // canvas and stops controller-owned timelines before its first mutation.
    this.animations.dispose();
    let commands = requiredCommands(input.commands);
    // Rewind to a known construction before running anything. The choice
    // preview uses this to replay one option from the same starting point
    // every time, instead of stacking each option on the last one's leftovers.
    if (
      typeof input.restoreBeforeXml === "string" &&
      input.restoreBeforeXml &&
      typeof this.api!.setXML === "function"
    ) {
      this.call("setXML", input.restoreBeforeXml);
    }
    const canvasBefore = tryReadCanvasContext(this.api!, false);
    const savedXml = getAppletXml(this.api!);
    let resetMeta: Record<string, unknown> | null = null;
    if (input.resetBefore === true) {
      resetMeta = await waitForTransaction(transaction, () => this.resetConstruction(canvasBefore, transaction));
    }
    if (input.normalizeFreeParameters === true) {
      // Replayed option commands redeclare names the construction already
      // holds; without this each replay collides with the objects it just
      // restored.
      commands = normalizeGeoGebraFreeParameterCommands(commands, {
        declaredNames: canvasBefore ? canvasLabels(canvasBefore) : [],
      });
    } else {
      // GeoGebra's runtime command syntax is the final execution boundary.
      // Normalize supported localized commands, syntax variants, and 0-255 RGB
      // values here so direct MCP calls, model tool calls, and macro output behave the
      // same way. In particular, SetColor expects channels in the 0-1 range;
      // passing the palette's 0-255 values directly turns every channel into 1
      // and silently renders the object white.
      commands = commands.flatMap(normalizeGeoGebraCommandSyntax);
    }

    let perspectiveResult: PerspectiveResult | null = null;
    if (typeof input.perspective === "string" && input.perspective.trim()) {
      const perspective = input.perspective.trim();
      perspectiveResult = await waitForTransaction(transaction, () => this.setPerspective(perspective, transaction));
    }

    const results: CommandResult[] = [];
    for (let index = 0; index < commands.length; index += 1) {
      const result = await waitForTransaction(transaction, () => evaluateCommand(this.api!, commands[index]!));
      results.push(result);
      if (!result.success) break;
      if (COMMAND_DELAY_MS > 0 && index < commands.length - 1) {
        await waitForTransaction(transaction, () => wait(COMMAND_DELAY_MS));
      }
    }

    const failedIndex = results.findIndex((result) => !result.success);
    let restoredAfterError = false;
    if (failedIndex >= 0 && input.restoreOnError === true && savedXml && typeof this.api!.setXML === "function") {
      this.call("setXML", savedXml);
      restoredAfterError = true;
    }
    const canvasAfter = tryReadCanvasContext(this.api!, false);
    this.refreshVisuals();
    const error =
      perspectiveResult && !perspectiveResult.success
        ? (perspectiveResult.error ?? "GeoGebra 视图切换失败。")
        : failedIndex >= 0
          ? (results[failedIndex]?.error ?? "GeoGebra 命令执行失败。")
          : null;
    return {
      ok: !error,
      results,
      canvasBefore,
      canvasAfter,
      canvasContext: canvasAfter,
      failedCommandIndex: failedIndex >= 0 ? failedIndex + 1 : null,
      failedCommand: failedIndex >= 0 ? (results[failedIndex]?.command ?? null) : null,
      lastCompletedCommand: [...results].reverse().find((result) => result.success)?.command ?? null,
      visualCheckHint: `构造或样式发生变化后，用 ${this.toolNameHints.sceneReport} 回读样式，再用 ${this.toolNameHints.captureCanvas} 看图；数值正确不代表排版合格。`,
      error,
      clientMeta: {
        source: "geogebra-applet",
        commandDelayMs: commands.length > 1 ? COMMAND_DELAY_MS : 0,
        restoreOnError: input.restoreOnError === true,
        restoredAfterError,
        restoredBefore: typeof input.restoreBeforeXml === "string" && Boolean(input.restoreBeforeXml),
        normalizeFreeParameters: input.normalizeFreeParameters === true,
        resetBefore: input.resetBefore === true,
        resetMeta,
        perspectiveResult,
      },
    };
  }

  private configureAnimation(input: Record<string, unknown>) {
    const object = requiredString(input.object, "object");
    if (!Boolean(this.call("exists", object))) throw new Error(`GeoGebra 对象 ${object} 不存在。`);
    const objectType = String(this.call("getObjectType", object));
    if (!new Set(["numeric", "angle"]).has(objectType.toLowerCase())) {
      throw new Error(`对象 ${object} 的类型为 ${objectType}，业务动画目前仅支持数值和角度对象。`);
    }
    // A parameter may already be running under GeoGebra's native animation
    // loop (for example after StartAnimation). Stop that public API loop before
    // the business timeline starts writing the same value, otherwise the two
    // schedulers race and the visible motion becomes jerky.
    if (typeof this.api?.setAnimating === "function") this.call("setAnimating", object, false);
    const snapshot = this.animations.configure(
      {
        object,
        from: requiredNumber(input.from, "from"),
        to: requiredNumber(input.to, "to"),
        durationMs: boundedNumber(input.durationMs ?? undefined, 20_000, 2_000, 120_000),
        mode: animationMode(input.mode),
        easing: animationEasing(input.easing),
      },
      input.autoplay !== false,
    );
    return { ok: true, animation: snapshot, clientMeta: { source: "geogebra-applet-setValue", xmlUsed: false } };
  }

  private controlAnimation(input: Record<string, unknown>) {
    const action = animationAction(input.action);
    const objects = requiredStringArray(input.objects, "objects", 16);
    const animations = this.animations.control(action, objects);
    return { ok: true, action, animations, clientMeta: { source: "geogebra-applet-setValue", xmlUsed: false } };
  }

  private inspectObjects(input: Record<string, unknown>) {
    const objects = requiredStringArray(input.objects, "objects", 20).map((name) => {
      const exists = Boolean(this.call("exists", name));
      if (!exists) return { name, exists };
      return compactRecord({
        name,
        exists,
        defined: this.optionalCall("isDefined", name),
        objectType: this.optionalCall("getObjectType", name),
        value: finiteNumber(this.optionalCall("getValue", name)),
        valueString: this.optionalCall("getValueString", name),
        commandString: this.optionalCall("getCommandString", name),
        x: finiteNumber(this.optionalCall("getXcoord", name)),
        y: finiteNumber(this.optionalCall("getYcoord", name)),
        z: finiteNumber(this.optionalCall("getZcoord", name)),
        visible: this.optionalCall("getVisible", name),
        animating: this.optionalCall("isAnimating", name),
        businessAnimation: this.animations.snapshot(name),
      });
    });
    return { ok: true, objects, clientMeta: { source: "geogebra-applet", xmlUsed: false } };
  }

  private async resetCanvas(input: Record<string, unknown>, transaction?: CanvasTransactionContext) {
    // Check before clearing: a reset must not succeed with a distorted viewport.
    if (typeof this.api!.setCoordSystem !== "function") throw new Error("当前 GeoGebra applet 不支持恢复坐标比例。");
    if (typeof this.api!.getViewProperties !== "function") throw new Error("GeoGebra API getViewProperties 不可用。");
    const canvasBefore = tryReadCanvasContext(this.api!, false);
    await this.ensurePrimaryGraphicsView(transaction);
    const resetMeta = await waitForTransaction(transaction, () => this.resetConstruction(canvasBefore, transaction));
    let perspectiveResult: PerspectiveResult | null = null;
    const requestedPerspective = typeof input.perspective === "string" ? input.perspective.trim() : "";
    if (requestedPerspective && perspectiveOmitsPrimary2D(requestedPerspective)) {
      await this.ensurePrimaryGraphicsView(transaction);
      await waitForTransaction(transaction, () => this.resetGraphicsView());
      perspectiveResult = await waitForTransaction(transaction, () =>
        this.setPerspective(requestedPerspective, transaction),
      );
    } else {
      if (requestedPerspective) {
        perspectiveResult = await waitForTransaction(transaction, () =>
          this.setPerspective(requestedPerspective, transaction),
        );
      } else {
        await this.ensurePrimaryGraphicsView(transaction);
      }
      await waitForTransaction(transaction, () => this.resetGraphicsView());
    }
    const canvasAfter = tryReadCanvasContext(this.api!, false);
    this.refreshVisuals();
    const error =
      perspectiveResult && !perspectiveResult.success ? (perspectiveResult.error ?? "GeoGebra 视图切换失败。") : null;
    return {
      ok: !error,
      reset: !error,
      method: resetMeta.method,
      deleted: resetMeta.deleted,
      failed: resetMeta.failed,
      canvasBefore,
      canvasAfter,
      canvasContext: canvasAfter,
      clientMeta: { source: "geogebra-applet", resetMeta, perspectiveResult },
      error,
    };
  }

  private async ensurePrimaryGraphicsView(transaction?: CanvasTransactionContext) {
    try {
      return this.readGraphicsView();
    } catch (initialError) {
      if (typeof this.api!.setPerspective !== "function") throw initialError;
      // A pure 3D perspective (e.g. "T") closes the primary 2D Graphics View 1,
      // making getViewProperties(1) report zero/invalid bounds. Restore "G"
      // before reading or resetting 2D bounds so reset works cleanly from 3D.
      const restored = await waitForTransaction(transaction, () => this.setPerspective("G", transaction));
      if (!restored.success) throw new Error(restored.error ?? "GeoGebra 视图切换失败。");
      return this.readGraphicsView();
    }
  }

  private readGraphicsView() {
    const raw = this.call("getViewProperties", 1);
    const view = record(typeof raw === "string" ? JSON.parse(raw) : raw);
    if (
      typeof view.width !== "number" ||
      !Number.isFinite(view.width) ||
      view.width <= 0 ||
      typeof view.height !== "number" ||
      !Number.isFinite(view.height) ||
      view.height <= 0
    ) {
      throw new Error("无法读取 GeoGebra 画板尺寸，不能恢复坐标比例。");
    }
    return {
      width: view.width,
      height: view.height,
      xMin: view.xMin,
      yMin: view.yMin,
      invXscale: view.invXscale,
      invYscale: view.invYscale,
    };
  }

  private resetGraphicsView() {
    // Re-read after reset/perspective changes; the primary 2D view may have resized.
    const { width, height } = this.readGraphicsView();
    const halfX = width / (2 * DEFAULT_PIXELS_PER_UNIT);
    const halfY = height / (2 * DEFAULT_PIXELS_PER_UNIT);
    // Four arguments target the primary 2D view. A fifth would select the 3D overload.
    if (this.call("setCoordSystem", -halfX, halfX, -halfY, halfY) === false) {
      throw new Error("GeoGebra 拒绝了坐标比例重置。");
    }
    const actual = this.readGraphicsView();
    const expectedScale = 1 / DEFAULT_PIXELS_PER_UNIT;
    const matches = (value: unknown, expected: number) =>
      typeof value === "number" &&
      Number.isFinite(value) &&
      Math.abs(value - expected) <= 1e-8 * Math.max(1, Math.abs(expected));
    if (
      !matches(actual.invXscale, expectedScale) ||
      !matches(actual.invYscale, expectedScale) ||
      !matches(actual.xMin, (-actual.width * expectedScale) / 2) ||
      !matches(actual.yMin, (-actual.height * expectedScale) / 2)
    ) {
      throw new Error("GeoGebra 未能恢复原点居中、1:1 的坐标比例。");
    }
  }

  private async resetConstruction(canvasBefore: CanvasContext | undefined, transaction?: CanvasTransactionContext) {
    this.animations.dispose();
    const labels = canvasBefore ? canvasLabels(canvasBefore) : [];
    let deleted = 0;
    let failed = 0;
    for (const label of [...labels].reverse()) {
      if (typeof this.api!.deleteObject !== "function") {
        failed += 1;
        continue;
      }
      try {
        this.call("deleteObject", label);
        deleted += 1;
      } catch (caughtError) {
        logger.warn("object_delete_failed", "GEOGEBRA_OBJECT_DELETE_FAILED", {
          error: caughtError,
          objectLabel: label,
        });
        failed += 1;
      }
    }
    if (typeof this.api!.reset === "function") {
      this.call("reset");
      await waitForTransaction(transaction, () => wait(50));
      this.restoreShellChrome();
      return { method: labels.length ? "delete-objects-reset" : "reset", deleted, failed };
    }
    if (labels.length && failed === 0) {
      await waitForTransaction(transaction, () => wait(50));
      return { method: "delete-objects", deleted, failed };
    }
    throw new Error("当前 GeoGebra applet 不支持安全重置画布。");
  }

  private async getPngBase64(input: Record<string, unknown>) {
    if (typeof this.api!.getPNGBase64 !== "function") throw new Error("当前 GeoGebra 资源不提供 getPNGBase64。");
    const exportScale = boundedNumber(input.exportScale, 1, 0.25, 4);
    const transparent = typeof input.transparent === "boolean" ? input.transparent : true;
    const dpi = input.dpi === undefined ? undefined : boundedNumber(input.dpi, 96, 1, 600);
    // The public GeoGebra Apps API accepts exactly three arguments. Passing a
    // fourth flag happens to work in some builds, but crashes the bundled
    // HTML5 applet's Java bridge with an internal index error.
    const raw = await Promise.resolve(this.call("getPNGBase64", exportScale, transparent, dpi));
    const value = String(raw ?? "");
    const base64 = value.includes(",") ? (value.split(",").pop() ?? "") : value;
    if (!base64) throw new Error("GeoGebra 返回了空 PNG。");
    return {
      ok: true,
      base64,
      mediaType: "image/png" as const,
      exportScale,
      transparent,
      ...(dpi === undefined ? {} : { dpi }),
      byteEstimate: Math.floor((base64.length * 3) / 4),
      clientMeta: { source: "geogebra-applet", ready: true },
    };
  }

  private async setPerspective(mode: string, transaction?: CanvasTransactionContext): Promise<PerspectiveResult> {
    if (typeof this.api!.setPerspective !== "function") {
      return {
        ok: false,
        success: false,
        requestedMode: mode,
        mode,
        method: "setPerspective",
        error: "当前 GeoGebra applet 不提供视图切换 API。",
      };
    }
    try {
      const raw = await waitForTransaction(transaction, () => Promise.resolve(this.call("setPerspective", mode)));
      if (raw === false)
        return {
          ok: false,
          success: false,
          requestedMode: mode,
          mode,
          method: "setPerspective",
          error: "GeoGebra 拒绝了视图切换。",
        };
      this.restoreShellChrome();
      this.refreshCanvasControls();
      return { ok: true, success: true, requestedMode: mode, mode, method: "setPerspective" };
    } catch (error) {
      logger.warn("perspective_change_failed", "GEOGEBRA_PERSPECTIVE_CHANGE_FAILED", { error, perspective: mode });
      return {
        ok: false,
        success: false,
        requestedMode: mode,
        mode,
        method: "setPerspective",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private call(name: string, ...args: unknown[]) {
    const fn = this.api?.[name];
    if (typeof fn !== "function") throw new Error(`GeoGebra API ${name} 不可用。`);
    return Reflect.apply(fn, this.api, args);
  }

  private optionalCall(name: string, ...args: unknown[]) {
    const fn = this.api?.[name];
    if (typeof fn !== "function") return undefined;
    try {
      return Reflect.apply(fn, this.api, args);
    } catch (error) {
      logger.debug("optional_api_failed", "GEOGEBRA_OPTIONAL_API_FAILED", { error, api: name });
      return undefined;
    }
  }

  private restoreShellChrome() {
    if (typeof this.api?.showMenuBar === "function") {
      const menuResult = this.call("showMenuBar", false);
      if (menuResult === false) throw new Error("GeoGebra 拒绝隐藏原生菜单栏。");
    }
    if (typeof this.api?.showToolBar === "function") {
      const toolbarResult = this.call("showToolBar", DEFAULT_GEOGEBRA_TOOLBAR_VISIBLE);
      if (toolbarResult === false) throw new Error("GeoGebra 拒绝隐藏原生工具栏。");
    }
  }

  private attachCanvasControlsListener(api: GeoGebraApi | null) {
    if (!api || typeof api.registerClientListener !== "function" || typeof api.unregisterClientListener !== "function")
      return;
    const listener = (event: unknown) => {
      if (this.api !== api) return;
      if (!isCanvasControlsClientEvent(event)) return;
      this.refreshCanvasControls();
    };
    try {
      Reflect.apply(api.registerClientListener, api, [listener]);
      this.clientListenerApi = api;
      this.clientListener = listener;
    } catch (error) {
      logger.debug("controls_listener_registration_failed", "GEOGEBRA_CONTROLS_LISTENER_UNAVAILABLE", { error });
    }
  }

  private detachCanvasControlsListener() {
    const api = this.clientListenerApi;
    const listener = this.clientListener;
    this.clientListenerApi = null;
    this.clientListener = null;
    if (!api || !listener || typeof api.unregisterClientListener !== "function") return;
    try {
      Reflect.apply(api.unregisterClientListener, api, [listener]);
    } catch (error) {
      logger.debug("controls_listener_cleanup_failed", "GEOGEBRA_CONTROLS_LISTENER_CLEANUP_FAILED", { error });
    }
  }

  private refreshCanvasControls() {
    const next = buildCanvasControlsSnapshot(this.api, Boolean(this.transactions.recoveryState));
    if (sameControlsSnapshot(this.controlsSnapshot, next)) return;
    this.controlsSnapshot = next;
    for (const listener of this.controlsListeners) {
      try {
        listener();
      } catch (error) {
        logger.warn("controls_subscriber_failed", "GEOGEBRA_CONTROLS_SUBSCRIBER_FAILED", { error });
      }
    }
  }

  private refreshVisuals() {
    const refreshViews = this.api?.refreshViews;
    if (typeof refreshViews === "function") {
      try {
        refreshViews.call(this.api);
      } catch (caughtError) {
        logger.debug("refresh_views_failed", "GEOGEBRA_REFRESH_FAILED", {
          error: caughtError,
        }); /* rendering is best effort */
      }
    }
    const recalculateEnvironments = this.api?.recalculateEnvironments;
    if (typeof recalculateEnvironments === "function") {
      try {
        recalculateEnvironments.call(this.api);
      } catch (caughtError) {
        logger.debug("recalculate_environments_failed", "GEOGEBRA_RECALCULATE_FAILED", {
          error: caughtError,
        }); /* optional API */
      }
    }
  }
}

const VIEW_2D_ID = 1;
const VIEW_ALGEBRA_ID = 2;
const VIEW_3D_ID = 512;
const VIEW_PROPERTIES_ID = 4097;

type PaneVisibility = {
  graphics2DVisible: boolean | null;
  algebraVisible: boolean | null;
  view3DVisible: boolean | null;
  propertiesVisible: boolean | null;
};

const UNKNOWN_PANE_VISIBILITY: PaneVisibility = {
  graphics2DVisible: null,
  algebraVisible: null,
  view3DVisible: null,
  propertiesVisible: null,
};

function buildCanvasControlsSnapshot(api: GeoGebraApi | null, blocked: boolean): GeoGebraControlsSnapshot {
  if (!api) return blocked ? { ...UNAVAILABLE_GEOGEBRA_CONTROLS, blocked: true } : UNAVAILABLE_GEOGEBRA_CONTROLS;
  const canTransact = typeof api.getXML === "function" && typeof api.setXML === "function";
  const supportsToolModes = canTransact && typeof api.getMode === "function" && typeof api.setMode === "function";
  const supportsGridToggle = canTransact && typeof api.setGridVisible === "function";
  const supportsAxesToggle = canTransact && typeof api.setAxesVisible === "function";
  const supportsPerspective = canTransact && typeof api.setPerspective === "function";
  // State reads may fall back to getXML. Do not touch the construction for
  // runtimes that cannot expose the corresponding interactive control anyway.
  const targetViews = supportsGridToggle || supportsAxesToggle ? resolveTargetGraphicsViews(api) : [VIEW_2D_ID];
  const gridVisible = supportsGridToggle ? readGridVisible(api, targetViews) : null;
  const axesVisible = supportsAxesToggle ? readAxesVisible(api, targetViews) : null;
  const panes = supportsPerspective ? readPaneVisibility(api) : UNKNOWN_PANE_VISIBILITY;
  const supportedActions: GeoGebraCanvasAction[] = [];
  if (canTransact && typeof api.undo === "function") supportedActions.push("undo");
  if (canTransact && typeof api.redo === "function") supportedActions.push("redo");
  if (supportsGridToggle && gridVisible !== null) supportedActions.push("toggleGrid");
  if (supportsAxesToggle && axesVisible !== null) supportedActions.push("toggleAxes");
  if (supportsPerspective) {
    supportedActions.push("showAlgebra", "show3D", "showProperties", "showGraphics");
  }
  return {
    ready: true,
    blocked,
    mode: supportsToolModes ? readToolMode(api) : null,
    gridVisible,
    axesVisible,
    algebraVisible: panes.algebraVisible,
    view3DVisible: panes.view3DVisible,
    propertiesVisible: panes.propertiesVisible,
    supportsToolModes,
    supportedActions: Object.freeze(supportedActions),
  };
}

function readToolMode(api: GeoGebraApi) {
  const value = safeApiCall(api, "getMode");
  const mode =
    typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  return Number.isSafeInteger(mode) && mode >= 0 ? mode : null;
}

function resolveTargetGraphicsViews(api: GeoGebraApi): number[] {
  const xml = safeApiCall(api, "getXML");
  const visibleIds = typeof xml === "string" ? readVisibleViewIdsFromXml(xml) : null;
  if (visibleIds && visibleIds.size > 0) {
    const views: number[] = [];
    if (visibleIds.has(VIEW_2D_ID)) views.push(VIEW_2D_ID);
    if (visibleIds.has(VIEW_3D_ID)) views.push(VIEW_3D_ID);
    if (views.length > 0) return views;
  }
  const { perspective } = readActivePerspective(api, typeof xml === "string" ? xml : undefined);
  if (perspective) {
    const upper = perspective.trim().toUpperCase();
    if (upper === "5" || upper === "3D" || upper === "G3D" || upper === "T") return [VIEW_3D_ID];
    if (!NON_LAYOUT_PERSPECTIVES.has(upper)) {
      const views: number[] = [];
      if (!perspectiveOmitsPrimary2D(perspective)) views.push(VIEW_2D_ID);
      if (upper.includes("T")) views.push(VIEW_3D_ID);
      if (views.length > 0) return views;
    }
  }
  return [VIEW_2D_ID];
}

const NON_LAYOUT_PERSPECTIVES = new Set(["GEO", "CAS", "PROBABILITY", "SCIENTIFIC"]);

function readPaneVisibility(api: GeoGebraApi): PaneVisibility {
  const xml = safeApiCall(api, "getXML");
  const visibleIds = typeof xml === "string" ? readVisibleViewIdsFromXml(xml) : null;
  if (visibleIds && visibleIds.size > 0) {
    return {
      graphics2DVisible: visibleIds.has(VIEW_2D_ID),
      algebraVisible: visibleIds.has(VIEW_ALGEBRA_ID),
      view3DVisible: visibleIds.has(VIEW_3D_ID),
      propertiesVisible: visibleIds.has(VIEW_PROPERTIES_ID),
    };
  }
  const { perspective, perspective_source } = readActivePerspective(api, typeof xml === "string" ? xml : undefined);
  if (perspective && perspective_source === "applet") {
    const upper = perspective.toUpperCase();
    if (NON_LAYOUT_PERSPECTIVES.has(upper)) {
      return {
        graphics2DVisible: upper === "GEO",
        algebraVisible: false,
        view3DVisible: false,
        propertiesVisible: false,
      };
    }
    return {
      graphics2DVisible: upper.includes("G"),
      algebraVisible: upper.includes("A"),
      view3DVisible: upper.includes("T") || upper === "5",
      propertiesVisible: upper.includes("P"),
    };
  }
  return UNKNOWN_PANE_VISIBILITY;
}

function resolvePaneActionPerspective(
  api: GeoGebraApi,
  action: "showAlgebra" | "show3D" | "showProperties" | "showGraphics",
): string {
  if (action === "showGraphics") return "G";
  const panes = readPaneVisibility(api);
  if (action === "showAlgebra") return panes.algebraVisible === true ? "-A" : "+A";
  if (action === "showProperties") return panes.propertiesVisible === true ? "-P" : "+P";
  if (panes.view3DVisible === true) {
    return panes.graphics2DVisible === true ? "-T" : "G";
  }
  return "+T";
}

function readGridVisible(api: GeoGebraApi, targetViews = resolveTargetGraphicsViews(api)): boolean | null {
  const values: boolean[] = [];
  for (const viewId of targetViews) {
    const visible = readGridVisibleForView(api, viewId);
    if (visible !== null) values.push(visible);
  }
  return values.length > 0 ? values.some(Boolean) : null;
}

function readGridVisibleForView(api: GeoGebraApi, viewId: number): boolean | null {
  const direct = safeApiCall(api, "getGridVisible", viewId);
  if (typeof direct === "boolean") return direct;
  const options = readGraphicsOptions(api, viewId);
  if (typeof options?.grid === "boolean") return options.grid;
  return readEuclidianSetting(api, "grid", viewId);
}

function readAxesVisible(api: GeoGebraApi, targetViews = resolveTargetGraphicsViews(api)): boolean | null {
  const values: boolean[] = [];
  for (const viewId of targetViews) {
    const visible = readAxesVisibleForView(api, viewId);
    if (visible !== null) values.push(visible);
  }
  return values.length > 0 ? values.some(Boolean) : null;
}

function readAxesVisibleForView(api: GeoGebraApi, viewId: number): boolean | null {
  const options = readGraphicsOptions(api, viewId);
  const axes = options?.axes;
  if (axes && typeof axes === "object" && !Array.isArray(axes)) {
    const values = axes as Record<string, unknown>;
    const axisStates = [
      readAxisVisible(values.x),
      readAxisVisible(values.y),
      ...(viewId === VIEW_3D_ID ? [readAxisVisible(values.z)] : []),
    ].filter((state): state is boolean => state !== null);
    if (axisStates.length > 0) return axisStates.some(Boolean);
  }
  return readEuclidianAxes(api, viewId);
}

function safeApiCall(api: GeoGebraApi, name: string, ...args: unknown[]) {
  const fn = api[name];
  if (typeof fn !== "function") return undefined;
  try {
    return Reflect.apply(fn, api, args);
  } catch {
    return undefined;
  }
}

function readGraphicsOptions(api: GeoGebraApi, viewId = VIEW_2D_ID): Record<string, unknown> | null {
  const raw = safeApiCall(api, "getGraphicsOptions", viewId);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

function readAxisVisible(value: unknown): boolean | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const visible = (value as Record<string, unknown>).visible;
  return typeof visible === "boolean" ? visible : null;
}

function readEuclidianSetting(api: GeoGebraApi, setting: "grid", viewId = VIEW_2D_ID): boolean | null {
  const xml = safeApiCall(api, "getXML");
  if (typeof xml !== "string") return null;
  const viewTag = viewId === VIEW_3D_ID ? "euclidianView3D" : "euclidianView";
  const view = new RegExp(`<${viewTag}\\b[\\s\\S]*?<\\/${viewTag}>`, "i").exec(xml)?.[0];
  if (!view) return null;
  if (viewId === VIEW_3D_ID && setting === "grid") {
    const gridTag = /<grid\b[^>]*>/i.exec(view)?.[0];
    const gridShow = gridTag && /\bshow\s*=\s*["'](true|false)["']/i.exec(gridTag);
    if (gridShow) return gridShow[1]?.toLowerCase() === "true";
  }
  const settings = /<evSettings\b[^>]*>/i.exec(view)?.[0];
  if (!settings) return null;
  const match = new RegExp(`\\b${setting}\\s*=\\s*["'](true|false)["']`, "i").exec(settings);
  return match ? match[1]?.toLowerCase() === "true" : null;
}

function readEuclidianAxes(api: GeoGebraApi, viewId = VIEW_2D_ID): boolean | null {
  const xml = safeApiCall(api, "getXML");
  if (typeof xml !== "string") return null;
  const viewTag = viewId === VIEW_3D_ID ? "euclidianView3D" : "euclidianView";
  const view = new RegExp(`<${viewTag}\\b[\\s\\S]*?<\\/${viewTag}>`, "i").exec(xml)?.[0];
  if (!view) return null;
  const readAxis = (id: 0 | 1 | 2) => {
    const tag = new RegExp(`<axis\\b(?=[^>]*\\bid\\s*=\\s*["']${id}["'])[^>]*>`, "i").exec(view)?.[0];
    const match = tag && /\bshow\s*=\s*["'](true|false)["']/i.exec(tag);
    return match ? match[1]?.toLowerCase() === "true" : null;
  };
  const axisIds: Array<0 | 1 | 2> = viewId === VIEW_3D_ID ? [0, 1, 2] : [0, 1];
  const known = axisIds.map(readAxis).filter((state): state is boolean => state !== null);
  if (known.length > 0) return known.some(Boolean);
  const settings = /<evSettings\b[^>]*>/i.exec(view)?.[0];
  const fallback = settings && /\baxes\s*=\s*["'](true|false)["']/i.exec(settings);
  return fallback ? fallback[1]?.toLowerCase() === "true" : null;
}

function isCanvasControlsClientEvent(event: unknown) {
  const type = Array.isArray(event)
    ? event[0]
    : event && typeof event === "object"
      ? (event as { type?: unknown }).type
      : event;
  return type === "setMode" || type === "viewChanged" || type === "setCoordSystem" || type === "perspectiveChange";
}

function sameControlsSnapshot(left: GeoGebraControlsSnapshot, right: GeoGebraControlsSnapshot) {
  return (
    left.ready === right.ready &&
    left.blocked === right.blocked &&
    left.mode === right.mode &&
    left.gridVisible === right.gridVisible &&
    left.axesVisible === right.axesVisible &&
    left.algebraVisible === right.algebraVisible &&
    left.view3DVisible === right.view3DVisible &&
    left.propertiesVisible === right.propertiesVisible &&
    left.supportsToolModes === right.supportsToolModes &&
    left.supportedActions.length === right.supportedActions.length &&
    left.supportedActions.every((action, index) => action === right.supportedActions[index])
  );
}

type PerspectiveResult = {
  ok: boolean;
  success: boolean;
  requestedMode: string;
  mode: string;
  method: string;
  error?: string;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
function requiredCommands(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100)
    throw new Error("commands 必须包含 1 到 100 条命令。");
  return value.map((item, index) => requiredString(item, `commands[${index}]`));
}
function requiredString(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} 必须是非空字符串。`);
  return value.trim();
}
function requiredNumber(value: unknown, field: string) {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${field} 必须是有限数字。`);
  return value;
}
function boundedNumber(value: unknown, fallback: number, min: number, max: number) {
  const number = value === undefined ? fallback : requiredNumber(value, "number");
  return Math.min(max, Math.max(min, number));
}
function requiredStringArray(value: unknown, field: string, max: number) {
  if (!Array.isArray(value) || value.length < 1 || value.length > max)
    throw new Error(`${field} 必须包含 1 到 ${max} 个对象名。`);
  return [...new Set(value.map((item, index) => requiredString(item, `${field}[${index}]`)))];
}
function animationMode(value: unknown): GeoGebraAnimationMode {
  return value === "loop" || value === "ping_pong" || value === "continuous" ? value : "once";
}
function animationEasing(value: unknown): GeoGebraAnimationEasing {
  return value === "ease_in_out" ? value : "linear";
}
function animationAction(value: unknown) {
  if (value === "play" || value === "pause" || value === "stop" || value === "reset") return value;
  throw new Error("action 必须是 play、pause、stop 或 reset。");
}
function finiteNumber(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}
function compactRecord(value: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}
function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const CANVAS_MUTATION_TOOLS = new Set([
  "checkLayout",
  "setTextStyle",
  "executeGeoGebraCommands",
  "configureGeoGebraAnimation",
  "controlGeoGebraAnimation",
  "resetCanvas",
  "setPerspective",
  "setValue",
  "__restoreCanvasXml",
]);

function isCanvasMutationTool(toolName: string) {
  return CANVAS_MUTATION_TOOLS.has(toolName);
}

function mutationResultFailed(value: unknown) {
  const payload = record(value);
  return payload.ok === false || payload.success === false;
}

class CanvasToolResultError extends Error {
  constructor(readonly result: unknown) {
    super("Canvas mutation returned a failed result.");
    this.name = "CanvasToolResultError";
  }
}

function waitForTransaction<T>(transaction: CanvasTransactionContext | undefined, operation: () => T | PromiseLike<T>) {
  return transaction ? transaction.wait(operation) : Promise.resolve(operation());
}

function isControllerOptions(
  value: AnimationScheduler | GeoGebraControllerOptions | undefined,
): value is GeoGebraControllerOptions {
  return Boolean(value) && typeof value === "object" && !("requestFrame" in value);
}

const GEOGEBRA_OBJECT_NAME_PATTERN = /^\p{L}(?:[\p{L}\p{Nd}']|_(?:\{[\p{L}\p{Nd}_']+\}|[\p{L}\p{Nd}']))*$/u;

export function isSafeGeoGebraObjectName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && GEOGEBRA_OBJECT_NAME_PATTERN.test(trimmed);
}

const PRIMARY_2D_NAMED_PERSPECTIVES = new Set([
  "1",
  "2",
  "3",
  "G",
  "GEO",
  "GEOMETRY",
  "GRAPHING",
  "GRAPHINGCALCULATOR",
]);
const NON_PRIMARY_2D_NAMED_PERSPECTIVES = new Set(["4", "5", "6", "3D", "G3D", "CAS", "PROBABILITY", "SCIENTIFIC"]);

/**
 * Returns true when a non-relative GeoGebra perspective code does not include
 * Graphics View 1 (the primary 2D canvas), e.g. pure/compound 3D views (`T`,
 * `AT`, `ST`, `TP`, `3D`, `G3D`, `5`) or non-2D suites (`CAS`, `PROBABILITY`,
 * `SCIENTIFIC`, `4`, `6`, `C`, `S`).
 */
export function perspectiveOmitsPrimary2D(perspective: string): boolean {
  const trimmed = perspective.trim();
  if (!trimmed || trimmed.startsWith("+") || trimmed.startsWith("-")) return false;
  const tokens = trimmed
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
  if (!tokens.length) return false;
  for (const token of tokens) {
    if (PRIMARY_2D_NAMED_PERSPECTIVES.has(token)) return false;
    if (NON_PRIMARY_2D_NAMED_PERSPECTIVES.has(token)) continue;
    if (token.includes("G")) return false;
  }
  return true;
}
