import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CompactMode, EngineKind, FoldConservatism, LiveCompactSettings } from "../types.js";
import { startupPort } from "../bridge/startup-state.js";
import { URGENT_TOKENS } from "dsh:planner";
import { resolveEngine } from "../upstream/plan.js";
import {
  ENGINE_DEFAULTS, HYBRID_DEFAULTS, bool, engineConfig, finite as finiteNumber, hybridSettings,
  cutSettings, routeSettings, turnEndGainSetting,
} from "../upstream/settings.js";
import { ensureShadowDir, shadowMaxBytes } from "../upstream/shadow.js";
import {
  logSpineShadowFuseJsonl,
  type ShadowFuseCode,
  type ShadowFuseStage,
} from "../storage/jsonl-logs.js";

export const DEFAULT_CODE_ASSIST = "https://daily-cloudcode-pa.googleapis.com";
export const DEFAULT_GEMINI = "https://generativelanguage.googleapis.com";

function nonEmptyString(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const t = val.trim();
  return t.length > 0 ? t : undefined;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function isObjectLike(val: unknown): val is Record<string, unknown> {
  return (typeof val === "object" && val !== null) || typeof val === "function";
}

/**
 * Advanced threshold groups from upstream v1.3.0 (#147): archive & fold,
 * local-cut limits & cooldown, and official summary & retries. AGY keeps a
 * flat `settings.json`, so groups are accepted as nested objects
 * (`{ archive: {...} }`, `{ advanced: { limits: {...} } }`) next to the
 * legacy flat keys. Flat keys always win; groups only fill absent keys.
 */
export const ADVANCED_GROUPS = Object.freeze({
  controls: ["showStatusPill", "engineMode", "billingMode", "appendOnlyReasoningGuard", "statelessResponsesRoutes", "firstStepPrefix"] as const,
  archive: ["ingressOffload", "ingressMinTokens", "stageFold", "penroUsableWindow", "penroPreset", "activeWorkHysteresis", "foldConservatism"] as const,
  limits: ["localCut", "minTokens", "keepRounds", "pointerTokens", "chunkMin", "chunkMax", "turnEndMinGain", "keepRoundTokens", "bigGate", "cooldownMs"] as const,
  summary: ["thresholdRatio", "headroomTokens", "retainTokens", "compactionRetries", "maxOverflowRetries", "forceCurrentModel"] as const,
});

const legacyKeys: Record<string, string> = {
  engineMode: "engine", penroPreset: "preset", firstStepPrefix: "compactPrefix",
  chunkMin: "chunkMinTokens", chunkMax: "chunkMaxTokens", bigGate: "stopCutCeiling",
};

// Clearing a setting must also remove older representations that would
// otherwise take effect on the next Hook or Bridge request.
export function clearSetting(raw: Record<string, unknown>, name: string) {
  const alias = legacyKeys[name];
  for (const container of [raw, raw.advanced]) {
    if (!isRecord(container)) continue;
    for (const source of [container, ...Object.keys(ADVANCED_GROUPS).map(group => container[group])]) {
      if (!isRecord(source)) continue;
      delete source[name];
      if (alias) delete source[alias];
    }
  }
}

export function flattenAdvancedGroups(fileCfg: Record<string, unknown>): Record<string, unknown> {
  const flat: Record<string, unknown> = { ...fileCfg };
  flat.penroPreset ??= flat.preset;
  for (const container of [fileCfg, fileCfg.advanced]) {
    if (!isRecord(container)) continue;
    for (const [name, keys] of Object.entries(ADVANCED_GROUPS)) {
      const group = container[name];
      if (!isRecord(group)) continue;
      for (const key of keys) flat[key] ??= group[key];
      if (name === "archive") flat.penroPreset ??= group.preset;
    }
    flat.penroPreset ??= container.penroPreset ?? container.preset;
    flat.activeWorkHysteresis ??= container.activeWorkHysteresis;
  }
  for (const [name, alias] of Object.entries(legacyKeys)) flat[name] ??= flat[alias];
  return flat;
}

// Summary-group validation mirrors the upstream settings UI (#147):
// thresholdRatio must lie in (0, 1); token counts are non-negative.
function ratio(value: unknown): number | undefined {
  const num = finiteNumber(value);
  return num !== undefined && num > 0 && num < 1 ? num : undefined;
}

function tokenCount(value: unknown): number | undefined {
  const num = finiteNumber(value);
  return num !== undefined && num >= 0 ? Math.floor(num) : undefined;
}

export function parseBoolEnv(raw: string | undefined): boolean | undefined {
  return bool(undefined, raw, undefined);
}

export function parseIntEnv(raw: string | undefined, minVal = 0): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n < minVal) return undefined;
  return n;
}

