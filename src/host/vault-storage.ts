import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { archiveTarget as parseTarget, validId } from "../upstream/penro-ids.js";
import { contentHash } from "../upstream/raw.js";

export { validArchiveId, validId } from "../upstream/penro-ids.js";

// Older AGY folds have non-UUID IDs. Only the storage namespace uses this
// mapping. The public target, range and token accounting keep the old ID.
export function storageTarget(key: string): string {
  if (!key.startsWith("fold:") || key === "fold:index" || /^fold:[a-f0-9-]{36}$/.test(key)) return key;
  return "fold:" + contentHash(key).slice(0, 36);
}

export function archiveTarget(target: string) {
  const spec = parseTarget(target);
  if (!spec || !spec.key.startsWith("fold:")) return spec;
  const catalog = reads.getStore()?.indexCatalog;
  if (catalog && spec.key === "fold:index") return { ...spec, key: catalog + ":catalog" };
  const suffix = spec.key.endsWith(":catalog") ? ":catalog" : "";
  const key = suffix ? spec.key.slice(0, -suffix.length) : spec.key;
  return { ...spec, key: storageTarget(key) + suffix };
}

interface Entry {
  readonly text: string;
  readonly size: number;
}

const root = "agy-shadow";
const reads = new AsyncLocalStorage<{ resolve: () => VaultStorage; indexCatalog?: string }>();

export function withVaultStorage<T>(resolve: () => VaultStorage, fn: () => T, indexCatalog?: string): T {
  const scope = { resolve, indexCatalog };
  try {
    return reads.run(scope, fn);
  } finally {
    // A caller's estimator or observer can schedule work. Async descendants
    // must not retain the capability after this synchronous lookup returns.
    scope.resolve = denied;
  }
}

export function denied(): never {
  throw Error("Unknown or unavailable session archive");
}

function current() {
  return reads.getStore()?.resolve() ?? denied();
}

// One synchronous read can access only the immutable row authorized by its
// host session. Paths are keys in this map and never reach the filesystem.
export class VaultStorage {
  readonly id: string;
  readonly dir: string;
  readonly files = new Map<string, Entry>();
  readonly events = new Map<number, {
    seq: number;
    type: string;
    data: object;
    sourceEventSeqs?: number[];
    surfaceOp?: { op: string; startSeq?: number; endSeq?: number };
  }>();
  readonly surface = { nodes: [] as number[] };
  readonly labels = new Map<number, { id: string; target: string }>();
  source?: string;
  raw?: { toolCallId: string; text: string };

  constructor(owner: string) {
    this.id = validId(owner) && owner !== "." ? owner : contentHash(owner);
    this.dir = join(root, this.id);
  }

  addEvent(
    seq: number,
    type: string,
    data: object,
    visible = false,
    sourceEventSeqs?: number[],
    surfaceOp?: { op: string; startSeq?: number; endSeq?: number },
  ) {
    this.events.set(seq, { seq, type, data, sourceEventSeqs, surfaceOp });
    if (visible) this.surface.nodes.push(seq);
  }

  private add(name: string, text: string) {
    this.files.set(join(this.dir, name), { text, size: Buffer.byteLength(text) });
  }

  // A legacy AGY session name may not be a legal DSH identifier. Only its
  // already verified header uses the private alias, never the original body.
  addBackup(name: string, owner: string, text: string) {
    if (owner === this.id) return this.add(name, text);
    const header = "# spine-session " + owner + "\n";
    if (!text.startsWith(header)) denied();
    this.add(name, "# spine-session " + this.id + "\n" + text.slice(header.length));
  }

  addArchive(key: string, text: string, record: Record<string, unknown>) {
    const target = storageTarget(key);
    const [kind, id] = target.split(":");
    const name = kind === "fold" ? "fold-" + id : "ingress-" + contentHash(JSON.stringify([this.id, id]));
    this.add(name + (kind === "fold" ? ".txt" : ".raw"), text);
    this.add(name + ".json", JSON.stringify({
      ...record, sid: this.id, target,
      bytes: record.bytes ?? Buffer.byteLength(text), sha256: record.sha256 ?? contentHash(text),
    }));
  }
}

export const shadowDirectory = () => root;
export function sessionDir(base: string, sid: string) {
  const storage = current();
  if (base !== root || sid !== storage.id) denied();
  return storage.dir;
}

const isDirectory = (key: string) => key === root || key === current().dir;
export const directoryIdentity = (key: string) => isDirectory(key) && current();
export const shadowFileIdentity = (key: string, entry: Entry) => current().files.get(key) === entry && entry;
export function readRawToolResult({ dir, toolCallId, expectedDirIdentity }: {
  dir: string; toolCallId: string; expectedDirIdentity: VaultStorage;
}) {
  const storage = current();
  if (expectedDirIdentity !== storage || dir !== storage.dir || storage.raw?.toolCallId !== toolCallId) denied();
  return { ...storage.raw, ok: true };
}

// The store already enforces its configured quota and private access on
// admission. An open handle is the immutable entry itself, with no OS fd.
export const shadowMaxBytes = () => Math.max(...Array.from(current().files.values(), entry => entry.size));
export function tightenShadow(key: string) {
  if (!isDirectory(key) && !current().files.has(key)) denied();
}
export const saveShadowTransaction = denied;
export const shadowBatchWriteCount = denied;
export const writeShadowFile = denied;
export const shadowFileStamp = denied;
export const withShadowRoot = denied;
export const ensureShadowDir = denied;

export default {
  constants: { O_RDONLY: 0 },
  existsSync: (key: string) => current().files.has(key),
  lstatSync(key: string) {
    const entry = current().files.get(key);
    if (!entry && !isDirectory(key)) denied();
    return { isDirectory: () => !entry, isFile: () => !!entry, nlink: 1, size: entry?.size };
  },
  openSync(key: string, flags: number) {
    if (flags !== 0) denied();
    return current().files.get(key) ?? denied();
  },
  readFileSync: (entry: Entry) => entry.text,
  closeSync() {},
  unlinkSync: denied,
};
