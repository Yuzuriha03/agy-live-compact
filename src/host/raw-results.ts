import { formatGeminiToolResponseText, isGeminiToolError, isMixedToolResponse, pairToolResponses, type ToolPairingIndex } from "../cutter/gemini-surface-session.js";
import { sha256Hex } from "../cutter/encoding.js";
import type { ForkGrant, ISpineStore, SaveBlobInput } from "../storage/shadow-db.js";
import { canReplayStoredPreview, extractToolResultEnvelope, rawCallBinding, sameToolName, uniqueBridgeResult } from "../economics/penro-ingress.js";
import { isCodeAssistReminder, isHostSystemEnvelopeOnly } from "../economics/penro-fold.js";
import { RESULT_ORDINAL, type GeminiContent, type GeminiPart, type ShadowBlobRecord } from "../types.js";
import { validArchiveId } from "../upstream/penro-ids.js";
import { hasPruneMarker } from "../upstream/prune-marker.js";

interface ToolResult {
  id: string;
  name: string;
  args?: Record<string, unknown>;
  text: string;
  isError: boolean;
  stepIdx?: number;
  resultFrom?: number;
  resultOrdinal?: number;
  resultSeq?: number;
  resultValue?: Record<string, unknown>;
  resultMeta?: Record<string, unknown>;
}

// Mirror buildSurfaceGroups' one-based message positions before cuts. A
// parallel receipt contributes one message per response, and a mixed one
// contributes another user/model message after its responses.
export function bridgeResultSequences(contents: GeminiContent[]): Map<GeminiPart, number> {
  const sequences = new Map<GeminiPart, number>();
  let seq = 0;
  for (const message of contents) {
    if (isHostSystemEnvelopeOnly(message) && !isCodeAssistReminder(message)) continue;
    const before = seq;
    for (const part of message.parts) {
      if (part.functionResponse) sequences.set(part, ++seq);
    }
    if (seq === before || isMixedToolResponse(message)) seq++;
  }
  return sequences;
}

// A trusted Hook step orders results but cannot be compared numerically to
// a Bridge selector. Match the paired prefix in order, including every call
// binding, body and error state. Stop at the first missing or disputed event.
export function recordedBridgeOrdinals(
  store: ISpineStore, conversationId: string, id: string, ingress: ShadowBlobRecord | undefined,
  history: ToolResult[], offset: number,
) {
  const recorded = new Set<number>();
  const hooks = [];
  let rows;
  try {
    rows = store.listRawToolResults(conversationId, id);
  } catch {
    return;
  }
  const preview = ingress && JSON.parse(ingress.metaJson);
  if (ingress && preview.source !== "bridge" && Number.isSafeInteger(preview.stepIdx) &&
      preview.stepIdx >= 0 && preview.resultFrom === preview.stepIdx) {
    hooks.push({ row: ingress, step: preview.stepIdx, binding: undefined });
  }
  for (const row of rows) {
    const meta = JSON.parse(row.metaJson);
    if (meta.source === "bridge") {
      if (Number.isSafeInteger(meta.resultOrdinal)) recorded.add(meta.resultOrdinal);
    } else if (meta.rawToolResult === true && Number.isSafeInteger(meta.stepIdx) && meta.stepIdx >= 0) {
      hooks.push({ row, step: meta.stepIdx, binding: meta.rawCallBinding });
    }
  }
  hooks.sort((a, b) => a.step - b.step);
  for (const [index, { row, step, binding }] of hooks.entries()) {
    const ordinal = index + offset;
    const result = history[ordinal];
    if (!result || result.resultOrdinal !== ordinal || hooks[index + 1]?.step === step ||
        result.isError !== row.isError) break;
    if (row === ingress) {
      // Check the archived call and full response independently of the
      // projected index. A preview quoted by a different call cannot match.
      const uniqueOuter = (preview.ptcOuterBinding || preview.hookResultBinding) && !history.some(other =>
        other !== result && (other.text === row.rawText || other.text === preview.preview));
      const card = canReplayStoredPreview(row, store, {
        callId: result.id, toolName: result.name, toolArgs: result.args, rawText: row.rawText,
        explicitIsError: result.isError, resultValue: result.resultValue, resultMeta: result.resultMeta,
        stepIdx: step, resultFrom: step,
        // Only a uniquely matched Hook receipt can prove host-only evidence.
        resultPositions: uniqueOuter ? [step] : undefined, sessionState: store.getSessionState(row.conversationId),
      });
      if (!card || preview.previewSha256 !== sha256Hex(card) ||
          (result.text !== card && result.text !== row.rawText)) break;
    } else {
      if (rawCallBinding(result.name, result.args) !== binding) break;
      // A pressure offload keeps the Hook row and its Bridge preview. Both
      // describe one event, so consume only one position in the prefix.
      const linked = ingress && preview.source === "bridge" &&
        preview.reason === "append-only-pressure" && preview.hookStepIdx === step &&
        preview.resultOrdinal === ordinal && preview.rawCallBinding === binding &&
        ingress.rawText === row.rawText && preview.preview === result.text &&
        preview.previewSha256 === sha256Hex(result.text);
      if (result.text !== row.rawText && !linked) break;
    }
    recorded.add(ordinal);
  }
  return recorded;
}

