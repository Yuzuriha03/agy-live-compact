import { modelPrice } from "../economics/model-price.js";
import type { CutHistory, ISpineStore } from "../storage/shadow-db.js";
import { bindStats, recordNativeCompaction, restoreStats } from "../upstream/penro-history.js";
import type { CheckpointState, SessionRuntimeState } from "../types.js";
import { estimateMessage } from "../upstream/token-meter/estimate.js";
import { drainRewrite } from "../upstream/shadow.js";

type Entries = ReturnType<CutHistory["read"]>;
type Batch = { cutSaved: number; cutRewrite: number; foldRewrite: number; sawFold?: boolean };

// Bridge and Hook may see the replacement in either order. Merge the two
// observations under the store's checkpoint lock, never on a summary upload.
export function recordReplacement(
  state: CheckpointState, session: SessionRuntimeState, previousCount: number,
  event: Omit<NonNullable<CheckpointState["nativeReplacement"]>, "count">,
) {
  const prior = state.nativeReplacement;
  const sameReceipt = event.receipt && event.receipt === prior?.receipt;
  const sameSummary = event.summaryHash && event.summaryHash === prior?.summaryHash &&
    (!event.receipt || !prior?.receipt || sameReceipt);
  const otherView = event.step === undefined ? prior?.wire === undefined : prior?.step === undefined;
  const repeated = event.step !== undefined ? event.step === prior?.step :
    event.wire === prior?.wire && event.receipt === prior?.receipt;
  if (prior && (repeated || (otherView && (sameReceipt || sameSummary)))) {
    state.nativeReplacement = { ...prior, ...event, receipt: event.receipt ?? prior.receipt,
      summaryHash: event.summaryHash ?? prior.summaryHash };
    return prior.count;
  }
  const stats = { nativeCompactions: prior?.count ?? previousCount };
  const cid = event.receipt ?? event.wire ?? event.summaryHash ?? "native-" + (event.step ?? previousCount);
  const prev = {
    seq: 1, type: "compaction/summary",
    data: { compactionId: cid, shadowedSeqs: [0], shadowedRange: { start: 0, end: 0 } },
  };
  const marker = {
    seq: 2, type: "user/message",
    surfaceOp: { op: "replace", startSeq: 0, endSeq: 0 },
    sourceEventSeqs: [1, 0],
    data: { source: { kind: "compact-checkpoint", compactionId: cid } },
  };
  const bound = {
    ...session,
    eventAt: (seq: number) => seq === 1 ? prev : seq === 2 ? marker : undefined,
  };
  bindStats(stats, bound);
  recordNativeCompaction(stats, bound, 2, cid);
  state.nativeReplacement = { count: stats.nativeCompactions, ...event };
  state.afterCompact = { state: "pending" };
  return stats.nativeCompactions;
}

function rewrite(batch: Batch) {
  return Math.max(batch.cutRewrite, batch.foldRewrite - batch.cutSaved);
}

// A timestamp identifies one drain. A page boundary or a second process
// committing a later span must not charge the overlapping suffix twice.
class Ledger {
  localCutCount = 0;
  stageFoldCount = 0;
  foldCallCount = 0;
  cutSavedTokens = 0;
  foldSavedTokens = 0;
  rewritten = 0;
  private batches = new Map<number, Batch>();

  append(rows: Entries, committed?: Ledger) {
    for (const [time, entries] of Map.groupBy(rows, row => row.createdAt)) {
      const batch = this.batches.get(time) ?? { cutSaved: 0, cutRewrite: 0, foldRewrite: 0, ...committed?.batches.get(time) };
      this.rewritten -= rewrite(batch);
      const cuts: Array<{ kind: "cut"; saved: number; afterPrefix: number }> = [];
      let saved = 0;
      for (const row of entries) {
        if (row.triggerType === "stage-fold") {
          this.stageFoldCount++;
          if (!batch.sawFold) this.foldCallCount++;
          batch.sawFold = true;
          this.foldSavedTokens += row.savedTokens;
          batch.foldRewrite = Math.max(batch.foldRewrite, row.rewriteTokens);
        } else {
          this.localCutCount++;
          saved += row.savedTokens;
          cuts.push({ kind: "cut", saved: row.savedTokens, afterPrefix: row.rewriteTokens });
        }
      }
      batch.cutRewrite = batch.cutSaved ? Math.max(0, batch.cutRewrite - saved) : drainRewrite(cuts);
      batch.cutSaved += saved;
      this.cutSavedTokens += saved;
      this.rewritten += rewrite(batch);
      this.batches.set(time, batch);
    }
  }

