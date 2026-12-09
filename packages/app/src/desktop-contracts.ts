import { z } from "zod";
import { isBlackboardCategory, isBlackboardEntryStatus, type BlackboardEntry } from "./blackboard";
import { isAgentRunTimestamp } from "./agent-run-time";
import {
  isPersistedConversationMessagePayload,
  type PersistedConversationMessagePayload,
  type PersistedConversationMessageRole,
} from "./conversation-message-contract";
import {
  isRuntimeNonNegativeInteger,
  isRuntimeRecord,
  runtimeDecodeFailure,
  runtimeDecodeSuccess,
  type RuntimeDecodeResult,
} from "./runtime-decode";

export const GeoChatRole = z.enum(["user", "assistant", "system"]);

export const GeoChatMessage = z.object({
  id: z.string(),
  role: GeoChatRole,
  content: z.string().min(1),
  createdAt: z.string(),
});

export type GeoChatMessage = z.infer<typeof GeoChatMessage>;

export const CreateGeoChatMessageInput = z.object({
  content: z.string().min(1),
});

export type CreateGeoChatMessageInput = z.infer<typeof CreateGeoChatMessageInput>;

export type DesktopConversationMessageRole = PersistedConversationMessageRole;
export type DesktopConversationMessagePayload = PersistedConversationMessagePayload;

export type DesktopConversationMessage = {
  id: string;
  conversationId: string;
  role: DesktopConversationMessageRole;
  content: string;
  createdAt: string;
  payload: DesktopConversationMessagePayload;
};

export type DesktopConversationCorruptMessage = Omit<DesktopConversationMessage, "payload"> & {
  payload: null;
  decodeFailure: {
    code: "conversation_payload_json_invalid";
  };
};

export type DesktopConversationStoredMessage = DesktopConversationMessage | DesktopConversationCorruptMessage;

export type DesktopConversationSummary = {
  id: string;
  model: string | null;
  title: string;
  summary: string;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
};

export type DesktopConversationDetail = DesktopConversationSummary & {
  messages: DesktopConversationStoredMessage[];
  blackboardEntries?: BlackboardEntry[];
};

export type DesktopConversationListResponse = {
  conversations: DesktopConversationSummary[];
};

export type DesktopConversationDetailResponse = {
  conversation: DesktopConversationDetail;
};

/** Wire envelope decoded before individual message rows are isolated. */
export type DesktopConversationRestoreResponse = {
  conversation: Omit<DesktopConversationDetail, "messages"> & { messages: unknown[] };
};

export type UpsertDesktopConversationMessageInput = {
  conversationId: string;
  model?: string;
  message: {
    id: string;
    role: DesktopConversationMessageRole;
    content: string;
    createdAt: string;
    payload: DesktopConversationMessagePayload;
  };
};

export type ConversationRuntimeDecodeErrorCode =
  | "conversation_message_upsert_invalid"
  | "conversation_message_path_mismatch"
  | "conversation_restore_invalid";

export function decodeUpsertDesktopConversationMessageInput(
  value: unknown,
): RuntimeDecodeResult<UpsertDesktopConversationMessageInput, "conversation_message_upsert_invalid"> {
  if (!isRuntimeRecord(value)) return runtimeDecodeFailure("conversation_message_upsert_invalid");
  if (
    typeof value.conversationId !== "string" ||
    !value.conversationId.trim() ||
    (value.model !== undefined && (typeof value.model !== "string" || !value.model.trim())) ||
    !isDesktopConversationUpsertMessage(value.message)
  ) {
    return runtimeDecodeFailure("conversation_message_upsert_invalid");
  }
  return runtimeDecodeSuccess(value as UpsertDesktopConversationMessageInput);
}

export function decodeDesktopConversationDetailResponse(
  value: unknown,
): RuntimeDecodeResult<DesktopConversationRestoreResponse, "conversation_restore_invalid"> {
  if (!isRuntimeRecord(value) || !isDesktopConversationRestoreEnvelope(value.conversation)) {
    return runtimeDecodeFailure("conversation_restore_invalid");
  }
  return runtimeDecodeSuccess(value as DesktopConversationRestoreResponse);
}

function isDesktopConversationUpsertMessage(value: unknown): value is UpsertDesktopConversationMessageInput["message"] {
  if (!isRuntimeRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    Boolean(value.id.trim()) &&
    (value.role === "user" || value.role === "assistant") &&
    typeof value.content === "string" &&
    Boolean(value.content.trim()) &&
    isAgentRunTimestamp(value.createdAt) &&
    isDesktopConversationMessageSnapshot(value.payload)
  );
}

function isDesktopConversationMessageSnapshot(value: unknown): value is DesktopConversationMessagePayload {
  return isPersistedConversationMessagePayload(value);
}

function isDesktopConversationRestoreEnvelope(
  value: unknown,
): value is Omit<DesktopConversationDetail, "messages"> & { messages: unknown[] } {
  if (!isRuntimeRecord(value) || !isDesktopConversationSummary(value) || !Array.isArray(value.messages)) return false;
  return (
    value.blackboardEntries === undefined ||
    (Array.isArray(value.blackboardEntries) && value.blackboardEntries.every(isDesktopConversationBlackboardEntry))
  );
}

function isDesktopConversationSummary(
  value: Record<string, unknown>,
): value is Record<string, unknown> & DesktopConversationSummary {
  return (
    typeof value.id === "string" &&
    Boolean(value.id.trim()) &&
    (value.model === null || typeof value.model === "string") &&
    typeof value.title === "string" &&
    typeof value.summary === "string" &&
    isRuntimeNonNegativeInteger(value.messageCount) &&
    isAgentRunTimestamp(value.createdAt) &&
    isAgentRunTimestamp(value.updatedAt)
  );
}

function isDesktopConversationBlackboardEntry(value: unknown): value is BlackboardEntry {
  if (!isRuntimeRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    typeof value.conversationId === "string" &&
    typeof value.key === "string" &&
    isBlackboardCategory(value.category) &&
    typeof value.value === "string" &&
    isBlackboardEntryStatus(value.status) &&
    typeof value.confidence === "number" &&
    Number.isFinite(value.confidence) &&
    typeof value.reason === "string" &&
    isAgentRunTimestamp(value.createdAt) &&
    isAgentRunTimestamp(value.updatedAt) &&
    (value.archivedAt === undefined || value.archivedAt === null || isAgentRunTimestamp(value.archivedAt))
  );
}

export const RuntimeBackendAuth = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("authorized"),
    token: z.string().min(1),
  }),
  z.object({ status: z.literal("unauthorized") }),
  z.object({ status: z.literal("disabled") }),
]);

export type RuntimeBackendAuth = z.infer<typeof RuntimeBackendAuth>;

export const BackendRuntimeSnapshot = z.object({
  mode: z.enum(["managed", "external"]),
  state: z.enum(["running", "exited", "unreachable", "stopped"]),
  baseUrl: z.string(),
  pid: z.number().optional(),
  error: z.string().optional(),
});

export type BackendRuntimeSnapshot = z.infer<typeof BackendRuntimeSnapshot>;

export const RuntimeInfo = z.object({
  platform: z.string(),
  appVersion: z.string(),
  backendBaseUrl: z.string(),
  backendAuth: RuntimeBackendAuth,
  backendRuntime: BackendRuntimeSnapshot.optional(),
});

export type RuntimeInfo = z.infer<typeof RuntimeInfo>;

export type HealthStatus = {
  status: "ok";
  service: "geochat-desktop-backend";
  version: string;
};
