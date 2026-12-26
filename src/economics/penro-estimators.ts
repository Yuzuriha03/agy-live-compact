import type { ThunderPrefix } from "../host/thunder.js";
import {
  POLICY_PRIORS,
  PolicyController,
  type PolicyDecision,
} from "../upstream/penro-policy.js";
import type { GeminiContent, GeminiPart, LiveCompactSettings, PenroPreset } from "../types.js";
import { canonicalToolName, pairToolResponses } from "../cutter/gemini-surface-session.js";
import { withShadowDirectory } from "../host/ingress-vault.js";
import { getModelRateProfile, resolveConservatismTier } from "./penro-rates.js";

import { PenroSessionController } from "../upstream/penro-fold.js";
import { resolvePreset } from "../upstream/penro-presets.js";
import type { UsageState } from "../upstream/penro-economics.js";

/** Live control bag shared with the upstream controller (state.frozen/preset). */
export type PenroRuntimeState = {
  frozen?: boolean;
  enabled?: boolean;
  provider?: string;
  bridgeRoutes?: string[];
  preset?: string;
  archiveMissCount?: number;
  peakTokens?: number;
  cacheReads?: number;
  promptTokens?: number;
  nativeCompactions?: number;
};

export interface SerializedFoldGrant {
  observedCallId?: string;
  parallel?: boolean;
  decision: PolicyDecision;
  retry: boolean;
  window: number;
  userGroupId: string | undefined;
  notice: string;
  allowed: string[];
  spans: Array<[string, string]>;
  retryStepFp?: string;
  retryAction?: string;
  userFp?: string;
}

export interface MidTurnChargeEntry {
  step: number;
  rewrite: number;
}

export interface FirstStepPrefixCommit {
  userFp: string;
  hostCount: number;
  hostFps?: string[];
}

// A provider measurement belongs to a specific request and retained surface.
// Persist only prices and fingerprints so another process can check its prefix.
export interface MeterRequest {
  header: string;
  prefix: string;
  count: number;
  estimated: number;
  thunderPrefix?: ThunderPrefix;
}

type FoldRejections = Pick<PenroSessionController,
  "turnFoldRejections" | "consecutiveFoldRejections" | "foldPausedForTurn" | "foldCooldownUntilStep">;

interface UsageAnchor extends MeterRequest {
  prompt: number;
  output: number;
}

export interface PenroRuntimeController {
  cutUsage?: UsageState;
  foldRejections?: FoldRejections;
  appendOnly?: boolean;
  observedCache?: boolean;
  maxTurnGrowth?: number;
  preset: PenroPreset;
  frozen?: boolean;
  state?: PenroRuntimeState;
  model: string;
  policy: PolicyController;
  tier: { lambda: number; activeWorkHysteresis: number; fidelityContract: boolean };
  rates: [number, number, number];
  contextWindow: number;
  usableWindow: number;
  cacheWriteMultiplier: number;
  steps: number;
  latest: number;
  latestFromUsage: boolean;
  lastOutputTokens: number | undefined;
  pending: Map<string, number>;
  recalledThisTurn: Set<string>;
  lastRead: Map<string, number>;
  observedModelFps: string[];
  pendingReadSteps?: Array<[string, number]>;
  sealedOuterCallIds: string[];
  wireFingerprint?: string;
  checkpoint?: { id: string; pending: boolean };
  meteredRequest?: MeterRequest;
  usageAnchor?: UsageAnchor;
  noticeFingerprint?: string;
  midTurnCharges: MidTurnChargeEntry[];
  midTurnAfterTokens: number | null;
  firstStepPrefixCommit: FirstStepPrefixCommit | null;
  grant: SerializedFoldGrant | null;
}

