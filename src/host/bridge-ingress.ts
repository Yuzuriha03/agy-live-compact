import {
  canReplayStoredPreview, commitIngress, evaluateIngressOffload, extractToolResultEnvelope, isRecallTool,
} from "../economics/penro-ingress.js";
import { hydratePenroRuntime, serializePenroRuntime, type PenroRuntimeController } from "../economics/penro-estimators.js";
import { effectiveSessionSettings } from "./session-controls.js";
import { surfaceTokens } from "./request-meter.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import type { GeminiContent, LiveCompactSettings, SessionRuntimeState } from "../types.js";

// Resolve a tool call only when its model response is adjacent to its responses
// (or separated solely by other responses of the same tool turn).
function adjacentCall(
  contents: GeminiContent[],
  resultIndex: number,
  resultId: string,
  resultName: string,
): { name: string; args?: Record<string, unknown> } | undefined {
  let planner: GeminiContent | undefined;
  for (let i = resultIndex - 1; i >= 0; i--) {
    const message = contents[i]!;
    if (message.role === "model" && message.parts.some(p => p.functionCall)) {
      planner = message;
      break;
    }
    if (message.parts.some(p => !p.functionResponse)) return undefined;
  }
  if (!planner) return undefined;
  const candidates = planner.parts
    .filter(p => p.functionCall?.id === resultId)
    .map(p => p.functionCall!);
  const call = candidates.length === 1 ? candidates[0] : undefined;
  if (!call || call.name !== resultName) return undefined;
  return call;
}

function withPreview(response: Record<string, unknown>, preview: string): Record<string, unknown> {
  for (const key of ["output", "content", "result"]) {
    if (typeof response[key] === "string") return { ...response, [key]: preview };
  }
  // For a structured shell response the archive contains the entire object.
  return { output: preview, ...(response.isError === true && { isError: true }) };
}

export function applyBridgeIngress(
  contents: GeminiContent[],
  sess: SessionRuntimeState,
  settings: LiveCompactSettings,
  store: ISpineStore,
  runtime: PenroRuntimeController,
  budget?: { baseTokens: number; pressureLimit: number },
): void {
  const activeSettings = effectiveSessionSettings(settings, sess.conversationId);
  if (activeSettings.standDown || activeSettings.enabled === false || activeSettings.frozen || !activeSettings.ingressOffload) return;

  // New ingress is admitted only on the final completed tool step: the
  // trailing run of user messages containing only functionResponses. Once a
  // turn advances (assistant text or a genuine user prompt), unfinished
  // middle turns are left to historical localCut and never suddenly offloaded.
  let contiguousToolTailStart = contents.length;
  while (contiguousToolTailStart > 0) {
    const message = contents[contiguousToolTailStart - 1]!;
    if (message.parts.length === 0 || message.parts.some(p => !p.functionResponse)) break;
    contiguousToolTailStart--;
  }

  // Ordered content positions for each toolCallId so a repeated ID cannot
  // reuse the preview that was archived for a different result message.
  const resultPositionsById = new Map<string, number[]>();
  for (let i = 0; i < contents.length; i++) {
    const ids = new Set<string>();
    for (const part of contents[i]!.parts) {
      const id = part.functionResponse?.id;
      if (id) ids.add(id);
    }
    for (const id of ids) {
      const positions = resultPositionsById.get(id);
      if (positions) positions.push(i);
      else resultPositionsById.set(id, [i]);
    }
  }

  for (let i = 0; i < contents.length; i++) {
    const message = contents[i]!;
    for (const [partIndex, part] of message.parts.entries()) {
      const result = part.functionResponse;
      if (!result?.id || !result.response) continue;
      if (isRecallTool(result.name)) continue;

      const refId = "ingress:" + result.id;
      const stored = store.getScopedBlob(refId, sess.conversationId, false);
      if (stored) {
        // History already archived by ingress (or by an earlier Hook request):
        // deterministically replay the exact preview bytes, never re-run policy.
        const envelope = extractToolResultEnvelope(result.response);
        const call = adjacentCall(contents, i, result.id, result.name);
        const inputBinding = {
          toolName: call?.name ?? result.name,
          explicitIsError: envelope.isError,
          ...(envelope.value ? { resultValue: envelope.value } : {}),
          toolArgs: call?.args,
          rawText: envelope.text ?? "",
          sessionState: sess,
          resultFrom: i,
          resultPositions: resultPositionsById.get(result.id) ?? [i],
        };
        const canReuse = call ? canReplayStoredPreview(stored, store, inputBinding) : undefined;
        if (canReuse) {
          result.response = withPreview(result.response, canReuse);
        }
        continue;
      }

      if (i < contiguousToolTailStart) continue;
      const call = adjacentCall(contents, i, result.id, result.name);
      if (!call || isRecallTool(call.name, call.args)) continue;
      const envelope = extractToolResultEnvelope(result.response);
      if (!envelope.text || envelope.text.includes("\u0000") || !envelope.text.isWellFormed()) continue;
      const rawText = envelope.text;

      // Price a new result as an append. Count each earlier parallel result
      // at its actual size after replay or a successful archive.
      const guardedPressure = budget && budget.pressureLimit > 0 &&
        Object.keys(part).length === 1 && !("parts" in result) &&
        !("inlineData" in result.response) && !("parts" in result.response)
        ? {
          limit: budget.pressureLimit,
          used: () => budget.baseTokens + surfaceTokens(contents.slice(0, i)) +
            (partIndex ? surfaceTokens([{ ...message, parts: message.parts.slice(0, partIndex) }]) : 0),
        } : undefined;
      const pending = hydratePenroRuntime(
        activeSettings, runtime.model, runtime.contextWindow, undefined, serializePenroRuntime(runtime)
      );
      const input = {
        callId: result.id,
        toolName: call.name,
        toolArgs: call.args,
        rawText,
        explicitIsError: envelope.isError,
        ...(envelope.value ? { resultValue: envelope.value } : {}),
        settings: activeSettings,
        sessionState: sess,
        runtime: pending,
        guardedPressure,
      };
      const decision = evaluateIngressOffload(input);
      if (!decision.shouldArchive || !decision.previewCard) continue;
      if (!commitIngress(store, input, decision, { source: "bridge", resultFrom: i })) continue;

      // Only an actually committed archive counts against mid-turn budget and
      // updates persistent Penro state. Session archiveCount is persisted once
      // by applyGeminiLocalCuts after committing the whole surface.
      Object.assign(runtime, pending);
      result.response = withPreview(result.response, decision.previewCard);
    }
  }
}
