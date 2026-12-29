import { createGeminiDshSession } from "../cutter/gemini-surface-session.js";
import { isCheckpointMessage } from "../economics/penro-fold.js";
import type { GeminiContent, GeminiPart, SerializedSurfaceGroup, SpineCutRecord } from "../types.js";
import { evidenceBindings, type IngressProof } from "../upstream/penro-evidence.js";

// Only a successful ingress commit or a verified replay can mark a result.
// These object identities are private to one cloned Bridge request.
interface BoundPreview {
  sha256: string;
  resultFrom: number;
}
const previews = new WeakMap<GeminiPart, BoundPreview>();
export function markBoundPreview(part: GeminiPart, sha256: string, resultFrom: number, bytes: number) {
  // DSH gives all sources combined a 256 KiB read budget.
  if (bytes <= 256 * 1024 && Number.isSafeInteger(resultFrom) && resultFrom >= 0) {
    previews.set(part, { sha256, resultFrom });
  }
}

export interface ReplacementEvidence {
  cutId: string;
  cutSpanHash: string;
  proofs: Array<IngressProof & BoundPreview>;
}

// AGY sends the transcript again on each request. Record exactly the spans
// that the host actually replaced on this delivery, including nested cards.
// A checkpoint copied into the submitted text has no replacement edge.
export function trackReplacements(contents: GeminiContent[], conversationId: string) {
  if (!contents.some(row => row.parts.some(part => previews.has(part)))) return;
  const original = contents.slice();
  const positions = new Map<GeminiContent, number[]>();
  const events: object[] = [{ seq: 0, type: "request/context" }];
  const bindings = new Map<number, BoundPreview>();
  const cards = new Map<GeminiContent, { target: string; cutId: string; cutSpanHash: string }>();

  function projectOriginal() {
    const view = createGeminiDshSession(original, conversationId);
    for (const event of view.events) {
      const row = original[event.workingIndex]!;
      const ids = positions.get(row) ?? [];
      ids.push(event.seq);
      positions.set(row, ids);
      events.push({ ...event, surfaceOp: "append" });
      if (event.type !== "tool/result") continue;
      const binding = previews.get(row.parts[Number(event.data.resultPartIndex)]!);
      if (binding) bindings.set(event.seq, binding);
    }
  }

  function replace(span: GeminiContent[], card: GeminiContent, cut: SpineCutRecord) {
    const { cutId, cutSpanHash } = cut;
    if (!cutSpanHash?.startsWith("v3:") || cut.cardText !== card.parts[0]?.text) return;
    const { compactionId, foldId, isDeleted } = isCheckpointMessage(card);
    if (!compactionId || isDeleted) return;
    if (foldId ? cutId !== "fold_" + foldId + "_" + cutSpanHash.slice(-8) : cutId !== compactionId) return;
    if (!positions.size) projectOriginal();
    if (!span.length || span.some(row => !positions.has(row))) return;
    const shadowedSeqs = span.flatMap(row => positions.get(row)!);
    const start = shadowedSeqs[0]!, end = shadowedSeqs.at(-1)!;
    const price = events.length;
    events.push({
      seq: price, type: "compaction/prune",
      data: { shadowedSeqs, shadowedRange: { start, end } },
    });
    const target = foldId ? "fold:" + foldId : "cut:" + compactionId;
    const source = foldId ? { kind: "spine-fold", foldId, compactionId }
      : { kind: "spine-checkpoint", compactionId, backupName: target };
    const seq = events.length;
    events.push({
      seq, type: "user/message", data: { source }, sourceEventSeqs: [price, ...shadowedSeqs],
      surfaceOp: { op: "replace", startSeq: start, endSeq: end },
    });
    positions.set(card, [seq]);
    cards.set(card, { target, cutId, cutSpanHash });
  }

  function bind(visible: GeminiContent[], groups: SerializedSurfaceGroup[]) {
    if (!cards.size || visible.some(row => !positions.has(row))) return;
    const surface = { nodes: visible.flatMap(row => positions.get(row)!) };
    const session = { surface, eventAt: (seq: number) => events[seq] };
    for (const group of groups) {
      if (group.kind !== "summary" || group.messages.length !== 1) continue;
      const card = cards.get(visible[group.startIdx]!);
      if (!card) continue;
      const proofs = evidenceBindings(session, card.target);
      if (!proofs || proofs.some(proof => !bindings.has(proof.seq))) continue;
      // Persist only bounded hashes and positions, never tool text or arguments.
      group.messages[0]!.evidence = {
        cutId: card.cutId, cutSpanHash: card.cutSpanHash,
        proofs: proofs.map(proof => ({ ...proof, ...bindings.get(proof.seq)! })),
      };
    }
  }
  return { replace, bind };
}