interface PersistedPenroBlob {
  cutUsage?: UsageState;
  foldRejections?: FoldRejections;
  appendOnly?: boolean;
  observedCache?: boolean;
  maxTurnGrowth?: number;
  frozen?: boolean;
  v: 320 | 321 | 322;
  preset: string;
  state?: PenroRuntimeState;
  model: string;
  steps: number;
  latest: number;
  latestFromUsage: boolean;
  lastOutputTokens?: number;
  pending: Array<[string, number]>;
  recalledThisTurn?: string[];
  lastRead: Array<[string, number]>;
  observedModelFps?: string[];
  pendingReadSteps?: Array<[string, number]>;
  sealedOuterCallIds?: string[];
  wireFingerprint?: string;
  checkpoint?: { id: string; pending: boolean };
  meteredRequest?: MeterRequest;
  usageAnchor?: UsageAnchor;
  noticeFingerprint?: string;
  contextWindow?: number;
  usableWindow?: number;
  midTurnCharges?: MidTurnChargeEntry[];
  midTurnAfterTokens?: number | null;
  firstStepPrefixCommit?: FirstStepPrefixCommit | null;
  grant: SerializedFoldGrant | null;
  est: {
    tau: number;
    baseTau: number;
    deltas: number[];
    offloadAlpha: number;
    offloadBeta: number;
    ewmaCompactOut: number;
    ewmaSummaryRatio: number;
    ewmaFoldRatio: number;
    prevLatest?: number;
    stageCalls: number;
    doneCompactions: number;
    archiveMisses: number;
    missedThisTurn: boolean;
    mixedRatio: number;
    carrySteps: number;
    intervalSteps: number;
    offloadDiscounts: number;
  };
  ctrl: {
    rentDone: number;
    rentActive: number;
    rentSummary: number;
    rentMixed: number;
    justCompacted: boolean;
    lastUrgentHeadroom?: number;
    lastCliffHeadroom?: number;
    activeSplitUnlocked: boolean;
    foldAuthorized: boolean;
    foldOnlyLatch: boolean;
    emergencyTailStartId?: string;
  };
}

/**
 * Exact usableWindow reserve calculation from upstream `penro-fold.js` lines 212–226.
 */
export function computeUpstreamUsableWindow(contextWindow: number, maxTokens?: number): number {
  const reserve =
    typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0 && maxTokens < contextWindow / 2
      ? maxTokens
      : Math.min(16384, Math.floor(contextWindow * 0.15));
  return Math.max(Math.floor(contextWindow * 0.5), contextWindow - reserve);
}

function safePreset(...candidates: Array<string | undefined>): PenroPreset {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return resolvePreset(candidate);
    } catch {
      // Ignore corrupt persisted values; settings/env fall back below.
    }
  }
  return "latest";
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Drops a persisted grant unless the model, window, and preset all still
 * match. A v1.2.4 grant was pinned to `latest`; it stays compatible only
 * when the live preset resolves to `latest` as well.
 */
function compatibleHistoricalGrant(
  persisted: PersistedPenroBlob,
  preset: PenroPreset,
  model: string,
  window: number
): SerializedFoldGrant | null {
  const grant = persisted.grant;
  if (!grant || grant.window !== window) return null;
  if (persisted.model && persisted.model !== model) return null;
  const issued = typeof persisted.preset === "string" ? safePreset(persisted.preset) : "latest";
  if (issued !== preset) return null;
  if (!grant.decision || !Array.isArray(grant.spans)) return null;
  return grant;
}

