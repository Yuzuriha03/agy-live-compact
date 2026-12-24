import fs from "node:fs";
import path from "node:path";
import { ensureSecureSpineDir } from "../config/settings.js";

const ONE_MIB = 1_048_576;

/**
 * Appends structured JSONL audit records under Shadow root matching dsh-live-compact v1.2.0:
 * - `spine-cuts.jsonl` (capped at 1 MiB of recent per-cut records)
 * - `spine-decisions.jsonl` (capped at 1 MiB of cut/skip decisions & subReasons)
 * - `spine-maintenance.jsonl` (capped at 1 MiB of turn-end maintenance events)
 */
function appendBoundedJsonl(shadowDir: string, fileName: string, record: Record<string, unknown>, capBytes = ONE_MIB): void {
  try {
    if (!ensureSecureSpineDir(shadowDir)) return;
    const filePath = path.join(shadowDir, fileName);
    if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
      return;
    }
    const line = JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n";
    fs.appendFileSync(filePath, line, { encoding: "utf8", mode: 0o600 });

    const st = fs.statSync(filePath);
    if (st.size > capBytes) {
      const buf = fs.readFileSync(filePath);
      const keepFrom = Math.max(0, buf.length - Math.floor(capBytes * 0.75));
      let nlIdx = buf.indexOf(0x0a, keepFrom);
      if (nlIdx === -1) nlIdx = keepFrom;
      else nlIdx += 1;
      const trimmed = buf.subarray(nlIdx);
      const tmp = `${filePath}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, trimmed, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, filePath);
    }
  } catch {
    // Non-blocking audit log write
  }
}

export function logSpineCutJsonl(
  shadowDir: string,
  entry: {
    cutId: string;
    conversationKey: string;
    trigger: "mid-turn" | "turn-end" | "stage-fold";
    stepEndSeq?: number;
    pointerOnly: boolean;
    saved: number;
    rewrite: number;
  }
): void {
  appendBoundedJsonl(shadowDir, "spine-cuts.jsonl", entry, ONE_MIB);
}

export function logSpineDecisionJsonl(
  shadowDir: string,
  entry: {
    conversationKey: string;
    phase: "cut" | "cut-skip" | "stage-fold";
    result: "committed" | "skipped";
    reason: string;
    subReason?: string;
    trigger?: "mid-turn" | "turn-end";
    tokensBefore?: number;
    tokensAfter?: number;
    saved?: number;
    rewrite?: number;
  }
): void {
  appendBoundedJsonl(shadowDir, "spine-decisions.jsonl", entry, ONE_MIB);
}

export function logSpineMaintenanceJsonl(
  shadowDir: string,
  entry: {
    conversationKey: string;
    operation: string;
    status: "deferred" | "completed" | "cancelled" | "failed";
    cuts?: number;
    evicted?: number;
    reason?: string;
  }
): void {
  const sanitizedReason = entry.reason ? entry.reason.slice(0, 200) : undefined;
  appendBoundedJsonl(
    shadowDir,
    "spine-maintenance.jsonl",
    {
      ...entry,
      ...(sanitizedReason ? { reason: sanitizedReason } : {}),
    },
    ONE_MIB
  );
}

export function writeSpineStatsSnapshot(shadowDir: string, stats: unknown): void {
  try {
    if (!ensureSecureSpineDir(shadowDir)) return;
    const filePath = path.join(shadowDir, "spine-stats.json");
    if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) return;
    const tmp = `${filePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(stats, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch {
    // Non-blocking snapshot write
  }
}
