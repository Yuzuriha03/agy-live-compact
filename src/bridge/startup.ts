import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadSettings } from "../config/settings.js";
import { probeBridgeHealth, probeStartupCandidate } from "../surfaces/bridge-manager.js";
import type { LiveCompactSettings } from "../types.js";
import type { I18nKey } from "../i18n/en.js";
import { openClientEndpoint } from "./endpoint.js";
import { loginNode } from "./clients.js";
import { isPluginDisabled, startHostedBridge, startupPortReserved, verifyInstalledWorker, watchPluginRemoval } from "./host.js";
import { bridgeBundleDigest, clientScope, processExists, resolveInstalledBundlePath, withProfileLock } from "./lifecycle.js";
import { readStartupState, registrationPlatform, writeStartupState, type StartupRecord, type StartupState } from "./startup-state.js";
import { linuxLogin, linuxLoginDigest, linuxRegistration, notifyLinuxReady } from "./linux-login.js";
import { macLogin, macLoginDigest, macRegistration } from "./macos-login.js";
import { loginTaskDigest, windowsLogin } from "./windows-login.js";

const loginPlatform = process.platform;
const loginManagers = {
  win32: { manage: windowsLogin, digest: loginTaskDigest },
  linux: { manage: linuxLogin, digest: linuxLoginDigest },
  darwin: { manage: macLogin, digest: macLoginDigest },
};
const supportsStartup = Object.hasOwn(loginManagers, loginPlatform);
const { manage: manageLogin, digest: registrationDigest } =
  loginManagers[loginPlatform as keyof typeof loginManagers] ?? {};
const launchTimeout = 12_000;
// Keep the existing plain-text replies for older views and send a stable key
// so an open panel can translate a notice again after a language change.
const bridgeNotes = {
  bridgeRestart: loginPlatform === "linux" ? "已开启。请注销并重新登录 Linux 桌面，再打开 AGY。" : "已开启。完全退出并重新打开 AGY 后生效。",
  bridgeConflict: "当前用户已有其他模型地址或启动配置，无法开启 Bridge。",
  bridgeLegacy: "检测到旧版 Bridge 配置，请先恢复旧版设置。",
  bridgeDenied: "系统未允许为当前用户添加登录任务。",
  bridgeFailed: "Bridge 启动失败，已撤销本次更改。",
  bridgeChanged: "设置已在另一窗口更新。",
  bridgeDraining: "已关闭。现有会话可继续使用，退出 AGY 后释放连接。",
  bridgeReverted: "系统中的配置已更改，Bridge 已关闭。",
  bridgeRestoring: "正在恢复 Bridge。",
  off: "已关闭。",
} satisfies Partial<Record<I18nKey, string>>;

function installationHome(bundle: string) {
  const root = path.dirname(path.dirname(bundle));
  return path.resolve(root, "../../..");
}

// A path can be reused by a new installation. Only the same plugin directory
// may resume a preference saved when AGY disabled it.
function installationId(bundle: string) {
  const stat = fs.lstatSync(path.dirname(path.dirname(bundle)), { bigint: true });
  if (!stat.isDirectory()) throw Error("Plugin installation unavailable");
  return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
}

function installed(bundle: string) {
  const root = path.dirname(path.dirname(bundle));
  const plugins = path.join(installationHome(bundle), "config", "plugins");
  if (path.relative(path.dirname(root), plugins) !== "" || path.basename(path.dirname(bundle)) !== "dist") return false;
  try {
    const manifest = path.join(root, "plugin.json");
    return fs.lstatSync(root).isDirectory() && fs.lstatSync(bundle).isFile() &&
      fs.lstatSync(manifest).isFile() && JSON.parse(fs.readFileSync(manifest, "utf8")).name === "agy-live-compact";
  } catch {
    return false;
  }
}

export function canConfigureStartup(settings: LiveCompactSettings) {
  if (!supportsStartup || clientScope()) return false;
  const home = process.env.GEMINI_HOME || path.join(os.homedir(), ".gemini");
  const bundle = resolveInstalledBundlePath();
  if (!path.isAbsolute(settings.shadowDir) || !installed(bundle)) return false;
  if (path.relative(home, installationHome(bundle)) === "") return true;
  // Node resolves the entry through /private/var even when AGY supplies /var.
  try {
    return path.relative(fs.realpathSync(home), installationHome(bundle)) === "";
  } catch {
    return false;
  }
}

