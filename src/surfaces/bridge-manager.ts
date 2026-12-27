import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { bridgeBundleDigest, clientScope, listenerRecord, processExists, resolveInstalledBundlePath, withProfileLock } from "../bridge/lifecycle.js";
import { ideSettingsPaths, parseIdeSettings } from "../bridge/ide-settings.js";
import { safeOrigin } from "../bridge/proxy.js";
import { startupPort } from "../bridge/startup-state.js";
import { resolveSpineHome } from "../config/settings.js";
import type { LiveCompactSettings } from "../types.js";

export interface BridgeHealthStatus {
  alive: boolean;
  port: number;
  owner?: "mcp" | "client" | "startup" | "daemon";
  pid?: number;
  version?: string;
  mode?: string;
  layers?: Pick<LiveCompactSettings, "localCut" | "ingressOffload" | "stageFold">;
  codeAssistUpstream?: string;
  proxyRoute?: string;
  instance?: string;
  activeRequests?: number;
  workerStartedAt?: string;
  receivedRequests?: number;
  receivedGenerations?: number;
  generationRequests?: number;
  successfulGenerations?: number;
  shortenedGenerations?: number;
  idleMs?: number;
  updateAvailable?: boolean;
  liveUpgrade?: boolean;
  bundleDigest?: string;
  missingRecord?: boolean;
  upstreamDigest?: string;
}

export async function probeBridgeHealth(
  port: number, timeoutMs = 4000, shadowDir = resolveSpineHome()
): Promise<BridgeHealthStatus> {
  return probeListener(port, timeoutMs, shadowDir);
}

// Both v1.3.0 builds loaded by a legacy host after heartbeat recovery reported
// liveUpgrade but left PID publication to a host that could not publish it.
// Only the login migration may consider this unverified candidate. Windows
// must independently identify the listening process before any handoff.
const mixedWorkerDigests = new Set([
  "ab3baf98ad65896a80d644d3f09386aeb785bc332293eff5967ee4d3066809e6",
  "28dd07bac96c2105b3153083d69f357ef4cd3b776f582c0ea28e6303c0d59f7e",
]);

export function probeStartupCandidate(port: number, dir: string, instance: string) {
  return probeListener(port, 1500, dir, undefined, instance);
}

