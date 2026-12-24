import type { DualProtocolGeminiPayload, GeminiContent, LiveCompactSettings } from "../types.js";
import { appendOnlyReason } from "../upstream/penro-route.js";
import { resolveEngine } from "../upstream/plan.js";

export function requestGuard(
  contents: GeminiContent[],
  settings: LiveCompactSettings,
  model: string,
  envelope?: DualProtocolGeminiPayload,
) {
  const messages = contents.filter(m => m.role === "model").map(m => ({
    role: "assistant",
    content: m.parts.filter(p => !p.functionResponse && !p.functionCall).map(p =>
      p.thought ? { ...p, type: "reasoning", signature: p.thoughtSignature ?? p.signature } : p
    ),
  }));
  return appendOnlyReason({}, { session: {} }, settings.appendOnlyReasoningGuard, {
    model, provider: envelope?.provider, api: envelope?.api ?? envelope?.apiType, messages,
  });
}

export function resolveRequestEngine(settings: LiveCompactSettings, codeAssist: boolean) {
  const baseURL = codeAssist ? settings.codeAssistUpstream : settings.geminiApiUpstream;
  return resolveEngine({
    baseURL,
    provider: baseURL.toLowerCase().includes("strata") ? "strata" : "",
    engineMode: settings.engineMode ?? settings.engine,
    env: {},
  });
}
