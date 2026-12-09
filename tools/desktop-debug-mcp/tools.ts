import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerCanvasTools } from "./tools/canvas-tools";
import { registerDbTools } from "./tools/db-tools";
import { registerProblemBankTools } from "./tools/problem-bank-tools";
import { registerRunReviewTools } from "./tools/run-review-tools";
import type { RegisterOptions } from "./tools/shared";

export { problemContentForDesktopRun } from "./tools/problem-bank-tools";
export { agentRunReviewFromLedgerRow, waitForConversationRun } from "./tools/run-review-tools";
export {
  desktopSubmissionEvidence,
  isTerminalAgentRunStatus,
  knownTables,
  waitForDesktopRendererReady,
} from "./tools/shared";

export function registerDesktopDebugTools(server: McpServer, options: RegisterOptions) {
  registerCanvasTools(server, options);
  registerProblemBankTools(server, options);
  registerDbTools(server, options);
  registerRunReviewTools(server, options);
}
