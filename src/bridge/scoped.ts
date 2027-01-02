import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_CODE_ASSIST, DEFAULT_GEMINI, loadSettings } from "../config/settings.js";
import type { LiveCompactSettings } from "../types.js";
import { agyClientArgs, clientUpstream, resolveAgyClient, type AgyClient } from "./clients.js";
import { openClientEndpoint } from "./endpoint.js";
import { isPluginDisabled, startHostedBridge, watchPluginRemoval } from "./host.js";
import { clientScope, listenerRecord, processExists } from "./lifecycle.js";
import { upstreamBase } from "./proxy.js";
import { managedBridgeUrl, probeBridgeHealth } from "../surfaces/bridge-manager.js";
import { startupCompanion } from "./startup.js";

function inherit(configured: string, standard: string, original: string | undefined, managed: string) {
  if (!original || upstreamBase(original) === managed) return upstreamBase(configured);
  const base = upstreamBase(original);
  if (configured !== standard && configured !== base) {
    throw Error("Conflicting upstream addresses. Select one upstream for this AGY process.");
  }
  return base;
}

async function startClientBridge(
  settings: LiveCompactSettings, codeAssistUpstream: string, geminiApiUpstream: string,
  scope?: { port: number; instance: string },
) {
  const address = await openClientEndpoint(scope?.port);
  const worker = startHostedBridge(settings, {
    scoped: true, port: address.port, instance: scope?.instance, endpoint: address,
    codeAssistUpstream, geminiApiUpstream,
  });
  let closed: Promise<void> | undefined;
  const close = () => closed ??= address.close(worker.close());
  return { port: address.port, ready: worker.ready, close };
}

/** AGY closes its MCP stdio on unload. A scoped MCP only takes the listener
 * if its launcher exits first while this AGY session is still connected. */
export function startMcpBridge(settings: LiveCompactSettings) {
  const scope = clientScope();
  if (!scope) return startupCompanion(settings) ?? startHostedBridge(settings);

  const stop = new AbortController();
  const { signal } = stop;
  watchPluginRemoval(stop);
  const stopped = new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  async function standby(client: NonNullable<typeof scope>) {
    const record = listenerRecord(settings.shadowDir, client.port);
    let owner = client.pid;
    while (!signal.aborted) {
      await delay(400, undefined, { signal }).catch(() => {});
      if (signal.aborted || processExists(owner)) continue;
      try {
        // Refuse stale inherited variables and ports belonging to other clients.
        const saved = JSON.parse(readFileSync(record, "utf8"));
        if (saved.instance !== client.instance || saved.port !== client.port) return;
        owner = saved.pid;
        if (processExists(owner)) continue;
      } catch {
        // A clean AGY exit already removed the record.
        return;
      }
      let replacement;
      try {
        replacement = await startClientBridge(settings, settings.codeAssistUpstream, settings.geminiApiUpstream, client);
        await Promise.race([replacement.ready, stopped]);
        await stopped;
        return;
      } catch {
        // Multiple MCP sessions may race for the same local port. The bind
        // winner publishes its PID. The others continue to follow that owner.
      } finally {
        await replacement?.close();
      }
    }
  }
  const finished = standby(scope);
  return { signal, close() { stop.abort(); return finished; } };
}

function runClient(client: AgyClient, argv: string[], env: NodeJS.ProcessEnv, endpoint?: string) {
  const program = resolveAgyClient(client);
  const args = endpoint ? agyClientArgs(client, argv, endpoint) : argv;
  // agy-node runs an Electron helper in Node mode. A launched AGY client
  // must start normally, including its own Electron subprocesses.
  const clientEnv = { ...env };
  if (process.versions.electron) delete clientEnv.ELECTRON_RUN_AS_NODE;
  return new Promise<number>((resolve, reject) => {
    const child = spawn(program, args, {
      env: clientEnv, stdio: client === "cli" ? "inherit" : "ignore", windowsHide: client === "cli",
    });
    // An interactive CLI shares its terminal and receives Ctrl+C directly.
    const interrupt = () => {};
    const stop = () => child.kill("SIGTERM");
    if (client === "cli") process.on("SIGINT", interrupt);
    process.once("SIGTERM", stop);
    function detach() {
      process.off("SIGTERM", stop);
      process.off("SIGINT", interrupt);
    }
    child.once("error", error => {
      detach();
      reject(error);
    });
    child.once("exit", (code, signal) => {
      detach();
      resolve(code ?? (signal === "SIGINT" ? 130 : 1));
    });
  });
}

/** Only the AGY child and its descendants receive these two local endpoints. */
export async function runScopedBridge(args: string[], client: AgyClient = "cli"): Promise<number> {
  const argv = args[0] === "--" ? args.slice(1) : args;
  if (isPluginDisabled()) return runClient(client, argv, process.env);
  const settings = loadSettings(process.env, true);
  const upstream = clientUpstream(client, argv);
  const parent = clientScope();
  if (parent && !upstream && (await probeBridgeHealth(parent.port, 500, settings.shadowDir)).owner === "client") {
    return runClient(client, argv, process.env, "http://127.0.0.1:" + parent.port);
  }
  const managed = parent ? "http://127.0.0.1:" + parent.port : managedBridgeUrl(settings.shadowDir) ?? "";
  const codeAssistUpstream = inherit(settings.codeAssistUpstream, DEFAULT_CODE_ASSIST, upstream ?? process.env.CLOUD_CODE_URL, managed);
  const geminiApiUpstream = inherit(settings.geminiApiUpstream, DEFAULT_GEMINI, process.env.GOOGLE_GEMINI_BASE_URL, managed);
  const bridge = await startClientBridge(settings, codeAssistUpstream, geminiApiUpstream);
  const stop = new AbortController();
  watchPluginRemoval(stop);
  stop.signal.addEventListener("abort", () => { void bridge.close().catch(() => {}); }, { once: true });
  try {
    const ready = await bridge.ready;
    const endpoint = "http://127.0.0.1:" + bridge.port;
    stop.signal.throwIfAborted();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLOUD_CODE_URL: endpoint,
      GOOGLE_GEMINI_BASE_URL: endpoint,
      SPINE_SCOPED_BRIDGE: process.pid + ":" + ready.instance,
      SPINE_GATEWAY_PORT: String(bridge.port),
      SPINE_SHADOW_DIR: settings.shadowDir,
      SPINE_CODE_ASSIST_UPSTREAM: codeAssistUpstream,
      SPINE_UPSTREAM_BASE_URL: geminiApiUpstream,
    };
    const local = "127.0.0.1:" + bridge.port;
    env.NO_PROXY = [process.env.NO_PROXY || process.env.no_proxy, local].filter(Boolean).join(",");
    if (process.platform !== "win32") {
      env.no_proxy = [process.env.no_proxy || process.env.NO_PROXY, local].filter(Boolean).join(",");
    }
    return await runClient(client, argv, env, endpoint);
  } finally {
    stop.abort();
    await bridge.close();
  }
}
