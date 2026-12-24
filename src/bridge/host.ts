import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { openSpineStore } from "../storage/shadow-db.js";
import { startSpineBridge } from "../surfaces/spine-bridge.js";
import type { LiveCompactSettings } from "../types.js";
import { BRIDGE_DRAIN_MS, listenerRecord, processExists, removeListenerRecord } from "./lifecycle.js";

interface HostedOptions {
  port?: number;
  codeAssistUpstream?: string;
  geminiApiUpstream?: string;
  scoped?: boolean;
  socketPath?: string;
  instance?: string;
  onListening?: () => void;
  onUnavailable?: () => void;
}

interface Endpoint {
  port: number;
  instance: string;
}

type WorkerEvent = "heartbeat" | "drained" | Endpoint | { key: string; until: number };

function pluginFiles() {
  if (!process.argv[1]) return;
  // Keep the launch path so removing an installed symlink also stops its host.
  const entry = resolve(process.argv[1]);
  const dist = dirname(entry);
  if (basename(dist) !== "dist" || basename(entry) !== "agy-live-compact.mjs") return;
  const root = dirname(dist);
  const manifest = join(root, "plugin.json");
  try {
    if (realpathSync(entry) !== realpathSync(fileURLToPath(import.meta.url))) return;
    const name: unknown = JSON.parse(readFileSync(manifest, "utf8")).name;
    if (typeof name !== "string" || !name) return;
    const plugins = dirname(root);
    const profile = dirname(plugins);
    // Workspace plugins and development checkouts have no adjacent AGY state.
    const installed = basename(root) === name && basename(plugins) === "plugins" && basename(profile) === "config";
    const disabled = installed ? disabledReader(join(profile, "config.json"), name) : () => false;
    return { entry, manifest, disabled };
  } catch {
    return;
  }
}

function disabledReader(file: string, name: string) {
  let stamp: string | undefined;
  let disabled = false;
  return () => {
    try {
      const stat = lstatSync(file, { bigint: true });
      if (!stat.isFile()) return false;
      const revision = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
      if (revision !== stamp) {
        const text = readFileSync(file, "utf8");
        stamp = revision;
        disabled = JSON.parse(text)?.plugins?.[name]?.enabled === false;
      }
      return disabled;
    } catch {
      // AGY may be replacing the file. Only an explicit false disables a host.
      disabled = false;
      return false;
    }
  };
}

export function isPluginDisabled(): boolean {
  return pluginFiles()?.disabled() ?? false;
}

export function watchPluginRemoval(stop: AbortController) {
  if (stop.signal.aborted) return;
  const files = pluginFiles();
  if (!files) return;
  const { entry, manifest, disabled } = files;
  if (disabled()) {
    // The launcher installs its abort listener immediately after this call.
    queueMicrotask(() => stop.abort());
    return;
  }

  let missingSince: number | undefined;
  const timer = setInterval(() => {
    if (disabled()) {
      stop.abort();
      return;
    }
    if (existsSync(entry) && existsSync(manifest)) {
      missingSince = undefined;
      return;
    }
    // An upgrade can briefly remove either file while replacing the bundle.
    const now = performance.now();
    missingSince ??= now;
    if (now - missingSince >= 2000) stop.abort();
  }, 500).unref();
  stop.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}

function liveOwner(dir: string, port: number): string | undefined {
  try {
    const info = JSON.parse(readFileSync(listenerRecord(dir), "utf8"));
    if (info.port === port && typeof info.instance === "string" && info.instance && processExists(info.pid)) {
      return info.instance;
    }
  } catch {
    // Missing or stale metadata cannot decide who owns the socket.
  }
}

