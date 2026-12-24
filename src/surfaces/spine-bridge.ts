import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { URL } from "node:url";
import zlib from "node:zlib";
import { ensureSecureSpineDir, loadSettings } from "../config/settings.js";
import { applyGeminiLocalCuts, type LocalCutOutcome } from "../cutter/gemini-planner.js";
import { officialSummaryOverflow } from "dsh:planner";
import { observeUsage } from "../upstream/penro-economics.js";
import {
  hydratePenroRuntime,
  observeProviderUsage,
  serializePenroRuntime,
} from "../economics/penro-estimators.js";
import { ENGINE_VERSION, openSpineStore, type ISpineStore } from "../storage/shadow-db.js";
import type { DualProtocolGeminiPayload, LiveCompactSettings } from "../types.js";

export interface BridgeServerOptions {
  port?: number;
  host?: string;
  codeAssistUpstream?: string;
  geminiApiUpstream?: string;
  idleExitMinutes?: number;
}

export interface SpineBridgeServer extends http.Server {
  closeAll(): Promise<void>;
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
  let observedCache = false;
  let cacheRead: number | undefined;
  let cacheWrite: number | undefined;
  let reportedTotal: number | undefined;
  const summary: string[] = [];
  let latestPrompt = 0;
  let latestOutput = 0;
  let found = false;
  let calls = 0;
  const ids = new Set<string>();

  const inspectUsageObj = (u: Record<string, unknown> | undefined) => {
    if (!u || typeof u !== "object") return;
    const read = u.cachedContentTokenCount ?? u.cacheReadTokens;
    if (typeof read === "number") cacheRead = read;
    if (typeof u.cacheWriteTokens === "number") cacheWrite = u.cacheWriteTokens;
    if (typeof u.totalTokenCount === "number") reportedTotal = u.totalTokenCount;
    if ([u.cachedContentTokenCount, u.cacheReadTokens, u.cacheWriteTokens].some(n => typeof n === "number" &&
        Number.isSafeInteger(n) && n > 0)) observedCache = true;
    const prompt = Number(u.promptTokenCount ?? 0);
    const cand = Number(u.candidatesTokenCount ?? 0);
    const thoughts = Number(u.thoughtsTokenCount ?? 0);
    const toolUsePrompt = Number(u.toolUsePromptTokenCount ?? 0);
    const total = Number(u.totalTokenCount ?? 0);

    const explicitOut =
      (Number.isFinite(cand) && cand > 0 ? cand : 0) +
      (Number.isFinite(thoughts) && thoughts > 0 ? thoughts : 0);
    const input = prompt + (Number.isFinite(toolUsePrompt) && toolUsePrompt > 0 ? toolUsePrompt : 0);
    const effectivePrompt = input > 0 ? input : total - explicitOut;
    const derivedOut =
      explicitOut > 0
        ? explicitOut
        : Number.isFinite(total) && Number.isFinite(effectivePrompt) && total > effectivePrompt
          ? total - effectivePrompt
          : 0;

    if (Number.isFinite(effectivePrompt) && effectivePrompt > 0) {
      latestPrompt = Math.round(effectivePrompt);
      found = true;
    }
    if (Number.isFinite(derivedOut) && derivedOut > 0) {
      latestOutput = Math.round(derivedOut);
      found = true;
    }
  };

  const inspectEnvelope = (obj: unknown) => {
    if (!obj || typeof obj !== "object") return;
    const rec = obj as Record<string, unknown>;
    const body = (rec.response ?? rec) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean; functionCall?: { id?: string } }> } }> };
    const parts = body.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (checkpoint && !part?.thought && typeof part?.text === "string") summary.push(part.text);
        const call = part?.functionCall;
        if (!call || (call.id && ids.has(call.id))) continue;
        if (call.id) ids.add(call.id);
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

  for (const line of parsedBody ? [] : trimmed.split(/\r?\n/)) {
    if (!checkpoint && !line.includes("usageMetadata") && !line.includes("functionCall")) continue;
    const payloadStr = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
    if (!payloadStr || payloadStr === "[DONE]") continue;
    try {
      inspectEnvelope(JSON.parse(payloadStr));
    } catch {
      // Ignore partial line
    }
  }

  return {
    usage: found ? { promptTokens: latestPrompt, outputTokens: latestOutput } : null,
    calls,
    observedCache,
    cacheRead, cacheWrite, reportedTotal,
    hasSummary: checkpoint && /<summary>\s*\S[\s\S]*?<\/summary>/.test(summary.join("")),
  };
}

