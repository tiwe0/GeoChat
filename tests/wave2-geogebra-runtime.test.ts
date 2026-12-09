import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  GEOGEBRA_COMMAND_REFERENCE,
  GEOGEBRA_SCRIPT_EXECUTION_RISK_TAG,
  findBlockedScriptExecutionCommands,
  isScriptExecutionRiskCommand,
  normalizeGeoGebraCommandSyntax,
  validateGeoGebraCommandRisk,
} from "@geochat-ai/app/geogebra-commands";
import {
  GeoGebraController,
  evaluateCommand,
  readSceneReport,
  type GeoGebraApi,
} from "@geochat-ai/geogebra-runtime";

function createFakeApi(overrides: Partial<GeoGebraApi> = {}): GeoGebraApi {
  return {
    getXML: () => "<geogebra><construction/></geogebra>",
    setXML: () => undefined,
    evalCommand: () => true,
    getAllObjectNames: () => ["A", "caption"],
    exists: (name: string) => name === "A" || name === "caption",
    getObjectType: (name: string) => (name === "caption" ? "text" : "point"),
    getVisible: () => true,
    getViewProperties: () =>
      JSON.stringify({ width: 600, height: 400, xMin: -6, yMin: -4, invXscale: 0.02, invYscale: 0.02 }),
    setFont: () => true,
    getStyleXML: () => '<element type="text"><font sizeM="1" style="0" serif="false"/></element>',
    ...overrides,
  };
}