function ownState(dir: string) {
  const state = readStartupState(dir);
  if (state && state.phase !== "off" && (state.bundle !== resolveInstalledBundlePath() ||
      registrationPlatform(state) !== loginPlatform)) {
    throw Error("Another installation owns the Bridge preference");
  }
  return state;
}

async function turnOff(dir: string) {
  const state = { phase: "off", id: randomUUID() } as const;
  await writeStartupState(dir, state);
  return state;
}

function revisionOf(state: StartupState) {
  return state.phase === "off" ? state.id : state.revision ?? state.id;
}

function view(state: StartupState, messageKey?: keyof typeof bridgeNotes) {
  const message = messageKey && bridgeNotes[messageKey];
  return { enabled: state.phase === "on", revision: revisionOf(state), message, messageKey };
}

function url(state: StartupRecord) {
  return "http://127.0.0.1:" + state.port;
}

async function freePort() {
  const candidate = await openClientEndpoint();
  await candidate.close(Promise.resolve());
  return candidate.port;
}

async function ownedListener(state: StartupRecord) {
  const health = await probeBridgeHealth(state.port, undefined, state.dir);
  if (health.alive && health.owner === "startup" && health.instance === state.id) return health;
}

async function listening(state: StartupRecord) {
  return !!(await ownedListener(state));
}

async function startIfReleased(state: StartupRecord) {
  if (!await startupPortReserved(state.dir, state.port, state.id)) {
    await manageLogin("run", state);
  }
}

// Poll the current worker without invoking the OS login manager or changing
// the registration. Only the aggregate generation counts belong in the panel.
export async function bridgeActivity(settings: LiveCompactSettings) {
  if (!canConfigureStartup(settings) || isPluginDisabled()) throw Error("Bridge unavailable");
  const state = ownState(settings.shadowDir);
  if (state?.phase !== "on") return { enabled: false, revision: state ? revisionOf(state) : "new" };
  const health = await ownedListener(state);
  const activity = health && {
    mode: health.mode,
    layers: health.layers,
    received: health.receivedGenerations,
    successful: health.successfulGenerations,
    shortened: health.shortenedGenerations,
  };
  return { enabled: true, revision: revisionOf(state), activity };
}

// Registered tasks contain a copy of the launch command. Updating only the
// installed plugin would leave the old foreground launch in place at sign-in.
async function inspectRegistration(state: StartupRecord) {
  const digest = registrationDigest(state);
  if (state.taskDigest === digest) return manageLogin("inspect", state);
  const result = await manageLogin("upgrade", state);
  if (result === "published" || (state.macos && result === "owned")) {
    state.taskDigest = digest;
    await writeStartupState(state.dir, state);
  }
  return result;
}

async function waitForListener(state: StartupRecord, timeout: number, replacingPid?: number) {
  const deadline = Date.now() + timeout;
  do {
    if (!installed(state.bundle) || isPluginDisabled()) break;
    const health = await ownedListener(state);
    if (health && (!replacingPid || (health.pid !== replacingPid && health.liveUpgrade && !health.updateAvailable))) return;
    await delay(120);
  } while (Date.now() < deadline);
  throw Error("Bridge unavailable");
}

// Only the registration that owns the task may undo an uncommitted install.
// Once publishing starts the journal also covers a task removed by the user.
async function restore(state: StartupRecord, reason: "stop" | "disable" | "switch" = "stop") {
  if (state.phase === "registering" && loginPlatform === "win32") {
    const status = await manageLogin("inspect", state);
    if (status !== "owned" && status !== "published") return turnOff(state.dir);
  }
  // The App retains its original endpoint. Only a fresh switch action can
  // reactivate a draining listener; normal MCP startup resumes disabled plugins.
  const draining = reason === "switch" && state.macos && liveClients(state);
  const suspending = (reason === "disable" || draining) && state.installation && installed(state.bundle) &&
    installationId(state.bundle) === state.installation;
  const phase = suspending && !draining ? "pausing" : "restoring";
  await writeStartupState(state.dir, { ...state, phase });
  if (await manageLogin("remove", state) !== "absent") throw Error("Bridge login registration has changed");
  if (suspending) {
    const paused: StartupRecord = draining
      ? { ...state, phase: "draining", revision: randomUUID() }
      : { ...state, phase: "paused" };
    await writeStartupState(state.dir, paused);
    return paused;
  }
  return turnOff(state.dir);
}

