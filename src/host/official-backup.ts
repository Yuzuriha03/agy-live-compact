import { tagOfficialSummary } from "dsh:planner";
import { sha256Hex } from "../cutter/encoding.js";
import { isCheckpointMessage } from "../economics/penro-fold.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import type { CheckpointState, GeminiContent, ShadowBlobRecord } from "../types.js";

export type OfficialBackup = NonNullable<CheckpointState["officialBackups"]>[number] & { inheritedFrom?: string };
type BackupStore = Pick<ISpineStore, "getScopedBlob"> &
  Partial<Pick<ISpineStore, "getForkLineage" | "getInheritedBlob" | "updateCheckpoint">>;

export function officialTargetFor(blob: Pick<ShadowBlobRecord, "createdAt" | "sha256">, responseSha256: string) {
  return "official:" + blob.createdAt + "-" + sha256Hex(blob.sha256 + responseSha256).slice(0, 8);
}

export function officialEntries(store: BackupStore, sessionId: string): OfficialBackup[] {
  const own = store.updateCheckpoint?.(sessionId, state => state.officialBackups);
  // Only verified lineage grants can supply the owner of an inherited row.
  const entries: OfficialBackup[] = Array.isArray(own)
    ? own.filter(row => row && typeof row === "object" && !("inheritedFrom" in row)) : [];
  for (const grant of store.getForkLineage?.(sessionId)?.grants ?? []) {
    if (!grant.officialTarget) continue;
    const entry = store.updateCheckpoint?.(grant.ownerId, state => state.officialBackups?.find(row =>
      row.target === grant.officialTarget && row.refId === grant.refId && row.sha256 === grant.sha256));
    if (entry?.responseSha256) entries.push({ ...entry, inheritedFrom: grant.ownerId });
  }
  return entries;
}

export function officialBlob(store: BackupStore, sessionId: string, entry: OfficialBackup) {
  const refId = entry.refId ?? entry.target;
  if (!entry.inheritedFrom) return store.getScopedBlob(refId, sessionId, false);
  if (!entry.responseSha256 || store.getScopedBlob(refId, sessionId, false)) return;
  const blob = store.getInheritedBlob?.(sessionId, refId);
  if (blob?.conversationId === entry.inheritedFrom && entry.target === officialTargetFor(blob, entry.responseSha256)) return blob;
}

// Keep the original content-addressed row across retries. Only a completed
// summary response can authorize a public DSH official:<id> for that row.
export function confirmOfficialBackup(
  store: ISpineStore, sessionId: string, refId: string, summary: string,
) {
  const blob = store.getScopedBlob(refId, sessionId, false);
  if (!blob || blob.kind !== "cut" || blob.toolName !== "native-compaction" ||
      refId !== "cut:official_" + blob.sha256.slice(0, 24)) return;
  const responseSha256 = sha256Hex(summary.trim());
  const target = officialTargetFor(blob, responseSha256);
  store.updateCheckpoint(sessionId, state => {
    const entries = state.officialBackups ??= [];
    if (entries.some(entry => entry.target === target)) return;
    entries.push({ target, refId, sha256: blob.sha256, responseSha256, summarySha256: responseSha256 });
  });
}

export function summaryBody(text: string) {
  if (text.trimStart().startsWith("# Resuming from a compaction")) {
    const bodies = [...text.matchAll(/<summary>([\s\S]*?)<\/summary>/g)];
    if (bodies.length === 1) return bodies[0]![1]!.trim();
  }
  return text.trim()
    .replace(/^(?:<CONTEXT_SUMMARY>|<compacted-summary>|# Resuming from a compaction\r?\n)/, "")
    .replace(/(?:<\/CONTEXT_SUMMARY>|<\/compacted-summary>)$/, "")
    .trim().replace(/^<summary>([\s\S]*)<\/summary>$/, "$1").trim();
}

// A child can have a different host wrapper. Check the exact generated
// footer and the inherited summary without updating its parent's receipt.
export function matchesOfficialSummary(entry: OfficialBackup, text: string) {
  if (entry.summarySha256 === sha256Hex(text)) return true;
  if (!entry.inheritedFrom || !entry.responseSha256) return false;
  const tagged = tagOfficialSummary({ summary: [""] }, "official-" + entry.target.slice(9) + ".txt");
  const pointer = tagged.summary[1];
  if (!pointer || typeof pointer === "string") return false;
  const footer = "\n" + pointer.text + "\n";
  const end = text.lastIndexOf(footer);
  if (end < 0 || !/^(?:<\/CONTEXT_SUMMARY>|<\/compacted-summary>)?\s*$/.test(text.slice(end + footer.length))) return false;
  return sha256Hex(summaryBody(text.slice(0, end) + text.slice(end + footer.length))) === entry.responseSha256;
}

// AGY owns the transcript. Add the upstream pointer to its matching model
// request only, keeping the response stream and the original conversation intact.
export function projectOfficialBackups(
  store: ISpineStore, sessionId: string, contents: GeminiContent[],
) {
  const checkpoints = contents.filter(message => isCheckpointMessage(message).native);
  if (!checkpoints.length) return false;
  const entries = officialEntries(store, sessionId);
  if (!entries?.length) return false;
  let changed = false;
  for (const message of checkpoints) {
    const part = message.parts[0]!;
    if (!part.text || part.thought || part.thoughtSignature) continue;
    const hash = sha256Hex(summaryBody(part.text));
    const matching = entries.filter(row => row.responseSha256 === hash);
    if (matching.length > 1 && matching.some(row => row.inheritedFrom)) continue;
    const entry = matching.at(-1);
    if (!entry?.refId || entry.refId !== "cut:official_" + entry.sha256.slice(0, 24)) continue;
    const blob = officialBlob(store, sessionId, entry);
    if (!blob || blob.sha256 !== entry.sha256 || blob.toolName !== "native-compaction") continue;
    const tagged = tagOfficialSummary({ summary: [part.text] }, "official-" + entry.target.slice(9) + ".txt");
    const pointer = tagged.summary[1];
    if (!pointer || typeof pointer === "string") continue;
    const closing = /(?:<\/CONTEXT_SUMMARY>|<\/compacted-summary>)\s*$/.exec(part.text);
    const end = closing?.index ?? part.text.length;
    part.text = part.text.slice(0, end) + "\n" + pointer.text + "\n" + part.text.slice(end);
    changed = true;
    const summarySha256 = sha256Hex(part.text);
    if (!entry.inheritedFrom && entry.summarySha256 !== summarySha256) {
      store.updateCheckpoint(sessionId, state => {
        const current = state.officialBackups?.find(row => row.target === entry.target && row.sha256 === entry.sha256);
        if (current) current.summarySha256 = summarySha256;
      });
    }
  }
  return changed;
}
