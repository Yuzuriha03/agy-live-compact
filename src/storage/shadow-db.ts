import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { processExists } from "../bridge/lifecycle.js";
import { ensureSecureSpineDir, isShadowSecurityTripped } from "../config/settings.js";
import { sha256Hex } from "../cutter/encoding.js";
import { estimateTokens } from "../cutter/token-estimator.js";
import { withSearchRecord } from "../host/shadow-search.js";
import type {
  ArchiveKind,
  ArchivePointer,
  CheckpointState,
  CompactMode,
  LiveCompactSettings,
  PendingStageFoldRecord,
  ReadSliceOptions,
  ReadSliceResult,
  SearchMatchItem,
  SessionRuntimeState,
  ShadowBlobRecord,
  SpineCutRecord,
  SpineStatsSummary,
} from "../types.js";
import { writeSpineStatsSnapshot } from "./jsonl-logs.js";
import {
  hasPruneMarker,
  prunedTextContradictsOriginal,
  verifyRawText,
} from "../upstream/raw.js";
import { validArchiveId, validId } from "../upstream/penro-ids.js";
import { searchShadow } from "../upstream/shadow-search.js";
import upstream from "../upstream/source.json" with { type: "json" };
import {
  type SqliteDatabaseLike,
  toFts5PhraseQuery,
  tryOpenNodeSqlite,
} from "./sqlite-compat.js";

const RRF_K = 60;
const SCHEMA_VERSION = 322;
export const ENGINE_VERSION = upstream.version;

type GatewayLeaseOwner = { pid: number; instance: string };
type GatewayLease = GatewayLeaseOwner & { until: number };

function missingLeaseOwner(pid: unknown, instance: unknown, until: unknown): boolean {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 &&
    typeof instance === "string" && instance.trim().length > 0 &&
    typeof until === "number" && Number.isSafeInteger(until) && until > 0 && !processExists(pid);
}

export interface SaveBlobsAtomicResultItem {
  refId: string;
  sha256: string;
  byteLen: number;
  tokenEst: number;
}

export interface AtomicStoreWriteResult {
  ok: boolean;
  results?: SaveBlobsAtomicResultItem[];
  saved?: string[];
  reason?: string;
}

interface PreparedBlobWrite {
  input: SaveBlobInput;
  canonicalConv: string;
  clean: string;
  byteLen: number;
  sha256: string;
  tokenEst: number;
  metaJson: string;
  totalBytes: number;
  status: "insert" | "same";
}