export function parseFoldConservatism(raw: unknown): FoldConservatism | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    if (!v) return undefined;
    if (v === "auto" || v === "standard" || v === "light") return v;
    const num = Number(v);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return undefined;
}

/**
 * Exact port of `shadowMaxBytes` from upstream `shadow.js` lines 3928–3934,
 * with `settings.json` override taking precedence over env.
 */
export function resolveShadowMaxBytes(
  fileCfgVal: unknown,
  env: NodeJS.ProcessEnv = process.env
): number {
  if (typeof fileCfgVal === "number" && Number.isFinite(fileCfgVal) && fileCfgVal > 0) {
    return Math.floor(fileCfgVal);
  }
  return shadowMaxBytes(env);
}

/**
 * Delegates directly to upstream `plan.js` `resolveEngine` (including IPv4/IPv6 loopback,
 * RFC1918 LAN, Tailscale CGNAT `100.64.0.0/10`, `fc00::/7`, `fe80::/10`, `.local`, and `strata`).
 */
export function detectEngineKind(rawEngine: string | undefined, upstreamUrl: string): EngineKind {
  return resolveEngine({
    provider: upstreamUrl.toLowerCase().includes("strata") ? "strata" : "",
    baseURL: upstreamUrl,
    env: rawEngine ? { SPINE_ENGINE: rawEngine } : {},
  }).engine;
}

export function resolveSpineHome(env: NodeJS.ProcessEnv = process.env): string {
  const custom = nonEmptyString(env.SPINE_SHADOW_DIR);
  if (custom) {
    return path.resolve(custom);
  }
  const geminiHome = nonEmptyString(env.GEMINI_HOME) || path.join(os.homedir(), ".gemini");
  return path.join(geminiHome, "compaction-spine");
}

let shadowSecurityCircuitTripped = false;

export function isShadowSecurityTripped(): boolean {
  return shadowSecurityCircuitTripped;
}

// Upstream v1.3.0 (#144/#145): the first Shadow access failure trips a
// process-wide fuse and records exactly one sanitized diagnostic
// (`{ phase: "shadow-fuse", stage, code }`) in `spine-decisions.jsonl`.
const SHADOW_FUSE_CODES: readonly ShadowFuseCode[] = ["EACCES", "EPERM", "ENOENT", "ETIMEDOUT", "EINVAL", "EIO", "ESHADOWACCESS"];
const SHADOW_FUSE_STAGES: readonly ShadowFuseStage[] = ["system-root", "whoami", "dir-acl", "file-acl"];

export function shadowFuseDiagnosticForError(error: unknown): { stage: ShadowFuseStage; code: ShadowFuseCode } {
  let code: ShadowFuseCode = "ESHADOWACCESS";
  let stage: ShadowFuseStage = "dir-acl";
  let cursor: unknown = error;
  for (let depth = 0; depth < 4 && isObjectLike(cursor); depth += 1) {
    const record = cursor as Record<string, unknown>;
    const rawCode = record.code;
    if (typeof rawCode === "string" && rawCode !== "ESHADOWACCESS" &&
        (SHADOW_FUSE_CODES as readonly string[]).includes(rawCode)) {
      code = rawCode as ShadowFuseCode;
      break;
    }
    cursor = record.cause;
  }
  cursor = error;
  for (let depth = 0; depth < 4 && isObjectLike(cursor); depth += 1) {
    const record = cursor as Record<string, unknown>;
    const rawStage = record.step;
    if (rawStage === "whoami" || rawStage === "file" || rawStage === "dir") {
      stage = rawStage === "whoami" ? "whoami" : rawStage === "file" ? "file-acl" : "dir-acl";
      break;
    }
    if (typeof rawStage === "string" && (SHADOW_FUSE_STAGES as readonly string[]).includes(rawStage)) {
      stage = rawStage as ShadowFuseStage;
      break;
    }
    cursor = record.cause;
  }
  let message = "";
  if (isObjectLike(error)) message = String((error as Record<string, unknown>).message ?? "");
  if (stage === "dir-acl" && /system root/i.test(message)) stage = "system-root";
  return { stage, code };
}

