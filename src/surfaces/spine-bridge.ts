import fs from "node:fs";
import http from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { ProxyResolver, describeRoute, isLocalHost, safeOrigin, upstreamBase, type OutboundRoute } from "../bridge/proxy.js";
import { BridgeTransport } from "../bridge/transport.js";
import { readStartupState } from "../bridge/startup-state.js";
import { bridgeBundleDigest, BRIDGE_DRAIN_MS, listenerRecord, publishListenerRecord, removeListenerRecord } from "../bridge/lifecycle.js";
import net from "node:net";
import path from "node:path";
import { TLSSocket } from "node:tls";
import { URL } from "node:url";
import zlib from "node:zlib";
import { DEFAULT_CODE_ASSIST, ensureSecureSpineDir, loadSettings } from "../config/settings.js";
import { applyGeminiLocalCuts, type LocalCutOutcome } from "../cutter/gemini-planner.js";
import { officialSummaryOverflow } from "dsh:planner";
import { observeUsage } from "../upstream/penro-economics.js";
import { withShadowDirectory } from "../host/dsh-shadow.js";
import { observePrompt, paused } from "../upstream/penro-controls.js";
import { effectiveSessionSettings } from "../host/session-controls.js";
import { detachL3Diagnostics } from "../host/penro-session.js";
import { confirmOfficialBackup } from "../host/official-backup.js";
import { requestProvider } from "../host/request-meter.js";
import {
  hydratePenroRuntime,
  observeProviderUsage,
  serializePenroRuntime,
} from "../economics/penro-estimators.js";
import { ENGINE_VERSION, openSpineStore, type ISpineStore } from "../storage/shadow-db.js";
import type { DualProtocolGeminiPayload, LiveCompactSettings } from "../types.js";

export interface BridgeServerOptions {
  port?: number;
  /** Private worker channel. The AGY owner holds the public loopback port. */
  socketPath?: string;
  /** Identifies the immutable worker image, even if a newer file is already on disk. */
  bundleDigest?: string;
  /** Hosted workers take lifecycle commands from their owner. */
  hosted?: boolean | "startup";
  host?: string;
  codeAssistUpstream?: string;
  geminiApiUpstream?: string;
  idleExitMinutes?: number;
  /** A scoped Bridge belongs to one AGY launch. */
  scoped?: boolean;
  instance?: string;
  onLease?: (key: string, until: number) => void;
}

export interface SpineBridgeServer extends http.Server {
  instance: string;
  closeAll(graceMs?: number): Promise<void>;
}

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
    // A prompt alone is useful for pressure, but cannot prove a zero-cost completion.
    measuredOutput: hasOutput || (prompt !== undefined && reportedTotal !== undefined),
    calls,
    callIds: [...ids],
    observedCallId: calls === 1 ? ids.values().next().value : undefined,
    interrupted,
    observedCache: (cacheRead ?? 0) > 0 || (cacheWrite ?? 0) > 0,
    cacheRead, cacheWrite, reportedTotal,
    summary: checkpoint && !calls ? /<summary>([\s\S]*?)<\/summary>/.exec(summary.join(""))?.[1]?.trim() : undefined,
  };
}

interface GenerationContext {
  provider: string;
  conversationKey: string;
  activeModel: string;
  settings: LiveCompactSettings;
  requestFingerprint?: string;
  checkpointId?: string;
  officialBackupRef?: string;
  meterOnly?: boolean;
  observation?: ReturnType<typeof inspectGeneration>;
}

