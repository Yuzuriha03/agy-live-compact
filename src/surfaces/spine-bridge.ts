import http from "node:http";
import { watchFile, unwatchFile } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { ProxyResolver, describeRoute, isLocalHost, safeOrigin, upstreamBase, type OutboundRoute } from "../bridge/proxy.js";
import { BridgeTransport } from "../bridge/transport.js";
import { readStartupState } from "../bridge/startup-state.js";
import { bridgeBundleDigest, BRIDGE_DRAIN_MS, listenerRecord, publishListenerRecord, removeListenerRecord } from "../bridge/lifecycle.js";
import net from "node:net";
import { TLSSocket } from "node:tls";
import { URL } from "node:url";
import { DEFAULT_CODE_ASSIST, loadSettings } from "../config/settings.js";
import { ENGINE_VERSION } from "../storage/shadow-db.js";
import { openGenerationPlanner, type EncodedBody } from "../bridge/generation.js";
import { openPlanningWorker } from "../bridge/planning-worker.js";
import type { LiveCompactSettings } from "../types.js";

export { extractGeminiUsageMetadata } from "../bridge/generation.js";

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

// Inspect only complete, non-streaming rejection responses.
// Never retry a partially delivered stream or a request rejected for another reason.
function inspectOverflowError(
  upstream: http.IncomingMessage,
  response: http.ServerResponse,
  headers: http.OutgoingHttpHeaders,
  retry: (failure: EncodedBody) => Promise<boolean>,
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
  upstream.on("end", async () => {
    if (response.destroyed || response.writableEnded) return;
    if (!upstream.complete) return response.destroy();
    if (response.headersSent) return response.end();
    const raw = Buffer.concat(chunks);
    try {
      if (await retry({ body: raw, encoding: upstream.headers["content-encoding"] })) return;
    } catch {
      // Preserve the upstream response if decoding or local preparation fails.
    }
    if (response.destroyed || response.writableEnded) return;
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
  // A pre-upgrade owner may load new worker bytes after a crash. Only
  // digest-aware owners publish the listener record and can replace workers.
  const privateWorker = !!opts.socketPath && !!opts.hosted && !!opts.bundleDigest;
  const bundleDigest = opts.bundleDigest ?? (port !== 0 ? bridgeBundleDigest() : undefined);
  const transport = new BridgeTransport();
  const resolver = new ProxyResolver();
  let healthSettings = initialSettings;
  let lastRoute: string | undefined;
  let listenPort = port;

  function currentSettings() {
    const cur = loadSettings(process.env, true);
    cur.codeAssistUpstream = upstreamBase(opts.codeAssistUpstream ?? cur.codeAssistUpstream);
    cur.geminiApiUpstream = upstreamBase(opts.geminiApiUpstream ?? cur.geminiApiUpstream);
    resolver.configure(cur);
    healthSettings = cur;
    return cur;
  }

  function refreshSettings() {
    try {
      currentSettings();
    } catch {
      // Keep serving health probes while the user corrects a bad route.
      lastRoute = "blocked: invalid Bridge settings";
    }
  }
  refreshSettings();
  const openPlanner = privateWorker ? openPlanningWorker : openGenerationPlanner;
  const planner = await openPlanner(initialSettings, instance, opts.onLease).catch(error => {
    resolver.close();
    throw error;
  });

  let lastActivityMs = Date.now();
  let activeRequests = 0;
  let receivedRequests = 0;
  let receivedGenerations = 0;
  let generationRequests = 0;
  let successfulGenerations = 0;
  let shortenedGenerations = 0;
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
    usageTapContext?: { response?: EncodedBody };
    retry?: { id: number; kind: "summary" | "history" };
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
        const retry = params.retry;
        const status = upstreamRes.statusCode ?? 200;
        const stream = upstreamRes.headers["content-type"]?.toLowerCase().includes("text/event-stream");
        if (retry && !stream && status >= 400 && status < 600 && status !== 499 &&
            (retry.kind === "summary" || [400, 413, 422].includes(status))) {
          inspectOverflowError(upstreamRes, res, respHeaders, async failure => {
            const shorter = await planner.retry(retry.id, { ...failure, status });
            if (!shorter || res.destroyed || res.writableEnded) return false;
            forwardUpstream({
              ...params, retry: undefined,
              forwardBody: Buffer.from(shorter.body),
              extraRespHeaders: {
                ...extraRespHeaders, "x-spine-skip-reason": shorter.historyCuts === undefined
                  ? "native-summary-overflow-retry" : "context-overflow-retry",
                ...(shorter.historyCuts !== undefined && {
                  "x-spine-cuts-new": String(shorter.historyCuts), "x-spine-fold-notice": "0",
                }),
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
            usageTapContext.response = {
              body: Buffer.concat(tapChunks),
              encoding: upstreamRes.headers["content-encoding"],
            };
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
      // Liveness must not depend on storage, proxy discovery or a model request.
      const cur = healthSettings;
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
          backend: planner.backend,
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
      void planner.stats(loadSettings()).then(stats => {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(stats, null, 2));
      }).catch(() => res.writeHead(503).end());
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
    const id = ++receivedRequests;
    if (generation) receivedGenerations++;
    activeRequests++;
    res.once("close", () => {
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
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "WINDOWS_PROXY_UNAVAILABLE" || code === "MACOS_PROXY_UNAVAILABLE") {
          lastRoute = code === "MACOS_PROXY_UNAVAILABLE" ? "blocked: macOS proxy unavailable" : "blocked: Windows proxy unavailable";
          failRequest(res, code);
        } else {
          lastRoute = "blocked: invalid proxy or upstream configuration";
          failRequest(res, "INVALID_BRIDGE_ROUTE");
        }
        return;
      }
      if (res.destroyed || cleanupDone) return;
      let forwardBody = rawBody;
      let bodyWasRewritten = false;
      let extraRespHeaders: Record<string, string> = {};
      let usageTapContext: { response?: EncodedBody } | undefined;
      let retry: { id: number; kind: "summary" | "history" } | undefined;
      let originalJsonBytes: number | undefined;
      if (generation && rawBody.length > 0 && allowRewrite()) {
        const settle = () => {
          res.off("close", settle);
          res.off("finish", settle);
          planner.finish(id, res.writableFinished ? usageTapContext?.response : undefined);
        };
        res.once("close", settle);
        res.once("finish", settle);
        try {
          const plan = await planner.prepare({
            id, settings: curSettings, reqUrl: reqUrl.split("?", 1)[0]!,
            body: rawBody, encoding: req.headers["content-encoding"],
          });
          if (plan.replacement) {
            forwardBody = Buffer.from(plan.replacement);
            bodyWasRewritten = true;
          }
          originalJsonBytes = plan.originalJsonBytes;
          extraRespHeaders = plan.headers;
          if (plan.retry) retry = { id, kind: plan.retry };
          if (plan.observe) usageTapContext = {};
        } catch {
          // A failed plan leaves the original request intact and still unsent.
        }
      }

      if (res.destroyed || cleanupDone) return;
      const fallback = codeAssist && curSettings.codeAssistUpstream === DEFAULT_CODE_ASSIST &&
        route.source === "direct" ? new URL(curSettings.codeAssistFallbackUpstream + reqUrl) : undefined;
      try {
        forwardUpstream({
          target, route, slot: codeAssist ? "code-assist" : "gemini", fallback,
          req, res, forwardBody, bodyWasRewritten, generation, originalJsonBytes,
          extraRespHeaders, usageTapContext, retry,
        });
      } catch {
        failRequest(res, "INVALID_BRIDGE_ROUTE");
      }
    });
  });

  // The language service reuses loopback connections between tool steps.
  // Keep its idle socket out of the short default close/reuse race.
  server.keepAliveTimeout = 60_000;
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
    resolver.close();
    await planner.close();
    throw error;
  }

  const sockets = new Set<net.Socket>();
  server.on("connection", (socket: net.Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  // Settings are replaced atomically. Track the path across renames so an
  // idle panel sees layer changes without doing file I/O in /healthz.
  const settingsFile = join(initialSettings.shadowDir, "settings.json");
  watchFile(settingsFile, { persistent: false, interval: 1000 }, refreshSettings);
  let cleanupDone: Promise<void> | undefined;
  const releaseResources = () => {
    if (cleanupDone) return cleanupDone;
    unwatchFile(settingsFile, refreshSettings);
    process.off("SIGINT", shutdownCleanly);
    process.off("SIGTERM", shutdownCleanly);
    if (idleTimer) clearInterval(idleTimer);
    transport.close();
    if (!privateWorker && !shuttingDown && port !== 0) removeListenerRecord(pidFile, instance);
    resolver.close();
    cleanupDone = planner.close();
    return cleanupDone;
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
    closing = new Promise<void>((resolve, reject) => {
      const abortRemaining = () => {
        for (const socket of sockets) socket.destroy();
      };
      const timer = graceMs > 0 ? setTimeout(abortRemaining, graceMs) : undefined;
      server.close(() => {
        clearTimeout(timer);
        releaseResources().then(resolve, reject);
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
  server.once("close", () => { void releaseResources().catch(() => {}); });

  return bridgeServer;
}