export function inheritedBridgeResult(
  grant: ForkGrant, boundary: number, parent: ShadowBlobRecord, history: ToolResult[], childSeq: number,
) {
  const first = history[0];
  if (!first || first.resultOrdinal !== 0 || !sameToolName(parent.toolName, first.name)) return;
  const meta = JSON.parse(parent.metaJson);
  if (meta.rawCallBinding && meta.rawCallBinding !== rawCallBinding(first.name, first.args)) return;
  const matches = (text: string) => text === parent.rawText ||
    (parent.refId.startsWith("ingress:") && meta.preview === text && meta.previewSha256 === sha256Hex(text));
  if (!matches(first.text) || history.some((result, index) => index > 0 && matches(result.text))) return;
  if (first.resultSeq !== undefined && first.resultSeq < childSeq) {
    return { ...grant, boundary, resultSeq: first.resultSeq };
  }
}

// The first original keeps the stable raw key. Subsequent Hook steps use
// their own immutable rows, even if two results have byte-identical bodies.
export function captureToolResults(
  store: ISpineStore, conversationId: string, results: ToolResult[],
  bridgeHistory = new Map<string, ToolResult[]>(),
): boolean {
  if (!results.length) return true;
  const pending = new Map<string, SaveBlobInput>();
  const bridgeOrdinals = new Map<string, Set<number>>();
  const lineage = store.getForkLineage(conversationId);
  const inherited = new Map(lineage?.grants.map(grant => [grant.refId, grant]));
  for (const { id, name, args, text, isError, stepIdx, resultFrom, resultOrdinal, resultSeq } of results) {
    if (!validArchiveId("ingress", id) || hasPruneMarker(text) ||
        text.includes("\u0000") || !text.isWellFormed() ||
        text.includes(`[shadow:ingress:${id}]\n[Live Compact ingress preview:`)) continue;
    const grant = inherited.get("raw:" + id) ?? inherited.get("ingress:" + id);
    let inheritedResult;
    if (lineage && grant) {
      const parent = store.getInheritedBlob(conversationId, grant.refId);
      const childEvent = stepIdx !== undefined ? stepIdx >= lineage.boundary : (resultOrdinal ?? 0) > 0;
      if (!childEvent || !parent || (stepIdx === undefined && parent.rawText === text)) continue;
      if (resultSeq !== undefined) {
        inheritedResult = inheritedBridgeResult(grant, lineage.boundary, parent, bridgeHistory.get(id) ?? [], resultSeq);
      }
    }
    const ingress = store.getScopedBlob("ingress:" + id, conversationId, false);
    if (ingress?.rawText === text) {
      const prior = JSON.parse(ingress.metaJson);
      const priorStep = prior.stepIdx ?? prior.resultFrom;
      const differentHook = stepIdx !== undefined && prior.source !== "bridge" &&
        Number.isSafeInteger(priorStep) && priorStep >= 0 && priorStep !== stepIdx;
      const differentBridge = resultOrdinal !== undefined && (prior.source === "bridge"
        ? Number.isSafeInteger(prior.resultOrdinal) && prior.resultOrdinal !== resultOrdinal
        : resultOrdinal > 0 && Number.isSafeInteger(prior.stepIdx));
      if (!differentHook && !differentBridge) continue;
    }
    let refId = "raw:" + id;
    if (resultSeq !== undefined && resultOrdinal !== undefined && resultOrdinal > 0) {
      // A replay may prepend messages and move every visible #S position.
      // Keep the first durable selector for each occurrence of the call ID.
      let recorded = bridgeOrdinals.get(id);
      if (!recorded) {
        recorded = recordedBridgeOrdinals(store, conversationId, id, ingress, bridgeHistory.get(id) ?? [], inheritedResult ? 1 : 0);
        if (!recorded) continue;
        bridgeOrdinals.set(id, recorded);
      }
      if (recorded.has(resultOrdinal)) continue;
      recorded.add(resultOrdinal);
      refId += "#B" + resultSeq;
    }
    if (pending.has(refId)) continue;
    if (stepIdx === undefined && store.getScopedBlob(refId, conversationId, false)) continue;
    const binding = rawCallBinding(name, args);
    if (stepIdx !== undefined) {
      // A Hook may have no transcript projection. Its trusted host step is
      // the only evidence that distinguishes two results sharing an ID.
      try {
        const first = store.getScopedBlob(refId, conversationId, false);
        if (first) {
          const meta = JSON.parse(first.metaJson);
          if (meta.stepIdx === stepIdx) continue;
          if (meta.source === "bridge" && meta.resultOrdinal === 0 && meta.rawCallBinding === binding &&
              first.rawText === text && first.isError === isError && uniqueBridgeResult(store, conversationId, id, text)) continue;
          refId += "#S" + stepIdx;
          if (store.getScopedBlob(refId, conversationId, false)) continue;
        } else {
          // Rotation can remove the first result before a later one.
          const previous = store.listRawToolResults(conversationId, id);
          if (previous.some(blob => JSON.parse(blob.metaJson).stepIdx === stepIdx)) continue;
          if (previous.length) refId += "#S" + stepIdx;
        }
      } catch {
        continue;
      }
    }
    pending.set(refId, {
      conversationId, refId, kind: "cut", toolName: name,
      rawText: text, isError, meta: {
        rawToolResult: true, stepIdx, rawCallBinding: binding, inheritedResult,
        ...(resultFrom !== undefined ? { source: "bridge", resultFrom, resultOrdinal, resultSeq } : {}),
      },
    });
  }
  if (!pending.size) return true;
  const writes = [...pending.values()];
  const saved = store.saveBlobsAtomic(writes);
  if (saved.ok || writes.length === 1) return saved.ok;
  // An oversized or concurrently claimed result must not block its siblings.
  // Each retry still uses the store's locked, quota-checked transaction.
  let complete = true;
  for (const item of writes) {
    if (!store.saveBlob(item).ok) complete = false;
  }
  return complete;
}