async function enable(dir: string, paused?: StartupRecord) {
  if (fs.existsSync(path.join(dir, "bridge-setup-backup.json"))) {
    return view(await turnOff(dir), "bridgeLegacy");
  }
  const bundle = resolveInstalledBundlePath();
  const installation = installationId(bundle);
  if (paused && (paused.installation !== installation || paused.bundle !== bundle)) {
    return view(await turnOff(dir));
  }
  const reuse = paused && await listening(paused) ? paused : undefined;
  const state: StartupRecord = {
    id: paused?.id ?? randomUUID(), dir, node: reuse?.node ?? loginNode(), bundle, installation,
    port: paused?.port ?? await freePort(), phase: "registering",
  };
  if (paused?.revision) state.revision = randomUUID();
  if (loginPlatform === "linux") state.linux = await linuxRegistration();
  if (loginPlatform === "darwin") state.macos = reuse?.macos ?? macRegistration();
  state.taskDigest = registrationDigest(state);
  await writeStartupState(dir, state);
  try {
    if (await manageLogin(reuse ? "resume" : "install", state) !== "owned") {
      return view(await turnOff(dir), "bridgeConflict");
    }
    await waitForListener(state, launchTimeout);
    state.phase = "publishing";
    await writeStartupState(dir, state);
    if (await manageLogin("publish", state) !== "published") return view(await restore(state), "bridgeConflict");
    await waitForListener(state, 3500);
    state.phase = "on";
    await writeStartupState(dir, state);
    return view(state, process.env.CLOUD_CODE_URL === url(state) ? undefined : "bridgeRestart");
  } catch (error) {
    const off = await restore(state);
    return view(off, (error as NodeJS.ErrnoException).code === "EACCES"
      ? "bridgeDenied"
      : "bridgeFailed");
  }
}

export async function bridgePreference(
  settings: LiveCompactSettings, change?: { enabled: boolean; revision: string },
) {
  const dir = settings.shadowDir;
  if (!canConfigureStartup(settings) || isPluginDisabled()) throw Error("Plugin settings unavailable");
  const initial = { enabled: false, revision: "new", message: undefined };
  if (!change) {
    const state = ownState(dir);
    if (!state) return initial;
    if (state.phase === "off") return view(state);
  }
  return withProfileLock(dir, async () => {
    if (!canConfigureStartup(settings) || isPluginDisabled()) throw Error("Plugin settings unavailable");
    const state = ownState(dir);
    if (!state) return change?.enabled && change.revision === initial.revision ? enable(dir) : initial;
    if (state.phase === "paused" || state.phase === "draining") {
      if (change?.revision === revisionOf(state)) return change.enabled ? enable(dir, state) : view(await turnOff(dir));
      return view(state);
    }
    if (state.phase !== "off" && state.phase !== "on") return view(await restore(state));
    if (change && change.revision !== revisionOf(state)) return view(state, "bridgeChanged");
    if (state.phase === "off") return change?.enabled ? enable(dir) : view(state);
    if (change?.enabled === false) {
      const off = await restore(state, "switch");
      return view(off, process.env.CLOUD_CODE_URL === url(state) ? "bridgeDraining" : "off");
    }
    const registration = await inspectRegistration(state);
    if (registration !== "published" && !(state.macos && registration === "owned")) {
      return view(await restore(state), "bridgeReverted");
    }
    if (!await listening(state)) {
      await startIfReleased(state);
      return view(state, "bridgeRestoring");
    }
    if (registration === "owned" && await manageLogin("publish", state) !== "published") {
      return view(await restore(state), "bridgeReverted");
    }
    return view(state, process.env.CLOUD_CODE_URL !== url(state) ? "bridgeRestart" : undefined);
  }, 20_000);
}

// The MCP process is a child of the AGY language service. That service keeps
// its original environment even after disabling the plugin closes MCP stdio.
function trackClient(state: StartupRecord) {
  const pid = process.ppid;
  if (!Number.isSafeInteger(pid) || pid < 2 || process.env.CLOUD_CODE_URL !== url(state)) return;
  const marker = path.join(state.dir, "bridge-user-" + state.id + "-" + pid);
  try {
    fs.writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
  } catch {
    // Several MCP sessions can belong to one language service.
  }
}

function liveClients(state: StartupRecord) {
  const prefix = "bridge-user-" + state.id + "-";
  let live = false;
  for (const name of fs.readdirSync(state.dir)) {
    if (!name.startsWith(prefix)) continue;
    const pid = name.slice(prefix.length);
    if (!/^[1-9]\d*$/.test(pid)) continue;
    if (processExists(Number(pid))) live = true;
    else fs.rmSync(path.join(state.dir, name), { force: true });
  }
  return live;
}

