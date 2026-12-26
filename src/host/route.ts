import type { DualProtocolGeminiPayload, GeminiContent, GeminiPart, LiveCompactSettings } from "../types.js";
import { appendOnlyReason } from "../upstream/penro-route.js";
import { resolveEngine } from "../upstream/plan.js";

function replayBlock(part: GeminiPart) {
  if (part.thought || (typeof part.thoughtSignature === "string" && part.thoughtSignature.trim())) {
    return { ...part, type: "reasoning", signature: part.thoughtSignature || part.signature };
  }
  if (part.functionCall) {
    const { functionCall, ...extra } = part;
    const { id, name, args, ...opaque } = functionCall;
    if (Object.keys(extra).length || Object.keys(opaque).length) return part;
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

export function requestGuard(
  contents: GeminiContent[],
  settings: LiveCompactSettings,
  model: string,
  envelope?: DualProtocolGeminiPayload,
  sessionId?: string,
) {
  const messages = contents.map(replayMessage);
  const route = {
    ...envelope,
    model,
    provider: envelope?.provider ?? envelope?.request?.provider,
    api: envelope?.api ?? envelope?.apiType ?? envelope?.request?.api ?? envelope?.request?.apiType,
  };
  // The HTTP snapshot is immutable for this check. Each new request gets a
  // fresh session, so replay permission never survives a changed prefix.
  const session = {
    id: sessionId,
    requestHeader: () => ({ config: route }),
    requestContext: () => ({ ...route, ...envelope?.request }),
    surface: { contentGeneration: 0, nodes: messages.map((_, index) => index) },
    eventAt(index: number) {
      const message = messages[index];
      return { type: message?.role === "assistant" ? "assistant/message" : "message", data: { message } };
    },
  };
  return appendOnlyReason({}, { session }, settings.appendOnlyReasoningGuard, {
    ...route, sessionId: envelope?.sessionId ?? envelope?.session_id, messages,
  }, undefined, settings.statelessResponsesRoutes);
}

export function resolveRequestEngine(
  settings: LiveCompactSettings, codeAssist: boolean, provider?: string, cacheObserved = false,
) {
  const baseURL = codeAssist ? settings.codeAssistUpstream : settings.geminiApiUpstream;
  return resolveEngine({
    baseURL,
    provider: baseURL.toLowerCase().includes("strata") ? "strata" : provider ?? (codeAssist ? "antigravity" : "gemini"),
    cacheObserved,
    engineMode: settings.engineMode ?? settings.engine,
    env: {},
  });
}
