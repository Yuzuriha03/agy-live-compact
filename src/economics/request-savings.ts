import { sha256Hex } from "../cutter/encoding.js";
import { rewriteExposure, sessionHistory } from "../host/dsh-history.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import type { CheckpointState, SessionRuntimeState, SpineCutRecord } from "../types.js";
import { modelPrice } from "./model-price.js";

type Balance = NonNullable<CheckpointState["requestSavings"]>;
type Cut = Pick<SpineCutRecord, "cutId" | "createdAt" | "triggerType" | "savedTokens" | "rewriteTokens">;
type Preview = { saved: number; createdAt: number };
type Sample = { promptTokens: number; cacheRead?: number; cacheWrite?: number };
const RECEIPT_LIMIT = 1024;

// Receipts identify one-time input credits and rewrite charges, not HTTP
// calls. A subsequent successful request can reuse the same operation again.
function takeFirstUse(balance: Balance, key: string, time: number, seen: Set<string>) {
  if (time < balance.since || seen.has(key)) return false;
  seen.add(key);
  balance.charged.push([time, key]);
  return true;
}

function trimReceipts(balance: Balance) {
  if (balance.charged.length <= RECEIPT_LIMIT) return;
  balance.charged.sort(([a], [b]) => a - b);
  const removed = balance.charged.splice(0, balance.charged.length - RECEIPT_LIMIT);
  balance.since = removed.at(-1)![0] + 1;
}

function previewKey(refId: string) {
  return sha256Hex(refId).slice(0, 32);
}

// A session can return to Hook-only operation. Keep its one-time ingress
// credit even if an earlier Bridge already established a running balance.
export function creditHookIngress(
  store: ISpineStore, session: string, model: string, refId: string, saved: number,
) {
  const now = Date.now();
  const price = modelPrice(model, now);
  if (!price) return;
  store.updateCheckpoint(session, state => {
    const balance = state.requestSavings;
    if (!balance) return;
    const seen = new Set(balance.charged.map(([, key]) => key));
    if (!takeFirstUse(balance, previewKey(refId), now, seen)) return;
    balance.usd = (balance.usd ?? 0) + saved * price.input / 1e6;
    trimReceipts(balance);
  });
}

export class RequestSavings {
  private readonly previews = new Map<string, Preview>();
  private readonly cuts = new Map<string, Cut>();
  private session?: string;
  private model = "";
  private historySaved = 0;
  previousPrompt?: number;
  beforeHistory?: number;
  noticeTokens = 0;

  constructor(private readonly store: ISpineStore, readonly at: number) {}

  begin(session: SessionRuntimeState, model: string) {
    this.model = model;
    const id = session.conversationId;
    try {
      // Freeze the pre-upgrade projection before this request can commit
      // anything. Old ledgers cannot prove which spans each HTTP call used.
      this.store.updateCheckpoint(id, state => {
        if (state.requestSavings) return;
        const prior = JSON.parse(session.penroStateJson || "{}")?.model;
        const history = sessionHistory(this.store, id, true);
        const ingress = this.store.sessionIngress(id);
        const usd = history.legacySavings(prior || model, ingress.savedTokens);
        state.requestSavings = { usd, since: this.at, charged: [] };
      });
      this.session = id;
    } catch {
      // An unavailable ledger must never affect the outbound request.
    }
  }

  preview(refId: string, saved: number, createdAt = this.at) {
    if (Number.isSafeInteger(saved) && saved > 0) this.previews.set(previewKey(refId), { saved, createdAt });
  }

  cut({ cutId, createdAt, triggerType, savedTokens, rewriteTokens }: Cut) {
    this.cuts.set(cutId, { cutId, createdAt, triggerType, savedTokens, rewriteTokens });
  }

  // Measure only transformations present on this upload. Subtracting the
  // post-ingress surface avoids counting a preview again inside a later fold.
  measure(before: number, after: number, summary: boolean) {
    if (this.cuts.size || summary) {
      this.historySaved = Math.max(0, (this.beforeHistory ?? before) - after - this.noticeTokens);
    }
  }

  settle({ promptTokens, cacheRead, cacheWrite }: Sample) {
    if (!this.session || (!this.cuts.size && !this.previews.size && !this.historySaved)) return;
    const read = cacheRead ?? 0;
    const write = cacheWrite ?? 0;
    if (![promptTokens, read, write].every(n => Number.isSafeInteger(n) && n >= 0) ||
        !promptTokens || read + write > promptTokens) return;

    const session = this.session;
    this.session = undefined;
    const price = modelPrice(this.model, this.at);
    this.store.updateCheckpoint(session, state => {
      const balance = state.requestSavings;
      if (!balance) return;
      const seen = new Set(balance.charged.map(([, key]) => key));
      let fresh = 0;
      let cached = this.historySaved;
      for (const [key, preview] of this.previews) {
        if (takeFirstUse(balance, key, preview.createdAt, seen)) fresh += preview.saved;
        else cached += preview.saved;
      }
      const first = [...this.cuts.values()].filter(cut => takeFirstUse(balance, cut.cutId, cut.createdAt, seen));
      trimReceipts(balance);
      if (!price) return;

      const exposure = first.length ? rewriteExposure(first) : 0;
      const removed = first.reduce((sum, cut) => sum + cut.savedTokens, 0);
      // With a matching previous prompt exclude the newly appended input.
      // Charge at most the affected suffix and the observed non-read tokens.
      // Missing cache telemetry is not evidence of a cold cache.
      let rewritten = 0;
      if (exposure && cacheRead === undefined) {
        cached -= Math.min(this.historySaved, removed);
      } else if (exposure) {
        const retained = this.previousPrompt === undefined ? promptTokens : Math.max(0, this.previousPrompt - removed);
        const missed = Math.max(0, Math.min(promptTokens, retained) - read);
        rewritten = Math.min(exposure, missed);
      }
      const net = fresh * price.input + cached * price.cache - rewritten * (price.input - price.cache);
      balance.usd = (balance.usd ?? 0) + net / 1e6;
    });
  }
}
