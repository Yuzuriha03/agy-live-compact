import { AsyncLocalStorage } from "node:async_hooks";
import { isForkRawOriginal, parseRawToolRef, type ForkGrant, type ForkLineage, type ISpineStore } from "../storage/shadow-db.js";
import type { SerializedSurfaceGroup, ShadowBlobRecord } from "../types.js";
import { validArchiveId } from "../upstream/penro-ids.js";
import { officialIndexTarget } from "../upstream/penro-vault.js";
import { findEvidence } from "../upstream/penro-evidence.js";
import { contentHash } from "../upstream/raw.js";
import { denied, isOfficialTarget, parseArchiveTargetSpec, readUpstreamArchivePage, type ReadArguments } from "./read.js";
import { storageTarget, VaultStorage, withVaultStorage } from "./vault-storage.js";
import { matchesOfficialSummary, officialBlob, officialEntries, type OfficialBackup } from "./official-backup.js";

export interface PendingVaultWrite {
  refId: string;
  conversationId: string;
  rawText: string;
  meta: Record<string, unknown>;
}

interface VaultScope {
  store: Pick<ISpineStore, "getScopedBlob" | "listRawToolResults" | "getSessionState" | "listCuts"> &
    Partial<Pick<ISpineStore, "getForkLineage" | "getInheritedBlob" | "resolveCanonicalSessionId" | "updateCheckpoint">>;
  conversationId: string;
  staged: PendingVaultWrite[];
}

type ArchiveSpec = ReturnType<typeof parseArchiveTargetSpec>;
type ContentObserver = (source: string) => void;
interface VerifiedInherited {
  blob: ShadowBlobRecord;
  meta: Record<string, unknown>;
}

const vaultScope = new AsyncLocalStorage<VaultScope>();

export function runWithFoldVaultScope<T>(scope: Omit<VaultScope, "staged">, fn: () => T) {
  const full: VaultScope = { ...scope, staged: [] };
  const value = vaultScope.run(full, fn);
  return { value, staged: full.staged };
}

export { shadowDirectory } from "./ingress-vault.js";

