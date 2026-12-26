import { estimateTokens } from "../cutter/token-estimator.js";
import { archiveTarget, validArchiveId } from "../upstream/penro-ids.js";
import { readArchive } from "../upstream/penro-vault.js";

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

function denied(): never {
  throw new Error("Unknown or unavailable session archive");
}

// Only resolve the SQLite key here. DSH applies the requested line/column range.
export function parseArchiveTargetSpec(target: string) {
  if (typeof target !== "string" || target.length > 300) denied();
  const normalized = target.trim().replace(/^\[shadow:([^\]]+)\]$/, "$1");
  const parsed = archiveTarget(normalized);
  if (!parsed) denied();
  const match = /^(?:(ingress|cut|fold):)?([^:#]+)(:catalog)?$/.exec(parsed.key);
  if (!match) denied();
  const [, kind, id, catalog] = match;
  if (!validArchiveId(kind ?? "ingress", id) || (catalog && kind !== "fold")) denied();
  return { key: kind ? `${kind}:${id}` : id, catalog: Boolean(catalog), normalized, resultSeq: parsed.resultSeq };
}

export function readUpstreamArchivePage(
  text: string,
  args: ReadArguments,
  source?: string,
  onContent?: (source: string) => void,
): ArchiveReadPage {
  const { normalized } = parseArchiveTargetSpec(args.target);
  return readArchive({ text, source }, { ...args, target: normalized }, estimateTokens, undefined, onContent);
}
