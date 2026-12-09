import {
  GEOGEBRA_SCRIPT_EXECUTION_RISK_TAG,
  searchGeoGebraCommandReference,
  validateGeoGebraCommandRisk
} from "@geochat-ai/app/geogebra-commands";

export function validateCanvasCommands(commands: readonly string[]): void {
  validateGeoGebraCommandRisk(commands);
}

export function searchCanvasCommands(query: string, topN = 8) {
  return searchGeoGebraCommandReference(query, 12, "zh-CN")
    .filter((entry) => !entry.tags.some((tag) => tag === GEOGEBRA_SCRIPT_EXECUTION_RISK_TAG))
    .slice(0, topN);
}
