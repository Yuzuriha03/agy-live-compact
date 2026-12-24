import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CompactMode, EngineKind, FoldConservatism, LiveCompactSettings } from "../types.js";
import { resolveCooldownMs } from "../upstream/cooldown.js";
import { resolveEngine } from "../upstream/plan.js";
import { DEFAULTS, ENGINE_DEFAULTS, engineConfig, hybridSettings, readSettings, routeSettings } from "../upstream/settings.js";
import { ensureShadowDir, shadowMaxBytes } from "../upstream/shadow.js";

function nonEmptyString(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const t = val.trim();
  return t.length > 0 ? t : undefined;
}

export function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (["1", "true", "on", "yes"].includes(v)) return true;
  if (["0", "false", "off", "no"].includes(v)) return false;
  return undefined;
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
    const num = Number.parseFloat(v);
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

export function ensureSecureSpineDir(dirPath: string): boolean {
  if (shadowSecurityCircuitTripped) return false;
  try {
    // PowerShell 7's module path can mask Windows PowerShell's native ACL module.
    // Keep the host environment intact and let DSH verify the directory identity.
    const env = { ...process.env };
    delete env.PSModulePath;
    ensureShadowDir(dirPath, { env });
    return true;
  } catch {
    shadowSecurityCircuitTripped = true;
    return false;
  }
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): LiveCompactSettings {
  const shadowDir = resolveSpineHome(env);
  const settingsFile = path.join(shadowDir, "settings.json");

  let fileCfg: Record<string, unknown> = {};
  if (fs.existsSync(settingsFile)) {
    try {
      if (!fs.lstatSync(settingsFile).isSymbolicLink()) {
        const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
        if (parsed && typeof parsed === "object") {
          fileCfg = parsed as Record<string, unknown>;
        }
      }
    } catch {
      fileCfg = {};
    }
  }

  const rawMode = (nonEmptyString(fileCfg.mode) ?? nonEmptyString(env.SPINE_MODE))?.toLowerCase();
  const mode: CompactMode =
    rawMode === "penro" || rawMode === "classic" || rawMode === "fusion" ? rawMode : "fusion";

  const standDown =
    typeof fileCfg.standDown === "boolean"
      ? fileCfg.standDown
      : (parseBoolEnv(env.SPINE_STAND_DOWN) ?? false);

  // Delegate directly to upstream `settings.js` `hybridSettings` & `readSettings`
  const upstreamHybrid = hybridSettings(
    {
      ...fileCfg,
      foldConservatism:
        parseFoldConservatism(fileCfg.foldConservatism) ??
        parseFoldConservatism(env.SPINE_FOLD_CONSERVATISM) ??
        "auto",
    },
    env as Record<string, string | undefined>
  );

  const explicitFileBigGate = fileCfg.bigGate ?? fileCfg.stopCutCeiling;
  const engineSettings = engineConfig(fileCfg, env);
  const upstreamSpine = readSettings(
    {
      minTokens: fileCfg.minTokens,
      keepRounds: fileCfg.keepRounds,
      keepRoundTokens: fileCfg.keepRoundTokens,
      pointerTokens: fileCfg.pointerTokens,
      chunkMin: fileCfg.chunkMin ?? fileCfg.chunkMinTokens,
      turnEndMinGain: fileCfg.turnEndMinGain,
      chunkMax: fileCfg.chunkMax ?? fileCfg.chunkMaxTokens,
      bigGate: explicitFileBigGate,
      cooldownMs: fileCfg.cooldownMs,
    },
    env as Record<string, string | undefined>
  );

  const modeDefaults =
    mode === "penro"
      ? { localCut: false, ingressOffload: true, stageFold: true }
      : mode === "classic"
        ? { localCut: true, ingressOffload: false, stageFold: false }
        : { localCut: true, ingressOffload: true, stageFold: true };

  const hasExplicitLocalCut = typeof fileCfg.localCut === "boolean" || parseBoolEnv(env.SPINE_LOCAL_CUT) !== undefined;
  const hasExplicitIngress =
    typeof fileCfg.ingressOffload === "boolean" || parseBoolEnv(env.SPINE_INGRESS_OFFLOAD) !== undefined;
  const hasExplicitFold = typeof fileCfg.stageFold === "boolean" || parseBoolEnv(env.SPINE_STAGE_FOLD) !== undefined;

  const localCut = hasExplicitLocalCut ? upstreamHybrid.localCut : modeDefaults.localCut;
  const ingressOffload = hasExplicitIngress ? upstreamHybrid.ingressOffload : modeDefaults.ingressOffload;
  const stageFold = hasExplicitFold ? upstreamHybrid.stageFold : modeDefaults.stageFold;

  const midTurnCut =
    typeof fileCfg.midTurnCut === "boolean"
      ? fileCfg.midTurnCut
      : (parseBoolEnv(env.SPINE_MID_TURN) ?? true);

  const shadowMaxBytes = resolveShadowMaxBytes(fileCfg.shadowMaxBytes, env);

  const chunkMaxTokens = Math.max(1, Math.floor(upstreamSpine.chunkMax));
  const chunkMinTokens = Math.min(Math.max(0, Math.floor(upstreamSpine.chunkMin)), chunkMaxTokens);
  const pointerTokens = upstreamSpine.pointerTokens > 0 ? Math.floor(upstreamSpine.pointerTokens) : chunkMaxTokens;

  const codeAssistUpstream = (
    nonEmptyString(fileCfg.codeAssistUpstream) ||
    nonEmptyString(env.SPINE_CODE_ASSIST_UPSTREAM) ||
    "https://daily-cloudcode-pa.googleapis.com"
  ).replace(/\/+$/, "");

  const geminiApiUpstream = (
    nonEmptyString(fileCfg.geminiApiUpstream) ||
    nonEmptyString(env.SPINE_UPSTREAM_BASE_URL) ||
    "https://generativelanguage.googleapis.com"
  ).replace(/\/+$/, "");

  const route = routeSettings({ ...fileCfg, engineMode: fileCfg.engineMode ?? fileCfg.engine }, env);
  const { engine, source } = resolveEngine({
    engineMode: route.engineMode,
    baseURL: codeAssistUpstream,
    provider: codeAssistUpstream.toLowerCase().includes("strata") ? "strata" : "",
    env,
  });

  const cardUsage =
    typeof fileCfg.cardUsage === "boolean"
      ? fileCfg.cardUsage
      : (parseBoolEnv(env.SPINE_CARD_USAGE) ?? false);

  const autoStartBridge =
    typeof fileCfg.autoStartBridge === "boolean"
      ? fileCfg.autoStartBridge
      : (parseBoolEnv(env.SPINE_AUTO_BRIDGE) ?? true);

  const cooldownMs =
    typeof fileCfg.cooldownMs === "number" && fileCfg.cooldownMs >= 0
      ? Math.floor(fileCfg.cooldownMs)
      : resolveCooldownMs(env as Record<string, string | undefined>);

  const stopCutCeiling =
    explicitFileBigGate !== undefined
      ? Math.max(1, Math.floor(upstreamSpine.bigGate))
      : (parseIntEnv(env.SPINE_BIG_GATE, 1) ??
        parseIntEnv(env.SPINE_STOP_CEILING, 1) ??
        upstreamSpine.bigGate ??
        DEFAULTS.bigGate);

  return {
    mode,
    standDown,
    firstStepPrefix: upstreamHybrid.firstStepPrefix,
    localCut,
    ingressOffload,
    stageFold,
    midTurnCut,
    ingressMinTokens: upstreamHybrid.ingressMinTokens,
    foldConservatism: upstreamHybrid.foldConservatism,
    minTokens: Math.max(0, Math.floor(upstreamSpine.minTokens ?? DEFAULTS.minTokens)),
    midTurnMinTokens:
      (typeof fileCfg.midTurnMinTokens === "number" && fileCfg.midTurnMinTokens >= 4000
        ? Math.floor(fileCfg.midTurnMinTokens)
        : undefined) ??
      parseIntEnv(env.SPINE_MID_TURN_MIN_TOKENS, 4000) ??
      48_000,
    keepRounds: Math.max(1, Math.floor(upstreamSpine.keepRounds ?? DEFAULTS.keepRounds)),
    keepRoundTokens: Math.max(0, Math.floor(upstreamSpine.keepRoundTokens ?? DEFAULTS.keepRoundTokens)),
    chunkMinTokens,
    chunkMaxTokens,
    pointerTokens,
    stopCutCeiling,
    cooldownMs,
    engine,
    engineMode: route.engineMode ?? (source === "env" ? engine : "auto"),
    appendOnlyReasoningGuard: route.appendOnlyReasoningGuard,
    turnEndMinGain: upstreamSpine.turnEndMinGain,
    cardUsage,
    thresholdRatio: engineSettings.thresholdRatio,
    headroomTokens: engineSettings.headroomTokens,
    retainTokens: engineSettings.retainTokens ?? ENGINE_DEFAULTS.retainTokens,
    shadowDir,
    shadowMaxBytes,
    gatewayPort:
      (typeof fileCfg.gatewayPort === "number" && fileCfg.gatewayPort >= 1024
        ? Math.floor(fileCfg.gatewayPort)
        : undefined) ??
      parseIntEnv(env.SPINE_GATEWAY_PORT, 1024) ??
      18_765,
    codeAssistUpstream,
    codeAssistFallbackUpstream: "https://cloudcode-pa.googleapis.com",
    geminiApiUpstream,
    autoStartBridge,
    activeModel: nonEmptyString(fileCfg.activeModel) || nonEmptyString(env.SPINE_MODEL) || "gemini-2.5-pro",
    contextWindow:
      (typeof fileCfg.contextWindow === "number" && fileCfg.contextWindow >= 1000
        ? Math.floor(fileCfg.contextWindow)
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
    try {
      current = JSON.parse(fs.readFileSync(settingsFile, "utf8")) as Record<string, unknown>;
    } catch {
      current = {};
    }
  }
  current.mode = mode;
  delete current.localCut;
  delete current.ingressOffload;
  delete current.stageFold;
  fs.writeFileSync(settingsFile, JSON.stringify(current, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  return settingsFile;
}
