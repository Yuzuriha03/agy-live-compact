import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureSecureSpineDir } from "../config/settings.js";
import type { LiveCompactSettings } from "../types.js";

export interface BridgeHealthStatus {
  alive: boolean;
  port: number;
  pid?: number;
  version?: string;
  mode?: string;
  codeAssistUpstream?: string;
}

export function probeBridgeHealth(port: number, timeoutMs = 450): Promise<BridgeHealthStatus> {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/healthz`, { timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        if (res.statusCode !== 200) {
          resolve({ alive: false, port });
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          resolve({
            alive: Boolean(parsed.ok),
            port,
            pid: typeof parsed.pid === "number" ? parsed.pid : undefined,
            version: typeof parsed.version === "string" ? parsed.version : undefined,
            mode: typeof parsed.mode === "string" ? parsed.mode : undefined,
            codeAssistUpstream: typeof parsed.codeAssistUpstream === "string" ? parsed.codeAssistUpstream : undefined,
          });
        } catch {
          resolve({ alive: true, port });
        }
      });
    });
    req.on("error", () => resolve({ alive: false, port }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ alive: false, port });
    });
  });
}

export function resolveInstalledBundlePath(): string {
  // Resolve the currently executing bundle path (dist/agy-live-compact.mjs)
  const selfPath = fileURLToPath(import.meta.url);
  if (selfPath.endsWith(".mjs") || selfPath.endsWith(".js")) {
    return selfPath;
  }
  return path.resolve(path.dirname(selfPath), "..", "..", "dist", "agy-live-compact.mjs");
}

/**
 * Ensures the detached background Bridge daemon is listening on `127.0.0.1:<port>`.
 * Safe to invoke from `SessionStart` / `PostToolUse` / `cli setup`: fast no-op if already healthy.
 */
export async function ensureBridgeDaemonRunning(
  settings: LiveCompactSettings,
  persistent = true
): Promise<BridgeHealthStatus> {
  const existing = await probeBridgeHealth(settings.gatewayPort, 300);
  if (existing.alive) return existing;

  const bundlePath = resolveInstalledBundlePath();
  if (!fs.existsSync(bundlePath)) {
    return { alive: false, port: settings.gatewayPort };
  }

  try {
    const args = [
      "--no-warnings",
      bundlePath,
      "gateway",
      "--port",
      String(settings.gatewayPort),
    ];
    if (!persistent) {
      args.push("--idle-exit-minutes", "180");
    }

    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env },
    });
    child.unref();
  } catch {
    return { alive: false, port: settings.gatewayPort };
  }

  // Poll up to 800ms for listening readiness
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const check = await probeBridgeHealth(settings.gatewayPort, 250);
    if (check.alive) return check;
  }
  return probeBridgeHealth(settings.gatewayPort, 400);
}

export async function stopBridgeDaemon(port: number, shadowDir: string): Promise<boolean> {
  const status = await probeBridgeHealth(port, 350);
  if (status.alive) {
    await new Promise<void>((resolve) => {
      const req = http.request(
        `http://127.0.0.1:${port}/__shutdown`,
        { method: "POST", timeout: 800 },
        (res) => {
          res.resume();
          resolve();
        }
      );
      req.on("error", () => resolve());
      req.on("timeout", () => {
        req.destroy();
        resolve();
      });
      req.end();
    });
    await new Promise((r) => setTimeout(r, 200));
  }

  const pidFile = path.join(shadowDir, "bridge.pid");
  if (fs.existsSync(pidFile)) {
    try {
      const info = JSON.parse(fs.readFileSync(pidFile, "utf8")) as { pid?: number };
      if (info.pid && info.pid !== process.pid) {
        try {
          process.kill(info.pid, "SIGTERM");
        } catch {
          // Already exited
        }
      }
      fs.unlinkSync(pidFile);
    } catch {
      // Ignore stale pid file
    }
  }

  const after = await probeBridgeHealth(port, 250);
  return !after.alive;
}

