import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { ForkGrant, ForkLineage, ISpineStore } from "../storage/shadow-db.js";
import type { SerializedSurfaceGroup, ShadowBlobRecord } from "../types.js";
import { parseArchiveTargetSpec, readUpstreamArchivePage, type ReadArguments } from "./read.js";

export interface PendingVaultWrite {
  refId: string;
  conversationId: string;
  rawText: string;
  meta: Record<string, unknown>;
}

interface VaultScope {
  store: Pick<ISpineStore, "getScopedBlob" | "getSessionState" | "listCuts"> &
    Partial<Pick<ISpineStore, "getForkLineage" | "getInheritedBlob" | "resolveCanonicalSessionId">>;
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

const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

export function runWithFoldVaultScope<T>(scope: Omit<VaultScope, "staged">, fn: () => T) {
  const full: VaultScope = { ...scope, staged: [] };
  const value = vaultScope.run(full, fn);
  return { value, staged: full.staged };
}

export { shadowDirectory } from "./ingress-vault.js";

function denied(): never {
  throw Error("Unknown or unavailable session archive");
}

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
  if (blob.conversationId !== expectedOwner || blob.sha256 !== grant.sha256) return undefined;
  const meta = parseMetaJson(blob.metaJson);
  if (!meta) return undefined;
  if (typeof meta.preview === "string" && meta.preview === blob.rawText) return undefined;
  if (refId.startsWith("ingress:") && looksLikeIngressPreview(refId.slice(8), blob.rawText)) return undefined;
  return { blob, meta };
}

function boundPreview(meta: Record<string, unknown> | undefined, blob: ShadowBlobRecord | undefined, text: string): boolean {
  return Boolean(meta && blob && typeof meta.preview === "string" && meta.preview === text);
}

function archiveSource(
  refId: string,
  catalog: boolean,
  record: Record<string, unknown>,
  text: string,
  fallbackSid: string,
): string {
  const source = catalog ? record.catalog : text;
  if (typeof source !== "string") denied();
  if (refId.startsWith("cut:")) {
    const sid = typeof record.sid === "string" && record.sid ? record.sid : fallbackSid;
    const header = "# spine-session " + sid + "\n";
    if (!source.startsWith(header)) denied();
    return source.slice(header.length);
  }
  return source;
}

function readLocalArchive(
  session: { id: string },
  key: string,
  catalog: boolean,
  args: ReadArguments,
  onContent?: ContentObserver,
) {
  const data = loadArchive(session, key);
  const text = archiveSource(key, catalog, data.record, data.text, session.id);
  return readUpstreamArchivePage(text, args, catalog ? undefined : data.source, onContent);
}

function checkpointTarget(message: SerializedSurfaceGroup["messages"][number]): { refId: string; rowTarget: string } | undefined {
  if (!message?.hasBackup || message.isCheckpoint === false) return undefined;
  if (message.foldId) return { refId: "fold:" + message.foldId, rowTarget: "fold:" + message.foldId + ":catalog" };
  if (message.compactionId) return { refId: "cut:" + message.compactionId, rowTarget: "cut:" + message.compactionId };
  return undefined;
}

function readFoldIndex(scope: VaultScope): string {
  const groups = readGroups(scope);
  if (!groups) throw Error("Checkpoint index unavailable: session history has not been projected");
  const cards = new Set(scope.store.listCuts(scope.conversationId).map(c => c.cardText));
  const rows: string[] = [];
  const listed = new Set<string>();
  const lineage = getLineage(scope);
  for (const group of groups) {
    if (group.kind !== "summary") continue;
    const messages = group.messages ?? [];
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index]!;
      const target = checkpointTarget(message);
      if (!target || listed.has(target.refId)) continue;
      if (message.isDeleted && scope.store.getScopedBlob(target.refId, scope.conversationId, false)) {
        listed.add(target.refId);
        rows.push(group.id + " " + group.title + " → " + target.rowTarget);
        continue;
      }
      if (index === 0 && cards.has(message.text) && scope.store.getScopedBlob(target.refId, scope.conversationId, false)) {
        listed.add(target.refId);
        rows.push(group.id + " " + group.title + " → " + target.rowTarget);
        continue;
      }
      if (!lineage) continue;
      const grant = exactGrant(lineage, target.refId);
      const inherited = grant ? loadVerifiedInherited(scope, target.refId, grant) : undefined;
      if (!inherited || (target.refId.startsWith("fold:") && typeof inherited.meta.catalog !== "string")) continue;
      try {
        archiveSource(target.refId, false, inherited.meta, inherited.blob.rawText, inherited.blob.conversationId);
      } catch {
        continue;
      }
      listed.add(target.refId);
      rows.push(group.id + " " + group.title + " → " + target.rowTarget);
    }
  }
  return rows.join("\n") || "No visible Live Compact checkpoints.";
}

