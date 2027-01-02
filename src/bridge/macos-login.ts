import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { LoginAction, LoginSpec, LoginState } from "./startup-state.js";

const launchctl = "/bin/launchctl";
const endpointKey = "CLOUD_CODE_URL";
const agentName = "com.agy.live-compact.bridge";
const run = promisify(execFile);

export function macRegistration() {
  return { home: os.homedir(), electron: !!process.versions.electron };
}

async function manager(...args: string[]) {
  const result = await run(launchctl, args, { timeout: 5000, maxBuffer: 1024 * 1024 });
  return result.stdout.replace(/\r?\n$/, "");
}

async function loaded(target: string) {
  try {
    await manager("print", target);
    return true;
  } catch (error) {
    // launchctl reports ESRCH or "service not found" for an unloaded job.
    const code = (error as { code?: number }).code;
    if (code === 113 || code === 3) return false;
    throw error;
  }
}

function xml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// The small loader survives offline removal of the plugin. It runs under
// launchd with the absolute Node executable that originally served MCP.
function macAgent(require: NodeRequire) {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
  const { createHash, randomUUID } = require("node:crypto") as typeof import("node:crypto");
  const { pathToFileURL } = require("node:url") as typeof import("node:url");
  const [, bundle, id, dir, file, target, ctl, key] = process.argv as
    [string, string, string, string, string, string, string, string];
  const journal = path.join(dir, "bridge-login.json");
  const manifest = path.resolve(path.dirname(bundle), "..", "plugin.json");
  function read(name: string) {
    const info = fs.lstatSync(name, { throwIfNoEntry: false });
    if (info?.isFile() && info.uid === process.getuid!() && info.nlink === 1 && info.size <= 65536) {
      return fs.readFileSync(name, "utf8");
    }
  }
  function matches() {
    const state = JSON.parse(read(journal) ?? "null");
    if (state?.id === id && state.dir === dir && state.bundle === bundle && state.macos) return state;
  }
  function installed() {
    return fs.lstatSync(bundle, { throwIfNoEntry: false })?.isFile() &&
      fs.lstatSync(manifest, { throwIfNoEntry: false })?.isFile();
  }
  function start() {
    process.argv = [process.execPath, bundle, "bridge-supervise", id, dir];
    import(pathToFileURL(bundle).href).catch(() => { process.exitCode = 1; });
  }
  // Do not boot out a running supervisor: existing AGY clients may still
  // need its pass-through listener. The last child has drained by this point.
  process.once("beforeExit", () => {
    if (!fs.existsSync(file) || !matches()) {
      spawnSync(ctl, ["bootout", target], { timeout: 5000, stdio: "ignore" });
    }
  });
  function cleanup() {
    if (installed() && matches()) return start();
    const lock = path.join(dir, "bridge-wiring.lock");
    let fd;
    try {
      fd = fs.openSync(lock, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        const owner = Number(read(lock));
        if (Number.isSafeInteger(owner) && owner > 0) {
          try { process.kill(owner, 0); }
          catch (probe) {
            if ((probe as NodeJS.ErrnoException).code === "ESRCH" && read(lock) === String(owner)) fs.unlinkSync(lock);
          }
        }
        if (++attempts <= 120) setTimeout(cleanup, 250);
      }
      return;
    }
    try {
      fs.writeFileSync(fd, String(process.pid));
      const state = matches();
      if (!state || installed()) return;
      const definition = read(file);
      if (!definition || createHash("sha256").update(definition).digest("hex") !== state.taskDigest) return;
      const endpoint = "http://127.0.0.1:" + state.port;
      const current = spawnSync(ctl, ["getenv", key], { timeout: 5000, encoding: "utf8" });
      if (current.status !== 0) throw Error("Cannot read login endpoint");
      if (current.stdout.replace(/\r?\n$/, "") === endpoint &&
          spawnSync(ctl, ["unsetenv", key], { timeout: 5000 }).status !== 0) throw Error("Cannot reset login endpoint");
      const pidFile = path.join(dir, "bridge.pid");
      const listener = JSON.parse(read(pidFile) ?? "null");
      if (listener?.instance === id && listener.port === state.port) fs.unlinkSync(pidFile);
      if (read(file) === definition) fs.unlinkSync(file);
      const temp = journal + "." + randomUUID() + ".tmp";
      fs.writeFileSync(temp, JSON.stringify({ phase: "off", id }) + "\n", { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, journal);
    } finally {
      fs.closeSync(fd);
      if (read(lock) === String(process.pid)) fs.unlinkSync(lock);
    }
  }
  let attempts = 0;
  if (installed() && matches()) start();
  else setTimeout(cleanup, 2000);
}

function registration(spec: LoginSpec) {
  const { node, bundle, id, dir, port, macos } = spec;
  if (!macos || process.platform !== "darwin" || macos.home !== macRegistration().home ||
      ![node, bundle, dir, macos.home].every(file => path.isAbsolute(file) && !/[\x00-\x1f\x7f]/.test(file)) ||
      !/^[a-f0-9-]{36}$/.test(id) || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw Error("Invalid macOS Bridge registration");
  }
  // A single file prevents two profiles configuring the GUI session. A
  // per-installation service name keeps a draining owner separate from a new one.
  const file = path.join(macos.home, "Library", "LaunchAgents", agentName + ".plist");
  const domain = "gui/" + process.getuid!();
  const label = agentName + "." + id;
  const target = domain + "/" + label;
  const endpoint = "http://127.0.0.1:" + port;
  const script = "(" + macAgent.toString() + ")(require)";
  const args = [node, "--no-warnings", "-e", script, "--", bundle, id, dir, file, target, launchctl, endpointKey];
  const definition = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    "  <key>Label</key><string>" + label + "</string>",
    "  <key>ProgramArguments</key><array>",
    ...args.map(value => "    <string>" + xml(value) + "</string>"),
    "  </array>",
    ...(macos.electron ? ["  <key>EnvironmentVariables</key><dict><key>ELECTRON_RUN_AS_NODE</key><string>1</string></dict>"] : []),
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
    "  <key>ThrottleInterval</key><integer>2</integer>",
    "</dict></plist>", "",
  ].join("\n");
  return { file, domain, target, endpoint, definition };
}

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function macLoginDigest(spec: LoginSpec) {
  return digest(registration(spec).definition);
}