// Only pre-upgrade sign-in owners need an MCP-assisted handoff. New owners
// supervise changes themselves, including while Antigravity is closed.
async function adoptPreviousBridge(settings: LiveCompactSettings, state: StartupRecord, signal: AbortSignal) {
  const { dir, port, id } = state;
  const digest = await verifyInstalledWorker(settings, port, id, signal);
  while (!signal.aborted) {
    const current = ownState(dir);
    if (current?.phase !== "on" || current.id !== id || current.port !== port || isPluginDisabled()) return;
    const live = await probeStartupCandidate(port, dir, id);
    if (!live.alive || live.owner !== "startup" || live.instance !== id || (live.liveUpgrade && !live.missingRecord) ||
        !live.pid || !live.workerStartedAt || !live.bundleDigest || !/^[a-f0-9]{64}$/.test(live.bundleDigest)) return;
    if (live.activeRequests === 0 && (live.idleMs ?? 0) >= 1500) {
      const handoff = {
        pid: live.pid, startedAt: live.workerStartedAt, digest,
        workerDigest: live.bundleDigest, missingRecord: !!live.missingRecord,
      };
      const result = await withProfileLock(dir, async () => {
        if (signal.aborted || isPluginDisabled() || digest !== bridgeBundleDigest()) return;
        const latest = ownState(dir);
        if (latest?.phase !== "on" || latest.id !== id || latest.port !== port) return;
        return windowsLogin("retire-old", latest, handoff);
      }, 20_000);
      if (result === "retired") {
        await waitForListener(current, launchTimeout, handoff.pid);
        return;
      }
      if (result !== "busy") return;
    }
    await delay(1000, undefined, { signal });
  }
}

/** A configured global installation uses one owner across App restarts. */
export function startupCompanion(settings: LiveCompactSettings) {
  if (!canConfigureStartup(settings)) return;
  const dir = settings.shadowDir;
  if (fs.existsSync(path.join(dir, "bridge-setup-backup.json"))) return;
  const stop = new AbortController();
  watchPluginRemoval(stop);
  async function connect() {
    const state = ownState(dir);
    if (!state || state.phase === "off") return;
    trackClient(state);
    if (state.phase === "draining") return;
    // A normal App launch already has its verified sign-in owner. Keep the
    // OS registration manager off this path, including repeated MCP starts.
    if (state.phase === "on" && state.taskDigest === registrationDigest(state) &&
        process.env.CLOUD_CODE_URL === url(state)) {
      const owner = await probeStartupCandidate(state.port, dir, state.id);
      if (owner.alive && owner.instance === state.id && owner.owner === "startup" &&
          owner.liveUpgrade && !owner.missingRecord) return;
      if (!owner.alive && await startupPortReserved(dir, state.port, state.id)) return;
    }
    if (stop.signal.aborted) return;
    const legacy = await withProfileLock(dir, async () => {
      let current = ownState(dir);
      if (current?.id !== state.id || current.phase === "off" || current.phase === "draining" || stop.signal.aborted ||
          isPluginDisabled() || !installed(state.bundle)) return;
      if (current.phase === "pausing") current = await restore(current, "disable");
      if (current.phase === "paused") {
        await enable(dir, current);
      } else if (current.phase === "on") {
        const registration = await inspectRegistration(current);
        if (registration !== "published" && !(current.macos && registration === "owned")) {
          await restore(current);
          return;
        }
        const existing = await probeStartupCandidate(current.port, dir, current.id);
        if (!existing.alive) await startIfReleased(current);
        else if (existing.owner === "startup" && existing.instance === current.id &&
                 (!existing.liveUpgrade || existing.missingRecord)) return current;
      } else if (current.phase !== "off") {
        await restore(current);
      }
    }, 20_000);
    if (legacy && loginPlatform === "win32") await adoptPreviousBridge(settings, legacy, stop.signal);
  }
  const connected = connect().catch(() => {});
  return { signal: stop.signal, close() { stop.abort(); return connected; } };
}

async function finishRegistration(state: StartupRecord, pause = false) {
  // The settings view can be closed mid-write. Retry while its lock is held.
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const existing = readStartupState(state.dir);
      if (!existing || existing.phase === "off" || existing.id !== state.id) return;
      await withProfileLock(state.dir, async () => {
        const current = readStartupState(state.dir);
        if (!current || current.phase === "off" || current.id !== state.id || current.bundle !== state.bundle) return;
        if (pause && !isPluginDisabled()) return;
        if (current.phase === "draining") {
          await turnOff(current.dir);
        } else if (current.phase === "paused") {
          if (!pause && !installed(current.bundle)) await turnOff(current.dir);
        } else {
          await restore(current, pause ? "disable" : "stop");
        }
      });
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await delay(1000);
    }
  }
}