  commit(delta: Ledger) {
    this.localCutCount += delta.localCutCount;
    this.stageFoldCount += delta.stageFoldCount;
    this.foldCallCount += delta.foldCallCount;
    this.cutSavedTokens += delta.cutSavedTokens;
    this.foldSavedTokens += delta.foldSavedTokens;
    this.rewritten += delta.rewritten;
    for (const [time, batch] of delta.batches) this.batches.set(time, batch);
  }
}

export function rewriteExposure(rows: Entries) {
  const ledger = new Ledger();
  ledger.append(rows);
  return ledger.rewritten;
}

// The AGY ledger stores one committed, already-priced operation per row.
// Its sequence is the session-local ordinal, not a DSH source event number.
// No raw prompts, synthetic prune pairs or estimated card costs are needed.
class HistorySession {
  readonly state: Record<string, unknown>;
  readonly seq: number;
  readonly boundary: Pick<CutHistory, "count" | "lastId">;
  readonly inheritedEventCount: number;
  private reader?: CutHistory;
  private readonly ledger: Ledger;
  private pending = new Ledger();
  private saved = 0;
  private rewritten = 0;

  constructor(readonly id: string, history: CutHistory, previous: HistorySession | undefined, synchronous: boolean) {
    this.seq = history.count;
    this.boundary = { count: history.count, lastId: history.lastId };
    this.inheritedEventCount = previous?.seq ?? 0;
    this.ledger = previous?.ledger ?? new Ledger();
    this.state = { key: id };
    if (this.seq > this.inheritedEventCount) this.reader = history;
    if (synchronous && this.reader) {
      for (let from = this.inheritedEventCount; from < this.seq; from += 1024) {
        this.readPage(from, Math.min(from + 1024, this.seq));
      }
      this.publish();
      this.inheritedEventCount = this.seq;
    } else {
      this.seed();
    }
    bindStats(this.state, this);
    // A synchronous snapshot consumed every page above. A subsequent dock
    // poll must not replay an empty tail over its checkpoint readings.
    if (this.ready) Object.assign(this.state.statsPrefix as object, { restored: true });
  }

  private seed() {
    const { localCutCount, stageFoldCount, foldCallCount, cutSavedTokens, foldSavedTokens } = this.ledger;
    Object.assign(this.state, { localCutCount, stageFoldCount, foldCallCount, cutSavedTokens, foldSavedTokens });
    this.saved = cutSavedTokens + foldSavedTokens;
    this.rewritten = this.ledger.rewritten;
  }

  get ready() { return !this.reader; }

  private readPage(from: number, to: number) {
    const rows = this.reader!.read(from, to);
    if (rows.length !== to - from) throw Error("Incomplete session ledger");
    if (rows.some(row => !Number.isSafeInteger(row.savedTokens) || row.savedTokens < 0 ||
        !Number.isSafeInteger(row.rewriteTokens) || row.rewriteTokens < 0)) throw Error("Invalid session ledger");
    if (from === this.inheritedEventCount) this.pending = new Ledger();
    this.pending.append(rows, this.ledger);
    return rows;
  }

  private publish() {
    // Several callers can be awaiting the same upstream restoration.
    if (!this.reader) return;
    this.ledger.commit(this.pending);
    this.pending = new Ledger();
    this.seed();
    this.reader = undefined;
  }

  readEvents(from: number, to: number) {
    const rows = this.readPage(from, to);
    return rows.map((data, i) => ({ seq: from + i, type: data.triggerType, data }));
  }

  async restore(dock: boolean) {
    const restored = await restoreStats(this.state, this, { estimateMessage }, undefined, { dock });
    if (restored) this.publish();
    if (restored === false) this.pending = new Ledger();
    return restored;
  }

  legacySavings(model: string, ingressTokens: number) {
    const price = modelPrice(model);
    if (!this.ready || !price) return null;
    return (ingressTokens * price.input + this.saved * price.cache -
      this.rewritten * (price.input - price.cache)) / 1_000_000;
  }
}

// Each long-lived MCP connection retains its own bound session across
// polls. DSH owns the in-flight promise, page size, yielding and retry rules.
const histories = new WeakMap<ISpineStore, Map<string, HistorySession>>();

export function sessionHistory(store: ISpineStore, id: string, synchronous: boolean) {
  let sessions = histories.get(store);
  if (!sessions) histories.set(store, sessions = new Map());
  const current = sessions.get(id);
  if (!synchronous && current && !current.ready) return current;
  const history = store.cutHistory(id);
  const previous = current?.ready && history.includesPrefix(current.boundary) ? current : undefined;
  if (previous?.seq === history.count) return previous;
  const session = new HistorySession(id, history, previous, synchronous);
  // A synchronous snapshot must not replace a pending panel restore.
  if (!current || current.ready) sessions.set(id, session);
  return session;
}
