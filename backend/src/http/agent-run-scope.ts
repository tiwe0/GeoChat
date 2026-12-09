import type { AgentRunLedgerRecord } from "@geochat-ai/app/agent-run";
import type { AgentErrorEventOutput } from "../db/agent-run-repository";
import type { ConversationDataScope } from "../db/conversation-repository";
import type { BackendHttpContext } from "./context";

export async function filterAgentRunsForScope(
  records: AgentRunLedgerRecord[],
  scope: ConversationDataScope,
  context: BackendHttpContext,
) {
  if (!records.length) return [];
  const expectedOwner = scope.ownerUserId ?? null;
  const owners = await context.repositories.conversations.getConversationOwnersByIds(
    records.map((record) => record.conversationId),
  );
  return records.filter((record) => ownerMatchesScope(owners.get(record.conversationId), expectedOwner));
}

export async function filterAgentErrorEventsForScope(
  records: AgentErrorEventOutput[],
  scope: ConversationDataScope,
  context: BackendHttpContext,
) {
  if (!records.length) return [];
  const expectedOwner = scope.ownerUserId ?? null;
  const missingRunIds = [...new Set(records.filter((record) => !record.conversationId).map((record) => record.runId))];
  const ledgersByRunId = missingRunIds.length
    ? await context.repositories.agentRuns.getLedgersByIds(missingRunIds)
    : new Map<string, AgentRunLedgerRecord>();

  const conversationIds: string[] = [];
  for (const record of records) {
    const conversationId = record.conversationId ?? ledgersByRunId.get(record.runId)?.conversationId;
    if (conversationId) conversationIds.push(conversationId);
  }
  const owners = await context.repositories.conversations.getConversationOwnersByIds(conversationIds);

  return records.filter((record) => {
    const conversationId = record.conversationId ?? ledgersByRunId.get(record.runId)?.conversationId;
    if (!conversationId) return expectedOwner === null;
    return ownerMatchesScope(owners.get(conversationId), expectedOwner);
  });
}

export async function agentRunConversationVisibleInScope(
  record: Pick<AgentRunLedgerRecord, "conversationId">,
  scope: ConversationDataScope,
  context: BackendHttpContext,
) {
  const expectedOwner = scope.ownerUserId ?? null;
  const ownerUserId = await context.repositories.conversations.getConversationOwnerUserId(record.conversationId);
  return ownerMatchesScope(ownerUserId, expectedOwner);
}

function ownerMatchesScope(ownerUserId: string | null | undefined, expectedOwner: string | null) {
  if (ownerUserId === undefined) return expectedOwner === null;
  return ownerUserId === expectedOwner;
}
