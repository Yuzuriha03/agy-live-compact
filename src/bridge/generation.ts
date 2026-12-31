import zlib from "node:zlib";
import { sha256Hex } from "../cutter/encoding.js";
import { officialSummaryOverflow } from "dsh:planner";
import { applyGeminiLocalCuts, type LocalCutOutcome } from "../cutter/gemini-planner.js";
import { observeUsage } from "../upstream/penro-economics.js";
import { withShadowDirectory } from "../host/dsh-shadow.js";
import { observePrompt, paused } from "../upstream/penro-controls.js";
import { effectiveSessionSettings } from "../host/session-controls.js";
import { detachL3Diagnostics, sessionAttachment } from "../host/penro-session.js";
import { confirmOfficialBackup } from "../host/official-backup.js";
import { recordStepUsage } from "../host/first-step.js";
import { requestProvider } from "../host/request-meter.js";
import { RequestSavings } from "../economics/request-savings.js";
import {
  hydratePenroRuntime,
  observeProviderUsage,
  serializePenroRuntime,
} from "../economics/penro-estimators.js";
import { openSpineStore, type ISpineStore } from "../storage/shadow-db.js";
import type { DualProtocolGeminiPayload, LiveCompactSettings, SpineStatsSummary } from "../types.js";

function decodeCompressedBuffer(raw: Buffer, contentEncoding: string | undefined): Buffer {
  if (!contentEncoding) return raw;
  const enc = contentEncoding.trim().toLowerCase();
  if (enc === "gzip" || enc === "x-gzip") return zlib.gunzipSync(raw);
  if (enc === "deflate") return zlib.inflateSync(raw);
  if (enc === "br") return zlib.brotliDecompressSync(raw);
  return raw;
}

interface ParsedUsageMetadata {
  promptTokens: number;
  outputTokens: number;
}

/**
 * Extracts final `usageMetadata` from either a Gemini SSE stream (`data: {...}\n\n`,
 * both Code Assist `v1internal` `{"response":{"usageMetadata":...}}` and `v1beta` `{"usageMetadata":...}`)
 * or a single JSON response body.
 */
export function extractGeminiUsageMetadata(rawText: string): ParsedUsageMetadata | null {
  return inspectGeneration(rawText).usage;
}

