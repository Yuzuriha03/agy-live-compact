import fs from "node:fs";
import path from "node:path";
import { ensureSecureSpineDir } from "../config/settings.js";

const ONE_MIB = 1_048_576;

/**
 * Appends structured JSONL audit records under Shadow root matching dsh-live-compact v1.3.0:
 * - `spine-cuts.jsonl` (capped at 1 MiB of recent per-cut records)
 * - `spine-decisions.jsonl` (capped at 1 MiB of cut/skip decisions & subReasons)
 * - `spine-maintenance.jsonl` (capped at 1 MiB of turn-end maintenance events)
 *
 * v1.3.0 also records the first Shadow security fuse as a single
 * `{ phase: "shadow-fuse", stage, code }` decision row (upstream #144/#145).
 * That row is written through a direct append that does not re-enter the
 * secured-directory gate which just failed.
 */
export type ShadowFuseStage = "system-root" | "whoami" | "dir-acl" | "file-acl";
export type ShadowFuseCode = "EACCES" | "EPERM" | "ENOENT" | "ETIMEDOUT" | "EINVAL" | "EIO" | "ESHADOWACCESS";

const SHADOW_FUSE_STAGES: readonly ShadowFuseStage[] = ["system-root", "whoami", "dir-acl", "file-acl"];
const SHADOW_FUSE_CODES: readonly ShadowFuseCode[] = ["EACCES", "EPERM", "ENOENT", "ETIMEDOUT", "EINVAL", "EIO", "ESHADOWACCESS"];

export interface SpineShadowFuseDiagnostic {
  stage: ShadowFuseStage;
  code: ShadowFuseCode;
}

// Mirror upstream shadow-fuse sanitization: only known stages/codes persist,
// and never exception messages, command output, paths or account IDs.
function sanitizeShadowFuseDiagnostic(entry: SpineShadowFuseDiagnostic): SpineShadowFuseDiagnostic {
  return {
    stage: SHADOW_FUSE_STAGES.includes(entry.stage) ? entry.stage : "dir-acl",
    code: SHADOW_FUSE_CODES.includes(entry.code) ? entry.code : "ESHADOWACCESS",
  };
}

function appendBoundedJsonlDirect(
  shadowDir: string,
  fileName: string,
  record: Record<string, unknown>,
  capBytes = ONE_MIB
): boolean {
  try {
    const filePath = path.join(shadowDir, fileName);
    if (!fs.lstatSync(shadowDir).isDirectory()) return false;
    const existing = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.nlink !== 1)) return false;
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
    return true;
  } catch {
    // Non-blocking audit log write
    return false;
  }
}

function appendBoundedJsonl(shadowDir: string, fileName: string, record: Record<string, unknown>, capBytes = ONE_MIB): boolean {
  try {
    if (!ensureSecureSpineDir(shadowDir)) return false;
    return appendBoundedJsonlDirect(shadowDir, fileName, record, capBytes);
  } catch {
    // Non-blocking audit log write
    return false;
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
    stepEndSeq?: number;
    trigger?: "mid-turn" | "turn-end";
    tokensBefore?: number;
    tokensAfter?: number;
    saved?: number;
    rewrite?: number;
  } | {
    conversationKey: string;
    phase: "append-only";
    appendOnlyGuard: boolean;
    reason: string;
  } | {
    conversationKey: string;
    phase: "engine";
    trigger: "mid-turn" | "turn-end";
    stepEndSeq: number;
    engine: string;
    source: string;
    provider: string;
    model: string;
    appendOnlyGuard: boolean;
    cacheEconomicsActive: boolean;
    configuredTurnEndMinGain: number;
    effectiveTurnEndMinGain: number;
    gainGuardReason: string;
    maxRewriteRatio: number;
  }
): boolean {
  return appendBoundedJsonl(shadowDir, "spine-decisions.jsonl", entry, ONE_MIB);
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

/**
 * Record the first Shadow access fuse, matching upstream v1.3.0
 * (`shadow.js` `tripFuse` -> `appendDecision`):
 * `- { v: 1, ts, phase: "shadow-fuse", stage, code }` in `spine-decisions.jsonl`.
 *
 * The write deliberately bypasses `ensureSecureSpineDir`: the fuse trips
 * because securing the directory failed, and re-entering the gate would
 * suppress the only diagnostic. Returns false when the row could not be
 * persisted so callers can surface the upstream `process.emitWarning`
 * fallback. Exactly-once semantics belong to the caller (the circuit
 * breaker in settings.ts), mirroring upstream's fuse state transition.
 */
export function logSpineShadowFuseJsonl(shadowDir: string, entry: SpineShadowFuseDiagnostic): boolean {
  const { stage, code } = sanitizeShadowFuseDiagnostic(entry);
  return appendBoundedJsonlDirect(
    shadowDir,
    "spine-decisions.jsonl",
    { v: 1, phase: "shadow-fuse", stage, code },
    ONE_MIB
  );
}
