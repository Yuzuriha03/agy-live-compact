import type { ThunderPrefix } from "../host/thunder.js";
import { sha256Hex } from "../cutter/encoding.js";
import { canonicalJsonValue, isSpineContextTool } from "../host/mcp-binding.js";
import type { appendOnlyReason } from "../upstream/penro-route.js";
import {
  POLICY_PRIORS,
  PolicyController,
  type PolicyDecision,
} from "../upstream/penro-policy.js";
import type { GeminiContent, GeminiPart, LiveCompactSettings, PenroPreset } from "../types.js";
import {
  canonicalToolArgs, canonicalToolName, isGeminiToolError, isMixedToolResponse, pairToolResponses,
} from "../cutter/gemini-surface-session.js";
import { cacheRouteKey, resolveDshPressureLimit } from "dsh:planner";
import { withShadowDirectory } from "../host/ingress-vault.js";
import { getModelRateProfile } from "./penro-rates.js";
import { resolveRequestEngine } from "../host/route.js";
import type { BillingRegime } from "../upstream/penro-rates.js";

import { isBridgeCallId, PenroSessionController } from "../upstream/penro-fold.js";
import { markBridgeRoute } from "../host/tool-lifecycle.js";
import { applyControls, paused as isPaused } from "../upstream/penro-controls.js";
import { collectReadTargets, failedCalls } from "../upstream/penro-read-targets.js";
import { resolvePreset } from "../upstream/penro-presets.js";
import type { UsageState } from "../upstream/penro-economics.js";

/** Live control bag shared with the upstream controller (state.frozen/preset). */
export type PenroRuntimeState = {
  frozen?: boolean;
  enabled?: boolean;
  provider?: string;
  bridgeRoutes?: string[];
  lastToolRoute?: { fingerprint: string; route: string };
  preset?: string;
  archiveMissCount?: number;
  peakTokens?: number;
  cacheReads?: number;
  promptTokens?: number;
  nativeCompactions?: number;
  foldCallCount?: number;
};

export interface SerializedFoldGrant {
  observedCallId?: string;
  parallel?: boolean;
  decision: PolicyDecision;
  retry: boolean;
  window: number;
  userGroupId: string | undefined;
  notice?: string;
  step?: number;
  end?: number;
  bypass?: boolean;
  minimumRelief?: number;
  maxChanges?: number;
  searchId?: string;
  entries?: NonNullable<PenroSessionController["grant"]>["entries"];
  allowed: string[];
  spans: Array<[string, string]>;
  retryStepFp?: string;
  retryAction?: string;
  retryOuterCallId?: string;
  retryNested?: boolean;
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
  rawCaptured?: boolean;
  guardedRequest?: { provider: string; model: string; maxTokens: number; contextWindow: number };
  header: string;
  prefix: string;
  count: number;
  estimated: number;
  thunderPrefix?: ThunderPrefix;
}

type FoldRejections = Pick<PenroSessionController,
  "turnFoldRejections" | "consecutiveFoldRejections" | "foldPausedForTurn" | "foldCooldownUntilStep" |
  "ignoreStreak" | "noticeCooldown" | "urgentCooldown" | "detachedSteps" | "detachedRepeatStep" |
  "postFoldUntil" | "postL3Until" | "exchangeTokens" | "invitation">;

interface PreparedRoute {
  provider: string;
  codeAssist: boolean;
}

interface UsageAnchor extends MeterRequest {
  prompt: number;
  output: number;
}

// The HTTP reply is billed before its assistant message reaches the transcript.
interface BridgeUsageEcho {
  request: string;
  callIds: string[];
  prompt: number;
  counted: boolean;
}

type Dispatch = { type: string; data: Record<string, unknown> };
type PendingRead = [key: string, step: number, dispatches?: Dispatch[]];

interface BridgeTool {
  step?: number;
  hookStep?: number | null;
  registeredAt?: number;
  runCode?: boolean;
  success?: boolean;
  reads?: Dispatch[];
}