interface GenerationContext {
  provider: string;
  conversationKey: string;
  activeModel: string;
  settings: LiveCompactSettings;
  requestFingerprint?: string;
  checkpointId?: string;
}

function recordObservation(
  store: ISpineStore,
  context: GenerationContext,
  observation: ReturnType<typeof inspectGeneration>,
): void {
  const { conversationKey, activeModel, settings, requestFingerprint, checkpointId } = context;
  try {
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
      if (!observation.hasSummary || penro.checkpoint?.id === checkpointId) return;
      penro.checkpoint = { id: checkpointId, pending: true };
      sess.penroStateJson = serializePenroRuntime(penro, penro.model);
      store.upsertSessionState(sess);
      return;
    }
    if (penro.model !== activeModel) return;
    if (observation.observedCache) penro.observedCache = true;
    if (penro.grant && observation.calls > 1) penro.grant.parallel = true;
    const { usage } = observation;
    if (process.env.SPINE_OBSERVE_CUTS === "1") {
      const { cacheRead, cacheWrite, reportedTotal } = observation;
      // Gemini promptTokenCount already includes cached prompt tokens.
      const usageEvent = usage ? {
        type: "assistant/message",
        data: {
          message: { source: { provider: context.provider, model: activeModel } },
          usage: {
            inputTokens: usage.promptTokens - (cacheRead ?? 0) - (cacheWrite ?? 0),
            outputTokens: usage.outputTokens, totalTokens: reportedTotal,
            cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite,
          },
        },
      } : { type: "assistant/attempt" };
      observeUsage(penro.cutUsage ??= {}, {
        shadowDir: settings.shadowDir, surface: { contentGeneration: requestFingerprint },
      }, usageEvent);
    }
    if (usage) {
      observeProviderUsage(penro, usage.promptTokens, usage.outputTokens);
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
  return reqUrl.includes(":generateContent") || reqUrl.includes(":streamGenerateContent");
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
    if (response.destroyed) return;
    if (response.headersSent) return response.end();
    const raw = Buffer.concat(chunks);
    try {
      const body = JSON.parse(decodeCompressedBuffer(raw, upstream.headers["content-encoding"]).toString("utf8"));
      const error = body.error ?? body;
      if (officialSummaryOverflow(error) && retry()) return;
    } catch {
      // Preserve the upstream response if decoding or local preparation fails.
    }
    response.writeHead(status, headers);
    response.end(raw);
  });
}

/**
 * Dual-Protocol Local Loopback Bridge (`127.0.0.1:18765`):
 * 1. Google Subscription (`Code Assist v1internal`):
 *    - Intercepts ONLY `POST /v1internal:streamGenerateContent` & `/v1internal:generateContent` (`payload.request.contents`)
 *      to apply `dsh-live-compact` v1.2.4 `localCut` + `stageFold` replacement + ephemeral `<live_compact_notice>`,
 *      and passively taps response `usageMetadata` with zero streaming buffering delay.
 *    - Passes ALL control-plane endpoints (`loadCodeAssist`, `fetchAvailableModels`, `fetchUserInfo`, `fetchAdminControls`,
 *      `listExperiments`, `recordCodeAssistMetrics`, `recordTrajectoryAnalytics`) 100% untouched with `Accept-Encoding: gzip`
 *      and all OAuth headers preserved verbatim!
 *    - Fails over automatically from `daily-cloudcode-pa.googleapis.com` to `cloudcode-pa.googleapis.com` on DNS/connect errors.
 * 2. Standard Gemini API (`GOOGLE_GEMINI_BASE_URL` `/v1beta/models/*`):
 *    - Intercepts `POST *:streamGenerateContent` & `*:generateContent` (`payload.contents`).
 */
