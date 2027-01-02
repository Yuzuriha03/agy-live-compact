import type { DualProtocolGeminiPayload, GeminiContent, GeminiPart, LiveCompactSettings } from "../types.js";
import type { PenroRuntimeController } from "../economics/penro-estimators.js";
import { logSpineDecisionJsonl } from "../storage/jsonl-logs.js";
import { adapter, appendOnlyReason, boundApis, reasoningModel } from "../upstream/penro-route.js";
import { resolveEngine } from "../upstream/plan.js";

function replayBlock(part: GeminiPart) {
  // Gemini also signs ordinary text and tool calls. Only a reasoning block
  // turns a thought signature into evidence of protected replay.
  if (part.type === "redacted_thinking") return part;
  if (part.thought === true || part.type === "reasoning" || part.type === "thinking") {
    const type = part.type === "thinking" ? "thinking" : "reasoning";
    const signature = typeof part.thoughtSignature === "string" && part.thoughtSignature.trim()
      ? part.thoughtSignature : part.signature;
    return { ...part, type, signature };
  }
  if (part.functionCall) {
    const { functionCall, ...extra } = part;
    const { id, name, args, ...opaque } = functionCall;
    // Keep opaque fields for the stricter stateless Responses check, and
    // preserve block alignment for index-bound replay metadata.
    if (Object.keys(extra).length || Object.keys(opaque).length) return { ...part, type: "tool-call" };
    return { type: "tool-call", id, name, arguments: JSON.stringify(args ?? {}) };
  }
  return typeof part.text === "string" ? { type: "text", ...part } : part;
}

function replayMessage(message: GeminiContent) {
  const { role, parts, ...metadata } = message;
  if (role !== "model") return { role };
  if (parts.length && parts.every(part => part.functionResponse && Object.keys(part).length === 1)) {
    return { role: "tool" };
  }
  // Preserve per-message source and opaque fields. A route declaration cannot
  // establish the provenance of an assistant message with missing metadata.
  return { ...metadata, role: "assistant", content: parts.map(replayBlock) };
}

function isResponsesRoute(route?: Record<string, unknown>): boolean {
  const raw = adapter(route);
  const api = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return (boundApis.has(api) && api.endsWith("responses")) ||
    (typeof route?.provider === "string" && /responses/i.test(route.provider));
}

function stripSessionRoutingIds(
  value: Record<string, unknown> | undefined,
  keepConversationIds: boolean,
): Record<string, unknown> {
  if (!value) return {};
  if (keepConversationIds) return value;
  const { conversation_id: _c1, conversationId: _c2, ...rest } = value;
  return rest;
}

export function bindRequestGuard(
  contents: GeminiContent[],
  settings: LiveCompactSettings,
  model: string,
  envelope?: DualProtocolGeminiPayload,
  sessionId?: string,
) {
  const messages = contents.map(replayMessage);
  const rawRoute = {
    ...envelope,
    model,
    provider: envelope?.provider ?? envelope?.request?.provider,
    api: envelope?.api ?? envelope?.request?.api,
    adapter: envelope?.adapter ?? envelope?.request?.adapter,
    apiType: envelope?.apiType ?? envelope?.request?.apiType,
  };
  // AGY envelopes carry conversation_id/conversationId as a local session routing key.
  // Only forward them to DSH's continuation check on Responses/reasoning routes;
  // previous_response_id, continuation_id, conversation and store always stay intact.
  const keepConversationIds = reasoningModel(model) || isResponsesRoute(rawRoute) || isResponsesRoute(envelope?.request);
  const route = stripSessionRoutingIds(rawRoute, keepConversationIds);
  const requestContext = stripSessionRoutingIds(envelope?.request, keepConversationIds);
  // DSH binds replay permission to one session object and surface generation.
  // Keep that identity from request preparation through the first replacement.
  const session = {
    id: sessionId,
    requestHeader: () => ({ config: route }),
    requestContext: () => ({ ...route, ...requestContext }),
    surface: { contentGeneration: 0, nodes: messages.map((_, index) => index) },
    eventAt(index: number) {
      const message = messages[index];
      return { type: message?.role === "assistant" ? "assistant/message" : "message", data: { message } };
    },
  };
  const reason = appendOnlyReason({}, { session }, settings.appendOnlyReasoningGuard, {
    ...route, sessionId: envelope?.sessionId ?? envelope?.session_id, messages,
  }, undefined, settings.statelessResponsesRoutes);
  return {
    reason,
    afterReplacement() {
      session.surface.contentGeneration++;
      return appendOnlyReason({}, { session }, settings.appendOnlyReasoningGuard,
        undefined, undefined, settings.statelessResponsesRoutes);
    },
  };
}

export function requestGuard(...args: Parameters<typeof bindRequestGuard>) {
  return bindRequestGuard(...args).reason;
}

export function updateRequestGuard(
  runtime: PenroRuntimeController, settings: LiveCompactSettings, conversationKey: string,
  reason: ReturnType<typeof appendOnlyReason>,
) {
  const active = Boolean(reason);
  if (active) runtime.grant = null;
  const previous = runtime.appendOnlyReason ?? (runtime.appendOnly ? "unknown" : null);
  if (previous !== reason) {
    const logged = logSpineDecisionJsonl(settings.shadowDir, {
      conversationKey, phase: "append-only", appendOnlyGuard: active, reason: reason ?? "inactive",
    });
    if (logged) runtime.appendOnlyReason = reason;
  }
  runtime.appendOnly = active;
}

export function resolveRequestEngine(
  settings: LiveCompactSettings, codeAssist: boolean, provider?: string, cacheObserved = false,
) {
  const baseURL = codeAssist ? settings.codeAssistUpstream : settings.geminiApiUpstream;
  return resolveEngine({
    baseURL,
    provider: baseURL?.toLowerCase().includes("strata") ? "strata" : provider ?? (codeAssist ? "antigravity" : "gemini"),
    cacheObserved,
    engineMode: settings.engineMode ?? settings.engine,
    env: {},
  });
}