let selectWindowsAcl = false;

export function preferFastWindowsAcl() {
  selectWindowsAcl = process.platform === "win32" && process.env.SPINE_WINDOWS_ACL_ENGINE === undefined;
}

// DSH 1.3.3 verifies the LA alias against the exact SID on the object.
// Other built-in aliases still need the default Windows verifier.
export function canUseIcacls(identity: string) {
  return /^"[^\r\n]*","S-1-5-21-(?:\d+-){3}(?:500|[1-9]\d{3,})"\s*$/.test(identity);
}

function shadowAccessOptions() {
  const env = { ...process.env };
  // PowerShell 7's module path can mask Windows PowerShell's native ACL module.
  delete env.PSModulePath;
  if (!selectWindowsAcl || env.SPINE_WINDOWS_ACL_ENGINE !== undefined) return { env };
  return {
    env,
    // Reuse the identity lookup DSH performs before it chooses the ACL
    // engine. DSH still validates the SID, the resulting ACL and file identity.
    execFile(tool: string, args: string[], options: ExecFileSyncOptionsWithStringEncoding) {
      const result = execFileSync(tool, args, options);
      if (path.win32.basename(tool).toLowerCase() === "whoami.exe") {
        selectWindowsAcl = false;
        if (canUseIcacls(result)) {
          env.SPINE_WINDOWS_ACL_ENGINE = "icacls";
          process.env.SPINE_WINDOWS_ACL_ENGINE = "icacls";
        }
      }
      return result;
    },
  };
}

export function ensureSecureSpineDir(dirPath: string): boolean {
  if (shadowSecurityCircuitTripped) return false;
  try {
    ensureShadowDir(dirPath, shadowAccessOptions());
    return true;
  } catch (error) {
    // Set the fuse before touching the log: securing the decisions file
    // can itself fail. Only the first failure records a diagnostic.
    shadowSecurityCircuitTripped = true;
    const { stage, code } = shadowFuseDiagnosticForError(error);
    let logged = false;
    try {
      logged = logSpineShadowFuseJsonl(dirPath, { stage, code });
    } catch {
      logged = false;
    }
    if (!logged) {
      process.emitWarning(`spine: shadow-fuse (${stage}, ${code}) could not be logged`);
    }
    return false;
  }
}

/**
 * True when a standalone Penro Loop AGY plugin is installed and enabled.
 *
 * A plugin counts when its directory under the AGY profile's
 * `config/plugins` (or an explicit `SPINE_PENRO_LOOP_PLUGIN_DIR`) contains
 * a `plugin.json` whose `name` is `penro-loop`, mirroring upstream v1.3.0
 * where an active `penro-loop` fiber forces this engine to stand down.
 * An explicit `enabled: false` entry in the profile `config.json` disables
 * it; any other state (missing config, malformed JSON) leaves it enabled,
 * matching the host's `disabledReader` convention. Results are cached on
 * the profile config's stamp so repeated loads stay cheap.
 */
const penroPluginCache = new Map<string, { stamp: string; active: boolean }>();

