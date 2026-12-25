import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withProfileLock } from "../bridge/lifecycle.js";
import { ADVANCED_GROUPS, flattenAdvancedGroups } from "./settings.js";

type Value = string | boolean | number;
const allowed = new Set<string>(Object.values(ADVANCED_GROUPS).flat());
// AGY owns model selection and general-purpose retries. Only its explicit
// context-overflow retry is handled by the adapter.
allowed.delete("forceCurrentModel");
allowed.delete("compactionRetries");

function valid(name: string, value: unknown): value is Value {
  if (!allowed.has(name)) return false;
  if (name === "ingressOffload" || name === "stageFold") return typeof value === "boolean";
  if (name === "penroPreset") return value === "latest" || value === "paper-v1" || value === "experimental" || value === "vnext";
  if (name === "foldConservatism" && (value === "auto" || value === "light" || value === "standard")) return true;
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  if (name === "activeWorkHysteresis" || name === "foldConservatism") return value > 0;
  if (name === "thresholdRatio") return value > 0 && value < 1;
  if (name === "maxOverflowRetries") return value === 0 || value === 1;
  return Number.isSafeInteger(value) && value >= (name === "chunkMax" || name === "bigGate" ? 1 : 0);
}

function record(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && !!input && !Array.isArray(input);
}

function readPreferences(file: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error("Invalid settings file");
  const text = stat ? fs.readFileSync(file, "utf8") : "{}";
  const raw: unknown = JSON.parse(text);
  if (!record(raw)) throw Error("Invalid settings file");
  const flat = flattenAdvancedGroups(raw);
  const values: Record<string, Value> = {};
  for (const name of allowed) {
    const value = flat[name];
    if (valid(name, value)) values[name] = value === "vnext" ? "latest" : value;
  }
  return { raw, draft: { values, revision: createHash("sha256").update(text).digest("hex") } };
}

/** One shared draft of explicit settings. Never send unrelated user configuration to the view. */
export async function sessionPreferences(dir: string, revision?: unknown, changes?: unknown) {
  const file = path.join(dir, "settings.json");
  if (revision === undefined && changes === undefined) return readPreferences(file).draft;
  if (typeof revision !== "string" || !record(changes)) throw Error("Invalid settings");
  return withProfileLock(dir, async () => {
    const { raw, draft } = readPreferences(file);
    if (draft.revision !== revision) throw Error("Settings changed");
    for (const [name, value] of Object.entries(changes)) {
      if (!allowed.has(name) || (value !== null && !valid(name, value))) throw Error("Invalid settings");
      const keys = name === "penroPreset" ? [name, "preset"] : [name];
      // Clear only this key across old grouped and flat representations so a
      // reset actually falls through to the inherited environment or default.
      for (const container of [raw, raw.advanced]) {
        if (!record(container)) continue;
        for (const key of keys) {
          delete container[key];
          for (const group of Object.keys(ADVANCED_GROUPS)) {
            const nested = container[group];
            if (record(nested)) delete nested[key];
          }
        }
      }
      if (value !== null) raw[name] = value;
    }
    const temp = file + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(temp, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600, flag: "wx", flush: true });
      if (readPreferences(file).draft.revision !== revision) throw Error("Settings changed");
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    return readPreferences(file).draft;
  }, 3000, "session-controls.lock");
}