function inspectGeneration(rawText: string, checkpoint = false) {
  let interrupted = false;
  let prompt: number | undefined;
  let candidates: number | undefined;
  let thoughts: number | undefined;
  let toolPrompt: number | undefined;
  let cacheRead: number | undefined;
  let cacheWrite: number | undefined;
  let reportedTotal: number | undefined;
  const summary: string[] = [];
  let calls = 0;
  const ids = new Set<string>();

  // Chunks report cumulative counters independently. Preserve absent fields,
  // replace explicit zeros, and reconcile totals only after the last chunk.
  const counter = (value: unknown, previous?: number) => {
    if (value == null) return previous;
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : NaN;
  };
  const inspectUsageObj = (u: Record<string, unknown>) => {
    prompt = counter(u.promptTokenCount, prompt);
    candidates = counter(u.candidatesTokenCount, candidates);
    thoughts = counter(u.thoughtsTokenCount, thoughts);
    toolPrompt = counter(u.toolUsePromptTokenCount, toolPrompt);
    cacheRead = counter(u.cachedContentTokenCount ?? u.cacheReadTokens, cacheRead);
    cacheWrite = counter(u.cacheWriteTokens, cacheWrite);
    reportedTotal = counter(u.totalTokenCount, reportedTotal);
  };

  const inspectEnvelope = (obj: unknown) => {
    if (!obj || typeof obj !== "object") return;
    const rec = obj as Record<string, unknown>;
    const body = (rec.response ?? rec) as {
      error?: unknown;
      interrupted?: boolean;
      candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean; functionCall?: { id?: string } }> } }>;
    };
    if (rec.interrupted === true || body.interrupted === true || rec.error || body.error) interrupted = true;
    const candidate = body.candidates?.[0];
    if (checkpoint && candidate?.finishReason && candidate.finishReason !== "STOP") interrupted = true;
    const parts = candidate?.content?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (checkpoint && !part?.thought && typeof part?.text === "string") summary.push(part.text);
        const call = part?.functionCall;
        if (!call) continue;
        const id = typeof call.id === "string" ? call.id.trim() : "";
        if (id && ids.has(id)) continue;
        if (id) ids.add(id);
        calls++;
      }
    }
    if (rec.usageMetadata && typeof rec.usageMetadata === "object") {
      inspectUsageObj(rec.usageMetadata as Record<string, unknown>);
    }
    if (rec.response && typeof rec.response === "object") {
      const inner = rec.response as Record<string, unknown>;
      if (inner.usageMetadata && typeof inner.usageMetadata === "object") {
        inspectUsageObj(inner.usageMetadata as Record<string, unknown>);
      }
    }
  };

  const trimmed = rawText.trim();
  let parsedBody = false;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) inspectEnvelope(item);
      } else {
        inspectEnvelope(parsed);
      }
      parsedBody = true;
    } catch {
      // Fall through to line-by-line SSE scan
    }
  }

  const inspectFrame = (data: string) => {
    try {
      inspectEnvelope(JSON.parse(data));
      return true;
    } catch {
      return false;
    }
  };
  if (!parsedBody) {
    const pending: string[] = [];
    const flush = () => {
      if (!pending.length) return;
      if (!inspectFrame(pending.join("\n")) && pending.length > 1) {
        // Some proxies omit blank separators between complete JSON events.
        for (const data of pending) inspectFrame(data);
      }
      pending.length = 0;
    };
    for (const line of trimmed.split(/\r\n?|\n/)) {
      if (!line) {
        flush();
      } else if (line.startsWith("data:")) {
        const data = line.slice(5).trim();
        if (data === "[DONE]") continue;
        pending.push(data);
      } else if (line.startsWith("event:") && line.slice(6).trim() === "error") {
        interrupted = true;
      } else if (line.trimStart().startsWith("{")) {
        inspectFrame(line);
      }
    }
    flush();
  }

  const input = (prompt ?? 0) + (toolPrompt ?? 0);
  const output = (candidates ?? 0) + (thoughts ?? 0);
  const total = reportedTotal ?? 0;
  const promptTokens = input === 0 ? Math.max(0, total - output) : input;
  const hasOutput = candidates !== undefined || thoughts !== undefined;
  const outputTokens = hasOutput ? output : Math.max(0, total - promptTokens);
  const valid = !interrupted && Number.isSafeInteger(promptTokens + outputTokens);
  return {
    usage: valid && promptTokens + outputTokens > 0 ? { promptTokens, outputTokens } : null,
    measuredPrompt: (input > 0 || (prompt === undefined && hasOutput && reportedTotal !== undefined)) &&
      (reportedTotal === undefined || reportedTotal >= promptTokens),
    // A prompt alone is useful for pressure, but cannot prove a zero-cost completion.
    measuredOutput: hasOutput || (prompt !== undefined && reportedTotal !== undefined),
    calls,
    callIds: [...ids],
    observedCallId: calls === 1 ? ids.values().next().value : undefined,
    interrupted,
    observedCache: (cacheRead ?? 0) > 0 || (cacheWrite ?? 0) > 0,
    cacheRead, cacheWrite,
    // DSH can infer a missing zero read from a balanced receipt. A total
    // used to derive either side cannot independently confirm that balance.
    reportedTotal: cacheRead !== undefined || (prompt !== undefined && prompt > 0 && hasOutput)
      ? reportedTotal : undefined,
    summary: checkpoint && !calls ? /<summary>([\s\S]*?)<\/summary>/.exec(summary.join(""))?.[1]?.trim() : undefined,
  };
}

interface GenerationContext {
  firstStepInstructions?: boolean;
  replacement?: number;
  attachment?: string;
  savings: RequestSavings;
  provider: string;
  conversationKey: string;
  activeModel: string;
  settings: LiveCompactSettings;
  requestFingerprint?: string;
  checkpointId?: string;
  officialBackupRef?: string;
  meterOnly?: boolean;
}