function parseMetaJson(metaJson: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(metaJson);
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function readGroups(scope: VaultScope): SerializedSurfaceGroup[] | undefined {
  try {
    const raw = scope.store.getSessionState(scope.conversationId).surfaceGroupsJson;
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as SerializedSurfaceGroup[] : undefined;
  } catch {
    return undefined;
  }
}

function looksLikeIngressPreview(toolCallId: string, text: string): boolean {
  return text.includes(`[shadow:ingress:${toolCallId}]\n[Live Compact ingress preview:`)
    || text.includes(`[shadow:${toolCallId}]\n[Live Compact ingress preview:`);
}

function getLineage(scope: VaultScope): ForkLineage | undefined {
  if (typeof scope.store.getForkLineage !== "function") return undefined;
  try {
    const lineage = scope.store.getForkLineage(scope.conversationId);
    if (!lineage || !Number.isSafeInteger(lineage.boundary) || lineage.boundary < 0 || !Array.isArray(lineage.grants)) {
      return undefined;
    }
    return lineage;
  } catch {
    return undefined;
  }
}

function exactGrant(lineage: ForkLineage | undefined, refId: string): ForkGrant | undefined {
  if (!lineage) return undefined;
  const matches = lineage.grants.filter(grant => grant.refId === refId);
  if (matches.length !== 1) return undefined;
  const grant = matches[0]!;
  if (!Number.isSafeInteger(grant.step) || grant.step < 0 || grant.step >= lineage.boundary) return undefined;
  return grant;
}

// getInheritedBlob verifies owner chain, range, raw bytes and metadata digests.
// Bind the returned row to this grant and keep preview payloads out of originals.
function loadVerifiedInherited(
  scope: VaultScope,
  refId: string,
  grant: ForkGrant,
): VerifiedInherited | undefined {
  if (typeof scope.store.getInheritedBlob !== "function") return undefined;
  let blob: ShadowBlobRecord | undefined;
  try {
    blob = scope.store.getInheritedBlob(scope.conversationId, refId);
  } catch {
    return undefined;
  }
  if (!blob || blob.refId !== refId) return undefined;
  const expectedOwner = scope.store.resolveCanonicalSessionId
    ? scope.store.resolveCanonicalSessionId(grant.ownerId)
    : grant.ownerId;
  if (blob.conversationId !== expectedOwner || blob.sha256 !== grant.sha256 ||
      contentHash(blob.metaJson) !== grant.metaSha256) return undefined;
  const meta = parseMetaJson(blob.metaJson);
  if (!meta || meta.officialBackup === true) return undefined;
  if (typeof meta.preview === "string" && meta.preview === blob.rawText) return undefined;
  if (refId.startsWith("ingress:") && looksLikeIngressPreview(refId.slice(8), blob.rawText)) return undefined;
  if (refId.startsWith("raw:") && !isForkRawOriginal(blob, grant.step)) return undefined;
  return { blob, meta };
}

function backupOwner(record: Record<string, unknown>, text: string, fallback: string): string {
  const owner = typeof record.sid === "string" && record.sid ? record.sid : fallback;
  if (!text.startsWith("# spine-session " + owner + "\n")) denied();
  return owner;
}

// A successful host compaction receipt is the AGY equivalent of DSH's
// compaction/summary event. A quoted marker cannot create this authorization.
function confirmedBackups(scope: VaultScope): OfficialBackup[] {
  const entries = officialEntries(scope.store, scope.conversationId);
  return entries.filter(entry => entry && typeof entry.target === "string" && isOfficialTarget(entry.target) &&
    typeof entry.sha256 === "string" && /^[a-f0-9]{64}$/.test(entry.sha256) &&
    typeof entry.summarySha256 === "string" && /^[a-f0-9]{64}$/.test(entry.summarySha256));
}

function officialBackup(scope: VaultScope, entry: OfficialBackup, stored?: ShadowBlobRecord) {
  // AGY can reuse the same content-addressed native backup across retries.
  // A confirmation cannot redirect an official pointer to a different cut.
  if (entry.refId !== undefined && entry.refId !== "cut:official_" + entry.sha256.slice(0, 24)) denied();
  const refId = entry.refId ?? entry.target;
  const blob = stored ?? officialBlob(scope.store, scope.conversationId, entry);
  const owner = entry.inheritedFrom ?? scope.store.resolveCanonicalSessionId?.(scope.conversationId) ?? scope.conversationId;
  if (!blob || blob.refId !== refId || blob.kind !== "cut" || blob.conversationId !== owner ||
      blob.sha256 !== entry.sha256 || (entry.refId !== undefined && blob.toolName !== "native-compaction")) denied();
  const meta = parseMetaJson(blob.metaJson);
  if (!meta || meta.target !== refId || meta.sha256 !== entry.sha256) denied();
  return { record: meta, text: blob.rawText, source: entry.target, owner: backupOwner(meta, blob.rawText, owner) };
}

function checkpointTarget(message: SerializedSurfaceGroup["messages"][number]): { refId: string; rowTarget: string } | undefined {
  if (message?.role !== "user" || !message.hasBackup || message.isCheckpoint === false) return undefined;
  if (message.foldId) {
    if (message.foldId === "index" || !validArchiveId("fold", message.foldId)) return undefined;
    return { refId: "fold:" + message.foldId, rowTarget: "fold:" + message.foldId + ":catalog" };
  }
  if (message.compactionId && validArchiveId("cut", message.compactionId)) {
    return { refId: "cut:" + message.compactionId, rowTarget: "cut:" + message.compactionId };
  }
  return undefined;
}

function cutSource(key: string) {
  return { kind: "spine-checkpoint", compactionId: key.slice(4), backupName: "cut-0-" + contentHash(key).slice(0, 8) + ".txt" };
}

function summaryEvent(target: string) {
  return { officialBackup: target, summary: [{ type: "text", text: "[shadow:" + target + "]" }] };
}

function addCheckpoint(view: VaultStorage, group: SerializedSurfaceGroup, target: string) {
  const line = view.surface.nodes.length + 1;
  let seq = Number(group.id.slice(1));
  if (!Number.isSafeInteger(seq) || seq < 0 || view.events.has(seq)) seq = line;
  const key = target.replace(/:catalog$/, "");
  if (key.startsWith("official:")) {
    if (seq < 2) seq = 2;
    while (view.events.has(seq - 2) || view.events.has(seq - 1) || view.events.has(seq)) seq++;
  } else {
    while (view.events.has(seq)) seq++;
  }
  const content = [{ type: "text", text: "" }, { type: "text", text: group.title }];
  if (group.id !== "x" + String(seq).padStart(6, "0") || key !== storageTarget(key)) {
    view.labels.set(line, { id: group.id, target });
  }
  if (key.startsWith("official:")) {
    // Summary receipts are not visible nodes; replacementKind requires adjacent
    // (prior, compaction/summary, user/message) slots with matching compactionId.
    const prior = seq - 2;
    const ref = seq - 1;
    const compactionId = key.slice("official:".length);
    view.addEvent(prior, "user/message", { content: [] }, false);
    view.addEvent(ref, "compaction/summary", {
      ...summaryEvent(key),
      compactionId,
      shadowedSeqs: [prior],
      shadowedRange: { start: prior, end: prior },
    });
    view.addEvent(
      seq,
      "user/message",
      { source: { kind: "compact-checkpoint", compactionId }, content },
      true,
      [ref, prior],
      { op: "replace", startSeq: prior, endSeq: prior },
    );
    return;
  }
  const source = key.startsWith("fold:")
    ? { kind: "spine-fold", foldId: storageTarget(key).slice(5) } : cutSource(key);
  view.addEvent(seq, "user/message", { source, content }, true);
}

function readFoldIndex(scope: VaultScope): VaultStorage {
  const groups = readGroups(scope);
  if (!groups) throw Error("Checkpoint index unavailable: session history has not been projected");
  const cards = new Set(scope.store.listCuts(scope.conversationId).map(c => c.cardText));
  const view = new VaultStorage(scope.conversationId);
  const listed = new Set<string>();
  const lineage = getLineage(scope);
  let official: OfficialBackup[] | undefined;
  for (const group of groups) {
    if (group.kind !== "summary") continue;
    const messages = group.messages ?? [];
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index]!;
      if (message?.role === "user" && message.isCheckpoint && !message.foldId && !message.compactionId &&
          typeof message.text === "string" &&
          message.text.includes("[shadow:official:")) {
        official ??= confirmedBackups(scope);
        const target = officialIndexTarget({ summary: [message.text] });
        const entry = official.find(item => item.target === target && matchesOfficialSummary(item, message.text));
        if (!entry || listed.has(entry.target)) continue;
        try {
          officialBackup(scope, entry);
        } catch {
          continue;
        }
        listed.add(entry.target);
        addCheckpoint(view, group, entry.target);
        continue;
      }
      const target = checkpointTarget(message);
      if (!target || listed.has(target.refId)) continue;
      const grant = exactGrant(lineage, target.refId);
      const local = scope.store.getScopedBlob(target.refId, scope.conversationId, false);
      if (local && (grant || index !== 0 || !cards.has(message.text))) continue;
      const blob = local ?? (grant && loadVerifiedInherited(scope, target.refId, grant)?.blob);
      if (!blob) continue;
      const meta = parseMetaJson(blob.metaJson);
      if (!meta || meta.officialBackup === true) continue;
      try {
        if (message.foldId) {
          if (typeof meta.catalog !== "string") continue;
        } else backupOwner(meta, blob.rawText, blob.conversationId);
      } catch {
        continue;
      }
      listed.add(target.refId);
      addCheckpoint(view, group, target.rowTarget);
    }
  }
  return view;
}

