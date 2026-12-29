import {
  canReplayStoredPreview, commitIngress, evaluateIngressOffload, extractToolResultEnvelope, isRecallTool,
  ingressHint, ptcExclusionDigest, outerResultBinding, toolTextField, type ResultEnvelope,
} from "../economics/penro-ingress.js";
import { hydratePenroRuntime, serializePenroRuntime, type PenroRuntimeController } from "../economics/penro-estimators.js";
import { effectiveSessionSettings } from "./session-controls.js";
import { revisionHistory } from "./ingress-revisions.js";
import type { RequestSavings } from "../economics/request-savings.js";
import { surfaceTokens } from "./request-meter.js";
import { markBoundPreview } from "./replacement-evidence.js";
import { bridgeResultSequences, collectBridgeResults, inheritedBridgeResult, recordedBridgeOrdinals } from "./raw-results.js";
import { sha256Hex } from "../cutter/encoding.js";
import { paused } from "../upstream/penro-controls.js";
import { isHostSystemEnvelopeOnly } from "../economics/penro-fold.js";
import { isPluginNotice, pairToolResponses, type ToolPairItem } from "../cutter/gemini-surface-session.js";
import { RESULT_ORDINAL } from "../types.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import type { CheckpointState, GeminiContent, LiveCompactSettings, SessionRuntimeState } from "../types.js";

// Resolve a tool call only when its model response is adjacent to its responses
// (or separated solely by other responses of the same tool turn).
function adjacentCall(
  contents: GeminiContent[],
  resultIndex: number,
  paired: ToolPairItem,
): { name: string; args?: Record<string, unknown> } | undefined {
  for (let i = resultIndex - 1; i > paired.index; i--) {
    if (contents[i]!.parts.some(p => !p.functionResponse)) return undefined;
  }
  return contents[paired.index]!.parts.find(p => p.functionCall?.id?.trim() === paired.originalId)?.functionCall;
}

function withPreview(response: Record<string, unknown>, preview: string, { field, isError }: ResultEnvelope): Record<string, unknown> {
  if (field) return { ...response, [field]: preview };
  // For a structured shell response the archive contains the entire object.
  return { output: preview, ...(isError && { isError: true }) };
}

