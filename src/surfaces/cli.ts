import { loadSettings, saveModeSetting } from "../config/settings.js";
import { economics } from "../upstream/penro-economics.js";
import { reviewCutBatches } from "../upstream/shadow.js";
import { decodeToolBuffer } from "../cutter/encoding.js";
import { ENGINE_VERSION, openSpineStore } from "../storage/shadow-db.js";
import type { CompactMode } from "../types.js";
import {
  ensureBridgeDaemonRunning,
  inspectBridgeWiring,
  probeBridgeHealth,
  setupBridgeEnvironment,
  stopBridgeDaemon,
  teardownBridgeEnvironment,
} from "./bridge-manager.js";

function isUnsafeCrossOsMount(p: string): boolean {
  const norm = p.replace(/\\/g, "/").toLowerCase();
  if (process.platform !== "win32" && /^\/mnt\/[a-z]\//.test(norm)) return true;
  if (process.platform === "win32" && (norm.startsWith("//wsl$/") || norm.startsWith("//wsl.localhost/"))) return true;
  return false;
}

export async function runCliCommand(args: string[]): Promise<void> {
  const sub = (args[0] || "stats").trim().toLowerCase();
  const asJson = args.includes("--json");
  const settings = loadSettings();
  if (sub === "economics" || (sub === "stats" && args.includes("--review"))) {
    const report = sub === "economics"
      ? economics(settings.shadowDir, args.slice(1))
      : reviewCutBatches(settings.shadowDir);
    console.log(JSON.stringify(report, null, asJson ? undefined : 2));
    return;
  }

  if (sub === "setup") {
    const res = await setupBridgeEnvironment(settings);
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`=== agy-live-compact v${ENGINE_VERSION} — Google Subscription Bridge Setup ===`);
    console.log(`Bridge Endpoint     : ${res.bridgeUrl} (${res.daemonAlive ? `RUNNING, pid=${res.daemonPid ?? "?"}` : "NOT RUNNING"})`);
    if (process.platform === "win32") {
      console.log(`User Env (CLI/VSCode): CLOUD_CODE_URL=${res.bridgeUrl} (${res.winUserEnvConfigured ? "configured" : "manual set needed"})`);
    } else if (res.posixEnvFile) {
      console.log(`POSIX Env File      : source "${res.posixEnvFile}"`);
    }
    console.log(
      `Antigravity IDE     : ${
        res.updatedIdeSettings.length > 0
          ? `jetski.cloudCodeUrl configured in ${res.updatedIdeSettings.join(", ")}`
          : "no existing Antigravity IDE User/settings.json found (will use CLOUD_CODE_URL)"
      }`
    );
    if (res.autostartInstalled) {
      console.log(`Reboot Autostart    : ${res.autostartInstalled}`);
    }
    console.log(`Desktop App Launcher: ${res.desktopLauncherCreated}`);
    console.log(`Note: Restart open Antigravity IDE / VS Code / terminal windows once so the new CLOUD_CODE_URL takes effect.`);
    return;
  }

  if (sub === "teardown") {
    const res = await teardownBridgeEnvironment(settings);
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`=== agy-live-compact v${ENGINE_VERSION} — Bridge Teardown Complete ===`);
    console.log(`Bridge Daemon Stopped : ${res.daemonStopped}`);
    if (process.platform === "win32") {
      console.log(`User CLOUD_CODE_URL   : ${res.winUserEnvRestored ? "restored/cleared" : "unchanged"}`);
    }
    console.log(`IDE settings.json     : ${res.restoredIdeSettings.length > 0 ? res.restoredIdeSettings.join(", ") : "none modified"}`);
    console.log(`Autostart Removed     : ${res.autostartRemoved}`);
    return;
  }

  if (sub === "bridge") {
    const action = (args[1] || "status").trim().toLowerCase();
    if (action === "start") {
      const st = await ensureBridgeDaemonRunning(settings, true);
      console.log(asJson ? JSON.stringify(st) : `Bridge ${st.alive ? `running on http://127.0.0.1:${st.port} (pid=${st.pid ?? "?"})` : "failed to start"}`);
      if (!st.alive) process.exit(1);
      return;
    }
    if (action === "stop") {
      const stopped = await stopBridgeDaemon(settings.gatewayPort, settings.shadowDir);
      console.log(asJson ? JSON.stringify({ stopped }) : `Bridge stopped=${stopped}`);
      return;
    }
    const st = await probeBridgeHealth(settings.gatewayPort);
    const wiring = inspectBridgeWiring(settings.shadowDir);
    console.log(
      asJson
        ? JSON.stringify({ bridge: st, wiring }, null, 2)
        : [
            `Bridge Daemon : ${st.alive ? `ALIVE (http://127.0.0.1:${st.port}, pid=${st.pid ?? "?"}, mode=${st.mode ?? settings.mode})` : `OFFLINE (port ${st.port})`}`,
            `Process Env   : CLOUD_CODE_URL=${wiring.envCloudCodeUrl ?? "(unset)"}`,
            ...(process.platform === "win32" ? [`Win User Env  : CLOUD_CODE_URL=${wiring.winUserCloudCodeUrl ?? "(unset)"}`] : []),
            `IDE Settings  : ${wiring.ideSettingsConfigured.length > 0 ? wiring.ideSettingsConfigured.join("; ") : "(not set)"}`,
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
    if (sub === "stats") {
      const stats = store.getStats(settings);
      const bridge = await probeBridgeHealth(settings.gatewayPort);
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
      console.log(
        `Bridge           : ${bridge.alive ? `ACTIVE on http://127.0.0.1:${bridge.port} (pid=${bridge.pid ?? "?"})` : `INACTIVE (run 'cli setup' to activate localCut & ephemeral stageFold)`}`
      );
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
      console.log(`Sessions Tracked : ${stats.activeSessions} total (${stats.bridgeActiveSessions} active on Bridge)`);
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
      const bridge = await probeBridgeHealth(settings.gatewayPort);
      const wiring = inspectBridgeWiring(settings.shadowDir);
      const hasAnyWiring = Boolean(
        wiring.envCloudCodeUrl ||
          wiring.winUserCloudCodeUrl ||
          wiring.ideSettingsConfigured.length > 0
      );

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
          status: bridge.alive && hasAnyWiring ? "PASS" : bridge.alive || hasAnyWiring ? "WARN" : "WARN",
          detail: bridge.alive
            ? `Bridge ALIVE on http://127.0.0.1:${bridge.port} (pid=${bridge.pid ?? "?"}) | CLOUD_CODE_URL=${wiring.winUserCloudCodeUrl ?? wiring.envCloudCodeUrl ?? "unset"} | IDE=${wiring.ideSettingsConfigured.length > 0 ? "configured" : "unset"}`
            : `Bridge not yet configured/running on port ${settings.gatewayPort} — run 'cli setup' once to activate Google Subscription localCut & ephemeral stageFold`,
        },
      ];

      if (asJson) {
        console.log(JSON.stringify({ ok: checks.every((c) => c.status !== "FAIL"), checks }, null, 2));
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

    console.error(`Unknown cli subcommand "${sub}". Supported: setup | teardown | bridge | stats | doctor | mode | search | gc`);
    process.exit(1);
  } finally {
    store.close();
  }
}