interface ProjectedResult {
  message: SerializedSurfaceGroup["messages"][number];
  seq: number;
}

function projectedResults(scope: VaultScope, key: string): ProjectedResult[] {
  // #S uses current one-based projection positions, including non-tool messages.
  return (readGroups(scope) ?? [])
    .flatMap(group => group.messages ?? [])
    .map((message, i) => ({ message, seq: i + 1 }))
    .filter(entry => entry.message.role === "tool" && entry.message.toolCallId === key);
}

function boundPreview(
  meta: Record<string, unknown> | undefined,
  results: ProjectedResult[],
  selected: ProjectedResult,
): boolean {
  const { text, resultOrdinal } = selected.message;
  if (!meta || meta.preview !== text) return false;
  if (meta.previewSha256 !== undefined && meta.previewSha256 !== contentHash(text)) denied();
  // Projection can remove earlier calls or split parallel responses. New
  // Bridge archives keep the same pre-cut occurrence number on both sides.
  const ordinal = meta.resultOrdinal;
  if (ordinal !== undefined) {
    if (typeof ordinal !== "number" || !Number.isSafeInteger(ordinal) || ordinal < 0) denied();
    return ordinal === (resultOrdinal ?? results.indexOf(selected));
  }
  // Older Bridge records used zero-based contents indexes. Hook stepIdx is
  // a different coordinate and cannot be compared to surface sequences.
  if (meta.source === "bridge" && meta.resultFrom !== undefined) {
    const from = meta.resultFrom;
    if (typeof from !== "number" || !Number.isSafeInteger(from) || from < 0) denied();
    if (results.length > 1) return results.find(result => result.seq - 1 >= from) === selected;
  }
  return results.find(result => result.message.text === text) === selected;
}

