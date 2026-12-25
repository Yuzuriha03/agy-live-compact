import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ensureSecureSpineDir } from "../config/settings.js";

export const BRIDGE_DRAIN_MS = 10_000;

export function clientScope() {
  const marker = /^([1-9]\d*):([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(process.env.SPINE_SCOPED_BRIDGE ?? "");
  const port = Number(process.env.SPINE_GATEWAY_PORT);
  if (!marker || !Number.isInteger(port) || port < 1 || port > 65535) return;
  if (process.env.CLOUD_CODE_URL !== "http://127.0.0.1:" + port) return;
  return { pid: Number(marker[1]), instance: marker[2]!, port };
}

export function listenerRecord(dir: string, clientPort?: number) {
  return path.join(dir, clientPort ? `bridge-client-${clientPort}.pid` : "bridge.pid");
}

export function publishListenerRecord(file: string, port: number, host: string, instance: string, startedAt: string) {
  const record = { pid: process.pid, port, host, instance, startedAt };
  const pending = file + "." + instance + ".tmp";
  try {
    fs.writeFileSync(pending, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(pending, file);
  } finally {
    fs.rmSync(pending, { force: true });
  }
}

export function removeListenerRecord(file: string, instance: string) {
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    if (info.pid === process.pid && info.instance === instance) fs.unlinkSync(file);
  } catch {
    // The record may already have been removed by a clean worker exit.
  }
}

export function resolveInstalledBundlePath(): string {
  const self = fileURLToPath(import.meta.url);
  if (self.endsWith(".mjs") || self.endsWith(".js")) return self;
  return path.resolve(path.dirname(self), "..", "..", "dist", "agy-live-compact.mjs");
}

export function bridgeBundleDigest(): string | undefined {
  try {
    return createHash("sha256").update(fs.readFileSync(resolveInstalledBundlePath())).digest("hex");
  } catch {
    return undefined;
  }
}

export function processExists(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export async function withProfileLock<T>(
  dir: string, work: () => Promise<T>, waitMs = 0, name: "bridge-wiring.lock" | "session-controls.lock" = "bridge-wiring.lock",
): Promise<T> {
  if (!ensureSecureSpineDir(dir)) throw Error("Bridge configuration directory unavailable");
  const lock = path.join(dir, name);
  const owner = String(process.pid);
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.writeFileSync(lock, owner, { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    try {
      const previous = Number(fs.readFileSync(lock, "utf8"));
      if (Number.isSafeInteger(previous) && previous > 0 && !processExists(previous) &&
          fs.readFileSync(lock, "utf8") === String(previous)) {
        fs.unlinkSync(lock);
        continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (Date.now() >= deadline) throw Error("Another Bridge restoration is running");
    await delay(100);
  }
  try {
    return await work();
  } finally {
    if (fs.existsSync(lock) && fs.readFileSync(lock, "utf8") === owner) fs.unlinkSync(lock);
  }
}
