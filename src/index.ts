import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, workerData } from "node:worker_threads";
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
import { runScopedBridge, startMcpBridge } from "./bridge/scoped.js";
import { runBridgeWorker } from "./bridge/host.js";
import { runPlanningWorker } from "./bridge/planning-worker.js";
import { runLoginBridge, superviseLoginBridge } from "./bridge/startup.js";
import { applySessionControl, effectiveSessionSettings, sessionStatus } from "./host/session-controls.js";

export {
  ENGINE_VERSION,
  applySessionControl,
  effectiveSessionSettings,
  sessionStatus,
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

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = (args[0] || "").trim();
  // AGY keeps its command shell open for each hook. Avoid loading PowerShell
  // just to check storage permissions. DSH verifies the resulting SDDL.
  if (process.platform === "win32" && (cmd === "hook" || cmd === "mcp" || cmd === "bridge-login")) {
    process.env.SPINE_WINDOWS_ACL_ENGINE ??= "icacls";
  }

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
        `  agy-live-compact launch <cli|app|ide> [-- arguments]    Start Antigravity with a session-owned Bridge`,
        `  agy-live-compact cli teardown                           Restore routes from a legacy installation`,
        `  agy-live-compact cli stats [--json]                     Show cumulative ingress archival, local cut and stage folding statistics`,
        `  agy-live-compact cli session <id> [status|enable|disable|freeze|unfreeze|preset <name|inherit>] [--json]`,
        `  agy-live-compact cli stats --review [--json]            Review recent cut batches and suffix rewrites`,
        `  agy-live-compact cli economics [--prices=i,r,w,o] [--calls=N] [--json]`,
        `  agy-live-compact cli mode [fusion|penro|classic]        View or switch compaction mode`,
        `  agy-live-compact cli doctor [--json]                    Verify SQLite FTS5, DACL, GB18030 & Bridge health`,
        `  agy-live-compact cli bridge run -- [agy arguments]      Start AGY with a process-scoped Bridge`,
        `  agy-live-compact cli bridge status [--json]             Show AGY Bridge owner and generation traffic`,
        `  agy-live-compact hook <session-start|pre-invocation|post-tool-use|stop>`,
        `  agy-live-compact mcp`,
      ].join("\n")
    );
    return;
  }

  if (cmd === "bridge-supervise") {
    await superviseLoginBridge(args[1], args[2]);
    return;
  }

  if (cmd === "bridge-login") {
    await runLoginBridge(args[1], args[2]);
    return;
  }

  if (cmd === "hook") {
    await runHookCommand(args[1]);
    return;
  }

  if (cmd === "mcp") {
    const settings = loadSettings();
    // A Windows cwd inside the installation prevents AGY from removing it
    // while this stdio session is open. Resolve the data directory first.
    const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
    if (process.platform === "win32" && path.relative(root, process.cwd()) === "") {
      process.env.SPINE_SHADOW_DIR = path.resolve(settings.shadowDir);
      process.chdir(os.tmpdir());
    }
    await runMcpServer(startMcpBridge(settings));
    return;
  }

  if (cmd === "launch") {
    const client = args[1];
    if (client !== "cli" && client !== "app" && client !== "ide") {
      throw Error("Expected launch cli, launch app or launch ide");
    }
    process.exitCode = await runScopedBridge(args.slice(2), client);
    return;
  }

  if (["cli", "setup", "teardown", "bridge", "stats", "session", "economics", "doctor", "mode", "search", "gc"].includes(cmd)) {
    const cliArgs = cmd === "cli" ? args.slice(1) : args;
    if (cliArgs[0] === "bridge" && cliArgs[1] === "run") {
      process.exitCode = await runScopedBridge(cliArgs.slice(2));
    } else {
      await runCliCommand(cliArgs);
    }
    return;
  }

  console.error(`Unknown command: ${cmd}. Run with --help for usage.`);
  process.exit(1);
}

const isDirectEntry = (() => {
  if (!isMainThread) return false;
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

if (!isMainThread && workerData?.role === "agy-live-compact-bridge") {
  if (process.platform === "win32") process.env.SPINE_WINDOWS_ACL_ENGINE ??= "icacls";
  await runBridgeWorker();
} else if (!isMainThread && workerData?.role === "agy-live-compact-planner") {
  await runPlanningWorker();
} else if (isDirectEntry) {
  main().catch((error: NodeJS.ErrnoException) => {
    const message = error instanceof SyntaxError || error.code === "ERR_INVALID_URL"
      ? "Check Bridge settings, upstream addresses and routing backup"
      : error.message;
    console.error("[agy-live-compact]", message);
    process.exitCode = 1;
  });
}
