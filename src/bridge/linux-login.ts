import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { LoginAction, LoginSpec, LoginState } from "./startup-state.js";

const unit = "agy-live-compact-bridge.service";
const systemctl = "/usr/bin/systemctl";
const run = promisify(execFile);

function configDirectory() {
  const root = process.env.XDG_CONFIG_HOME;
  return root && path.isAbsolute(root) ? path.resolve(root) : path.join(os.homedir(), ".config");
}

async function manager(...args: string[]) {
  const result = await run(systemctl, ["--user", "--no-pager", ...args], {
    timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true,
  });
  return result.stdout;
}

// Query the manager independently of the environment inherited by this
// particular AGY window. Never log environment contents or proxy addresses.
async function managerEndpoint() {
  const values = await manager("show-environment");
  return values.split("\n").find(line => line.startsWith("CLOUD_CODE_URL="))?.slice("CLOUD_CODE_URL=".length);
}

export async function linuxRegistration(): Promise<NonNullable<LoginSpec["linux"]>> {
  const config = configDirectory();
  try {
    await managerEndpoint();
    return { manager: "systemd", config, portableExec: true };
  } catch (error) {
    // An XDG desktop can have a session bus without a systemd user manager.
    const runtime = process.env.XDG_RUNTIME_DIR;
    if (runtime && fs.existsSync(path.join(runtime, "systemd/private"))) throw error;
    const profile = path.join(os.homedir(), ".profile");
    return { manager: "xdg", config, createdProfile: !fs.lstatSync(profile, { throwIfNoEntry: false }) };
  }
}

function quote(value: string, desktop: boolean) {
  const literal = value.replaceAll("%", "%%");
  if (desktop) {
    return '"' + literal.replace(/["`$\\]/g, c => "\\" + c).replaceAll("\\", "\\\\") + '"';
  }
  return '"' + literal.replace(/["\\]/g, c => "\\" + c) + '"';
}

function registration(spec: LoginSpec) {
  if (!spec.linux || process.platform !== "linux") throw Error("Linux login registration unavailable");
  const { node, bundle, id, dir, port } = spec;
  const { config } = spec.linux;
  if (config !== configDirectory() || !/^[a-f0-9-]{36}$/.test(id) ||
      !Number.isInteger(port) || port < 1024 || port > 65535 ||
      ![node, dir, bundle, config].every(file => path.isAbsolute(file) && !/[\x00-\x1f\x7f]/.test(file))) {
    throw Error("Invalid Linux Bridge registration");
  }
  const desktop = spec.linux.manager === "xdg";
  const endpoint = "http://127.0.0.1:" + port;
  const marker = "# agy-live-compact " + id;
  const launcher = path.join(dir, "bridge-login-" + id + ".cjs");
  // systemd 239 rejects the ':' prefix. Escape dollars in the argument instead.
  // Reproduce older unit files byte-for-byte for ownership checks and cleanup.
  const portable = !desktop && spec.linux.portableExec;
  const argument = portable ? launcher.replaceAll("$", () => "$$") : launcher;
  const command = [quote(node, desktop), "--no-warnings", quote(argument, desktop)].join(" ");
  const file = desktop ? path.join(config, "autostart", "agy-live-compact-bridge.desktop")
    : path.join(config, "systemd", "user", unit);
  const definition = desktop ? [
    "[Desktop Entry]", marker, "Type=Application", "Name=AGY Live Compact Bridge",
    "Exec=" + command, "Terminal=false", "NoDisplay=true", "StartupNotify=false", "",
  ].join("\n") : [
    "[Unit]", marker, "Description=AGY Live Compact Bridge", "Before=graphical-session-pre.target",
    "StartLimitIntervalSec=30", "StartLimitBurst=5", "",
    "[Service]", "Type=notify", "NotifyAccess=all", "TimeoutStartSec=20", "ExecStart=" + (portable ? "" : ":") + command,
    "Restart=on-failure", "RestartSec=1", "TimeoutStopSec=12", "",
  ].join("\n");
  const wants = desktop ? undefined : path.join(config, "systemd", "user", "default.target.wants", unit);
  const routeFile = desktop ? path.join(os.homedir(), ".profile")
    : path.join(config, "environment.d", "80-agy-live-compact-bridge.conf");
  // Never override an explicitly selected endpoint. On a traditional XDG
  // desktop only the exact, tagged login block is owned by this installation.
  const installed = "'" + bundle.replaceAll("'", "'\\''") + "'";
  const route = desktop
    ? ["", marker, "if [ -f " + installed + " ]; then",
      '  export CLOUD_CODE_URL="${CLOUD_CODE_URL:-' + endpoint + '}"', "fi", marker + " end", ""].join("\n")
    : marker + "\nCLOUD_CODE_URL=${CLOUD_CODE_URL:-" + endpoint + "}\n";
  return { id, dir, node, bundle, config, desktop, launcher, file, definition, wants, routeFile, route, endpoint,
    createdProfile: spec.linux.createdProfile };
}

type Registration = ReturnType<typeof registration>;

function fileText(file: string) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid!() || info.size > 1024 * 1024) {
    throw Error("Unmanaged Linux startup file");
  }
  const bytes = fs.readFileSync(file);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes) || text.includes("\0")) throw Error("Invalid startup file");
  return text;
}