export interface PenroRuntimeController {
  cutUsage?: UsageState;
  foldRejections?: FoldRejections;
  appendOnly?: boolean;
  appendOnlyReason?: ReturnType<typeof appendOnlyReason>;
  observedCache?: boolean;
  route?: PreparedRoute;
  cacheRouteKey?: string;
  observedCacheRoutes?: Set<string>;
  tierSettings?: Pick<LiveCompactSettings, "foldConservatism" | "activeWorkHysteresis">;
  preset: PenroPreset;
  frozen?: boolean;
  state?: PenroRuntimeState;
  model: string;
  policy: PolicyController;
  tier: { lambda: number; activeWorkHysteresis: number; fidelityContract: boolean };
  rates: [number, number, number];
  regime?: BillingRegime;
  observedRequests?: number;
  observedCacheRead?: number;
  consecutiveUncachedRequests?: number;
  uncachedObserved?: boolean;
  maxTokens?: number;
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
  observedUserFps?: string[];
  observedHistory?: string[];
  observedProjection?: { submitted: string; prepared: string };
  deferredGrant?: SerializedFoldGrant;
  failedReadSteps?: Map<string, number>;
  archiveReadSteps?: Set<number>;
  nativeCompacted?: boolean;
  pendingReadSteps?: PendingRead[];
  bridgeTools?: Map<string, BridgeTool>;
  hookReceipts?: Set<string>;
  bridgeUsageEcho?: BridgeUsageEcho;
  sealedOuterCallIds: string[];
  wireFingerprint?: string;
  stepFingerprint?: string;
  checkpoint?: { id: string; pending: boolean; summaryHash?: string };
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
  appendOnlyReason?: ReturnType<typeof appendOnlyReason>;
  observedCache?: boolean;
  route?: PreparedRoute;
  observedCacheRoutes?: string[];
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
  observedUserFps?: string[];
  observedHistory?: string[];
  observedProjection?: { submitted: string; prepared: string };
  deferredGrant?: SerializedFoldGrant;
  failedReadSteps?: Array<[string, number]>;
  archiveReadSteps?: number[];
  pendingReadSteps?: PendingRead[];
  bridgeTools?: Array<[string, BridgeTool]>;
  hookReceipts?: string[];
  bridgeUsageEcho?: BridgeUsageEcho;
  sealedOuterCallIds?: string[];
  wireFingerprint?: string;
  stepFingerprint?: string;
  checkpoint?: { id: string; pending: boolean; summaryHash?: string };
  meteredRequest?: MeterRequest;
  usageAnchor?: UsageAnchor;
  noticeFingerprint?: string;
  contextWindow?: number;
  usableWindow?: number;
  maxTokens?: number;
  regime?: BillingRegime;
  observedRequests?: number;
  observedCacheRead?: number;
  consecutiveUncachedRequests?: number;
  uncachedObserved?: boolean;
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

function pressureEngineFor(settings?: LiveCompactSettings, appendOnly?: boolean, routing?: ReturnType<typeof resolveRequestEngine>) {
  if (!settings) return {};
  return {
    liveConfig: settings,
    config: {
      ...settings,
      retainTokens: settings.retainRatio === undefined ? settings.retainTokens : undefined,
      maxTokens: settings.maxTokens ?? settings.headroomTokens,
    },
    appendOnlyGuard: () => Boolean(appendOnly),
    engineFor: () => routing ?? ({
      engine: settings.engine,
      source: settings.engineMode === "local" ? "config" : "default",
    }),
    resolveDshPressureLimit(
      agent: unknown,
      route: { provider?: string; model?: string; reserveTokens?: number; maxTokens?: number } | undefined,
      window: number,
      reserve?: number,
    ) {
      return resolveDshPressureLimit(agent, this, route, window, reserve, { penro: true });
    },
  };
}

export function computeUpstreamUsableWindow(
  contextWindow: number,
  maxTokens?: number,
  settings?: LiveCompactSettings,
): number {
  return new PenroSessionController(pressureEngineFor(settings), {}, {})
    .configure({ session: {}, options: { maxTokens } }, { contextWindow }).policy.cfg.usableWindow;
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

// Restore the previous policy before configure() applies the current route.
// Only the persisted limits and estimator fields are known across processes.
function restoreController(
  controller: PenroSessionController, saved: PersistedPenroBlob, preset: PenroPreset, model: string,
): void {
  const profile = getModelRateProfile(typeof saved.model === "string" ? saved.model : model);
  const policy = new PolicyController({
    preset, rates: profile.rates, cliff: profile.pricingCliffTokens,
    usableWindow: finiteNumber(saved.usableWindow) ?? 0,
  });
  controller.policy = policy;
  controller.routeKey = JSON.stringify([saved.route?.provider ?? saved.state?.provider ?? "antigravity", saved.model ?? model]);
  if (saved.regime) controller.regime = saved.regime;
  if (typeof saved.observedRequests === "number" && Number.isFinite(saved.observedRequests)) {
    controller.observedRequests = saved.observedRequests;
  }
  if (typeof saved.observedCacheRead === "number" && Number.isFinite(saved.observedCacheRead)) {
    controller.observedCacheRead = saved.observedCacheRead;
  }
  if (typeof saved.consecutiveUncachedRequests === "number" && Number.isFinite(saved.consecutiveUncachedRequests)) {
    controller.consecutiveUncachedRequests = saved.consecutiveUncachedRequests;
  }
  if (typeof saved.uncachedObserved === "boolean") {
    controller.uncachedObserved = saved.uncachedObserved;
  }
  controller.steps = finiteNumber(saved.steps) ?? 0;
  controller.latest = finiteNumber(saved.latest) ?? 0;
  controller.latestFromUsage = Boolean(saved.latestFromUsage);
  controller.lastOutputTokens = saved.lastOutputTokens;
  controller.pending = new Map(Array.isArray(saved.pending) ? saved.pending : []);
  controller.lastRead = new Map(Array.isArray(saved.lastRead) ? saved.lastRead : []);
  if (preset === "latest" && Array.isArray(saved.recalledThisTurn)) {
    for (const source of saved.recalledThisTurn) {
      if (controller.recalledThisTurn.size >= 256) break;
      if (typeof source === "string" && source.length <= 300) controller.recalledThisTurn.add(source);
    }
  }
  if (saved.est) {
    const est = policy.est;
    for (const key of [
      "tau", "baseTau", "offloadAlpha", "offloadBeta", "ewmaCompactOut", "ewmaSummaryRatio",
      "ewmaFoldRatio", "stageCalls", "doneCompactions", "archiveMisses", "mixedRatio",
      "carrySteps", "intervalSteps", "offloadDiscounts",
    ] as const) {
      if (Number.isFinite(saved.est[key])) est[key] = saved.est[key];
    }
    if (Array.isArray(saved.est.deltas) && saved.est.deltas.length) {
      est.deltas = saved.est.deltas.filter(Number.isFinite).slice(-POLICY_PRIORS.DELTA_WINDOW_LEN);
    }
    est.prevLatest = finiteNumber(saved.est.prevLatest);
    est.missedThisTurn = Boolean(saved.est.missedThisTurn);
  }
  if (saved.ctrl) {
    for (const key of ["rentDone", "rentActive", "rentSummary", "rentMixed"] as const) {
      if (Number.isFinite(saved.ctrl[key])) policy[key] = saved.ctrl[key];
    }
    policy.lastUrgentHeadroom = saved.ctrl.lastUrgentHeadroom;
    policy.lastCliffHeadroom = saved.ctrl.lastCliffHeadroom;
    policy.justCompacted = Boolean(saved.ctrl.justCompacted);
    policy.activeSplitUnlocked = Boolean(saved.ctrl.activeSplitUnlocked);
    policy.foldAuthorized = Boolean(saved.ctrl.foldAuthorized);
    policy.foldOnlyLatch = Boolean(saved.ctrl.foldOnlyLatch);
    policy.emergencyTailStartId = saved.ctrl.emergencyTailStartId;
  }
}

function compatibleHistoricalGrant(
  grant: SerializedFoldGrant | null,
  window: number,
): SerializedFoldGrant | null {
  if (!grant || grant.window !== window) return null;
  if (!grant.decision || !Array.isArray(grant.spans)) return null;
  return grant;
}

export function hydratePenroRuntime(
  settings: LiveCompactSettings,
  explicitWireModel?: string,
  contextWindowOverride?: number,
  maxTokens?: number,
  rawJson?: string,
  source: "wire" | "receipt" = explicitWireModel ? "wire" : "receipt",
  prepared?: { provider: string; codeAssist?: boolean; foldProvider?: string; appendOnly?: boolean },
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
  const modelChanged = Boolean(persisted?.model && persisted.model !== model);
  const previousRoute = persisted?.route;
  const previousProvider = previousRoute?.provider ?? persisted?.state?.provider ?? "antigravity";
  const provider = prepared?.provider ?? previousProvider;
  // A Hook-only replay has a provider, but no prepared HTTP endpoint.
  const codeAssist = prepared ? prepared.codeAssist : previousRoute?.codeAssist;
  const route = codeAssist === undefined ? undefined : { provider, codeAssist };
  const endpoint = route && (route.codeAssist ? settings.codeAssistUpstream : settings.geminiApiUpstream);
  const cacheKey = cacheRouteKey(provider, model, endpoint);
  const observedCacheRoutes = new Set(Array.isArray(persisted?.observedCacheRoutes)
    ? persisted.observedCacheRoutes.filter(key => typeof key === "string" && /^[a-f0-9]{64}$/.test(key)) : []);
  // Older records identify only a provider/model. DSH treats endpoint-free
  // evidence as belonging exclusively to an endpoint-free lookup.
  if (persisted?.observedCache && !persisted.observedCacheRoutes && persisted.model) {
    observedCacheRoutes.add(cacheRouteKey(persisted.state?.provider ?? "antigravity", persisted.model));
  }
  const observedCache = observedCacheRoutes.has(cacheKey);
  const routing = route && resolveRequestEngine(settings, route.codeAssist, provider, observedCache);
  const preset = safePreset(settings.preset, persisted?.preset);
  const rawWin =
    contextWindowOverride ||
    settings.contextWindow ||
    persisted?.contextWindow ||
    persisted?.grant?.window ||
    getModelRateProfile(model).defaultContextWindow;
  const window = rawWin > 0 ? rawWin : 200_000;
  // A receipt may repeat the model name without repeating the request's
  // output limit. A new generation with no limit uses DSH's default reserve.
  // #246: prefer persisted maxTokens over window - usableWindow, since
  // penroUsableWindow or host pressure limits can cap usableWindow independently.
  if (source === "receipt" && !modelChanged && provider === previousProvider &&
      maxTokens === undefined && persisted?.contextWindow === window) {
    if (typeof persisted.maxTokens === "number" && Number.isSafeInteger(persisted.maxTokens) && persisted.maxTokens >= 0) {
      maxTokens = persisted.maxTokens;
    } else if (!persisted.regime && persisted.usableWindow && persisted.usableWindow <= window) {
      maxTokens = window - persisted.usableWindow;
    }
  }
  maxTokens ??= 0;
  const state: PenroRuntimeState = { frozen: Boolean(settings.frozen), enabled: settings.enabled !== false, preset };
  const controller = new PenroSessionController(
    pressureEngineFor(settings, prepared?.appendOnly ?? persisted?.appendOnly, routing), state, {},
  );
  // Pre-preset archives were issued under the latest preset.
  const persistedPreset = persisted ? safePreset(persisted.preset) : preset;
  if (persisted) restoreController(controller, persisted, persistedPreset, model);
  controller.configure({ session: {}, options: { maxTokens } }, {
    provider,
    model,
    contextWindow: window,
    baseURL: endpoint,
  });
  const paused = isPaused(state);
  if (paused) {
    applyControls({ penro: controller }, undefined,
      { enabled: state.enabled, frozen: state.frozen }, state.frozen ? "freeze" : "disable");
  } else if (modelChanged) {
    controller.onSurfaceChanged();
  }
  if (modelChanged) controller.lastOutputTokens = undefined;
  const { policy, tier, rates, cacheWriteMultiplier } = controller;
  const { usableWindow } = policy.cfg;
  const presetChanged = persistedPreset !== preset;

  const runtime: PenroRuntimeController = {
    model,
    route,
    cacheRouteKey: cacheKey,
    observedCacheRoutes,
    observedCache,
    tierSettings: { foldConservatism: settings.foldConservatism, activeWorkHysteresis: settings.activeWorkHysteresis },
    policy,
    tier,
    rates,
    regime: controller.regime,
    observedRequests: controller.observedRequests,
    observedCacheRead: controller.observedCacheRead,
    consecutiveUncachedRequests: controller.consecutiveUncachedRequests,
    uncachedObserved: controller.uncachedObserved,
    maxTokens,
    contextWindow: controller.contextWindow,
    usableWindow,
    cacheWriteMultiplier,
    pending: controller.pending,
    recalledThisTurn: controller.recalledThisTurn,
    lastRead: controller.lastRead,
    observedModelFps: [],
    sealedOuterCallIds: [],
    steps: controller.steps,
    latest: controller.latest,
    latestFromUsage: controller.latestFromUsage,
    lastOutputTokens: controller.lastOutputTokens,
    midTurnCharges: [],
    midTurnAfterTokens: null,
    firstStepPrefixCommit: null,
    grant: null,
    preset,
    frozen: state.frozen,
    state,
  };

  if (!persisted) {
    return runtime;
  }

  runtime.observedModelFps = Array.isArray(persisted.observedModelFps) ? persisted.observedModelFps : [];
  runtime.observedUserFps = Array.isArray(persisted.observedUserFps) ? persisted.observedUserFps : undefined;
  runtime.observedHistory = Array.isArray(persisted.observedHistory) ? persisted.observedHistory : undefined;
  const projection = persisted.observedProjection;
  if (projection && typeof projection.submitted === "string" && typeof projection.prepared === "string") {
    runtime.observedProjection = projection;
  }
  const restoreReads = !presetChanged && !paused;
  if (restoreReads && Array.isArray(persisted.archiveReadSteps)) {
    runtime.archiveReadSteps = new Set(persisted.archiveReadSteps.filter(Number.isSafeInteger).slice(-1024));
  }
  if (restoreReads && Array.isArray(persisted.failedReadSteps)) {
    runtime.failedReadSteps = new Map(persisted.failedReadSteps.filter(row =>
      Array.isArray(row) && typeof row[0] === "string" && Number.isSafeInteger(row[1])).slice(-1024));
  }
  if (restoreReads && Array.isArray(persisted.pendingReadSteps)) {
    runtime.pendingReadSteps = persisted.pendingReadSteps.filter(row =>
      Array.isArray(row) && typeof row[0] === "string" && Number.isSafeInteger(row[1])).slice(-1024);
  }
  if (restoreReads && Array.isArray(persisted.bridgeTools)) {
    runtime.bridgeTools = new Map(persisted.bridgeTools.filter(row =>
      Array.isArray(row) && typeof row[0] === "string" && row[1] && typeof row[1] === "object").slice(-1024));
  }
  runtime.sealedOuterCallIds = Array.isArray(persisted.sealedOuterCallIds) ? persisted.sealedOuterCallIds : [];
  runtime.wireFingerprint = persisted.wireFingerprint;
  if (Array.isArray(persisted.hookReceipts)) {
    runtime.hookReceipts = new Set(persisted.hookReceipts.slice(-1024));
  }
  runtime.stepFingerprint = persisted.stepFingerprint;
  runtime.midTurnCharges = Array.isArray(persisted.midTurnCharges) ? persisted.midTurnCharges.slice(-48) : [];
  runtime.midTurnAfterTokens =
    typeof persisted.midTurnAfterTokens === "number" && Number.isFinite(persisted.midTurnAfterTokens)
      ? persisted.midTurnAfterTokens
      : null;
  runtime.firstStepPrefixCommit = persisted.firstStepPrefixCommit ?? null;
  runtime.appendOnly = persisted.appendOnly;
  runtime.appendOnlyReason = persisted.appendOnlyReason;
  runtime.checkpoint = persisted.checkpoint;
  if (!presetChanged) {
    if (!paused) runtime.noticeFingerprint = persisted.noticeFingerprint;
    runtime.foldRejections = persisted.foldRejections;
  }
  if (persisted.state) {
    if (typeof persisted.state.provider === "string") runtime.state!.provider = persisted.state.provider;
    if (Array.isArray(persisted.state.bridgeRoutes)) {
      runtime.state!.bridgeRoutes = persisted.state.bridgeRoutes.filter(route => typeof route === "string");
    }
    const tool = persisted.state.lastToolRoute;
    if (typeof tool?.fingerprint === "string" && typeof tool.route === "string") {
      runtime.state!.lastToolRoute = tool;
    }
    for (const key of ["archiveMissCount", "peakTokens", "cacheReads", "promptTokens", "nativeCompactions", "foldCallCount"] as const) {
      const value = finiteNumber(persisted.state[key]);
      if (value !== undefined && value >= 0 && Number.isSafeInteger(value)) runtime.state![key] = value;
    }
  }

  const sameRoute = !modelChanged && (!previousRoute || previousProvider === provider);
  if (sameRoute) {
    const echo = persisted.bridgeUsageEcho;
    if (echo && echo.request === runtime.wireFingerprint && Array.isArray(echo.callIds)) {
      runtime.bridgeUsageEcho = echo;
    }
    if (process.env.SPINE_OBSERVE_CUTS === "1") runtime.cutUsage = persisted.cutUsage;
    runtime.meteredRequest = persisted.meteredRequest;
    if (!paused) runtime.usageAnchor = persisted.usageAnchor;
  }
  const sameBudget = persisted.usableWindow === undefined || persisted.usableWindow === usableWindow;
  const sameRegime = persisted.regime === undefined || persisted.regime === controller.regime;
  const foldProvider = prepared?.foldProvider ?? prepared?.provider;
  const sameFoldRoute = !modelChanged && (!foldProvider || foldProvider === (persisted.state?.provider ?? "antigravity"));
  if (sameFoldRoute && sameBudget && sameRegime && !presetChanged && !paused && !foldPaused(runtime)) {
    runtime.grant = compatibleHistoricalGrant(persisted.grant, window);
    if (persisted.deferredGrant && !runtime.grant && runtime.noticeFingerprint) {
      runtime.deferredGrant = compatibleHistoricalGrant(persisted.deferredGrant, window) ?? undefined;
    }
  }

  return runtime;
}

export function serializePenroRuntime(runtime: PenroRuntimeController, activeModel?: string): string {
  const e = runtime.policy.est;
  const p = runtime.policy;
  const observedCacheRoutes = new Set(runtime.observedCacheRoutes);
  if (runtime.observedCache && runtime.cacheRouteKey) observedCacheRoutes.add(runtime.cacheRouteKey);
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
    // Only experimental evicts at 256, in upstream ingress registration.
    pending: [...runtime.pending.entries()],
    recalledThisTurn: [...runtime.recalledThisTurn],
    lastRead: [...runtime.lastRead.entries()].slice(-1024),
    observedModelFps: runtime.observedModelFps,
    observedUserFps: runtime.observedUserFps,
    observedHistory: runtime.observedHistory,
    observedProjection: runtime.observedProjection,
    deferredGrant: runtime.noticeFingerprint && !runtime.grant ? runtime.deferredGrant : undefined,
    failedReadSteps: runtime.failedReadSteps?.size ? [...runtime.failedReadSteps] : undefined,
    archiveReadSteps: runtime.archiveReadSteps?.size ? [...runtime.archiveReadSteps] : undefined,
    pendingReadSteps: runtime.pendingReadSteps,
    bridgeTools: runtime.bridgeTools?.size ? [...runtime.bridgeTools] : undefined,
    hookReceipts: runtime.hookReceipts?.size ? [...runtime.hookReceipts] : undefined,
    bridgeUsageEcho: runtime.bridgeUsageEcho,
    sealedOuterCallIds: runtime.sealedOuterCallIds,
    wireFingerprint: runtime.wireFingerprint,
    stepFingerprint: runtime.stepFingerprint,
    cutUsage: runtime.cutUsage,
    foldRejections: runtime.foldRejections,
    appendOnly: runtime.appendOnly,
    appendOnlyReason: runtime.appendOnlyReason,
    observedCache: runtime.observedCache,
    route: runtime.route,
    observedCacheRoutes: observedCacheRoutes.size ? [...observedCacheRoutes] : undefined,
    checkpoint: runtime.checkpoint,
    meteredRequest: runtime.meteredRequest,
    usageAnchor: runtime.usageAnchor,
    noticeFingerprint: runtime.noticeFingerprint,
    contextWindow: runtime.contextWindow,
    usableWindow: runtime.usableWindow,
    maxTokens: runtime.maxTokens,
    regime: runtime.regime,
    observedRequests: runtime.observedRequests,
    observedCacheRead: runtime.observedCacheRead,
    consecutiveUncachedRequests: runtime.consecutiveUncachedRequests,
    uncachedObserved: runtime.uncachedObserved,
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

// DSH invalidates the grant on every surface change. The serialized grant
// carries wire fingerprints and cannot be copied from a live controller.
export function retainSurface(runtime: PenroRuntimeController, controller: PenroSessionController): void {
  runtime.grant = null;
  runtime.latest = controller.latest;
  runtime.latestFromUsage = controller.latestFromUsage;
  runtime.lastOutputTokens = controller.lastOutputTokens;
}

export function rebasePenroSurface(runtime: PenroRuntimeController, deltaTokens: number): void {
  const controller = observer(runtime);
  controller.rebaseSurface(deltaTokens, { surface: { contentGeneration: 0 } });
  retainSurface(runtime, controller);
}

// Usage arrives separately from the assistant payload. Share only the policy
// so observing the bill cannot advance a real step or expire pending reads.
export function observeProviderUsage(
  runtime: PenroRuntimeController,
  usageOrPrompt: number | {
    inputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  },
  outputTokens?: number
): void {
  const usage = typeof usageOrPrompt === "number" ? { inputTokens: usageOrPrompt, outputTokens } : usageOrPrompt;
  const controller = new PenroSessionController({ liveConfig: runtime.tierSettings }, runtime.state ?? {}, {});
  const session = { surface: { contentGeneration: 0 } };
  controller.session = new WeakRef(session);
  const source = { provider: runtime.state?.provider ?? "antigravity", model: runtime.model };
  controller.routeKey = JSON.stringify([source.provider, source.model]);
  controller.model = runtime.model;
  controller.tier = runtime.tier;
  controller.policy = runtime.policy;
  controller.regime = runtime.regime;
  controller.observedRequests = runtime.observedRequests ?? 0;
  controller.observedCacheRead = runtime.observedCacheRead ?? 0;
  controller.consecutiveUncachedRequests = runtime.consecutiveUncachedRequests ?? 0;
  controller.uncachedObserved = runtime.uncachedObserved ?? false;
  controller.latestFromUsage = runtime.latestFromUsage;
  controller.lastOutputTokens = runtime.lastOutputTokens;
  controller.observe({
    type: "assistant/message",
    data: { message: { content: [], source }, usage },
  }, session);
  runtime.lastOutputTokens = controller.lastOutputTokens;
  runtime.tier = controller.tier;
  runtime.observedRequests = controller.observedRequests;
  runtime.observedCacheRead = controller.observedCacheRead;
  runtime.consecutiveUncachedRequests = controller.consecutiveUncachedRequests;
  runtime.uncachedObserved = controller.uncachedObserved;
  if (controller.latestSurfaceGen !== undefined) {
    runtime.latest = controller.latest;
    runtime.latestFromUsage = controller.latestFromUsage;
    runtime.usageAnchor = runtime.meteredRequest && {
      ...runtime.meteredRequest,
      prompt: runtime.latest,
      output: runtime.lastOutputTokens ?? 0,
    };
  }
}

// DSH combines all archive operands into one miss per completed assistant
// step. A corrected result or late nested dispatch can finish in a later
// process, so retain that boundary even across separate observeReads calls.
class ReceiptObserver extends PenroSessionController {
  private readingStep?: number;

  constructor(state: PenroRuntimeState, private readonly archiveSteps: Set<number>, engine: object, pairing: object) {
    super(engine, state, pairing);
  }

  override observeReads(messages: unknown[], step: number, session: unknown): void {
    this.readingStep = step;
    try {
      super.observeReads(messages, step, session);
    } finally {
      this.readingStep = undefined;
    }
  }

  override recordArchiveMiss(source?: string): void {
    if (this.readingStep !== undefined) {
      if (this.archiveSteps.has(this.readingStep)) return;
      this.archiveSteps.add(this.readingStep);
    }
    super.recordArchiveMiss(source);
  }
}

// Wire events and provider billing arrive separately. Share the live maps
// with the DSH controller so expiry and reread outcomes follow its policy.
// `state` carries `frozen` (upstream state.frozen) and `preset` so
// recordArchiveMiss/recordReread/expireOffloads follow the live preset.
export function observer(runtime: PenroRuntimeController, engine: object = {}, pairing: object = {}) {
  if (!runtime.state) runtime.state = { preset: runtime.preset ?? runtime.policy.settings.preset };
  runtime.state.preset = runtime.policy.settings.preset;
  runtime.state.frozen = runtime.frozen;
  // DSH captures the host meter in its constructor, before the first read.
  const controller = new ReceiptObserver(runtime.state, runtime.archiveReadSteps ??= new Set(), engine, pairing);
  Object.assign(controller, runtime.foldRejections);
  controller.steps = runtime.steps;
  controller.regime = runtime.regime;
  controller.observedRequests = runtime.observedRequests;
  controller.observedCacheRead = runtime.observedCacheRead;
  controller.consecutiveUncachedRequests = runtime.consecutiveUncachedRequests;
  controller.uncachedObserved = runtime.uncachedObserved;
  controller.latest = runtime.latest;
  controller.latestFromUsage = runtime.latestFromUsage;
  controller.lastOutputTokens = runtime.lastOutputTokens;
  controller.pending = runtime.pending;
  controller.recalledThisTurn = runtime.recalledThisTurn;
  controller.lastRead = runtime.lastRead;
  controller.policy = runtime.policy;
  return controller;
}

export function foldPaused(runtime: PenroRuntimeController): boolean {
  return observer(runtime).foldPaused();
}

export function retainFoldRejections(runtime: PenroRuntimeController, controller: PenroSessionController): void {
  const { turnFoldRejections, consecutiveFoldRejections, foldPausedForTurn, foldCooldownUntilStep } = controller;
  const { ignoreStreak, noticeCooldown, urgentCooldown, detachedSteps, detachedRepeatStep,
    postFoldUntil, postL3Until, exchangeTokens, invitation } = controller;
  runtime.foldRejections = {
    turnFoldRejections, consecutiveFoldRejections, foldPausedForTurn, foldCooldownUntilStep,
    ignoreStreak, noticeCooldown, urgentCooldown, detachedSteps, detachedRepeatStep,
    postFoldUntil, postL3Until, exchangeTokens, invitation,
  };
  if (controller.foldPaused()) {
    runtime.grant = null;
    runtime.deferredGrant = undefined;
  }
}

export function recordArchiveRejection(runtime: PenroRuntimeController): void {
  const controller = observer(runtime);
  controller.recordFoldRejection("Unknown or unavailable session archive");
  retainFoldRejections(runtime, controller);
}

export function recordBundledFoldRejection(runtime: PenroRuntimeController): void {
  const controller = observer(runtime);
  controller.recordFoldRejection("Fold must be called alone", controller.foldPaused());
  retainFoldRejections(runtime, controller);
}

export function observeNewUserTurn(runtime: PenroRuntimeController, controller: PenroSessionController = observer(runtime)): void {
  runtime.failedReadSteps?.clear();
  runtime.archiveReadSteps?.clear();
  runtime.bridgeTools?.clear();
  runtime.bridgeUsageEcho = undefined;
  controller.observe({ type: "turn/start" }, controller.session?.deref());
  retainFoldRejections(runtime, controller);
  runtime.grant = null;
  if (isPaused(controller.state)) return;
  runtime.lastOutputTokens = controller.lastOutputTokens;
  runtime.midTurnCharges = [];
  runtime.midTurnAfterTokens = null;
  runtime.noticeFingerprint = undefined;
  runtime.pendingReadSteps = [];
}

export function observeNativeCompaction(runtime: PenroRuntimeController, count: number): void {
  runtime.nativeCompacted = true;
  // observedHistory already represents the newly accepted, compacted input.
  runtime.observedProjection = undefined;
  runtime.failedReadSteps?.clear();
  runtime.bridgeUsageEcho = undefined;
  const stats = runtime.state ??= {};
  stats.nativeCompactions = count;
  const controller = observer(runtime);
  controller.onNativeCompacted();
  retainFoldRejections(runtime, controller);
  retainSurface(runtime, controller);
  runtime.noticeFingerprint = undefined;
  runtime.meteredRequest = undefined;
  runtime.cutUsage = undefined;
  runtime.usageAnchor = undefined;
}

// A native summary may replace a prefix while retaining the last few tool
// rounds. Find the longest previously observed suffix now at the front.
function retainedOffset(previous: string[], current: string[]): number {
  const start = Math.max(0, previous.length - current.length);
  for (let offset = start; offset < previous.length; offset++) {
    if (previous[offset] !== current[0]) continue;
    let i = offset + 1;
    while (i < previous.length && previous[i] === current[i - offset]) i++;
    if (i === previous.length) return offset;
  }
  return previous.length;
}

function readArguments(args: Record<string, unknown> | undefined) {
  const input = canonicalToolArgs(args);
  // DSH tokenizes unrecognized fields. Remove translated aliases to keep a
  // literal path with spaces intact and a grep pattern out of file reuse.
  if (input.Query !== undefined) input.query ??= input.Query;
  for (const alias of ["Path", "AbsolutePath", "TargetFile", "FilePath", "absolutePath",
    "targetFile", "CommandLine", "commandLine", "cmd", "Query"]) delete input[alias];
  return input;
}

function normalizedCalls(modelParts: GeminiPart[]) {
  const content = modelParts.flatMap(part => {
    if (!part.functionCall) return [];
    const { name, args, id } = part.functionCall;
    return [{
      type: "tool-call", id: id?.trim(),
      name: isSpineContextTool(name) ? "live_compact_context" :
        name === "grep_search" ? "grep" : name === "shell_exec" ? "shell" : canonicalToolName(name),
      arguments: readArguments(args),
    }];
  });
  return { content };
}

// Hook transcripts omit nested dispatches. If a sibling is still pending,
// retain only parsed operands for DSH to combine with the other reads later.
function deferredReads(events: Dispatch[], shadowDir: string): Dispatch[] {
  const unavailable = failedCalls(events);
  const reads: Dispatch[] = [];
  for (const { type, data } of events) {
    const id = data.subCallId ?? data.callId;
    if (type !== "tool/ptc-dispatch" || typeof id !== "string" || !id || unavailable.has(id)) continue;
    unavailable.add(id);
    if (typeof data.name !== "string" || data.name === "live_compact_context" || data.name === "penro_context") continue;
    const args = data.arguments && typeof data.arguments === "object" && !Array.isArray(data.arguments)
      ? readArguments(data.arguments as Record<string, unknown>) : data.arguments;
    const paths = collectReadTargets(data.name, args, shadowDir);
    if (paths.length) reads.push({
      type, data: { rootCallId: data.rootCallId ?? data.callId, subCallId: id, name: "read", arguments: { paths } },
    });
  }
  return reads;
}

// A completed receipt can be redelivered after a genuine user turn has
// cleared the pending calls. Keep only its digest, never the dispatch payload.
function acceptHookReceipt(
  runtime: PenroRuntimeController, callId: string, stepIdx: number | undefined, dispatches: Dispatch[],
) {
  if (stepIdx === undefined || !Number.isSafeInteger(stepIdx) || stepIdx < 0) return true;
  const key = sha256Hex(JSON.stringify([callId, stepIdx, canonicalJsonValue(dispatches)]));
  const receipts = runtime.hookReceipts ??= new Set();
  if (receipts.has(key)) return false;
  if (receipts.size >= 1024) receipts.delete(receipts.values().next().value!);
  receipts.add(key);
  return true;
}

export function deferBridgeToolObservation(
  runtime: PenroRuntimeController, callId: string, dispatches: Dispatch[], offloaded: boolean,
  shadowDir = "", stepIdx?: number,
): void {
  if (!callId || runtime.frozen || runtime.state?.enabled === false) return;
  if (!acceptHookReceipt(runtime, callId, stepIdx, dispatches)) return;
  const tools = runtime.bridgeTools ??= new Map<string, BridgeTool>();
  const previous = tools.get(callId);
  const hookStep = stepIdx ?? null;
  if (previous?.hookStep === hookStep ||
      (typeof previous?.hookStep === "number" && (stepIdx === undefined || stepIdx < previous.hookStep))) return;
  const tool = previous?.hookStep === undefined ? previous ?? {} : {};
  tool.hookStep = hookStep;
  // Experimental stores a discount counter, never an assistant step.
  if (offloaded && runtime.preset !== "experimental") {
    const target = "ingress:" + callId;
    if (tool.step === undefined) tool.registeredAt = runtime.pending.get(target);
    else if (runtime.pending.has(target)) runtime.pending.set(target, tool.step);
  }
  tools.set(callId, tool);
  if (runtime.preset === "paper-v1" || !dispatches.length || tool.success === false) return;
  const reads = deferredReads(dispatches.filter(({ data }) => (data.rootCallId ?? data.callId) === callId), shadowDir);
  if (!reads.length) return;
  if (tool.step === undefined || tool.success === undefined) {
    tool.reads = reads;
    return;
  }
  if (!tool.runCode) return;
  const step = tool.step;
  const pending = runtime.pendingReadSteps?.find(row => row[1] === step);
  if (pending) {
    (pending[2] ??= []).push(...reads);
    return;
  }
  // The complete outer result arrived first. Learn only the previously
  // unavailable nested evidence, without replaying the assistant or siblings.
  const message = { content: [{ type: "tool-call", id: callId, name: "run_code", arguments: {} }] };
  withShadowDirectory(shadowDir, () => observer(runtime).observeReads([message], step, { snapshotEvents: () => reads }));
}

/** Replay only unseen events. A late parallel result completes its original
 * step in arrival order. Turn boundaries retire unfinished groups immediately. */
export function observeAssistantSteps(
  runtime: PenroRuntimeController, contents: GeminiContent[], fingerprints: string[], shadowDir: string,
  newUserIndex?: number, isRealUserPrompt?: (message: GeminiContent) => boolean,
  ptcDispatches?: Dispatch[],
  onAssistant?: (index: number, echo?: BridgeUsageEcho) => void,
  hookStepIdx?: number,
) {
  // A Gemini row is not necessarily the end of a tool group. Settle the
  // invitation in notice() after the complete, paired surface is available.
  const controller = observer(runtime, {}, { after: () => false });
  const session = { snapshotEvents: (): unknown[] => [] };
  controller.session = new WeakRef(session);
  const paused = isPaused(controller.state);
  const pairing = paused ? undefined : pairToolResponses(contents);
  const tools = runtime.bridgeTools ??= new Map<string, BridgeTool>();
  if (paused) tools.clear();
  const failed = runtime.failedReadSteps ??= new Map<string, number>();
  if (paused) failed.clear();
  const modelKeys = new Map<number, string>();
  // A Bridge request can contain several previously unseen model steps.
  // Do not expire a Hook trial while replaying steps before its issuance.
  const deferred = new Map<string, number>();
  for (const [id, tool] of tools) {
    if (tool.registeredAt === undefined) continue;
    const target = "ingress:" + id;
    if (runtime.pending.get(target) !== tool.registeredAt) continue;
    deferred.set(target, tool.registeredAt);
    runtime.pending.delete(target);
  }
  function restoreTrials() {
    for (const [target, step] of deferred) {
      if (!runtime.pending.has(target)) runtime.pending.set(target, step);
    }
    deferred.clear();
  }
  let modelOffset = 0;
  let priorUsers = runtime.observedUserFps;
  if (runtime.nativeCompacted) {
    runtime.nativeCompacted = undefined;
    const models = fingerprints.filter((_, i) => contents[i]!.role === "model" &&
      (!contents[i]!.parts.some(p => p.functionResponse) || isMixedToolResponse(contents[i]!)));
    modelOffset = retainedOffset(runtime.observedModelFps, models);
    if (isRealUserPrompt && priorUsers) {
      const users = fingerprints.filter((_, i) => isRealUserPrompt(contents[i]!));
      priorUsers = priorUsers.slice(retainedOffset(priorUsers, users));
    }
  }
  const waiting = new Map(runtime.pendingReadSteps?.map(row => [row[0], row]));
  const observed: string[] = [];
  type ReadStep = NonNullable<ReturnType<typeof controller.readSteps.get>>;
  const pending = new WeakMap<ReadStep, PendingRead>();
  const users: string[] = [];
  let newTurn = false;
  withShadowDirectory(shadowDir, () => {
    for (const [index, msg] of contents.entries()) {
      // A host can put the last tool receipt and the next task in one
      // message. Finish that tool step before turn/start retires it.
      const hasReceipt = msg.parts.some(part => part.functionResponse);
      if (hasReceipt) {
        for (const [partIndex, part] of msg.parts.entries()) {
          const call = pairing?.responseCallByPart.get(index + ":" + partIndex);
          if (!call) continue;
          const group = controller.readSteps.get(call.id);
          const message = { toolCallId: call.id, isError: isGeminiToolError(part.functionResponse?.response) };
          const failureKey = modelKeys.get(call.index) + ":" + call.id;
          const tool = tools.get(call.id);
          const hookReads = index === contents.length - 1 && call.name === "run_code" &&
            !message.isError && ptcDispatches?.length ? ptcDispatches : undefined;
          if (!group) {
            // A corrected failure can arrive after the step was settled.
            // Only the matching call is new evidence. A replay must neither
            // bill the model again nor relearn its successful siblings.
            const failedStep = failed.get(failureKey);
            if (!message.isError && failedStep !== undefined) {
              failed.delete(failureKey);
              const parts = contents[call.index]!.parts.filter(p => p.functionCall?.id?.trim() === call.id);
              const session = hookReads && { snapshotEvents: () => hookReads };
              controller.observeReads([normalizedCalls(parts), message], failedStep, session);
              if (tool?.step === failedStep) {
                tool.success = true;
                if (hookReads) tool.hookStep = hookStepIdx ?? null;
              }
              continue;
            }
            // The lease may have ended after Bridge saw the outer result but
            // before its Hook delivered the nested reads.
            if (hookReads && tool?.success && tool.hookStep === undefined) {
              deferBridgeToolObservation(runtime, call.id, hookReads, false, shadowDir, hookStepIdx);
            }
            continue;
          }
          if (message.isError) failed.set(failureKey, group.step);
          else failed.delete(failureKey);
          const entry = pending.get(group)!;
          if (tool?.step === group.step) {
            tool.success = !message.isError;
            if (tool.runCode && tool.success && tool.reads) (entry[2] ??= []).push(...tool.reads);
            delete tool.reads;
          }
          // Hook dispatch evidence belongs only to its trailing result, even
          // when an earlier run_code in this transcript reused the outer ID.
          if (hookReads && acceptHookReceipt(runtime, call.id, hookStepIdx, hookReads)) {
            if (tool) tool.hookStep = hookStepIdx ?? null;
            const events = group.remaining.size > 1 ? deferredReads(hookReads, shadowDir) : hookReads;
            const siblings = entry[2]?.filter(event => event.data.rootCallId !== call.id) ?? [];
            entry[2] = [...siblings, ...events];
          }
          session.snapshotEvents = () => entry[2] ?? [];
          controller.observe({ type: "tool/result", seq: index, data: { message } }, session);
        }
      }
      if (index === newUserIndex || isRealUserPrompt?.(msg)) {
        const fp = fingerprints[index]!;
        const changed = priorUsers ? priorUsers[users.length] !== fp : !runtime.observedModelFps.length;
        users.push(fp);
        newTurn = newUserIndex !== undefined && index <= newUserIndex && changed;
        // Inserting a host reminder can shift the raw anchor index without
        // adding a genuine turn. Older snapshots only have that raw anchor.
        if (newTurn || (index === newUserIndex && !priorUsers)) {
          restoreTrials();
          observeNewUserTurn(runtime, controller);
        }
        continue;
      }
      if (msg.role !== "model" || (hasReceipt && !isMixedToolResponse(msg))) continue;
      const fp = fingerprints[index]!;
      // A replacement transcript can reuse both the call ID and the exact
      // same model payload under a different genuine prompt.
      const previous = modelOffset + observed.length;
      const isNew = newTurn || runtime.observedModelFps[previous] !== fp;
      const key = observed.length + ":" + fp;
      modelKeys.set(index, key);
      observed.push(fp);
      const prior = isNew ? undefined : waiting.get(previous + ":" + fp);
      // Session usage is displayed during a pause. Only policy observations
      // below this callback are suspended, as in DSH's session/event handler.
      if (isNew) {
        const echo = runtime.bridgeUsageEcho;
        runtime.bridgeUsageEcho = undefined;
        onAssistant?.(index, previous === runtime.observedModelFps.length ? echo : undefined);
      }
      if (paused || (!isNew && !prior)) continue;
      const message = normalizedCalls(msg.parts);
      if (!prior) {
        for (const call of message.content) {
          if (!call.id) continue;
          if (isBridgeCallId(call.id)) markBridgeRoute(runtime);
          const queued = tools.get(call.id);
          const tool = queued?.step === undefined ? queued ?? {} : {};
          tool.step = controller.steps + 1;
          tool.runCode = call.name === "run_code";
          const target = "ingress:" + call.id;
          if (deferred.delete(target) && !runtime.pending.has(target)) runtime.pending.set(target, tool.step);
          delete tool.registeredAt;
          tools.set(call.id, tool);
        }
      }
      // Rebuild a partially delivered group through DSH's own observe()
      // without advancing the live step or expiring its pending trials.
      const recipient = prior ? new PenroSessionController({}, runtime.state ?? {}, {}) : controller;
      if (prior) {
        recipient.session = controller.session;
        recipient.policy = controller.policy;
        recipient.readSteps = controller.readSteps;
        recipient.steps = prior[1] - 1;
      }
      recipient.observe({ type: "assistant/message", seq: index, data: { message } }, session);
      const lastId = message.content.at(-1)?.id;
      const group = lastId && controller.readSteps.get(lastId);
      if (group && group.messages[0] === message) {
        pending.set(group, prior?.[2] ? [key, group.step, prior[2]] : [key, group.step]);
      }
    }
  });
  runtime.observedModelFps = observed;
  if (isRealUserPrompt) runtime.observedUserFps = users;
  runtime.pendingReadSteps = [...new Set(controller.readSteps.values())].map(group => pending.get(group)!);
  if (deferred.size) {
    restoreTrials();
    if (controller.steps !== runtime.steps) controller.expireOffloads();
  }
  const unfinished = new Set(runtime.pendingReadSteps.map(row => row[1]));
  for (const [id, tool] of tools) {
    const stale = tool.step === undefined
      ? controller.steps !== runtime.steps
      : tool.step !== controller.steps && !unfinished.has(tool.step);
    if (stale) tools.delete(id);
  }
  runtime.steps = controller.steps;
}

export { POLICY_PRIORS, PolicyController };
