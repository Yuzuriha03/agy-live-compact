import { tagOfficialSummary } from "dsh:planner";
import { sha256Hex } from "../cutter/encoding.js";
import { isCheckpointMessage } from "../economics/penro-fold.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import type { GeminiContent } from "../types.js";

// Keep the original content-addressed row across retries. Only a completed
// summary response can authorize a public DSH official:<id> for that row.
export function confirmOfficialBackup(
  store: ISpineStore, sessionId: string, refId: string, summary: string,
) {
  const blob = store.getScopedBlob(refId, sessionId, false);
  if (!blob || blob.kind !== "cut" || blob.toolName !== "native-compaction" ||
      refId !== "cut:official_" + blob.sha256.slice(0, 24)) return;
  const responseSha256 = sha256Hex(summary.trim());
  const suffix = sha256Hex(blob.sha256 + responseSha256).slice(0, 8);
  const target = "official:" + blob.createdAt + "-" + suffix;
  store.updateCheckpoint(sessionId, state => {
    const entries = state.officialBackups ??= [];
    if (entries.some(entry => entry.target === target)) return;
    entries.push({ target, refId, sha256: blob.sha256, responseSha256, summarySha256: responseSha256 });
  });
}

function summaryBody(text: string) {
  return text.trim()
    .replace(/^(?:<CONTEXT_SUMMARY>|<compacted-summary>|# Resuming from a compaction\r?\n)/, "")
    .replace(/(?:<\/CONTEXT_SUMMARY>|<\/compacted-summary>)$/, "")
    .trim().replace(/^<summary>([\s\S]*)<\/summary>$/, "$1").trim();
}

// AGY owns the transcript. Add the upstream pointer to its matching model
// request only, keeping the response stream and the original conversation intact.
export function projectOfficialBackups(
  store: ISpineStore, sessionId: string, contents: GeminiContent[],
) {
  const checkpoints = contents.filter(message => isCheckpointMessage(message).native);
  if (!checkpoints.length) return false;
  const entries = store.updateCheckpoint(sessionId, state => state.officialBackups);
  if (!entries?.length) return false;
  let changed = false;
  for (const message of checkpoints) {
    const part = message.parts[0]!;
    if (!part.text || part.thought || part.thoughtSignature) continue;
    const hash = sha256Hex(summaryBody(part.text));
    const entry = entries.findLast(row => row.responseSha256 === hash);
    if (!entry?.refId || entry.refId !== "cut:official_" + entry.sha256.slice(0, 24)) continue;
    const blob = store.getScopedBlob(entry.refId, sessionId, false);
    if (!blob || blob.sha256 !== entry.sha256 || blob.toolName !== "native-compaction") continue;
    const tagged = tagOfficialSummary({ summary: [part.text] }, "official-" + entry.target.slice(9) + ".txt");
    const pointer = tagged.summary[1];
    if (!pointer || typeof pointer === "string") continue;
    const closing = /(?:<\/CONTEXT_SUMMARY>|<\/compacted-summary>)\s*$/.exec(part.text);
    const end = closing?.index ?? part.text.length;
    part.text = part.text.slice(0, end) + "\n" + pointer.text + "\n" + part.text.slice(end);
    changed = true;
    const summarySha256 = sha256Hex(part.text);
    if (entry.summarySha256 !== summarySha256) {
      store.updateCheckpoint(sessionId, state => {
        const current = state.officialBackups?.find(row => row.target === entry.target && row.sha256 === entry.sha256);
        if (current) current.summarySha256 = summarySha256;
      });
    }
  }
  return changed;
}
