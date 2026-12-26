import { estimateTokens } from "../cutter/token-estimator.js";
import { archiveTarget, validArchiveId } from "../upstream/penro-ids.js";
import { readArchive } from "../upstream/penro-vault.js";
import { denied, storageTarget, withVaultStorage, type VaultStorage } from "./vault-storage.js";

export { denied };

export interface ReadArguments {
  target: string;
  offset?: number;
  limit?: number;
  query?: string;
  column?: number;
}

export interface ArchiveReadPage {
  target: string;
  totalLines: number;
  offset: number;
  nextOffset: number | null;
  nextColumn?: number;
  lines: Array<{ line: number; text: string }>;
}

export function isOfficialTarget(key: string): boolean {
  const match = /^official:(\d+-[a-f0-9]{8})$/.exec(key);
  return !!match && validArchiveId("official", match[1]);
}

// Only resolve the SQLite key here. DSH applies the requested line/column range.
export function parseArchiveTargetSpec(target: string) {
  if (typeof target !== "string" || target.length > 300) denied();
  const normalized = target.trim().replace(/^\[shadow:([^\]]+)\]$/, "$1");
  const parsed = archiveTarget(normalized);
  if (!parsed) denied();
  const match = /^(?:(ingress|cut|fold|official):)?([^:#]+)(:catalog)?$/.exec(parsed.key);
  if (!match) denied();
  const [, kind, id, catalog] = match;
  if (!id || (catalog && kind !== "fold")) denied();
  if (kind === "official" ? !isOfficialTarget(parsed.key) : !validArchiveId(kind ?? "ingress", id)) denied();
  return { key: kind ? `${kind}:${id}` : id, catalog: Boolean(catalog), normalized, resultSeq: parsed.resultSeq };
}

export function readUpstreamArchivePage(
  project: () => VaultStorage,
  args: ReadArguments,
  estimate = estimateTokens,
  onContent?: (source: string) => void,
): ArchiveReadPage {
  // DSH validates paging arguments before it asks the host for any data.
  let snapshot: VaultStorage | undefined;
  const get = () => snapshot ??= project();
  const session = {
    get id() { return get().id; },
    get surface() { return get().surface; },
    eventAt: (seq: number) => get().events.get(seq),
    snapshotEvents: () => Array.from(get().events.values()),
  };
  return withVaultStorage(get, () => {
    const page = readArchive(session, args, estimate, undefined, source => onContent?.(get().source ?? source));
    const view = get();
    if (!view.labels.size) return page;

    // Legacy checkpoints used short group and fold IDs. Convert only their
    // labels in the DSH-rendered index, before filtering or slicing columns.
    const rows: string[] = [];
    let offset: number | null = 1;
    while (offset !== null) {
      const batch = readArchive(session, { target: "fold:index", offset, limit: 500 }, () => 0);
      for (const line of batch.lines) {
        const label = view.labels.get(line.line);
        rows.push(label ? line.text.replace(/^x\d+ /, () => label.id + " ")
          .replace(/ → .+$/, () => " → " + label.target) : line.text);
      }
      offset = batch.nextOffset;
    }
    const key = storageTarget("fold:legacy-index");
    view.addArchive(key, "", { catalog: rows.join("\n") });
    return withVaultStorage(get, () => readArchive(session, args, estimate), key);
  });
}