export function penroLoopPluginActive(
  env: NodeJS.ProcessEnv = process.env,
  explicitDir?: string
): boolean {
  const profile = nonEmptyString(env.GEMINI_HOME) || path.join(os.homedir(), ".gemini");
  const pluginsDir = path.join(profile, "config", "plugins");
  const configFile = path.join(profile, "config", "config.json");
  const candidates: string[] = [];
  if (explicitDir) candidates.push(explicitDir);
  candidates.push(path.join(pluginsDir, "penro-loop"));
  if (!candidates.includes(path.join(profile, "penro-loop"))) {
    candidates.push(path.join(profile, "penro-loop"));
  }
  const fileStamp = (file: string): string => {
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      return stat.isFile() ? [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : "not-file";
    } catch {
      return "absent";
    }
  };
  let stamp = fileStamp(configFile);
  for (const candidate of candidates) {
    stamp += "|" + fileStamp(path.join(candidate, "plugin.json"));
  }
  const cacheKey = `${profile}\0${explicitDir ?? ""}\0${nonEmptyString(env.SPINE_PENRO_LOOP_PLUGIN_DIR) ?? ""}`;
  const cached = penroPluginCache.get(cacheKey);
  if (cached && cached.stamp === stamp) return cached.active;

  let active = false;
  let penroDir: string | undefined;
  for (const candidate of candidates) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(candidate, "plugin.json"), "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
      if (manifest.name === "penro-loop") {
        penroDir = candidate;
        break;
      }
    } catch {
      // Missing or malformed manifest: keep scanning other candidates.
    }
  }
  if (penroDir) {
    active = true;
    try {
      const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as Record<string, unknown>;
      const plugins = isRecord(config.plugins) ? config.plugins : undefined;
      const entry = plugins && !Array.isArray(plugins) ? plugins[path.basename(penroDir)] : undefined;
      if (isRecord(entry) && entry.enabled === false) active = false;
    } catch {
      // Unreadable profile config cannot disable the plugin.
    }
  }
  penroPluginCache.set(cacheKey, { stamp, active });
  return active;
}

export type StandDownSource = "config" | "env" | "penro-loop-plugin" | "none";

export function resolveStandDown(
  fileVal: unknown,
  env: NodeJS.ProcessEnv = process.env
): { standDown: boolean; source: StandDownSource } {
  if (typeof fileVal === "boolean") return { standDown: fileVal, source: "config" };
  const fromEnv = parseBoolEnv(env.SPINE_STAND_DOWN);
  if (fromEnv !== undefined) return { standDown: fromEnv, source: "env" };
  if (penroLoopPluginActive(env, nonEmptyString(env.SPINE_PENRO_LOOP_PLUGIN_DIR))) {
    return { standDown: true, source: "penro-loop-plugin" };
  }
  return { standDown: false, source: "none" };
}

