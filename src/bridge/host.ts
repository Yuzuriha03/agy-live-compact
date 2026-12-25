import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { openSpineStore } from "../storage/shadow-db.js";
import { startSpineBridge } from "../surfaces/spine-bridge.js";
import type { LiveCompactSettings } from "../types.js";
import { BRIDGE_DRAIN_MS, listenerRecord, processExists, removeListenerRecord } from "./lifecycle.js";

interface HostedOptions {
  owner?: "startup";
  watchInstallation?: boolean;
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
  const plugins = dirname(root);
  const profile = dirname(plugins);
  const installed = basename(plugins) === "plugins" && basename(profile) === "config";
  const pluginRoot = process.env.PLUGIN_ROOT;
  const knownRoot = installed || (!!pluginRoot && relative(root, pluginRoot) === "") || existsSync(manifest);
  try {
    if (realpathSync(entry) !== realpathSync(fileURLToPath(import.meta.url))) return;
  } catch {
    return;
  }

  function readPlugin() {
    try {
      const name: unknown = JSON.parse(readFileSync(manifest, "utf8").replace(/^\uFEFF/, "")).name;
      if (typeof name !== "string" || !name) return;
      // AGY keys installed plugins by directory, including Marketplace IDs.
      // Workspace copies may use a different name and have no profile.
      return installed && name === "agy-live-compact"
        ? disabledReader(join(profile, "config.json"), basename(root))
        : () => false;
    } catch {
      // AGY may still be staging the manifest when the MCP process starts.
      return;
    }
  }
  return { entry, manifest, knownRoot, readPlugin };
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
        const plugins = JSON.parse(readFileSync(file, "utf8"))?.plugins;
        disabled = !!plugins && !Array.isArray(plugins) && Object.hasOwn(plugins, name) && plugins[name]?.enabled === false;
        stamp = revision;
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
  return pluginFiles()?.readPlugin()?.() ?? false;
}