function archivedStep(record: Record<string, unknown>): number | undefined {
  // Only Hook positions are transcript steps. A Bridge resultFrom is a
  // contents index, and a cut's stepEndSeq can cover multiple results.
  if (record.source === "bridge") return undefined;
  const { stepIdx, resultFrom } = record;
  if (stepIdx !== undefined && resultFrom !== undefined && stepIdx !== resultFrom) return undefined;
  const step = stepIdx === undefined ? resultFrom : stepIdx;
  return typeof step === "number" && Number.isSafeInteger(step) && step >= 0 ? step : undefined;
}

function archivedSequence(record: Record<string, unknown>): number | undefined {
  if (record.source !== "bridge") return archivedStep(record);
  // The pre-cut message sequence is a public #S selector. Neither the
  // contents index nor the per-call occurrence number is such a selector.
  const { resultSeq, resultFrom, resultOrdinal } = record;
  if (record.stepIdx !== undefined || typeof resultFrom !== "number" || !Number.isSafeInteger(resultFrom) || resultFrom < 0 ||
      typeof resultOrdinal !== "number" || !Number.isSafeInteger(resultOrdinal) || resultOrdinal < 0) return;
  return typeof resultSeq === "number" && Number.isSafeInteger(resultSeq) && resultSeq > 0 ? resultSeq : undefined;
}

function sameArchivedEvent(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (a.source === "bridge" && a.reason === "append-only-pressure" && b.source !== "bridge") {
    return b.rawToolResult === true && a.hookStepIdx !== undefined &&
      a.hookStepIdx === b.stepIdx && a.hookStepIdx === archivedStep(b) &&
      typeof a.rawCallBinding === "string" && /^[a-f0-9]{64}$/.test(a.rawCallBinding) &&
      a.rawCallBinding === b.rawCallBinding;
  }
  if (a.source === "bridge" || b.source === "bridge") {
    return a.source === "bridge" && b.source === "bridge" &&
      typeof a.resultFrom === "number" && Number.isSafeInteger(a.resultFrom) && a.resultFrom >= 0 &&
      typeof a.resultOrdinal === "number" && Number.isSafeInteger(a.resultOrdinal) && a.resultOrdinal >= 0 &&
      a.resultFrom === b.resultFrom && a.resultOrdinal === b.resultOrdinal &&
      (a.resultSeq === undefined || b.resultSeq === undefined || a.resultSeq === b.resultSeq);
  }
  const step = archivedStep(a);
  return step !== undefined && step === archivedStep(b);
}

// A grant proves a transcript step, not the position it occupied on a
// Bridge request. Reuse that position only when every colliding Bridge
// record pins it to the same currently authorized parent original.
function archivedParentSequence(records: ShadowBlobRecord[], grant: ForkGrant, boundary: number): number {
  let position: number | undefined;
  for (const blob of records) {
    const meta = parseMetaJson(blob.metaJson);
    if (!meta) denied();
    if (meta.source !== "bridge") continue;
    const childSeq = archivedSequence(meta);
    const evidence = meta.inheritedResult;
    const callId = grant.refId.slice(grant.refId.indexOf(":") + 1);
    const bound = blob.refId === "ingress:" + callId
      ? blob.kind === "ingress" && typeof meta.preview === "string" && meta.previewSha256 === contentHash(meta.preview)
      : parseRawToolRef(blob.refId)?.resultSeq === childSeq;
    if (childSeq === undefined || !bound ||
        !Number.isSafeInteger(meta.resultOrdinal) || meta.resultOrdinal === 0 ||
        !evidence || typeof evidence !== "object" || Array.isArray(evidence)) denied();
    const link = evidence as Record<string, unknown>;
    const seq = link.resultSeq;
    if (link.refId !== grant.refId || link.ownerId !== grant.ownerId || link.step !== grant.step ||
        link.sha256 !== grant.sha256 || link.metaSha256 !== grant.metaSha256 || link.boundary !== boundary ||
        typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1 || seq >= childSeq ||
        (position !== undefined && seq !== position)) denied();
    position = seq;
  }
  return position ?? grant.step;
}

function localOriginals(scope: VaultScope, key: string): ShadowBlobRecord[] {
  // Scoped bare lookup validates ingress first, failing closed if the record
  // is corrupt. A separately captured raw result can predate that ingress.
  const primary = scope.store.getScopedBlob(key, scope.conversationId, false);
  const records = scope.store.listRawToolResults(scope.conversationId, key);
  if (!primary && records.some(blob => blob.refId === "raw:" + key)) denied();
  if (primary?.refId === "ingress:" + key) records.unshift(primary);
  return records;
}