async function probeListener(
  port: number, timeoutMs: number, shadowDir: string, legacyAgent?: http.Agent, startupId?: string,
): Promise<BridgeHealthStatus> {
  const offline = { alive: false, port };
  let record: { pid: number; port: number; instance?: string; host?: string; startedAt?: string } | undefined;
  try {
    const scoped = clientScope();
    record = JSON.parse(fs.readFileSync(listenerRecord(shadowDir, scoped?.port), "utf8"));
    if (!record || (scoped && (record.instance !== scoped.instance || legacyAgent))) return offline;
    if (record.port !== port || !processExists(record.pid)) return offline;
    if (legacyAgent && (scoped || record.pid === process.pid || record.instance !== undefined ||
        record.host !== "127.0.0.1" || !validTimestamp(record.startedAt))) return offline;
  } catch (error) {
    if (!startupId || (error as NodeJS.ErrnoException).code !== "ENOENT") return offline;
    record = undefined;
  }
  return new Promise(resolve => {
    const req = http.get({
      host: "127.0.0.1", port, path: "/healthz", agent: legacyAgent ?? false, signal: AbortSignal.timeout(timeoutMs),
    }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 16384) {
          res.destroy();
          resolve(offline);
        } else chunks.push(chunk);
      });
      res.on("error", () => resolve(offline));
      res.on("end", () => {
        try {
          const info = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (res.statusCode !== 200 || info.ok !== true || info.service !== "agy-live-compact-bridge" ||
              typeof info.version !== "string" || info.instance !== (record ? record.instance : startupId) ||
              (record ? info.pid !== record.pid :
                info.owner !== "startup" || info.liveUpgrade !== true || !mixedWorkerDigests.has(info.bundleDigest) ||
                !Number.isSafeInteger(info.pid) || info.pid <= 1)) {
            resolve(offline);
            return;
          }
          // The published legacy listener predates scoped identities and owners.
          if (legacyAgent && (info.owner !== undefined || info.supervised !== undefined ||
              info.version !== "1.2.4" || info.generationRequests !== undefined)) {
            resolve(offline);
            return;
          }
          const { localCut, ingressOffload, stageFold } = info.layers ?? {};
          const diskDigest = bridgeBundleDigest();
          resolve({
            alive: true, port, pid: info.pid, version: info.version, instance: info.instance,
            owner: info.owner === "mcp" || info.owner === "client" || info.owner === "startup" ? info.owner : "daemon",
            activeRequests: Number.isSafeInteger(info.activeRequests) ? info.activeRequests : undefined,
            workerStartedAt: validTimestamp(info.workerStartedAt) ? info.workerStartedAt : undefined,
            receivedRequests: Number.isSafeInteger(info.receivedRequests) && info.receivedRequests >= 0
              ? info.receivedRequests : undefined,
            receivedGenerations: Number.isSafeInteger(info.receivedGenerations) && info.receivedGenerations >= 0
              ? info.receivedGenerations : undefined,
            generationRequests: Number.isSafeInteger(info.generationRequests) ? info.generationRequests : undefined,
            successfulGenerations: Number.isSafeInteger(info.successfulGenerations) ? info.successfulGenerations : undefined,
            shortenedGenerations: Number.isSafeInteger(info.shortenedGenerations) ? info.shortenedGenerations : undefined,
            idleMs: Number.isSafeInteger(info.idleMs) ? info.idleMs : undefined,
            liveUpgrade: info.liveUpgrade === true,
            ...(startupId && { bundleDigest: info.bundleDigest, missingRecord: !record }),
            updateAvailable: !!diskDigest && typeof info.bundleDigest === "string" && info.bundleDigest !== diskDigest,
            upstreamDigest: typeof info.upstreamDigest === "string" ? info.upstreamDigest : undefined,
            mode: typeof info.mode === "string" ? info.mode : undefined,
            layers: typeof localCut === "boolean" && typeof ingressOffload === "boolean" && typeof stageFold === "boolean"
              ? { localCut, ingressOffload, stageFold } : undefined,
            codeAssistUpstream: typeof info.codeAssistUpstream === "string" ? safeOrigin(info.codeAssistUpstream) : undefined,
            proxyRoute: typeof info.proxyRoute === "string" ? info.proxyRoute : undefined,
          });
        } catch {
          resolve(offline);
        }
      });
    });
    req.on("error", () => resolve(offline));
  });
}

interface LegacyBackup {
  installedAt: string;
  bridgeUrl: string;
  prevWinUserCloudCodeUrl: string | null;
  ideBackups: Array<{ path: string; existedBefore: boolean; prevJetskiUrl: string | null }>;
  autostartFile?: string;
  desktopLauncherFile?: string;
}

function validTimestamp(value: unknown) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function regularFile(file: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() && stat.nlink === 1;
}

function readBackup(dir: string): LegacyBackup | undefined {
  const file = path.join(dir, "bridge-setup-backup.json");
  if (!regularFile(file)) return undefined;
  const data = JSON.parse(fs.readFileSync(file, "utf8")) as LegacyBackup;
  const match = typeof data?.bridgeUrl === "string" && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(data.bridgeUrl);
  const paths = ideSettingsPaths().filter(file => path.basename(path.dirname(path.dirname(file))) === "Antigravity");
  const savedValue = (value: unknown) => value === null || (typeof value === "string" && !value.includes("\0"));
  if (!match || Number(match[1]) > 65535 || !validTimestamp(data.installedAt) ||
      !savedValue(data.prevWinUserCloudCodeUrl) || !Array.isArray(data.ideBackups) ||
      data.ideBackups.some(item => !item || !paths.includes(item.path) || typeof item.existedBefore !== "boolean" ||
        !savedValue(item.prevJetskiUrl) || (!item.existedBefore && item.prevJetskiUrl !== null)) ||
      new Set(data.ideBackups.map(item => item.path)).size !== data.ideBackups.length ||
      (data.autostartFile !== undefined && typeof data.autostartFile !== "string") ||
      (data.desktopLauncherFile !== undefined && typeof data.desktopLauncherFile !== "string") ||
      "recovery" in data || "generated" in data) {
    throw Error("Invalid legacy Bridge backup");
  }
  return data;
}

