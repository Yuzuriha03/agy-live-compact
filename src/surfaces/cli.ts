import { loadSettings, saveModeSetting } from "../config/settings.js";
import { economics } from "../upstream/penro-economics.js";
import { applySessionControl, controlCommand } from "../host/session-controls.js";
import { reviewCutBatches } from "../upstream/shadow.js";
import { decodeToolBuffer } from "../cutter/encoding.js";
import { ENGINE_VERSION, openSpineStore } from "../storage/shadow-db.js";
import type { CompactMode } from "../types.js";
import {
  type BridgeHealthStatus,
  probeBridgeHealth,
  teardownBridgeEnvironment,
} from "./bridge-manager.js";

function bridgeHost(bridge: BridgeHealthStatus): string {
  if (!bridge.alive) return "unavailable";
  switch (bridge.owner) {
    case "mcp": return "AGY-managed (MCP)";
    case "client": return "AGY-managed (client)";
    case "startup":
      if (process.platform === "darwin") return "macOS LaunchAgent (startup)";
      return process.platform === "linux" ? "Linux user session (startup)" : "Windows sign-in (startup)";
    case "daemon": return "legacy daemon";
    default: return "unknown";
  }
}

function listenerSummary(bridge: BridgeHealthStatus): string {
  if (!bridge.alive) return `Bridge unavailable on port ${bridge.port}`;
  return `Listening on http://127.0.0.1:${bridge.port} (pid=${bridge.pid ?? "?"}, mode=${bridge.mode ?? "unknown"}, host=${bridgeHost(bridge)})`;
}

function generationSummary(bridge: BridgeHealthStatus): string {
  if (!bridge.alive) return "Generation traffic unverified";
  let summary = `This instance: sent=${bridge.generationRequests ?? "unknown"}, ` +
    `successful=${bridge.successfulGenerations ?? "unknown"}, shortened=${bridge.shortenedGenerations ?? "unknown"}`;
  const { receivedRequests, receivedGenerations, workerStartedAt } = bridge;
  if (receivedRequests !== undefined) summary += `, receivedRequests=${receivedRequests}`;
  if (receivedGenerations !== undefined) summary += `, receivedGenerations=${receivedGenerations}`;
  if (workerStartedAt) summary += `, workerStartedAt=${workerStartedAt}`;
  if (receivedRequests === 0 && receivedGenerations === 0 && bridge.generationRequests === 0) {
    summary += ". No application requests have reached this worker";
  } else if (receivedGenerations !== undefined && receivedGenerations > 0 && bridge.generationRequests === 0) {
    summary += ". Generation requests reached this worker. No upstream upload has finished";
  }
  return summary;
}

