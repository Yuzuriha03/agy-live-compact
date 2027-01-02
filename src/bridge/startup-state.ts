import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export type LoginAction = "install" | "resume" | "run" | "publish" | "remove" | "inspect" | "upgrade" | "retire-old";
export type LoginState = "absent" | "owned" | "published" | "conflict" | "retired" | "busy";

export interface LoginSpec {
  id: string;
  port: number;
  dir: string;
  bundle: string;
  node: string;
  taskDigest?: string;
  linux?: { manager: "systemd" | "xdg"; config: string; createdProfile?: boolean; portableExec?: boolean };
  macos?: { home: string; electron: boolean };
}

interface Inactive {
  phase: "off";
  id: string;
}

export interface StartupRecord extends LoginSpec {
  phase: "registering" | "publishing" | "on" | "restoring" | "pausing" | "paused" | "draining";
  revision?: string;
  installation?: string;
}

export type StartupState = Inactive | StartupRecord;
const validId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const stateFile = (dir: string) => path.join(dir, "bridge-login.json");

export function readStartupState(dir: string): StartupState | undefined {
  const file = stateFile(dir);
  const meta = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!meta) return;
  if (!meta.isFile() || meta.nlink !== 1 || meta.size > 16384) throw Error("Invalid Bridge preference");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  if (typeof state?.id !== "string" || !validId.test(state.id)) throw Error("Invalid Bridge preference");
  if (state.phase === "off") return { phase: "off", id: state.id };
  if (!["registering", "publishing", "on", "restoring", "pausing", "paused", "draining"].includes(state.phase) ||
      (state.phase === "draining" && !state.macos) ||
      (state.revision !== undefined && (typeof state.revision !== "string" || !validId.test(state.revision))) ||
      (state.macos !== undefined && (state.linux !== undefined || typeof state.macos?.electron !== "boolean" ||
        typeof state.macos.home !== "string" || !path.isAbsolute(state.macos.home))) ||
      (state.linux !== undefined && (!["systemd", "xdg"].includes(state.linux?.manager) ||
        (state.linux.createdProfile !== undefined && typeof state.linux.createdProfile !== "boolean") ||
        (state.linux.portableExec !== undefined && typeof state.linux.portableExec !== "boolean") ||
        typeof state.linux.config !== "string" || !path.isAbsolute(state.linux.config))) ||
      (state.installation !== undefined && !/^\d+:\d+:\d+$/.test(state.installation)) ||
      state.dir !== dir || !Number.isInteger(state.port) || state.port < 1024 || state.port > 65535 ||
      (state.taskDigest !== undefined && !/^[a-f0-9]{64}$/.test(state.taskDigest)) ||
      typeof state.bundle !== "string" || !path.isAbsolute(state.bundle) ||
      path.basename(state.bundle) !== "agy-live-compact.mjs" ||
      typeof state.node !== "string" || !path.isAbsolute(state.node)) {
    throw Error("Invalid Bridge login registration");
  }
  return state;
}

// Calls that replace this journal hold the same lock as legacy restoration.
export async function writeStartupState(dir: string, state: StartupState) {
  const file = stateFile(dir);
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify(state) + "\n", { flag: "wx", mode: 0o600, flush: true });
    // On Windows the task's initial ReadAllText can briefly prevent replacement.
    // Keep the old journal in place until the atomic rename succeeds.
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temp, file);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== "win32" || attempt === 6 ||
            (code !== "EBUSY" && code !== "EACCES" && code !== "EPERM")) throw error;
        await delay(40 * (attempt + 1));
      }
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function registrationPlatform(state: LoginSpec) {
  if (state.macos) return "darwin";
  return state.linux ? "linux" : "win32";
}

export function startupPort(dir: string): number | undefined {
  try {
    const state = readStartupState(dir);
    if (state?.phase === "on" && registrationPlatform(state) === process.platform) return state.port;
  } catch {
    // Invalid preferences must not break MCP recall or the Hook path.
  }
}
