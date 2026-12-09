import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const modelSettings = readFileSync(
  new URL("../src/renderer-react/src/features/desktop/settings/ModelSettings.tsx", import.meta.url),
  "utf8"
);
const panel = readFileSync(
  new URL("../src/renderer-react/src/features/desktop/SettingsPanel.tsx", import.meta.url),
  "utf8"
);

describe("thinking settings in model module", () => {
  test("wires interactive thinking state into ModelSettings from SettingsPanel", () => {
    expect(panel).toContain("<ModelSettings");
    expect(panel).toContain("thinkingEnabled={props.thinkingEnabled}");
    expect(panel).toContain("thinkingSupported={props.thinkingSupported}");
    expect(panel).toContain("thinkingEffort={props.thinkingEffort}");
  });

  test("exposes interactive switch and effort controls directly in ModelSettings", () => {
    expect(modelSettings).toContain("settings.thinkingSectionTitle");
    expect(modelSettings).toContain("disabled={!thinkingSupported}");
    expect(modelSettings).toContain("<ToggleButtonGroup");
    expect(modelSettings).toContain('(["light", "standard", "extended"] as const)');
    expect(modelSettings).toContain("handleThinkingEnabledChange");
    expect(modelSettings).toContain("handleThinkingEffortChange");
  });
});
