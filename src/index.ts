import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSettings } from "./config/settings.js";
import { applyGeminiLocalCuts, midTurnSkipReason } from "./cutter/gemini-planner.js";
import {
  hydratePenroRuntime,
  observeProviderUsage,
  rebasePenroSurface,
  serializePenroRuntime,
} from "./economics/penro-estimators.js";
import { evaluateIngressOffload } from "./economics/penro-ingress.js";
import { ENGINE_VERSION, createSqliteSpineStoreWithDriver, openSpineStore } from "./storage/shadow-db.js";
import { runCliCommand } from "./surfaces/cli.js";
import { runHookCommand } from "./surfaces/hook-handler.js";
import { executeUpstreamContextTool, runMcpServer } from "./surfaces/mcp-server.js";
import { extractGeminiUsageMetadata, startSpineBridge } from "./surfaces/spine-bridge.js";

export {
  ENGINE_VERSION,
  createSqliteSpineStoreWithDriver,
  applyGeminiLocalCuts,
  evaluateIngressOffload,
  executeUpstreamContextTool,
  extractGeminiUsageMetadata,
  hydratePenroRuntime,
  loadSettings,
  midTurnSkipReason,
  observeProviderUsage,
  openSpineStore,
  rebasePenroSurface,
  serializePenroRuntime,
  startSpineBridge,
};

function parseFlagInt(args: string[], flag: string): number | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1]) {
    const n = Number.parseInt(args[idx + 1]!, 10);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function parseFlagStr(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1]) {
    return args[idx + 1]!;
  }
  return undefined;
}

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = (args[0] || "").trim();

  if (cmd === "--version" || cmd === "-v") {
    console.log(ENGINE_VERSION);
    return;
  }

  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(
      [
        `agy-live-compact v${ENGINE_VERSION} — Antigravity host adapter for dsh-live-compact`,
        ``,
        `Usage:`,
        `  agy-live-compact cli setup                              Configure CLOUD_CODE_URL / jetski.cloudCodeUrl & start Bridge`,
        `  agy-live-compact cli teardown                           Restore direct endpoints & stop Bridge`,
        `  agy-live-compact cli stats [--json]                     Show cumulative ingress archival, local cut and stage folding statistics`,
        `  agy-live-compact cli stats --review [--json]            Review recent cut batches and suffix rewrites`,
        `  agy-live-compact cli economics [--prices=i,r,w,o] [--calls=N] [--json]`,
        `  agy-live-compact cli mode [fusion|penro|classic]        View or switch compaction mode`,
        `  agy-live-compact cli doctor [--json]                    Verify SQLite FTS5, DACL, GB18030 & Bridge health`,
        `  agy-live-compact cli bridge <start|stop|status>         Manage local Bridge daemon`,
        `  agy-live-compact cli search <query...> [--json]         Search Shadow archives`,
        `  agy-live-compact gateway [--port 18765]                 Run local Bridge in foreground`,
        `  agy-live-compact hook <session-start|pre-invocation|post-tool-use|stop>`,
        `  agy-live-compact mcp`,
      ].join("\n")
    );
    return;
  }

  if (cmd === "hook") {
    await runHookCommand(args[1]);
    return;
  }

  if (cmd === "mcp") {
    await runMcpServer();
    return;
  }

  if (cmd === "gateway" || cmd === "bridge-daemon") {
    const port = parseFlagInt(args, "--port");
    const host = parseFlagStr(args, "--host");
    const idleExitMinutes = parseFlagInt(args, "--idle-exit-minutes");
    const codeAssistUpstream = parseFlagStr(args, "--code-assist-upstream");
    const geminiApiUpstream = parseFlagStr(args, "--gemini-upstream");
    const srv = await startSpineBridge({
      port,
      host,
      idleExitMinutes,
      codeAssistUpstream,
      geminiApiUpstream,
    });
    const addr = srv.address();
    const boundPort = typeof addr === "object" && addr ? addr.port : (port ?? 18765);
    if (!args.includes("--quiet")) {
      console.error(
        `[agy-live-compact] Bridge v${ENGINE_VERSION} listening on http://${host ?? "127.0.0.1"}:${boundPort}`
      );
    }
    return;
  }

  if (cmd === "cli") {
    await runCliCommand(args.slice(1));
    return;
  }

  if (["setup", "teardown", "bridge", "stats", "economics", "doctor", "mode", "search", "gc"].includes(cmd)) {
    await runCliCommand(args);
    return;
  }

  console.error(`Unknown command: ${cmd}. Run with --help for usage.`);
  process.exit(1);
}

const isDirectEntry = (() => {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(path.resolve(argv1));
    return selfPath === entryPath;
  } catch {
    return path.resolve(argv1) === path.resolve(fileURLToPath(import.meta.url));
  }
})();

if (isDirectEntry) {
  void main();
}