describe("Wave 2A: @geochat-ai/geogebra-runtime & shared command guard", () => {
  test("GeoGebraController defaults emit Desktop tool names with zero geochat_* plugin leaks", async () => {
    const controller = new GeoGebraController();
    controller.setApi(createFakeApi());

    const execResult = (await controller.executeTool("executeGeoGebraCommands", {
      commands: ["A = (1, 2)"],
    })) as { visualCheckHint: string };
    expect(execResult.visualCheckHint).toContain("sceneReport");
    expect(execResult.visualCheckHint).toContain("getPNGBase64");
    expect(execResult.visualCheckHint).not.toContain("geochat_");

    const textResult = (await controller.executeTool("setTextStyle", {
      objects: ["caption"],
      fontSize: 16,
    })) as { visualCheckHint: string };
    expect(textResult.visualCheckHint).toContain("getPNGBase64");
    expect(textResult.visualCheckHint).not.toContain("geochat_");

    const sceneResult = (await controller.executeTool("sceneReport", {
      include: ["bbox"],
      objects: ["A"],
    })) as { objects: Array<{ bbox?: { reason?: string } }> };
    const bboxReason = sceneResult.objects[0]?.bbox?.reason ?? "";
    expect(bboxReason).toContain("checkLayout");
    expect(bboxReason).not.toContain("geochat_");

    const directReport = readSceneReport(createFakeApi(), { include: ["bbox"], objects: ["A"] });
    expect(directReport.objects[0]?.bbox?.reason).toContain("checkLayout");
    expect(directReport.objects[0]?.bbox?.reason).not.toContain("geochat_");
  });

  test("GeoGebraController formats plugin-specific tool hints when toolNameHints are injected", async () => {
    const controller = new GeoGebraController({
      toolNameHints: {
        sceneReport: "geochat_sceneReport",
        captureCanvas: "geochat_capture_canvas",
        checkLayout: "geochat_checkLayout",
      },
    });
    controller.setApi(createFakeApi());

    const execResult = (await controller.executeTool("executeGeoGebraCommands", {
      commands: ["A = (1, 2)"],
    })) as { visualCheckHint: string };
    expect(execResult.visualCheckHint).toContain("geochat_sceneReport");
    expect(execResult.visualCheckHint).toContain("geochat_capture_canvas");

    const textResult = (await controller.executeTool("setTextStyle", {
      objects: ["caption"],
      fontSize: 16,
    })) as { visualCheckHint: string };
    expect(textResult.visualCheckHint).toContain("geochat_capture_canvas");

    const sceneResult = (await controller.executeTool("sceneReport", {
      include: ["bbox"],
      objects: ["A"],
    })) as { objects: Array<{ bbox?: { reason?: string } }> };
    expect(sceneResult.objects[0]?.bbox?.reason).toContain("geochat_checkLayout");
  });

  test("validateGeoGebraCommandRisk blocks EN, ZH, bracket, and nested script-execution commands while allowing normal commands", () => {
    const riskyEntries = GEOGEBRA_COMMAND_REFERENCE.filter((entry) =>
      entry.tags.some((tag) => tag === GEOGEBRA_SCRIPT_EXECUTION_RISK_TAG)
    );
    expect(riskyEntries.length).toBeGreaterThanOrEqual(4);

    for (const entry of riskyEntries) {
      expect(isScriptExecutionRiskCommand(entry.command)).toBe(true);
      expect(isScriptExecutionRiskCommand(entry.command.toLowerCase())).toBe(true);
      if (entry.localizedName) {
        expect(isScriptExecutionRiskCommand(entry.localizedName)).toBe(true);
      }

      const forms = [
        `${entry.command}(A)`,
        `${entry.command} [ A ]`,
        `If(true, ${entry.command}\n (A), 0)`,
        ...(entry.localizedName ? [`${entry.localizedName}(A)`, `If(x > 0, ${entry.localizedName}[A], 0)`] : []),
      ];
      for (const command of forms) {
        expect(findBlockedScriptExecutionCommands([command]).length).toBeGreaterThan(0);
        expect(() => validateGeoGebraCommandRisk([command])).toThrow(/risk:script-execution/);
      }
    }

    expect(isScriptExecutionRiskCommand("Circle")).toBe(false);
    expect(isScriptExecutionRiskCommand("Sequence")).toBe(false);
    expect(isScriptExecutionRiskCommand("")).toBe(false);

    const safeCommands = [
      "A = (0, 0)",
      "c = Circle(A, 3)",
      "f(x) = If(x < 0, -x, x)",
      "L = Sequence((n, n^2), n, 1, 10)",
      'Text("Execute(A) and 运行更新脚本[A]", (0, 0))',
      'Text("escaped quote: \\" RunClickScript[A]", (0, 0))',
    ];
    expect(findBlockedScriptExecutionCommands(safeCommands)).toEqual([]);
    expect(() => validateGeoGebraCommandRisk(safeCommands)).not.toThrow();
    expect(() => validateGeoGebraCommandRisk(['Text("unterminated'])).toThrow(/unterminated quoted string/);

    // Verify browser-safe command normalization is exported from the same subpath
    expect(normalizeGeoGebraCommandSyntax("HideLabel(A)")).toEqual(["ShowLabel(A, false)"]);
  });

  test("command-executor fast native scripting path supports Chinese and Unicode object labels", async () => {
    const nativeCalls: Array<{ method: string; args: unknown[] }> = [];
    const evalCalls: string[] = [];
    const api = createFakeApi({
      setLabelVisible: (label: string, visible: boolean) => {
        nativeCalls.push({ method: "setLabelVisible", args: [label, visible] });
      },
      setCaption: (label: string, caption: string) => {
        nativeCalls.push({ method: "setCaption", args: [label, caption] });
      },
      evalCommand: (command: string) => {
        evalCalls.push(command);
        return true;
      },
    });

    const showZh = await evaluateCommand(api, "ShowLabel(点A, true)");
    expect(showZh.success).toBe(true);
    expect(showZh.method).toBe("setLabelVisible");
    expect(showZh.label).toBe("点A");

    const captionZh = await evaluateCommand(api, 'SetCaption(点A, "顶点")');
    expect(captionZh.success).toBe(true);
    expect(captionZh.method).toBe("setCaption");
    expect(captionZh.label).toBe("点A");

    const showUnicode = await evaluateCommand(api, "ShowLabel(α_1, false)");
    expect(showUnicode.success).toBe(true);
    expect(showUnicode.method).toBe("setLabelVisible");
    expect(showUnicode.label).toBe("α_1");

    const captionUnicode = await evaluateCommand(api, 'SetCaption(重心_1, "G")');
    expect(captionUnicode.success).toBe(true);
    expect(captionUnicode.method).toBe("setCaption");
    expect(captionUnicode.label).toBe("重心_1");

    expect(nativeCalls).toEqual([
      { method: "setLabelVisible", args: ["点A", true] },
      { method: "setCaption", args: ["点A", "顶点"] },
      { method: "setLabelVisible", args: ["α_1", false] },
      { method: "setCaption", args: ["重心_1", "G"] },
    ]);
    expect(evalCalls).toEqual([]);
  });

  test("extracted runtime and geogebra-commands subpath stay pure browser-safe and free of alias hijacks", () => {
    const commandsSubpath = readFileSync("packages/app/src/geogebra-commands.ts", "utf8");
    expect(commandsSubpath).not.toMatch(/from\s+["']effect["']/);
    expect(commandsSubpath).not.toMatch(/from\s+["']node:/);

    const runtimeDir = "packages/geogebra-runtime/src";
    for (const file of readdirSync(runtimeDir).filter((name) => name.endsWith(".ts"))) {
      const source = readFileSync(join(runtimeDir, file), "utf8");
      expect(source).not.toMatch(/from\s+["']react["']/);
      expect(source).not.toMatch(/from\s+["']effect["']/);
      expect(source).not.toMatch(/from\s+["']node:/);
      expect(source).not.toContain("@geochat-ai/app/functioncalls");
    }

    const dshBuild = readFileSync("plugins/deepseek-harness/scripts/build.mjs", "utf8");
    const dshTsconfig = readFileSync("plugins/deepseek-harness/tsconfig.json", "utf8");
    const dshClientTsconfig = readFileSync("plugins/deepseek-harness/tsconfig.client.json", "utf8");
    expect(dshBuild).not.toContain("@geochat-ai/app/functioncalls");
    expect(dshTsconfig).not.toContain("@geochat-ai/app/functioncalls");
    expect(dshClientTsconfig).not.toContain("@geochat-ai/app/functioncalls");
  });
});