export function collectBridgeResults(
  contents: GeminiContent[], from: number, responseCallByPart: ToolPairingIndex["responseCallByPart"],
  sequences: Map<GeminiPart, number>,
) {
  const results: ToolResult[] = [];
  const history = new Map<string, ToolResult[]>();
  for (let i = from; i < contents.length; i++) {
    for (const [index, part] of contents[i]!.parts.entries()) {
      if (!part[RESULT_ORDINAL]) continue;
      const id = responseCallByPart.get(i + ":" + index)?.originalId;
      if (id) history.set(id, []);
    }
  }
  // Include earlier receipts solely as evidence for IDs reused in the
  // appended suffix. Never admit the prefix to the write batch again.
  for (let i = history.size ? 0 : from; i < contents.length; i++) {
    for (const [index, part] of contents[i]!.parts.entries()) {
      const response = part.functionResponse;
      if (!response?.response) continue;
      const call = responseCallByPart.get(i + ":" + index);
      if (!call?.originalId || (i < from && !history.has(call.originalId))) continue;
      const issued = contents[call.index]!.parts.find(p => p.functionCall?.id?.trim() === call.originalId)?.functionCall;
      if (!issued) continue;
      const item = {
        id: call.originalId, name: issued.name, args: issued.args, text: formatGeminiToolResponseText(response.response),
        isError: isGeminiToolError(response.response), resultFrom: i, resultOrdinal: part[RESULT_ORDINAL],
        resultSeq: sequences.get(part),
        resultMeta: response.meta,
        resultValue: history.has(call.originalId) ? extractToolResultEnvelope(response.response).value : undefined,
      };
      history.get(call.originalId)?.push(item);
      if (i >= from) results.push(item);
    }
  }
  return { results, history };
}

export function captureBridgeResults(
  store: ISpineStore, conversationId: string, contents: GeminiContent[], from: number,
): boolean {
  if (from >= contents.length) return true;
  const { responseCallByPart } = pairToolResponses(contents);
  const { results, history } = collectBridgeResults(contents, from, responseCallByPart, bridgeResultSequences(contents));
  return captureToolResults(store, conversationId, results, history);
}