function recordObservation(
  store: ISpineStore,
  context: GenerationContext,
  observation?: ReturnType<typeof inspectGeneration>,
): void {
  const { conversationKey, activeModel, requestFingerprint, checkpointId } = context;
  if (observation?.interrupted) observation = undefined;
  if (checkpointId && !observation?.summary) return;
  if (!checkpointId && !observation?.usage && !observation?.calls && !observation?.observedCache &&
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
    if (penro.wireFingerprint !== requestFingerprint) return;
    if (checkpointId) {
      if (context.officialBackupRef && observation?.summary) {
        confirmOfficialBackup(store, conversationKey, context.officialBackupRef, observation.summary);
      }
      if (penro.checkpoint?.id === checkpointId) return;
      penro.checkpoint = { id: checkpointId, pending: true };
      sess.penroStateJson = serializePenroRuntime(penro, penro.model);
      store.upsertSessionState(sess);
      return;
    }
    if (penro.model !== activeModel) return;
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
      if (!meterOnly) observeProviderUsage(penro, usage.promptTokens, usage.outputTokens);
      if (usage.promptTokens > 0) sess.totalTokensEst = usage.promptTokens;
    }
    sess.penroStateJson = serializePenroRuntime(penro, activeModel);
    store.upsertSessionState(sess);
  } catch {
    // Non-fatal usage observation
  }
}

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function isCodeAssistRoute(reqUrl: string): boolean {
  return reqUrl.startsWith("/v1internal") || reqUrl.includes("v1internal:");
}

function isGenerateModelCall(method: string | undefined, reqUrl: string): boolean {
  if (method !== "POST") return false;
  return /:(?:generateContent|streamGenerateContent)$/.test(reqUrl.split("?", 1)[0]!);
}

const MAX_USAGE_TAP_BYTES = 4 * 1024 * 1024;

// Inspect only terminal error responses for unshortened native summaries.
// Never retry a partially delivered stream or a request rejected for another reason.
function inspectSummaryError(
  upstream: http.IncomingMessage,
  response: http.ServerResponse,
  headers: http.OutgoingHttpHeaders,
  retry: () => boolean,
) {
  const chunks: Buffer[] = [];
  let size = 0;
  const status = upstream.statusCode ?? 400;
  upstream.on("data", (part: Buffer) => {
    size += part.length;
    if (size > MAX_USAGE_TAP_BYTES) {
      if (!response.headersSent) {
        response.writeHead(status, headers);
        for (const chunk of chunks) response.write(chunk);
      }
      response.write(part);
    } else {
      chunks.push(part);
    }
  });
  upstream.once("error", () => response.destroy());
  upstream.on("end", () => {
    if (response.destroyed || response.writableEnded) return;
    if (!upstream.complete) return response.destroy();
    if (response.headersSent) return response.end();
    const raw = Buffer.concat(chunks);
    try {
      const body = JSON.parse(decodeCompressedBuffer(raw, upstream.headers["content-encoding"]).toString("utf8"));
      const error = body.error ?? body;
      const cancelled = body.interrupted === true || error.interrupted === true ||
        [error.code, error.status, error.name].some(value => /^(?:499|CANCELLED|CANCELED|ABORT_ERR|AbortError)$/i.test(String(value)));
      if (!cancelled && officialSummaryOverflow(error) && retry()) return;
    } catch {
      // Preserve the upstream response if decoding or local preparation fails.
    }
    response.writeHead(status, headers);
    response.end(raw);
  });
}

function failRequest(res: http.ServerResponse, code: string) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: "Bridge could not reach the configured upstream", code }));
}

/**
 * Dual-Protocol Local Loopback Bridge (`127.0.0.1:18765`):
 * 1. Google Subscription (`Code Assist v1internal`):
 *    - Intercepts ONLY `POST /v1internal:streamGenerateContent` & `/v1internal:generateContent` (`payload.request.contents`)
 *      to apply `dsh-live-compact` `localCut` + `stageFold` replacement + ephemeral `<live_compact_notice>`,
 *      and passively taps response `usageMetadata` with zero streaming buffering delay.
 *    - Passes through control-plane bodies and preserves origin authorization.
 *    - Only the direct built-in origin can switch to its fallback before HTTP submission.
 * 2. Standard Gemini API (`GOOGLE_GEMINI_BASE_URL` `/v1beta/models/*`):
 *    - Intercepts `POST *:streamGenerateContent` & `*:generateContent` (`payload.contents`).
 */