export function watchPluginRemoval(stop: AbortController, onDisabled?: () => void) {
  if (stop.signal.aborted) return;
  const files = pluginFiles();
  if (!files) return;
  const { entry, manifest, knownRoot, readPlugin } = files;
  let disabled = readPlugin();
  if (!onDisabled && disabled?.()) {
    // The launcher installs its abort listener immediately after this call.
    queueMicrotask(() => stop.abort());
    return;
  }

  const started = performance.now();
  let missingSince: number | undefined;
  const timer = setInterval(() => {
    disabled ??= readPlugin();
    if (!disabled && !knownRoot) {
      // Do not treat an unpackaged standalone bundle as an uninstall.
      if (performance.now() - started >= 2000) clearInterval(timer);
      return;
    }
    // Before discovery, only loss of the verified entry proves removal.
    if (existsSync(entry) && (!disabled || existsSync(manifest))) {
      missingSince = undefined;
      if (disabled?.()) {
        if (onDisabled) onDisabled();
        else stop.abort();
      }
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
    if (info.port === port && info.host === "127.0.0.1" && typeof info.instance === "string" &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(info.instance) && processExists(info.pid)) {
      return info.pid + ":" + info.instance;
    }
  } catch {
    // Missing or stale metadata cannot decide who owns the socket.
  }
}

// A bind never contacts another listener. Release it immediately; only the
// worker's subsequent bind can establish ownership and publish a record.
async function portAvailable(port: number) {
  const listener = createServer(socket => socket.destroy());
  try {
    listener.listen({ host: "127.0.0.1", port, exclusive: true });
    await once(listener, "listening");
    return true;
  } catch {
    return false;
  } finally {
    if (listener.listening) listener.close();
  }
}

// Keep contenders out of the store. Check for a released owner every half
// second and allow a real bind every few seconds in case the PID was reused.
async function waitForOwnerRelease(dir: string, port: number, signal: AbortSignal) {
  let owner = liveOwner(dir, port);
  let nextBind = performance.now() + 4000 + Math.random() * 1000;
  while (!signal.aborted) {
    if (!owner || performance.now() >= nextBind) {
      if (await portAvailable(port)) return;
      nextBind = performance.now() + 4000 + Math.random() * 1000;
    }
    await delay(400 + Math.random() * 200, undefined, { signal }).catch(() => {});
    if (signal.aborted) return;
    const current = liveOwner(dir, port);
    if (current !== owner) nextBind = performance.now() + 4000 + Math.random() * 1000;
    owner = current;
  }
}

export async function runBridgeWorker(): Promise<void> {
  const channel = parentPort;
  if (!channel) throw Error("Bridge worker requires its host");
  const { options } = workerData as { options: HostedOptions & Endpoint };
  const { owner, ...bridgeOptions } = options;
  const stop = new AbortController();
  const { signal } = stop;
  channel.once("message", () => stop.abort());
  channel.once("close", () => stop.abort());
  const pulse = setInterval(() => channel.postMessage("heartbeat"), 1000);
  try {
    const server = await startSpineBridge({
      ...bridgeOptions,
      hosted: owner ?? true,
      onLease: (key, until) => channel.postMessage({ key, until }),
    });
    try {
      const address = server.address();
      if (!address) throw Error("Bridge did not bind a local endpoint");
      if (!signal.aborted) {
        channel.postMessage({ port: typeof address === "string" ? options.port : address.port, instance: server.instance });
        await once(server, "close", { signal });
      }
    } finally {
      await server.closeAll(BRIDGE_DRAIN_MS);
      channel.postMessage("drained");
    }
  } catch (error) {
    // A racing owner or an unrelated listener won. Retry in the host so a
    // waiting worker never starts serving an outdated copy after an upgrade.
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") return;
    if (!signal.aborted || (error as Error).name !== "AbortError") throw error;
  } finally {
    clearInterval(pulse);
    channel.close();
  }
}

async function recoverLeases(settings: LiveCompactSettings, leases: Map<string, number>, instance: string) {
  const store = await openSpineStore(settings.shadowDir, settings.shadowMaxBytes);
  try {
    for (const [key, until] of leases) {
      try {
        store.releaseGatewayLease(key, until, instance);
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
    workerData: { role: "agy-live-compact-bridge", options },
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
  // Allow for SQLite's 5s busy wait and initialization. A responsive event
  // loop alone cannot establish that the listener finished starting.
  let listening = false;
  let deadline = setTimeout(terminate, 10_000);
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
      if (!listening) return;
      // Heartbeats track the event loop, independent of long-lived SSE traffic.
      heartbeat();
      const now = Date.now();
      if (now - lastSweep >= 60_000) {
        for (const [key, until] of leases) if (until <= now) leases.delete(key);
        lastSweep = now;
      }
    } else if ("port" in event) {
      if (signal.aborted || drained) return;
      listening = true;
      heartbeat();
      onReady(event);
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
        if (leases.size) await recoverLeases(settings, leases, options.instance);
      }
    }
  }
}

export function startHostedBridge(settings: LiveCompactSettings, options: HostedOptions = {}) {
  const stop = new AbortController();
  const { signal } = stop;
  const { onListening, onUnavailable, watchInstallation, ...serverOptions } = options;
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
      if (!binding.socketPath && !binding.scoped && binding.port !== 0) {
        await waitForOwnerRelease(settings.shadowDir, binding.port, signal);
        if (signal.aborted) return;
      }
      const started = Date.now();
      try {
        await watchWorker(settings, binding, stop, onReady, onUnavailable);
      } catch {
        // Construction or recovery failures must leave MCP available.
      }
      if (signal.aborted) return;
      if ((binding.scoped || binding.socketPath) && !bound) {
        stop.abort(Error("Scoped Bridge failed to start"));
        return;
      }
      // An owner retaining the public socket keeps its identity across worker restarts.
      if (!binding.scoped && !binding.socketPath) binding.instance = randomUUID();
      if (Date.now() - started > 10_000) backoff = 150;
      await delay(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(3000, backoff * 2);
    }
  }
  if (!binding.scoped && watchInstallation !== false) watchPluginRemoval(stop);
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