function resolveUnprojectedTool(
  scope: VaultScope,
  spec: ArchiveSpec,
  parent?: { blob: ShadowBlobRecord; grant: ForkGrant; boundary: number },
) {
  const records = localOriginals(scope, spec.key);
  const primary = records[0];
  const parentSeq = parent && archivedParentSequence(records, parent.grant, parent.boundary);
  if (parent) records.unshift(parent.blob);
  const candidates = [];
  for (const blob of records) {
    const record = parseMetaJson(blob.metaJson);
    if (!record) denied();
    const step = blob === parent?.blob ? parentSeq : archivedSequence(record);
    // Only Hook steps share the transcript boundary's coordinates.
    if (parent && blob !== parent.blob && record.source !== "bridge" && (step === undefined || step < parent.boundary ||
        (blob.refId.startsWith("raw:") && (record.stepIdx !== step || !isForkRawOriginal(blob, step))))) denied();
    const first = candidates[parent ? 1 : 0];
    if (first && first.source === "ingress:" + spec.key && blob.refId.startsWith("raw:") &&
        first.text === blob.rawText && sameArchivedEvent(first.record, record)) {
      if (step !== undefined) first.steps.add(step);
      continue;
    }
    const steps = new Set<number>();
    if (step !== undefined) steps.add(step);
    candidates.push({ text: blob.rawText, source: blob.refId, record, step, steps });
  }
  if (spec.resultSeq === undefined && candidates.length > 1) {
    const byStep = new Map<number, number>();
    for (const { steps } of candidates) {
      for (const step of steps) byStep.set(step, (byStep.get(step) ?? 0) + 1);
    }
    const targets = [...byStep.keys()].filter(step => byStep.get(step) === 1)
      .sort((a, b) => a - b).slice(-8).map(step => spec.key + "#S" + step);
    const hint = targets.length ? "select a result by sequence: " + targets.join(", ")
      : primary?.refId === "ingress:" + spec.key ? "no unique stored sequence; use ingress:" + spec.key + " for the ingress result"
      : "no unique stored sequence";
    throw Error("Ambiguous tool call ID; " + hint);
  }
  const matches = candidates.filter(entry => spec.resultSeq === undefined || entry.steps.has(spec.resultSeq));
  if (matches.length !== 1) denied();
  const selected = matches[0]!;
  const source = selected.source.startsWith("raw:") && selected.step !== undefined
    ? "raw:" + selected.step : selected.source;
  return { text: selected.text, source, record: selected.record, seq: selected.step };
}

function resolveBareTool(
  scope: VaultScope,
  spec: ArchiveSpec,
  results = projectedResults(scope, spec.key),
): { text: string; source?: string; record?: Record<string, unknown>; seq?: number } {
  if (spec.resultSeq === undefined && results.length > 1) {
    const targets = results.slice(-8).map(r => spec.key + "#S" + r.seq);
    throw Error("Ambiguous tool call ID; select a result by sequence: " + targets.join(", "));
  }
  const selected = spec.resultSeq !== undefined
    ? results.find(entry => entry.seq === spec.resultSeq)
    : results.length === 1 ? results[0] : undefined;
  if (results.length && !selected) denied();

  const refId = "ingress:" + spec.key;
  const rawId = "raw:" + spec.key;
  const lineage = getLineage(scope);
  const grant = exactGrant(lineage, refId);
  const rawGrant = exactGrant(lineage, rawId);
  if (grant && rawGrant) denied();
  const inherited = grant ? loadVerifiedInherited(scope, refId, grant) : undefined;
  if (grant && !inherited) denied();
  const inheritedRaw = rawGrant ? loadVerifiedInherited(scope, rawId, rawGrant) : undefined;
  if (rawGrant && !inheritedRaw) denied();

  if (selected) {
    const localBlob = scope.store.getScopedBlob(refId, scope.conversationId, false);
    const localMeta = localBlob ? parseMetaJson(localBlob.metaJson) : undefined;
    const text = selected.message.text;
    if (inheritedRaw) {
      const localRaw = scope.store.listRawToolResults(scope.conversationId, spec.key);
      // A fork can project only one of two durable results. Neither owner
      // gets the bare alias while a child-local archive has the same ID.
      if (spec.resultSeq === undefined && (localRaw.length || localBlob)) denied();
      if (text === inheritedRaw.blob.rawText) {
        if (results.filter(entry => entry.message.text === text).length !== 1 ||
            localRaw.some(blob => blob.rawText === text) || localBlob?.rawText === text || localMeta?.preview === text) denied();
        return { text, source: "raw:" + selected.seq };
      }
    }
    const inheritedMatch = boundPreview(inherited?.meta, results, selected);
    const localMatch = boundPreview(localMeta, results, selected);
    // Identical previews from local and inherited calls cannot prove which
    // result a surface position refers to; never guess the parent's archive.
    if (localMeta?.preview === text && inherited?.meta.preview === text) {
      throw Error("Ambiguous tool result; select a distinct archived target");
    }
    if (inheritedMatch && inherited) {
      return { text: inherited.blob.rawText, source: refId, record: inherited.meta };
    }
    if (localBlob && localMatch) {
      return { text: localBlob.rawText, source: refId, record: localMeta };
    }
    // A repeated ID can quote an earlier preview verbatim. Read that event's
    // own visible text without reporting a recall of the archived original.
    if (results.length > 1) return { text };
    if (looksLikeIngressPreview(spec.key, text)) denied();
    // AGY can retain a full ingress body on the surface without duplicating
    // it in raw storage. Never let an older immutable row mask changed text.
    if (localBlob?.rawText === text) return { text, source: refId };
    const raw = scope.store.listRawToolResults(scope.conversationId, spec.key);
    if (!raw.some(blob => blob.rawText === text)) denied();
    return { text, source: "raw:" + selected.seq };
  }
  const original = inherited ?? inheritedRaw;
  const origin = grant ?? rawGrant;
  if (original && origin && lineage) {
    return resolveUnprojectedTool(scope, spec, {
      blob: original.blob, grant: origin, boundary: lineage.boundary,
    });
  }

  return resolveUnprojectedTool(scope, spec);
}

