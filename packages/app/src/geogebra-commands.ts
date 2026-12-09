import { GEOGEBRA_COMMAND_REFERENCE } from "./geogebra-command-reference";

export {
  normalizeGeoGebraCommandSyntax,
  normalizeGeoGebraFreeParameterCommands,
} from "./geogebra-command-normalization";

export {
  GEOGEBRA_COMMAND_REFERENCE,
  GEOGEBRA_COMMAND_REFERENCE_METADATA,
  GEOGEBRA_COMMAND_TAGS,
  findGeoGebraCommandReferenceEntry,
  searchGeoGebraCommandReference,
  type GeoGebraCommandReferenceEntry,
  type GeoGebraCommandSearchOptions,
  type GeoGebraCommandTagMatch,
  type GeoGebraCommandTagQuery,
} from "./geogebra-command-reference";

export const GEOGEBRA_SCRIPT_EXECUTION_RISK_TAG = "risk:script-execution";

let cachedBlockedScriptExecutionNames: ReadonlySet<string> | undefined;

function getBlockedScriptExecutionNames(): ReadonlySet<string> {
  if (!cachedBlockedScriptExecutionNames) {
    cachedBlockedScriptExecutionNames = new Set(
      GEOGEBRA_COMMAND_REFERENCE.filter((entry) => entry.tags.some((tag) => tag === GEOGEBRA_SCRIPT_EXECUTION_RISK_TAG))
        .flatMap((entry) => [entry.command, entry.localizedName ?? ""])
        .filter(Boolean)
        .map((name) => name.toLowerCase()),
    );
  }
  return cachedBlockedScriptExecutionNames;
}

export function isScriptExecutionRiskCommand(commandName: string): boolean {
  const normalized = commandName.trim().toLowerCase();
  if (!normalized) return false;
  return getBlockedScriptExecutionNames().has(normalized);
}

type ScriptExecutionScanResult = {
  blockedCommands: string[];
  unterminatedQuote: boolean;
};

function scanCommandScriptExecutionRisk(command: string, blockedNames: ReadonlySet<string>): ScriptExecutionScanResult {
  const blockedCommands: string[] = [];
  let quoted = false;
  let token = "";

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quoted) {
      if (char === "\\") index += 1;
      else if (char === '"') quoted = false;
      continue;
    }
    if (/[\p{L}\p{N}\p{M}_]/u.test(char)) {
      token += char;
      continue;
    }
    if (token) {
      const next = command.slice(index).trimStart()[0];
      if ((next === "(" || next === "[") && blockedNames.has(token.toLowerCase())) {
        blockedCommands.push(token);
      }
      token = "";
    }
    if (char === '"') quoted = true;
  }

  return {
    blockedCommands,
    unterminatedQuote: quoted,
  };
}

/**
 * Inspect every command call, including nested and localized forms, without
 * treating quoted labels as executable syntax. Returns any invoked command
 * names tagged with `risk:script-execution`.
 */
export function findBlockedScriptExecutionCommands(commands: readonly string[]): string[] {
  const blockedNames = getBlockedScriptExecutionNames();
  const found: string[] = [];
  const seen = new Set<string>();
  for (const command of commands) {
    const scan = scanCommandScriptExecutionRisk(command, blockedNames);
    for (const matched of scan.blockedCommands) {
      if (!seen.has(matched)) {
        seen.add(matched);
        found.push(matched);
      }
    }
  }
  return found;
}

/**
 * Narrow command gate rejecting calls tagged `risk:script-execution` (including
 * nested and localized forms) and failing closed on unterminated quoted strings.
 * Note: this is not an applet sandbox; mutating an existing object can still
 * trigger a pre-existing update script on that object.
 */
export function validateGeoGebraCommandRisk(commands: readonly string[]): void {
  const blockedNames = getBlockedScriptExecutionNames();
  for (const command of commands) {
    const scan = scanCommandScriptExecutionRisk(command, blockedNames);
    if (scan.blockedCommands.length > 0) {
      throw new Error(
        "GeoChat rejects commands tagged risk:script-execution; use native expressions, If or Sequence instead.",
      );
    }
    if (scan.unterminatedQuote) {
      throw new Error("GeoChat command contains an unterminated quoted string.");
    }
  }
}