export async function startSpineBridge(opts: BridgeServerOptions = {}): Promise<SpineBridgeServer> {
  const workerStartedAt = new Date().toISOString();
  const owner = opts.hosted === "startup" ? "startup" : opts.hosted ? (opts.scoped ? "client" : "mcp") : "daemon";
  const initialSettings = loadSettings(process.env, true);
  const port = opts.port ?? initialSettings.gatewayPort;
  const host = opts.host === "localhost" ? "127.0.0.1" : opts.host ?? "127.0.0.1";
  if (!(net.isIPv4(host) && isLocalHost(host) && host !== "0.0.0.0") && host !== "::1") {
    throw Error("Bridge requires a loopback listen address");
  }
  const store = await openSpineStore(initialSettings.shadowDir, initialSettings.shadowMaxBytes);

  ensureSecureSpineDir(initialSettings.shadowDir);
  const pidFile = listenerRecord(initialSettings.shadowDir, opts.scoped ? port : undefined);

  const instance = opts.instance ?? randomUUID();
  function allowRewrite() {
    if (owner !== "startup") return true;
    // An already running AGY may still address our socket after switch-off.
    // Forward those requests unchanged until that language service exits.
    try {
      const state = readStartupState(initialSettings.shadowDir);
      return state?.id === instance && state.phase === "on";
    } catch {
      return false;
    }
  }
  const leaseOwner = { pid: process.pid, instance };
  // A pre-upgrade owner may load new worker bytes after a crash. Only
  // digest-aware owners publish the listener record and can replace workers.
  const privateWorker = !!opts.socketPath && !!opts.hosted && !!opts.bundleDigest;
  const bundleDigest = opts.bundleDigest ?? (port !== 0 ? bridgeBundleDigest() : undefined);
  const transport = new BridgeTransport();
  const resolver = new ProxyResolver();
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
      opts.onLease?.(session, until);
    } catch {
      // The owner may already be closing. Local cleanup and the TTL still apply.
    }
  }
  let lastRoute: string | undefined;
  let listenPort = port;

  function currentSettings() {
    const cur = loadSettings(process.env, true);
    cur.codeAssistUpstream = upstreamBase(opts.codeAssistUpstream ?? cur.codeAssistUpstream);
    cur.geminiApiUpstream = upstreamBase(opts.geminiApiUpstream ?? cur.geminiApiUpstream);
    return cur;
  }

  let lastActivityMs = Date.now();
  let activeRequests = 0;
  let receivedRequests = 0;
  let receivedGenerations = 0;
  let generationRequests = 0;
  let successfulGenerations = 0;
  let shortenedGenerations = 0;
  const activeObservations = new Map<string, GenerationContext>();
  let shuttingDown = false;
  let idleTimer: NodeJS.Timeout | undefined;
  if (opts.idleExitMinutes && opts.idleExitMinutes > 0) {
    const maxIdleMs = opts.idleExitMinutes * 60_000;
    idleTimer = setInterval(() => {
      if (!activeRequests && Date.now() - lastActivityMs > maxIdleMs) {
        shutdownCleanly();
      }
    }, 30_000);
    idleTimer.unref();
  }

  const forwardUpstream = (params: {
    target: URL;
    route: OutboundRoute;
    slot: string;
    fallback?: URL;
    req: http.IncomingMessage;
    res: http.ServerResponse;
    forwardBody: Buffer;
    bodyWasRewritten: boolean;
    generation: boolean;
    originalJsonBytes?: number;
    extraRespHeaders: Record<string, string>;
    usageTapContext?: GenerationContext;
    retrySummary?: LocalCutOutcome["retrySummary"];
  }) => {
    const {
      target: targetUrl,
      route,
      req,
      res,
      forwardBody,
      bodyWasRewritten,
      extraRespHeaders,
      usageTapContext,
    } = params;
    if (res.destroyed || res.writableEnded) return;
    const outHeaders: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (["host", "content-length", "connection", "transfer-encoding", "proxy-authorization",
           "proxy-connection", "proxy-authenticate", "keep-alive", "upgrade", "trailer", "te"].includes(lk)) {
        continue;
      }
      if (bodyWasRewritten && lk === "content-encoding") {
        // Re-serialized as plain UTF-8 JSON; note `accept-encoding` is ALWAYS preserved untouched!
        continue;
      }
      if (v !== undefined) outHeaders[k] = v;
    }
    outHeaders["host"] = targetUrl.host;
    outHeaders["content-length"] = Buffer.byteLength(forwardBody);

    let tcpConnected = false;
    let sent = false;
    const upstreamReq = transport.request(
      params.slot, targetUrl, route, req.method ?? "GET", outHeaders,
      (upstreamRes) => {
        upstreamRes.once("error", () => res.destroy());
        if (res.destroyed) {
          upstreamRes.destroy();
          return;
        }
        const respHeaders: http.OutgoingHttpHeaders = {
          ...upstreamRes.headers,
          ...extraRespHeaders,
        };
        const retry = params.retrySummary;
        const status = upstreamRes.statusCode ?? 200;
        const stream = upstreamRes.headers["content-type"]?.toLowerCase().includes("text/event-stream");
        if (retry && !stream && status >= 400 && status < 600 && status !== 499) {
          inspectSummaryError(upstreamRes, res, respHeaders, () => {
            const shorter = retry();
            if (shorter.afterTokens >= shorter.beforeTokens) return false;
            forwardUpstream({
              ...params, retrySummary: undefined,
              forwardBody: Buffer.from(JSON.stringify(shorter.payload)),
              extraRespHeaders: {
                ...extraRespHeaders, "x-spine-skip-reason": "native-summary-overflow-retry",
                "x-spine-tokens-after": String(shorter.afterTokens),
              },
            });
            return true;
          });
          return;
        }
        if (stream) {
          respHeaders["x-accel-buffering"] = "no";
          respHeaders["cache-control"] = "no-cache, no-transform";
        }
        const success = status >= 200 && status < 300;
        if (params.generation && success) {
          res.once("finish", () => {
            if (!sent || !upstreamRes.complete) return;
            successfulGenerations++;
            if (bodyWasRewritten && params.originalJsonBytes !== undefined &&
                forwardBody.length < params.originalJsonBytes) {
              shortenedGenerations++;
            }
          });
        }
        res.writeHead(status, respHeaders);
        res.socket?.setNoDelay(true);

        // Zero-latency passive `usageMetadata` side tap: never delays `upstreamRes.pipe(res)`!
        if (usageTapContext && success) {
          const tapChunks: Buffer[] = [];
          let tapBytes = 0;
          let tapOverflow = false;
          upstreamRes.on("data", (chunk: Buffer) => {
            if (tapOverflow) return;
            if (tapBytes + chunk.length > MAX_USAGE_TAP_BYTES) {
              tapOverflow = true;
              tapChunks.length = 0;
              return;
            }
            tapChunks.push(chunk);
            tapBytes += chunk.length;
          });
          upstreamRes.on("end", () => {
            if (tapOverflow || !upstreamRes.complete || tapChunks.length === 0) return;
            try {
              const rawResp = Buffer.concat(tapChunks);
              const enc =
                typeof upstreamRes.headers["content-encoding"] === "string"
                  ? upstreamRes.headers["content-encoding"]
                  : undefined;
              const decoded = decodeCompressedBuffer(rawResp, enc).toString("utf8");
              const observation = inspectGeneration(decoded, Boolean(usageTapContext.checkpointId));
              usageTapContext.observation = observation;
            } catch {
              // Ignore truncated or malformed stream tap
            }
          });
        }

        upstreamRes.pipe(res);
      }
    );

    // Count each flushed upload, including a summary retry, but not a failed dial.
    if (params.generation) {
      upstreamReq.once("finish", () => {
        sent = true;
        generationRequests++;
      });
    }
    // Keep the entire HTTP request out of the TLS write queue until the
    // fresh direct connection is secure. Clearing this state commits the route.
    let preparing: TLSSocket | undefined;
    let deadline: NodeJS.Timeout | undefined;
    const connected = () => { tcpConnected = true; };
    function clearPreparation() {
      clearTimeout(deadline);
      upstreamReq.off("socket", prepare);
      preparing?.off("connect", connected);
      preparing?.off("secureConnect", submit);
      preparing = undefined;
    }
    function submit() {
      if (upstreamReq.destroyed) return;
      clearPreparation();
      if (res.destroyed || res.writableEnded) {
        upstreamReq.destroy();
        return;
      }
      if (forwardBody.length > 0) upstreamReq.write(forwardBody);
      upstreamReq.end();
    }
    function prepare(socket: net.Socket) {
      if (upstreamReq.reusedSocket || !socket.connecting || !(socket instanceof TLSSocket)) {
        submit();
        return;
      }
      preparing = socket;
      socket.once("connect", connected);
      socket.once("secureConnect", submit);
      deadline = setTimeout(() => {
        upstreamReq.destroy(Object.assign(Error("Official upstream connection timed out"), { code: "ETIMEDOUT" }));
      }, 4000);
    }
    const cancel = () => {
      clearPreparation();
      if (!res.writableEnded) upstreamReq.destroy();
    };
    res.once("close", cancel);
    upstreamReq.once("close", () => {
      clearPreparation();
      res.off("close", cancel);
    });
    let failed = false;
    upstreamReq.on("error", (err: NodeJS.ErrnoException) => {
      if (failed) return;
      failed = true;
      const unsent = preparing !== undefined && !upstreamReq.headersSent;
      clearPreparation();
      if (res.destroyed || res.writableEnded) return;
      const dialFailed = !tcpConnected &&
        ["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH"].includes(err.code ?? "");
      if (params.fallback && unsent && !res.headersSent &&
          (dialFailed || err.code === "ECONNRESET" || err.code === "ETIMEDOUT")) {
        res.off("close", cancel);
        forwardUpstream({ ...params, target: params.fallback, fallback: undefined, slot: "official-fallback" });
        return;
      }
      const code = /^[A-Z][A-Z0-9_]{1,60}$/.test(err.code ?? "") ? err.code! : "UPSTREAM_ERROR";
      failRequest(res, code);
    });

    // Expect headers can cause Node to send headers during construction.
    if (params.fallback && targetUrl.protocol === "https:" && !route.proxy && !upstreamReq.headersSent) {
      upstreamReq.once("socket", prepare);
    } else submit();
  };

  const server = http.createServer((req, res) => {
    if (shuttingDown) {
      res.writeHead(503, { connection: "close" }).end();
      return;
    }
    const reqUrl = req.url || "/";

    if (req.method === "GET" && reqUrl === "/healthz") {
      let cur: LiveCompactSettings;
      try {
        cur = currentSettings();
      } catch {
        // Keep the management channel usable so a broken setting can be
        // diagnosed and the daemon can still be stopped by its owner.
        cur = initialSettings;
        lastRoute = "blocked: invalid Bridge settings";
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "agy-live-compact-bridge",
          owner,
          instance,
          workerStartedAt,
          bundleDigest,
          ...(privateWorker && { liveUpgrade: true }),
          activeRequests,
          receivedRequests,
          receivedGenerations,
          generationRequests,
          successfulGenerations,
          shortenedGenerations,
          idleMs: activeRequests ? 0 : Math.max(0, Date.now() - lastActivityMs),
          proxyRoute: lastRoute ?? (cur.upstreamProxy === "auto" ? "auto (idle)" : "configured (idle)"),
          version: ENGINE_VERSION,
          pid: process.pid,
          backend: store.backend,
          mode: cur.mode,
          layers: {
            localCut: cur.localCut,
            ingressOffload: cur.ingressOffload,
            stageFold: cur.stageFold,
            midTurnCut: cur.midTurnCut,
          },
          codeAssistUpstream: safeOrigin(cur.codeAssistUpstream),
          upstreamDigest: createHash("sha256").update(cur.codeAssistUpstream).digest("hex"),
          geminiApiUpstream: safeOrigin(cur.geminiApiUpstream),
        })
      );
      return;
    }

    if (req.method === "GET" && reqUrl === "/stats") {
      const cur = loadSettings();
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(store.getStats(cur), null, 2));
      return;
    }

    if (reqUrl === "/__shutdown") {
      if (opts.hosted) {
        res.writeHead(404).end();
        return;
      }
      if (opts.scoped || req.method !== "POST" || !isLoopbackAddress(req.socket.remoteAddress) ||
          req.headers["x-spine-instance"] !== instance) {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, stoppingPid: process.pid }));
      shutdownCleanly();
      return;
    }

    if (!reqUrl.startsWith("/") || reqUrl.startsWith("//") || req.method === "CONNECT") {
      res.writeHead(400).end();
      return;
    }
    // Count each arrival once, even if the client disconnects or the upstream fails.
    const generation = isGenerateModelCall(req.method, reqUrl);
    const maintenance = generation ? new AbortController() : undefined;
    receivedRequests++;
    if (generation) receivedGenerations++;
    activeRequests++;
    res.once("close", () => {
      if (!res.writableFinished) maintenance?.abort();
      activeRequests--;
      lastActivityMs = Date.now();
      if (shuttingDown) server.closeIdleConnections();
    });
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("error", (err) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    });

    req.on("end", async () => {
      if (res.destroyed) return;
      const rawBody = Buffer.concat(chunks);
      const codeAssist = isCodeAssistRoute(reqUrl);
      let curSettings: LiveCompactSettings;
      let target: URL;
      let route: OutboundRoute;
      try {
        curSettings = currentSettings();
        const base = codeAssist ? curSettings.codeAssistUpstream : curSettings.geminiApiUpstream;
        target = new URL(base + reqUrl);
        route = await resolver.select(target, curSettings, listenPort);
        lastRoute = describeRoute(route);
      } catch {
        lastRoute = "blocked: invalid proxy or upstream configuration";
        failRequest(res, "INVALID_BRIDGE_ROUTE");
        return;
      }
      if (res.destroyed || cleanupDone) return;
      let forwardBody = rawBody;
      let bodyWasRewritten = false;
      let extraRespHeaders: Record<string, string> = {};
      let usageTapContext: GenerationContext | undefined;
      let retrySummary: LocalCutOutcome["retrySummary"];

      let originalJsonBytes: number | undefined;
      if (generation && rawBody.length > 0 && allowRewrite()) {
        try {
          const decodedBuf = decodeCompressedBuffer(
            rawBody,
            typeof req.headers["content-encoding"] === "string" ? req.headers["content-encoding"] : undefined
          );
          const parsed = JSON.parse(decodedBuf.toString("utf8")) as DualProtocolGeminiPayload;
          // Compare equivalent UTF-8 JSON encodings across compression and whitespace.
          originalJsonBytes = Buffer.byteLength(JSON.stringify(parsed));
          const outcome = await applyGeminiLocalCuts(
            parsed, curSettings, store, reqUrl, Date.now(), rememberLease, leaseOwner, "bridge", maintenance?.signal,
          );
          if (!outcome.thunderMode && outcome.requestFingerprint) diagnosticSessions.add(outcome.conversationKey);
          if (outcome.payload !== parsed || outcome.retrySummary) {
            forwardBody = Buffer.from(JSON.stringify(outcome.payload), "utf8");
            retrySummary = curSettings.maxOverflowRetries === 0 ? undefined : outcome.retrySummary;
            bodyWasRewritten = true;
          }
          if (outcome.checkpointId || (!outcome.thunderMode && outcome.requestFingerprint)) {
            usageTapContext = {
              provider: requestProvider(parsed, reqUrl),
              conversationKey: outcome.conversationKey,
              activeModel: outcome.activeModel,
              requestFingerprint: outcome.requestFingerprint,
              checkpointId: outcome.checkpointId,
              officialBackupRef: outcome.officialBackupRef,
              meterOnly: outcome.skipReason === "frozen" || outcome.skipReason === "session-disabled",
              settings: curSettings,
            };
          }
          extraRespHeaders = {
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
          };
        } catch {
          forwardBody = rawBody;
          bodyWasRewritten = false;
        }
      }

      if (res.destroyed || cleanupDone) return;
      // A retry can have the same wire fingerprint. Only the current request
      // owns its anchor, and a failed attempt consumes any pending cut sample.
      if (usageTapContext) {
        const context = usageTapContext;
        const key = (context.checkpointId ? "checkpoint:" : "generation:") + context.conversationKey;
        const previous = activeObservations.get(key);
        if (previous) recordObservation(store, previous);
        activeObservations.set(key, context);
        const settle = () => {
          if (activeObservations.get(key) !== context) return;
          activeObservations.delete(key);
          recordObservation(store, context, res.writableFinished ? context.observation : undefined);
        };
        res.once("finish", settle);
        res.once("close", settle);
      }
      const fallback = codeAssist && curSettings.codeAssistUpstream === DEFAULT_CODE_ASSIST &&
        route.source === "direct" ? new URL(curSettings.codeAssistFallbackUpstream + reqUrl) : undefined;
      try {
        forwardUpstream({
          target, route, slot: codeAssist ? "code-assist" : "gemini", fallback,
          req, res, forwardBody, bodyWasRewritten, generation, originalJsonBytes,
          extraRespHeaders, usageTapContext, retrySummary,
        });
      } catch {
        failRequest(res, "INVALID_BRIDGE_ROUTE");
      }
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      const ready = () => {
        server.off("error", reject);
        resolve();
      };
      if (opts.socketPath && opts.hosted) server.listen(opts.socketPath, ready);
      else server.listen(port, host, ready);
    });
    const address = server.address();
    if (address && typeof address !== "string") listenPort = address.port;
    if (!privateWorker && port !== 0 && (!opts.scoped || opts.hosted)) {
      publishListenerRecord(pidFile, listenPort, host, instance, workerStartedAt);
    }
  } catch (error) {
    if (idleTimer) clearInterval(idleTimer);
    if (server.listening) server.close();
    transport.close();
    store.close();
    throw error;
  }

  const sockets = new Set<net.Socket>();
  server.on("connection", (socket: net.Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  let cleanupDone = false;
  const releaseResources = () => {
    if (cleanupDone) return;
    cleanupDone = true;
    process.off("SIGINT", shutdownCleanly);
    process.off("SIGTERM", shutdownCleanly);
    if (idleTimer) clearInterval(idleTimer);
    transport.close();
    if (!privateWorker && !shuttingDown && port !== 0) removeListenerRecord(pidFile, instance);
    for (const [key, expiry] of leases) {
      try {
        store.releaseGatewayLease(key, expiry, instance);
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
  };

  const bridgeServer = server as SpineBridgeServer;
  bridgeServer.instance = instance;
  let closing: Promise<void> | undefined;
  bridgeServer.closeAll = (graceMs = 0) => {
    if (closing) return closing;
    shuttingDown = true;
    // Retire our record while the port is still exclusively held. A successor
    // may publish its own record while an accepted stream is draining.
    if (!privateWorker && port !== 0) removeListenerRecord(pidFile, instance);
    if (idleTimer) clearInterval(idleTimer);
    // Stop accepting new work first. Keep the transport, leases and usage
    // tap alive until the last accepted response finishes or time runs out.
    closing = new Promise<void>(resolve => {
      const abortRemaining = () => {
        for (const socket of sockets) socket.destroy();
      };
      const timer = graceMs > 0 ? setTimeout(abortRemaining, graceMs) : undefined;
      server.close(() => {
        clearTimeout(timer);
        releaseResources();
        resolve();
      });
      if (!timer) abortRemaining();
    });
    return closing;
  };

  function shutdownCleanly() {
    if (shuttingDown) return;
    void bridgeServer.closeAll(BRIDGE_DRAIN_MS).then(() => process.exit(0));
  }

  if (!opts.scoped && !opts.hosted) {
    process.on("SIGINT", shutdownCleanly);
    process.on("SIGTERM", shutdownCleanly);
  }
  server.once("close", releaseResources);

  return bridgeServer;
}