// Search may expose only a public selector that the reader can resolve to
// this exact result. The internal raw: key is never a public archive target.
export function resolveRawReadTarget(
  store: VaultScope["store"],
  conversationId: string,
  raw: ShadowBlobRecord,
): string | undefined {
  const ref = parseRawToolRef(raw.refId);
  if (!ref) return undefined;
  const key = ref.id;
  try {
    const scope: VaultScope = { store, conversationId, staged: [] };
    const results = projectedResults(scope, key);
    const meta = parseMetaJson(raw.metaJson);
    if (!meta) return;
    let visible = results.filter(entry => entry.message.text === raw.rawText);
    if (visible.length > 1 && meta.source === "bridge" && archivedSequence(meta) !== undefined) {
      visible = visible.filter(entry => entry.message.resultOrdinal === meta.resultOrdinal);
    }
    if (results.length && visible.length !== 1) return undefined;
    const owner = store.resolveCanonicalSessionId?.(conversationId) ?? conversationId;
    const lineage = getLineage(scope);
    const grant = exactGrant(lineage, "raw:" + key) ?? exactGrant(lineage, "ingress:" + key);
    if (raw.conversationId !== owner) {
      if (!grant || grant.refId !== raw.refId || grant.ownerId !== raw.conversationId || grant.sha256 !== raw.sha256) return undefined;
    }
    let target = key;
    const forkCollision = grant && (store.getScopedBlob(key, conversationId, false) ||
      store.listRawToolResults(conversationId, key).length);
    if (results.length > 1 || (results.length && forkCollision)) {
      target += "#S" + visible[0]!.seq;
    } else if (!results.length && (forkCollision || ref.step !== undefined || ref.resultSeq !== undefined ||
        store.getScopedBlob("ingress:" + key, conversationId, false) ||
        store.listRawToolResults(conversationId, key).length > 1)) {
      let step = archivedSequence(meta);
      if (raw.conversationId !== owner && grant && lineage) {
        step = archivedParentSequence(localOriginals(scope, key), grant, lineage.boundary);
      }
      if (step !== undefined) target += "#S" + step;
    }
    const result = resolveBareTool(scope, parseArchiveTargetSpec(target), results);
    return result.text === raw.rawText ? target : undefined;
  } catch {
    return undefined;
  }
}

