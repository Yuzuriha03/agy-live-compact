import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { openSpineStore } from "../storage/shadow-db.js";
import { startSpineBridge, type BridgeServerOptions } from "../surfaces/spine-bridge.js";
import type { LiveCompactSettings } from "../types.js";
import { BRIDGE_DRAIN_MS, listenerRecord, processExists, publishListenerRecord, removeListenerRecord } from "./lifecycle.js";
import { openClientEndpoint, privateWorkerChannel } from "./endpoint.js";

type PublicEndpoint = Awaited<ReturnType<typeof openClientEndpoint>>;

interface HostedOptions {
  owner?: "startup";
  watchInstallation?: boolean;
  port?: number;
  codeAssistUpstream?: string;
  geminiApiUpstream?: string;
  scoped?: boolean;
  endpoint?: PublicEndpoint;
  instance?: string;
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

// The public socket outlives worker recovery. A slow HTTP reply must not
// start a competing supervisor or cause it to roll back a live registration.
export async function startupPortReserved(dir: string, port: number, instance: string) {
  const owner = liveOwner(dir, port);
  return !!owner && owner.endsWith(":" + instance) && !await portAvailable(port);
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
  const { options } = workerData as { options: BridgeServerOptions & Endpoint & { owner?: "startup" } };
  const { owner, ...bridgeOptions } = options;
  const stop = new AbortController();
  const { signal } = stop;
  const heartbeat = () => channel.postMessage("heartbeat");
  channel.on("message", command => {
    if (command === "close") stop.abort();
    if (command === "ping") heartbeat();
  });
  channel.once("close", () => stop.abort());
  const pulse = setInterval(heartbeat, 1000);
  try {
    const server = await startSpineBridge({
      ...bridgeOptions,
      hosted: owner ?? true,
      onLease: (key, until) => channel.postMessage({ key, until }),
    });
    // An update drains established streams without the uninstall deadline.
    // The owner routes new sockets to the replacement before sending retire.
    channel.on("message", command => {
      if (command === "retire") server.close();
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

interface BridgeBuild {
  digest: string;
  source: Buffer;
}

function installedBuild(): BridgeBuild {
  const source = readFileSync(new URL(import.meta.url));
  return { source, digest: createHash("sha256").update(source).digest("hex") };
}

function installationStamp() {
  try {
    const stat = lstatSync(new URL(import.meta.url), { bigint: true });
    if (stat.isFile() && stat.size > 0) return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  } catch {
    // An updater can temporarily remove the entry while swapping directories.
  }
}

// Probe the candidate over its own private pipe, before publishing any PID
// record or routing the first public connection to it.
async function workerHealth(socketPath: string, instance: string, digest: string, owner: string) {
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    http.get({ socketPath, path: "/healthz", agent: false, signal: AbortSignal.timeout(4000) }, resolve)
      .once("error", reject);
  });
  let body = "";
  for await (const chunk of response) {
    body += chunk;
    if (body.length > 16384) throw Error("Invalid Bridge health response");
  }
  const status = JSON.parse(body);
  if (response.statusCode !== 200 || status.ok !== true || status.service !== "agy-live-compact-bridge" ||
      status.pid !== process.pid || status.instance !== instance || status.owner !== owner ||
      status.bundleDigest !== digest || status.liveUpgrade !== true || !Number.isFinite(Date.parse(status.workerStartedAt)) ||
      !Number.isSafeInteger(status.activeRequests) || status.activeRequests < 0) {
    throw Error("Unexpected Bridge worker");
  }
  return { startedAt: String(status.workerStartedAt), busy: status.activeRequests > 0 };
}

type Binding = Omit<HostedOptions, "endpoint" | "watchInstallation"> & Endpoint;

function launchWorker(
  settings: LiveCompactSettings, binding: Binding, address: PublicEndpoint | undefined,
  build: BridgeBuild, signal: AbortSignal,
) {
  const channel = privateWorkerChannel();
  const { socketPath } = channel;
  const { instance, port } = binding;
  const owner = binding.owner ?? (binding.scoped ? "client" : "mcp");
  const leases = new Map<string, number>();
  const listening = Promise.withResolvers<void>();
  // Run exactly the bytes we hashed. Retain the previous image in memory so
  // rollback and crash recovery also work while dist is only partially written.
  let worker: Worker;
  try {
    worker = new Worker(new URL("data:text/javascript;base64," + build.source.toString("base64")), {
      workerData: { role: "agy-live-compact-bridge", options: { ...binding, socketPath, bundleDigest: build.digest } },
      execArgv: ["--no-warnings"],
      stdout: true,
      stderr: true,
    });
  } catch (error) {
    channel.remove();
    throw error;
  }
  worker.stdout.resume();
  worker.stderr.resume();
  worker.on("error", () => { /* Exit below owns cleanup, including a failed import. */ });
  const terminate = () => { void worker.terminate().catch(() => {}); };
  let bound = false;
  let drained = false;
  let exited = false;
  let deadline = setTimeout(terminate, 10_000);
  let lastSweep = Date.now();
  function checkPulse() {
    // A suspended or heavily loaded host can process the timer before a
    // queued heartbeat. Give the worker one turn to answer before dropping
    // its sockets. A genuinely stuck worker still has a bounded deadline.
    if (exited || drained || signal.aborted) return;
    deadline = setTimeout(terminate, 1000);
    worker.postMessage("ping");
  }
  function heartbeat() {
    if (!bound || signal.aborted || drained) return;
    clearTimeout(deadline);
    deadline = setTimeout(checkPulse, 4000);
  }
  const close = () => {
    if (drained || exited) return;
    clearTimeout(deadline);
    deadline = setTimeout(terminate, BRIDGE_DRAIN_MS + 1000);
    worker.postMessage("close");
  };
  signal.addEventListener("abort", close, { once: true });
  worker.on("message", (event: WorkerEvent) => {
    if (event === "drained") {
      drained = true;
      clearTimeout(deadline);
      deadline = setTimeout(terminate, 1000);
    } else if (event === "heartbeat") {
      heartbeat();
      const now = Date.now();
      if (now - lastSweep >= 60_000) {
        for (const [key, expiry] of leases) if (expiry <= now) leases.delete(key);
        lastSweep = now;
      }
    } else if ("port" in event) {
      if (event.port !== port || event.instance !== instance) return terminate();
      bound = true;
      // A worker may stall immediately after bind, before its first periodic pulse.
      heartbeat();
      listening.resolve();
    } else if (event.until === 0) {
      leases.delete(event.key);
    } else {
      leases.set(event.key, event.until);
    }
  });
  const finished = new Promise<void>(resolve => worker.once("exit", () => {
    exited = true;
    clearTimeout(deadline);
    signal.removeEventListener("abort", close);
    listening.reject(Error("Bridge worker failed to bind"));
    address?.onUnavailable(socketPath);
    channel.remove();
    resolve();
  })).then(async () => {
    // The HTTP worker may drain normally after recovering a crashed planner.
    // Release only leases whose owning planner never confirmed cleanup.
    if (leases.size) await recoverLeases(settings, leases, instance).catch(() => {});
  });
  const health = () => workerHealth(socketPath, instance, build.digest, owner);
  return {
    build, socketPath, instance, finished, health,
    ready: listening.promise.then(health),
    get exited() { return exited; },
    retire: () => worker.postMessage("retire"),
    terminate,
  };
}

type HostedWorker = ReturnType<typeof launchWorker>;

// Older sign-in owners cannot stage an upgrade themselves. A new MCP host
// must first prove the replacement can start with this profile and port.
export async function verifyInstalledWorker(settings: LiveCompactSettings, port: number, instance: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const build = installedBuild();
  const worker = launchWorker(settings, { owner: "startup", port, instance }, undefined, build, signal);
  try {
    await worker.ready;
    signal.throwIfAborted();
    await worker.health();
    return build.digest;
  } finally {
    worker.terminate();
    await worker.finished;
  }
}

export function startHostedBridge(settings: LiveCompactSettings, options: HostedOptions = {}) {
  const stop = new AbortController();
  const { signal } = stop;
  const { endpoint, watchInstallation, ...serverOptions } = options;
  const binding: Binding = {
    ...serverOptions,
    scoped: options.scoped ?? false,
    port: endpoint?.port ?? options.port ?? settings.gatewayPort,
    instance: options.instance ?? randomUUID(),
  };
  const ready = Promise.withResolvers<Endpoint>();
  void ready.promise.catch(() => {});
  const pidFile = listenerRecord(settings.shadowDir, binding.scoped ? binding.port : undefined);
  let active: HostedWorker | undefined;
  const workers = new Set<HostedWorker>();
  signal.addEventListener("abort", () => {
    ready.reject(signal.reason);
    if (active) removeListenerRecord(pidFile, active.instance);
  }, { once: true });

  function launch(address: PublicEndpoint, build: BridgeBuild) {
    signal.throwIfAborted();
    const worker = launchWorker(settings, binding, address, build, signal);
    workers.add(worker);
    void worker.finished.then(() => {
      workers.delete(worker);
      if (active === worker) removeListenerRecord(pidFile, worker.instance);
    });
    return worker;
  }

  function activate(address: PublicEndpoint, worker: HostedWorker, startedAt: string) {
    signal.throwIfAborted();
    if (worker.exited) throw Error("Bridge worker stopped during startup");
    publishListenerRecord(pidFile, binding.port, "127.0.0.1", worker.instance, startedAt);
    const previous = active;
    active = worker;
    address.onListening(worker.socketPath);
    previous?.retire();
    ready.resolve({ port: binding.port, instance: worker.instance });
  }

  async function serve(address: PublicEndpoint) {
    let good: BridgeBuild | undefined;
    let previous: BridgeBuild | undefined;
    let retryAt = 0;
    let retryDelay = 5000;
    let activatedAt = 0;
    let stamp: string | undefined;
    let backoff = 150;
    const wait = (ms: number) => delay(ms, undefined, { signal }).catch(() => {});
    function deferUpgrade(failedStamp: string | undefined) {
      stamp = failedStamp;
      retryAt = performance.now() + retryDelay;
      retryDelay = Math.min(300_000, retryDelay * 2);
    }
    while (!signal.aborted) {
      if (!active || active.exited) {
        if (active) {
          await active.finished;
          if (previous && performance.now() - activatedAt < 10_000) {
            deferUpgrade(stamp);
            good = previous;
          }
          previous = undefined;
          active = undefined;
          if (!endpoint) binding.instance = randomUUID();
          await wait(backoff);
        }
        if (signal.aborted) return;
        let worker: HostedWorker | undefined;
        try {
          worker = launch(address, good ?? installedBuild());
          const status = await worker.ready;
          activate(address, worker, status.startedAt);
          good = worker.build;
          activatedAt = performance.now();
          backoff = 150;
        } catch {
          worker?.terminate();
          if (!good && endpoint) throw Error("Bridge startup failed");
          await wait(backoff);
          backoff = Math.min(3000, backoff * 2);
        }
        continue;
      }

      const running = active;
      await wait(500);
      if (running.exited || signal.aborted) continue;
      if (previous && performance.now() - activatedAt >= 10_000) {
        previous = undefined;
        retryDelay = 5000;
      }
      const changed = installationStamp();
      if (!changed || (changed === stamp && (!retryAt || performance.now() < retryAt))) continue;
      await wait(350);
      if (signal.aborted || running.exited || installationStamp() !== changed || isPluginDisabled()) continue;
      let candidate: HostedWorker | undefined;
      try {
        const build = installedBuild();
        if (build.digest === running.build.digest) {
          stamp = changed;
          retryAt = 0;
          continue;
        }
        if ((await running.health()).busy) continue;
        candidate = launch(address, build);
        await candidate.ready;
        // A quick second check catches workers that fail immediately after bind.
        await wait(250);
        if (signal.aborted || running.exited || installationStamp() !== changed || isPluginDisabled()) continue;
        const status = await candidate.health();
        if ((await running.health()).busy || installationStamp() !== changed) continue;
        activate(address, candidate, status.startedAt);
        previous = running.build;
        good = candidate.build;
        activatedAt = performance.now();
        retryAt = 0;
        stamp = changed;
      } catch {
        deferUpgrade(changed);
      } finally {
        if (candidate && candidate !== active) candidate.terminate();
      }
    }
  }

  async function supervise() {
    let address = endpoint;
    try {
      while (!signal.aborted && !address) {
        await waitForOwnerRelease(settings.shadowDir, binding.port, signal);
        if (signal.aborted) return;
        try {
          address = await openClientEndpoint(binding.port);
        } catch {
          // Another AGY process acquired the port first.
          await delay(400, undefined, { signal }).catch(() => {});
        }
      }
      if (address) await serve(address);
    } catch (error) {
      stop.abort(error);
    } finally {
      const stopped = Promise.all([...workers].map(worker => worker.finished)).then(() => {});
      if (!endpoint && address) await address.close(stopped);
      else await stopped;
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