export async function runBridgeWorker(): Promise<void> {
  const channel = parentPort;
  if (!channel) throw Error("Bridge worker requires its host");
  const { options, shadowDir } = workerData as { options: HostedOptions & Endpoint; shadowDir: string };
  const stop = new AbortController();
  const { signal } = stop;
  channel.once("message", () => stop.abort());
  channel.once("close", () => stop.abort());
  const pulse = setInterval(() => channel.postMessage("heartbeat"), 1000);
  let retryMs = 500;
  try {
    while (!signal.aborted) {
      let server;
      try {
        server = await startSpineBridge({
          ...options,
          hosted: true,
          onLease: (key, until) => channel.postMessage({ key, until }),
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
        // The launcher fails closed on first bind and retries after a crash.
        if (options.scoped) return;
        // Only a real bind decides ownership. Skip expensive store opens while
        // a sibling owns the port, but periodically retry even with stale PID data.
        const owner = liveOwner(shadowDir, options.port);
        if (owner) {
          for (let i = 0; i < 12 && !signal.aborted; i++) {
            await delay(400 + Math.random() * 200, undefined, { signal });
            if (liveOwner(shadowDir, options.port) !== owner) break;
          }
        } else {
          await delay(retryMs + Math.random() * 200, undefined, { signal });
          retryMs = Math.min(2500, retryMs * 2);
        }
        continue;
      }
      try {
        const address = server.address();
        if (!address) throw Error("Bridge did not bind a local endpoint");
        if (!signal.aborted) {
          channel.postMessage({ port: typeof address === "string" ? options.port : address.port, instance: server.instance });
          // A replacement bundle is loaded on the next start. Never retire
          // a working listener just because the installed file changed.
          await once(server, "close", { signal });
        }
      } finally {
        await server.closeAll(BRIDGE_DRAIN_MS);
        channel.postMessage("drained");
      }
      break;
    }
  } catch (error) {
    if (!signal.aborted || (error as Error).name !== "AbortError") throw error;
  } finally {
    clearInterval(pulse);
    channel.close();
  }
}

async function recoverLeases(settings: LiveCompactSettings, leases: Map<string, number>) {
  const store = await openSpineStore(settings.shadowDir, settings.shadowMaxBytes);
  try {
    for (const [key, until] of leases) {
      try {
        store.releaseGatewayLease(key, until);
      } catch {
        // Each lease also has a bounded TTL. Continue with independent keys.
      }
    }
  } finally {
    store.close();
  }
}

async function watchWorker(
  settings: LiveCompactSettings,
  options: HostedOptions & Endpoint,
  stop: AbortController,
  onReady: (endpoint: Endpoint) => void,
  onUnavailable?: () => void,
) {
  const { signal } = stop;
  const leases = new Map<string, number>();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { role: "agy-live-compact-bridge", options, shadowDir: settings.shadowDir },
    // Do not replay launcher preloads or inherit an eval-only --input-type.
    execArgv: ["--no-warnings"],
    stdout: true,
    stderr: true,
  });
  worker.stdout.resume();
  worker.stderr.resume();
  worker.on("error", () => {
    // The exit event follows an uncaught worker error, after its sockets close.
  });
  const terminate = () => { void worker.terminate().catch(() => {}); };
  let deadline = setTimeout(terminate, 20_000);
  function heartbeat() {
    if (signal.aborted || drained) return;
    clearTimeout(deadline);
    deadline = setTimeout(terminate, 5000);
  }
  let lastSweep = Date.now();
  let drained = false;
  const close = () => {
    if (drained) return;
    clearTimeout(deadline);
    deadline = setTimeout(terminate, BRIDGE_DRAIN_MS + 1000);
    worker.postMessage("close");
  };
  signal.addEventListener("abort", close, { once: true });
  const handleMessage = (event: WorkerEvent) => {
    if (event === "drained") {
      drained = true;
      // The server has released its resources. A stray transport handle
      // must not keep a retired thread alive or delay its replacement.
      clearTimeout(deadline);
      deadline = setTimeout(terminate, 1000);
    } else if (event === "heartbeat") {
      // Heartbeats track the event loop, independent of long-lived SSE traffic.
      heartbeat();
      const now = Date.now();
      if (now - lastSweep >= 60_000) {
        for (const [key, until] of leases) if (until <= now) leases.delete(key);
        lastSweep = now;
      }
    } else if ("port" in event) {
      heartbeat();
      if (!signal.aborted) onReady(event);
    } else {
      leases.set(event.key, event.until);
    }
  };
  worker.on("message", handleMessage);
  try {
    await new Promise<void>(resolve => worker.once("exit", () => resolve()));
  } finally {
    clearTimeout(deadline);
    worker.off("message", handleMessage);
    signal.removeEventListener("abort", close);
    try {
      onUnavailable?.();
    } finally {
      if (!drained) {
        removeListenerRecord(listenerRecord(settings.shadowDir, options.scoped ? options.port : undefined), options.instance);
        if (leases.size) await recoverLeases(settings, leases);
      }
    }
  }
}

export function startHostedBridge(settings: LiveCompactSettings, options: HostedOptions = {}) {
  const stop = new AbortController();
  const { signal } = stop;
  const { onListening, onUnavailable, ...serverOptions } = options;
  const binding = {
    ...serverOptions,
    scoped: options.scoped ?? false,
    port: options.port ?? (options.scoped ? 0 : settings.gatewayPort),
    instance: options.instance ?? randomUUID(),
  };
  const ready = Promise.withResolvers<Endpoint>();
  // MCP may close while still waiting for another host to relinquish the port.
  void ready.promise.catch(() => {});
  signal.addEventListener("abort", () => ready.reject(signal.reason), { once: true });
  let bound = false;
  function onReady(endpoint: Endpoint) {
    if (endpoint.instance !== binding.instance || (binding.port !== 0 && endpoint.port !== binding.port)) {
      stop.abort(Error("Unexpected Bridge endpoint"));
      return;
    }
    binding.port = endpoint.port;
    try {
      onListening?.();
    } catch {
      stop.abort(Error("Bridge endpoint registration failed"));
      return;
    }
    bound = true;
    ready.resolve(endpoint);
  }
  async function supervise() {
    let backoff = 150;
    while (!signal.aborted) {
      const started = Date.now();
      try {
        await watchWorker(settings, binding, stop, onReady, onUnavailable);
      } catch {
        // Construction or recovery failures must leave MCP available.
      }
      if (signal.aborted) return;
      if (binding.scoped && !bound) {
        stop.abort(Error("Scoped Bridge failed to start"));
        return;
      }
      // Only the scoped launcher's children retain a stable instance ID.
      if (!binding.scoped) binding.instance = randomUUID();
      if (Date.now() - started > 10_000) backoff = 150;
      await delay(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(3000, backoff * 2);
    }
  }
  if (!binding.scoped) watchPluginRemoval(stop);
  const finished = Promise.resolve().then(supervise);
  return {
    ready: ready.promise,
    signal,
    close() {
      stop.abort();
      return finished;
    },
  };
}