function writeNew(file: string, contents: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, contents, { mode: 0o600, flag: "wx", flush: true });
}

// The login action must also work after an offline uninstall. It contains
// only the ownership receipt and cleanup logic. Normal starts load the
// installed bundle, including after an in-place upgrade.
function launcherSource(r: Registration) {
  return "const r = " + JSON.stringify(r) + ";\nconst cleanup = " + removeOwned.toString() + ";\n" + String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const journal = path.join(r.dir, "bridge-login.json");
function installed() {
  try {
    const state = JSON.parse(fs.readFileSync(journal, "utf8"));
    return state.id === r.id && state.phase !== "off" && state.bundle === r.bundle &&
      fs.lstatSync(r.bundle).isFile() &&
      fs.lstatSync(path.join(path.dirname(r.bundle), "..", "plugin.json")).isFile();
  } catch { return false; }
}
function start() {
  process.env.XDG_CONFIG_HOME = r.config;
  process.argv = [process.execPath, r.bundle, "bridge-supervise", r.id, r.dir];
  import(pathToFileURL(r.bundle).href).catch(() => { process.exitCode = 1; });
}
function cleanupOffline() {
  const lock = path.join(r.dir, "bridge-wiring.lock");
  let fd;
  try {
    fd = fs.openSync(lock, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const owner = Number(fs.readFileSync(lock, "utf8"));
    if (Number.isSafeInteger(owner) && owner > 0) {
      try { process.kill(owner, 0); }
      catch (probe) {
        if (probe.code === "ESRCH" && fs.readFileSync(lock, "utf8") === String(owner)) fs.unlinkSync(lock);
      }
    }
    if (++attempts <= 120) setTimeout(cleanupOffline, 250);
    return;
  }
  try {
    fs.writeFileSync(fd, String(process.pid));
    if (installed()) return start();
    let previous;
    try { previous = JSON.parse(fs.readFileSync(journal, "utf8")); } catch {}
    const published = cleanup(r, fs, fs.readFileSync(__filename, "utf8"));
    if (previous?.id === r.id && previous.bundle === r.bundle) {
      const pidFile = path.join(r.dir, "bridge.pid");
      let owner;
      try { owner = JSON.parse(fs.readFileSync(pidFile, "utf8")); } catch {}
      if (owner?.instance === r.id && owner.port === previous.port) fs.unlinkSync(pidFile);
      const temp = journal + "." + require("node:crypto").randomUUID() + ".tmp";
      fs.writeFileSync(temp, JSON.stringify({ phase: "off", id: r.id }) + "\n", { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, journal);
    }
    if (!r.desktop) {
      const run = (...args) => require("node:child_process").execFileSync("/usr/bin/systemctl",
        ["--user", ...args], { timeout: 5000, encoding: "utf8" });
      run("daemon-reload");
      if (published && run("show-environment").split("\n").includes("CLOUD_CODE_URL=" + r.endpoint)) {
        run("unset-environment", "CLOUD_CODE_URL");
      }
    }
  } finally {
    fs.closeSync(fd);
    if (fs.readFileSync(lock, "utf8") === String(process.pid)) fs.unlinkSync(lock);
  }
}
let attempts = 0;
if (installed()) start();
else setTimeout(cleanupOffline, 2000);
`;
}

// Self-contained so the offline login action can perform the same checks.
// Keep independently edited registrations and unrelated profile lines.
function removeOwned(r: Registration, io: typeof fs, launcher: string) {
  function read(file: string) {
    const info = io.lstatSync(file, { throwIfNoEntry: false });
    if (info?.isFile() && info.nlink === 1 && info.uid === process.getuid!() && info.size <= 1024 * 1024) {
      const bytes = io.readFileSync(file);
      const text = bytes.toString("utf8");
      if (Buffer.from(text).equals(bytes)) return text;
    }
  }
  const route = read(r.routeFile);
  if (route === r.route && (!r.desktop || r.createdProfile)) io.unlinkSync(r.routeFile);
  else if (r.desktop && route?.includes(r.route)) {
    const next = route.replace(r.route, "");
    const temp = r.routeFile + "." + r.id + ".tmp";
    const mode = io.lstatSync(r.routeFile).mode & 0o777;
    io.writeFileSync(temp, next, { flag: "wx", mode, flush: true });
    try {
      io.chmodSync(temp, mode);
      if (read(r.routeFile) === route) io.renameSync(temp, r.routeFile);
      else throw Error("Login profile changed");
    } finally {
      if (io.existsSync(temp)) io.unlinkSync(temp);
    }
  }
  const definition = read(r.file);
  if (r.wants && (!definition || definition === r.definition) &&
      io.lstatSync(r.wants, { throwIfNoEntry: false })?.isSymbolicLink() && io.readlinkSync(r.wants) === r.file) {
    io.unlinkSync(r.wants);
  }
  if (definition === r.definition) io.unlinkSync(r.file);
  if (read(r.launcher) === launcher) io.unlinkSync(r.launcher);
  return !r.desktop && route === r.route;
}

export function linuxLoginDigest(spec: LoginSpec) {
  return createHash("sha256").update(launcherSource(registration(spec))).digest("hex");
}

export async function notifyLinuxReady() {
  if (process.env.NOTIFY_SOCKET) {
    await run("/usr/bin/systemd-notify", ["--ready"], { timeout: 4000 });
  }
}

async function inspect(r: Registration, digest: string | undefined): Promise<LoginState> {
  const definition = fileText(r.file);
  const launcher = fileText(r.launcher);
  const route = fileText(r.routeFile);
  const link = r.wants ? fs.lstatSync(r.wants, { throwIfNoEntry: false }) : undefined;
  const environment = r.desktop ? undefined : await managerEndpoint();
  const published = r.desktop ? route?.includes(r.route) : route === r.route;
  if (!r.desktop && route !== undefined && !published) return "conflict";
  if (environment && (!published || environment !== r.endpoint)) return "conflict";
  if (!r.desktop && published && !environment) return "conflict";
  if (r.desktop && route && !published && /(?:^|\n)\s*(?:export\s+)?CLOUD_CODE_URL\s*=/.test(route)) return "conflict";
  if (definition === undefined && launcher === undefined && !link && !published) return "absent";
  if (definition !== r.definition || !launcher || createHash("sha256").update(launcher).digest("hex") !== digest ||
      (r.wants && (!link?.isSymbolicLink() || fs.readlinkSync(r.wants) !== r.file))) return "conflict";
  return published ? "published" : "owned";
}

async function start(r: Registration) {
  if (!r.desktop) {
    await manager("--no-block", "start", unit);
    return;
  }
  const child = spawn(r.node, ["--no-warnings", r.launcher], {
    cwd: r.dir, detached: true, stdio: "ignore", windowsHide: true,
  });
  await once(child, "spawn");
  child.unref();
}

async function remove(r: Registration) {
  const published = removeOwned(r, fs, launcherSource(r));
  if (!r.desktop) {
    await manager("daemon-reload");
    if (published && await managerEndpoint() === r.endpoint) {
      await manager("unset-environment", "CLOUD_CODE_URL");
    }
  }
}

export async function linuxLogin(action: LoginAction, spec: LoginSpec): Promise<LoginState> {
  const r = registration(spec);
  if (action === "remove") {
    await remove(r);
    return "absent";
  }
  const status = await inspect(r, spec.taskDigest);
  if (action === "install" || action === "resume") {
    const inherited = process.env.CLOUD_CODE_URL;
    if (status !== "absent" || (inherited && inherited !== r.endpoint)) return "conflict";
    if (!r.desktop) {
      const loaded = (await manager("show", unit, "--property=FragmentPath", "--value")).trim();
      if (loaded && loaded !== r.file) return "conflict";
    }
    writeNew(r.launcher, launcherSource(r));
    try {
      writeNew(r.file, r.definition);
      if (r.wants) {
        fs.mkdirSync(path.dirname(r.wants), { mode: 0o700, recursive: true });
        fs.symlinkSync(r.file, r.wants);
        await manager("daemon-reload");
      }
      if (action === "install") await start(r);
      return "owned";
    } catch (error) {
      await remove(r);
      throw error;
    }
  }
  if (action === "publish" && status === "owned") {
    if (r.desktop) {
      const { O_APPEND, O_WRONLY, O_NOFOLLOW, O_CREAT, O_EXCL } = fs.constants;
      const fd = fs.openSync(r.routeFile, O_APPEND | O_WRONLY | O_NOFOLLOW |
        (r.createdProfile ? O_CREAT | O_EXCL : 0), 0o600);
      try {
        const info = fs.fstatSync(fd);
        if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid!()) return "conflict";
        fs.writeFileSync(fd, r.route);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      writeNew(r.routeFile, r.route);
      await manager("daemon-reload");
      if (await managerEndpoint() !== r.endpoint) return "conflict";
    }
    return inspect(r, spec.taskDigest);
  }
  if (action === "run" && status === "published") await start(r);
  if (action === "upgrade" && status === "published") {
    const replacement = r.launcher + ".tmp";
    writeNew(replacement, launcherSource(r));
    try {
      if (await inspect(r, spec.taskDigest) !== "published") return "conflict";
      fs.renameSync(replacement, r.launcher);
    } finally {
      fs.rmSync(replacement, { force: true });
    }
  }
  return status;
}