function getCandidateIdeSettingsPaths(): string[] {
  const home = os.homedir();
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    candidates.push(
      path.join(appData, "Antigravity", "User", "settings.json"),
      path.join(appData, "Google", "Antigravity", "User", "settings.json")
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      path.join(home, "Library", "Application Support", "Antigravity", "User", "settings.json"),
      path.join(home, "Library", "Application Support", "Google", "Antigravity", "User", "settings.json")
    );
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
    candidates.push(
      path.join(xdg, "Antigravity", "User", "settings.json"),
      path.join(xdg, "Google", "Antigravity", "User", "settings.json")
    );
  }
  return candidates;
}

export interface WiringInspection {
  envCloudCodeUrl: string | undefined;
  winUserCloudCodeUrl: string | undefined;
  ideSettingsConfigured: string[];
  autostartPath: string | undefined;
  desktopLauncherPath: string | undefined;
}

export function inspectBridgeWiring(shadowDir: string): WiringInspection {
  const envCloudCodeUrl = process.env.CLOUD_CODE_URL;
  let winUserCloudCodeUrl: string | undefined;

  if (process.platform === "win32") {
    try {
      const sysRoot = process.env.SystemRoot || "C:\\Windows";
      const psExe = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      if (fs.existsSync(psExe)) {
        const r = spawnSync(
          psExe,
          ["-NoProfile", "-NonInteractive", "-Command", "[Environment]::GetEnvironmentVariable('CLOUD_CODE_URL', 'User')"],
          { encoding: "utf8", timeout: 2500, windowsHide: true }
        );
        if (r.status === 0 && typeof r.stdout === "string" && r.stdout.trim()) {
          winUserCloudCodeUrl = r.stdout.trim();
        }
      }
    } catch {
      // Ignore probe error
    }
  }

  const ideSettingsConfigured: string[] = [];
  for (const sp of getCandidateIdeSettingsPaths()) {
    if (!fs.existsSync(sp)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(sp, "utf8")) as Record<string, unknown>;
      if (typeof parsed["jetski.cloudCodeUrl"] === "string" && parsed["jetski.cloudCodeUrl"]) {
        ideSettingsConfigured.push(`${sp} (${parsed["jetski.cloudCodeUrl"]})`);
      }
    } catch {
      // Ignore unparseable settings.json
    }
  }

  let autostartPath: string | undefined;
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    const vbs = path.join(
      appData,
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "Startup",
      "agy-live-compact-bridge.vbs"
    );
    if (fs.existsSync(vbs)) autostartPath = vbs;
  } else if (process.platform === "darwin") {
    const plist = path.join(os.homedir(), "Library", "LaunchAgents", "com.agy.live-compact.bridge.plist");
    if (fs.existsSync(plist)) autostartPath = plist;
  } else {
    const envSh = path.join(shadowDir, "env.sh");
    if (fs.existsSync(envSh)) autostartPath = envSh;
  }

  const launcher = path.join(
    shadowDir,
    process.platform === "win32" ? "launch-antigravity-desktop.cmd" : "launch-antigravity-desktop.sh"
  );

  return {
    envCloudCodeUrl,
    winUserCloudCodeUrl,
    ideSettingsConfigured,
    autostartPath,
    desktopLauncherPath: fs.existsSync(launcher) ? launcher : undefined,
  };
}

interface SetupBackupState {
  installedAt: string;
  bridgeUrl: string;
  prevWinUserCloudCodeUrl: string | null;
  ideBackups: Array<{ path: string; existedBefore: boolean; prevJetskiUrl: string | null }>;
  autostartFile?: string;
  desktopLauncherFile?: string;
}

export interface SetupOutcome {
  bridgeUrl: string;
  daemonAlive: boolean;
  daemonPid?: number;
  winUserEnvConfigured: boolean;
  posixEnvFile?: string;
  updatedIdeSettings: string[];
  autostartInstalled?: string;
  desktopLauncherCreated: string;
}

