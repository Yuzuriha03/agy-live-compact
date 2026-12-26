import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withProfileLock } from "../bridge/lifecycle.js";
import { turnEndGainSetting } from "../upstream/settings.js";
import { ADVANCED_GROUPS, flattenAdvancedGroups, layerDefaults } from "./settings.js";

type Value = string | boolean | number;
const booleanSettings = new Set(["showStatusPill", "localCut", "ingressOffload", "stageFold"]);
const allowed = new Set<string>([...booleanSettings, ...Object.values(ADVANCED_GROUPS).flat()]);
// AGY owns model selection and general-purpose retries. Only its explicit
// context-overflow retry is handled by the adapter.
allowed.delete("forceCurrentModel");
allowed.delete("compactionRetries");

// null restores automatic selection. Ignore malformed legacy values on read,
// but distinguish them from an explicit reset when accepting a write.
function uiLocale(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const locale = value.trim();
  if (!locale || locale.toLowerCase() === "auto") return null;
  return /^[a-z]{2,8}(?:[-_][a-z0-9]{2,8}){0,2}$/i.test(locale) ? locale : undefined;
}

function valid(name: string, value: unknown): value is Value {
  if (!allowed.has(name)) return false;
  if (booleanSettings.has(name)) return typeof value === "boolean";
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
  // Accept legacy numeric strings, keeping inherited environment values out of the draft.
  flat.turnEndMinGain = turnEndGainSetting(flat, {});
  const values: Record<string, Value> = {};
  const locale = uiLocale(raw.uiLocale);
  if (locale) values.uiLocale = locale;
  for (const name of allowed) {
    const value = flat[name];
    if (valid(name, value)) values[name] = value === "vnext" ? "latest" : value;
  }
  const revision = createHash("sha256").update(text).digest("hex");
  return { raw, draft: { values, revision, defaults: layerDefaults(raw.mode) } };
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
      if (name === "uiLocale") {
        const locale = uiLocale(value);
        if (locale === undefined) throw Error("Invalid UI locale");
        if (locale === null) delete raw.uiLocale;
        else raw.uiLocale = locale;
        continue;
      }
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