export function managedBridgeUrl(dir: string) {
  const port = startupPort(dir);
  return port ? "http://127.0.0.1:" + port : readBackup(dir)?.bridgeUrl;
}

function restoreWindowsEndpoint(backup: LegacyBackup): boolean {
  if (process.platform !== "win32") return false;
  const exe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$old = [Environment]::GetEnvironmentVariable('CLOUD_CODE_URL', 'User')",
    "if (![string]::Equals($old, $env:SPINE_EXPECTED_ENDPOINT, [StringComparison]::Ordinal)) { exit 2 }",
    "[Environment]::SetEnvironmentVariable('CLOUD_CODE_URL', $env:SPINE_NEW_ENDPOINT, 'User')",
  ].join("\n");
  const result = spawnSync(exe, ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: "ignore", timeout: 6000, windowsHide: true,
    env: { ...process.env, SPINE_EXPECTED_ENDPOINT: backup.bridgeUrl, SPINE_NEW_ENDPOINT: backup.prevWinUserCloudCodeUrl ?? "" },
  });
  if (result.status === 2) return false;
  if (result.status !== 0) throw Error("Cannot restore the previous Windows user endpoint");
  return true;
}

function restoreIde(backup: LegacyBackup) {
  const restored: string[] = [];
  const original = JSON.stringify({ "jetski.cloudCodeUrl": backup.bridgeUrl }, null, 2) + "\n";
  for (const item of backup.ideBackups) {
    const file = item.path;
    if (!regularFile(file)) continue;
    const source = fs.readFileSync(file, "utf8");
    const ide = parseIdeSettings(source);
    if (ide.endpoint !== backup.bridgeUrl) continue;
    if (!item.existedBefore && source === original) {
      fs.unlinkSync(file);
    } else {
      const text = ide.changeEndpoint(item.prevJetskiUrl);
      const temp = file + "." + randomUUID() + ".tmp";
      try {
        fs.writeFileSync(temp, text, { flag: "wx", mode: fs.statSync(file).mode });
        if (!regularFile(file) || fs.readFileSync(file, "utf8") !== source) continue;
        fs.renameSync(temp, file);
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
    restored.push(file);
  }
  return restored;
}

// Published backups have no launcher hashes. Match the original bytes at
// the known location; never use a path from the backup as a deletion target.
function removeExact(file: string, expected: string) {
  if (!regularFile(file) || !fs.readFileSync(file).equals(Buffer.from(expected))) return false;
  fs.unlinkSync(file);
  return true;
}

function removeLegacyFiles(dir: string, backup: LegacyBackup) {
  const { bridgeUrl } = backup;
  const port = bridgeUrl.slice(bridgeUrl.lastIndexOf(":") + 1);
  const bundle = resolveInstalledBundlePath();
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const exe = path.join(local, "Programs", "Antigravity", "Antigravity.exe");
    const desktop = path.join(dir, "launch-antigravity-desktop.cmd");
    if (backup.desktopLauncherFile === desktop) {
      removeExact(desktop, [
        "@echo off",
        `set CLOUD_CODE_URL=${bridgeUrl}`,
        `start "" /B "${process.execPath}" --no-warnings "${bundle}" gateway --port ${port}`,
        `if exist "${exe}" (`,
        `  start "" "${exe}" --cloud_code_endpoint=${bridgeUrl} %*`,
        ") else (",
        `  antigravity --cloud_code_endpoint=${bridgeUrl} %*`,
        ")", "",
      ].join("\r\n"));
    }
    const root = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    const startup = path.join(root, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "agy-live-compact-bridge.vbs");
    return backup.autostartFile === startup && removeExact(startup, [
      'Set WshShell = CreateObject("WScript.Shell")',
      `WshShell.Run """${process.execPath}"" --no-warnings ""${bundle}"" gateway --port ${port}", 0, False`,
      "",
    ].join("\r\n"));
  }

  const endpoint = `export CLOUD_CODE_URL="${bridgeUrl}"`;
  removeExact(path.join(dir, "env.sh"), [
    "# Source this file in ~/.bashrc or ~/.zshrc for Antigravity CLI & VS Code:", endpoint, "",
  ].join("\n"));
  const desktop = path.join(dir, "launch-antigravity-desktop.sh");
  if (backup.desktopLauncherFile === desktop) {
    removeExact(desktop, [
      "#!/usr/bin/env bash", endpoint,
      `"${process.execPath}" --no-warnings "${bundle}" gateway --port ${port} >/dev/null 2>&1 &`,
      `exec antigravity --cloud_code_endpoint="${bridgeUrl}" "$@"`, "",
    ].join("\n"));
  }
  if (process.platform !== "darwin") return false;
  const plist = path.join(os.homedir(), "Library", "LaunchAgents", "com.agy.live-compact.bridge.plist");
  return backup.autostartFile === plist && removeExact(plist, [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    "  <key>Label</key><string>com.agy.live-compact.bridge</string>",
    "  <key>ProgramArguments</key><array>",
    ...[process.execPath, "--no-warnings", bundle, "gateway", "--port", port].map(v => `    <string>${v}</string>`),
    "  </array>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><true/>",
    "</dict></plist>",
  ].join("\n"));
}

async function stopLegacyListener(dir: string, port: number) {
  if (process.env.SPINE_SCOPED_BRIDGE || !regularFile(path.join(dir, "bridge.pid"))) return false;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const status = await probeListener(port, 450, dir, agent);
    if (!status.alive) return false;
    // Never send shutdown over a new connection after probing the old listener.
    return await new Promise<boolean>(resolve => {
      const req = http.request({
        host: "127.0.0.1", port, path: "/__shutdown", method: "POST", agent, signal: AbortSignal.timeout(800),
      }, res => {
        res.resume();
        res.once("error", () => resolve(false));
        res.once("end", () => resolve(res.complete && res.statusCode === 200));
      });
      req.on("error", () => resolve(false));
      if (!req.reusedSocket) {
        req.destroy();
        resolve(false);
        return;
      }
      req.end();
    });
  } finally {
    agent.destroy();
  }
}

export async function teardownBridgeEnvironment(settings: LiveCompactSettings) {
  const dir = settings.shadowDir;
  return withProfileLock(dir, async () => {
    const backup = readBackup(dir);
    if (!backup) {
      return { daemonStopped: false, restoredIdeSettings: [] as string[], winUserEnvRestored: false, autostartRemoved: false };
    }
    const restoredIdeSettings = restoreIde(backup);
    const winUserEnvRestored = restoreWindowsEndpoint(backup);
    const autostartRemoved = removeLegacyFiles(dir, backup);
    const daemonStopped = await stopLegacyListener(dir, Number(new URL(backup.bridgeUrl).port || 80));
    const file = path.join(dir, "bridge-setup-backup.json");
    if (JSON.stringify(readBackup(dir)) === JSON.stringify(backup)) fs.unlinkSync(file);
    return { daemonStopped, restoredIdeSettings, winUserEnvRestored, autostartRemoved };
  });
}