// Match the line numbers and UTF-16 column offsets accepted by readArchive.
// A native checkpoint can contain several tool results on one long JSON line.
function searchableText(blob: ShadowBlobRecord): string {
  return /^(?:cut|official):/.test(blob.refId) ? blob.rawText.replace(/^# spine-session [^\n]*\n/, "") : blob.rawText;
}

// DSH matches lowercased text, but read slices the original UTF-16 string.
// A lowercase expansion (e.g. İ → i + combining dot) can shift both ends.
function originalMatchRange(text: string, needle: string) {
  const folded = text.toLowerCase();
  const at = folded.indexOf(needle);
  const end = at + needle.length;
  if (folded.length === text.length) return { start: at, end };
  let foldedOffset = 0;
  let originalOffset = 0;
  let start = 0;
  for (const char of text) {
    if (foldedOffset <= at) start = originalOffset;
    foldedOffset += char.toLowerCase().length;
    originalOffset += char.length;
    if (foldedOffset >= end) break;
  }
  return { start, end: originalOffset };
}

export function literalHits(blob: ShadowBlobRecord, query: string, limit: number): SearchMatchItem[] {
  if (!query || query.includes("\0") || limit <= 0) return [];
  const body = searchableText(blob);
  const { matches } = withSearchRecord(blob, body, dir => searchShadow({
    dir, pattern: query, limit, ignoreCase: true, maxFileBytes: Math.max(1, blob.byteLen),
  }));
  if (!matches.length) return [];
  // DSH returns a 400-character excerpt. Use its line number to recover the
  // full original for read's UTF-16 column, including quoted header lines.
  const lines = body.split("\n");
  const needle = query.toLowerCase();
  return matches.map(({ line }) => {
    const text = lines[line - 1]!;
    const match = originalMatchRange(text, needle);
    let column = match.end > 240 ? Math.max(0, match.start - 72) : 0;
    if (column && /[\uDC00-\uDFFF]/.test(text[column]!)) column--;
    const end = Math.min(text.length, Math.max(column + 240, match.end));
    const excerpt = text.slice(column, end);
    return {
      refId: blob.refId, kind: blob.kind, toolName: blob.toolName, filePath: blob.filePath,
      query, line, ...(column ? { column } : {}), rrfScore: 0,
      snippet: (column ? "…" : "") + (excerpt.isWellFormed() ? excerpt : excerpt.slice(0, -1)) +
        (end < text.length ? "…" : ""),
      byteLen: blob.byteLen, tokenEst: blob.tokenEst,
    };
  });
}

function hitKey(hit: SearchMatchItem): string {
  return hit.refId + ":" + hit.line + (hit.column ? ":" + hit.column : "");
}

function directHit(blob: ShadowBlobRecord, query: string): SearchMatchItem {
  const body = searchableText(blob);
  const snippet = body.length > 1200
    ? body.slice(0, 1200).toWellFormed() + ' …[use action="read" for remaining lines]'
    : body;
  return {
    refId: blob.refId, kind: blob.kind, toolName: blob.toolName, filePath: blob.filePath,
    query, line: 1, rrfScore: 2, snippet, byteLen: blob.byteLen, tokenEst: blob.tokenEst,
  };
}

// Only an exact ID gets direct lookup priority. Whitespace is significant
// in the literal queries, including a padded spelling of an existing ID.
function directMatches(
  queries: string[], priorityId: string | undefined, cap: number,
  lookup: (ref: string) => ShadowBlobRecord | undefined, acceptRef?: (ref: string) => boolean,
) {
  const results: SearchMatchItem[] = [];
  const seen = new Set<string>();
  for (const id of [priorityId?.trim(), ...queries]) {
    if (results.length >= cap) break;
    if (!id || id !== id.trim() || isSequencedRawRef(id)) continue;
    const clean = id.replace(/^(?:ingress|raw):/, "");
    const blob = validArchiveId("ingress", clean)
      ? lookup("ingress:" + clean) ?? lookup("raw:" + clean)
      : lookup(id);
    if (!blob || (acceptRef && !acceptRef(blob.refId))) continue;
    const hit = directHit(blob, id);
    const key = hitKey(hit);
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(hit);
  }
  return { results, seen };
}

// Hook steps and Bridge surface sequences occupy separate namespaces.
// Neither internal suffix is a public target or a fork grant key.
export function parseRawToolRef(refId: string): { id: string; step?: number; resultSeq?: number } | undefined {
  const match = /^raw:([^#]+)(?:#([SB])(0|[1-9][0-9]*))?$/.exec(refId);
  if (!match || !validArchiveId("ingress", match[1])) return undefined;
  if (match[2] === undefined) return { id: match[1] };
  const position = Number(match[3]);
  if (!Number.isSafeInteger(position)) return undefined;
  if (match[2] === "S") return { id: match[1], step: position };
  return position > 0 ? { id: match[1], resultSeq: position } : undefined;
}

function isSequencedRawRef(refId: string): boolean {
  return refId.trimStart().startsWith("raw:") && refId.includes("#");
}

function validRawStep(refId: string, kind: ArchiveKind, meta?: Record<string, unknown>): boolean {
  if (!isSequencedRawRef(refId)) return true;
  const parsed = parseRawToolRef(refId);
  if (!parsed || kind !== "cut" || meta?.rawToolResult !== true) return false;
  if (parsed.resultSeq !== undefined) {
    return meta.source === "bridge" && meta.stepIdx === undefined && meta.resultSeq === parsed.resultSeq &&
      typeof meta.resultFrom === "number" && Number.isSafeInteger(meta.resultFrom) && meta.resultFrom >= 0 &&
      typeof meta.resultOrdinal === "number" && Number.isSafeInteger(meta.resultOrdinal) && meta.resultOrdinal >= 0;
  }
  return parsed.step !== undefined && meta.source !== "bridge" && meta.stepIdx === parsed.step &&
    (meta.resultFrom === undefined || meta.resultFrom === parsed.step);
}

function verifyUpstreamRawToolText(
  dbPath: string,
  refId: string,
  text: string,
  sha256: string,
  byteLen: number
): boolean {
  const toolCallId = parseRawToolRef(refId)?.id ?? refId.replace(/^raw:/, "");
  return verifyRawText({ ok: true, path: dbPath, sha256, bytes: byteLen, toolCallId }, text).ok;
}

function isRawToolArchive(refId: string, meta?: Record<string, unknown>): boolean {
  return refId.startsWith("raw:") || meta?.rawToolResult === true;
}

// penro-vault.js loadArchive() checks the metadata identity binding in addition
// to body byte length and digest. Accept an archived alias owner after a
// non-destructive session-alias merge.
function matchesArchiveRecord(
  blob: ShadowBlobRecord,
  refId: string,
  conversationId: string,
  store: Pick<ISpineStore, "resolveCanonicalSessionId">
): boolean {
  if (blob.conversationId !== conversationId || blob.refId !== refId) return false;
  if (Buffer.byteLength(blob.rawText, "utf8") !== blob.byteLen) return false;
  if (sha256Hex(blob.rawText) !== blob.sha256) return false;
  try {
    const meta = JSON.parse(blob.metaJson || "{}");
    if (!validRawStep(refId, blob.kind, meta)) return false;
    if (isSequencedRawRef(refId) &&
        (meta.target !== refId || !meta.sid || meta.sha256 !== blob.sha256 || meta.bytes !== blob.byteLen)) return false;
    if (meta.target !== undefined && meta.target !== refId) return false;
    if (meta.sha256 !== undefined && meta.sha256 !== blob.sha256) return false;
    if (meta.bytes !== undefined && meta.bytes !== blob.byteLen) return false;
    if (meta.sid !== undefined && meta.sid !== conversationId &&
        (typeof meta.sid !== "string" || !meta.sid || store.resolveCanonicalSessionId(meta.sid) !== conversationId)) return false;
  } catch {
    return false;
  }
  if (isRawToolArchive(refId)) {
    return verifyUpstreamRawToolText(refId, refId, blob.rawText, blob.sha256, blob.byteLen);
  }
  return true;
}

function candidateRefs(refId: string): string[] {
  const trimmed = refId.trim();
  // penro-vault.js lookup(): bare <toolCallId> resolves ingress first, then raw.
  return trimmed.includes(":")
    ? [trimmed]
    : [`ingress:${trimmed}`, `raw:${trimmed}`];
}

function protectedArchiveRefs(
  cuts: Array<{ cutId: string; conversationKey: string; cardText: string }>,
  blobs: Array<{ conversationId: string; refId: string; metaJson: string }>
): Set<string> {
  const pairs = new Set<string>();
  for (const cut of cuts) {
    const ck = cut.conversationKey;
    if (cut.cutId.startsWith("fold_") && !cut.cutId.startsWith("fold_ack_")) {
      // Stage-fold ledger IDs are fold_<uuid>_<spanhash8>; match the exact
      // fold:<uuid> blob whose target appears in the card or ledger prefix.
      for (const b of blobs) {
        const foldUuid = b.refId.startsWith("fold:") ? b.refId.slice(5) : "";
        if (foldUuid && b.conversationId === ck && cut.cutId.startsWith("fold_" + foldUuid + "_")) {
          pairs.add(ck + "\0" + b.refId);
        }
      }
    } else if (!cut.cutId.startsWith("fold_ack_")) {
      pairs.add(ck + "\0cut:" + cut.cutId);
    }
    for (const m of cut.cardText.matchAll(/\[shadow:(ingress|cut|fold):([^\]\s]+)\]/g)) {
      pairs.add(ck + "\0" + m[1] + ":" + m[2]);
    }
    for (const m of cut.cardText.matchAll(/\[shadow:raw:([^\]\s]+)\]/g)) {
      pairs.add(ck + "\0raw:" + m[1]);
    }
  }
  for (const b of blobs) {
    if (b.refId.startsWith("cut:") && pairs.has(b.conversationId + "\0" + b.refId)) {
      // Early raw captures predate their eventual cut. The cut owns the
      // reference so the original's immutable identity never has to change.
      try {
        const refs = JSON.parse(b.metaJson).rawRefs;
        if (Array.isArray(refs)) {
          for (const ref of refs) {
            if (typeof ref === "string" && /^(?:raw|ingress):/.test(ref)) pairs.add(b.conversationId + "\0" + ref);
          }
        }
      } catch {}
    }
    if (!b.refId.startsWith("raw:")) continue;
    try {
      const cutId = JSON.parse(b.metaJson).cutId;
      if (typeof cutId === "string" && pairs.has(b.conversationId + "\0cut:" + cutId)) {
        pairs.add(b.conversationId + "\0" + b.refId);
      }
    } catch {}
  }
  for (let pass = 0; pass < blobs.length + 1; pass++) {
    const before = pairs.size;
    for (const b of [...blobs].reverse()) {
      if (!pairs.has(b.conversationId + "\0" + b.refId)) continue;
      // Protect cited originals from surviving archives (cards and catalogs).
      for (const m of b.metaJson.matchAll(/fold:([a-f0-9-]{36})/g)) {
        pairs.add(b.conversationId + "\0fold:" + m[1]);
      }
      for (const m of b.metaJson.matchAll(/\[shadow:(ingress|cut|fold):([^\]\s"\\]+)\]/g)) {
        pairs.add(b.conversationId + "\0" + m[1] + ":" + m[2]);
      }
      for (const m of b.metaJson.matchAll(/\[shadow:raw:([^\]\s"\\]+)\]/g)) {
        pairs.add(b.conversationId + "\0raw:" + m[1]);
      }
    }
    if (pairs.size === before) break;
  }
  return pairs;
}

export interface ForkGrant {
  ownerId: string;
  refId: string;
  officialTarget?: string;
  sha256: string;
  metaSha256: string;
  step: number;
}

export interface ForkLineage {
  parentId: string;
  boundary: number;
  grants: ForkGrant[];
}

export interface SaveBlobInput {
  refId: string;
  conversationId: string;
  kind: ArchiveKind;
  toolName: string;
  filePath?: string;
  rawText: string;
  isError?: boolean;
  meta?: Record<string, unknown>;
}

type CutHistoryRow = Pick<SpineCutRecord, "triggerType" | "savedTokens" | "rewriteTokens" | "createdAt">;

export interface CutHistory {
  readonly count: number;
  readonly lastId: number | string | undefined;
  includesPrefix(previous: Pick<CutHistory, "count" | "lastId">): boolean;
  read(from: number, to: number): CutHistoryRow[];
}

export interface ISpineStore {
  readonly backend: SpineStatsSummary["backend"];
  readonly dbPath: string;
  bindSessionAlias(aliasKey: string, canonicalId: string): void;
  resolveCanonicalSessionId(rawId?: string): string;
  hasSession(id: string): boolean;
  recentSessions(): Array<{ sessionId: string; updatedAt: number }>;
  sessionIngress(id: string): { offloads: number; savedTokens: number };
  recentArchivePointers(id: string): ArchivePointer[];
  updateCheckpoint<T>(id: string, update: (state: CheckpointState) => T): T;
  getForkLineage(childId: string): ForkLineage | undefined;
  saveForkLineage(childId: string, lineage: ForkLineage, backfill?: boolean | "replay"): boolean;
  getInheritedBlob(childId: string, refId: string): ShadowBlobRecord | undefined;
  findConversationByRef(refId: string): string | undefined;
  getScopedBlob(refId: string, conversationId: string, countRecall?: boolean): ShadowBlobRecord | undefined;
  listRawToolResults(conversationId: string, callId: string): ShadowBlobRecord[];
  saveBlob(input: SaveBlobInput): { ok: boolean; sha256: string; byteLen: number; tokenEst: number; reason?: string };
  saveBlobsAtomic(inputs: SaveBlobInput[]): AtomicStoreWriteResult;
  commitFold(session: SessionRuntimeState, expected: string, blobs: SaveBlobInput[], fold?: PendingStageFoldRecord): void;
  saveCutWithBlobs(cut: SpineCutRecord, blobs: SaveBlobInput[]): AtomicStoreWriteResult;
  deleteBlob(refId: string, conversationId: string): boolean;
  readSlice(opts: ReadSliceOptions): ReadSliceResult;
  findMatches(
    queries: string[],
    conversationId?: string,
    maxMatches?: number,
    priorityToolCallId?: string,
    acceptRef?: (refId: string) => boolean
  ): SearchMatchItem[];
  recordCut(cut: SpineCutRecord): void;
  listCuts(conversationKey: string): SpineCutRecord[];
  cutHistory(id: string): CutHistory;
  savePendingStageFold(fold: PendingStageFoldRecord): void;
  getPendingStageFold(foldId: string): PendingStageFoldRecord | undefined;
  listUnboundStageFolds(conversationId: string): PendingStageFoldRecord[];
  markStageFoldBound(foldId: string): void;
  bindStageFold(foldId: string, cuts: SpineCutRecord[]): void;
  getSessionState(conversationId: string, defaultMode?: CompactMode): SessionRuntimeState;
  commitRecall(expected: SessionRuntimeState, feedback?: string): boolean;
  upsertSessionState(state: SessionRuntimeState): void;
  touchGatewayLease(conversationId: string, ttlMs: number, defaultMode?: CompactMode, owner?: GatewayLeaseOwner): SessionRuntimeState;
  releaseGatewayLease(conversationId: string, expectedUntil: number, instance?: string): void;
  evictToBudget(
    maxBytes: number,
    protectedConversationId?: string
  ): { ok: boolean; evictedCount: number; remainingBytes: number };
  getStats(settings: LiveCompactSettings): SpineStatsSummary;
  close(): void;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function isValidForkSessionId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    validId(id) &&
    id === id.trim() &&
    id !== "." &&
    id !== "__doctor__"
  );
}

function isValidForkRefId(refId: unknown): refId is string {
  if (
    typeof refId !== "string" ||
    refId.length > 300 ||
    refId !== refId.trim() ||
    refId.includes("\0") ||
    refId === "fold:index"
  ) return false;
  const match = /^(ingress|cut|fold):(.+)$/.exec(refId);
  return Boolean(match?.[1] && match[2] !== undefined && validArchiveId(match[1], match[2]));
}

// Raw references are internal grant keys, never public checkpoint targets.
function isValidForkGrantRefId(refId: unknown): refId is string {
  if (typeof refId === "string" && refId.startsWith("raw:")) {
    const id = refId.slice(4);
    return validArchiveId("ingress", id) && !id.split("|").includes(".");
  }
  return isValidForkRefId(refId);
}

export function isForkRawOriginal(blob: ShadowBlobRecord, step: number): boolean {
  const meta = JSON.parse(blob.metaJson);
  return blob.kind === "cut" && meta.rawToolResult === true &&
    (meta.stepIdx === undefined || meta.stepIdx === step) &&
    meta.preview === undefined && !/\[shadow:[^\]\r\n]+\]\r?\n\[Live Compact ingress preview:/.test(blob.rawText) &&
    !/^\s*\[shadow:[^\]\r\n]+\]\s*$/.test(blob.rawText);
}

function archivePointers(
  rows: Array<ArchivePointer & { metaJson?: string }>, checkpoint?: CheckpointState,
): ArchivePointer[] {
  const pointers: ArchivePointer[] = [];
  for (const row of rows) {
    if (!isValidForkRefId(row.target)) continue;
    let target = row.target;
    if (target.startsWith("cut:official_") && row.metaJson) {
      try {
        const meta = JSON.parse(row.metaJson);
        if (meta.officialBackup === true) {
          const confirmed = checkpoint?.officialBackups?.findLast(entry =>
            entry.refId === row.target && entry.sha256 === meta.sha256);
          if (!confirmed || !/^official:\d+-[a-f0-9]{8}$/.test(confirmed.target)) continue;
          target = confirmed.target;
        }
      } catch {
        continue;
      }
    }
    pointers.push({ target, tool: row.tool.slice(0, 64), bytes: row.bytes });
    if (pointers.length === 12) break;
  }
  return pointers;
}

type ForkCanonicalResolver = (rawId: unknown) => string | undefined;

function createForkCanonicalResolver(store: Pick<ISpineStore, "resolveCanonicalSessionId">): {
  resolve: ForkCanonicalResolver;
  isSelfCanonical: (id: string) => boolean;
} {
  const cache = new Map<string, string | undefined>();
  const resolve: ForkCanonicalResolver = (rawId: unknown): string | undefined => {
    if (!isValidForkSessionId(rawId)) return undefined;
    if (cache.has(rawId)) return cache.get(rawId);
    const resolved = store.resolveCanonicalSessionId(rawId);
    const result = isValidForkSessionId(resolved) ? resolved : undefined;
    cache.set(rawId, result);
    return result;
  };
  return { resolve, isSelfCanonical: id => resolve(id) === id };
}

// Structural validation only. Ancestor authorization and blob digests are
// checked separately against the store's current immutable lineage chain.
function normalizeForkLineage(childId: string, value: unknown): ForkLineage | undefined {
  if (!childId || !value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const parentId = raw.parentId;
  const boundary = raw.boundary;
  if (
    !isValidForkSessionId(parentId) ||
    parentId === childId ||
    typeof boundary !== "number" ||
    !Number.isSafeInteger(boundary) ||
    boundary < 0 ||
    !Array.isArray(raw.grants)
  ) return undefined;

  const grants: ForkGrant[] = [];
  const seenRefs = new Set<string>();
  for (const entry of raw.grants) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const g = entry as Record<string, unknown>;
    const ownerId = g.ownerId;
    const refId = g.refId;
    const officialTarget = g.officialTarget;
    const sha256 = g.sha256;
    const metaSha256 = g.metaSha256;
    const step = g.step;
    if (
      !isValidForkSessionId(ownerId) ||
      ownerId === childId ||
      !isValidForkGrantRefId(refId) ||
      (officialTarget !== undefined && (typeof officialTarget !== "string" ||
        !/^official:\d+-[a-f0-9]{8}$/.test(officialTarget) || !refId.startsWith("cut:official_"))) ||
      typeof sha256 !== "string" ||
      !SHA256_HEX_RE.test(sha256) ||
      typeof metaSha256 !== "string" ||
      !SHA256_HEX_RE.test(metaSha256) ||
      typeof step !== "number" ||
      !Number.isSafeInteger(step) ||
      step < 0 ||
      step >= boundary
    ) return undefined;
    // One inherited tool occurrence can authorize only one original.
    const toolKey = refId.replace(/^raw:/, "ingress:");
    if (seenRefs.has(toolKey)) return undefined;
    seenRefs.add(toolKey);
    grants.push({ ownerId, refId, sha256: sha256.toLowerCase(), metaSha256: metaSha256.toLowerCase(), step,
      ...(officialTarget !== undefined && { officialTarget }) });
  }
  return { parentId, boundary, grants };
}

function canonicalizeForkLineageInput(
  resolveCanonical: ForkCanonicalResolver,
  rawChildId: unknown,
  value: unknown
): { childId: string; lineage: ForkLineage } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const childId = resolveCanonical(rawChildId);
  const parentId = resolveCanonical(raw.parentId);
  if (!childId || !parentId) return undefined;

  if (!Array.isArray(raw.grants)) return undefined;
  const canonicalGrants: Array<Record<string, unknown>> = [];
  for (const entry of raw.grants) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const g = entry as Record<string, unknown>;
    const ownerId = resolveCanonical(g.ownerId);
    if (!ownerId) return undefined;
    canonicalGrants.push({
      ownerId,
      refId: g.refId,
      officialTarget: g.officialTarget,
      sha256: g.sha256,
      metaSha256: g.metaSha256,
      step: g.step,
    });
  }
  const lineage = normalizeForkLineage(childId, {
    parentId,
    boundary: raw.boundary,
    grants: canonicalGrants,
  });
  return lineage ? { childId, lineage } : undefined;
}

function sameForkLineage(a: ForkLineage, b: ForkLineage): boolean {
  const keys = (l: ForkLineage) =>
    l.grants
      .map(g => `${g.refId}\0${g.ownerId}\0${g.sha256}\0${g.metaSha256}\0${g.step}\0${g.officialTarget ?? ""}`)
      .sort();
  return JSON.stringify([a.parentId, a.boundary, keys(a)]) ===
    JSON.stringify([b.parentId, b.boundary, keys(b)]);
}

// v1.3.2 recorded the fork boundary and ordinary grants, but had no field
// for official backups. A backfill can only append that missing class once.
function canBackfill(existing: ForkLineage, next: ForkLineage, mode: true | "replay") {
  if (next.grants.length <= existing.grants.length) return false;
  if (mode === true) {
    return sameForkLineage(existing, { ...next, grants: next.grants.filter(grant => !grant.officialTarget) });
  }
  // Bridge can add only the archive of a verified wire replacement. Keep
  // every grant (including its original digest) and the fork boundary fixed.
  const count = existing.grants.length;
  return sameForkLineage(existing, { ...next, grants: next.grants.slice(0, count) }) &&
    next.grants.slice(count).every(grant => !grant.officialTarget &&
      (grant.refId.startsWith("fold:") || grant.refId.startsWith("cut:c_")));
}

type ForkLineageLookup = (canonicalId: string) => ForkLineage | undefined;

function validateForkLineageAuthorization(
  childId: string,
  lineage: ForkLineage,
  lookup: ForkLineageLookup,
  isSelfCanonical: (id: string) => boolean
): boolean {
  if (!isSelfCanonical(childId) || lineage.parentId === childId || !isSelfCanonical(lineage.parentId)) return false;
  const visited = new Set<string>([childId]);
  const ancestors = new Set<string>();
  let cursor = lineage.parentId;
  for (;;) {
    if (visited.has(cursor) || !isSelfCanonical(cursor)) return false;
    visited.add(cursor);
    ancestors.add(cursor);
    const link = lookup(cursor);
    if (!link) break;
    cursor = link.parentId;
  }

  const directParentLineage = lookup(lineage.parentId);
  let parentGrantsByRef: Map<string, ForkGrant> | undefined;
  for (const grant of lineage.grants) {
    if (!ancestors.has(grant.ownerId)) return false;
    if (grant.ownerId !== lineage.parentId) {
      // Pass-through must match the direct parent's own immutable grant,
      // including the shared inherited-prefix step (not a later local step).
      parentGrantsByRef ??= new Map((directParentLineage?.grants ?? []).map(g => [g.refId, g]));
      const authorized = parentGrantsByRef.get(grant.refId);
      if (
        !authorized ||
        authorized.ownerId !== grant.ownerId ||
        authorized.officialTarget !== grant.officialTarget ||
        authorized.sha256 !== grant.sha256 ||
        authorized.metaSha256 !== grant.metaSha256 ||
        authorized.step !== grant.step
      ) return false;
    }
  }
  return true;
}

function verifiedForkGrantBlob(
  store: Pick<ISpineStore, "getScopedBlob">,
  grant: ForkGrant
): ShadowBlobRecord | undefined {
  // getScopedBlob(countRecall=false) already enforces strict owner scope and
  // matchesArchiveRecord (byte length, body sha256 and meta identity). Only
  // pin the expected body digest and exact metaJson digest here.
  const blob = store.getScopedBlob(grant.refId, grant.ownerId, false);
  if (!blob || blob.conversationId !== grant.ownerId || blob.refId !== grant.refId) return undefined;
  if (blob.sha256 !== grant.sha256) return undefined;
  if (sha256Hex(blob.metaJson) !== grant.metaSha256) return undefined;
  if (grant.officialTarget && (blob.toolName !== "native-compaction" || blob.kind !== "cut" ||
      blob.refId !== "cut:official_" + blob.sha256.slice(0, 24) ||
      JSON.parse(blob.metaJson).officialBackup !== true)) return undefined;
  if (grant.refId.startsWith("raw:") && !isForkRawOriginal(blob, grant.step)) return undefined;
  return blob;
}

export function defaultSessionState(
  conversationId: string,
  mode: CompactMode = "fusion"
): SessionRuntimeState {
  return {
    conversationId,
    mode,
    gatewayActiveUntil: 0,
    totalTokensEst: 0,
    prevMeasuredTokens: 0,
    transcriptByteCursor: 0,
    stepCountEst: 0,
    recallCount: 0,
    archiveCount: 0,
    lastFoldNoticeStep: -100,
    lastFoldTokensEst: 0,
    consecutiveFoldFailures: 0,
    foldRetryNotBeforeMs: 0,
    lastMidTurnAttemptStep: -100,
    lastCutStep: -100,
    lastCutTokensEst: 0,
    lastTurnAnchorFp: "",
    rollingWindowStartStep: 0,
    rollingCutCount: 0,
    rollingRewriteTokens: 0,
    lastSeenOfficialCompactionFp: "",
    skipNextCutForOfficialCompaction: false,
    lastOfficialCompactionMs: 0,
    shadowWarnedOnce: false,
    penroStateJson: "",
    surfaceGroupsJson: "",
    updatedAt: Date.now(),
  };
}

// The upstream reader awaits linked evidence. Apply feedback only to the
// projection it read and keep unrelated counters from the current row.
function applyRecall(current: SessionRuntimeState, expected: SessionRuntimeState, feedback?: string): boolean {
  if (current.conversationId !== expected.conversationId || current.surfaceGroupsJson !== expected.surfaceGroupsJson) return false;
  if (feedback !== undefined) {
    if (current.penroStateJson !== expected.penroStateJson) return false;
    current.penroStateJson = feedback;
  }
  current.recallCount++;
  return true;
}

export function parseRecallRef(rawRef: string): {
  lookupCandidates: string[];
  lineRange?: { start: number; end: number };
  catalogOnly: boolean;
} {
  let cleaned = rawRef.trim();
  if (cleaned.startsWith("[shadow:") && cleaned.endsWith("]")) {
    cleaned = cleaned.slice(8, -1);
  }
  const atConvIdx = cleaned.indexOf("@conv:");
  if (atConvIdx !== -1) {
    cleaned = cleaned.slice(0, atConvIdx);
  }
  const atRootIdx = cleaned.indexOf("@root:");
  if (atRootIdx !== -1) {
    cleaned = cleaned.slice(0, atRootIdx);
  }

  let catalogOnly = false;
  if (cleaned.endsWith(":catalog")) {
    catalogOnly = true;
    cleaned = cleaned.slice(0, -8);
  }

  let lineRange: { start: number; end: number } | undefined;
  const hashMatch = cleaned.match(/^(.*)#L(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch) {
    cleaned = hashMatch[1] ?? cleaned;
    const s = Math.max(1, Number.parseInt(hashMatch[2] ?? "1", 10));
    const e = hashMatch[3] ? Math.max(s, Number.parseInt(hashMatch[3], 10)) : s;
    lineRange = { start: s, end: e };
  }

  const lookupCandidates = isSequencedRawRef(cleaned) ? [] : candidateRefs(cleaned);
  return { lookupCandidates, lineRange, catalogOnly };
}

function extractSavedTokensFromMeta(metaJson: string): number {
  try {
    const m = JSON.parse(metaJson || "{}") as { savedTokens?: unknown };
    return typeof m.savedTokens === "number" && Number.isFinite(m.savedTokens) && m.savedTokens > 0
      ? Math.round(m.savedTokens)
      : 0;
  } catch {
    return 0;
  }
}

// Keep cumulative counts permanently, but bound replay detection per session.
// Only rotated archives need receipts. Current and legacy blobs are their own receipts.
const INGRESS_REPLAY_WINDOW = 1024;

interface IngressHistory {
  offloads: number;
  savedTokens: number;
  recent: Record<string, number>;
}

function emptyIngressHistory(): IngressHistory {
  return { offloads: 0, savedTokens: 0, recent: {} };
}

function retainIngress(history: IngressHistory, ref: string, saved: number): void {
  if (Object.hasOwn(history.recent, ref)) return;
  history.offloads++;
  history.savedTokens += saved;
  history.recent[ref] = saved;
  const refs = Object.keys(history.recent);
  if (refs.length > INGRESS_REPLAY_WINDOW) delete history.recent[refs[0]!];
}

function mergeIngress(target: IngressHistory, source: IngressHistory): void {
  target.offloads += source.offloads;
  target.savedTokens += source.savedTokens;
  for (const [ref, saved] of Object.entries(source.recent)) {
    if (Object.hasOwn(target.recent, ref)) {
      target.offloads--;
      target.savedTokens -= saved;
    }
  }
  const merged = { ...source.recent, ...target.recent };
  target.recent = Object.fromEntries(Object.entries(merged).slice(-INGRESS_REPLAY_WINDOW));
}

function sliceBlobText(
  blob: ShadowBlobRecord,
  opts: ReadSliceOptions,
  catalogOnly: boolean,
  range?: { start: number; end: number }
): ReadSliceResult {
  let meta: Record<string, unknown> = {};
  try {
    meta = JSON.parse(blob.metaJson || "{}") as Record<string, unknown>;
  } catch {
    meta = {};
  }

  if (catalogOnly) {
    const catalog = typeof meta.catalog === "string" ? meta.catalog : JSON.stringify(meta, null, 2);
    const catLines = catalog.split("\n").length;
    return {
      found: true,
      refId: blob.refId,
      kind: blob.kind,
      totalLines: catLines,
      startLine: 1,
      endLine: catLines,
      content: catalog,
      meta,
    };
  }

  const lines = blob.rawText.split("\n");
  const totalLines = lines.length;

  let startLine = range ? range.start : Math.max(1, Math.floor(opts.offset ?? 1));
  if (opts.query && opts.query.trim() && opts.offset === undefined && !range) {
    const needle = opts.query.trim();
    const hitIdx = lines.findIndex((l) => l.includes(needle));
    if (hitIdx !== -1) {
      startLine = hitIdx + 1;
    }
  }

  const limit = range ? range.end - range.start + 1 : Math.max(1, Math.min(500, Math.floor(opts.limit ?? 160)));
  const maxCols = Math.max(256, Math.floor(opts.maxColumns ?? 4_000));
  const colOffset = Math.max(0, Math.floor(opts.column ?? 0));

  if (startLine > totalLines) {
    return {
      found: false,
      refId: blob.refId,
      kind: blob.kind,
      totalLines,
      startLine,
      endLine: totalLines,
      content: `[EOF: requested offset ${startLine} exceeds totalLines ${totalLines}]`,
      meta,
    };
  }

  const firstLine = lines[startLine - 1] ?? "";
  if (colOffset > 0 || firstLine.length > maxCols) {
    const chunk = firstLine.slice(colOffset, colOffset + maxCols);
    const hasMoreCols = colOffset + maxCols < firstLine.length;
    return {
      found: true,
      refId: blob.refId,
      kind: blob.kind,
      totalLines,
      startLine,
      endLine: startLine,
      content: `L${startLine}[col ${colOffset}..${colOffset + chunk.length}/${firstLine.length}]: ${chunk}`,
      nextOffset: hasMoreCols ? startLine : startLine < totalLines ? startLine + 1 : undefined,
      nextColumn: hasMoreCols ? colOffset + maxCols : startLine < totalLines ? 0 : undefined,
      meta,
    };
  }

  const endLine = Math.min(totalLines, startLine + limit - 1);
  const numbered: string[] = [];
  let hitLongLineNextOffset: number | undefined;
  let hitLongLineNextColumn: number | undefined;

  for (let i = startLine - 1; i < endLine; i++) {
    const lineText = lines[i] ?? "";
    if (opts.query && !lineText.includes(opts.query)) continue;
    if (lineText.length > maxCols) {
      numbered.push(
        `L${i + 1}: ${lineText.slice(0, maxCols)} …[long line ${lineText.length} chars; continue with offset=${i + 1}, column=${maxCols}]`
      );
      if (hitLongLineNextOffset === undefined) {
        hitLongLineNextOffset = i + 1;
        hitLongLineNextColumn = maxCols;
      }
    } else {
      numbered.push(`L${i + 1}: ${lineText}`);
    }
  }

  return {
    found: true,
    refId: blob.refId,
    kind: blob.kind,
    totalLines,
    startLine,
    endLine,
    content: numbered.join("\n"),
    nextOffset: hitLongLineNextOffset ?? (endLine < totalLines ? endLine + 1 : undefined),
    nextColumn: hitLongLineNextColumn ?? 0,
    meta,
  };
}

class SqliteSpineStore implements ISpineStore {
  public readonly backend: SpineStatsSummary["backend"];
  public readonly dbPath: string;
  private readonly shadowDir: string;
  private readonly db: SqliteDatabaseLike;
  private readonly hasDualFts5: boolean;
  private readonly maxBytes: number;
  private transactionDepth = 0;

  private inTransaction<T>(fn: () => T): T {
    if (this.transactionDepth > 0) {
      const sp = `sp_${this.transactionDepth}`;
      this.db.exec(`SAVEPOINT ${sp}`);
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        throw err;
      }
    }

    this.db.exec("BEGIN IMMEDIATE");
    this.transactionDepth = 1;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite may already have rolled back the transaction after a fatal error.
      }
      throw err;
    } finally {
      this.transactionDepth = 0;
    }
  }

  constructor(shadowDir: string, dbPath: string, db: SqliteDatabaseLike, hasFts5: boolean, maxBytes: number) {
    this.shadowDir = shadowDir;
    this.dbPath = dbPath;
    this.db = db;
    this.maxBytes = maxBytes;
    this.hasDualFts5 = this.inTransaction(() => this.initSchema(hasFts5));
    this.backend = this.hasDualFts5 ? "node:sqlite+dual-fts5" : "node:sqlite+instr";
  }

  private initSchema(ftsCompiled: boolean): boolean {
    const userVer = Number(this.db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (userVer > SCHEMA_VERSION) throw Error("Shadow database was created by a newer version");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS shadow_blobs (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        ref_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        file_path TEXT NOT NULL DEFAULT '',
        sha256 TEXT NOT NULL,
        byte_len INTEGER NOT NULL,
        total_bytes INTEGER NOT NULL,
        token_est INTEGER NOT NULL,
        is_error INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT NOT NULL DEFAULT '{}',
        raw_text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(conversation_id, ref_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_blobs_conv ON shadow_blobs(conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_blobs_lru  ON shadow_blobs(created_at, total_bytes);

      CREATE TABLE IF NOT EXISTS evicted_ingress (
        conversation_id TEXT PRIMARY KEY,
        state_json TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS spine_cuts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        cut_id TEXT NOT NULL UNIQUE,
        conversation_key TEXT NOT NULL,
        start_msg_fp TEXT NOT NULL,
        end_msg_fp TEXT NOT NULL,
        card_text TEXT NOT NULL,
        pointer_only INTEGER NOT NULL DEFAULT 0,
        saved_tokens INTEGER NOT NULL,
        rewrite_tokens INTEGER NOT NULL,
        trigger_type TEXT NOT NULL,
        step_end_seq INTEGER NOT NULL DEFAULT 0,
        cut_span_hash TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_cuts_conv ON spine_cuts(conversation_key, seq);

      CREATE TABLE IF NOT EXISTS pending_stage_folds (
        fold_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        stage_title TEXT NOT NULL,
        summary TEXT NOT NULL,
        directory_xml TEXT NOT NULL,
        user_sections_json TEXT NOT NULL DEFAULT '[]',
        plans_json TEXT NOT NULL DEFAULT '[]',
        bound INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS session_aliases (
        alias_key TEXT PRIMARY KEY,
        canonical_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS session_fork_lineage (
        child_id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL,
        boundary INTEGER NOT NULL,
        grants_json TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS session_checkpoints (
        conversation_id TEXT PRIMARY KEY,
        state_json TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS session_state (
        conversation_id TEXT PRIMARY KEY,
        mode TEXT NOT NULL DEFAULT 'fusion',
        gateway_active_until INTEGER NOT NULL DEFAULT 0,
        total_tokens_est INTEGER NOT NULL DEFAULT 0,
        prev_measured_tokens INTEGER NOT NULL DEFAULT 0,
        transcript_byte_cursor INTEGER NOT NULL DEFAULT 0,
        step_count_est INTEGER NOT NULL DEFAULT 0,
        recall_count INTEGER NOT NULL DEFAULT 0,
        archive_count INTEGER NOT NULL DEFAULT 0,
        last_fold_notice_step INTEGER NOT NULL DEFAULT -100,
        last_fold_tokens_est INTEGER NOT NULL DEFAULT 0,
        consecutive_fold_failures INTEGER NOT NULL DEFAULT 0,
        fold_retry_not_before_ms INTEGER NOT NULL DEFAULT 0,
        last_mid_turn_attempt_step INTEGER NOT NULL DEFAULT -100,
        last_cut_step INTEGER NOT NULL DEFAULT -100,
        last_cut_tokens_est INTEGER NOT NULL DEFAULT 0,
        last_turn_anchor_fp TEXT NOT NULL DEFAULT '',
        rolling_window_start_step INTEGER NOT NULL DEFAULT 0,
        rolling_cut_count INTEGER NOT NULL DEFAULT 0,
        rolling_rewrite_tokens INTEGER NOT NULL DEFAULT 0,
        last_seen_official_fp TEXT NOT NULL DEFAULT '',
        skip_next_cut_official INTEGER NOT NULL DEFAULT 0,
        last_official_compaction_ms INTEGER NOT NULL DEFAULT 0,
        shadow_warned_once INTEGER NOT NULL DEFAULT 0,
        penro_state_json TEXT NOT NULL DEFAULT '',
        surface_groups_json TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0
      ) STRICT;

      CREATE TABLE IF NOT EXISTS gateway_lease_owners (
        conversation_id TEXT PRIMARY KEY,
        pid INTEGER NOT NULL,
        instance TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT;
    `);

    // initSchema holds BEGIN IMMEDIATE. Legacy leases have no owner and keep their TTL.
    this.db.prepare("DELETE FROM gateway_lease_owners WHERE expires_at <= ?").run(Date.now());
    const leases = this.db.prepare(`
      SELECT o.conversation_id, o.pid, o.instance, o.expires_at
      FROM gateway_lease_owners o JOIN session_state s USING (conversation_id)
      WHERE o.expires_at = s.gateway_active_until
    `).all();
    for (const lease of leases) {
      if (missingLeaseOwner(lease.pid, lease.instance, lease.expires_at)) {
        this.clearGatewayLease(String(lease.conversation_id), Number(lease.expires_at));
      }
    }

    // Preserve all data from v321 schemas; only append missing columns/triggers.
    const cutCols = this.db.prepare("PRAGMA table_info(spine_cuts)").all();
    if (!cutCols.some((col) => col.name === "cut_span_hash")) {
      this.db.exec("ALTER TABLE spine_cuts ADD COLUMN cut_span_hash TEXT NOT NULL DEFAULT ''");
    }
    if (userVer < SCHEMA_VERSION) {
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }

    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS shadow_blobs_no_update_immortal BEFORE UPDATE OF ref_id, kind, sha256, byte_len, total_bytes, raw_text ON shadow_blobs BEGIN
        SELECT RAISE(ABORT, 'shadow archive is immutable');
      END;
    `);
    if (!ftsCompiled) return false;

    try {
      // Keep both external-content indexes and their triggers atomic inside
      // schema initialization. Unsupported tokenizers leave INSTR usable.
      this.inTransaction(() => this.initSearchIndexes());
      return true;
    } catch {
      return false;
    }
  }

  private initSearchIndexes(): void {
    // The database format remains v322. Record the backfill separately so
    // ordinary Hook opens inspect only the schema and a single marker row.
    this.db.exec("CREATE TABLE IF NOT EXISTS shadow_fts_migrations (version INTEGER PRIMARY KEY) STRICT");
    const complete = this.db.prepare(`
      SELECT 1 FROM shadow_fts_migrations WHERE version = 1 AND
        (SELECT COUNT(*) FROM sqlite_schema WHERE name IN (
          'shadow_fts_stem', 'shadow_fts_trigram', 'shadow_blobs_ai', 'shadow_blobs_ad', 'shadow_blobs_au'
        )) = 5
    `).get();
    if (complete) return;

    this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS shadow_fts_stem USING fts5(
          raw_text,
          content='shadow_blobs',
          content_rowid='rowid',
          tokenize='porter unicode61 remove_diacritics 0'
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS shadow_fts_trigram USING fts5(
          raw_text,
          content='shadow_blobs',
          content_rowid='rowid',
          tokenize='trigram'
        );

        CREATE TRIGGER IF NOT EXISTS shadow_blobs_ai AFTER INSERT ON shadow_blobs BEGIN
          INSERT INTO shadow_fts_stem(rowid, raw_text) VALUES (new.rowid, new.raw_text);
          INSERT INTO shadow_fts_trigram(rowid, raw_text) VALUES (new.rowid, new.raw_text);
        END;

        CREATE TRIGGER IF NOT EXISTS shadow_blobs_ad AFTER DELETE ON shadow_blobs BEGIN
          INSERT INTO shadow_fts_stem(shadow_fts_stem, rowid, raw_text) VALUES ('delete', old.rowid, old.raw_text);
          INSERT INTO shadow_fts_trigram(shadow_fts_trigram, rowid, raw_text) VALUES ('delete', old.rowid, old.raw_text);
        END;

        CREATE TRIGGER IF NOT EXISTS shadow_blobs_au AFTER UPDATE ON shadow_blobs BEGIN
          INSERT INTO shadow_fts_stem(shadow_fts_stem, rowid, raw_text) VALUES ('delete', old.rowid, old.raw_text);
          INSERT INTO shadow_fts_trigram(shadow_fts_trigram, rowid, raw_text) VALUES ('delete', old.rowid, old.raw_text);
          INSERT INTO shadow_fts_stem(rowid, raw_text) VALUES (new.rowid, new.raw_text);
          INSERT INTO shadow_fts_trigram(rowid, raw_text) VALUES (new.rowid, new.raw_text);
        END;
    `);

    // COUNT(*) on an external-content FTS table reads shadow_blobs itself.
    // Its docsize table counts documents actually indexed (including empty
    // ones). This also repairs partially populated indexes from older builds.
    const documents = this.db.prepare("SELECT COUNT(*) AS n FROM shadow_blobs").get()!.n;
    for (const table of ["shadow_fts_stem", "shadow_fts_trigram"]) {
      const indexed = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}_docsize`).get()!.n;
      if (indexed !== documents) this.db.exec(`INSERT INTO ${table}(${table}) VALUES ('rebuild')`);
    }
    this.db.exec("INSERT OR IGNORE INTO shadow_fts_migrations(version) VALUES (1)");
  }

  public bindSessionAlias(aliasKey: string, canonicalId: string): void {
    const a = aliasKey.trim();
    const c = canonicalId.trim();
    if (!a || !c || a === c) return;
    const now = Date.now();
    try {
      this.inTransaction(() => {
        // Verify there are no conflicting archive bodies before touching any rows.
        const collisions = this.db
          .prepare(
            `SELECT sa.ref_id, sa.sha256 AS a_sha, sc.sha256 AS c_sha
             FROM shadow_blobs sa
             JOIN shadow_blobs sc ON sc.conversation_id = ? AND sc.ref_id = sa.ref_id
             WHERE sa.conversation_id = ?`
          )
          .all(c, a);
        if (collisions.some((row) => row.a_sha !== row.c_sha)) {
          // Both conversation IDs must keep resolving to their own originals.
          return;
        }

        this.db
          .prepare(
            `INSERT INTO session_aliases (alias_key, canonical_id, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(alias_key) DO UPDATE SET
               canonical_id = excluded.canonical_id,
               updated_at = excluded.updated_at`
          )
          .run(a, c, BigInt(Math.trunc(now)));

        // For identical duplicates, delete only the alias-side duplicate (not the canonical archive).
        this.db
          .prepare(
            `DELETE FROM shadow_blobs
             WHERE conversation_id = ?
               AND ref_id IN (SELECT ref_id FROM shadow_blobs WHERE conversation_id = ?)`
          )
          .run(a, c);
        this.db.prepare("UPDATE shadow_blobs SET conversation_id = ? WHERE conversation_id = ?").run(c, a);
        const source = this.ingressHistory(a);
        if (source) {
          const target = this.ingressHistory(c) ?? emptyIngressHistory();
          mergeIngress(target, source);
          this.writeIngressHistory(c, target);
          this.db.prepare("DELETE FROM evicted_ingress WHERE conversation_id = ?").run(a);
        }
        this.db.prepare("UPDATE spine_cuts SET conversation_key = ? WHERE conversation_key = ?").run(c, a);
        this.db.prepare("UPDATE pending_stage_folds SET conversation_id = ? WHERE conversation_id = ?").run(c, a);
        this.db.prepare("UPDATE OR IGNORE session_checkpoints SET conversation_id = ? WHERE conversation_id = ?").run(c, a);
      });
    } catch {
      // Fail closed on concurrent UNIQUE races without losing either side's archives.
    }
  }

  public resolveCanonicalSessionId(rawId?: string): string {
    const trimmed = (rawId || "").trim();
    if (trimmed) {
      const aliasRow = this.db
        .prepare("SELECT canonical_id FROM session_aliases WHERE alias_key = ?")
        .get(trimmed);
      if (aliasRow && typeof aliasRow.canonical_id === "string") {
        return aliasRow.canonical_id;
      }
      return trimmed;
    }
    const latest = this.db
      .prepare(
        "SELECT conversation_id FROM session_state WHERE conversation_id != '__doctor__' ORDER BY updated_at DESC LIMIT 1"
      )
      .get();
    if (latest && typeof latest.conversation_id === "string" && latest.conversation_id) {
      return this.resolveCanonicalSessionId(latest.conversation_id);
    }
    return "default-session";
  }

  public hasSession(id: string): boolean {
    if (typeof id !== "string" || !id.trim() || id.includes("\0")) return false;
    const canonical = this.resolveCanonicalSessionId(id);
    const row = this.db
      .prepare(
        `SELECT 1 AS present FROM session_state WHERE conversation_id = ?
         UNION ALL SELECT 1 AS present FROM shadow_blobs WHERE conversation_id = ?
         UNION ALL SELECT 1 AS present FROM evicted_ingress WHERE conversation_id = ?
         UNION ALL SELECT 1 AS present FROM spine_cuts WHERE conversation_key = ?
         LIMIT 1`
      )
      .get(canonical, canonical, canonical, canonical);
    return Boolean(row);
  }

  private forkLineageLookup(): ForkLineageLookup {
    const cache = new Map<string, ForkLineage | undefined>();
    return (canonicalId: string): ForkLineage | undefined => {
      if (cache.has(canonicalId)) return cache.get(canonicalId);
      let result: ForkLineage | undefined;
      try {
        const row = this.db
          .prepare("SELECT parent_id, boundary, grants_json FROM session_fork_lineage WHERE child_id = ?")
          .get(canonicalId);
        if (row) {
          result = normalizeForkLineage(canonicalId, {
            parentId: String(row.parent_id),
            boundary: Number(row.boundary),
            grants: JSON.parse(String(row.grants_json)),
          });
        }
      } catch {
        result = undefined;
      }
      cache.set(canonicalId, result);
      return result;
    };
  }

  public getForkLineage(childId: string): ForkLineage | undefined {
    try {
      const canonicalizer = createForkCanonicalResolver(this);
      const canonicalChild = canonicalizer.resolve(childId);
      if (!canonicalChild) return undefined;
      const lookup = this.forkLineageLookup();
      const lineage = lookup(canonicalChild);
      if (!lineage || !validateForkLineageAuthorization(canonicalChild, lineage, lookup, canonicalizer.isSelfCanonical)) return undefined;
      if (!lineage) return undefined;
      return { parentId: lineage.parentId, boundary: lineage.boundary, grants: lineage.grants.map(g => ({ ...g })) };
    } catch {
      return undefined;
    }
  }

  public saveForkLineage(childId: string, lineage: ForkLineage, backfill: boolean | "replay" = false): boolean {
    try {
      return this.inTransaction(() => {
        const canonicalizer = createForkCanonicalResolver(this);
        const canonicalInput = canonicalizeForkLineageInput(canonicalizer.resolve, childId, lineage);
        if (!canonicalInput) return false;
        const { childId: canonicalChild, lineage: normalized } = canonicalInput;
        const existingRow = this.db
          .prepare("SELECT parent_id, boundary, grants_json FROM session_fork_lineage WHERE child_id = ?")
          .get(canonicalChild);
        if (existingRow) {
          const existing = normalizeForkLineage(canonicalChild, {
            parentId: String(existingRow.parent_id),
            boundary: Number(existingRow.boundary),
            grants: JSON.parse(String(existingRow.grants_json)),
          });
          if (!existing) return false;
          if (sameForkLineage(existing, normalized)) return true;
          if (!backfill || !canBackfill(existing, normalized, backfill)) return false;
        } else if (backfill) {
          return false;
        }

        const lookup = this.forkLineageLookup();
        if (!validateForkLineageAuthorization(canonicalChild, normalized, lookup, canonicalizer.isSelfCanonical)) return false;
        for (const grant of normalized.grants) {
          if ((backfill !== true || grant.officialTarget) && !verifiedForkGrantBlob(this, grant)) return false;
        }
        if (backfill) {
          this.db.prepare("UPDATE session_fork_lineage SET grants_json = ? WHERE child_id = ?")
            .run(JSON.stringify(normalized.grants), canonicalChild);
          return true;
        }
        this.db
          .prepare(
            `INSERT INTO session_fork_lineage (child_id, parent_id, boundary, grants_json)
             VALUES (?, ?, ?, ?)`
          )
          .run(
            canonicalChild,
            normalized.parentId,
            BigInt(Math.trunc(normalized.boundary)),
            JSON.stringify(normalized.grants)
          );
        return true;
      });
    } catch {
      return false;
    }
  }

  public getInheritedBlob(childId: string, refId: string): ShadowBlobRecord | undefined {
    if (!isValidForkGrantRefId(refId)) return undefined;
    try {
      const canonicalizer = createForkCanonicalResolver(this);
      const canonicalChild = canonicalizer.resolve(childId);
      if (!canonicalChild) return undefined;
      const lookup = this.forkLineageLookup();
      const lineage = lookup(canonicalChild);
      if (!lineage || !validateForkLineageAuthorization(canonicalChild, lineage, lookup, canonicalizer.isSelfCanonical)) return undefined;
      if (!lineage) return undefined;
      const grant = lineage.grants.find(g => g.refId === refId);
      if (!grant) return undefined;
      return verifiedForkGrantBlob(this, grant);
    } catch {
      return undefined;
    }
  }

  public findConversationByRef(refId: string): string | undefined {
    const r = this.db
      .prepare("SELECT MIN(conversation_id) AS conversation_id FROM shadow_blobs WHERE ref_id = ? HAVING COUNT(*) = 1")
      .get(refId.trim());
    if (r && typeof r.conversation_id === "string" && r.conversation_id) {
      return this.resolveCanonicalSessionId(r.conversation_id);
    }
    return undefined;
  }

  public listRawToolResults(conversationId: string, callId: string): ShadowBlobRecord[] {
    if (!validArchiveId("ingress", callId)) return [];
    const canonical = this.resolveCanonicalSessionId(conversationId);
    const base = "raw:" + callId;
    // BINARY range bounds use the existing (conversation_id, ref_id) index
    // and preserve case and literal underscores in tool IDs.
    const rows = this.db.prepare(`SELECT * FROM shadow_blobs
      WHERE conversation_id = ? AND (ref_id = ? OR (ref_id >= ? AND ref_id < ?))
      ORDER BY ref_id`).all(canonical, base, base + "#", base + "$");
    return rows.map(row => {
      const blob = this.mapRowToBlob(row);
      if (!matchesArchiveRecord(blob, String(row.ref_id), canonical, this)) {
        throw Error("Unknown or unavailable session archive");
      }
      return blob;
    });
  }

  public getScopedBlob(refId: string, conversationId: string, countRecall = true): ShadowBlobRecord | undefined {
    const canonical = this.resolveCanonicalSessionId(conversationId);
    for (const cand of candidateRefs(refId)) {
      const row = this.db
        .prepare("SELECT * FROM shadow_blobs WHERE ref_id = ? AND conversation_id = ?")
        .get(cand, canonical);
      if (row) {
        const blob = this.mapRowToBlob(row);
        if (!matchesArchiveRecord(blob, cand, canonical, this)) return undefined;
        if (countRecall) this.incrementRecallCount(canonical);
        return blob;
      }
    }
    return undefined;
  }

  public deleteBlob(refId: string, conversationId: string): boolean {
    const canonical = this.resolveCanonicalSessionId(conversationId);
    try {
      return this.inTransaction(() => {
        const res = this.db
          .prepare("DELETE FROM shadow_blobs WHERE conversation_id = ? AND ref_id = ?")
          .run(canonical, refId.trim());
        return Number(res.changes ?? 0) > 0;
      });
    } catch {
      return false;
    }
  }

  public saveBlob(input: SaveBlobInput): { ok: boolean; sha256: string; byteLen: number; tokenEst: number; reason?: string } {
    const result = this.saveBlobsAtomic([input]);
    const item = result.results?.[0];
    const clean = input.rawText;
    const byteLen = Buffer.byteLength(clean, "utf8");
    const sha256 = sha256Hex(clean);
    const tokenEst = estimateTokens(clean);
    if (result.ok && item) {
      return { ok: true, sha256: item.sha256, byteLen: item.byteLen, tokenEst: item.tokenEst };
    }
    return { ok: false, sha256, byteLen, tokenEst, reason: result.reason || "archive-write-failed" };
  }

  public saveBlobsAtomic(inputs: SaveBlobInput[]): AtomicStoreWriteResult {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      return { ok: true, results: [] };
    }
    try {
      return this.inTransaction(() => {
        const result = this.writeBlobsInternal(inputs);
        if (!result.ok) throw new Error(result.reason || "archive-write-failed");
        return result;
      });
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : "sqlite-transaction-failed",
      };
    }
  }

  public saveCutWithBlobs(cut: SpineCutRecord, blobs: SaveBlobInput[]): AtomicStoreWriteResult {
    try {
      return this.inTransaction(() => {
        // Protect this cut's conversation from LRU eviction during its own atomic write.
        const sess = this.getSessionState(cut.conversationKey);
        const prevLease = sess.gatewayActiveUntil;
        const now = Date.now();
        this.setGatewayExpiry(sess, Math.max(now + 60_000, prevLease));
        const write = this.writeBlobsInternal(blobs);
        if (!write.ok) throw new Error(write.reason || "cut-backup-write-failed");
        this.recordCutInternal(cut);
        this.setGatewayExpiry(sess, prevLease);
        return { ok: true, results: write.results, saved: (write.results || []).map((r) => r.refId) };
      });
    } catch (err) {
      return {
        ok: false,
        saved: [],
        reason: err instanceof Error ? err.message : "sqlite-transaction-failed",
      };
    }
  }

  private writeBlobsInternal(inputs: SaveBlobInput[]): AtomicStoreWriteResult {
    const prepared: PreparedBlobWrite[] = [];
    const incomingByKey = new Map<string, PreparedBlobWrite>();

    for (const input of inputs) {
      if (!input.refId || !input.refId.trim()) {
        return { ok: false, reason: "empty-archive-ref" };
      }
      if (input.rawText.includes("\u0000")) {
        return { ok: false, reason: "archive-contains-nul" };
      }
      if (typeof input.rawText.isWellFormed === "function" && !input.rawText.isWellFormed()) {
        return { ok: false, reason: "archive-invalid-utf16" };
      }
      if (!validRawStep(input.refId, input.kind, input.meta)) return { ok: false, reason: "invalid-raw-step" };
      const canonicalConv = this.resolveCanonicalSessionId(input.conversationId);
      const existingRawRow = this.db
        .prepare("SELECT raw_text, sha256, byte_len, meta_json FROM shadow_blobs WHERE conversation_id = ? AND ref_id = ?")
        .get(canonicalConv, input.refId);
      let clean = input.rawText;
      if (isRawToolArchive(input.refId, input.meta)) {
        if (hasPruneMarker(clean)) {
          // raw.js verifyExistingAgainstBody(): an unproven pruned body can
          // only be a retry of an existing original whose head/tail agree.
          if (!existingRawRow) return { ok: false, reason: "archive-already-pruned" };
          const prior = String(existingRawRow.raw_text);
          if (prunedTextContradictsOriginal(clean, prior)) {
            return { ok: false, reason: "duplicate-tool-call-id" };
          }
          clean = prior;
        } else if (!verifyUpstreamRawToolText(this.dbPath, input.refId, clean, sha256Hex(clean), Buffer.byteLength(clean, "utf8"))) {
          return { ok: false, reason: "raw-original-verification-failed" };
        }
      }
      const byteLen = Buffer.byteLength(clean, "utf8");
      const sha256 = sha256Hex(clean);
      const tokenEst = estimateTokens(clean);
      // Retries keep the immutable row and do not consume quota for new metadata.
      const metaJson = existingRawRow ? String(existingRawRow.meta_json) : JSON.stringify({
        ...(input.meta ?? {}),
        sid: canonicalConv,
        target: input.refId,
        sha256,
        bytes: byteLen,
      });
      const totalBytes = existingRawRow ? 0 : byteLen + Buffer.byteLength(metaJson, "utf8");
      const key = `${canonicalConv}\0${input.refId}`;

      const prevInBatch = incomingByKey.get(key);
      if (prevInBatch) {
        if (prevInBatch.sha256 !== sha256) {
          return { ok: false, reason: "archive-ref-conflict" };
        }
        continue;
      }

      const existingRow = existingRawRow;
      const status: "insert" | "same" = existingRow ? "same" : "insert";
      if (existingRow && String(existingRow.sha256) !== sha256) {
        return { ok: false, reason: "archive-ref-conflict" };
      }
      if (totalBytes > this.maxBytes) {
        return { ok: false, reason: "blob-exceeds-shadow-max-bytes" };
      }

      const item: PreparedBlobWrite = {
        input,
        canonicalConv,
        clean,
        byteLen,
        sha256,
        tokenEst,
        metaJson,
        totalBytes,
        status,
      };
      incomingByKey.set(key, item);
      prepared.push(item);
    }

    if (isShadowSecurityTripped()) {
      return { ok: false, reason: "shadow-security-circuit-tripped" };
    }

    // Deduplicate inserts against already persisted rows in this transaction before sizing eviction.
    const insertItems = prepared.filter((p) => p.status === "insert");

    const incomingBytes = insertItems.reduce((sum, p) => sum + p.totalBytes, 0);
    if (incomingBytes > 0) {
      // Protect every conversation participating in this batch during capacity eviction.
      const protectedUntil = Date.now() + 5_000;
      const touchedConvs = [...new Set(prepared.map((p) => p.canonicalConv))];
      const previousLeases = new Map<string, number>();
      for (const conv of touchedConvs) {
        const sess = this.getSessionState(conv);
        previousLeases.set(conv, sess.gatewayActiveUntil);
        this.setGatewayExpiry(sess, Math.max(sess.gatewayActiveUntil, protectedUntil));
      }

      // Evict only enough non-protected entries to make room; evictToBudget operates in the same transaction.
      const currentSum = this.db
        .prepare("SELECT COALESCE(SUM(total_bytes), 0) AS total_bytes FROM shadow_blobs")
        .get();
      const currentBytes = Number(currentSum?.total_bytes ?? 0);
      const evict = this.evictToBudget(Math.max(0, this.maxBytes - incomingBytes), undefined, false);

      for (const [conv, lease] of previousLeases) {
        const sess = this.getSessionState(conv);
        this.setGatewayExpiry(sess, lease);
      }

      const afterSum = this.db
        .prepare("SELECT COALESCE(SUM(total_bytes), 0) AS total_bytes FROM shadow_blobs")
        .get();
      const remaining = Number(afterSum?.total_bytes ?? currentBytes);
      if (!evict.ok || remaining + incomingBytes > this.maxBytes) {
        return { ok: false, reason: "shadow-rotation-eviction-failed" };
      }
    }

    const insertStmt = this.db.prepare(
      `INSERT INTO shadow_blobs
        (ref_id, conversation_id, kind, tool_name, file_path, sha256, byte_len, total_bytes, token_est, is_error, meta_json, raw_text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const now = Date.now();
    for (const p of insertItems) {
      insertStmt.run(
        p.input.refId,
        p.canonicalConv,
        p.input.kind,
        p.input.toolName,
        p.input.filePath ?? "",
        p.sha256,
        BigInt(Math.trunc(p.byteLen)),
        BigInt(Math.trunc(p.totalBytes)),
        BigInt(Math.trunc(p.tokenEst)),
        BigInt(p.input.isError ? 1 : 0),
        p.metaJson,
        p.clean,
        BigInt(Math.trunc(now))
      );
    }

    const results: SaveBlobsAtomicResultItem[] = [];
    for (const item of prepared) {
      const verify = this.db
        .prepare("SELECT sha256, raw_text FROM shadow_blobs WHERE conversation_id = ? AND ref_id = ?")
        .get(item.canonicalConv, item.input.refId);
      if (
        !verify ||
        verify.sha256 !== item.sha256 ||
        sha256Hex(String(verify.raw_text)) !== item.sha256
      ) {
        throw new Error("archive-write-verify-failed");
      }
      results.push({
        refId: item.input.refId,
        sha256: item.sha256,
        byteLen: item.byteLen,
        tokenEst: item.tokenEst,
      });
    }
    return { ok: true, results };
  }

  public readSlice(opts: ReadSliceOptions): ReadSliceResult {
    const parsed = parseRecallRef(opts.ref);
    const canonicalConv = this.resolveCanonicalSessionId(opts.conversationId);
    for (const candidate of parsed.lookupCandidates) {
      const row = this.db
        .prepare("SELECT * FROM shadow_blobs WHERE ref_id = ? AND conversation_id = ?")
        .get(candidate, canonicalConv);
      if (!row) continue;
      const blob = this.mapRowToBlob(row);
      if (!matchesArchiveRecord(blob, candidate, canonicalConv, this)) break;
      this.incrementRecallCount(canonicalConv);
      return sliceBlobText(blob, opts, parsed.catalogOnly, parsed.lineRange);
    }
    return {
      found: false,
      refId: opts.ref,
      content: `[Shadow Miss: no archived entry found in current session for "${opts.ref}"]`,
    };
  }

  public findMatches(
    queries: string[],
    conversationId?: string,
    maxMatches = 20,
    priorityToolCallId?: string,
    acceptRef?: (refId: string) => boolean
  ): SearchMatchItem[] {
    const cap = Math.max(1, Math.min(20, maxMatches));
    const canonicalConv = conversationId ? this.resolveCanonicalSessionId(conversationId) : undefined;
    const cleanQueries = [...new Set(queries.filter(q => q.trim()))].slice(0, 8);
    const { results, seen } = directMatches(cleanQueries, priorityToolCallId, cap, refId => {
      const row = canonicalConv
        ? this.db.prepare("SELECT * FROM shadow_blobs WHERE ref_id = ? AND conversation_id = ?").get(refId, canonicalConv)
        : this.db.prepare("SELECT * FROM shadow_blobs WHERE ref_id = ?").get(refId);
      if (!row) return;
      const blob = this.mapRowToBlob(row);
      if (matchesArchiveRecord(blob, refId, canonicalConv ?? blob.conversationId, this)) return blob;
    }, acceptRef);

    // Pre-filter through FTS, then let DSH verify each returned line. Stale
    // references, stem-only matches and cut headers never spend the hit budget.
    for (const q of cleanQueries) {
      if (results.length >= cap) break;
      const ranked = new Map<number, { score: number; hits: SearchMatchItem[] }>();
      const checked = new Set<number>();
      const scope = canonicalConv ? "b.conversation_id = ? AND " : "";
      const pageSize = cap * 2;
      const collect = (sql: string, params: string[], fallback = false) => {
        const statement = this.db.prepare(sql + " LIMIT ? OFFSET ?");
        let rank = 0;
        for (let offset = 0; rank < pageSize; offset += pageSize) {
          const page = statement.all(...params, BigInt(pageSize), BigInt(offset));
          for (const row of page) {
            const id = Number(row.rowid);
            let candidate = ranked.get(id);
            if (candidate && fallback) continue;
            if (!candidate) {
              if (checked.has(id)) continue;
              checked.add(id);
              const blob = this.mapRowToBlob(row);
              if (!matchesArchiveRecord(blob, blob.refId, canonicalConv ?? blob.conversationId, this)) continue;
              const hits = literalHits(blob, q, cap).filter(hit => !seen.has(hitKey(hit)));
              if (!hits.length || (acceptRef && !acceptRef(blob.refId))) continue;
              candidate = { score: 0, hits };
              ranked.set(id, candidate);
            }
            rank++;
            candidate.score += 1 / (RRF_K + rank);
            if (rank >= pageSize) break;
          }
          if (page.length < pageSize) break;
        }
      };

      const searchIndex = (table: "shadow_fts_stem" | "shadow_fts_trigram") => {
        const phrase = toFts5PhraseQuery(q);
        try {
          collect(`SELECT b.* FROM ${table}
            JOIN shadow_blobs b ON b.rowid = ${table}.rowid
            WHERE ${scope}${table} MATCH ?
            ORDER BY bm25(${table}), b.rowid`, canonicalConv ? [canonicalConv, phrase] : [phrase]);
          return true;
        } catch {
          return false;
        }
      };

      if (this.hasDualFts5) searchIndex("shadow_fts_stem");
      const trigram = this.hasDualFts5 && [...q.trim()].length >= 3 && searchIndex("shadow_fts_trigram");
      // Keep the fallback for pre-index rows. A short query needs it even
      // when a stem match exists because it can also be inside another word.
      // SQLite LOWER is ASCII-only. İ and K can also fold to an ASCII hit.
      const unicode = /[^\x00-\x7f]|i$|k/i.test(q);
      if (ranked.size < cap && (!ranked.size || !trigram || unicode)) {
        const needle = q.toLowerCase();
        const params = canonicalConv ? [canonicalConv, needle] : [needle];
        const extra = unicode ? " OR b.byte_len <> LENGTH(b.raw_text)" : "";
        collect(`SELECT b.* FROM shadow_blobs b WHERE ${scope}
          (INSTR(LOWER(b.raw_text), ?) > 0${extra})
          ORDER BY b.created_at DESC, b.rowid DESC`, params, true);
      }

      for (const candidate of [...ranked.values()].sort((a, b) => b.score - a.score)) {
        for (const hit of candidate.hits) {
          const key = hitKey(hit);
          if (seen.has(key)) continue;
          seen.add(key);
          hit.rrfScore = Number(candidate.score.toFixed(5));
          results.push(hit);
          if (results.length >= cap) return results;
        }
      }
    }

    return results;
  }

  public recordCut(cut: SpineCutRecord): void {
    this.recordCutInternal(cut);
  }

  public bindStageFold(foldId: string, cuts: SpineCutRecord[]): void {
    this.inTransaction(() => {
      for (const cut of cuts) this.recordCutInternal(cut);
      this.markStageFoldBound(foldId);
    });
  }

  private recordCutInternal(cut: SpineCutRecord): void {
    const canonicalConv = this.resolveCanonicalSessionId(cut.conversationKey);
    this.db
      .prepare(
        `INSERT INTO spine_cuts
          (cut_id, conversation_key, start_msg_fp, end_msg_fp, cut_span_hash, card_text, pointer_only, saved_tokens, rewrite_tokens, trigger_type, step_end_seq, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(cut_id) DO NOTHING`
      )
      .run(
        cut.cutId,
        canonicalConv,
        cut.startMsgFp,
        cut.endMsgFp,
        cut.cutSpanHash ?? "",
        cut.cardText,
        BigInt(Math.trunc(cut.pointerOnly ? 1 : 0)),
        BigInt(Math.trunc(cut.savedTokens)),
        BigInt(Math.trunc(cut.rewriteTokens)),
        cut.triggerType,
        BigInt(Math.trunc(cut.stepEndSeq)),
        BigInt(Math.trunc(cut.createdAt))
      );
  }

  public listCuts(conversationKey: string): SpineCutRecord[] {
    const canonicalConv = this.resolveCanonicalSessionId(conversationKey);
    const rows = this.db
      .prepare("SELECT * FROM spine_cuts WHERE conversation_key = ? OR conversation_key = ? ORDER BY seq ASC")
      .all(canonicalConv, conversationKey);
    return rows.map((r) => ({
      cutId: String(r.cut_id),
      conversationKey: String(r.conversation_key),
      startMsgFp: String(r.start_msg_fp),
      endMsgFp: String(r.end_msg_fp),
      cutSpanHash: r.cut_span_hash ? String(r.cut_span_hash) : undefined,
      cardText: String(r.card_text),
      pointerOnly: Number(r.pointer_only ?? 0) === 1,
      savedTokens: Number(r.saved_tokens ?? 0),
      rewriteTokens: Number(r.rewrite_tokens ?? 0),
      triggerType: String(r.trigger_type) as SpineCutRecord["triggerType"],
      stepEndSeq: Number(r.step_end_seq ?? 0),
      createdAt: Number(r.created_at ?? 0),
    }));
  }

  public cutHistory(id: string): CutHistory {
    const canonical = this.resolveCanonicalSessionId(id);
    const keys = canonical === id ? [id] : [canonical, id];
    const filter = canonical === id ? "conversation_key = ?" : "conversation_key IN (?, ?)";
    const scope = filter + " AND cut_id NOT GLOB 'fold_ack_*'";
    const snapshot = this.db.prepare(`
      SELECT COUNT(*) AS count, MAX(seq) AS last FROM spine_cuts WHERE ${scope}`).get(...keys);
    const count = Number(snapshot?.count ?? 0);
    const last = Number(snapshot?.last ?? 0);
    const page = this.db.prepare(`
      SELECT seq, trigger_type, saved_tokens, rewrite_tokens, created_at FROM spine_cuts
      WHERE ${scope} AND seq > ? AND seq <= ? ORDER BY seq LIMIT ? OFFSET ?`);
    let cursor = 0;
    let after = 0;
    return {
      count,
      lastId: count ? last : undefined,
      includesPrefix: previous => {
        if (!previous.count) return true;
        if (previous.count > count || typeof previous.lastId !== "number") return false;
        if (previous.count === count) return previous.lastId === last;
        // Alias merges can insert older cuts into the cached prefix. Its
        // previous final sequence must still be at the same ordinal.
        const row = this.db.prepare(`
          SELECT seq FROM spine_cuts WHERE ${scope} AND seq <= ?
          ORDER BY seq LIMIT 1 OFFSET ?`).get(...keys, last, previous.count - 1);
        if (Number(row?.seq) !== previous.lastId) return false;
        cursor = previous.count;
        after = previous.lastId;
        return true;
      },
      read(from, to) {
        const start = Math.max(0, Math.trunc(from));
        const end = Math.min(count, Math.trunc(to));
        if (!(end > start)) return [];
        // Continue sequential scans by indexed sequence. Random reads seek
        // from the beginning, always bounded by the same high-water mark.
        const resume = start === cursor;
        const rows = page.all(...keys, resume ? after : 0, last, end - start, resume ? 0 : start);
        cursor = start + rows.length;
        after = Number(rows.at(-1)?.seq ?? 0);
        return rows.map(row => ({
          triggerType: String(row.trigger_type) as SpineCutRecord["triggerType"],
          savedTokens: Number(row.saved_tokens),
          rewriteTokens: Number(row.rewrite_tokens),
          createdAt: Number(row.created_at),
        }));
      },
    };
  }

  public commitFold(session: SessionRuntimeState, expected: string, blobs: SaveBlobInput[], fold?: PendingStageFoldRecord): void {
    this.inTransaction(() => {
      const previous = this.getSessionState(session.conversationId);
      if (fold && this.listUnboundStageFolds(session.conversationId).some(row => row.stageTitle.startsWith("correction:"))) {
        throw Error("Session busy");
      }
      if (previous.penroStateJson !== expected) throw Error("No current fold notice");
      const saved = this.writeBlobsInternal(blobs);
      if (!saved.ok) throw Error("Unknown or unavailable session archive");
      if (fold) this.savePendingStageFold(fold);
      this.upsertSessionState(session);
    });
  }

  public savePendingStageFold(fold: PendingStageFoldRecord): void {
    const canonicalConv = this.resolveCanonicalSessionId(fold.conversationId);
    this.db
      .prepare(
        `INSERT INTO pending_stage_folds
          (fold_id, conversation_id, stage_title, summary, directory_xml, user_sections_json, plans_json, bound, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(fold_id) DO UPDATE SET
           stage_title = excluded.stage_title,
           summary = excluded.summary,
           directory_xml = excluded.directory_xml,
           user_sections_json = excluded.user_sections_json,
           plans_json = excluded.plans_json,
           bound = excluded.bound`
      )
      .run(
        fold.foldId,
        canonicalConv,
        fold.stageTitle,
        fold.summary,
        fold.directoryXml,
        fold.userSectionsJson,
        fold.plansJson || "[]",
        BigInt(fold.bound ? 1 : 0),
        BigInt(Math.trunc(fold.createdAt))
      );
  }

  public getPendingStageFold(foldId: string): PendingStageFoldRecord | undefined {
    const r = this.db
      .prepare("SELECT * FROM pending_stage_folds WHERE fold_id = ?")
      .get(foldId);
    if (!r) return undefined;
    return {
      foldId: String(r.fold_id),
      conversationId: String(r.conversation_id),
      stageTitle: String(r.stage_title),
      summary: String(r.summary),
      directoryXml: String(r.directory_xml),
      userSectionsJson: String(r.user_sections_json ?? "[]"),
      plansJson: String(r.plans_json ?? "[]"),
      bound: Number(r.bound ?? 0) === 1,
      createdAt: Number(r.created_at ?? 0),
    };
  }

  public listUnboundStageFolds(conversationId: string): PendingStageFoldRecord[] {
    const canonical = this.resolveCanonicalSessionId(conversationId);
    const rows = this.db
      .prepare(
        "SELECT * FROM pending_stage_folds WHERE (conversation_id = ? OR conversation_id = ?) AND bound = 0 ORDER BY created_at ASC"
      )
      .all(canonical, conversationId);
    return rows.map((r) => ({
      foldId: String(r.fold_id),
      conversationId: String(r.conversation_id),
      stageTitle: String(r.stage_title),
      summary: String(r.summary),
      directoryXml: String(r.directory_xml),
      userSectionsJson: String(r.user_sections_json ?? "[]"),
      plansJson: String(r.plans_json ?? "[]"),
      bound: Number(r.bound ?? 0) === 1,
      createdAt: Number(r.created_at ?? 0),
    }));
  }

  public markStageFoldBound(foldId: string): void {
    this.db
      .prepare("UPDATE pending_stage_folds SET bound = 1 WHERE fold_id = ?")
      .run(foldId);
  }

  private incrementRecallCount(conversationId: string): void {
    try {
      const s = this.getSessionState(conversationId);
      s.recallCount += 1;
      this.upsertSessionState(s);
    } catch {
      // Non-critical stat update
    }
  }

  public getSessionState(conversationId: string, defaultMode: CompactMode = "fusion"): SessionRuntimeState {
    const canonical = this.resolveCanonicalSessionId(conversationId);
    const row = this.db
      .prepare("SELECT * FROM session_state WHERE conversation_id = ?")
      .get(canonical);
    if (!row) return defaultSessionState(canonical, defaultMode);
    return {
      conversationId: String(row.conversation_id),
      mode: (row.mode as CompactMode) || defaultMode,
      gatewayActiveUntil: Number(row.gateway_active_until ?? 0),
      totalTokensEst: Number(row.total_tokens_est ?? 0),
      prevMeasuredTokens: Number(row.prev_measured_tokens ?? 0),
      transcriptByteCursor: Number(row.transcript_byte_cursor ?? 0),
      stepCountEst: Number(row.step_count_est ?? 0),
      recallCount: Number(row.recall_count ?? 0),
      archiveCount: Number(row.archive_count ?? 0),
      lastFoldNoticeStep: Number(row.last_fold_notice_step ?? -100),
      lastFoldTokensEst: Number(row.last_fold_tokens_est ?? 0),
      consecutiveFoldFailures: Number(row.consecutive_fold_failures ?? 0),
      foldRetryNotBeforeMs: Number(row.fold_retry_not_before_ms ?? 0),
      lastMidTurnAttemptStep: Number(row.last_mid_turn_attempt_step ?? -100),
      lastCutStep: Number(row.last_cut_step ?? -100),
      lastCutTokensEst: Number(row.last_cut_tokens_est ?? 0),
      lastTurnAnchorFp: String(row.last_turn_anchor_fp ?? ""),
      rollingWindowStartStep: Number(row.rolling_window_start_step ?? 0),
      rollingCutCount: Number(row.rolling_cut_count ?? 0),
      rollingRewriteTokens: Number(row.rolling_rewrite_tokens ?? 0),
      lastSeenOfficialCompactionFp: String(row.last_seen_official_fp ?? ""),
      skipNextCutForOfficialCompaction: Number(row.skip_next_cut_official ?? 0) === 1,
      lastOfficialCompactionMs: Number(row.last_official_compaction_ms ?? 0),
      shadowWarnedOnce: Number(row.shadow_warned_once ?? 0) === 1,
      penroStateJson: String(row.penro_state_json ?? ""),
      surfaceGroupsJson: String(row.surface_groups_json ?? ""),
      updatedAt: Number(row.updated_at ?? Date.now()),
    };
  }

  public commitRecall(expected: SessionRuntimeState, feedback?: string): boolean {
    return this.inTransaction(() => {
      const current = this.getSessionState(expected.conversationId, expected.mode);
      if (!applyRecall(current, expected, feedback)) return false;
      this.upsertSessionState(current);
      return true;
    });
  }

  public upsertSessionState(s: SessionRuntimeState): void {
    const canonical = this.resolveCanonicalSessionId(s.conversationId);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO session_state (
          conversation_id, mode, gateway_active_until, total_tokens_est, prev_measured_tokens,
          transcript_byte_cursor, step_count_est, recall_count, archive_count,
          last_fold_notice_step, last_fold_tokens_est, consecutive_fold_failures, fold_retry_not_before_ms,
          last_mid_turn_attempt_step, last_cut_step, last_cut_tokens_est, last_turn_anchor_fp,
          rolling_window_start_step, rolling_cut_count, rolling_rewrite_tokens, last_seen_official_fp,
          skip_next_cut_official, last_official_compaction_ms, shadow_warned_once,
          penro_state_json, surface_groups_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          mode = excluded.mode,
          total_tokens_est = excluded.total_tokens_est,
          prev_measured_tokens = excluded.prev_measured_tokens,
          transcript_byte_cursor = excluded.transcript_byte_cursor,
          step_count_est = excluded.step_count_est,
          recall_count = excluded.recall_count,
          archive_count = excluded.archive_count,
          last_fold_notice_step = excluded.last_fold_notice_step,
          last_fold_tokens_est = excluded.last_fold_tokens_est,
          consecutive_fold_failures = excluded.consecutive_fold_failures,
          fold_retry_not_before_ms = excluded.fold_retry_not_before_ms,
          last_mid_turn_attempt_step = excluded.last_mid_turn_attempt_step,
          last_cut_step = excluded.last_cut_step,
          last_cut_tokens_est = excluded.last_cut_tokens_est,
          last_turn_anchor_fp = excluded.last_turn_anchor_fp,
          rolling_window_start_step = excluded.rolling_window_start_step,
          rolling_cut_count = excluded.rolling_cut_count,
          rolling_rewrite_tokens = excluded.rolling_rewrite_tokens,
          last_seen_official_fp = excluded.last_seen_official_fp,
          skip_next_cut_official = excluded.skip_next_cut_official,
          last_official_compaction_ms = excluded.last_official_compaction_ms,
          shadow_warned_once = excluded.shadow_warned_once,
          penro_state_json = excluded.penro_state_json,
          surface_groups_json = excluded.surface_groups_json,
          updated_at = excluded.updated_at`
      )
      .run(
        canonical,
        s.mode,
        0,
        BigInt(Math.trunc(s.totalTokensEst)),
        BigInt(Math.trunc(s.prevMeasuredTokens)),
        BigInt(Math.trunc(s.transcriptByteCursor)),
        BigInt(Math.trunc(s.stepCountEst)),
        BigInt(Math.trunc(s.recallCount)),
        BigInt(Math.trunc(s.archiveCount)),
        BigInt(Math.trunc(s.lastFoldNoticeStep)),
        BigInt(Math.trunc(s.lastFoldTokensEst)),
        BigInt(Math.trunc(s.consecutiveFoldFailures)),
        BigInt(Math.trunc(s.foldRetryNotBeforeMs)),
        BigInt(Math.trunc(s.lastMidTurnAttemptStep)),
        BigInt(Math.trunc(s.lastCutStep)),
        BigInt(Math.trunc(s.lastCutTokensEst)),
        s.lastTurnAnchorFp,
        BigInt(Math.trunc(s.rollingWindowStartStep)),
        BigInt(Math.trunc(s.rollingCutCount)),
        BigInt(Math.trunc(s.rollingRewriteTokens)),
        s.lastSeenOfficialCompactionFp,
        BigInt(s.skipNextCutForOfficialCompaction ? 1 : 0),
        BigInt(Math.trunc(s.lastOfficialCompactionMs)),
        BigInt(s.shadowWarnedOnce ? 1 : 0),
        s.penroStateJson || "",
        s.surfaceGroupsJson || "",
        BigInt(Math.trunc(now))
      );
  }

  // Ordinary session snapshots may be stale. Only lease writes and temporary
  // archive pins inside a transaction may change the eviction deadline.
  private setGatewayExpiry(session: SessionRuntimeState, until: number): void {
    this.db.prepare(`
      INSERT INTO session_state (conversation_id, mode, gateway_active_until, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        gateway_active_until = excluded.gateway_active_until, updated_at = excluded.updated_at
    `).run(session.conversationId, session.mode, BigInt(Math.trunc(until)), Date.now());
  }

  public touchGatewayLease(
    conversationId: string, ttlMs: number, defaultMode: CompactMode = "fusion", owner?: GatewayLeaseOwner
  ): SessionRuntimeState {
    return this.inTransaction(() => {
      const session = this.getSessionState(conversationId, defaultMode);
      session.gatewayActiveUntil = Date.now() + ttlMs;
      this.setGatewayExpiry(session, session.gatewayActiveUntil);
      if (owner) {
        this.db.prepare(`
          INSERT OR REPLACE INTO gateway_lease_owners (conversation_id, pid, instance, expires_at)
          VALUES (?, ?, ?, ?)
        `).run(session.conversationId, owner.pid, owner.instance, session.gatewayActiveUntil);
      } else {
        this.db.prepare("DELETE FROM gateway_lease_owners WHERE conversation_id = ?").run(session.conversationId);
      }
      return session;
    });
  }

  private clearGatewayLease(conversationId: string, expectedUntil: number): void {
    const result = this.db.prepare("UPDATE session_state SET gateway_active_until = 0 WHERE conversation_id = ? AND gateway_active_until = ?")
      .run(conversationId, BigInt(expectedUntil));
    if (Number(result.changes) > 0) {
      this.db.prepare("DELETE FROM gateway_lease_owners WHERE conversation_id = ? AND expires_at = ?")
        .run(conversationId, BigInt(expectedUntil));
    }
  }

  public releaseGatewayLease(conversationId: string, expectedUntil: number, instance?: string): void {
    this.inTransaction(() => {
      if (instance !== undefined) {
        const owner = this.db.prepare(`
          SELECT 1 FROM gateway_lease_owners WHERE conversation_id = ? AND expires_at = ? AND instance = ?
        `).get(conversationId, BigInt(expectedUntil), instance);
        if (!owner) return;
      }
      this.clearGatewayLease(conversationId, expectedUntil);
    });
  }

  /**
   * Exact `#114` atomic shadow capacity admission & rotation (`test/penro-hybrid.mjs` lines 1328–1432):
   * - Accounts for both body and metadata bytes (`total_bytes`).
   * - Protects all archives belonging to `protectedConversationId` (when admitting an incoming write),
   *   all archives belonging to sessions with an active lease (`gateway_active_until > now`),
   *   and all committed `cut:<cutId>` / `fold:<id>` entries referenced in `spine_cuts`.
   * - Pre-checks total evictable bytes BEFORE deleting a single row so failed admission leaves
   *   existing archives 100% untouched!
   */
  public evictToBudget(
    targetBytes: number,
    protectedConversationId?: string,
    useOwnTransaction = true
  ): { ok: boolean; evictedCount: number; remainingBytes: number } {
    if (useOwnTransaction) {
      try {
        return this.inTransaction(() => this.evictToBudget(targetBytes, protectedConversationId, false));
      } catch {
        return { ok: false, evictedCount: 0, remainingBytes: targetBytes + 1 };
      }
    }
    try {
      const sumRow = this.db
        .prepare("SELECT COALESCE(SUM(total_bytes), 0) AS total_bytes FROM shadow_blobs")
        .get();
      let currentBytes = Number(sumRow?.total_bytes ?? 0);
      if (currentBytes <= targetBytes) {
        return { ok: true, evictedCount: 0, remainingBytes: currentBytes };
      }

      const now = Date.now();
      const protectedConvs = new Set<string>();
      if (protectedConversationId) {
        protectedConvs.add(this.resolveCanonicalSessionId(protectedConversationId));
      }
      const liveRows = this.db
        .prepare("SELECT conversation_id FROM session_state WHERE gateway_active_until > ?")
        .all(BigInt(now));
      for (const r of liveRows) {
        if (typeof r.conversation_id === "string") protectedConvs.add(r.conversation_id);
      }

      const allBlobs = this.db
        .prepare("SELECT rowid, conversation_id, kind, ref_id, total_bytes, meta_json FROM shadow_blobs ORDER BY created_at ASC, rowid ASC")
        .all();
      const cutRefs = this.db
        .prepare("SELECT conversation_key, cut_id, card_text FROM spine_cuts")
        .all()
        .map(cr => ({ conversationKey: String(cr.conversation_key), cutId: String(cr.cut_id), cardText: String(cr.card_text) }));
      const protectedPairs = protectedArchiveRefs(cutRefs, allBlobs.map(b => ({
        conversationId: String(b.conversation_id), refId: String(b.ref_id), metaJson: String(b.meta_json ?? "{}"),
      })));

      const victims = [];
      let evictableBytes = 0;
      for (const b of allBlobs) {
        const conv = String(b.conversation_id);
        const ref = String(b.ref_id);
        if (protectedConvs.has(conv) || protectedPairs.has(`${conv}\0${ref}`)) {
          continue;
        }
        const tb = Number(b.total_bytes ?? 0);
        victims.push(b);
        evictableBytes += tb;
      }

      // Atomic pre-check (`#114`): refuse BEFORE deleting anything if evicting all unprotected blobs cannot meet targetBytes!
      if (currentBytes - evictableBytes > targetBytes) {
        return { ok: false, evictedCount: 0, remainingBytes: currentBytes };
      }

      let evictedCount = 0;
      const histories = new Map<string, IngressHistory>();
      const delStmt = this.db.prepare("DELETE FROM shadow_blobs WHERE rowid = ?");
      for (const v of victims) {
        if (currentBytes <= targetBytes) break;
        if (v.kind === "ingress" && String(v.ref_id).startsWith("ingress:")) {
          const id = String(v.conversation_id);
          const history = histories.get(id) ?? this.ingressHistory(id) ?? emptyIngressHistory();
          retainIngress(history, String(v.ref_id), extractSavedTokensFromMeta(String(v.meta_json)));
          histories.set(id, history);
        }
        delStmt.run(v.rowid);
        currentBytes -= Number(v.total_bytes);
        evictedCount++;
      }

      for (const [id, history] of histories) this.writeIngressHistory(id, history);
      if (evictedCount > 0) {
        try {
          this.db.exec("PRAGMA incremental_vacuum(64);");
        } catch {
          // Non-fatal vacuum failure
        }
      }
      return { ok: currentBytes <= targetBytes, evictedCount, remainingBytes: Math.max(0, currentBytes) };
    } catch (error) {
      // Roll back archive removal and its receipts together.
      if (this.transactionDepth) throw error;
      return { ok: false, evictedCount: 0, remainingBytes: targetBytes + 1 };
    }
  }

  public recentSessions() {
    const rows = this.db.prepare(`
      SELECT conversation_id, updated_at FROM session_state
      WHERE conversation_id != '__doctor__'
      ORDER BY updated_at DESC, conversation_id LIMIT 100`).all();
    return rows.map(row => ({ sessionId: String(row.conversation_id), updatedAt: Number(row.updated_at) }));
  }

  public updateCheckpoint<T>(id: string, update: (state: CheckpointState) => T): T {
    return this.inTransaction(() => {
      const key = this.resolveCanonicalSessionId(id);
      const row = this.db.prepare("SELECT state_json FROM session_checkpoints WHERE conversation_id = ?").get(key);
      const previous = String(row?.state_json ?? "{}");
      const state: CheckpointState = JSON.parse(previous);
      const result = update(state);
      const next = JSON.stringify(state);
      if (next !== previous) {
        this.db.prepare(`INSERT INTO session_checkpoints (conversation_id, state_json) VALUES (?, ?)
          ON CONFLICT(conversation_id) DO UPDATE SET state_json = excluded.state_json`).run(key, next);
      }
      return result;
    });
  }

  public recentArchivePointers(id: string) {
    const canonical = this.resolveCanonicalSessionId(id);
    const rows = this.db.prepare(`SELECT ref_id, tool_name, byte_len,
      CASE WHEN ref_id GLOB 'cut:official_*' THEN meta_json END AS official_meta FROM shadow_blobs
      WHERE conversation_id = ? AND (ref_id GLOB 'ingress:*' OR ref_id GLOB 'cut:*' OR ref_id GLOB 'fold:*')
      ORDER BY created_at DESC, rowid DESC LIMIT 12`).all(canonical);
    const checkpoint = rows.some(row => row.official_meta)
      ? this.db.prepare("SELECT state_json FROM session_checkpoints WHERE conversation_id = ?").get(canonical)
      : undefined;
    return archivePointers(rows.map(row => ({
      target: String(row.ref_id), tool: String(row.tool_name), bytes: Number(row.byte_len),
      metaJson: row.official_meta ? String(row.official_meta) : undefined,
    })), checkpoint ? JSON.parse(String(checkpoint.state_json)) : undefined);
  }

  private ingressHistory(id: string): IngressHistory | undefined {
    const row = this.db.prepare("SELECT state_json FROM evicted_ingress WHERE conversation_id = ?").get(id);
    return row ? JSON.parse(String(row.state_json)) : undefined;
  }

  private writeIngressHistory(id: string, history: IngressHistory): void {
    this.db.prepare(`INSERT INTO evicted_ingress (conversation_id, state_json) VALUES (?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET state_json = excluded.state_json`).run(id, JSON.stringify(history));
  }

  public sessionIngress(id: string) {
    const canonical = this.resolveCanonicalSessionId(id);
    // Read both sources in a single snapshot so a concurrent rotation cannot count twice.
    const row = this.db.prepare(`
      WITH history AS (
        SELECT state_json FROM evicted_ingress WHERE conversation_id = ?
      ), current AS (
        SELECT CASE WHEN json_valid(meta_json) THEN meta_json ELSE '{}' END AS meta
        FROM shadow_blobs
        WHERE conversation_id = ? AND kind = 'ingress' AND ref_id GLOB 'ingress:*'
          AND ref_id NOT IN (SELECT key FROM history, json_each(state_json, '$.recent'))
      )
      SELECT COUNT(*) + COALESCE((SELECT json_extract(state_json, '$.offloads') FROM history), 0) AS offloads,
        TOTAL(CASE WHEN json_type(meta, '$.savedTokens') IN ('integer', 'real')
          AND json_extract(meta, '$.savedTokens') > 0 THEN ROUND(json_extract(meta, '$.savedTokens')) END)
          + COALESCE((SELECT json_extract(state_json, '$.savedTokens') FROM history), 0) AS saved_tokens
      FROM current`).get(canonical, canonical);
    return { offloads: Number(row?.offloads ?? 0), savedTokens: Number(row?.saved_tokens ?? 0) };
  }

  public getStats(settings: LiveCompactSettings): SpineStatsSummary {
    const byKind: SpineStatsSummary["byKind"] = {
      ingress: { count: 0, bytes: 0, tokens: 0 },
      cut: { count: 0, bytes: 0, tokens: 0 },
      fold: { count: 0, bytes: 0, tokens: 0 },
    };

    const blobRows = this.db
      .prepare(
        "SELECT ref_id, kind, byte_len, total_bytes, token_est, meta_json FROM shadow_blobs WHERE conversation_id != '__doctor__'"
      )
      .all();

    let totalBlobs = 0;
    let totalBytesUsed = 0;
    let ingressSavedTokensEst = 0;

    for (const br of blobRows) {
      const refId = String(br.ref_id ?? "");
      const k = String(br.kind) as ArchiveKind;
      const b = Number(br.byte_len ?? 0);
      const tb = Number(br.total_bytes ?? b);
      const t = Number(br.token_est ?? 0);
      totalBytesUsed += tb;
      if (refId.startsWith("raw:")) {
        // Companion raw tool result for bare `<toolCallId>` recall after `localCut`
        continue;
      }
      totalBlobs += 1;
      if (k in byKind) {
        byKind[k].count += 1;
        byKind[k].bytes += b;
        byKind[k].tokens += t;
      }
      if (k === "ingress") {
        ingressSavedTokensEst += extractSavedTokensFromMeta(String(br.meta_json ?? "{}"));
      }
    }

    const cutRows = this.db
      .prepare(
        `SELECT
           trigger_type,
           COUNT(*) AS cnt,
           COALESCE(SUM(pointer_only), 0) AS ptr_cnt,
           COALESCE(SUM(saved_tokens), 0) AS saved,
           COALESCE(SUM(rewrite_tokens), 0) AS rewrite
         FROM spine_cuts
         WHERE cut_id NOT LIKE 'fold_ack_%'
         GROUP BY trigger_type`
      )
      .all();

    let midTurn = 0;
    let turnEnd = 0;
    let stageFoldReplacements = 0;
    let pointerOnly = 0;
    let cutSavedTokens = 0;
    let cutRewriteTokens = 0;

    for (const r of cutRows) {
      const tt = String(r.trigger_type);
      const cnt = Number(r.cnt ?? 0);
      if (tt === "mid-turn") midTurn += cnt;
      else if (tt === "turn-end") turnEnd += cnt;
      else if (tt === "stage-fold") stageFoldReplacements += cnt;
      pointerOnly += Number(r.ptr_cnt ?? 0);
      cutSavedTokens += Number(r.saved ?? 0);
      cutRewriteTokens += Number(r.rewrite ?? 0);
    }

    const now = Date.now();
    const sAgg = this.db
      .prepare(
        `SELECT
           COUNT(*) AS sess_cnt,
           COALESCE(SUM(CASE WHEN gateway_active_until > ? THEN 1 ELSE 0 END), 0) AS bridge_cnt
         FROM session_state
         WHERE conversation_id != '__doctor__'`
      )
      .get(BigInt(now));

    const summary: SpineStatsSummary = {
      version: ENGINE_VERSION,
      backend: this.backend,
      dbPath: this.dbPath,
      mode: settings.mode,
      layers: {
        standDown: settings.standDown,
        firstStepPrefix: settings.firstStepPrefix,
        localCut: settings.localCut,
        ingressOffload: settings.ingressOffload,
        stageFold: settings.stageFold,
        midTurnCut: settings.midTurnCut,
      },
      totalBlobs,
      totalBytesUsed,
      maxBytesCap: settings.shadowMaxBytes,
      byKind,
      cuts: {
        totalCommitted: midTurn + turnEnd + stageFoldReplacements,
        midTurn,
        turnEnd,
        stageFoldReplacements,
        pointerOnly,
        savedTokens: cutSavedTokens,
        rewriteTokens: cutRewriteTokens,
      },
      ingressSavedTokensEst,
      totalSavedTokensEst: cutSavedTokens + ingressSavedTokensEst,
      activeSessions: Number(sAgg?.sess_cnt ?? 0),
      bridgeActiveSessions: Number(sAgg?.bridge_cnt ?? 0),
    };

    writeSpineStatsSnapshot(this.shadowDir, summary);
    return summary;
  }

  private mapRowToBlob(r: Record<string, unknown>): ShadowBlobRecord {
    return {
      refId: String(r.ref_id),
      rootConversationId: String(r.conversation_id),
      conversationId: String(r.conversation_id),
      kind: String(r.kind) as ArchiveKind,
      toolName: String(r.tool_name),
      filePath: String(r.file_path ?? ""),
      sha256: String(r.sha256),
      byteLen: Number(r.byte_len ?? 0),
      tokenEst: Number(r.token_est ?? 0),
      isError: Number(r.is_error ?? 0) === 1,
      metaJson: String(r.meta_json ?? "{}"),
      rawText: String(r.raw_text ?? ""),
      createdAt: Number(r.created_at ?? 0),
    };
  }

  public close(): void {
    try {
      this.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
    } catch {
      // Ignore passive checkpoint error
    }
    this.db.close();
  }
}

// The token is part of the filename, so two reclaimers that saw the same dead
// PID cannot remove a successor's marker. rmdir only succeeds on an empty lock.
function removeFileLock(dir: string, marker?: string): void {
  try {
    if (marker) fs.unlinkSync(path.join(dir, marker));
    fs.rmdirSync(dir);
  } catch {
    // Another contender may have already removed or replaced the directory.
  }
}

function recoverFileLock(dir: string): void {
  try {
    // A legacy zero-byte lock has no verifiable owner. Leave it alone.
    if (!fs.lstatSync(dir).isDirectory()) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (entries.length === 0) return removeFileLock(dir);
    const marker = entries[0];
    if (entries.length !== 1 || !marker?.isFile()) return;
    const match = /^owner-([1-9]\d*)-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.exec(marker.name);
    if (!match) return;
    const pid = Number(match[1]);
    if (Number.isSafeInteger(pid) && !processExists(pid)) removeFileLock(dir, marker.name);
  } catch {
    // A changing or unreadable lock never grants permission to write.
  }
}

class FileSpineStore implements ISpineStore {
  public readonly backend = "fs-jsonl-fallback" as const;
  public readonly dbPath: string;
  private readonly shadowDir: string;
  private readonly maxBytes: number;

  constructor(shadowDir: string, storeFile: string, maxBytes: number) {
    this.shadowDir = shadowDir;
    this.dbPath = storeFile;
    this.maxBytes = maxBytes;
    if (!fs.existsSync(storeFile) || !Object.keys(this.readState().gatewayLeases).length) return;
    this.withFileLock(() => {
      const state = this.readState();
      const now = Date.now();
      let changed = false;
      for (const [id, lease] of Object.entries(state.gatewayLeases)) {
        if (!lease || !Number.isSafeInteger(lease.until)) continue;
        if (lease.until > now) {
          const session = state.sessions[id];
          if (session?.gatewayActiveUntil !== lease.until || !missingLeaseOwner(lease.pid, lease.instance, lease.until)) continue;
          session.gatewayActiveUntil = 0;
        }
        delete state.gatewayLeases[id];
        changed = true;
      }
      if (changed) this.writeState(state);
    });
  }

  private blobKey(conv: string, refId: string): string {
    return `${conv}\0${refId}`;
  }

  private totalEntryBytes(b: ShadowBlobRecord): number {
    return b.byteLen + Buffer.byteLength(b.metaJson || "{}", "utf8");
  }

  private readState(): {
    blobs: Record<string, ShadowBlobRecord>;
    evictedIngress?: Record<string, IngressHistory>;
    cuts: SpineCutRecord[];
    pendingFolds: Record<string, PendingStageFoldRecord>;
    aliases: Record<string, string>;
    sessions: Record<string, SessionRuntimeState>;
    checkpoints: Record<string, CheckpointState>;
    gatewayLeases: Record<string, GatewayLease>;
    forkLineages: Record<string, ForkLineage>;
  } {
    if (!fs.existsSync(this.dbPath)) {
      return { blobs: {}, cuts: [], pendingFolds: {}, aliases: {}, sessions: {}, checkpoints: {}, gatewayLeases: {}, forkLineages: {} };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.dbPath, "utf8"));
      const forkLineages = parsed.forkLineages &&
        typeof parsed.forkLineages === "object" &&
        !Array.isArray(parsed.forkLineages)
        ? parsed.forkLineages
        : {};
      return {
        blobs: parsed.blobs ?? {},
        evictedIngress: parsed.evictedIngress,
        cuts: parsed.cuts ?? [],
        pendingFolds: parsed.pendingFolds ?? {},
        aliases: parsed.aliases ?? {},
        sessions: parsed.sessions ?? {},
        checkpoints: parsed.checkpoints ?? {},
        gatewayLeases: parsed.gatewayLeases ?? {},
        forkLineages,
      };
    } catch {
      return { blobs: {}, cuts: [], pendingFolds: {}, aliases: {}, sessions: {}, checkpoints: {}, gatewayLeases: {}, forkLineages: {} };
    }
  }

  private writeState(data: ReturnType<FileSpineStore["readState"]>): void {
    const tmp = `${this.dbPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.dbPath);
  }

  public bindSessionAlias(aliasKey: string, canonicalId: string): void {
    const a = aliasKey.trim();
    const c = canonicalId.trim();
    if (!a || !c || a === c) return;
    this.withFileLock(() => {
      const state = this.readState();
      for (const b of Object.values(state.blobs)) {
        if (b.conversationId !== a) continue;
        const existing = state.blobs[this.blobKey(c, b.refId)];
        if (existing && existing.sha256 !== b.sha256) return;
      }
      state.aliases[a] = c;
      const receipts = state.evictedIngress;
      const source = receipts?.["session:" + a];
      if (receipts && source) {
        const target = receipts["session:" + c] ??= emptyIngressHistory();
        mergeIngress(target, source);
        delete receipts["session:" + a];
      }
      if (state.checkpoints["session:" + a]) {
        state.checkpoints["session:" + c] ??= state.checkpoints["session:" + a]!;
        delete state.checkpoints["session:" + a];
      }
      for (const cut of state.cuts) {
        if (cut.conversationKey === a) cut.conversationKey = c;
      }
      const nextBlobs: Record<string, ShadowBlobRecord> = {};
      for (const b of Object.values(state.blobs)) {
        const conv = b.conversationId === a ? c : b.conversationId;
        nextBlobs[this.blobKey(conv, b.refId)] = { ...b, conversationId: conv, rootConversationId: conv };
      }
      state.blobs = nextBlobs;
      for (const pf of Object.values(state.pendingFolds)) {
        if (pf.conversationId === a) pf.conversationId = c;
      }
      this.writeState(state);
    });
  }

  public resolveCanonicalSessionId(rawId?: string): string {
    return this.canonicalFromState(this.readState(), rawId);
  }

  private canonicalFromState(state: ReturnType<FileSpineStore["readState"]>, rawId?: string): string {
    const trimmed = (rawId || "").trim();
    if (trimmed) {
      return state.aliases[trimmed] ?? trimmed;
    }
    const ordered = Object.values(state.sessions)
      .filter((s) => s.conversationId !== "__doctor__")
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    if (ordered[0]) {
      return state.aliases[ordered[0].conversationId] ?? ordered[0].conversationId;
    }
    return "default-session";
  }

  public hasSession(id: string): boolean {
    if (typeof id !== "string" || !id.trim() || id.includes("\0")) return false;
    const canonical = this.resolveCanonicalSessionId(id);
    const state = this.readState();
    if (state.sessions && Object.prototype.hasOwnProperty.call(state.sessions, canonical)) return true;
    return Boolean(state.evictedIngress?.["session:" + canonical]) ||
      Object.values(state.blobs).some(b => b.conversationId === canonical) ||
      state.cuts.some(c => c.conversationKey === canonical);
  }

  private forkLineageLookupFromState(
    forkLineages: Record<string, ForkLineage>
  ): ForkLineageLookup {
    const cache = new Map<string, ForkLineage | undefined>();
    return (canonicalId: string): ForkLineage | undefined => {
      if (cache.has(canonicalId)) return cache.get(canonicalId);
      const raw = forkLineages?.[canonicalId];
      const result = raw === undefined ? undefined : normalizeForkLineage(canonicalId, raw);
      cache.set(canonicalId, result);
      return result;
    };
  }

  public getForkLineage(childId: string): ForkLineage | undefined {
    try {
      const canonicalizer = createForkCanonicalResolver(this);
      const canonicalChild = canonicalizer.resolve(childId);
      if (!canonicalChild) return undefined;
      const state = this.readState();
      const lookup = this.forkLineageLookupFromState(state.forkLineages);
      const lineage = lookup(canonicalChild);
      if (!lineage || !validateForkLineageAuthorization(canonicalChild, lineage, lookup, canonicalizer.isSelfCanonical)) return undefined;
      if (!lineage) return undefined;
      return { parentId: lineage.parentId, boundary: lineage.boundary, grants: lineage.grants.map(g => ({ ...g })) };
    } catch {
      return undefined;
    }
  }

  public saveForkLineage(childId: string, lineage: ForkLineage, backfill: boolean | "replay" = false): boolean {
    try {
      return this.withFileLock(() => {
        if (fs.existsSync(this.dbPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(this.dbPath, "utf8"));
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
          } catch {
            return false;
          }
        }
        const canonicalizer = createForkCanonicalResolver(this);
        const canonicalInput = canonicalizeForkLineageInput(canonicalizer.resolve, childId, lineage);
        if (!canonicalInput) return false;
        const { childId: canonicalChild, lineage: normalized } = canonicalInput;
        const state = this.readState();
        if (Object.prototype.hasOwnProperty.call(state.forkLineages, canonicalChild)) {
          const existing = normalizeForkLineage(canonicalChild, state.forkLineages[canonicalChild]);
          if (!existing) return false;
          if (sameForkLineage(existing, normalized)) return true;
          if (!backfill || !canBackfill(existing, normalized, backfill)) return false;
        } else if (backfill) {
          return false;
        }

        const lookup = this.forkLineageLookupFromState(state.forkLineages);
        if (!validateForkLineageAuthorization(canonicalChild, normalized, lookup, canonicalizer.isSelfCanonical)) return false;
        for (const grant of normalized.grants) {
          if ((backfill !== true || grant.officialTarget) && !verifiedForkGrantBlob(this, grant)) return false;
        }
        state.forkLineages[canonicalChild] = normalized;
        this.writeState(state);
        return true;
      });
    } catch {
      return false;
    }
  }

  public getInheritedBlob(childId: string, refId: string): ShadowBlobRecord | undefined {
    if (!isValidForkGrantRefId(refId)) return undefined;
    try {
      const canonicalizer = createForkCanonicalResolver(this);
      const canonicalChild = canonicalizer.resolve(childId);
      if (!canonicalChild) return undefined;
      const state = this.readState();
      const lookup = this.forkLineageLookupFromState(state.forkLineages);
      const lineage = lookup(canonicalChild);
      if (!lineage || !validateForkLineageAuthorization(canonicalChild, lineage, lookup, canonicalizer.isSelfCanonical)) return undefined;
      if (!lineage) return undefined;
      const grant = lineage.grants.find(g => g.refId === refId);
      if (!grant) return undefined;
      return verifiedForkGrantBlob(this, grant);
    } catch {
      return undefined;
    }
  }

  public findConversationByRef(refId: string): string | undefined {
    const state = this.readState();
    const hits = Object.values(state.blobs).filter((b) => b.refId === refId.trim());
    if (hits.length === 1) return this.resolveCanonicalSessionId(hits[0]!.conversationId);
    return undefined;
  }

  public listRawToolResults(conversationId: string, callId: string): ShadowBlobRecord[] {
    if (!validArchiveId("ingress", callId)) return [];
    const canonical = this.resolveCanonicalSessionId(conversationId);
    const state = this.readState();
    const base = this.blobKey(canonical, "raw:" + callId);
    return Object.keys(state.blobs)
      .filter(key => key === base || key.startsWith(base + "#"))
      .sort()
      .map(key => {
        const blob = state.blobs[key]!;
        if (this.blobKey(canonical, blob.refId) !== key || !matchesArchiveRecord(blob, blob.refId, canonical, this)) {
          throw Error("Unknown or unavailable session archive");
        }
        return blob;
      });
  }

  public getScopedBlob(refId: string, conversationId: string, countRecall = true): ShadowBlobRecord | undefined {
    const canonical = this.resolveCanonicalSessionId(conversationId);
    const state = this.readState();
    for (const cand of candidateRefs(refId)) {
      const hit = state.blobs[this.blobKey(canonical, cand)];
      if (hit && hit.conversationId === canonical) {
        if (!matchesArchiveRecord(hit, cand, canonical, this)) return undefined;
        if (!countRecall) return hit;
        this.withFileLock(() => {
          const fresh = this.readState();
          const sess = fresh.sessions[canonical] ?? defaultSessionState(canonical);
          sess.recallCount += 1;
          fresh.sessions[canonical] = sess;
          this.writeState(fresh);
        });
        return hit;
      }
    }
    return undefined;
  }

  public deleteBlob(refId: string, conversationId: string): boolean {
    return this.withFileLock(() => {
      const canonical = this.resolveCanonicalSessionId(conversationId);
      const state = this.readState();
      const k = this.blobKey(canonical, refId.trim());
      if (!(k in state.blobs)) return false;
      delete state.blobs[k];
      this.writeState(state);
      return true;
    });
  }

  public saveBlob(input: SaveBlobInput): { ok: boolean; sha256: string; byteLen: number; tokenEst: number; reason?: string } {
    const result = this.saveBlobsAtomic([input]);
    const clean = input.rawText;
    const byteLen = Buffer.byteLength(clean, "utf8");
    const sha256 = sha256Hex(clean);
    const tokenEst = estimateTokens(clean);
    const item = result.results?.[0];
    if (result.ok && item) {
      return { ok: true, sha256: item.sha256, byteLen: item.byteLen, tokenEst: item.tokenEst };
    }
    return { ok: false, sha256, byteLen, tokenEst, reason: result.reason || "archive-write-failed" };
  }

  public commitFold(session: SessionRuntimeState, expected: string, blobs: SaveBlobInput[], fold?: PendingStageFoldRecord): void {
    this.withFileLock(() => {
      const state = this.readState();
      const previous = state.sessions[session.conversationId] ?? defaultSessionState(session.conversationId, session.mode);
      if (fold && Object.values(state.pendingFolds).some(row => !row.bound &&
          (state.aliases[row.conversationId] ?? row.conversationId) === previous.conversationId &&
          row.stageTitle.startsWith("correction:"))) {
        throw Error("Session busy");
      }
      if (previous.penroStateJson !== expected) throw Error("No current fold notice");
      const saved = this.writeBlobsFileInternal(blobs, state);
      if (!saved.ok) throw Error("Unknown or unavailable session archive");
      if (fold) state.pendingFolds[fold.foldId] = fold;
      state.sessions[session.conversationId] = { ...session, gatewayActiveUntil: previous.gatewayActiveUntil };
      this.writeState(state);
    });
  }

  private withFileLock<T>(fn: () => T): T {
    const lockPath = this.dbPath + ".lock";
    const deadline = performance.now() + 5_000;
    const marker = "owner-" + process.pid + "-" + randomUUID();
    const staging = fs.mkdtempSync(lockPath + ".tmp-");
    let acquired = false;
    try {
      // Publish a non-empty directory atomically. A crash before rename only
      // leaves private staging data; a crash after rename leaves a known PID.
      fs.writeFileSync(path.join(staging, marker), "", { flag: "wx", mode: 0o600 });
      while (!acquired) {
        try {
          fs.renameSync(staging, lockPath);
          acquired = true;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (performance.now() >= deadline ||
              !["EEXIST", "ENOTEMPTY", "ENOTDIR", "EPERM", "EACCES", "EBUSY"].includes(code ?? "")) {
            throw err;
          }
          recoverFileLock(lockPath);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
        }
      }
      return fn();
    } finally {
      removeFileLock(acquired ? lockPath : staging, marker);
    }
  }

  public saveBlobsAtomic(inputs: SaveBlobInput[]): AtomicStoreWriteResult {
    if (!Array.isArray(inputs) || inputs.length === 0) return { ok: true, results: [] };
    try {
      return this.withFileLock(() => this.writeBlobsFileInternal(inputs));
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : "file-write-failed" };
    }
  }

  public saveCutWithBlobs(cut: SpineCutRecord, blobs: SaveBlobInput[]): AtomicStoreWriteResult {
    try {
      return this.withFileLock(() => {
        const state = this.readState();
        const canonical = this.resolveCanonicalSessionId(cut.conversationKey);
        const sess = state.sessions[canonical] ?? defaultSessionState(canonical);
        const previousLease = sess.gatewayActiveUntil;
        sess.gatewayActiveUntil = Math.max(previousLease, Date.now() + 60_000);
        state.sessions[canonical] = sess;
        const write = this.writeBlobsFileInternal(blobs, state);
        if (!write.ok) return write;
        sess.gatewayActiveUntil = previousLease;
        if (!state.cuts.some((c) => c.cutId === cut.cutId)) {
          state.cuts.push({ ...cut, conversationKey: canonical });
        }
        this.writeState(state);
        return { ...write, saved: (write.results || []).map((r) => r.refId) };
      });
    } catch (err) {
      return { ok: false, saved: [], reason: err instanceof Error ? err.message : "file-write-failed" };
    }
  }

  private writeBlobsFileInternal(
    inputs: SaveBlobInput[],
    preloadedState?: ReturnType<FileSpineStore["readState"]>
  ): AtomicStoreWriteResult {
    const state = preloadedState ?? this.readState();
    const results: SaveBlobsAtomicResultItem[] = [];
    const protectedConvs = new Set<string>();
    let inserted = false;

    for (const input of inputs) {
      if (!input.refId || !input.refId.trim()) return { ok: false, reason: "empty-archive-ref" };
      if (input.rawText.includes("\u0000")) return { ok: false, reason: "archive-contains-nul" };
      if (typeof input.rawText.isWellFormed === "function" && !input.rawText.isWellFormed()) {
        return { ok: false, reason: "archive-invalid-utf16" };
      }
      if (!validRawStep(input.refId, input.kind, input.meta)) return { ok: false, reason: "invalid-raw-step" };
      const canonical = this.resolveCanonicalSessionId(input.conversationId);
      const key = this.blobKey(canonical, input.refId);
      protectedConvs.add(canonical);
      const existing = state.blobs[key];
      let clean = input.rawText;
      if (isRawToolArchive(input.refId, input.meta)) {
        if (hasPruneMarker(clean)) {
          if (!existing) return { ok: false, reason: "archive-already-pruned" };
          if (prunedTextContradictsOriginal(clean, existing.rawText)) {
            return { ok: false, reason: "duplicate-tool-call-id" };
          }
          clean = existing.rawText;
        } else if (!verifyUpstreamRawToolText(this.dbPath, input.refId, clean, sha256Hex(clean), Buffer.byteLength(clean, "utf8"))) {
          return { ok: false, reason: "raw-original-verification-failed" };
        }
      }
      const byteLen = Buffer.byteLength(clean, "utf8");
      const sha256 = sha256Hex(clean);
      const tokenEst = estimateTokens(clean);
      if (existing) {
        if (existing.sha256 !== sha256) return { ok: false, reason: "archive-ref-conflict" };
        results.push({ refId: input.refId, sha256: existing.sha256, byteLen: existing.byteLen, tokenEst: existing.tokenEst });
        continue;
      }

      const metaJson = JSON.stringify({
        ...(input.meta ?? {}),
        sid: canonical,
        target: input.refId,
        sha256,
        bytes: byteLen,
      });
      const totalBytes = byteLen + Buffer.byteLength(metaJson, "utf8");
      if (totalBytes > this.maxBytes) return { ok: false, reason: "blob-exceeds-shadow-max-bytes" };

      const record: ShadowBlobRecord = {
        refId: input.refId,
        rootConversationId: canonical,
        conversationId: canonical,
        kind: input.kind,
        toolName: input.toolName,
        filePath: input.filePath ?? "",
        sha256,
        byteLen,
        tokenEst,
        isError: Boolean(input.isError),
        metaJson,
        rawText: clean,
        createdAt: Date.now(),
      };
      state.blobs[key] = record;
      inserted = true;
      results.push({ refId: input.refId, sha256, byteLen, tokenEst });
    }

    if (isShadowSecurityTripped()) return { ok: false, reason: "shadow-security-circuit-tripped" };

    // A pure retry cannot cause rotation, even after a lower quota on reopen.
    if (!inserted) return { ok: true, results };
    const now = Date.now();
    for (const s of Object.values(state.sessions)) {
      if (s.gatewayActiveUntil > now) protectedConvs.add(s.conversationId);
    }
    const protectedPairs = protectedArchiveRefs(state.cuts, Object.values(state.blobs));
    const entries = Object.entries(state.blobs).sort(([, a], [, b]) => a.createdAt - b.createdAt);
    let total = entries.reduce((acc, [, b]) => acc + this.totalEntryBytes(b), 0);
    if (total > this.maxBytes) {
      const evictable = entries
        .filter(([, b]) => !protectedConvs.has(b.conversationId) && !protectedPairs.has(this.blobKey(b.conversationId, b.refId)))
        .reduce((acc, [, b]) => acc + this.totalEntryBytes(b), 0);
      if (total - evictable > this.maxBytes) return { ok: false, reason: "eviction-failed" };
      for (const [k, b] of entries) {
        if (total <= this.maxBytes) break;
        if (protectedConvs.has(b.conversationId) || protectedPairs.has(this.blobKey(b.conversationId, b.refId))) continue;
        this.evictBlob(state, k, b);
        total -= this.totalEntryBytes(b);
      }
      if (total > this.maxBytes) return { ok: false, reason: "eviction-failed" };
    }

    if (!preloadedState) this.writeState(state);
    return { ok: true, results };
  }

  public readSlice(opts: ReadSliceOptions): ReadSliceResult {
    const state = this.readState();
    const canonical = this.resolveCanonicalSessionId(opts.conversationId);
    const parsed = parseRecallRef(opts.ref);
    let blob: ShadowBlobRecord | undefined;
    for (const cand of parsed.lookupCandidates) {
      const hit = state.blobs[this.blobKey(canonical, cand)];
      if (hit && hit.conversationId === canonical && matchesArchiveRecord(hit, cand, canonical, this)) {
        blob = hit;
        break;
      }
    }
    if (!blob) {
      return {
        found: false,
        refId: opts.ref,
        content: `[Shadow Miss: no archived entry found in current session for "${opts.ref}"]`,
      };
    }
    const sess = state.sessions[blob.conversationId] ?? defaultSessionState(blob.conversationId);
    sess.recallCount += 1;
    sess.updatedAt = Date.now();
    state.sessions[blob.conversationId] = sess;
    this.withFileLock(() => {
      const fresh = this.readState();
      const sess = fresh.sessions[blob!.conversationId] ?? defaultSessionState(blob!.conversationId);
      sess.recallCount += 1;
      fresh.sessions[blob!.conversationId] = sess;
      this.writeState(fresh);
    });
    return sliceBlobText(blob, opts, parsed.catalogOnly, parsed.lineRange);
  }

  public findMatches(
    queries: string[],
    conversationId?: string,
    maxMatches = 20,
    priorityToolCallId?: string,
    acceptRef?: (refId: string) => boolean
  ): SearchMatchItem[] {
    const state = this.readState();
    const canonical = conversationId ? this.resolveCanonicalSessionId(conversationId) : undefined;
    const cap = Math.max(1, Math.min(20, maxMatches));
    const allBlobs = Object.values(state.blobs)
      .filter(b => (canonical ? b.conversationId === canonical : b.conversationId !== "__doctor__") &&
        state.blobs[this.blobKey(b.conversationId, b.refId)] === b &&
        matchesArchiveRecord(b, b.refId, b.conversationId, this))
      .sort((a, b) => b.createdAt - a.createdAt);

    const cleanQ = [...new Set(queries.filter(q => q.trim()))].slice(0, 8);
    const { results, seen } = directMatches(cleanQ, priorityToolCallId, cap,
      ref => allBlobs.find(blob => blob.refId === ref), acceptRef);

    for (const q of cleanQ) {
      if (results.length >= cap) break;
      for (const blob of allBlobs) {
        if (results.length >= cap) break;
        const hits = literalHits(blob, q, cap);
        if (hits.length && acceptRef && !acceptRef(blob.refId)) continue;
        for (const hit of hits) {
          if (results.length >= cap) break;
          const key = hitKey(hit);
          if (seen.has(key)) continue;
          seen.add(key);
          hit.rrfScore = Number((1 / (RRF_K + results.length + 1)).toFixed(5));
          results.push(hit);
        }
      }
    }
    return results;
  }

  public recordCut(cut: SpineCutRecord): void {
    this.withFileLock(() => {
      const canonical = this.resolveCanonicalSessionId(cut.conversationKey);
      const state = this.readState();
      if (state.cuts.some((c) => c.cutId === cut.cutId)) return;
      state.cuts.push({ ...cut, conversationKey: canonical });
      this.writeState(state);
    });
  }

  public bindStageFold(foldId: string, cuts: SpineCutRecord[]): void {
    this.withFileLock(() => {
      const state = this.readState();
      for (const cut of cuts) {
        if (!state.cuts.some(c => c.cutId === cut.cutId)) state.cuts.push(cut);
      }
      const fold = state.pendingFolds[foldId];
      if (fold) fold.bound = true;
      this.writeState(state);
    });
  }

  public listCuts(conversationKey: string): SpineCutRecord[] {
    const canonical = this.resolveCanonicalSessionId(conversationKey);
    return this.readState().cuts.filter(
      (c) => c.conversationKey === canonical || c.conversationKey === conversationKey
    );
  }

  public cutHistory(id: string): CutHistory {
    const state = this.readState();
    const canonical = this.canonicalFromState(state, id);
    const entries: Array<CutHistoryRow & { cutId: string }> = [];
    for (const cut of state.cuts) {
      if ((cut.conversationKey !== canonical && cut.conversationKey !== id) || cut.cutId.startsWith("fold_ack_")) continue;
      const { cutId, triggerType, savedTokens, rewriteTokens, createdAt } = cut;
      entries.push({ cutId, triggerType, savedTokens, rewriteTokens, createdAt });
    }
    return {
      count: entries.length,
      lastId: entries.at(-1)?.cutId,
      includesPrefix: previous => !previous.count || (previous.count <= entries.length &&
        entries[previous.count - 1]?.cutId === previous.lastId),
      read: (from, to) => entries.slice(Math.max(0, from), Math.max(0, to)).map(({ cutId, ...entry }) => entry),
    };
  }

  public savePendingStageFold(fold: PendingStageFoldRecord): void {
    this.withFileLock(() => {
      const canonical = this.resolveCanonicalSessionId(fold.conversationId);
      const state = this.readState();
      state.pendingFolds[fold.foldId] = { ...fold, conversationId: canonical };
      this.writeState(state);
    });
  }

  public getPendingStageFold(foldId: string): PendingStageFoldRecord | undefined {
    return this.readState().pendingFolds[foldId];
  }

  public listUnboundStageFolds(conversationId: string): PendingStageFoldRecord[] {
    const canonical = this.resolveCanonicalSessionId(conversationId);
    return Object.values(this.readState().pendingFolds)
      .filter((f) => !f.bound && (f.conversationId === canonical || f.conversationId === conversationId))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  public markStageFoldBound(foldId: string): void {
    this.withFileLock(() => {
      const state = this.readState();
      const f = state.pendingFolds[foldId];
      if (!f) return;
      f.bound = true;
      this.writeState(state);
    });
  }

  public getSessionState(conversationId: string, defaultMode: CompactMode = "fusion"): SessionRuntimeState {
    const canonical = this.resolveCanonicalSessionId(conversationId);
    const state = this.readState();
    return {
      ...defaultSessionState(canonical, defaultMode),
      ...(state.sessions[canonical] ?? {}),
    };
  }

  public commitRecall(expected: SessionRuntimeState, feedback?: string): boolean {
    return this.withFileLock(() => {
      const state = this.readState();
      const canonical = this.canonicalFromState(state, expected.conversationId);
      const current = { ...defaultSessionState(canonical, expected.mode), ...state.sessions[canonical] };
      if (!applyRecall(current, expected, feedback)) return false;
      state.sessions[canonical] = { ...current, updatedAt: Date.now() };
      this.writeState(state);
      return true;
    });
  }

  public upsertSessionState(s: SessionRuntimeState): void {
    this.withFileLock(() => {
      const canonical = this.resolveCanonicalSessionId(s.conversationId);
      const state = this.readState();
      const until = state.sessions[canonical]?.gatewayActiveUntil ?? 0;
      state.sessions[canonical] = { ...s, conversationId: canonical, gatewayActiveUntil: until, updatedAt: Date.now() };
      this.writeState(state);
    });
  }

  public touchGatewayLease(
    conversationId: string, ttlMs: number, defaultMode: CompactMode = "fusion", owner?: GatewayLeaseOwner
  ): SessionRuntimeState {
    return this.withFileLock(() => {
      const canonical = this.resolveCanonicalSessionId(conversationId);
      const state = this.readState();
      const session = { ...defaultSessionState(canonical, defaultMode), ...state.sessions[canonical] };
      session.updatedAt = Date.now();
      session.gatewayActiveUntil = session.updatedAt + ttlMs;
      state.sessions[canonical] = session;
      if (owner) state.gatewayLeases[canonical] = { pid: owner.pid, instance: owner.instance, until: session.gatewayActiveUntil };
      else delete state.gatewayLeases[canonical];
      this.writeState(state);
      return session;
    });
  }

  public releaseGatewayLease(conversationId: string, expectedUntil: number, instance?: string): void {
    this.withFileLock(() => {
      const state = this.readState();
      const session = state.sessions[conversationId];
      if (session?.gatewayActiveUntil !== expectedUntil) return;
      const lease = state.gatewayLeases[conversationId];
      if (instance !== undefined && (lease?.instance !== instance || lease.until !== expectedUntil)) return;
      session.gatewayActiveUntil = 0;
      if (lease?.until === expectedUntil) delete state.gatewayLeases[conversationId];
      this.writeState(state);
    });
  }

  public evictToBudget(
    targetBytes: number,
    protectedConversationId?: string
  ): { ok: boolean; evictedCount: number; remainingBytes: number } {
    return this.withFileLock(() => this.evictToBudgetLocked(targetBytes, protectedConversationId));
  }

  private evictBlob(state: ReturnType<FileSpineStore["readState"]>, key: string, blob: ShadowBlobRecord): void {
    if (blob.kind === "ingress" && blob.refId.startsWith("ingress:")) {
      state.evictedIngress ??= {};
      const history = state.evictedIngress["session:" + blob.conversationId] ??= emptyIngressHistory();
      retainIngress(history, blob.refId, extractSavedTokensFromMeta(blob.metaJson));
    }
    delete state.blobs[key];
  }

  private evictToBudgetLocked(
    targetBytes: number,
    protectedConversationId?: string
  ): { ok: boolean; evictedCount: number; remainingBytes: number } {
    const state = this.readState();
    const entries = Object.entries(state.blobs).sort(([, a], [, b]) => a.createdAt - b.createdAt);
    let total = entries.reduce((acc, [, b]) => acc + this.totalEntryBytes(b), 0);
    if (total <= targetBytes) {
      return { ok: true, evictedCount: 0, remainingBytes: total };
    }
    const now = Date.now();
    const protectedConvs = new Set<string>();
    if (protectedConversationId) protectedConvs.add(this.resolveCanonicalSessionId(protectedConversationId));
    for (const s of Object.values(state.sessions)) {
      if (s.gatewayActiveUntil > now) protectedConvs.add(s.conversationId);
    }
    const protectedPairs = protectedArchiveRefs(state.cuts, Object.values(state.blobs));
    const victims = entries.filter(([, b]) =>
      !protectedConvs.has(b.conversationId) && !protectedPairs.has(this.blobKey(b.conversationId, b.refId))
    );
    const evictable = victims.reduce((acc, [, b]) => acc + this.totalEntryBytes(b), 0);
    if (total - evictable > targetBytes) {
      return { ok: false, evictedCount: 0, remainingBytes: total };
    }
    let evicted = 0;
    for (const [k, b] of victims) {
      if (total <= targetBytes) break;
      this.evictBlob(state, k, b);
      total -= this.totalEntryBytes(b);
      evicted++;
    }
    if (evicted > 0) this.writeState(state);
    return { ok: total <= targetBytes, evictedCount: evicted, remainingBytes: Math.max(0, total) };
  }

  public recentSessions() {
    return Object.values(this.readState().sessions)
      .filter(s => s.conversationId !== "__doctor__")
      .sort((a, b) => b.updatedAt - a.updatedAt || a.conversationId.localeCompare(b.conversationId))
      .slice(0, 100)
      .map(s => ({ sessionId: s.conversationId, updatedAt: s.updatedAt }));
  }

  public updateCheckpoint<T>(id: string, update: (state: CheckpointState) => T): T {
    return this.withFileLock(() => {
      const key = "session:" + this.resolveCanonicalSessionId(id);
      const data = this.readState();
      const state = data.checkpoints[key] ?? {};
      const previous = JSON.stringify(state);
      const result = update(state);
      if (JSON.stringify(state) !== previous) {
        data.checkpoints[key] = state;
        this.writeState(data);
      }
      return result;
    });
  }

  public recentArchivePointers(id: string) {
    const canonical = this.resolveCanonicalSessionId(id);
    const state = this.readState();
    const blobs = Object.values(state.blobs)
      .filter(blob => blob.conversationId === canonical && isValidForkRefId(blob.refId))
      .reverse().sort((a, b) => b.createdAt - a.createdAt).slice(0, 12);
    return archivePointers(blobs.map(blob => ({
      target: blob.refId, tool: blob.toolName, bytes: blob.byteLen, metaJson: blob.metaJson,
    })), state.checkpoints["session:" + canonical]);
  }

  public sessionIngress(id: string) {
    const state = this.readState();
    const canonical = state.aliases[id] ?? id;
    const history = state.evictedIngress?.["session:" + canonical] ?? emptyIngressHistory();
    let { offloads, savedTokens } = history;
    for (const blob of Object.values(state.blobs)) {
      if (blob.conversationId !== canonical || blob.kind !== "ingress" || !blob.refId.startsWith("ingress:")) continue;
      if (Object.hasOwn(history.recent, blob.refId)) continue;
      offloads++;
      savedTokens += extractSavedTokensFromMeta(blob.metaJson);
    }
    return { offloads, savedTokens };
  }

  public getStats(settings: LiveCompactSettings): SpineStatsSummary {
    const state = this.readState();
    const byKind: SpineStatsSummary["byKind"] = {
      ingress: { count: 0, bytes: 0, tokens: 0 },
      cut: { count: 0, bytes: 0, tokens: 0 },
      fold: { count: 0, bytes: 0, tokens: 0 },
    };
    let totalBlobs = 0;
    let totalBytesUsed = 0;
    let ingressSavedTokensEst = 0;
    for (const b of Object.values(state.blobs)) {
      if (b.conversationId === "__doctor__") continue;
      totalBytesUsed += this.totalEntryBytes(b);
      if (b.refId.startsWith("raw:")) continue;
      totalBlobs++;
      if (b.kind in byKind) {
        byKind[b.kind].count++;
        byKind[b.kind].bytes += b.byteLen;
        byKind[b.kind].tokens += b.tokenEst;
      }
      if (b.kind === "ingress") {
        ingressSavedTokensEst += extractSavedTokensFromMeta(b.metaJson);
      }
    }
    let midTurn = 0;
    let turnEnd = 0;
    let stageFoldReplacements = 0;
    let pointerOnly = 0;
    let savedTokens = 0;
    let rewriteTokens = 0;
    for (const c of state.cuts) {
      if (c.cutId.startsWith("fold_ack_")) continue;
      if (c.triggerType === "mid-turn") midTurn++;
      else if (c.triggerType === "turn-end") turnEnd++;
      else if (c.triggerType === "stage-fold") stageFoldReplacements++;
      if (c.pointerOnly) pointerOnly++;
      savedTokens += c.savedTokens;
      rewriteTokens += c.rewriteTokens;
    }
    const now = Date.now();
    const sessions = Object.values(state.sessions).filter((s) => s.conversationId !== "__doctor__");
    const summary: SpineStatsSummary = {
      version: ENGINE_VERSION,
      backend: this.backend,
      dbPath: this.dbPath,
      mode: settings.mode,
      layers: {
        standDown: settings.standDown,
        firstStepPrefix: settings.firstStepPrefix,
        localCut: settings.localCut,
        ingressOffload: settings.ingressOffload,
        stageFold: settings.stageFold,
        midTurnCut: settings.midTurnCut,
      },
      totalBlobs,
      totalBytesUsed,
      maxBytesCap: settings.shadowMaxBytes,
      byKind,
      cuts: {
        totalCommitted: midTurn + turnEnd + stageFoldReplacements,
        midTurn,
        turnEnd,
        stageFoldReplacements,
        pointerOnly,
        savedTokens,
        rewriteTokens,
      },
      ingressSavedTokensEst,
      totalSavedTokensEst: savedTokens + ingressSavedTokensEst,
      activeSessions: sessions.length,
      bridgeActiveSessions: sessions.filter((s) => s.gatewayActiveUntil > now).length,
    };
    writeSpineStatsSnapshot(this.shadowDir, summary);
    return summary;
  }

  public close(): void {}
}

export async function openSpineStore(shadowDir: string, maxBytes = 268_435_456): Promise<ISpineStore> {
  if (!ensureSecureSpineDir(shadowDir)) throw new Error("Shadow directory unavailable");
  const sqlitePath = path.join(shadowDir, "spine.db");
  const opened = await tryOpenNodeSqlite(sqlitePath);
  if (opened) {
    try {
      if (process.platform !== "win32" && fs.existsSync(sqlitePath)) {
        fs.chmodSync(sqlitePath, 0o600);
      }
    } catch {
      // Ignore chmod errors
    }
    try {
      return new SqliteSpineStore(shadowDir, sqlitePath, opened.db, opened.hasFts5, maxBytes);
    } catch (error) {
      opened.db.close();
      throw error;
    }
  }
  const fallbackPath = path.join(shadowDir, "spine-v3-fallback.json");
  return new FileSpineStore(shadowDir, fallbackPath, maxBytes);
}

export function createSqliteSpineStoreWithDriver(
  shadowDir: string,
  dbPath: string,
  db: SqliteDatabaseLike,
  hasFts5: boolean,
  maxBytes = 268_435_456
): ISpineStore {
  return new SqliteSpineStore(shadowDir, dbPath, db, hasFts5, maxBytes);
}
