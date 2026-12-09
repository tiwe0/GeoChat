import { createNativeChatResponse, isNativeChatRequest } from "../../agent/native-chat";
import { CORRELATION_ID_HEADER, resolveCorrelationId } from "@geochat-ai/app/request-correlation";
import type { BackendHttpContext } from "../context";
import { json, MAX_CHAT_JSON_REQUEST_BYTES, payloadTooLarge, readBoundedJson, withCorrelationId } from "../response";
import type { DataScopeResolver } from "../scope";
import { resolveClientSessionId } from "../security";

export async function handleNativeChatRoute(
  request: Request,
  url: URL,
  context: BackendHttpContext,
  authenticatedDataScope: DataScopeResolver,
) {
  if (request.method !== "POST" || url.pathname !== "/v1/chat") return undefined;
  const dataScope = await authenticatedDataScope(request);
  if ("response" in dataScope) return dataScope.response;
  const maxBytes = context.routeLimits.maxProviderRequestBodyBytes ?? MAX_CHAT_JSON_REQUEST_BYTES;
  const body = await readBoundedJson(request, maxBytes);
  if (body.status === "too_large") {
    return payloadTooLarge("The chat request payload exceeds the maximum allowed size.");
  }
  const payload = body.status === "ok" ? body.value : undefined;
  if (!isNativeChatRequest(payload)) {
    return json({ error: "invalid_request", message: "Invalid native AI SDK chat payload." }, { status: 400 });
  }
  const clientSessionId = resolveClientSessionId(request);
  if (!clientSessionId) {
    return json(
      { error: "invalid_client_session", message: "A valid client installation id is required." },
      { status: 400 },
    );
  }
  const correlationId = resolveCorrelationId(payload.runId, request.headers.get(CORRELATION_ID_HEADER));
  const ownerUserId = await context.repositories.conversations.getConversationOwnerUserId(payload.conversationId);
  if (ownerUserId !== undefined && ownerUserId !== (dataScope.scope.ownerUserId ?? null)) {
    return json({ error: "not_found", message: "Conversation was not found." }, { status: 404 });
  }
  const response = await createNativeChatResponse(
    payload,
    {
      credentials: context.credentials,
      runs: context.repositories.agentRuns,
      conversations: context.repositories.conversations,
      blackboard: context.repositories.blackboard,
      activeRuns: context.activeRuns,
    },
    { abortSignal: request.signal, dataScope: dataScope.scope, correlationId, clientSessionId },
  );
  return withCorrelationId(response, correlationId);
}