export function hydratePenroRuntime(
  settings: LiveCompactSettings,
  explicitWireModel?: string,
  contextWindowOverride?: number,
  maxTokens?: number,
  rawJson?: string
): PenroRuntimeController {
  let persisted: PersistedPenroBlob | null = null;
  if (rawJson && rawJson.trim()) {
    try {
      const cand = JSON.parse(rawJson) as PersistedPenroBlob;
      if (cand && (cand.v === 320 || cand.v === 321 || cand.v === 322)) persisted = cand;
    } catch {
      persisted = null;
    }
  }

  const model = explicitWireModel || persisted?.model || settings.activeModel;
  const profile = getModelRateProfile(model);
  const preset = safePreset(settings.preset, persisted?.preset);
  const tierBase = resolveConservatismTier(model, settings.foldConservatism, {
    preset,
    activeWorkHysteresis: settings.activeWorkHysteresis,
  });
  // `PolicyController` pins paper-v1 lambda/hysteresis; keep runtime.tier
  // aligned with PenroSessionController.configure's tier reporting.
  const tier = preset === "paper-v1"
    ? { ...tierBase, fidelityContract: false }
    : tierBase;
  const rawWin =
    contextWindowOverride ||
    settings.contextWindow ||
    persisted?.contextWindow ||
    persisted?.grant?.window ||
    profile.defaultContextWindow ||
    200_000;
  const window = rawWin > 0 ? rawWin : 200_000;
  const usableWindow = !explicitWireModel && maxTokens === undefined &&
    persisted?.contextWindow === window && persisted.usableWindow
    ? persisted.usableWindow
    : computeUpstreamUsableWindow(window, maxTokens);
  // Mirrors upstream PenroSessionController.configure: live preset wins, and
  // a preset change rebuilds estimators/rent and drops feedback counters.
  const persistedPreset = persisted ? safePreset(persisted.preset) : preset;
  const presetChanged = Boolean(persisted && persistedPreset !== preset);
  const modelChangedEarly = Boolean(persisted && explicitWireModel && persisted.model && explicitWireModel !== persisted.model);

  const policy = new PolicyController({
    ...tier,
    preset,
    activeWorkHysteresis: tier.activeWorkHysteresis,
    usableWindow,
    rates: profile.rates,
    cliff: profile.pricingCliffTokens,
    cacheWriteMultiplier: 1,
  });

  const runtime: PenroRuntimeController = {
    model,
    policy,
    tier,
    rates: profile.rates,
    contextWindow: window,
    usableWindow,
    cacheWriteMultiplier: 1,
    pending: new Map(),
    recalledThisTurn: new Set(),
    lastRead: new Map(),
    observedModelFps: [],
    sealedOuterCallIds: [],
    steps: 0,
    latest: 0,
    latestFromUsage: false,
    lastOutputTokens: undefined,
    midTurnCharges: [],
    midTurnAfterTokens: null,
    firstStepPrefixCommit: null,
    grant: null,
    preset,
    frozen: Boolean(settings.frozen),
    state: { frozen: Boolean(settings.frozen), enabled: settings.enabled !== false, preset },
  };

  if (!persisted) {
    return runtime;
  }

  runtime.steps = Number.isFinite(persisted.steps) ? persisted.steps : 0;
  runtime.latest = Number.isFinite(persisted.latest) ? persisted.latest : 0;
  runtime.latestFromUsage = Boolean(persisted.latestFromUsage);
  runtime.lastOutputTokens = presetChanged ? undefined : persisted.lastOutputTokens;
  runtime.pending = new Map(Array.isArray(persisted.pending) ? persisted.pending : []);
  if (!presetChanged && preset === "latest" && Array.isArray(persisted.recalledThisTurn)) {
    for (const source of persisted.recalledThisTurn) {
      if (runtime.recalledThisTurn.size >= 256) break;
      if (typeof source === "string" && source.length <= 300) runtime.recalledThisTurn.add(source);
    }
  }
  runtime.lastRead = new Map(Array.isArray(persisted.lastRead) ? persisted.lastRead : []);
  runtime.observedModelFps = Array.isArray(persisted.observedModelFps) ? persisted.observedModelFps : [];
  if (!presetChanged && !settings.frozen && settings.enabled !== false && Array.isArray(persisted.pendingReadSteps)) {
    runtime.pendingReadSteps = persisted.pendingReadSteps.filter(row =>
      Array.isArray(row) && typeof row[0] === "string" && Number.isSafeInteger(row[1])).slice(-1024);
  }
  runtime.sealedOuterCallIds = Array.isArray(persisted.sealedOuterCallIds) ? persisted.sealedOuterCallIds : [];
  runtime.wireFingerprint = persisted.wireFingerprint;
  runtime.midTurnCharges = Array.isArray(persisted.midTurnCharges) ? persisted.midTurnCharges.slice(-48) : [];
  runtime.midTurnAfterTokens =
    typeof persisted.midTurnAfterTokens === "number" && Number.isFinite(persisted.midTurnAfterTokens)
      ? persisted.midTurnAfterTokens
      : null;
  runtime.firstStepPrefixCommit = persisted.firstStepPrefixCommit ?? null;
  runtime.appendOnly = persisted.appendOnly;
  runtime.maxTurnGrowth = persisted.maxTurnGrowth;
  runtime.checkpoint = persisted.checkpoint;
  runtime.noticeFingerprint = persisted.noticeFingerprint;
  // Upstream configure() on preset switch clears pending/lastRead/readSteps,
  // lastOutputTokens, fold rejections, and grant before using a fresh policy.
  if (presetChanged) {
    runtime.pending.clear();
    runtime.lastRead.clear();
    runtime.foldRejections = undefined;
    runtime.noticeFingerprint = undefined;
  } else {
    runtime.foldRejections = persisted.foldRejections;
  }
  if (persisted.state) {
    if (typeof persisted.state.provider === "string") runtime.state!.provider = persisted.state.provider;
    if (Array.isArray(persisted.state.bridgeRoutes)) {
      runtime.state!.bridgeRoutes = persisted.state.bridgeRoutes.filter(route => typeof route === "string");
    }
    for (const key of ["archiveMissCount", "peakTokens", "cacheReads", "promptTokens", "nativeCompactions"] as const) {
      const value = finiteNumber(persisted.state[key]);
      if (value !== undefined && value >= 0 && Number.isSafeInteger(value)) runtime.state![key] = value;
    }
  }

  const modelChanged = modelChangedEarly;
  if (!modelChanged) {
    if (process.env.SPINE_OBSERVE_CUTS === "1") runtime.cutUsage = persisted.cutUsage;
    runtime.observedCache = persisted.observedCache;
    runtime.meteredRequest = persisted.meteredRequest;
    runtime.usageAnchor = persisted.usageAnchor;
  } else {
    runtime.latest = 0;
    runtime.latestFromUsage = false;
    runtime.lastOutputTokens = undefined;
  }
  runtime.grant =
    modelChanged || presetChanged ? null : compatibleHistoricalGrant(persisted, preset, model, window);

  if (persisted.est) {
    const e = policy.est;
    if (!presetChanged) {
      if (Number.isFinite(persisted.est.tau)) e.tau = persisted.est.tau;
      if (Number.isFinite(persisted.est.baseTau)) e.baseTau = persisted.est.baseTau;
      if (Array.isArray(persisted.est.deltas) && persisted.est.deltas.length > 0) {
        e.deltas = persisted.est.deltas.filter((n) => Number.isFinite(n)).slice(-20);
      }
      if (Number.isFinite(persisted.est.offloadAlpha)) e.offloadAlpha = persisted.est.offloadAlpha;
      if (Number.isFinite(persisted.est.offloadBeta)) e.offloadBeta = persisted.est.offloadBeta;
      if (Number.isFinite(persisted.est.ewmaCompactOut)) e.ewmaCompactOut = persisted.est.ewmaCompactOut;
      if (Number.isFinite(persisted.est.ewmaSummaryRatio)) e.ewmaSummaryRatio = persisted.est.ewmaSummaryRatio;
      if (Number.isFinite(persisted.est.ewmaFoldRatio)) e.ewmaFoldRatio = persisted.est.ewmaFoldRatio;
      e.prevLatest = modelChanged ? undefined : persisted.est.prevLatest;
      if (Number.isFinite(persisted.est.stageCalls)) e.stageCalls = persisted.est.stageCalls;
      if (Number.isFinite(persisted.est.doneCompactions)) e.doneCompactions = persisted.est.doneCompactions;
      if (Number.isFinite(persisted.est.archiveMisses)) e.archiveMisses = persisted.est.archiveMisses;
      e.missedThisTurn = Boolean(persisted.est.missedThisTurn);
      if (Number.isFinite(persisted.est.mixedRatio)) e.mixedRatio = persisted.est.mixedRatio;
      if (Number.isFinite(persisted.est.carrySteps)) e.carrySteps = persisted.est.carrySteps;
      if (Number.isFinite(persisted.est.intervalSteps)) e.intervalSteps = persisted.est.intervalSteps;
      if (Number.isFinite(persisted.est.offloadDiscounts)) e.offloadDiscounts = persisted.est.offloadDiscounts;
    }
  }

  if (persisted.ctrl) {
    if (!presetChanged) {
      if (Number.isFinite(persisted.ctrl.rentDone)) policy.rentDone = persisted.ctrl.rentDone;
      if (Number.isFinite(persisted.ctrl.rentActive)) policy.rentActive = persisted.ctrl.rentActive;
      if (Number.isFinite(persisted.ctrl.rentSummary)) policy.rentSummary = persisted.ctrl.rentSummary;
      if (Number.isFinite(persisted.ctrl.rentMixed)) policy.rentMixed = persisted.ctrl.rentMixed;
      policy.justCompacted = Boolean(persisted.ctrl.justCompacted);
      policy.lastUrgentHeadroom = persisted.ctrl.lastUrgentHeadroom;
      policy.lastCliffHeadroom = persisted.ctrl.lastCliffHeadroom;
      policy.activeSplitUnlocked = Boolean(persisted.ctrl.activeSplitUnlocked);
      policy.foldAuthorized = Boolean(persisted.ctrl.foldAuthorized);
      policy.foldOnlyLatch = Boolean(persisted.ctrl.foldOnlyLatch);
      policy.emergencyTailStartId = persisted.ctrl.emergencyTailStartId;
    }
  }

  return runtime;
}