function isUnsafeCrossOsMount(p: string): boolean {
  const norm = p.replace(/\\/g, "/").toLowerCase();
  if (process.platform !== "win32" && /^\/mnt\/[a-z]\//.test(norm)) return true;
  if (process.platform === "win32" && (norm.startsWith("//wsl$/") || norm.startsWith("//wsl.localhost/"))) return true;
  return false;
}

export async function runCliCommand(args: string[]): Promise<void> {
  const sub = (args[0] || "stats").trim().toLowerCase();
  const asJson = args.includes("--json");
  const action = sub === "bridge" ? args[1]?.trim().toLowerCase() : undefined;
  if (sub === "setup" || action === "start" || action === "stop") {
    const message = "AGY manages the Bridge lifecycle. This command has no effect.";
    console.log(asJson ? JSON.stringify({ changed: false, message }) : message);
    return;
  }
  if (sub === "bridge" && args.slice(1).some(arg => arg !== "--json" && arg.trim().toLowerCase() !== "status")) {
    console.error("Usage: agy-live-compact cli bridge status [--json]");
    process.exitCode = 1;
    return;
  }
  const settings = loadSettings();
  if (sub === "economics" || (sub === "stats" && args.includes("--review"))) {
    const report = sub === "economics"
      ? economics(settings.shadowDir, args.slice(1))
      : reviewCutBatches(settings.shadowDir);
    console.log(JSON.stringify(report, null, asJson ? undefined : 2));
    return;
  }

  if (sub === "teardown") {
    const res = await teardownBridgeEnvironment(settings);
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`=== agy-live-compact v${ENGINE_VERSION} — Legacy Bridge restoration ===`);
    console.log(`Legacy daemon stopped : ${res.daemonStopped}`);
    if (process.platform === "win32") {
      console.log(`User CLOUD_CODE_URL   : ${res.winUserEnvRestored ? "restored/cleared" : "unchanged"}`);
    }
    console.log(`IDE settings.json     : ${res.restoredIdeSettings.length > 0 ? res.restoredIdeSettings.join(", ") : "none modified"}`);
    console.log(`Autostart Removed     : ${res.autostartRemoved}`);
    return;
  }

  if (sub === "bridge") {
    const bridge = await probeBridgeHealth(settings.gatewayPort, undefined, settings.shadowDir);
    console.log(
      asJson
        ? JSON.stringify({ bridge }, null, 2)
        : [
            `Listener      : ${listenerSummary(bridge)}`,
            `Generations   : ${generationSummary(bridge)}`,
            `Last outbound : ${bridge.proxyRoute ?? "unavailable"}`,
          ].join("\n")
    );
    return;
  }

  if (sub === "mode") {
    const target = args[1]?.trim().toLowerCase();
    if (!target || target.startsWith("--")) {
      console.log(
        asJson
          ? JSON.stringify({
              mode: settings.mode,
              localCut: settings.localCut,
              ingressOffload: settings.ingressOffload,
              stageFold: settings.stageFold,
              midTurnCut: settings.midTurnCut,
            })
          : `Current mode: ${settings.mode} (localCut=${settings.localCut}, ingressOffload=${settings.ingressOffload}, stageFold=${settings.stageFold}, midTurn=${settings.midTurnCut})`
      );
      return;
    }
    if (target !== "fusion" && target !== "penro" && target !== "classic") {
      console.error(`Invalid mode "${target}". Expected one of: fusion | penro | classic`);
      process.exit(1);
    }
    const savedPath = saveModeSetting(target as CompactMode);
    const updated = loadSettings();
    console.log(
      `Updated mode -> ${updated.mode} (localCut=${updated.localCut}, ingressOffload=${updated.ingressOffload}, stageFold=${updated.stageFold}) [${savedPath}]`
    );
    return;
  }

  const store = await openSpineStore(settings.shadowDir, settings.shadowMaxBytes);
  try {
    if (sub === "session") {
      const [id, ...words] = args.slice(1).filter(word => word !== "--json");
      if (!id) throw Error("An explicit AGY conversation ID is required");
      const { action, preset } = controlCommand(words.join(" "));
      const state = await applySessionControl(store, settings, id, action, preset);
      console.log(JSON.stringify(state, null, asJson ? undefined : 2));
      return;
    }
    if (sub === "stats") {
      const stats = store.getStats(settings);
      const bridge = await probeBridgeHealth(settings.gatewayPort, undefined, settings.shadowDir);
      if (asJson) {
        console.log(JSON.stringify({ ...stats, bridge }, null, 2));
        return;
      }
      const mbUsed = (stats.totalBytesUsed / (1024 * 1024)).toFixed(2);
      const mbCap = (stats.maxBytesCap / (1024 * 1024)).toFixed(0);
      console.log(`=== agy-live-compact v${stats.version} (dsh-live-compact) ===`);
      console.log(
        `Mode             : ${stats.mode} (localCut=${stats.layers.localCut}, ingressOffload=${stats.layers.ingressOffload}, stageFold=${stats.layers.stageFold}, midTurn=${stats.layers.midTurnCut})`
      );
      console.log(`Bridge           : ${listenerSummary(bridge)}`);
      console.log(`Generations      : ${generationSummary(bridge)}`);
      console.log(`Storage Backend  : ${stats.backend} (${stats.dbPath})`);
      console.log(`Shadow storage   : ${mbUsed} MiB / ${mbCap} MiB (${stats.totalBlobs} blobs)`);
      console.log(`  - L1 Ingress archival : ${stats.byKind.ingress.count} entries (~${stats.byKind.ingress.tokens} tokens archived)`);
      console.log(`  - L2 Local cuts       : ${stats.byKind.cut.count} entries (~${stats.byKind.cut.tokens} tokens archived)`);
      console.log(`  - L3 Stage folding    : ${stats.byKind.fold.count} entries (~${stats.byKind.fold.tokens} tokens archived)`);
      console.log(
        `Committed cuts   : ${stats.cuts.totalCommitted} total (mid-turn=${stats.cuts.midTurn}, turn-end=${stats.cuts.turnEnd}, stage-fold=${stats.cuts.stageFoldReplacements}, pointer-only=${stats.cuts.pointerOnly})`
      );
      console.log(
        `Token estimates  : ~${stats.cuts.savedTokens} cut-saved tokens | ~${stats.cuts.rewriteTokens} rewrite tokens | ~${stats.totalSavedTokensEst} cumulative saved`
      );
      console.log(`Sessions Tracked : ${stats.activeSessions} total (${stats.bridgeActiveSessions} with active Bridge leases)`);
      return;
    }

    if (sub === "search") {
      const queries = args.slice(1).filter((a) => !a.startsWith("--"));
      if (queries.length === 0) {
        console.error(`Usage: agy-live-compact cli search <query1> [query2...] [--json]`);
        process.exit(1);
      }
      const hits = store.findMatches(queries, undefined, 20);
      if (asJson) {
        console.log(JSON.stringify(hits, null, 2));
      } else if (hits.length === 0) {
        console.log(`No matches found for: ${queries.join(", ")}`);
      } else {
        for (const h of hits) {
          console.log(`[${h.refId}] (${h.kind}, tool=${h.toolName}, L${h.line}): ${h.snippet}`);
        }
      }
      return;
    }

    if (sub === "gc") {
      const res = store.evictToBudget(settings.shadowMaxBytes);
      console.log(
        asJson
          ? JSON.stringify(res)
          : `Shadow GC complete: ok=${res.ok}, evicted=${res.evictedCount}, remainingBytes=${res.remainingBytes}.`
      );
      return;
    }

    if (sub === "doctor") {
      const nodeVer = process.versions.node;
      const [majStr, minStr] = nodeVer.split(".");
      const maj = Number.parseInt(majStr ?? "0", 10);
      const min = Number.parseInt(minStr ?? "0", 10);
      const nodeSupported = maj > 22 || (maj === 22 && min >= 16);

      const unsafeMount = isUnsafeCrossOsMount(settings.shadowDir);

      const gbSample = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);
      const decodedOk = decodeToolBuffer(gbSample).length > 0;

      const probeRef = `ingress:__doctor_probe_${Date.now()}`;
      const rw = store.saveBlob({
        refId: probeRef,
        conversationId: "__doctor__",
        kind: "ingress",
        toolName: "doctor_probe",
        rawText: "Live Compact probe line 1\nline 2 ECONNREFUSED_SUBSTRING_CHECK",
      });
      const hit = store.findMatches(["SUBSTRING_CHECK"], "__doctor__", 5);
      store.deleteBlob(probeRef, "__doctor__");
      const bridge = await probeBridgeHealth(settings.gatewayPort, undefined, settings.shadowDir);
      const hosted = bridge.owner === "mcp" || bridge.owner === "client" || bridge.owner === "startup";
      const generationPassed = bridge.alive && (bridge.generationRequests ?? 0) > 0 && (bridge.successfulGenerations ?? 0) > 0;

      const checks = [
        {
          check: "node_runtime",
          status: nodeSupported ? "PASS" : "WARN",
          detail: `Node v${nodeVer} (${nodeSupported ? ">= 22.16.0 FTS5-ready" : "upgrade to Node >= 22.16.0 / Node 24 LTS for native node:sqlite + FTS5"})`,
        },
        {
          check: "dual_fts5_backend",
          status: store.backend === "node:sqlite+dual-fts5" ? "PASS" : "WARN",
          detail: `Backend=${store.backend} at ${store.dbPath}`,
        },
        {
          check: "wsl_9p_wal_safety",
          status: !unsafeMount ? "PASS" : "FAIL",
          detail: !unsafeMount
            ? `Native filesystem path verified (${settings.shadowDir})`
            : `Unsafe cross-OS 9p mount (${settings.shadowDir}); set SPINE_SHADOW_DIR to native filesystem`,
        },
        {
          check: "shadow_roundtrip_and_fts",
          status: rw.ok && hit.length > 0 ? "PASS" : "FAIL",
          detail: `SHA256=${rw.ok}, TrigramHits=${hit.length}`,
        },
        {
          check: "windows_gb18030_decoder",
          status: decodedOk ? "PASS" : "WARN",
          detail: `UTF-8 -> GB18030 fallback decoder operational=${decodedOk}`,
        },
        {
          check: "spine_bridge_and_wiring",
          status: bridge.alive && hosted ? "PASS" : "WARN",
          detail: listenerSummary(bridge),
        },
        {
          check: "spine_bridge_generations",
          status: generationPassed ? "PASS" : "WARN",
          detail: generationSummary(bridge),
        },
      ];

      if (asJson) {
        console.log(JSON.stringify({ ok: checks.every((c) => c.status !== "FAIL"), checks, bridge }, null, 2));
      } else {
        for (const c of checks) {
          console.log(`[${c.status.padEnd(4)}] ${c.check.padEnd(28)} ${c.detail}`);
        }
      }
      if (checks.some((c) => c.status === "FAIL")) {
        process.exit(1);
      }
      return;
    }

    console.error(`Unknown cli subcommand "${sub}". Supported: bridge status | stats | session | economics | doctor | mode | search | gc | teardown`);
    process.exit(1);
  } finally {
    store.close();
  }
}
