import { AsyncLocalStorage } from "node:async_hooks";
import { resolveSpineHome } from "../config/settings.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import type { SerializedSurfaceGroup } from "../types.js";
import { parseArchiveTargetSpec, readUpstreamArchivePage, type ReadArguments } from "./read.js";

export interface PendingVaultWrite {
  refId: string;
  conversationId: string;
  rawText: string;
  meta: Record<string, unknown>;
}

interface VaultScope {
  store: Pick<ISpineStore, "getScopedBlob" | "getSessionState" | "listCuts">;
  conversationId: string;
  staged: PendingVaultWrite[];
}

const vaultScope = new AsyncLocalStorage<VaultScope>();

export function runWithFoldVaultScope<T>(scope: Omit<VaultScope, "staged">, fn: () => T) {
  const full: VaultScope = { ...scope, staged: [] };
  const value = vaultScope.run(full, fn);
  return { value, staged: full.staged };
}

export const shadowDirectory = resolveSpineHome;

function denied(): never {
  throw Error("Unknown or unavailable session archive");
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
  const batch = items.map(({ target, text, extra }) => {
    if (!text.isWellFormed() || text.includes("\0")) denied();
    return { refId: target, conversationId: scope.conversationId, rawText: text, meta: extra };
  });
  verify();
  scope.staged.push(...batch);
}

export function loadArchive(session: { id: string } | string, target: string) {
  const id = typeof session === "string" ? session : session.id;
  const scope = vaultScope.getStore();
  if (!scope || scope.conversationId !== id) denied();
  const pending = scope.staged.find(write => write.refId === target);
  if (pending) return { record: pending.meta, text: pending.rawText };
  const blob = scope.store.getScopedBlob(target, id, false);
  if (!blob) denied();
  return { record: JSON.parse(blob.metaJson), text: blob.rawText };
}

function readVisible(scope: VaultScope, key: string, seq?: number): string | undefined {
  const { store, conversationId } = scope;
  const groups: SerializedSurfaceGroup[] = JSON.parse(store.getSessionState(conversationId).surfaceGroupsJson || "[]");
  if (key === "fold:index") {
    const cards = new Set(store.listCuts(conversationId).map(c => c.cardText));
    const rows: string[] = [];
    for (const group of groups) {
      const message = group.messages[0];
      if (group.kind !== "summary" || !message?.hasBackup || !cards.has(message.text)) continue;
      const target = message.foldId ? "fold:" + message.foldId : "cut:" + message.compactionId;
      if (!store.getScopedBlob(target, conversationId, false)) continue;
      rows.push(group.id + " " + group.title + " → " + target + (message.foldId ? ":catalog" : ""));
    }
    return rows.join("\n") || "No visible Live Compact checkpoints.";
  }

  // AGY has no DSH event log. Sequence numbers refer to the current projected
  // surface, with a separate one-based position for each parallel tool result.
  const results = groups.flatMap(g => g.messages)
    .map((message, i) => ({ message, seq: i + 1 }))
    .filter(entry => entry.message.role === "tool" && entry.message.toolCallId === key);
  if (seq === undefined) {
    if (results.length <= 1) return;
    const targets = results.slice(-8).map(r => key + "#S" + r.seq);
    throw Error("Ambiguous tool call ID; select a result by sequence: " + targets.join(", "));
  }
  const selected = results.find(r => r.seq === seq);
  if (!selected) denied();
  const original = store.getScopedBlob("ingress:" + key, conversationId, false);
  if (original && JSON.parse(original.metaJson).preview === selected.message.text) return original.rawText;
  return selected.message.text;
}

export function readArchive(session: { id: string }, args: ReadArguments) {
  const spec = parseArchiveTargetSpec(args.target);
  if (spec.key === "fold:index" || !spec.key.includes(":")) {
    const scope = vaultScope.getStore();
    if (!scope || scope.conversationId !== session.id || spec.catalog) denied();
    const text = readVisible(scope, spec.key, spec.resultSeq);
    if (text !== undefined) return readUpstreamArchivePage(text, args);
  }
  const data = loadArchive(session, spec.key);
  let source = spec.catalog ? data.record.catalog : data.text;
  if (typeof source !== "string") denied();
  if (spec.key.startsWith("cut:")) {
    // The immutable backup header retains the original ID after alias binding.
    // getScopedBlob has already verified that this ID resolves to this session.
    const header = "# spine-session " + (data.record.sid ?? session.id) + "\n";
    if (!source.startsWith(header)) denied();
    source = source.slice(header.length);
  }
  return readUpstreamArchivePage(source, args);
}

// Shadow counters are computed from committed rows in the host store.
export function recordHybridStats(): void {}