export function layerDefaults(configMode: unknown, env: NodeJS.ProcessEnv = process.env) {
  const name = (nonEmptyString(configMode) ?? nonEmptyString(env.SPINE_MODE))?.toLowerCase();
  const mode: CompactMode = name === "penro" || name === "classic" ? name : "fusion";
  return {
    mode,
    appendOnlyReasoningGuard: routeSettings({}, env).appendOnlyReasoningGuard,
    firstStepPrefix: hybridSettings({}, env).firstStepPrefix,
    showStatusPill: HYBRID_DEFAULTS.showStatusPill,
    localCut: parseBoolEnv(env.SPINE_LOCAL_CUT) ?? (mode !== "penro"),
    ingressOffload: parseBoolEnv(env.SPINE_INGRESS_OFFLOAD) ?? (mode !== "classic"),
    stageFold: parseBoolEnv(env.SPINE_STAGE_FOLD) ?? (mode !== "classic"),
  };
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env, strict = false): LiveCompactSettings {
  const shadowDir = resolveSpineHome(env);
  const settingsFile = path.join(shadowDir, "settings.json");

  let fileCfg: Record<string, unknown> = {};
  if (fs.existsSync(settingsFile)) {
    try {
      if (!fs.lstatSync(settingsFile).isSymbolicLink()) {
        const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          fileCfg = parsed as Record<string, unknown>;
        } else if (strict) throw Error("Invalid settings");
      } else if (strict) throw Error("Invalid settings path");
    } catch {
      if (strict) throw Error("Cannot read Bridge settings");
      fileCfg = {};
    }
  }

  // v1.3.0 (#147): accept nested advanced groups beside legacy flat keys.
  const cfg = flattenAdvancedGroups(fileCfg);

  const defaults = layerDefaults(cfg.mode, env);

  // Standalone Penro Loop auto-stand-down sits below explicit config/env.
  const { standDown } = resolveStandDown(cfg.standDown, env);

  // Global freeze default; the per-session override is applied by the host.
  const frozen =
    typeof cfg.frozen === "boolean"
      ? cfg.frozen
      : (parseBoolEnv(env.SPINE_FROZEN) ?? false);

  // Delegate directly to upstream `settings.js` `hybridSettings` & `cutSettings`
  const { penroPreset: preset, ...hybrid } = hybridSettings({
    ...cfg,
    foldConservatism: parseFoldConservatism(cfg.foldConservatism) ?? parseFoldConservatism(env.SPINE_FOLD_CONSERVATISM),
  }, env);

  const retainRatio = ratio(cfg.retainRatio);
  // DSH resolves environment defaults and suppresses inherited retainTokens
  // when a ratio is set. AGY also accepts numeric strings in older files.
  const inherited = engineConfig({ retainRatio }, env);
  const thresholdRatio = ratio(cfg.thresholdRatio) ?? ratio(inherited.thresholdRatio) ?? ENGINE_DEFAULTS.thresholdRatio;
  const configuredHeadroom = tokenCount(cfg.headroomTokens) ?? tokenCount(env.SPINE_HEADROOM_TOKENS);
  const headroomTokens = configuredHeadroom ?? ENGINE_DEFAULTS.headroomTokens;
  const retainTokens = tokenCount(cfg.retainTokens) ?? tokenCount(inherited.retainTokens) ?? ENGINE_DEFAULTS.retainTokens;
  const compactionRetries = tokenCount(cfg.compactionRetries) ?? ENGINE_DEFAULTS.compactionRetries;
  const maxOverflowRetries = tokenCount(cfg.maxOverflowRetries) ?? ENGINE_DEFAULTS.maxOverflowRetries;
  const forceCurrentModel =
    typeof cfg.forceCurrentModel === "boolean"
      ? cfg.forceCurrentModel
      : (parseBoolEnv(env.SPINE_FORCE_CURRENT_MODEL) ?? false);
  const upstreamSpine = cutSettings(cfg, env);

  const midTurnCut =
    typeof cfg.midTurnCut === "boolean"
      ? cfg.midTurnCut
      : env.SPINE_MID_TURN !== "0";

  const shadowMaxBytes = resolveShadowMaxBytes(cfg.shadowMaxBytes, env);

  const chunkMaxTokens = Math.max(1, Math.floor(upstreamSpine.chunkMax));
  const chunkMinTokens = Math.max(0, Math.floor(upstreamSpine.chunkMin));
  const pointerTokens = upstreamSpine.pointerTokens > 0 ? Math.floor(upstreamSpine.pointerTokens) : chunkMaxTokens;

  const backupFile = path.join(shadowDir, "bridge-setup-backup.json");
  let inheritedUpstream: string | undefined;
  let installedPort: number | undefined;
  if (fs.existsSync(backupFile)) {
    try {
      const backup = JSON.parse(fs.readFileSync(backupFile, "utf8"));
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(backup.bridgeUrl) || !Array.isArray(backup.ideBackups)) {
        throw Error("Invalid routing backup");
      }
      installedPort = Number(new URL(backup.bridgeUrl).port || 80);
      inheritedUpstream = nonEmptyString(backup.inheritedUpstream);
      if (!backup.generated && !inheritedUpstream) {
        // Older installers only recorded the endpoints to restore on teardown.
        const original = nonEmptyString(backup.prevWinUserCloudCodeUrl) ?? DEFAULT_CODE_ASSIST;
        for (const item of backup.ideBackups) {
          const ide = nonEmptyString(item.prevJetskiUrl);
          if (ide && ide !== original) throw Error("Legacy clients had different upstreams");
        }
        inheritedUpstream = original;
      }
    } catch {
      if (strict) throw Error("Cannot read saved Bridge routing");
    }
  }
  const codeAssistUpstream = (
    nonEmptyString(cfg.codeAssistUpstream) ||
    nonEmptyString(env.SPINE_CODE_ASSIST_UPSTREAM) ||
    inheritedUpstream ||
    DEFAULT_CODE_ASSIST
  ).replace(/\/+$/, "");

  const geminiApiUpstream = (
    nonEmptyString(cfg.geminiApiUpstream) ||
    nonEmptyString(env.SPINE_UPSTREAM_BASE_URL) ||
    DEFAULT_GEMINI
  ).replace(/\/+$/, "");

  // v1.3.0 (#143): explicit engineMode wins, then SPINE_ENGINE, then the
  // SPINE_ENGINE_MODE alias. `engineMode: "auto"` disables both env vars.
  const route = routeSettings(cfg, env);
  const { engine, source } = resolveEngine({
    engineMode: route.engineMode,
    baseURL: codeAssistUpstream,
    provider: codeAssistUpstream.toLowerCase().includes("strata") ? "strata" : "",
    env,
  });
  const resolvedEngineMode =
    route.engineMode ?? (source === "env" ? engine : "auto");

  const cardUsage =
    typeof cfg.cardUsage === "boolean"
      ? cfg.cardUsage
      : env.SPINE_CARD_USAGE === "1";

  if (strict) {
    for (const name of ["upstreamProxy", "codeAssistUpstream", "geminiApiUpstream"]) {
      if (cfg[name] !== undefined && !nonEmptyString(cfg[name])) throw Error("Invalid setting: " + name);
    }
    if (cfg.noProxy !== undefined && typeof cfg.noProxy !== "string" &&
        !(Array.isArray(cfg.noProxy) && cfg.noProxy.every(item => typeof item === "string"))) {
      throw Error("Invalid noProxy setting");
    }
  }
  const upstreamProxy = nonEmptyString(cfg.upstreamProxy) ?? nonEmptyString(env.SPINE_UPSTREAM_PROXY) ?? "auto";
  const noProxy = Array.isArray(cfg.noProxy)
    ? cfg.noProxy.filter(item => typeof item === "string").join(",")
    : nonEmptyString(cfg.noProxy) ?? "";
  const proxyRefreshIntervalMs = typeof cfg.proxyRefreshIntervalMs === "number"
    ? Math.max(250, Math.min(60_000, Math.floor(cfg.proxyRefreshIntervalMs))) : 2_000;

  const cooldownMs = Math.max(0, Math.floor(upstreamSpine.cooldownMs));
  const modelPolicies = Array.isArray(cfg.modelPolicies) ? cfg.modelPolicies.flatMap(policy => {
    if (!isRecord(policy) || typeof policy.provider !== "string" || typeof policy.model !== "string" ||
        !policy.provider.trim() || !policy.model.trim()) return [];
    // A missing policy field inherits the root value. Materializing the
    // default here would make DSH treat it as an explicit headroom override.
    const overrides = {
      thresholdRatio: ratio(policy.thresholdRatio),
      headroomTokens: tokenCount(policy.headroomTokens),
      maxTokens: tokenCount(policy.maxTokens),
      minSummaryTokens: tokenCount(policy.minSummaryTokens),
      retainTokens: tokenCount(policy.retainTokens),
      retainRatio: ratio(policy.retainRatio),
      retainTail: typeof policy.retainTail === "boolean" ? policy.retainTail : undefined,
    };
    return [{
      provider: policy.provider, model: policy.model,
      ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)),
    }];
  }) : [];

  const legacyGate = finiteNumber(env.SPINE_STOP_CEILING);
  const useLegacyGate = !upstreamSpine.bigGateExplicit && legacyGate !== undefined &&
    Number.isSafeInteger(legacyGate) && legacyGate > 0;

  return {
    mode: defaults.mode,
    enabled: true,
    standDown,
    preset,
    ...hybrid,
    frozen,
    localCut: typeof cfg.localCut === "boolean" ? hybrid.localCut : defaults.localCut,
    ingressOffload: typeof cfg.ingressOffload === "boolean" ? hybrid.ingressOffload : defaults.ingressOffload,
    stageFold: typeof cfg.stageFold === "boolean" ? hybrid.stageFold : defaults.stageFold,
    midTurnCut,
    minTokens: upstreamSpine.minTokens,
    minTokensExplicit: upstreamSpine.minTokensExplicit,
    midTurnMinTokens:
      (typeof cfg.midTurnMinTokens === "number" && cfg.midTurnMinTokens >= 4000
        ? Math.floor(cfg.midTurnMinTokens)
        : undefined) ??
      parseIntEnv(env.SPINE_MID_TURN_MIN_TOKENS, 4000) ??
      URGENT_TOKENS,
    keepRounds: upstreamSpine.keepRounds,
    keepRoundTokens: Math.max(0, Math.floor(upstreamSpine.keepRoundTokens)),
    chunkMinTokens,
    chunkMaxTokens,
    pointerTokens,
    stopCutCeiling: useLegacyGate ? legacyGate : upstreamSpine.bigGate,
    bigGateExplicit: upstreamSpine.bigGateExplicit || useLegacyGate,
    cooldownMs,
    engine,
    engineMode: resolvedEngineMode,
    appendOnlyReasoningGuard: route.appendOnlyReasoningGuard,
    statelessResponsesRoutes: route.statelessResponsesRoutes
      .filter(entry => isRecord(entry) && nonEmptyString(entry.provider) && nonEmptyString(entry.model))
      .map(({ provider, model }) => ({ provider, model })),
    // readSettings fills in zero, which would opt out of the automatic cache guard.
    turnEndMinGain: turnEndGainSetting(cfg, env),
    cardUsage,
    thresholdRatio,
    auto: typeof cfg.auto === "boolean" ? cfg.auto : ENGINE_DEFAULTS.auto,
    modelPolicies,
    headroomTokens,
    implicitHeadroomTokens: configuredHeadroom === undefined,
    maxTokens: tokenCount(cfg.maxTokens),
    minSummaryTokens: tokenCount(cfg.minSummaryTokens),
    retainTail: typeof cfg.retainTail === "boolean" ? cfg.retainTail : undefined,
    retainTokens,
    ...(retainRatio !== undefined && finiteNumber(cfg.retainTokens) === undefined
      ? { retainRatio }
      : {}),
    compactionRetries,
    maxOverflowRetries,
    forceCurrentModel,
    shadowDir,
    shadowMaxBytes,
    gatewayPort: (env.SPINE_SCOPED_BRIDGE ? parseIntEnv(env.SPINE_GATEWAY_PORT, 1) : undefined) ??
      startupPort(shadowDir) ??
      (typeof cfg.gatewayPort === "number" && cfg.gatewayPort >= 1024
        ? Math.floor(cfg.gatewayPort)
        : undefined) ??
      parseIntEnv(env.SPINE_GATEWAY_PORT, 1024) ??
      installedPort ??
      18_765,
    codeAssistUpstream,
    codeAssistFallbackUpstream: "https://cloudcode-pa.googleapis.com",
    geminiApiUpstream,
    upstreamProxy,
    noProxy,
    proxyRefreshIntervalMs,
    activeModel: nonEmptyString(cfg.activeModel) || nonEmptyString(env.SPINE_MODEL) || "gemini-2.5-pro",
    contextWindow:
      (typeof cfg.contextWindow === "number" && cfg.contextWindow >= 1000
        ? Math.floor(cfg.contextWindow)
        : undefined) ??
      parseIntEnv(env.SPINE_CONTEXT_WINDOW, 1000) ??
      0,
  };
}

export function saveModeSetting(mode: CompactMode, env: NodeJS.ProcessEnv = process.env): string {
  const shadowDir = resolveSpineHome(env);
  if (!ensureSecureSpineDir(shadowDir)) throw Error("Shadow directory unavailable");
  const settingsFile = path.join(shadowDir, "settings.json");
  let current: Record<string, unknown> = {};
  if (fs.existsSync(settingsFile)) {
    if (fs.lstatSync(settingsFile).isSymbolicLink()) throw Error("Unsafe settings path");
    current = JSON.parse(fs.readFileSync(settingsFile, "utf8")) as Record<string, unknown>;
    if (!current || typeof current !== "object" || Array.isArray(current)) throw Error("Invalid settings file");
  }
  current.mode = mode;
  for (const key of ["localCut", "ingressOffload", "stageFold"]) clearSetting(current, key);
  fs.writeFileSync(settingsFile, JSON.stringify(current, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  return settingsFile;
}