// The host commits the entire batch to SQLite once DSH has validated all spans.
// A failed DSH commit has no physical files to remove.
export function archiveBatch(
  _engine: unknown,
  agent: { session: { id: string } },
  items: Array<{ target: string; text: string; extra: Record<string, unknown> }>,
  verify: () => void,
) {
  const scope = vaultScope.getStore();
  if (!scope || scope.conversationId !== agent.session.id) denied();
  const seen = new Set<string>();
  const batch: PendingVaultWrite[] = items.map(({ target, text, extra }) => {
    if (!target || target.startsWith("official:") || target.startsWith("cut:official_") || target.endsWith(":catalog") ||
        seen.has(target) || scope.staged.some(w => w.refId === target)) denied();
    seen.add(target);
    if (typeof text !== "string" || !text.isWellFormed() || text.includes("\0")) denied();
    if (!extra || typeof extra !== "object" || Array.isArray(extra)) denied();
    const meta: Record<string, unknown> = {
      ...extra,
      sid: scope.conversationId,
      target,
      sha256: contentHash(text),
      bytes: Buffer.byteLength(text),
    };
    return { refId: target, conversationId: scope.conversationId, rawText: text, meta };
  });
  verify();
  scope.staged.push(...batch);
}

export function loadArchive(session: { id: string } | string, target: string) {
  const id = typeof session === "string" ? session : session.id;
  const scope = vaultScope.getStore();
  if (!scope || scope.conversationId !== id || target.trim().startsWith("official:")) denied();
  return loadScopedArchive(scope, target);
}

function loadScopedArchive(scope: VaultScope, target: string) {
  const pending = scope.staged.find(write => write.refId === target);
  if (pending) return verifyLoaded(pending.meta, pending.rawText, pending.refId);
  const blob = scope.store.getScopedBlob(target, scope.conversationId, false);
  if (!blob) denied();
  const record = parseMetaJson(blob.metaJson);
  if (!record) denied();
  if (record.officialBackup === true) {
    const entry = confirmedBackups(scope).find(item => !item.inheritedFrom &&
      item.refId === blob.refId && item.sha256 === blob.sha256);
    if (!entry) denied();
    return officialBackup(scope, entry, blob);
  }
  return verifyLoaded(record, blob.rawText, blob.refId);
}

// New archives carry sid/target/sha256/bytes (upstream penro-vault.js commit
// record). Verify those fields when present so older host blobs stay readable.
function verifyLoaded(record: Record<string, unknown>, text: string, source: string) {
  if (typeof record.sha256 === "string" && record.sha256 !== contentHash(text)) denied();
  if (typeof record.bytes === "number" && record.bytes !== Buffer.byteLength(text)) denied();
  return { record, text, source };
}

function projectTool(scope: VaultScope, spec: ArchiveSpec): VaultStorage {
  const view = new VaultStorage(scope.conversationId);
  const results = projectedResults(scope, spec.key);
  const add = (seq: number, text: string) => view.addEvent(seq, "tool/result", {
    message: { toolCallId: spec.key, content: [{ type: "text", text }] },
  }, true);
  for (const { seq, message } of results) add(seq, message.text);
  const selected = spec.resultSeq === undefined ? results[0] : results.find(r => r.seq === spec.resultSeq);
  // Let DSH resolve ambiguous and missing positions before opening a row.
  if (results.length && (!selected || (results.length > 1 && spec.resultSeq === undefined))) return view;
  const result = resolveBareTool(scope, spec, results);
  const seq = selected?.seq ?? spec.resultSeq ?? result.seq ?? 0;
  const original = selected?.message.text ??
    (typeof result.record?.preview === "string" ? result.record.preview : result.text);
  if (!selected) add(seq, original);
  if (result.source?.startsWith("ingress:")) {
    // Translate the verified Hook step or Bridge ordinal into this surface's
    // event coordinate. DSH still checks the preview digest and body bytes.
    view.addArchive(result.source, result.text, {
      ...result.record, resultFrom: seq,
      previewSha256: result.record?.previewSha256 ?? contentHash(original),
    });
  } else if (result.source) {
    view.raw = { toolCallId: spec.key, text: result.text };
    view.source = result.source;
    // Inherited originals are read as a single proven event, not an inline
    // duplicate in the child's visible results.
    if (results.length > 1) view.surface.nodes.length = 0;
  }
  return view;
}