function recordObservation(
  store: ISpineStore,
  context: GenerationContext,
  observation?: ReturnType<typeof inspectGeneration>,
): void {
  const { conversationKey, activeModel, requestFingerprint, checkpointId } = context;
  if (observation?.interrupted) observation = undefined;
  if (checkpointId && !observation?.summary) return;
  if (!checkpointId && !context.replacement && context.firstStepInstructions === undefined &&
      !observation?.usage && !observation?.calls && !observation?.observedCache &&
      process.env.SPINE_OBSERVE_CUTS !== "1") return;
  try {
    const settings = effectiveSessionSettings(context.settings, conversationKey);
    const meterOnly = context.meterOnly || paused(settings);
    const sess = store.getSessionState(conversationKey, settings.mode);
    const penro = hydratePenroRuntime(
      settings,
      undefined,
      settings.contextWindow,
      undefined,
      sess.penroStateJson
    );
    if (penro.wireFingerprint !== requestFingerprint || sessionAttachment(store, conversationKey) !== context.attachment) return;
    if (checkpointId && observation?.summary) {
      if (context.officialBackupRef) {
        confirmOfficialBackup(store, conversationKey, context.officialBackupRef, observation.summary);
      }
      if (penro.checkpoint?.id === checkpointId) return;
      penro.checkpoint = { id: checkpointId, pending: true, summaryHash: sha256Hex(observation.summary) };
      sess.penroStateJson = serializePenroRuntime(penro, penro.model);
      store.upsertSessionState(sess);
      return;
    }
    if (penro.model !== activeModel || (penro.state?.provider && penro.state.provider !== context.provider)) return;
    if (observation?.observedCache) penro.observedCache = true;
    if (!meterOnly) {
      if (penro.grant && observation && observation.calls > 1) penro.grant.parallel = true;
      if (penro.grant && observation?.observedCallId) penro.grant.observedCallId = observation.observedCallId;
    }
    const { usage, cacheRead, cacheWrite, reportedTotal, measuredOutput } = observation ?? {};
    // Gemini's prompt total includes its cache reads and writes.
    const usageEvent = usage ? {
      type: "assistant/message",
      data: {
        message: { source: { provider: context.provider, model: activeModel } },
        usage: {
          inputTokens: usage.promptTokens - (cacheRead ?? 0) - (cacheWrite ?? 0),
          outputTokens: measuredOutput ? usage.outputTokens : undefined, totalTokens: reportedTotal,
          cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite,
        },
      },
    } : { type: "assistant/attempt" };
    const state = penro.state ??= {};
    const priorPrompt = state.promptTokens;
    observePrompt(state, usageEvent);
    if (observation && (context.firstStepInstructions !== undefined || context.replacement !== undefined)) {
      store.updateCheckpoint(conversationKey, checkpoint => {
        if (context.replacement === undefined && checkpoint.nativeReplacement) return;
        recordStepUsage(checkpoint, usageEvent.data?.usage, context.firstStepInstructions, context.replacement);
      });
    }
    if (usage && requestFingerprint && usage.promptTokens > 0) {
      penro.bridgeUsageEcho = {
        request: requestFingerprint,
        callIds: observation?.callIds ?? [],
        prompt: usage.promptTokens,
        counted: state.promptTokens !== priorPrompt,
      };
    }
    if (process.env.SPINE_OBSERVE_CUTS === "1") {
      withShadowDirectory(settings.shadowDir, () => observeUsage(penro.cutUsage ??= {}, {
        surface: { contentGeneration: requestFingerprint },
      }, usageEvent));
    }
    if (usage) {
      if (!meterOnly && usageEvent.data) observeProviderUsage(penro, usageEvent.data.usage);
      if (usage.promptTokens > 0) sess.totalTokensEst = usage.promptTokens;
    }
    sess.penroStateJson = serializePenroRuntime(penro, activeModel);
    store.upsertSessionState(sess);
  } catch {
    // Non-fatal usage observation
  }
}

export interface EncodedBody {
  body: Uint8Array;
  encoding?: string;
}

export interface PlanInput extends EncodedBody {
  id: number;
  reqUrl: string;
  settings: LiveCompactSettings;
}

export interface PlanResult {
  originalJsonBytes: number;
  replacement?: Uint8Array;
  headers: Record<string, string>;
  observe: boolean;
  retry: "summary" | "history" | false;
}

export interface SummaryRetry {
  body: Uint8Array;
  afterTokens: number;
  historyCuts?: number;
}

export type LeaseCallback = (session: string, until: number) => void;

