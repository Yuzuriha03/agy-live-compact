import { isGeminiToolError } from "../cutter/gemini-surface-session.js";
import { sha256Hex } from "../cutter/encoding.js";
import { isCheckpointMessage } from "../economics/penro-fold.js";
import {
  canReplayStoredPreview, extractToolResultEnvelope, policyToolName, type IngressInput,
} from "../economics/penro-ingress.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import type { GeminiContent, SessionRuntimeState } from "../types.js";

// Project only unambiguous, adjacent direct calls in this submission. DSH
// stops its bounded scan on an unavailable event, including a disputed pair.
export function revisionHistory(
  store: ISpineStore, sessionState: SessionRuntimeState, contents: GeminiContent[], index: number,
  callId: string, toolName: string, rawText: string,
): IngressInput["revisionHistory"] {
  if (index < 3 || toolName === "run_code" || rawText.length > 200000 || !/^\s*[[{]/.test(rawText)) return;
  const current = contents[index]?.parts[0]?.functionResponse;
  if (contents[index]?.parts.length !== 1 || current?.id !== callId || current.name !== toolName) return;
  const { conversationId } = sessionState;
  const nodes: number[] = [];
  const events = new Map<number, object>();
  let unique: Set<string> | undefined;
  function uniqueIds() {
    const ids = new Set<string>();
    if (store.getForkLineage(conversationId) || store.updateCheckpoint(conversationId, state => state.parentAgent)) {
      return ids;
    }
    const calls = new Set<string>();
    const repeated = new Set<string>();
    for (const message of contents) {
      for (const part of message.parts) {
        const call = part.functionCall?.id?.trim();
        if (call) {
          if (calls.has(call)) repeated.add(call);
          calls.add(call);
        }
        const id = part.functionResponse?.id?.trim();
        if (!id) continue;
        if (ids.has(id)) repeated.add(id);
        ids.add(id);
      }
    }
    for (const id of repeated) ids.delete(id);
    return ids;
  }

  function pair(seq: number) {
    const model = contents[seq - 1], receipt = contents[seq];
    if (!model || model.role !== "model" || model.interrupted || receipt?.parts.length !== 1) return;
    const calls = model.parts.filter(part => part.functionCall);
    const call = calls[0]?.functionCall;
    const result = receipt.parts[0]?.functionResponse;
    if (calls.length !== 1 || !call?.id || !unique?.has(call.id) || result?.id !== call.id ||
        result.name !== call.name || !result.response) return;
    const step = seq - 1;
    const name = policyToolName(call.name);
    const invocation = {
      seq: step, type: "tool/call",
      data: { callId: call.id, name, arguments: JSON.stringify(call.args ?? {}), step },
    };
    if (seq === index) {
      events.set(step, invocation);
      return;
    }
    const envelope = extractToolResultEnvelope(result.response);
    let text = envelope.text, meta = result.meta;
    if (!text || !envelope.field) return;
    if (text.includes("[shadow:ingress:" + call.id + "]\n[Live Compact ingress preview:")) {
      // The generated hint is not an observation. Only substitute the
      // scoped, integrity-checked original bound to this exact visible card.
      const blob = store.getScopedBlob("ingress:" + call.id, conversationId, false);
      if (!blob || blob.kind !== "ingress" || blob.refId !== "ingress:" + call.id || blob.rawText.length > 200000) return;
      const saved = JSON.parse(blob.metaJson);
      if (saved.previewSha256 !== sha256Hex(text)) return;
      if (meta?.liveCompact === undefined && saved.table !== undefined) {
        meta = { ...meta, liveCompact: { table: saved.table } };
      }
      const verified = canReplayStoredPreview(blob, store, {
        callId: call.id, toolName: call.name, toolArgs: call.args, sessionState,
        rawText: blob.rawText, explicitIsError: envelope.isError, resultValue: envelope.value, resultMeta: meta,
        resultFrom: seq, resultPositions: [seq], resultOrdinal: 0,
      });
      if (verified !== text) return;
      text = blob.rawText;
    }
    const message = {
      toolCallId: call.id, isError: isGeminiToolError(result.response), content: [{ type: "text", text }],
    };
    events.set(step, invocation);
    events.set(seq, {
      seq, type: "tool/result", surfaceOp: "append", sourceEventSeqs: [step], data: { step, meta, message },
    });
    nodes.push(seq);
  }
  return {
    seq: index, surface: { nodes },
    eventAt(seq) {
      try {
        unique ??= uniqueIds();
        if (!unique.has(callId)) return;
        if (events.has(seq)) return events.get(seq);
        const message = contents[seq];
        if (!message || isCheckpointMessage(message).isCheckpoint) return;
        if (seq === index - 1) pair(index);
        else if (message.parts.some(part => part.functionResponse)) pair(seq);
        else if (!message.parts.some(part => part.functionCall)) {
          return { seq, type: message.role === "model" ? "assistant/message" : "user/message" };
        }
        return events.get(seq);
      } catch {
        // History is optional. A stale binding or unavailable archive must
        // leave DSH free to price and publish the current snapshot.
        return;
      }
    },
  };
}