/**
 * One-command zero-binary-patch setup (`cli setup`) for Google Subscription (OAuth) accounts:
 * 1. Configures `CLOUD_CODE_URL=http://127.0.0.1:<port>` for Antigravity CLI (`agy`) & VS Code (`agy --hub`).
 * 2. Configures `"jetski.cloudCodeUrl": "http://127.0.0.1:<port>"` in Antigravity IDE `settings.json` (with restore backup).
 * 3. Installs windowless logon autostart so `127.0.0.1:<port>` is already listening after reboot before Antigravity opens.
 * 4. Generates `launch-antigravity-desktop.cmd`/`.sh` passing `--cloud_code_endpoint=http://127.0.0.1:<port>` for standalone Desktop App.
 * 5. Launches and verifies the persistent Bridge daemon immediately.
 */
export async function setupBridgeEnvironment(settings: LiveCompactSettings): Promise<SetupOutcome> {
  ensureSecureSpineDir(settings.shadowDir);
  const bridgeUrl = `http://127.0.0.1:${settings.gatewayPort}`;
  const backupFile = path.join(settings.shadowDir, "bridge-setup-backup.json");
  const bundlePath = resolveInstalledBundlePath();

  let prevBackup: SetupBackupState | null = null;
  if (fs.existsSync(backupFile)) {
    try {
      prevBackup = JSON.parse(fs.readFileSync(backupFile, "utf8")) as SetupBackupState;
    } catch {
      prevBackup = null;
    }
  }

  const backup: SetupBackupState = {
    installedAt: new Date().toISOString(),
    bridgeUrl,
    prevWinUserCloudCodeUrl: prevBackup?.prevWinUserCloudCodeUrl ?? null,
    ideBackups: prevBackup?.ideBackups ?? [],
  };

  let winUserEnvConfigured = false;
  let posixEnvFile: string | undefined;

  if (process.platform === "win32") {
    try {
      const sysRoot = process.env.SystemRoot || "C:\\Windows";
      const psExe = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      if (fs.existsSync(psExe)) {
        if (!prevBackup) {
          const curRes = spawnSync(
            psExe,
            ["-NoProfile", "-NonInteractive", "-Command", "[Environment]::GetEnvironmentVariable('CLOUD_CODE_URL', 'User')"],
            { encoding: "utf8", timeout: 2500, windowsHide: true }
          );
          const curVal = curRes.status === 0 && typeof curRes.stdout === "string" ? curRes.stdout.trim() : "";
          backup.prevWinUserCloudCodeUrl = curVal && curVal !== bridgeUrl ? curVal : null;
        }
        const setRes = spawnSync(
          psExe,
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `[Environment]::SetEnvironmentVariable('CLOUD_CODE_URL', '${bridgeUrl}', 'User')`,
          ],
          { stdio: "ignore", timeout: 3500, windowsHide: true }
        );
        winUserEnvConfigured = setRes.status === 0;
      }
    } catch {
      winUserEnvConfigured = false;
    }
  } else {
    posixEnvFile = path.join(settings.shadowDir, "env.sh");
    const shContent = [
      `# Source this file in ~/.bashrc or ~/.zshrc for Antigravity CLI & VS Code:`,
      `export CLOUD_CODE_URL="${bridgeUrl}"`,
      ``,
    ].join("\n");
    fs.writeFileSync(posixEnvFile, shContent, { encoding: "utf8", mode: 0o600 });
  }

  // Update Antigravity IDE settings.json ("jetski.cloudCodeUrl") where User folder exists
  const updatedIdeSettings: string[] = [];
  for (const settingsPath of getCandidateIdeSettingsPaths()) {
    const userDir = path.dirname(settingsPath);
    if (!fs.existsSync(userDir)) continue;

    let obj: Record<string, unknown> = {};
    const existed = fs.existsSync(settingsPath);
    if (existed) {
      try {
        const raw = fs.readFileSync(settingsPath, "utf8");
        // Strip single-line // comments outside strings for basic JSONC compatibility if needed
        obj = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // Do not overwrite non-standard JSONC with comments if JSON.parse fails
        continue;
      }
    }

    if (!backup.ideBackups.some((b) => b.path === settingsPath)) {
      const prevVal = typeof obj["jetski.cloudCodeUrl"] === "string" ? String(obj["jetski.cloudCodeUrl"]) : null;
      backup.ideBackups.push({
        path: settingsPath,
        existedBefore: existed,
        prevJetskiUrl: prevVal !== bridgeUrl ? prevVal : null,
      });
    }

    obj["jetski.cloudCodeUrl"] = bridgeUrl;
    fs.writeFileSync(settingsPath, JSON.stringify(obj, null, 2) + "\n", "utf8");
    updatedIdeSettings.push(settingsPath);
  }

  // Install user-level windowless logon autostart so Bridge is listening immediately on reboot
  let autostartInstalled: string | undefined;
  if (process.platform === "win32") {
    try {
      const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
      const startupDir = path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
      if (fs.existsSync(startupDir)) {
        const vbsPath = path.join(startupDir, "agy-live-compact-bridge.vbs");
        const nodeEsc = process.execPath.replace(/"/g, '""');
        const bundleEsc = bundlePath.replace(/"/g, '""');
        const vbsContent = [
          `Set WshShell = CreateObject("WScript.Shell")`,
          `WshShell.Run """${nodeEsc}"" --no-warnings ""${bundleEsc}"" gateway --port ${settings.gatewayPort}", 0, False`,
          ``,
        ].join("\r\n");
        fs.writeFileSync(vbsPath, vbsContent, "utf8");
        autostartInstalled = vbsPath;
        backup.autostartFile = vbsPath;
      }
    } catch {
      // Optional autostart
    }
  } else if (process.platform === "darwin") {
    try {
      const agentsDir = path.join(os.homedir(), "Library", "LaunchAgents");
      fs.mkdirSync(agentsDir, { recursive: true });
      const plistPath = path.join(agentsDir, "com.agy.live-compact.bridge.plist");
      const plist = [
        `<?xml version="1.0" encoding="UTF-8"?>`,
        `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
        `<plist version="1.0"><dict>`,
        `  <key>Label</key><string>com.agy.live-compact.bridge</string>`,
        `  <key>ProgramArguments</key><array>`,
        `    <string>${process.execPath}</string>`,
        `    <string>--no-warnings</string>`,
        `    <string>${bundlePath}</string>`,
        `    <string>gateway</string>`,
        `    <string>--port</string>`,
        `    <string>${settings.gatewayPort}</string>`,
        `  </array>`,
        `  <key>RunAtLoad</key><true/>`,
        `  <key>KeepAlive</key><true/>`,
        `</dict></plist>`,
      ].join("\n");
      fs.writeFileSync(plistPath, plist, "utf8");
      autostartInstalled = plistPath;
      backup.autostartFile = plistPath;
    } catch {
      // Optional LaunchAgent
    }
  }

  // Generate standalone Electron Desktop App launcher script (zero binary modification)
  const desktopLauncherCreated = path.join(
    settings.shadowDir,
    process.platform === "win32" ? "launch-antigravity-desktop.cmd" : "launch-antigravity-desktop.sh"
  );

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const defaultExe = path.join(localAppData, "Programs", "Antigravity", "Antigravity.exe");
    const cmdText = [
      `@echo off`,
      `set CLOUD_CODE_URL=${bridgeUrl}`,
      `start "" /B "${process.execPath}" --no-warnings "${bundlePath}" gateway --port ${settings.gatewayPort}`,
      `if exist "${defaultExe}" (`,
      `  start "" "${defaultExe}" --cloud_code_endpoint=${bridgeUrl} %*`,
      `) else (`,
      `  antigravity --cloud_code_endpoint=${bridgeUrl} %*`,
      `)`,
      ``,
    ].join("\r\n");
    fs.writeFileSync(desktopLauncherCreated, cmdText, "utf8");
  } else {
    const shText = [
      `#!/usr/bin/env bash`,
      `export CLOUD_CODE_URL="${bridgeUrl}"`,
      `"${process.execPath}" --no-warnings "${bundlePath}" gateway --port ${settings.gatewayPort} >/dev/null 2>&1 &`,
      `exec antigravity --cloud_code_endpoint="${bridgeUrl}" "$@"`,
      ``,
    ].join("\n");
    fs.writeFileSync(desktopLauncherCreated, shText, { encoding: "utf8", mode: 0o755 });
  }
  backup.desktopLauncherFile = desktopLauncherCreated;

  fs.writeFileSync(backupFile, JSON.stringify(backup, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });

  const daemon = await ensureBridgeDaemonRunning(settings, true);

  return {
    bridgeUrl,
    daemonAlive: daemon.alive,
    daemonPid: daemon.pid,
    winUserEnvConfigured,
    posixEnvFile,
    updatedIdeSettings,
    autostartInstalled,
    desktopLauncherCreated,
  };
}

export async function teardownBridgeEnvironment(settings: LiveCompactSettings): Promise<{
  daemonStopped: boolean;
  restoredIdeSettings: string[];
  winUserEnvRestored: boolean;
  autostartRemoved: boolean;
}> {
  const backupFile = path.join(settings.shadowDir, "bridge-setup-backup.json");
  let backup: SetupBackupState | null = null;
  if (fs.existsSync(backupFile)) {
    try {
      backup = JSON.parse(fs.readFileSync(backupFile, "utf8")) as SetupBackupState;
    } catch {
      backup = null;
    }
  }

  const daemonStopped = await stopBridgeDaemon(settings.gatewayPort, settings.shadowDir);

  let winUserEnvRestored = false;
  if (process.platform === "win32") {
    try {
      const sysRoot = process.env.SystemRoot || "C:\\Windows";
      const psExe = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      if (fs.existsSync(psExe)) {
        const restoreVal = backup?.prevWinUserCloudCodeUrl;
        const psCmd = restoreVal
          ? `[Environment]::SetEnvironmentVariable('CLOUD_CODE_URL', '${restoreVal.replace(/'/g, "''")}', 'User')`
          : `[Environment]::SetEnvironmentVariable('CLOUD_CODE_URL', $null, 'User')`;
        const r = spawnSync(psExe, ["-NoProfile", "-NonInteractive", "-Command", psCmd], {
          stdio: "ignore",
          timeout: 3500,
          windowsHide: true,
        });
        winUserEnvRestored = r.status === 0;
      }
    } catch {
      winUserEnvRestored = false;
    }
  }

  const restoredIdeSettings: string[] = [];
  for (const item of backup?.ideBackups ?? []) {
    if (!fs.existsSync(item.path)) continue;
    try {
      const obj = JSON.parse(fs.readFileSync(item.path, "utf8")) as Record<string, unknown>;
      if (item.prevJetskiUrl) {
        obj["jetski.cloudCodeUrl"] = item.prevJetskiUrl;
      } else {
        delete obj["jetski.cloudCodeUrl"];
      }
      fs.writeFileSync(item.path, JSON.stringify(obj, null, 2) + "\n", "utf8");
      restoredIdeSettings.push(item.path);
    } catch {
      // Ignore parse failure
    }
  }

  let autostartRemoved = false;
  if (backup?.autostartFile && fs.existsSync(backup.autostartFile)) {
    try {
      fs.unlinkSync(backup.autostartFile);
      autostartRemoved = true;
    } catch {
      autostartRemoved = false;
    }
  }

  if (backup?.desktopLauncherFile && fs.existsSync(backup.desktopLauncherFile)) {
    try {
      fs.unlinkSync(backup.desktopLauncherFile);
    } catch {
      // Ignore
    }
  }

  if (fs.existsSync(backupFile)) {
    try {
      fs.unlinkSync(backupFile);
    } catch {
      // Ignore
    }
  }

  return {
    daemonStopped,
    restoredIdeSettings,
    winUserEnvRestored,
    autostartRemoved,
  };
}