export interface GenerationPlanner {
  readonly backend: string;
  prepare(input: PlanInput): Promise<PlanResult>;
  retry(id: number, failure: EncodedBody & { status?: number }): Promise<SummaryRetry | undefined>;
  finish(id: number, response?: EncodedBody): void;
  stats(settings: LiveCompactSettings): Promise<SpineStatsSummary>;
  close(): Promise<void>;
}

interface Pending {
  controller: AbortController;
  context?: GenerationContext;
  retry?: LocalCutOutcome["retrySummary"];
  history?: LocalCutOutcome["retryHistory"];
}

function decode(data: EncodedBody): string {
  const { buffer, byteOffset, byteLength } = data.body;
  return decodeCompressedBuffer(Buffer.from(buffer, byteOffset, byteLength), data.encoding).toString("utf8");
}

// The store, the summary retry closure and pending observations all belong
// to one planner. HTTP sockets and authentication headers never enter it.
export async function openGenerationPlanner(
  initialSettings: LiveCompactSettings, instance: string, onLease?: LeaseCallback,
  onRelease?: (session: string) => void,
): Promise<GenerationPlanner> {
  const store = await openSpineStore(initialSettings.shadowDir, initialSettings.shadowMaxBytes);
  const leaseOwner = { pid: process.pid, instance };
  const pending = new Map<number, Pending>();
  const observations = new Map<string, number>();
  const leases = new Map<string, number>();
  const diagnosticSessions = new Set<string>();
  let lastSweep = Date.now();
  function rememberLease(session: string, until: number) {
    const now = Date.now();
    if (now - lastSweep > 60_000) {
      for (const [key, expiry] of leases) if (expiry <= now) leases.delete(key);
      lastSweep = now;
    }
    leases.set(session, until);
    try {
      onLease?.(session, until);
    } catch {
      // The owner may already be closing. Local cleanup and the TTL still apply.
    }
  }
  function settleObservation(id: number, context: GenerationContext, usage?: ReturnType<typeof inspectGeneration>) {
    const key = (context.checkpointId ? "checkpoint:" : "generation:") + context.conversationKey;
    if (observations.get(key) !== id) return;
    observations.delete(key);
    recordObservation(store, context, usage);
  }

  function finish(id: number, response?: EncodedBody) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    entry.controller.abort();
    const context = entry.context;
    if (!context) return;
    let observation;
    if (response) {
      try {
        observation = inspectGeneration(decode(response), Boolean(context.checkpointId));
        // Concurrent uploads are billed independently. Only the latest one
        // can update the DSH calibration anchor below.
        if (observation.usage && observation.measuredPrompt && (!context.checkpointId || observation.summary)) {
          context.savings.settle({
            promptTokens: observation.usage.promptTokens,
            cacheRead: observation.cacheRead, cacheWrite: observation.cacheWrite,
          });
        }
      } catch {
        // A malformed response or unavailable accounting store is non-fatal.
      }
    }
    settleObservation(id, context, observation);
  }

  return {
    backend: store.backend,
    async prepare(input) {
      const { id, settings, reqUrl } = input;
      const entry: Pending = { controller: new AbortController() };
      pending.set(id, entry);
      const parsed = JSON.parse(decode(input)) as DualProtocolGeminiPayload;
      const originalJsonBytes = Buffer.byteLength(JSON.stringify(parsed));
      const savings = new RequestSavings(store, Date.now());
      const outcome = await applyGeminiLocalCuts(
        parsed, settings, store, reqUrl, savings.at, rememberLease, leaseOwner, "bridge", entry.controller.signal, savings,
      );
      entry.controller.signal.throwIfAborted();
      if (!outcome.thunderMode && outcome.requestFingerprint) diagnosticSessions.add(outcome.conversationKey);
      if (settings.maxOverflowRetries !== 0) {
        entry.retry = outcome.retrySummary;
        entry.history = outcome.retryHistory;
      }
      if (outcome.checkpointId || (!outcome.thunderMode && outcome.requestFingerprint)) {
        const key = (outcome.checkpointId ? "checkpoint:" : "generation:") + outcome.conversationKey;
        const previous = observations.get(key);
        // Only the latest attempt owns the usage sample. An older in-flight
        // summary can still need its own overflow retry.
        if (previous !== undefined) {
          const prior = pending.get(previous);
          if (prior?.context) settleObservation(previous, prior.context);
        }
        observations.set(key, id);
        savings.measure(outcome.beforeTokens, outcome.afterTokens, !!outcome.checkpointId);
        const binding = store.updateCheckpoint(outcome.conversationKey, state => ({
          attachment: state.l3?.attachment,
          replacement: state.afterCompact?.state === "pending" ? state.nativeReplacement?.count : undefined,
        }));
        entry.context = {
          savings, ...binding,
          firstStepInstructions: outcome.firstStepInstructions,
          provider: requestProvider(parsed, reqUrl),
          conversationKey: outcome.conversationKey,
          activeModel: outcome.activeModel,
          requestFingerprint: outcome.requestFingerprint,
          checkpointId: outcome.checkpointId,
          officialBackupRef: outcome.officialBackupRef,
          meterOnly: outcome.skipReason === "frozen" || outcome.skipReason === "session-disabled",
          settings,
        };
      }
      return {
        originalJsonBytes,
        replacement: outcome.payload !== parsed || outcome.retrySummary
          ? Buffer.from(JSON.stringify(outcome.payload), "utf8") : undefined,
        headers: {
          "x-spine-conversation": outcome.conversationKey,
          "x-spine-model": outcome.activeModel,
          "x-spine-cuts-replayed": String(outcome.replayedCuts),
          "x-spine-cuts-new": String(outcome.newCuts),
          "x-spine-stage-folds": String(outcome.stageFoldsBound),
          "x-spine-fold-notice": outcome.stageFoldNoticeAttached ? "1" : "0",
          "x-spine-tokens-before": String(outcome.beforeTokens),
          "x-spine-tokens-after": String(outcome.afterTokens),
          ...(outcome.thunderMode ? { "x-spine-thunder": outcome.thunderMode } : {}),
          ...(outcome.skipReason ? { "x-spine-skip-reason": outcome.skipReason } : {}),
        },
        observe: !!entry.context,
        retry: entry.retry ? "summary" : entry.history ? "history" : false,
      };
    },
    async retry(id, failure) {
      const entry = pending.get(id);
      if (!entry || (!entry.retry && !entry.history)) return;
      // Only definitive input rejection is safe to submit again. In
      // particular never turn a 429, dropped transport or 5xx into a replay.
      if (entry.history && ![400, 413, 422].includes(failure.status ?? 0)) return;
      const body = JSON.parse(decode(failure));
      const error = body.error ?? body;
      const cancelled = body.interrupted === true || error.interrupted === true ||
        [error.code, error.status, error.name].some(value => /^(?:499|CANCELLED|CANCELED|ABORT_ERR|AbortError)$/i.test(String(value)));
      if (entry.history && (error.status === "RESOURCE_EXHAUSTED" || Number(error.code) === 429)) return;
      const geminiLimit = /input token count\b.{0,80}\bexceeds the maximum number of tokens allowed/i.test(String(error.message ?? ""));
      if (cancelled || (!officialSummaryOverflow(error) && !geminiLimit)) return;
      const history = entry.history;
      const retry = history ?? entry.retry!;
      entry.retry = undefined;
      entry.history = undefined;
      const shorter = retry();
      if (!shorter || shorter.afterTokens >= shorter.beforeTokens) return;
      entry.context?.savings.measure(shorter.beforeTokens, shorter.afterTokens, !history);
      return {
        body: Buffer.from(JSON.stringify(shorter.payload), "utf8"), afterTokens: shorter.afterTokens,
        ...(history && { historyCuts: shorter.newCuts }),
      };
    },
    finish,
    async stats(settings) {
      return store.getStats(settings);
    },
    async close() {
      for (const id of pending.keys()) finish(id);
      for (const [key, expiry] of leases) {
        try {
          store.releaseGatewayLease(key, expiry, instance);
          onRelease?.(key);
        } catch {
          // If storage is unavailable the existing TTL still bounds the lease.
        }
      }
      for (const key of diagnosticSessions) {
        try {
          detachL3Diagnostics(store, key, instance);
        } catch {
          // The next Bridge resets counters when taking ownership.
        }
      }
      store.close();
    },
  };
}