// Keep the same four-attempt recovery policy even though the task no longer
// waits in PowerShell. Normal shutdown (including pass-through drain) ends it.
export async function superviseLoginBridge(id: string | undefined, dir: string | undefined) {
  if (!supportsStartup || !dir || !path.isAbsolute(dir) || !id) return;
  for (let attempt = 0; attempt < 4; attempt++) {
    const state = ownState(dir);
    if (!state || state.phase === "off" || state.id !== id || state.node !== process.execPath) return;
    if (attempt && (await listening(state) || await startupPortReserved(dir, state.port, id))) return;
    const success = await new Promise<boolean>(resolve => {
      const child = spawn(process.execPath, ["--no-warnings", state.bundle, "bridge-login", id, dir], {
        cwd: dir, windowsHide: true, stdio: "ignore",
      });
      child.once("error", () => resolve(false));
      child.once("exit", code => resolve(code === 0));
    });
    if (success) return;
    if (attempt === 3) {
      if (!await startupPortReserved(dir, state.port, id)) await finishRegistration(state);
    } else await delay(1000);
  }
}

export async function runLoginBridge(id: string | undefined, dir: string | undefined) {
  if (!supportsStartup || !dir || !path.isAbsolute(dir) || !id) return;
  const state = ownState(dir);
  if (!state || state.phase === "off" || state.id !== id || state.node !== process.execPath) return;
  if (!installed(state.bundle) || isPluginDisabled() || state.phase === "restoring" ||
      state.phase === "paused" || state.phase === "pausing" || state.phase === "draining") {
    await finishRegistration(state, installed(state.bundle) && isPluginDisabled());
    return;
  }
  // The task starts in its own login environment, without AGY's working directory.
  process.chdir(dir);
  process.env.SPINE_SHADOW_DIR = dir;
  process.env.GEMINI_HOME = installationHome(state.bundle);
  const stop = new AbortController();
  let disabled = false;
  watchPluginRemoval(stop, () => { disabled = true; });
  const { signal } = stop;
  let retire = false;
  let address;
  let worker;
  try {
    try {
      address = await openClientEndpoint(state.port);
    } catch (error) {
      if (!await listening(state) && !await startupPortReserved(dir, state.port, id)) throw error;
      return;
    }
    const settings = loadSettings(process.env, true);
    worker = startHostedBridge(settings, {
      owner: "startup", watchInstallation: false, instance: state.id,
      port: state.port, endpoint: address,
    });
    await Promise.race([worker.ready, delay(launchTimeout, undefined, { signal, ref: false })
      .then(() => { throw Error("Bridge startup timed out"); })]);
    if (state.linux?.manager === "systemd") await notifyLinuxReady();
    retire = true;
    if (state.phase === "on") {
      // launchd starts each GUI session with a fresh environment. Only the
      // verified listener can republish the endpoint after login.
      const status = state.macos ? await withProfileLock(dir, async () => {
        const current = ownState(dir);
        if (current?.phase !== "on" || current.id !== id || isPluginDisabled()) return;
        return manageLogin("publish", current);
      }, 20_000) : await manageLogin("inspect", state);
      if (status !== "published") return;
    }
    let nextSweep = Date.now() + 60_000;
    let transitionalSince: number | undefined;
    while (!signal.aborted && !worker.signal.aborted) {
      const current = ownState(dir);
      if (!current || current.phase === "off" || current.id !== id) break;
      if (current.phase === "restoring" && !current.macos) break;
      if (current.phase === "on" && disabled) {
        disabled = false;
        await finishRegistration(state, true);
        continue;
      }
      if (current.phase === "paused" && !liveClients(state)) {
        retire = false;
        return;
      }
      if (current.phase === "draining" && !liveClients(state)) break;
      if (current.phase === "on" || current.phase === "paused" || current.phase === "draining") {
        transitionalSince = undefined;
      } else {
        transitionalSince ??= Date.now();
        if (Date.now() - transitionalSince > launchTimeout + 15_000) break;
      }
      if (Date.now() >= nextSweep) {
        liveClients(state);
        nextSweep = Date.now() + 60_000;
      }
      await delay(400);
    }
  } finally {
    stop.abort();
    try {
      if (retire) await finishRegistration(state);
      if (worker) while (liveClients(state)) await delay(800);
    } finally {
      if (address) await address.close(worker?.close() ?? Promise.resolve());
    }
  }
}
