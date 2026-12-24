import { sha256Hex } from "../cutter/encoding.js";
import { estimateContentTokens } from "../cutter/gemini-surface-session.js";
import type { PenroRuntimeController } from "../economics/penro-estimators.js";
import type { DualProtocolGeminiPayload, GeminiContent } from "../types.js";
import { estimateMessage, estimateToolsTokens } from "../upstream/token-meter/estimate.js";

// The route, system prompt and schemas define the price of the request.
// Per-HTTP IDs, timestamps and session IDs are not part of this envelope.
export function measureHeader(payload: DualProtocolGeminiPayload, model: string) {
  const body = payload.request ?? payload;
  const { systemInstruction, tools, toolConfig, generationConfig, cachedContent } = body;
  const header = sha256Hex(JSON.stringify([
    model, payload.provider, payload.project, systemInstruction,
    tools, toolConfig, generationConfig, cachedContent,
  ]));
  const content = (systemInstruction?.parts ?? []).map(part =>
    typeof part.text === "string" ? { type: "text", text: part.text } : part
  );
  const tokens = estimateMessage({ role: "system", content }) + estimateToolsTokens({ tools });
  return { header, tokens };
}

export function surfaceTokens(contents: GeminiContent[]): number {
  return contents.reduce((sum, item) => sum + estimateContentTokens(item), 0);
}

// DSH measures the last successful request plus the delta of retained nodes.
// Match against unmodified history, but subtract the price actually sent after
// replay and local rewrites. This charges a replayed cut only once.
export function usageAdjustment(
  runtime: PenroRuntimeController,
  header: string,
  fingerprints: string[],
  contents: GeminiContent[],
): number {
  const anchor = runtime.usageAnchor;
  if (!anchor) return 0;
  if (anchor.header === header && anchor.count <= contents.length &&
      anchor.prefix === sha256Hex(fingerprints.slice(0, anchor.count).join(","))) {
    // Only a newly appended assistant message represents the billed output.
    // A resend or a user-only append has no new assistant node.
    const next = contents[anchor.count];
    const hasAnswer = next?.role === "model" && !next.parts.some(part => part.functionResponse);
    const delta = hasAnswer && anchor.output > 0 ? anchor.output - estimateContentTokens(next) : 0;
    const extra = anchor.prompt - anchor.estimated + delta;
    if (Number.isFinite(extra) && extra >= 0) return extra;
  }

  runtime.usageAnchor = undefined;
  runtime.latest = 0;
  runtime.latestFromUsage = false;
  runtime.lastOutputTokens = undefined;
  runtime.grant = null;
  runtime.policy.resetStepBaseline();
  return 0;
}