export function serializePenroRuntime(runtime: PenroRuntimeController, activeModel?: string): string {
  const e = runtime.policy.est;
  const p = runtime.policy;
  const blob: PersistedPenroBlob = {
    v: 322,
    preset: p.settings.preset,
    frozen: runtime.state?.frozen ?? runtime.frozen,
    state: runtime.state,
    model: activeModel || runtime.model,
    steps: runtime.steps,
    latest: runtime.latest,
    latestFromUsage: runtime.latestFromUsage,
    lastOutputTokens: runtime.lastOutputTokens,
    pending: [...runtime.pending.entries()].slice(-256),
    recalledThisTurn: [...runtime.recalledThisTurn],
    lastRead: [...runtime.lastRead.entries()].slice(-1024),
    observedModelFps: runtime.observedModelFps,
    pendingReadSteps: runtime.pendingReadSteps,
    sealedOuterCallIds: runtime.sealedOuterCallIds,
    wireFingerprint: runtime.wireFingerprint,
    cutUsage: runtime.cutUsage,
    foldRejections: runtime.foldRejections,
    appendOnly: runtime.appendOnly,
    maxTurnGrowth: runtime.maxTurnGrowth,
    observedCache: runtime.observedCache,
    checkpoint: runtime.checkpoint,
    meteredRequest: runtime.meteredRequest,
    usageAnchor: runtime.usageAnchor,
    noticeFingerprint: runtime.noticeFingerprint,
    contextWindow: runtime.contextWindow,
    usableWindow: runtime.usableWindow,
    midTurnCharges: runtime.midTurnCharges.slice(-48),
    midTurnAfterTokens: runtime.midTurnAfterTokens,
    firstStepPrefixCommit: runtime.firstStepPrefixCommit,
    grant: runtime.grant,
    est: {
      tau: e.tau,
      baseTau: e.baseTau,
      deltas: e.deltas,
      offloadAlpha: e.offloadAlpha,
      offloadBeta: e.offloadBeta,
      ewmaCompactOut: e.ewmaCompactOut,
      ewmaSummaryRatio: e.ewmaSummaryRatio,
      ewmaFoldRatio: e.ewmaFoldRatio,
      prevLatest: e.prevLatest,
      stageCalls: e.stageCalls,
      doneCompactions: e.doneCompactions,
      archiveMisses: e.archiveMisses,
      missedThisTurn: e.missedThisTurn,
      mixedRatio: e.mixedRatio,
      carrySteps: e.carrySteps,
      intervalSteps: e.intervalSteps,
      offloadDiscounts: e.offloadDiscounts,
    },
    ctrl: {
      rentDone: p.rentDone,
      rentActive: p.rentActive,
      rentSummary: p.rentSummary,
      rentMixed: p.rentMixed,
      justCompacted: p.justCompacted,
      lastUrgentHeadroom: p.lastUrgentHeadroom,
      lastCliffHeadroom: p.lastCliffHeadroom,
      activeSplitUnlocked: p.activeSplitUnlocked,
      foldAuthorized: p.foldAuthorized,
      foldOnlyLatch: p.foldOnlyLatch,
      emergencyTailStartId: p.emergencyTailStartId,
    },
  };
  return JSON.stringify(blob);
}