function fileDigest(file: string) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid!() || info.size > 65536) return "unmanaged";
  return digest(fs.readFileSync(file, "utf8"));
}

export async function macLogin(action: LoginAction, spec: LoginSpec): Promise<LoginState> {
  const { file, target, domain, endpoint, definition } = registration(spec);
  const stored = fileDigest(file);
  const ownsFile = stored !== undefined && (stored === digest(definition) || stored === spec.taskDigest);
  const current = await manager("getenv", endpointKey);
  if (action === "remove") {
    if (current === endpoint && (ownsFile || await loaded(target))) await manager("unsetenv", endpointKey);
    if (ownsFile && fileDigest(file) === stored) fs.unlinkSync(file);
    return "absent";
  }
  if (action === "install" || action === "resume") {
    if (stored !== undefined || current || (process.env.CLOUD_CODE_URL && process.env.CLOUD_CODE_URL !== endpoint)) {
      return "conflict";
    }
    // A previous supervisor can still be unloading after a rapid disable
    // and re-enable. Its beforeExit handler owns the old job until it exits.
    let existing = await loaded(target);
    if (existing && action === "install") {
      const deadline = Date.now() + 3000;
      while (existing && Date.now() < deadline) {
        await delay(100);
        existing = await loaded(target);
      }
      if (existing) return "conflict";
    }
    const directory = path.dirname(file);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const info = fs.lstatSync(directory);
    if (!info.isDirectory() || info.uid !== process.getuid!()) return "conflict";
    fs.writeFileSync(file, definition, { flag: "wx", mode: 0o600, flush: true });
    if (!existing) await manager("bootstrap", domain, file);
    return "owned";
  }
  if (!ownsFile || (current && current !== endpoint)) return "conflict";
  if (action === "upgrade" && stored !== digest(definition)) {
    const temp = file + "." + randomUUID() + ".tmp";
    fs.writeFileSync(temp, definition, { flag: "wx", mode: 0o600, flush: true });
    try {
      if (fileDigest(file) !== stored) return "conflict";
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  if (action === "run") {
    if (await loaded(target)) await manager("kickstart", target);
    else await manager("bootstrap", domain, file);
  }
  if (action === "publish" && !current) {
    if (fileDigest(file) !== stored || !await loaded(target) || await manager("getenv", endpointKey)) return "conflict";
    await manager("setenv", endpointKey, endpoint);
    if (await manager("getenv", endpointKey) !== endpoint) return "conflict";
    return "published";
  }
  return current ? "published" : "owned";
}
