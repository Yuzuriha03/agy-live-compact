import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withProfileLock } from "../bridge/lifecycle.js";
import { GROUPS, SUMMARY_IDS, parseSetting, readRoutes } from "../upstream/client.js";
import { finite, turnEndGainSetting } from "../upstream/settings.js";
import { ADVANCED_GROUPS, clearSetting, flattenAdvancedGroups, layerDefaults } from "./settings.js";

type Value = string | boolean | number;
// Keep AGY's cut controls together. The host owns agent selection, model
// selection and general retries. Only the overflow retry is configurable.
const hostFields = new Set(["takeoverPresets", "forceCurrentModel", "compactionRetries", ...SUMMARY_IDS]);
export const preferenceGroups = GROUPS.map(({ id, keys }) => ({
  id: id === "basic" ? "controls" : id,
  keys: id === "limits" ? ADVANCED_GROUPS.limits
    : keys.filter(key => key !== "localCut" && !hostFields.has(key)),
}));
const allowed = new Set<string>(preferenceGroups.flatMap(group => group.keys));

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
  if (typeof value !== "number" && typeof value !== "boolean" && typeof value !== "string") return false;
  if (name === "maxOverflowRetries" && value !== 0 && value !== 1) return false;
  if (name === "penroPreset" && value === "vnext") return true;
  // MCP sends typed values. Reject stringified numbers and booleans.
  const parsed = parseSetting(name, String(value));
  return parsed?.kind === "set" && parsed.value === value;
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
  for (const key of ["penroUsableWindow", "minTokens", "bigGate"]) flat[key] = finite(flat[key]);
  const values: Record<string, Value | NonNullable<ReturnType<typeof readRoutes>> | null> = {};
  const locale = uiLocale(raw.uiLocale);
  if (locale) values.uiLocale = locale;
  for (const name of allowed) {
    const value = flat[name];
    if (name === "statelessResponsesRoutes" && value !== undefined) {
      // A malformed legacy list is resettable. Keep unknown fields out of the panel.
      values[name] = readRoutes(JSON.stringify(value)) ?? null;
    } else if (valid(name, value)) values[name] = value === "vnext" ? "latest" : value;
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
      if (!allowed.has(name)) throw Error("Invalid settings");
      clearSetting(raw, name);
      if (value === null) continue;
      if (name === "statelessResponsesRoutes") {
        const parsed = parseSetting(name, JSON.stringify(value));
        if (parsed?.kind !== "set") throw Error("Invalid routes");
        raw[name] = parsed.value;
      } else {
        if (!valid(name, value)) throw Error("Invalid settings");
        raw[name] = value;
      }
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