/**
 * Exact port of `PenroSessionController.rebaseSurface` (`penro-fold.js` lines 279–285):
 * Invalidates active grant and rebases both `runtime.latest` (when provider-sourced)
 * and `policy.est.prevLatest` by `deltaTokens` after a local surface cut or stage fold.
 */
export function rebasePenroSurface(runtime: PenroRuntimeController, deltaTokens: number): void {
  runtime.grant = null;
  if (runtime.latestFromUsage && runtime.latest > 0) {
    runtime.latest = Math.max(1, runtime.latest + deltaTokens);
    runtime.policy.onSurfaceDelta(deltaTokens);
  }
}

/**
 * Exact port of `PenroSessionController.observe` usage update (`penro-fold.js` lines 317–330):
 * Resets step baseline on the heuristic-to-provider transition (`!latestFromUsage` -> `true`)
 * so the scale change cannot inject an artificial burst delta, and records `lastOutputTokens`
 * for proportional `ewmaCompactOut` attribution on `fold`.
 */
export function observeProviderUsage(
  runtime: PenroRuntimeController,
  promptTokens: number,
  outputTokens: number
): void {
  runtime.lastOutputTokens =
    Number.isFinite(outputTokens) && outputTokens > 0 ? Math.round(outputTokens) : undefined;
  if (Number.isFinite(promptTokens) && promptTokens > 0) {
    if (!runtime.latestFromUsage) {
      runtime.policy.resetStepBaseline();
    }
    runtime.latest = Math.round(promptTokens);
    runtime.latestFromUsage = true;
    runtime.usageAnchor = runtime.meteredRequest && {
      ...runtime.meteredRequest,
      prompt: runtime.latest,
      output: runtime.lastOutputTokens ?? 0,
    };
  }
}