function resolveArchive(scope: VaultScope, spec: ArchiveSpec): VaultStorage {
  const { key, catalog } = spec;
  if (key === "fold:index") {
    if (catalog) denied();
    return readFoldIndex(scope);
  }
  if (!key.includes(":")) return projectTool(scope, spec);
  if (key.startsWith("official:")) {
    const matches = confirmedBackups(scope).filter(item => item.target === key);
    if (matches.length !== 1) denied();
    const entry = matches[0]!;
    const backup = officialBackup(scope, entry);
    const view = new VaultStorage(backup.owner);
    view.addEvent(0, "compaction/summary", summaryEvent(entry.target));
    view.addBackup("official-" + key.slice(9) + ".txt", backup.owner, backup.text);
    return view;
  }

  const grant = exactGrant(getLineage(scope), key);
  const inherited = grant && loadVerifiedInherited(scope, key, grant);
  if (grant && !inherited) denied();
  if (inherited && scope.store.getScopedBlob(key, scope.conversationId, false)) {
    throw Error("Ambiguous archive target in the current and inherited history");
  }
  const data = inherited
    ? { record: inherited.meta, text: inherited.blob.rawText, source: key }
    : loadScopedArchive(scope, key);
  const owner = inherited?.blob.conversationId ?? scope.conversationId;
  if (key.startsWith("cut:")) {
    const sid = backupOwner(data.record, data.text, owner);
    const view = new VaultStorage(sid);
    const source = cutSource(key);
    view.addEvent(0, "user/message", { source });
    view.addBackup(source.backupName, sid, data.text);
    view.source = data.source;
    return view;
  }
  if (catalog && typeof data.record.catalog !== "string") denied();
  const view = new VaultStorage(owner);
  view.addArchive(key, data.text, data.record);
  view.source = data.source;
  return view;
}

export function readArchive(
  session: { id: string },
  args: ReadArguments,
  estimate?: (text: string) => number,
  _origin?: unknown,
  onContent?: ContentObserver,
) {
  const scope = vaultScope.getStore();
  if (!scope || scope.conversationId !== session.id) denied();
  const spec = parseArchiveTargetSpec(args.target);
  return readUpstreamArchivePage(() => resolveArchive(scope, spec), { ...args, target: spec.normalized }, estimate, onContent);
}

// The evidence page is optional. Only the current local replacement and its
// own verified ingress records may participate, even on a fork-aware read.
export function lookupEvidence(
  agent: { session: { id: string } }, query: string | undefined, target: string, signal?: AbortSignal,
) {
  const scope = vaultScope.getStore();
  if (!scope || signal?.aborted || scope.conversationId !== agent.session.id) return;
  const { store, conversationId } = scope;
  try {
    const groups = readGroups(scope);
    const cards = groups?.flatMap(group => group.messages).filter(m => checkpointTarget(m)?.refId === target);
    if (cards?.length !== 1) return;
    const card = cards[0]!;
    const link = card.evidence;
    if (!link || card.isDeleted || !Array.isArray(link.proofs) || !link.proofs.length || link.proofs.length > 4 ||
        store.getForkLineage?.(conversationId) || store.updateCheckpoint?.(conversationId, state => !!state.parentAgent)) return;
    const cut = store.listCuts(conversationId).find(row => row.cutId === link.cutId);
    if (!cut || cut.conversationKey !== conversationId || cut.cardText !== card.text ||
        !cut.cutSpanHash?.startsWith("v3:") || cut.cutSpanHash !== link.cutSpanHash) return;

    const view = new VaultStorage(conversationId);
    const seen = new Set<string>();
    for (const proof of link.proofs) {
      const key = proof.target;
      if (!key.startsWith("ingress:") || !validArchiveId("ingress", key.slice(8)) || seen.has(key) ||
          !Number.isSafeInteger(proof.seq) || !Number.isSafeInteger(proof.from) ||
          proof.from < 0 || proof.from > proof.seq) return;
      seen.add(key);
      const blob = store.getScopedBlob(key, conversationId, false);
      if (!blob || blob.conversationId !== conversationId || blob.kind !== "ingress" || blob.refId !== key ||
          blob.isError || blob.sha256 !== proof.sha256) return;
      const meta = parseMetaJson(blob.metaJson);
      if (!meta || meta.target !== key || meta.sha256 !== blob.sha256 || meta.bytes !== blob.byteLen ||
          typeof meta.sid !== "string" || store.resolveCanonicalSessionId?.(meta.sid) !== conversationId ||
          !Number.isSafeInteger(proof.resultFrom) || proof.resultFrom < 0 || meta.resultFrom !== proof.resultFrom ||
          typeof meta.preview !== "string" || meta.previewSha256 !== contentHash(meta.preview) ||
          meta.previewSha256 !== proof.previewSha256) return;
      // Bridge content indexes and Hook steps are different coordinates.
      // The verified replay established this exact pre-replacement event.
      view.addArchive(key, blob.rawText, { ...meta, resultFrom: proof.seq });
    }
    return withVaultStorage(() => view, () => findEvidence({ sessionKey: view.id, proofs: link.proofs, query }));
  } catch {
    // An unavailable source must neither disambiguate a query nor suppress the original page.
    return;
  }
}

// Shadow counters are computed from committed rows in the host store.
export function recordHybridStats(): void {}
