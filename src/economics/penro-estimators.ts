import type { ThunderPrefix } from "../host/thunder.js";
import {
  POLICY_PRIORS,
  PolicyController,
  type PolicyDecision,
} from "../upstream/penro-policy.js";
import type { GeminiPart, LiveCompactSettings } from "../types.js";
import { getModelRateProfile, resolveConservatismTier } from "./penro-rates.js";

import { PenroSessionController } from "../upstream/penro-fold.js";
import type { UsageState } from "../upstream/penro-economics.js";

export interface SerializedFoldGrant {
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
  lastRead: Map<string, number>;
  observedModelFps: string[];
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
  v: 320 | 321;
  preset: string;
  model: string;
  steps: number;
  latest: number;
  latestFromUsage: boolean;
  lastOutputTokens?: number;
  pending: Array<[string, number]>;
  lastRead: Array<[string, number]>;
  observedModelFps?: string[];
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
      if (cand && (cand.v === 320 || cand.v === 321)) persisted = cand;
    } catch {
      persisted = null;
    }
  }

  const model = explicitWireModel || persisted?.model || settings.activeModel;
  const profile = getModelRateProfile(model);
  const tier = resolveConservatismTier(model, settings.foldConservatism);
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
  // PenroSessionController.configure pins the host integration to latest.
  const preset = "latest";

  const policy = new PolicyController({
    ...tier,
    preset,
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
    steps: 0,
    latest: 0,
    latestFromUsage: false,
    lastOutputTokens: undefined,
    pending: new Map(),
    lastRead: new Map(),
    observedModelFps: [],
    sealedOuterCallIds: [],
    midTurnCharges: [],
    midTurnAfterTokens: null,
    firstStepPrefixCommit: null,
    grant: null,
  };

  if (!persisted) {
    return runtime;
  }

  runtime.steps = Number.isFinite(persisted.steps) ? persisted.steps : 0;
  runtime.latest = Number.isFinite(persisted.latest) ? persisted.latest : 0;
  runtime.latestFromUsage = Boolean(persisted.latestFromUsage);
  runtime.lastOutputTokens = persisted.lastOutputTokens;
  runtime.pending = new Map(Array.isArray(persisted.pending) ? persisted.pending : []);
  runtime.lastRead = new Map(Array.isArray(persisted.lastRead) ? persisted.lastRead : []);
  runtime.observedModelFps = Array.isArray(persisted.observedModelFps) ? persisted.observedModelFps : [];
  runtime.sealedOuterCallIds = Array.isArray(persisted.sealedOuterCallIds) ? persisted.sealedOuterCallIds : [];
  runtime.wireFingerprint = persisted.wireFingerprint;
  runtime.foldRejections = persisted.foldRejections;
  runtime.appendOnly = persisted.appendOnly;
  runtime.maxTurnGrowth = persisted.maxTurnGrowth;
  runtime.checkpoint = persisted.checkpoint;
  runtime.noticeFingerprint = persisted.noticeFingerprint;
  runtime.midTurnCharges = Array.isArray(persisted.midTurnCharges) ? persisted.midTurnCharges.slice(-48) : [];
  runtime.midTurnAfterTokens =
    typeof persisted.midTurnAfterTokens === "number" && Number.isFinite(persisted.midTurnAfterTokens)
      ? persisted.midTurnAfterTokens
      : null;
  runtime.firstStepPrefixCommit = persisted.firstStepPrefixCommit ?? null;

  const modelChanged = Boolean(explicitWireModel && persisted.model && explicitWireModel !== persisted.model);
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
  const windowChanged = persisted.grant && persisted.grant.window !== window;
  runtime.grant = modelChanged || windowChanged ? null : (persisted.grant ?? null);

  if (persisted.est) {
    const e = policy.est;
    if (Number.isFinite(persisted.est.tau)) e.tau = persisted.est.tau;
    if (Number.isFinite(persisted.est.baseTau)) e.baseTau = persisted.est.baseTau;
    if (Array.isArray(persisted.est.deltas) && persisted.est.deltas.length > 0) e.deltas = [...persisted.est.deltas];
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

  if (persisted.ctrl) {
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

  return runtime;
}

export function serializePenroRuntime(runtime: PenroRuntimeController, activeModel?: string): string {
  const e = runtime.policy.est;
  const p = runtime.policy;
  const blob: PersistedPenroBlob = {
    v: 321,
    preset: p.settings.preset,
    model: activeModel || runtime.model,
    steps: runtime.steps,
    latest: runtime.latest,
    latestFromUsage: runtime.latestFromUsage,
    lastOutputTokens: runtime.lastOutputTokens,
    pending: [...runtime.pending.entries()].slice(-256),
    lastRead: [...runtime.lastRead.entries()].slice(-1024),
    observedModelFps: runtime.observedModelFps,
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
function observer(runtime: PenroRuntimeController) {
  const controller = new PenroSessionController({}, {}, {});
  Object.assign(controller, runtime.foldRejections);
  controller.steps = runtime.steps;
  controller.pending = runtime.pending;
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
}

export function observeNativeCompaction(runtime: PenroRuntimeController): void {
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

export function observeAssistantStep(runtime: PenroRuntimeController, modelParts: GeminiPart[], shadowDir: string): void {
  const controller = observer(runtime);
  const content = modelParts.flatMap(part => {
    if (!part.functionCall) return [];
    const { name, args } = part.functionCall;
    const { Path, AbsolutePath, TargetFile, CommandLine, ...other } = args ?? {};
    const direct = Path ?? AbsolutePath ?? TargetFile ?? other.path;
    if (typeof direct === "string" && direct.startsWith(shadowDir)) return [];
    return [{
      type: "tool-call",
      name: name === "mcp_agy-live-compact_spine_context" ? "live_compact_context" : name,
      arguments: { ...other, path: direct, command: CommandLine ?? other.command },
    }];
  });
  controller.observe({ type: "assistant/message", data: { message: { content } } });
  runtime.steps = controller.steps;
}

export function recordRecallFeedback(runtime: PenroRuntimeController, target: string): void {
  const controller = observer(runtime);
  const base = target.split("#")[0]!;
  const key = base.startsWith("ingress:") ? base : "ingress:" + base;
  if (base.startsWith("ingress:") || runtime.pending.has(key)) controller.recordReread(key);
  else controller.recordArchiveMiss();
}

export { POLICY_PRIORS, PolicyController };