export async function startSpineBridge(opts: BridgeServerOptions = {}): Promise<SpineBridgeServer> {
  const initialSettings = loadSettings();
  const port = opts.port ?? initialSettings.gatewayPort;
  const host = opts.host ?? "127.0.0.1";
  const store = await openSpineStore(initialSettings.shadowDir, initialSettings.shadowMaxBytes);

  ensureSecureSpineDir(initialSettings.shadowDir);
  const pidFile = path.join(initialSettings.shadowDir, "bridge.pid");

  const keepAliveHttpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets: 32,
    timeout: 120_000,
  });
  const keepAliveHttpAgent = new http.Agent({
    keepAlive: true,
    maxSockets: 32,
    timeout: 120_000,
  });

  let lastActivityMs = Date.now();
  let idleTimer: NodeJS.Timeout | undefined;
  if (opts.idleExitMinutes && opts.idleExitMinutes > 0) {
    const maxIdleMs = opts.idleExitMinutes * 60_000;
    idleTimer = setInterval(() => {
      if (Date.now() - lastActivityMs > maxIdleMs) {
        shutdownCleanly();
      }
    }, 30_000);
    idleTimer.unref();
  }

  const forwardUpstream = (params: {
    upstreamBases: string[];
    attemptIdx: number;
    req: http.IncomingMessage;
    res: http.ServerResponse;
    reqUrl: string;
    forwardBody: Buffer;
    bodyWasRewritten: boolean;
    extraRespHeaders: Record<string, string>;
    usageTapContext?: GenerationContext;
    retrySummary?: LocalCutOutcome["retrySummary"];
  }) => {
    const {
      upstreamBases,
      attemptIdx,
      req,
      res,
      reqUrl,
      forwardBody,
      bodyWasRewritten,
      extraRespHeaders,
      usageTapContext,
    } = params;
    const base = upstreamBases[attemptIdx]!;
    const joined = reqUrl.startsWith("/") ? `${base}${reqUrl}` : `${base}/${reqUrl}`;
    const targetUrl = new URL(joined);
    const isHttps = targetUrl.protocol === "https:";
    const transport = isHttps ? https : http;

    const outHeaders: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (lk === "host" || lk === "content-length" || lk === "connection" || lk === "transfer-encoding") {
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

    const upstreamReq = transport.request(
      targetUrl,
      {
        method: req.method,
        headers: outHeaders,
        agent: isHttps ? keepAliveHttpsAgent : undefined,
      },
      (upstreamRes) => {
        const respHeaders: http.OutgoingHttpHeaders = {
          ...upstreamRes.headers,
          ...extraRespHeaders,
        };
        const retry = params.retrySummary;
        if (retry && [400, 413, 422].includes(upstreamRes.statusCode ?? 0)) {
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
        if (String(upstreamRes.headers["content-type"] ?? "").includes("text/event-stream")) {
          respHeaders["x-accel-buffering"] = "no";
          respHeaders["cache-control"] = "no-cache, no-transform";
        }
        res.writeHead(upstreamRes.statusCode ?? 200, respHeaders);
        res.socket?.setNoDelay(true);

        // Zero-latency passive `usageMetadata` side tap: never delays `upstreamRes.pipe(res)`!
        if (usageTapContext && (upstreamRes.statusCode ?? 200) >= 200 && (upstreamRes.statusCode ?? 200) < 300) {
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
            if (tapOverflow || tapChunks.length === 0) return;
            try {
              const rawResp = Buffer.concat(tapChunks);
              const enc =
                typeof upstreamRes.headers["content-encoding"] === "string"
                  ? upstreamRes.headers["content-encoding"]
                  : undefined;
              const decoded = decodeCompressedBuffer(rawResp, enc).toString("utf8");
              const observation = inspectGeneration(decoded, Boolean(usageTapContext.checkpointId));
              if (observation.usage || observation.calls > 1 || observation.hasSummary || observation.observedCache) {
                recordObservation(store, usageTapContext, observation);
              }
            } catch {
              // Ignore truncated or malformed stream tap
            }
          });
        }

        upstreamRes.pipe(res);
      }
    );

    upstreamReq.on("error", (err: NodeJS.ErrnoException) => {
      if (!res.headersSent && attemptIdx + 1 < upstreamBases.length) {
        forwardUpstream({
          ...params,
          attemptIdx: attemptIdx + 1,
        });
        return;
      }
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
      }
      res.end(JSON.stringify({ error: `Bridge upstream connection failed: ${err.message}` }));
    });

    if (forwardBody.length > 0) {
      upstreamReq.write(forwardBody);
    }
    upstreamReq.end();
  };

  const server = http.createServer((req, res) => {
    lastActivityMs = Date.now();
    const reqUrl = req.url || "/";

    if (req.method === "GET" && reqUrl === "/healthz") {
      const cur = loadSettings();
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "agy-live-compact-bridge",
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
          codeAssistUpstream: opts.codeAssistUpstream ?? cur.codeAssistUpstream,
          geminiApiUpstream: opts.geminiApiUpstream ?? cur.geminiApiUpstream,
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

    if (req.method === "POST" && reqUrl === "/__shutdown" && isLoopbackAddress(req.socket.remoteAddress)) {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, stoppingPid: process.pid }));
      setImmediate(shutdownCleanly);
      return;
    }

    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("error", (err) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    });

    req.on("end", () => {
      const rawBody = Buffer.concat(chunks);
      const curSettings = loadSettings();
      let forwardBody = rawBody;
      let bodyWasRewritten = false;
      let extraRespHeaders: Record<string, string> = {};
      let usageTapContext: GenerationContext | undefined;
      let retrySummary: LocalCutOutcome["retrySummary"];

      if (isGenerateModelCall(req.method, reqUrl) && rawBody.length > 0) {
        try {
          const decodedBuf = decodeCompressedBuffer(
            rawBody,
            typeof req.headers["content-encoding"] === "string" ? req.headers["content-encoding"] : undefined
          );
          const parsed = JSON.parse(decodedBuf.toString("utf8")) as DualProtocolGeminiPayload;
          const outcome = applyGeminiLocalCuts(parsed, curSettings, store, reqUrl);
          forwardBody = Buffer.from(JSON.stringify(outcome.payload), "utf8");
          retrySummary = outcome.retrySummary;
          bodyWasRewritten = true;
          if (outcome.checkpointId || (!outcome.thunderMode && outcome.requestFingerprint)) {
            usageTapContext = {
              provider: isCodeAssistRoute(reqUrl) ? "code-assist" : "gemini",
              conversationKey: outcome.conversationKey,
              activeModel: outcome.activeModel,
              requestFingerprint: outcome.requestFingerprint,
              checkpointId: outcome.checkpointId,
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

      const codeAssistPrimary = (opts.codeAssistUpstream ?? curSettings.codeAssistUpstream).replace(/\/+$/, "");
      const codeAssistFallback = curSettings.codeAssistFallbackUpstream.replace(/\/+$/, "");
      const geminiBase = (opts.geminiApiUpstream ?? curSettings.geminiApiUpstream).replace(/\/+$/, "");

      const upstreamBases = isCodeAssistRoute(reqUrl)
        ? codeAssistPrimary !== codeAssistFallback
          ? [codeAssistPrimary, codeAssistFallback]
          : [codeAssistPrimary]
        : [geminiBase];

      forwardUpstream({
        upstreamBases,
        attemptIdx: 0,
        req,
        res,
        reqUrl,
        forwardBody,
        bodyWasRewritten,
        extraRespHeaders,
        usageTapContext,
        retrySummary,
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  try {
    fs.writeFileSync(
      pidFile,
      JSON.stringify({ pid: process.pid, port, host, startedAt: new Date().toISOString() }) + "\n",
      { encoding: "utf8", mode: 0o600 }
    );
  } catch {
    // Non-fatal pid file write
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
    keepAliveHttpAgent.destroy();
    keepAliveHttpsAgent.destroy();
    try {
      if (fs.existsSync(pidFile)) {
        const info = JSON.parse(fs.readFileSync(pidFile, "utf8")) as { pid?: number };
        if (info.pid === process.pid) fs.unlinkSync(pidFile);
      }
    } catch {
      // Ignore pid cleanup error
    }
    store.close();
  };

  const bridgeServer = server as SpineBridgeServer;
  bridgeServer.closeAll = () =>
    new Promise<void>((resolve) => {
      if (idleTimer) clearInterval(idleTimer);
      keepAliveHttpAgent.destroy();
      keepAliveHttpsAgent.destroy();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      if (!server.listening) {
        releaseResources();
        resolve();
        return;
      }
      server.close(() => {
        releaseResources();
        resolve();
      });
    });

  let shuttingDown = false;
  function shutdownCleanly() {
    if (shuttingDown) return;
    shuttingDown = true;
    void bridgeServer.closeAll().then(() => process.exit(0));
    setTimeout(() => {
      releaseResources();
      process.exit(0);
    }, 1500).unref();
  }

  process.on("SIGINT", shutdownCleanly);
  process.on("SIGTERM", shutdownCleanly);
  server.once("close", releaseResources);

  return bridgeServer;
}
