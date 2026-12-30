import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256Hex } from "../cutter/encoding.js";
import { isForkRawOriginal, type ForkGrant, type ForkLineage, type ISpineStore } from "../storage/shadow-db.js";
import { validArchiveId } from "../upstream/penro-ids.js";
import { officialTargetFor } from "./official-backup.js";
import type { SpineCutRecord } from "../types.js";

type JsonRecord = Record<string, unknown>;

interface SqliteStatementLike {
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface ReadonlySqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

interface PbField {
  num: number;
  wire: number;
  varint: number;
  bytes: Buffer;
}

interface TrajectoryMeta {
  trajectoryId: string;
  cascadeId: string;
  source: number;
}

interface ParentReference {
  parentConversationId: string;
  parentTrajectoryId: string;
  lastInheritedIdx: number;
}

interface StepRow {
  idx: number;
  stepType: number;
  status: number;
  metadata: Buffer;
  payload: Buffer;
}

interface Provenance {
  trajectoryId: string;
  cascadeId: string;
  position: number;
}

interface VerifiedBlob {
  ownerId: string;
  sha256: string;
  metaSha256: string;
  kind: string;
  meta: JsonRecord;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_INHERITED_STEPS = 100_000;
const MAX_PREFIX_BYTES = 256 * 1024 * 1024;
const MAX_PARENT_REF_BYTES = 512;
const CASCADE_TRAJECTORY_TYPE = 4;
const CORTEX_SOURCE_APP = 1;
const CORTEX_SOURCE_ACP = 17;
const CORTEX_SOURCE_REMOTE = 18;
const SUPPORTED_TRAJECTORY_SOURCES = new Set([CORTEX_SOURCE_APP, CORTEX_SOURCE_ACP, CORTEX_SOURCE_REMOTE]);
const USER_INPUT_STEP_TYPE = 14;
const CHECKPOINT_STEP_TYPE = 23;
const TOOL_RESULT_STEP_TYPE = 132;

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asBuffer(value: unknown): Buffer {
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value === null || value === undefined) return Buffer.alloc(0);
  throw Error("Unexpected SQLite blob value");
}

function asInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "bigint" && value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number(value);
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function canonicalSessionId(store: ISpineStore, raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw !== raw.trim() || !UUID_RE.test(raw)) return undefined;
  try {
    const canonical = store.resolveCanonicalSessionId(raw.toLowerCase());
    if (typeof canonical !== "string" || !canonical.trim() || canonical.includes("\0")) return undefined;
    // Never resolve a child or parent ID that later turns into an alias itself.
    if (store.resolveCanonicalSessionId(canonical) !== canonical) return undefined;
    return canonical;
  } catch {
    return undefined;
  }
}

function normalizeEventName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const compact = value.trim().toLowerCase().replace(/[\s_-]+/g, "");
  const names: Record<string, string> = {
    sessionstart: "session-start",
    preinvocation: "pre-invocation",
    pretooluse: "pre-tool-use",
    posttooluse: "post-tool-use",
    stop: "stop",
  };
  return names[compact];
}

export function hasExplicitSubagentSignal(input: JsonRecord): boolean {
  const scopes: JsonRecord[] = [input];
  if (isRecord(input._meta)) scopes.push(input._meta);
  for (const scope of scopes) {
    if (
      scope.origin === "subagent" ||
      scope.isSubagent === true ||
      scope.is_subagent === true ||
      scope.subagent === true ||
      (typeof scope.subagentId === "string" && scope.subagentId.trim() !== "") ||
      (typeof scope.subagent_id === "string" && scope.subagent_id.trim() !== "")
    ) {
      return true;
    }
  }
  return false;
}

function sameFilePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isInside(parentDir: string, candidate: string): boolean {
  const rel = path.relative(parentDir, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

// Resolve <profile>/conversations/<B>.db from Hook transcriptPath
// <profile>/brain/<B>/.system_generated/logs/transcript_full.jsonl without listing
// any directory. Symlinks escaping the exact profile/session layout are refused.
function resolveConversationLayout(
  store: ISpineStore,
  input: JsonRecord
): { childId: string; childDbPath: string; profileRoot: string } | undefined {
  const transcriptPath = input.transcriptPath;
  if (typeof transcriptPath !== "string" || !transcriptPath.trim() || transcriptPath.includes("\0")) {
    return undefined;
  }
  try {
    const requested = path.resolve(transcriptPath);
    const base = path.basename(requested).toLowerCase();
    if (base !== "transcript_full.jsonl" && base !== "transcript.jsonl") return undefined;
    const logsDir = path.dirname(requested);
    const systemDir = path.dirname(logsDir);
    const sessionDir = path.dirname(systemDir);
    const brainDir = path.dirname(sessionDir);
    const profileRoot = path.dirname(brainDir);
    if (
      path.basename(logsDir).toLowerCase() !== "logs" ||
      path.basename(systemDir) !== ".system_generated" ||
      path.basename(brainDir).toLowerCase() !== "brain"
    ) {
      return undefined;
    }

    const childDirId = path.basename(sessionDir);
    const childCanonical = canonicalSessionId(store, childDirId);
    if (!childCanonical) return undefined;
    const claimedChild = canonicalSessionId(store, input.conversationId ?? input.conversation_id);
    if (!claimedChild || claimedChild !== childCanonical) return undefined;
    for (const key of ["conversationId", "conversation_id", "rootConversationId"]) {
      if (input[key] !== undefined && canonicalSessionId(store, input[key]) !== childCanonical) return undefined;
    }

    const realProfileRoot = fs.realpathSync(profileRoot);
    const realBrainDir = fs.realpathSync(brainDir);
    const realTranscript = fs.realpathSync(requested);
    const expectedTranscript = path.join(realBrainDir, path.basename(sessionDir), ".system_generated", "logs", path.basename(requested));
    if (!sameFilePath(realTranscript, expectedTranscript)) return undefined;
    if (!isInside(realProfileRoot, realTranscript)) return undefined;

    const conversationsDir = path.join(realProfileRoot, "conversations");
    const realConversationsDir = fs.realpathSync(conversationsDir);
    const childDbPath = path.join(realConversationsDir, childDirId.toLowerCase() + ".db");
    if (!sameFilePath(fs.realpathSync(childDbPath), childDbPath)) return undefined;
    const stat = fs.lstatSync(childDbPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;

    return { childId: childCanonical, childDbPath, profileRoot: realProfileRoot };
  } catch {
    return undefined;
  }
}

function openReadonlyConversationDb(filePath: string): ReadonlySqliteDb {
  const sqlite = process.getBuiltinModule("node:sqlite") as unknown as {
    DatabaseSync?: new (location: string, options: { readOnly: boolean }) => ReadonlySqliteDb;
    Database?: new (location: string, options: { readOnly: boolean }) => ReadonlySqliteDb;
  };
  const Ctor = sqlite.DatabaseSync ?? sqlite.Database;
  if (!Ctor) throw Error("node:sqlite unavailable");
  const db = new Ctor(filePath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 1000");
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

function readVarint(buf: Buffer, cursor: { pos: number }): number {
  let value = 0n;
  let shift = 0n;
  for (let count = 0; count < 10; count++) {
    if (cursor.pos >= buf.length) throw Error("Truncated varint");
    const byte = buf[cursor.pos++]!;
    if (count === 9 && (byte & 0x7f) > 1) throw Error("Varint overflow");
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      if (count > 0 && byte === 0) throw Error("Non-canonical varint");
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw Error("Varint too large");
      return Number(value);
    }
    shift += 7n;
  }
  throw Error("Malformed varint");
}

function parseProtoFields(input: unknown, maxFields = 256): PbField[] {
  const buf = asBuffer(input);
  const cursor = { pos: 0 };
  const fields: PbField[] = [];
  while (cursor.pos < buf.length) {
    if (fields.length >= maxFields) throw Error("Too many protobuf fields");
    const tag = readVarint(buf, cursor);
    const num = Math.floor(tag / 8);
    const wire = tag & 7;
    if (num < 1) throw Error("Invalid protobuf field number");
    if (wire === 0) {
      fields.push({ num, wire, varint: readVarint(buf, cursor), bytes: Buffer.alloc(0) });
    } else if (wire === 2) {
      const len = readVarint(buf, cursor);
      if (len < 0 || cursor.pos + len > buf.length) throw Error("Truncated length-delimited field");
      const bytes = buf.subarray(cursor.pos, cursor.pos + len);
      cursor.pos += len;
      fields.push({ num, wire, varint: 0, bytes });
    } else if (wire === 1) {
      if (cursor.pos + 8 > buf.length) throw Error("Truncated 64-bit field");
      cursor.pos += 8;
      fields.push({ num, wire, varint: 0, bytes: buf.subarray(cursor.pos - 8, cursor.pos) });
    } else if (wire === 5) {
      if (cursor.pos + 4 > buf.length) throw Error("Truncated 32-bit field");
      cursor.pos += 4;
      fields.push({ num, wire, varint: 0, bytes: buf.subarray(cursor.pos - 4, cursor.pos) });
    } else {
      throw Error("Unsupported protobuf wire type");
    }
  }
  return fields;
}

function singleField(fields: PbField[], num: number, wire: number): PbField | undefined {
  const matches = fields.filter(field => field.num === num);
  if (matches.length !== 1 || matches[0]!.wire !== wire) return undefined;
  return matches[0];
}

function parseUuidText(bytes: Buffer): string | undefined {
  const text = bytes.toString("utf8");
  return UUID_RE.test(text) && Buffer.byteLength(text, "utf8") === bytes.length
    ? text.toLowerCase()
    : undefined;
}

function readTrajectoryMeta(db: ReadonlySqliteDb): TrajectoryMeta | undefined {
  const rows = db
    .prepare("SELECT trajectory_id, cascade_id, trajectory_type, source FROM trajectory_meta")
    .all();
  if (rows.length !== 1) return undefined;
  const row = rows[0]!;
  // Native App, ACP and remote AGY all use the same cascade provenance.
  // Subagent trajectories use type 22 even when they carry parent_references.
  const source = asInt(row.source);
  if (asInt(row.trajectory_type) !== CASCADE_TRAJECTORY_TYPE || source === undefined || !SUPPORTED_TRAJECTORY_SOURCES.has(source)) {
    return undefined;
  }
  const rawTrajectoryId = asString(row.trajectory_id);
  const rawCascadeId = asString(row.cascade_id);
  const trajectoryId = rawTrajectoryId && UUID_RE.test(rawTrajectoryId) ? rawTrajectoryId.toLowerCase() : undefined;
  const cascadeId = rawCascadeId && UUID_RE.test(rawCascadeId) ? rawCascadeId.toLowerCase() : undefined;
  return trajectoryId && cascadeId ? { trajectoryId, cascadeId, source } : undefined;
}

function readParentReference(db: ReadonlySqliteDb): ParentReference | undefined {
  const rows = db.prepare("SELECT idx, data FROM parent_references").all();
  if (rows.length !== 1 || asInt(rows[0]!.idx) !== 0) return undefined;
  const data = asBuffer(rows[0]!.data);
  if (data.length < 60 || data.length > MAX_PARENT_REF_BYTES) return undefined;

  const fields = parseProtoFields(data, 16);
  if (
    fields.length !== 6 ||
    [...fields.map(field => field.num)].sort((a, b) => a - b).join(",") !== "1,2,3,4,5,6"
  ) {
    return undefined;
  }
  const f1 = singleField(fields, 1, 2);
  const f2 = singleField(fields, 2, 0);
  const f3 = singleField(fields, 3, 0);
  const f4 = singleField(fields, 4, 0);
  const f5 = singleField(fields, 5, 0);
  const f6 = singleField(fields, 6, 2);
  if (!f1 || !f2 || !f3 || !f4 || !f5 || !f6) return undefined;

  // Verified AGY 1.6.3 ACP session/fork parent reference format:
  // field 1 parent trajectory_id, field 2 last inherited 0-based step idx,
  // fields 3/4/5 fixed 4/15/2, field 6 parent conversation_id.
  if (f3.varint !== 4 || f4.varint !== 15 || f5.varint !== 2) return undefined;
  const parentTrajectoryId = parseUuidText(f1.bytes);
  const parentConversationId = parseUuidText(f6.bytes);
  const lastInheritedIdx = f2.varint;
  if (!parentTrajectoryId || !parentConversationId) return undefined;
  if (!Number.isSafeInteger(lastInheritedIdx) || lastInheritedIdx < 0 || lastInheritedIdx >= MAX_INHERITED_STEPS) {
    return undefined;
  }
  return { parentConversationId, parentTrajectoryId, lastInheritedIdx };
}

function readStep(db: ReadonlySqliteDb, idx: number): StepRow | undefined {
  const row = db
    .prepare("SELECT idx, step_type, status, metadata, step_payload FROM steps WHERE idx = ?")
    .get(idx);
  if (!row) return undefined;
  const rowIdx = asInt(row.idx);
  const stepType = asInt(row.step_type);
  const status = asInt(row.status);
  if (rowIdx === undefined || stepType === undefined || status === undefined) return undefined;
  return {
    idx: rowIdx,
    stepType,
    status,
    metadata: asBuffer(row.metadata),
    payload: asBuffer(row.step_payload),
  };
}

function readProvenance(metadata: Buffer): Provenance | undefined {
  const f20s = parseProtoFields(metadata).filter(field => field.num === 20);
  if (f20s.length !== 1 || f20s[0]!.wire !== 2) return undefined;
  const sub = parseProtoFields(f20s[0]!.bytes);
  const f1 = singleField(sub, 1, 2);
  const f2 = singleField(sub, 2, 0);
  const f4 = singleField(sub, 4, 2);
  if (!f1 || !f4 || (f2 === undefined && sub.some(field => field.num === 2))) return undefined;
  const trajectoryId = parseUuidText(f1.bytes);
  const cascadeId = parseUuidText(f4.bytes);
  const position = f2 ? f2.varint : 0;
  if (!trajectoryId || !cascadeId) return undefined;
  return { trajectoryId, cascadeId, position };
}

function sameStepBytes(a: StepRow, b: StepRow): boolean {
  return a.idx === b.idx &&
    a.stepType === b.stepType &&
    a.status === b.status &&
    a.metadata.equals(b.metadata) &&
    a.payload.equals(b.payload);
}

interface VerifiedBoundary {
  parentId: string;
  parentDbPath: string;
  boundary: number;
  prefixSteps: Array<StepRow & { ownerId: string }>;
}

function verifyForkBoundary(
  store: ISpineStore,
  layout: { childId: string; childDbPath: string; profileRoot: string }
): VerifiedBoundary | undefined {
  const childDb = openReadonlyConversationDb(layout.childDbPath);
  let parentDb: ReadonlySqliteDb | undefined;
  try {
    const childMeta = readTrajectoryMeta(childDb);
    if (!childMeta || childMeta.cascadeId !== layout.childId.toLowerCase()) return undefined;

    const ref = readParentReference(childDb);
    if (!ref) return undefined;
    const parentCanonicalId = canonicalSessionId(store, ref.parentConversationId);
    if (!parentCanonicalId || parentCanonicalId === layout.childId) return undefined;

    const conversationsDir = fs.realpathSync(path.join(layout.profileRoot, "conversations"));
    const parentDbPath = path.join(conversationsDir, ref.parentConversationId.toLowerCase() + ".db");
    if (!sameFilePath(fs.realpathSync(parentDbPath), parentDbPath)) return undefined;
    const parentStat = fs.lstatSync(parentDbPath);
    if (!parentStat.isFile() || parentStat.isSymbolicLink()) return undefined;

    parentDb = openReadonlyConversationDb(parentDbPath);
    const parentMeta = readTrajectoryMeta(parentDb);
    if (
      !parentMeta ||
      parentMeta.cascadeId !== ref.parentConversationId.toLowerCase() ||
      parentMeta.trajectoryId !== ref.parentTrajectoryId ||
      parentMeta.source !== childMeta.source ||
      parentMeta.cascadeId === childMeta.cascadeId ||
      parentMeta.trajectoryId === childMeta.trajectoryId
    ) {
      return undefined;
    }

    const boundary = ref.lastInheritedIdx + 1;
    const childSteps: VerifiedBoundary["prefixSteps"] = [];
    let totalBytes = 0;
    for (let idx = 0; idx <= boundary; idx++) {
      const childStep = readStep(childDb, idx);
      if (!childStep || childStep.idx !== idx) return undefined;
      const provenance = readProvenance(childStep.metadata);
      if (!provenance || provenance.position !== idx) return undefined;

      if (idx < boundary) {
        const parentStep = readStep(parentDb, idx);
        if (!parentStep || !sameStepBytes(childStep, parentStep)) return undefined;
        // Inherited rows originate from an ancestor trajectory, never B itself.
        if (provenance.cascadeId === childMeta.cascadeId || provenance.trajectoryId === childMeta.trajectoryId) {
          return undefined;
        }
        totalBytes += childStep.metadata.length + childStep.payload.length;
        if (totalBytes > MAX_PREFIX_BYTES) return undefined;
        const fromParent = provenance.cascadeId === parentMeta.cascadeId;
        if (fromParent !== (provenance.trajectoryId === parentMeta.trajectoryId)) return undefined;
        childSteps.push({
          ...childStep,
          ownerId: fromParent ? parentCanonicalId : provenance.cascadeId,
        });
      } else {
        // The first row at idx == boundary must already belong to B's own
        // trajectory and cascade, proving where inheritance actually stopped.
        if (provenance.trajectoryId !== childMeta.trajectoryId || provenance.cascadeId !== childMeta.cascadeId) {
          return undefined;
        }
      }
    }

    return { parentId: parentCanonicalId, parentDbPath, boundary, prefixSteps: childSteps };
  } finally {
    try { parentDb?.close(); } catch {}
    try { childDb.close(); } catch {}
  }
}

function isArchiveRefId(refId: string): boolean {
  if (refId.length > 300 || refId === "fold:index" || refId.includes("\0")) return false;
  const match = /^(ingress|cut|fold):(.+)$/.exec(refId);
  if (!match?.[1] || !match[2]) return false;
  return validArchiveId(match[1], match[2]) && !match[2].split("|").includes(".");
}

function parseMeta(raw: string): JsonRecord | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function readVerifiedBlob(store: ISpineStore, step: StepRow & { ownerId: string }, refId: string): VerifiedBlob | undefined {
  const { ownerId } = step;
  const raw = refId.startsWith("raw:");
  if (!isArchiveRefId(raw ? "ingress:" + refId.slice(4) : refId)) return undefined;
  try {
    const blob = store.getScopedBlob(refId, ownerId, false);
    if (!blob || blob.refId !== refId) return undefined;
    const canonicalOwner = store.resolveCanonicalSessionId(ownerId);
    if (
      store.resolveCanonicalSessionId(canonicalOwner) !== canonicalOwner ||
      blob.conversationId !== canonicalOwner
    ) {
      return undefined;
    }
    if (!SHA256_RE.test(blob.sha256) || sha256Hex(blob.rawText) !== blob.sha256) return undefined;
    if (Buffer.byteLength(blob.rawText, "utf8") !== blob.byteLen) return undefined;
    const meta = parseMeta(blob.metaJson);
    if (!meta) return undefined;
    if (meta.target !== undefined && meta.target !== refId) return undefined;
    if (meta.sha256 !== undefined && meta.sha256 !== blob.sha256) return undefined;
    if (raw && (!isForkRawOriginal(blob, step.idx) || originalToolText(step) !== blob.rawText)) return undefined;
    return { ownerId: canonicalOwner, sha256: blob.sha256, metaSha256: sha256Hex(blob.metaJson), kind: blob.kind, meta };
  } catch {
    return undefined;
  }
}

// Only tool-result payloads (oneof 140) can prove raw ownership. Match all
// text blocks in wire order, as penro-vault does for the durable event.
function originalToolText(step: StepRow): string | undefined {
  const payload = parseProtoFields(step.payload);
  const result = singleField(payload, 140, 2);
  if (!result || singleField(payload, 1, 0)?.varint !== TOOL_RESULT_STEP_TYPE) return;
  const blocks = parseProtoFields(result.bytes).filter(field => field.num === 2);
  if (!blocks.length) return;
  const texts: string[] = [];
  for (const block of blocks) {
    if (block.wire !== 2) return;
    const text = singleField(parseProtoFields(block.bytes), 1, 2);
    if (!text) return;
    const decoded = text.bytes.toString("utf8");
    if (!Buffer.from(decoded).equals(text.bytes)) return;
    texts.push(decoded);
  }
  return texts.join("\n");
}

// AGY stores the committed replacement as CHECKPOINT (23), oneof 30,
// field 5. Only a completed step and the exact model response can agree.
function checkpointSummaryHash(step: StepRow) {
  if (step.status !== 3) return;
  const payload = parseProtoFields(step.payload);
  const checkpoint = singleField(payload, 30, 2);
  if (!checkpoint || singleField(payload, 1, 0)?.varint !== CHECKPOINT_STEP_TYPE ||
      singleField(payload, 4, 0)?.varint !== step.status) return;
  const summary = singleField(parseProtoFields(checkpoint.bytes), 5, 2)?.bytes;
  if (!summary) return;
  const text = summary.toString("utf8");
  const body = /^<summary>([\s\S]+)<\/summary>$/.exec(text.trim())?.[1]?.trim();
  if (!body || !Buffer.from(text).equals(summary)) return;
  return sha256Hex(body);
}

function checkpointReceipt(store: ISpineStore, step: StepRow & { ownerId: string }) {
  let hash;
  try {
    hash = checkpointSummaryHash(step);
  } catch {
    // A malformed checkpoint cannot attest to this backup. Other steps
    // still carry their own independent proof of ownership.
    return;
  }
  if (!hash) return;
  const matches = store.updateCheckpoint(step.ownerId, state =>
    state.officialBackups?.filter(row => row?.responseSha256 === hash));
  if (matches?.length !== 1) return;
  const entry = matches[0]!;
  if (typeof entry.sha256 !== "string" || entry.refId !== "cut:official_" + entry.sha256.slice(0, 24)) return;
  const blob = store.getScopedBlob(entry.refId, step.ownerId, false);
  if (!blob || blob.toolName !== "native-compaction" || blob.sha256 !== entry.sha256 ||
      entry.target !== officialTargetFor(blob, hash)) return;
  return { refId: entry.refId, target: entry.target };
}

function stepToolCallId(step: StepRow): string | undefined {
  if (step.stepType !== TOOL_RESULT_STEP_TYPE) return undefined;
  try {
    const metaFields = parseProtoFields(step.metadata);
    const f4 = singleField(metaFields, 4, 2);
    if (!f4) return undefined;
    const f4Fields = parseProtoFields(f4.bytes);
    const callIdField = singleField(f4Fields, 1, 2);
    if (!callIdField) return undefined;
    const callId = callIdField.bytes.toString("utf8");
    return callId && callIdField.bytes.length === Buffer.byteLength(callId, "utf8") ? callId : undefined;
  } catch {
    return undefined;
  }
}

// Result text blocks live inside step_payload's typed oneof message at
// field2[].field1 (the oneof field tag differs from steps.step_type).
function stepResultTexts(step: StepRow): string[] {
  try {
    const payloadFields = parseProtoFields(step.payload);
    const texts: string[] = [];
    for (const typed of payloadFields.filter(field => field.wire === 2)) {
      const typedSub = parseProtoFields(typed.bytes);
      for (const f2 of typedSub.filter(field => field.num === 2 && field.wire === 2)) {
        const blockFields = parseProtoFields(f2.bytes);
        for (const f1 of blockFields.filter(field => field.num === 1 && field.wire === 2)) {
          texts.push(f1.bytes.toString("utf8"));
        }
      }
    }
    return texts;
  } catch {
    return [];
  }
}

function matchesIngressText(
  checked: VerifiedBlob,
  step: StepRow,
  texts: string[]
): boolean {
  if (checked.kind !== "ingress") return false;
  const { meta } = checked;
  if (meta.source !== undefined && typeof meta.source !== "string") return false;
  if (meta.source === "bridge") {
    // Bridge resultFrom is a Gemini contents index, not a DB step index.
    if (!Number.isSafeInteger(meta.resultFrom) || (meta.resultFrom as number) < 0) return false;
  } else {
    // Hook commits bind both coordinates to the transcript step_index / DB idx.
    if (meta.stepIdx !== step.idx || meta.resultFrom !== step.idx) return false;
  }
  const preview = meta.preview;
  const previewSha256 = meta.previewSha256;
  if (typeof preview !== "string" || !preview || typeof previewSha256 !== "string" || !SHA256_RE.test(previewSha256)) {
    return false;
  }
  if (sha256Hex(preview) !== previewSha256) return false;
  return texts.includes(preview);
}

function matchesCutOrFoldText(
  refId: string,
  checked: VerifiedBlob,
  texts: string[],
  cutCards: Map<string, string[]>
): boolean {
  if (refId.startsWith("ingress:") || !texts.length) return false;
  const kind = refId.slice(0, refId.indexOf(":"));
  if (checked.kind !== kind) return false;

  // Require the full rendered card/catalog/checkpoint text, never just a
  // pointer mention in user text or tool arguments.
  for (const card of cutCards.get(refId) ?? []) {
    if (card && texts.includes(card)) return true;
  }
  const catalog = checked.meta.catalog;
  if (typeof catalog === "string" && catalog && texts.includes(catalog)) return true;
  const preview = checked.meta.preview;
  const previewSha256 = checked.meta.previewSha256;
  if (
    typeof preview === "string" && preview &&
    typeof previewSha256 === "string" && SHA256_RE.test(previewSha256) &&
    sha256Hex(preview) === previewSha256 &&
    texts.includes(preview)
  ) {
    return true;
  }
  return false;
}

function collectCutCards(store: ISpineStore, ownerId: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  try {
    for (const cut of store.listCuts(ownerId)) {
      if (typeof cut.cardText === "string" && cut.cardText) {
        const refId = "cut:" + cut.cutId;
        const list = map.get(refId) ?? [];
        list.push(cut.cardText);
        map.set(refId, list);
      }
    }
  } catch {
    // Cut ledger lookup is best-effort; missing rows only omit cut candidates.
  }
  return map;
}

function pointerRefsInTexts(texts: string[]): string[] {
  const refs = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(/\[shadow:(cut|fold):([^\]\s"\\]+)\]/g)) {
      const refId = `${match[1]}:${match[2]}`;
      if (isArchiveRefId(refId)) refs.add(refId);
    }
    for (const match of text.matchAll(/(?:^|[\s"'(→])((?:cut|fold):[A-Za-z0-9_@.-]+)/g)) {
      if (isArchiveRefId(match[1]!)) refs.add(match[1]!);
    }
  }
  return [...refs];
}

function buildGrants(
  store: ISpineStore,
  childId: string,
  boundaryInfo: VerifiedBoundary
): ForkGrant[] {
  const { parentId, boundary, prefixSteps } = boundaryInfo;
  const byRef = new Map<string, ForkGrant>();
  const seen = new Set<string>();
  const cardsByOwner = new Map<string, Map<string, string[]>>();
  const grants = store.getForkLineage(parentId)?.grants ?? [];
  const parentGrants = new Map(grants.map(grant => [grant.refId, grant]));

  for (const step of prefixSteps) {
    if (step.idx >= boundary || step.ownerId === childId || step.stepType === USER_INPUT_STEP_TYPE) continue;
    const callId = stepToolCallId(step);
    const checkpoint = step.stepType === CHECKPOINT_STEP_TYPE;
    const receipt = checkpoint ? checkpointReceipt(store, step) : undefined;
    const texts = checkpoint ? [] : stepResultTexts(step);
    const refs = receipt ? [receipt.refId] : pointerRefsInTexts(texts);
    if (callId) refs.push("ingress:" + callId, "raw:" + callId);
    for (const refId of refs) {
      // One archive cannot identify two inherited occurrences of the same ID.
      if (seen.has(refId)) {
        byRef.delete(refId);
        continue;
      }
      seen.add(refId);

      // An ancestor's row can only pass through the parent's grant for that
      // same row. A later parent-local archive may reuse the very same ID.
      const inherited = parentGrants.get(refId);
      if (step.ownerId !== parentId &&
          (inherited?.ownerId !== step.ownerId || inherited.step !== step.idx ||
           inherited.officialTarget !== receipt?.target)) continue;
      if (refId.startsWith("raw:") && byRef.has("ingress:" + callId)) continue;
      const checked = readVerifiedBlob(store, step, refId);
      if (!checked || checked.ownerId !== step.ownerId) continue;
      if (step.ownerId !== parentId &&
          (inherited?.sha256 !== checked.sha256 || inherited.metaSha256 !== checked.metaSha256)) continue;

      if (receipt) {
        if (checked.kind !== "cut" || checked.meta.officialBackup !== true) continue;
      } else if (refId.startsWith("ingress:")) {
        if (!matchesIngressText(checked, step, texts)) continue;
      } else if (!refId.startsWith("raw:")) {
        let cards = cardsByOwner.get(step.ownerId);
        if (!cards) {
          cards = collectCutCards(store, step.ownerId);
          cardsByOwner.set(step.ownerId, cards);
        }
        if (!matchesCutOrFoldText(refId, checked, texts, cards)) continue;
      }
      byRef.set(refId, {
        ownerId: checked.ownerId,
        refId,
        ...(receipt && { officialTarget: receipt.target }),
        sha256: checked.sha256,
        metaSha256: checked.metaSha256,
        step: step.idx,
      });
    }
  }

  return [...byRef.values()].sort((a, b) => a.step - b.step || a.refId.localeCompare(b.refId));
}

function needsOfficialCheck(store: ISpineStore, childId: string, lineage: ForkLineage) {
  return !lineage.grants.some(grant => grant.officialTarget) &&
    !store.updateCheckpoint(childId, state => state.forkOfficialChecked);
}

// A cut is created on the Bridge clock, and the inherited steps are dated by
// AGY on the same machine. Require an actual shared step after the commit.
// The clock alone never authorizes a read: the request must also match the
// complete prefix through the cut (and through the receipt for a fold).
function replayBoundary(info: VerifiedBoundary) {
  const last = info.prefixSteps.at(-1);
  let until = 0;
  if (last) {
    const stamp = singleField(parseProtoFields(last.metadata), 1, 2);
    if (stamp) {
      const fields = parseProtoFields(stamp.bytes);
      const seconds = singleField(fields, 1, 0)?.varint ?? 0;
      const nanos = singleField(fields, 2, 0)?.varint ?? 0;
      if (nanos < 1e9 && seconds > 0 && Number.isSafeInteger(seconds * 1000)) {
        until = seconds * 1000 + Math.floor(nanos / 1e6);
      }
    }
  }
  const events = info.prefixSteps.filter(step =>
    step.stepType === USER_INPUT_STEP_TYPE || step.stepType === 15 ||
    step.stepType === TOOL_RESULT_STEP_TYPE || step.stepType === CHECKPOINT_STEP_TYPE).length;
  return { parentId: info.parentId, boundary: info.boundary, events, until };
}

function saveVerifiedLineage(
  store: ISpineStore, profileRoot: string, childId: string, info: VerifiedBoundary, previous?: ForkLineage,
) {
  const { parentId, boundary } = info;
  if (previous && (previous.parentId !== parentId || previous.boundary !== boundary)) return false;
  const checkpoints = info.prefixSteps.filter(step => step.stepType === CHECKPOINT_STEP_TYPE);
  // An existing grandchild may be opened before its parent after an upgrade.
  // Recheck each recorded link against both AGY databases, oldest first.
  if (checkpoints.some(step => step.ownerId !== parentId)) {
    const parent = store.getForkLineage(parentId);
    if (parent && needsOfficialCheck(store, parentId, parent)) {
      const verified = verifyForkBoundary(store, { profileRoot, childId: parentId, childDbPath: info.parentDbPath });
      if (!verified || !saveVerifiedLineage(store, profileRoot, parentId, verified, parent)) return false;
    }
  }
  const grants = previous
    ? [...previous.grants, ...buildGrants(store, childId, { ...info, prefixSteps: checkpoints })
      .filter(grant => !previous.grants.some(prior => prior.refId === grant.refId))]
    : buildGrants(store, childId, info);
  if (!store.saveForkLineage(childId, { parentId, boundary, grants }, Boolean(previous))) return false;
  store.updateCheckpoint(childId, state => {
    if (!grants.some(grant => grant.officialTarget)) state.forkOfficialChecked = true;
    state.forkReplay ??= replayBoundary(info);
  });
  return true;
}

export function observeForkLineage(
  input: unknown,
  store: ISpineStore,
  settings: { standDown?: boolean },
  event: string
): void {
  try {
    if (settings?.standDown || !isRecord(input)) return;
    const normalizedEvent = normalizeEventName(event);
    if (!normalizedEvent || hasExplicitSubagentSignal(input)) return;
    if (input.hookEventName !== undefined && input.hookEventName !== null && input.hookEventName !== "") {
      const inputEvent = normalizeEventName(input.hookEventName);
      if (!inputEvent || inputEvent !== normalizedEvent) return;
    }

    const layout = resolveConversationLayout(store, input);
    if (!layout) return;
    const previous = store.getForkLineage(layout.childId);
    if (previous && !needsOfficialCheck(store, layout.childId, previous) &&
        store.updateCheckpoint(layout.childId, state => Boolean(state.forkReplay))) return;

    const boundaryInfo = verifyForkBoundary(store, layout);
    if (!boundaryInfo) return;
    for (const key of ["parentConversationId", "parent_conversation_id"]) {
      if (input[key] !== undefined && canonicalSessionId(store, input[key]) !== boundaryInfo.parentId) return;
    }

    saveVerifiedLineage(store, layout.profileRoot, layout.childId, boundaryInfo, previous);
  } catch {
    // Fail closed on every parse, lock, schema, or storage uncertainty.
  }
}

const inspectedProfiles = new WeakMap<ISpineStore, Set<string>>();

// A remote fork can issue its first HTTP request before its first Hook.
// Resolve only the exact AGY session under the current profile. Never trust
// a parent ID supplied by an HTTP client as evidence of ancestry.
export function observeBridgeFork(store: ISpineStore, childId: string) {
  if (!UUID_RE.test(childId)) return;
  let inspected = inspectedProfiles.get(store);
  if (inspected?.has(childId)) return;
  if (!inspected) inspectedProfiles.set(store, inspected = new Set());
  inspected.add(childId);
  if (store.getForkLineage(childId) && store.updateCheckpoint(childId, state => !!state.forkReplay)) return;
  const home = process.env.GEMINI_HOME || path.join(os.homedir(), ".gemini");
  for (const profile of ["antigravity", "antigravity-cli", "antigravity-ide"]) {
    const logs = path.join(home, profile, "brain", childId, ".system_generated", "logs");
    const transcriptPath = ["transcript_full.jsonl", "transcript.jsonl"]
      .map(file => path.join(logs, file)).find(file => fs.existsSync(file));
    if (!transcriptPath) continue;
    observeForkLineage({ conversationId: childId, transcriptPath }, store, {}, "pre-invocation");
    return;
  }
}

// AGY stores the original transcript, not Bridge cards. A verified branch
// therefore needs the parent's ledger as well as its on-disk preview grants.
export function forkReplay(store: ISpineStore, child: string) {
  const lineage = store.getForkLineage(child);
  if (!lineage) return;
  const limit = store.updateCheckpoint(child, state => state.forkReplay);
  if (!limit || limit.parentId !== lineage.parentId || limit.boundary !== lineage.boundary ||
      !Number.isSafeInteger(limit.events) || limit.events < 1 || limit.events > lineage.boundary ||
      !Number.isSafeInteger(limit.until) || limit.until <= 0) return;

  const { boundary, until } = limit;
  const prior = new Map(lineage.grants.map(g => [g.refId, g]));
  const additions: ForkGrant[] = [];
  const cuts = store.listCuts(lineage.parentId).filter(cut =>
    cut.conversationKey === lineage.parentId && cut.createdAt > 0 && cut.createdAt <= limit.until &&
    /^v[23]:/.test(cut.cutSpanHash ?? ""));
  if (!cuts.length) return;

  // Called only after the full span and its predecessor/receipt hash matched
  // inside the inherited prefix. An unbound card never grants archive access.
  function authorize(cut: SpineCutRecord, refId: string) {
    if (store.getScopedBlob(refId, child, false)) return false;
    const granted = prior.get(refId);
    if (granted) {
      return granted.ownerId === cut.conversationKey && !!store.getInheritedBlob(child, refId);
    }
    const blob = store.getScopedBlob(refId, cut.conversationKey, false);
    if (!blob || blob.conversationId !== cut.conversationKey || blob.refId !== refId ||
        blob.createdAt > until || blob.kind !== (cut.triggerType === "stage-fold" ? "fold" : "cut")) return false;
    const meta = parseMeta(blob.metaJson);
    if (!meta || meta.officialBackup || meta.target !== refId || meta.sha256 !== blob.sha256 ||
        (blob.kind === "cut" && meta.cutSpanHash !== cut.cutSpanHash)) return false;
    additions.push({
      refId, ownerId: cut.conversationKey, step: boundary - 1,
      sha256: blob.sha256, metaSha256: sha256Hex(blob.metaJson),
    });
    return true;
  }
  return {
    parentId: lineage.parentId, cuts, events: limit.events, authorize,
    commit: () => !additions.length || store.saveForkLineage(child, {
      ...lineage, grants: [...lineage.grants, ...additions],
    }, "replay"),
  };
}