export function applyBridgeIngress(
  contents: GeminiContent[],
  sess: SessionRuntimeState,
  settings: LiveCompactSettings,
  store: ISpineStore,
  runtime?: PenroRuntimeController,
  budget?: { baseTokens: number; pressureLimit: number },
  savings?: RequestSavings,
): boolean {
  const activeSettings = effectiveSessionSettings(settings, sess.conversationId);
  if (activeSettings.standDown) return false;
  const admitNew = !paused(activeSettings) && activeSettings.ingressOffload;
  let changed = false;

  // New ingress is admitted only on the final completed tool step: the
  // trailing run of user messages containing only functionResponses. Once a
  // turn advances (assistant text or a genuine user prompt), unfinished
  // middle turns are left to historical localCut and never suddenly offloaded.
  let contiguousToolTailStart = contents.length;
  while (contiguousToolTailStart > 0) {
    const last = contents[contiguousToolTailStart - 1]!;
    if (!isHostSystemEnvelopeOnly(last) && !isPluginNotice(last)) break;
    contiguousToolTailStart--;
  }
  while (contiguousToolTailStart > 0) {
    const message = contents[contiguousToolTailStart - 1]!;
    if (message.parts.length === 0 || message.parts.some(p => !p.functionResponse)) break;
    contiguousToolTailStart--;
  }

  // Ordered content positions for each toolCallId so a repeated ID cannot
  // reuse the preview that was archived for a different result message.
  const resultPositionsById = new Map<string, number[]>();
  const { responseCallByPart } = pairToolResponses(contents);
  let sequences: ReturnType<typeof bridgeResultSequences> | undefined;
  let history: ReturnType<typeof collectBridgeResults>["history"] | undefined;
  let lineage: ReturnType<ISpineStore["getForkLineage"]> | null = null;
  let hookNotices: Map<string, number> | undefined;
  let hookReads: Set<string> | undefined;
  let ptc: Pick<CheckpointState, "hookPtcExclusions" | "hookPtcSearches"> | undefined;
  for (let i = 0; i < contents.length; i++) {
    for (const [partIndex, part] of contents[i]!.parts.entries()) {
      const paired = responseCallByPart.get(i + ":" + partIndex);
      const id = paired?.originalId ?? part.functionResponse?.id?.trim();
      if (!id) continue;
      // A Hook-only notice is appended to the tool body. Recover the exact
      // submitted body on handoff, never a user-authored lookalike.
      const body = part.functionResponse?.response;
      if (body && paired?.originalId) {
        const field = toolTextField(body);
        const text = field && body[field];
        if (field && typeof text === "string" && text.includes("\n\n<live_compact_notice>")) {
          hookNotices ??= new Map(store.updateCheckpoint(sess.conversationId, state => state.hookNotices));
          const length = hookNotices.get(sha256Hex(JSON.stringify([id, text])));
          if (length !== undefined && text.startsWith("\n\n<live_compact_notice>", length)) {
            body[field] = text.slice(0, length);
            changed = true;
          }
        }
      }
      const positions = resultPositionsById.get(id);
      // Count occurrences before any cut changes the visible positions.
      Object.defineProperty(part, RESULT_ORDINAL, { value: positions?.length ?? 0, configurable: true });
      if (positions) positions.push(i);
      else resultPositionsById.set(id, [i]);
    }
  }

  for (let i = 0; i < contents.length; i++) {
    const message = contents[i]!;
    for (const [partIndex, part] of message.parts.entries()) {
      const result = part.functionResponse;
      if (!result?.response) continue;
      const paired = responseCallByPart.get(i + ":" + partIndex);
      const callId = paired?.originalId;
      if (!callId) continue;
      const call = adjacentCall(contents, i, paired);
      if (!call || isRecallTool(call.name, call.args)) continue;

      const refId = "ingress:" + callId;
      const stored = store.getScopedBlob(refId, sess.conversationId, false);
      if (!stored && (!runtime || !admitNew || i < contiguousToolTailStart)) continue;
      const envelope = extractToolResultEnvelope(result.response);
      const rawText = envelope.text;
      if (!rawText) continue;
      const runCode = call.name.trim() === "run_code";
      if (runCode) {
        ptc ??= store.updateCheckpoint(sess.conversationId, ({ hookPtcExclusions, hookPtcSearches }) =>
          ({ hookPtcExclusions, hookPtcSearches }));
        if (ptc.hookPtcExclusions?.includes(ptcExclusionDigest(callId, call.args, rawText))) continue;
      }
      const inputBinding = {
        callId,
        toolName: call.name,
        explicitIsError: envelope.isError,
        resultValue: envelope.value,
        resultMeta: result.meta,
        toolArgs: call.args,
        rawText,
        sessionState: sess,
        resultPositions: resultPositionsById.get(callId),
      };
      if (stored) {
        // History already archived by ingress (or by an earlier Hook request):
        // deterministically replay the exact preview bytes, never re-run policy.
        const binding = {
          ...inputBinding,
          resultOrdinal: part[RESULT_ORDINAL],
          resultFrom: i,
        };
        const canReuse = canReplayStoredPreview(stored, store, binding);
        // A Hook may already have put the verified preview on the wire.
        // A similar-looking footer or a reused call ID is insufficient.
        if (canReuse || rawText.includes("[shadow:" + refId + "]")) {
          const verified = canReuse || canReplayStoredPreview(stored, store, { ...binding, rawText: stored.rawText });
          if (verified && (canReuse || verified === rawText)) {
            const receipt = JSON.parse(stored.metaJson);
            markBoundPreview(part, stored.sha256, receipt.resultFrom, stored.byteLen);
            savings?.preview(refId, receipt.savedTokens, stored.createdAt);
          }
        }
        if (canReuse) {
          result.response = withPreview(result.response, canReuse, envelope);
          changed = true;
        }
        continue;
      }

      if (!runtime || rawText.includes("\u0000") || !rawText.isWellFormed()) continue;
      // Price a new result as an append. Count each earlier parallel result
      // at its actual size after replay or a successful archive.
      const guardedPressure = budget && budget.pressureLimit > 0 &&
        Object.keys(part).length === 1 && !("parts" in result) &&
        !("inlineData" in result.response) && !("fileData" in result.response) && !("parts" in result.response)
        ? {
          limit: budget.pressureLimit,
          used: () => budget.baseTokens + surfaceTokens(contents.slice(0, i)) +
            (partIndex ? surfaceTokens([{ ...message, parts: message.parts.slice(0, partIndex) }]) : 0),
        } : undefined;
      const pending = hydratePenroRuntime(
        activeSettings, undefined, runtime.contextWindow, undefined, serializePenroRuntime(runtime)
      );
      const binding = runCode && guardedPressure && inputBinding.resultPositions?.length === 1
        ? outerResultBinding(inputBinding) : undefined;
      const search = binding ? ptc?.hookPtcSearches?.find(entry => entry.binding === binding) : undefined;
      const input = {
        ...inputBinding,
        ptcDispatches: search?.dispatches,
        hookStepIdx: search?.stepIdx,
        settings: activeSettings,
        runtime: pending,
        guardedPressure,
        revisionHistory: revisionHistory(store, sess, contents, i, callId, call.name, rawText),
      };
      const decision = evaluateIngressOffload(input);
      if (!decision.shouldArchive || !decision.previewCard) continue;
      // Some clients omit the Hook's presentation metadata on handoff.
      // Only consult the checkpoint if Bridge would otherwise offload it.
      if (!runCode && ingressHint(result.meta) === undefined && inputBinding.resultPositions?.length === 1) {
        hookReads ??= new Set(store.updateCheckpoint(sess.conversationId, state => state.hookReadIngress));
        if (hookReads.size && hookReads.has(outerResultBinding(inputBinding))) continue;
      }
      sequences ??= bridgeResultSequences(contents);
      const resultSeq = sequences.get(part);
      const resultOrdinal = part[RESULT_ORDINAL];
      let inheritedResult;
      if (lineage === null) lineage = store.getForkLineage(sess.conversationId);
      const grant = lineage?.grants.find(g => g.refId === refId || g.refId === "raw:" + callId);
      if (grant && !resultOrdinal) continue;
      if (resultOrdinal) {
        if (resultSeq === undefined) continue;
        history ??= collectBridgeResults(contents, i, responseCallByPart, sequences).history;
        const receipts = history.get(callId) ?? [];
        if (lineage && grant) {
          const parent = store.getInheritedBlob(sess.conversationId, grant.refId);
          if (!parent) continue;
          inheritedResult = inheritedBridgeResult(grant, lineage.boundary, parent, receipts, resultSeq);
          if (!inheritedResult) continue;
        }
        // A repeated Hook result can already have an inline original. Check
        // its position before a second archive would replace it with a card.
        const recorded = recordedBridgeOrdinals(store, sess.conversationId, callId, undefined, receipts, inheritedResult ? 1 : 0);
        if (!recorded || recorded.has(resultOrdinal)) continue;
      }
      if (!commitIngress(store, input, decision, {
        source: "bridge", resultFrom: i, resultOrdinal, resultSeq, inheritedResult,
      })) continue;

      // Only an actually committed archive counts against mid-turn budget and
      // updates persistent Penro state. Session archiveCount is persisted once
      // by applyGeminiLocalCuts after committing the whole surface.
      Object.assign(runtime, pending);
      savings?.preview(refId, decision.savedTokens);
      markBoundPreview(part, sha256Hex(rawText), i, Buffer.byteLength(rawText));
      result.response = withPreview(result.response, decision.previewCard, envelope);
      changed = true;
    }
  }
  return changed;
}