function readBareTool(
  scope: VaultScope,
  session: { id: string },
  spec: ArchiveSpec,
  args: ReadArguments,
  onContent?: ContentObserver,
) {
  // AGY has no DSH event log. Sequence numbers refer to the current projected
  // surface position, preserving the existing #S selector coordinates.
  const results = (readGroups(scope) ?? [])
    .flatMap(group => group.messages ?? [])
    .map((message, i) => ({ message, seq: i + 1 }))
    .filter(entry => entry.message.role === "tool" && entry.message.toolCallId === spec.key);
  if (spec.resultSeq === undefined && results.length > 1) {
    const targets = results.slice(-8).map(r => spec.key + "#S" + r.seq);
    throw Error("Ambiguous tool call ID; select a result by sequence: " + targets.join(", "));
  }
  const selected = spec.resultSeq !== undefined
    ? results.find(entry => entry.seq === spec.resultSeq)
    : results.length === 1 ? results[0] : undefined;
  if (spec.resultSeq !== undefined && !selected) denied();

  const refId = "ingress:" + spec.key;
  const lineage = getLineage(scope);
  const grant = exactGrant(lineage, refId);
  const inherited = grant ? loadVerifiedInherited(scope, refId, grant) : undefined;
  if (grant && !inherited) denied();

  if (selected) {
    const localBlob = scope.store.getScopedBlob(refId, scope.conversationId, false);
    const localMeta = localBlob ? parseMetaJson(localBlob.metaJson) : undefined;
    const inheritedMatch = Boolean(inherited && boundPreview(inherited.meta, inherited.blob, selected.message.text));
    const localMatch = boundPreview(localMeta, localBlob, selected.message.text);
    // Identical previews from local and inherited calls cannot prove which
    // result a surface position refers to; never guess the parent's archive.
    if (inheritedMatch && localMatch) {
      throw Error("Ambiguous tool result; select a distinct archived target");
    }
    if (inheritedMatch && inherited) {
      return readUpstreamArchivePage(inherited.blob.rawText, args, refId, onContent);
    }
    if (localMatch) {
      return readUpstreamArchivePage(localBlob!.rawText, args, refId, onContent);
    }
    // A preview card is only evidence of an original, never the original body.
    if (looksLikeIngressPreview(spec.key, selected.message.text)) denied();
    if (spec.resultSeq !== undefined) return readUpstreamArchivePage(selected.message.text, args);
  } else if (inherited) {
    // Without a visible selector, only an unambiguous grant with no local
    // collision may supply the inherited original.
    if (scope.store.getScopedBlob(refId, scope.conversationId, false)) denied();
    return readUpstreamArchivePage(inherited.blob.rawText, args, refId, onContent);
  }

  return readLocalArchive(session, spec.key, false, args, onContent);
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
    if (!target || target.endsWith(":catalog") || seen.has(target) || scope.staged.some(w => w.refId === target)) denied();
    seen.add(target);
    if (typeof text !== "string" || !text.isWellFormed() || text.includes("\0")) denied();
    if (!extra || typeof extra !== "object" || Array.isArray(extra)) denied();
    const meta: Record<string, unknown> = {
      ...extra,
      sid: scope.conversationId,
      target,
      sha256: sha256Hex(text),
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
  if (!scope || scope.conversationId !== id) denied();
  const pending = scope.staged.find(write => write.refId === target);
  if (pending) return verifyLoaded(pending.meta, pending.rawText, pending.refId);
  const blob = scope.store.getScopedBlob(target, id, false);
  if (!blob) denied();
  return verifyLoaded(JSON.parse(blob.metaJson), blob.rawText, blob.refId);
}

// New archives carry sid/target/sha256/bytes (upstream penro-vault.js commit
// record). Verify those fields when present so older host blobs stay readable.
function verifyLoaded(record: Record<string, unknown>, text: string, source: string) {
  if (typeof record.sha256 === "string" && record.sha256 !== sha256Hex(text)) denied();
  if (typeof record.bytes === "number" && record.bytes !== Buffer.byteLength(text)) denied();
  return { record, text, source };
}

export function readArchive(
  session: { id: string },
  args: ReadArguments,
  _estimate?: unknown,
  _origin?: unknown,
  onContent?: ContentObserver,
) {
  const spec = parseArchiveTargetSpec(args.target);
  if (spec.key === "fold:index" || !spec.key.includes(":")) {
    const scope = vaultScope.getStore();
    if (!scope || scope.conversationId !== session.id || spec.catalog) denied();
    if (spec.key === "fold:index") return readUpstreamArchivePage(readFoldIndex(scope), args);
    return readBareTool(scope, session, spec, args, onContent);
  }

  const scope = vaultScope.getStore();
  if (scope && scope.conversationId === session.id) {
    const lineage = getLineage(scope);
    const grant = exactGrant(lineage, spec.key);
    if (grant) {
      const inherited = loadVerifiedInherited(scope, spec.key, grant);
      if (!inherited) denied();
      if (scope.store.getScopedBlob(spec.key, scope.conversationId, false)) {
        throw Error("Ambiguous archive target in the current and inherited history");
      }
      const source = archiveSource(
        spec.key,
        spec.catalog,
        inherited.meta,
        inherited.blob.rawText,
        inherited.blob.conversationId,
      );
      return readUpstreamArchivePage(source, args, spec.catalog ? undefined : spec.key, onContent);
    }
  }
  return readLocalArchive(session, spec.key, spec.catalog, args, onContent);
}

// Shadow counters are computed from committed rows in the host store.
export function recordHybridStats(): void {}