// Wire events and provider billing arrive separately. Share the live maps
// with the DSH controller so expiry and reread outcomes follow its policy.
// `state` carries `frozen` (upstream state.frozen) and `preset` so
// recordArchiveMiss/recordReread/expireOffloads follow the live preset.
function observer(runtime: PenroRuntimeController) {
  if (!runtime.state) runtime.state = { preset: runtime.preset ?? runtime.policy.settings.preset };
  runtime.state.preset = runtime.policy.settings.preset;
  runtime.state.frozen = runtime.frozen;
  const controller = new PenroSessionController({}, runtime.state, {});
  Object.assign(controller, runtime.foldRejections);
  controller.steps = runtime.steps;
  controller.pending = runtime.pending;
  controller.recalledThisTurn = runtime.recalledThisTurn;
  controller.lastRead = runtime.lastRead;
  controller.policy = runtime.policy;
  return controller;
}

export function retainFoldRejections(runtime: PenroRuntimeController, controller: PenroSessionController): void {
  const { turnFoldRejections, consecutiveFoldRejections, foldPausedForTurn, foldCooldownUntilStep } = controller;
  runtime.foldRejections = { turnFoldRejections, consecutiveFoldRejections, foldPausedForTurn, foldCooldownUntilStep };
  if (controller.foldPaused()) runtime.grant = null;
}

export function recordArchiveRejection(runtime: PenroRuntimeController): void {
  const controller = observer(runtime);
  controller.recordFoldRejection("Unknown or unavailable session archive");
  retainFoldRejections(runtime, controller);
}

export function observeNewUserTurn(runtime: PenroRuntimeController): void {
  runtime.maxTurnGrowth = 0;
  const controller = observer(runtime);
  controller.observe({ type: "turn/start" });
  retainFoldRejections(runtime, controller);
  runtime.grant = null;
  runtime.lastOutputTokens = undefined;
  runtime.midTurnCharges = [];
  runtime.midTurnAfterTokens = null;
  runtime.noticeFingerprint = undefined;
  runtime.pendingReadSteps = [];
}

export function observeNativeCompaction(runtime: PenroRuntimeController): void {
  const stats = runtime.state ??= {};
  stats.nativeCompactions = (stats.nativeCompactions ?? 0) + 1;
  const controller = observer(runtime);
  controller.onNativeCompacted();
  retainFoldRejections(runtime, controller);
  runtime.maxTurnGrowth = 0;
  runtime.grant = null;
  runtime.latest = controller.latest;
  runtime.latestFromUsage = controller.latestFromUsage;
  runtime.lastOutputTokens = controller.lastOutputTokens;
  runtime.noticeFingerprint = undefined;
  runtime.meteredRequest = undefined;
  runtime.cutUsage = undefined;
  runtime.usageAnchor = undefined;
}

function normalizedCalls(modelParts: GeminiPart[], shadowDir: string) {
  const content = modelParts.flatMap(part => {
    if (!part.functionCall) return [];
    const { name, args, id } = part.functionCall;
    const { Path, AbsolutePath, TargetFile, CommandLine, Query, ...other } = args ?? {};
    const direct = Path ?? AbsolutePath ?? TargetFile ?? other.path;
    if (typeof direct === "string" && direct === shadowDir) return [];
    return [{
      type: "tool-call", id,
      name: name === "mcp_agy-live-compact_spine_context" ? "live_compact_context" :
        name === "grep_search" ? "grep" : canonicalToolName(name),
      arguments: { ...other, path: direct, command: CommandLine ?? other.command, query: Query ?? other.query },
    }];
  });
  return { content };
}

/** Observe a model step once. With stable IDs, wait for every matching tool
 * receipt before counting successful file reads (including late receipts). */
export function observeAssistantSteps(
  runtime: PenroRuntimeController, contents: GeminiContent[], fingerprints: string[], shadowDir: string,
) {
  const controller = observer(runtime);
  const { responseCallByPart } = pairToolResponses(contents);
  const receipts = new Map<number, Map<string, boolean>>();
  for (const [position, call] of responseCallByPart) {
    const [row, part] = position.split(":").map(Number);
    const body = contents[row!]!.parts[part!]!.functionResponse!.response;
    const errors = receipts.get(call.index) ?? new Map<string, boolean>();
    errors.set(call.id, Boolean(body?.error || body?.isError || (typeof body?.exitCode === "number" && body.exitCode !== 0)));
    receipts.set(call.index, errors);
  }
  const waiting = new Map(runtime.pendingReadSteps);
  const pending: Array<[string, number]> = [];
  const observed: string[] = [];
  for (const [index, msg] of contents.entries()) {
    if (msg.role !== "model" || msg.parts.some(p => p.functionResponse)) continue;
    const fp = fingerprints[index]!;
    const isNew = runtime.observedModelFps[observed.length] !== fp;
    const key = observed.length + ":" + fp;
    observed.push(fp);
    const step = waiting.get(key);
    if (!isNew && step === undefined) continue;
    const message = normalizedCalls(msg.parts, shadowDir);
    if (isNew) controller.observe({ type: "assistant/message", seq: index, data: { message } });
    if (!message.content.length || runtime.preset === "paper-v1" || message.content.some(call => !call.id)) continue;
    const matched = receipts.get(index);
    if (!matched || !message.content.every(call => matched.has(call.id!))) {
      pending.push([key, step ?? controller.steps]);
      continue;
    }
    const results = [...matched].map(([toolCallId, isError]) => ({ toolCallId, isError }));
    withShadowDirectory(shadowDir, () => controller.observeReads([message, ...results], step ?? controller.steps, undefined));
  }
  runtime.observedModelFps = observed;
  runtime.pendingReadSteps = pending.slice(-1024);
  runtime.steps = controller.steps;
}

export function recordRecallFeedback(runtime: PenroRuntimeController, target: string, source?: string): void {
  // Upstream execute("read") counts feedback only after a successful read.
  // Callers invoke this helper only on success, mirroring upstream ordering.
  const controller = observer(runtime);
  if (runtime.policy.settings.preset === "latest") {
    if (source?.startsWith("ingress:")) controller.recordReread(source);
    else if (source) controller.recordArchiveMiss(source);
    return;
  }
  const base = target.split("#")[0]!;
  const key = base.startsWith("ingress:") ? base : "ingress:" + base;
  if (base.startsWith("ingress:") || runtime.pending.has(key)) controller.recordReread(key);
  else controller.recordArchiveMiss();
}

export { POLICY_PRIORS, PolicyController };
