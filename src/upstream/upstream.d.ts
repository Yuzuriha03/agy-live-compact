declare module "*/upstream/client.js" {
  type Route = { provider: string; model: string };
  export const GROUPS: Array<{ id: string; keys: string[] }>;
  export const SUMMARY_IDS: string[];
  export const OPTIONS: Record<string, string[]>;
  export const BOOLEAN_DEFAULTS: Record<string, boolean>;
  export const SELECT_DEFAULTS: Record<string, boolean | string>;
  export const NUMBER_MIN: Record<string, number>;
  export const settingScript: string;
  export function parseSetting(name: string, raw: string): { kind: "set"; value: unknown } | { kind: "clear" } | undefined;
  export function readRoutes(text: string): Route[] | undefined;
  export function checkRoutes(rows: Route[]): Array<{
    value: Route;
    errors: { provider?: string; model?: string };
    error?: string;
  }>;
}

declare module "*/upstream/penro-ingress-kind.js" {
  export function ingressHint(meta: unknown): boolean | undefined;
  export function weakToken(value: unknown): boolean;
  export function captureLegacyKind(tools: unknown, exec: unknown): void;
  export function readIngress(exec: unknown, result: unknown, dispatches: unknown[]): boolean;
}

declare module "*/upstream/penro-route.js" {
  export function appendOnlyReason(
    engine: object, agent: { session: object; options?: object }, mode: string,
    options?: Record<string, unknown>, selected?: object | null,
    routes?: ReadonlyArray<{ provider: string; model: string }>,
  ): "forced" | "protected-replay" | "responses" | "continuation" | null;
}

declare module "*/upstream/shadow-search.js" {
  export function searchShadow(options: {
    dir: string; pattern: string; limit: number; ignoreCase: boolean; maxFileBytes: number;
  }): { matches: Array<{ line: number; text: string }> };
}

declare module "*/upstream/shadow.js" {
  export function shadowFileBody(sessionKey: string, body: string): string;
  export function drainRewrite(notes: Array<{ kind: "cut"; saved: number; afterPrefix: number }>): number;
  export function reviewCutBatches(dir: string): Record<string, unknown>;
  export function flushDrainStats(dir: string, notes: object[], meta: object): number;
  export function ensureShadowDir(dir: string, options?: {env: NodeJS.ProcessEnv}): string;
  export function shadowMaxBytes(env?: Record<string, string | undefined>): number;
  export function shadowDirectory(): string;
  export function appendCutUsage(dir: string, batch: object): void;
  export function readCutUsage(dir: string): object[];
  export function sessionDir(root: string, key: string): string;
  export function shadowDirLocked(dir: string): boolean;
  export function directoryIdentity(dir: string): string | undefined;
  export function ensureShadowDirIdentity(dir: string): string | undefined;
  export function shadowFileIdentity(file: string, fd: number): boolean;
  export function tightenCreatedShadow(file: string, fd: number): void;
  export function recordHybridStats(dir: string, count: string, savedTokens: number): void;
}

declare module "*/upstream/penro-economics.js" {
  export interface UsageState {
    pendingCutUsage?: { root: string; generation: string; batch: object };
    lastCutUsage?: { provider: string; model: string; tokens: Record<string, number> };
  }
  export function economics(dir: string, args: string[]): Record<string, unknown>;
  export function observeBatch(state: UsageState, session: object, notes: object[], trigger: string): void;
  export function observeUsage(state: UsageState, session: object, event: object): void;
}

declare module "*/upstream/prune-marker.js" {
  export const PRUNE_MARKER: string;
  export function pruneMarkerPositions(text: unknown): number[];
  export function hasPruneMarker(text: unknown): boolean;
}

declare module "*/upstream/raw.js" {
  export function contentHash(text: string | Uint8Array): string;
  export { PRUNE_MARKER, hasPruneMarker } from "*/upstream/prune-marker.js";
  export function prunedTextContradictsOriginal(prunedText: string, originalText: string): boolean;
  export function verifyRawText(
    record: { ok: boolean; toolCallId: string; path: string; sha256: string; bytes: number },
    text: string
  ): { ok: boolean; toolCallId: string };
}

declare module "*/upstream/penro-ingress.js" {
  export function offload(
    engine: import("../host/ingress-vault.js").IngressEngine,
    exec: {
      name: string;
      callId: string;
      rootCallId?: string;
      parent?: unknown;
      arguments: Record<string, unknown>;
      agent: { session: { id: string } };
    },
    result: { content: Array<{ type: "text"; text: string }>; isError: boolean; value?: Record<string, unknown> },
    controller: {
      markBridge(session: object): void;
      steps: number;
      latest: number;
      pending: Map<string, number>;
      rates: [number, number, number];
      cacheWriteMultiplier: number;
      policy: import("*/upstream/penro-policy.js").PolicyController;
      estimate: (text: string) => number;
      sealed: () => boolean;
      log: (kind: string, details: { target: string; ingressSavedTokens: number; reason?: "append-only-pressure" }, record?: () => void) => void;
      state?: { frozen?: boolean; enabled?: boolean; guardedRequest?: unknown };
    },
    settings: { ingressOffload: boolean; ingressMinTokens: number },
    revisionNotice?: unknown,
    previousRead?: unknown
  ): { kind: "accept"; content: Array<{ type: "text"; text: string }> } | undefined;
}

declare module "*/upstream/penro-vault.js" {
  export function officialIndexTarget(
    data: { officialBackup?: string; summary?: Array<string | { text: string }> } | Array<string | { text: string }>
  ): string | undefined;
  export function readArchive(
    session: { id: string; snapshotEvents(): unknown[]; eventAt(seq: number): unknown; surface: { nodes: number[] } },
    args: import("../host/read.js").ReadArguments,
    estimate: (text: string) => number,
    origin?: undefined,
    onContent?: (source: string) => void
  ): import("../host/read.js").ArchiveReadPage;
  export function archive(
    engine: unknown,
    agent: unknown,
    target: string,
    text: string,
    extra?: Record<string, unknown>
  ): void;
  export function archiveBatch(
    engine: unknown,
    agent: unknown,
    items: Array<{ target: string; text: string; extra?: Record<string, unknown> }>,
    verify?: () => void
  ): void;
  export function loadArchive(
    session: unknown,
    target: string,
    cap?: number
  ): { record: { messages?: unknown[]; catalog?: string }; text: string };
  export function loadWorkerIngress(
    sid: string, target: string, cap?: number
  ): { record: { resultFrom?: number; previewSha256?: string; bytes: number }; text: string };
}

declare module "*/upstream/penro-ids.js" {
  export function archiveTarget(target: string): { key: string; resultSeq?: number } | undefined;
  export function validId(id: unknown): id is string;
  export function validArchiveId(kind: string, id: unknown): id is string;
}

declare module "*/upstream/penro-presets.js" {
  export const DEFAULT_ACTIVE_WORK_HYSTERESIS: number;
  export const lightModel: { preset: string; lambda: number; fidelityContract: boolean };
  export const fidelityContract: string;
  export function resolvePreset(value?: string): "latest" | "paper-v1" | "experimental";
  export function policySettings(options: Record<string, unknown>, defaultLambda?: number): {
    preset: "latest" | "paper-v1" | "experimental";
    lambda: number;
    activeWorkHysteresis: number;
    rentCost?: (ctx: {
      pool: string;
      inputTokens: number;
      savedTokens: number;
      usableWindow: number;
    }) => number;
  };
}

declare module "*/upstream/penro-history.js" {
  export function firstStepFromHistory(session: object, events: object[], classify: (event: unknown) => unknown): import("../types.js").StepReading;
  export function observeNativeStep(state: object, session: object, event: object): void;
  export function recordNativeCompaction(state: object, session: object, seq?: number, compactionId?: string): boolean | void;
  export function appendCutCheckpoint(session: object, message: object, options: object): unknown;
  export function recordLocalCut(state: object, session: object, saved: number): void;
  export function bindStats(state: object, session: object): void;
  export function observePrompt(state: object, event: object, session?: object): void;
  export function restoreStats(state: object, session: object, meter: object, logger?: object, options?: { dock?: boolean }): Promise<boolean | null>;
}

declare module "*/upstream/penro-subagents.js" {
  export function prefixInspector(classify: (event: unknown) => unknown): {
    children(engine: object, parentId: string, catalog: Map<string, object>):
      Promise<Array<import("../types.js").StepReading & { name?: string }>>;
  };
}

declare module "*/upstream/penro-controls.js" {
  export interface SessionControls {
    frozen?: boolean;
    enabled?: boolean;
    preset?: "latest" | "paper-v1" | "experimental";
  }
  export function paused(state?: { frozen?: boolean; enabled?: boolean }): boolean;
  export function bindControls(state: object, session: object): void;
  export function applyControls(state: object, agent: unknown, next: SessionControls, action: string): void;
  export function readControls(
    key: string,
    logger?: { warn?: (message: string) => void }
  ): SessionControls;
  export function changeControls(
    state: { key: string; shadowDir: string; frozen?: boolean; enabled?: boolean; preset?: string; turnEndPending?: boolean; penro?: unknown; maintenanceAbort?: { abort: () => void } },
    agent: unknown,
    action: string,
    value?: unknown
  ): void;
  export { observePrompt } from "*/upstream/penro-history.js";
  export function controlStatus(
    engine: unknown, agent: unknown, controller: unknown, options?: { dock?: boolean }
  ): Promise<Record<string, unknown> | null>;
  export function controlSnapshot(
    engine: unknown, agent: unknown, controller: unknown, options: { dock: boolean; sessionTotals: boolean }
  ): Record<string, unknown>;
}

declare module "*/upstream/penro-read-targets.js" {
  export function normalizeReadPath(path: string): string;
  export function failedCalls(messages: unknown[]): Set<string>;
  export function ptcDispatches(session: unknown, callId: string): Array<{ type: string; data: Record<string, unknown> }>;
  export function collectReadTargets(tool: string, raw: unknown, root: string): string[];
  export function readTargets(tool: string, raw: unknown, root: string): string[];
}

declare module "*/upstream/penro-structure-view.js" {
  export function readable(
    content: unknown,
    tokens?: (text: string) => number
  ): string;
  export function recoverBody(view: string): string;
}

declare module "*/upstream/penro-rates.js" {
  export type RateTuple = [number, number, number];
  export type BillingRegime = "known_cloud" | "unlisted_cloud" | "local" | "flat";
  export const LOCAL_COMPUTE_RATES: readonly [number, number, number];
  export const UNLISTED_CLOUD_RATES: readonly [number, number, number];
  export function isLocalProviderId(provider?: string): boolean;
  export function isLocalEndpointUrl(baseUrl?: string): boolean;
  export function isZeroCostCard(cost?: { input?: number; cacheRead?: number; cacheWrite?: number; output?: number }): boolean;
  export function normalizeModelId(model?: string): string;
  export function resolvePricingCliff(model?: string): number | undefined;
  export interface BillingRoute {
    billingMode?: string;
    engine?: string;
    source?: string;
    provider?: string;
    model?: string;
    baseURL?: string;
    baseUrl?: string;
    endpoint?: string;
    url?: string;
    transport?: string;
    cost?: { input?: number; cacheRead?: number; cacheWrite?: number; output?: number };
    explicitRates?: RateTuple;
    priceRates?: RateTuple;
  }
  export function localTransport(route: BillingRoute): "local" | "address" | undefined;
  export function resolveBillingRegime(route?: BillingRoute, sources?: BillingRoute[]): BillingRegime;
  export function resolvePriceRates(
    model?: string,
    explicit?: RateTuple,
    cost?: { input: number; cacheRead: number; output: number },
    options?: { regime?: BillingRegime; billingMode?: string; provider?: string; baseURL?: string; transport?: string }
  ): RateTuple;
}

declare module "*/upstream/penro-estimators.js" {
  export const POLICY_PRIORS: {
    INIT_REUSE_TAU: number;
    TAU_MIN: number;
    TAU_MAX: number;
    TAU_MAX_STEP_DELTA: number;
    EWMA_TAU_ALPHA: number;
    ARCHIVE_FEEDBACK_DECAY: number;
    ARCHIVE_MISS_BOOST: number;
    INIT_STEP_DELTAS: number[];
    DELTA_WINDOW_LEN: number;
    INIT_OFFLOAD_ALPHA: number;
    INIT_OFFLOAD_BETA: number;
    OFFLOAD_MAX_EFFECTIVE_N: number;
    DEFAULT_PREVIEW_TOKENS: number;
    PREVIEW_METADATA_FLOOR_TOKENS: number;
    DEFAULT_RELOAD_SLICE_TOKENS: number;
    MIN_PAYBACK_CALLS: number;
    PAYBACK_TAU_MULT: number;
    ERROR_INGRESS_FLOOR_TOKENS: number;
    OFFLOAD_Q_MAX: number;
    MAX_CARRY_STEPS: number;
    INIT_COMPACT_OUT: number;
    COMPACT_OUT_MIN: number;
    COMPACT_OUT_MAX: number;
    INIT_SUMMARY_RATIO: number;
    SUMMARY_RATIO_MIN: number;
    SUMMARY_RATIO_MAX: number;
    INIT_FOLD_RATIO: number;
    FOLD_RATIO_MIN: number;
    FOLD_RATIO_MAX: number;
    EWMA_RATIO_ALPHA: number;
    ACTIVE_SKI_RENTAL_MULT: number;
    DEFAULT_CLIFF_MULT: number;
    ROUNDTRIP_IN_TOKENS: number;
    ROUNDTRIP_OUT_TOKENS: number;
    SUFFIX_TEXT_TOKENS: number;
    USER_TURN_PADDING: number;
    DEFAULT_READ_HARD_CAP: number;
    MAX_BRAKING_READS: number;
    MAX_BRAKING_FRACTION: number;
    BRAKING_P90_MULT: number;
    FOLD_OUTPUT_CAP: number;
  };

  export class SessionEstimators {
    tau: number;
    baseTau: number;
    deltas: number[];
    offloadAlpha: number;
    offloadBeta: number;
    ewmaCompactOut: number;
    ewmaSummaryRatio: number;
    ewmaFoldRatio: number;
    prevLatest: number | undefined;
    stageCalls: number;
    doneCompactions: number;
    archiveMisses: number;
    paper: boolean;
    experimental: boolean;
    missedThisTurn: boolean;
    mixedRatio: number;
    carrySteps: number;
    intervalSteps: number;
    offloadDiscounts: number;
    constructor(preset?: string);
    getCarrySteps(): number;
    registerOffload(): number | undefined;
    registerReread(registeredAt?: number): void;
    getTau(): number;
    getDonePaybackTau(): number;
    getCompactOut(): number;
    getSummaryRatio(): number;
    getFoldRatio(): number;
    getDoneMissRate(): number;
    getOffloadPrior(): number;
    onUserTurn(): void;
    decayFeedback(): void;
    resetStepBaseline(): void;
    onSurfaceDelta(deltaTokens: number): void;
    observeStep(latestTokens: number, readHardCap: number): void;
    observeReuse(distanceSteps: number, isArchiveMiss?: boolean): boolean | void;
    observeOffload(reread: boolean): void;
    observeCompaction(obs: {
      kind?: string;
      pool?: string;
      removedTokens: number;
      summaryTokens: number;
      removedSummaryTokens?: number;
      compactionOutputTokens?: number;
    }): void;
    getStepStats(): { gMean: number; gP90: number; gMax: number };
    getBrakingMargin(usableWindow: number, readHardCap: number): number;
    expectedSummaryOut(removedTokens: number): number;
    expectedFoldOut(summaryTokens: number, mixed?: boolean): number;
  }
}

declare module "*/upstream/penro-policy.js" {
  import type { POLICY_PRIORS as PriorsType, SessionEstimators as EstimatorsClass } from "*/upstream/penro-estimators.js";
  import type { RateTuple } from "*/upstream/penro-rates.js";

  export const POLICY_PRIORS: typeof PriorsType;
  export const SessionEstimators: typeof EstimatorsClass;
  export const DEFAULT_ACTIVE_WORK_HYSTERESIS: number;
  export const fidelityContract: string;
  export const lightModel: { preset: string; lambda: number; fidelityContract: boolean };
  export function resolvePreset(value?: string): "latest" | "paper-v1" | "experimental";
  export function policySettings(options: Record<string, unknown>, defaultLambda?: number): {
    preset: "latest" | "paper-v1" | "experimental";
    lambda: number;
    activeWorkHysteresis: number;
    rentCost?: (ctx: {
      pool: string;
      inputTokens: number;
      savedTokens: number;
      usableWindow: number;
    }) => number;
  };

  export interface ContextInventoryNode {
    id: string;
    kind: "user" | "work" | "summary";
    complete: boolean;
    genuineUser?: boolean;
    trailingTokens?: number;
    tokens: number;
  }

  export interface ContextInventoryResult {
    completedNodes: ContextInventoryNode[];
    activeWorkNodes: ContextInventoryNode[];
    summaryNodes: ContextInventoryNode[];
    completedTokens: number;
    activeTotalTokens: number;
    summaryTokens: number;
    summaryCount: number;
    postDoneNonWorkTokens: number;
    postSummarySuffixTokens: number;
  }

  export interface PolicyDecision {
    shouldNotify: boolean;
    mode: "none" | "urgent" | "cliff" | "done" | "active" | "fold";
    urgent: boolean;
    piggybackFold: boolean;
    emergencyTailRelaxed: boolean;
    tauSteps: number;
    brakingMargin: number;
    protectedCount: number;
    protectedTokens: number;
    activeOlderTokens: number;
    inventory: ContextInventoryResult;
    removableTokens: number;
    candidateIds: string[];
    authorizedIds: string[];
    authorizedWorkIds: string[];
    authorizedSummaryIds: string[];
    foldOnlyAuthorized: boolean;
    allowedUpToId?: string;
    protectedTailStartId?: string;
    notice: string;
  }

  export interface PolicyControllerConfig {
    preset?: string;
    usableWindow: number;
    rates: RateTuple;
    cliff?: number;
    cliffMultiplier?: number;
    cacheWriteMultiplier?: number;
    readHardCapTokens?: number;
    lambda?: number;
    conservatism?: number;
    activeWorkHysteresis?: number;
    fidelityContract?: boolean;
    rentCost?: (ctx: {
      pool: string;
      inputTokens: number;
      savedTokens: number;
      usableWindow: number;
    }) => number;
  }

  export class PolicyController {
    cfg: PolicyControllerConfig;
    est: InstanceType<typeof EstimatorsClass>;
    settings: {
      preset: "latest" | "paper-v1" | "experimental";
      lambda: number;
      activeWorkHysteresis: number;
      rentCost?: PolicyControllerConfig["rentCost"];
    };
    rentDone: number;
    rentActive: number;
    rentSummary: number;
    rentMixed: number;
    justCompacted: boolean;
    lastUrgentHeadroom: number | undefined;
    lastCliffHeadroom: number | undefined;
    activeSplitUnlocked: boolean;
    foldAuthorized: boolean;
    foldOnlyLatch: boolean;
    emergencyTailStartId: string | undefined;
    constructor(cfg: PolicyControllerConfig);
    getCarrySteps(): number;
    registerOffload(): number | undefined;
    registerReread(registeredAt?: number): void;
    updateConfig(cfg: PolicyControllerConfig): void;
    updateRates(rates: RateTuple): void;
    getCompactOut(): number;
    getActiveRent(): number;
    getReuseTau(): number;
    getOffloadPrior(): number;
    getSummaryRatio(): number;
    onUserTurn(): void;
    onReuseObserved(distanceSteps: number, isArchiveMiss?: boolean): boolean | void;
    onOffloadOutcome(reread: boolean): void;
    resetStepBaseline(): void;
    onSurfaceDelta(deltaTokens: number): void;
    onLocalWorkPruned(pool: "done" | "active", remainingTokens: number, removedTokens: number): void;
    onCompacted(ev: {
      kind: string;
      pool?: string;
      removedTokens: number;
      summaryTokens: number;
      removedSummaryTokens?: number;
      removedSummaryCount?: number;
      compactionOutputTokens?: number;
    }): void;
    decide(nodes: ContextInventoryNode[], latestTokens: number, options?: {
      quiet?: boolean;
      postCompaction?: boolean;
      allowUrgent?: boolean;
      minimumRelief?: number;
      deferNotice?: boolean;
    }): PolicyDecision;
    getNoticeWindowCheck(decision: PolicyDecision):
      ((relief: number, removed: number, retained: number) => boolean) | undefined;
    onNoticeDelivered(decision: PolicyDecision): void;
  }

  export function computeFixedCompactionCost(
    rates: RateTuple,
    cacheWriteMultiplier: number,
    inputAfter: number,
    compactOutputTokens: number,
    suffixRewriteTokens: number
  ): number;
  export function computeReworkCost(
    rates: RateTuple,
    cacheWriteMultiplier: number,
    latestTokens: number,
    itemTokens?: number
  ): number;
  export function measuredPreviewFloorBase(
    actualPreviewTokens: number,
    contentPreviewTokens?: number
  ): number;
  export function shouldOffloadMeasuredIngress(
    rates: RateTuple,
    cacheWriteMultiplier: number,
    latestTokens: number,
    carryCalls: number,
    totalTokens: number,
    actualPreviewTokens: number,
    qOffload: number,
    readHardCap: number,
    contentPreviewTokens?: number
  ): boolean;
  export function computeBashIngressThreshold(
    rates: RateTuple,
    cacheWriteMultiplier: number,
    latestTokens: number,
    carryCalls: number,
    previewTokens: number,
    qOffload?: number,
    readHardCap?: number
  ): number;
  export function isUserTurnBoundary(node: Pick<ContextInventoryNode, "kind" | "genuineUser">): boolean;
  export function inventoryContext(nodes: ContextInventoryNode[]): ContextInventoryResult;
  export function renderDecisionNotice(decision: PolicyDecision): string;
  export function deletionBoundaryError(
    decision: Pick<PolicyDecision, "authorizedIds" | "authorizedSummaryIds" | "authorizedWorkIds"> & {
      mode?: string;
      foldOnlyAuthorized?: boolean;
    },
    requestedIds: string[]
  ): string | null;
  export function validateDeletionBoundary(
    decision: Pick<PolicyDecision, "authorizedIds" | "authorizedSummaryIds" | "authorizedWorkIds"> & {
      mode?: string;
      foldOnlyAuthorized?: boolean;
    },
    requestedIds: string[]
  ): boolean;
  export function normalizeModelId(model?: string): string;
  export function resolvePricingCliff(model?: string): number | undefined;
  export function resolvePriceRates(
    model?: string,
    explicit?: RateTuple,
    cost?: { input: number; cacheRead: number; output: number }
  ): RateTuple;
  export function resolveModelConservatism(
    model?: string,
    override?: "auto" | "light" | "standard" | number,
    preset?: string,
    hysteresis?: number,
    options?: { regime?: import("*/upstream/penro-rates.js").BillingRegime; uncachedObserved?: boolean }
  ): {
    lambda: number;
    activeWorkHysteresis: number;
    fidelityContract: boolean;
  };
}

declare module "*/upstream/plan.js" {
  export function indexToolCalls(events: unknown[]): Map<string, {
    name: string;
    command: string;
    filePath: string;
    jobId: string;
    target: string;
    turn?: number;
  }>;
  export function collectJobs(events: unknown[]): Array<{
    jobId: string;
    open: boolean;
    kind?: string;
    name?: string;
    mode?: string;
    toolCallId?: string;
    startTurn?: number;
    endTurn?: number;
    startSeq?: number;
    endSeq?: number;
    status?: string;
  }>;
  export const RAIL_TOKENS: number;
  export const TRUNK_SCOPE: string;

  export interface PlanSpanPiece {
    id?: number;
    role: string;
    source?: unknown;
    isGenuineUserBoundary?: boolean;
    untrustedNotice?: boolean;
    pluginNotice?: boolean;
    inCut?: boolean;
    known?: boolean;
    text: string;
    isError?: boolean;
    command?: string;
    name?: string;
    filePath?: string;
    toolCallId?: string;
    seq?: number;
    callSeq?: number;
    turn?: number;
    backgroundStart?: boolean;
    pointer?: string;
    raw?: { ok: boolean; path?: string; toolCallId?: string };
  }

  export interface BuiltCardResult {
    ok: boolean;
    failureDiagnosticsComplete: boolean;
    scope: string;
    hardLines: string[];
    hardFacts: Array<{ role: string; line: string }>;
    hardCount: number;
    omittedHard: number;
    deferred: number;
    missing: string[];
    missingFacts: Array<{ role: string; line: string }>;
    omittedOrdinaryToolLines: number;
    uncovered: string;
    keptChars: number;
    text: string;
    needsBackup: boolean;
    rawPaths: string[];
    shadowFile?: string;
    backupId?: string;
  }

  export interface CutBoundaryItem {
    type: "user" | "assistant" | "tool" | "system" | "other";
    isGenuineUserBoundary?: boolean;
    untrustedNotice?: boolean;
    pluginNotice?: boolean;
    tokens: number;
    checkpoint?: boolean;
    balancedBefore?: boolean;
    balancedAfter?: boolean;
  }

  export interface SelectedCutSpan {
    start: number;
    end: number;
    tokens?: number;
    gain: number;
    pointerOnly?: boolean;
  }

  export interface VisibleToolRoundItem {
    index?: number;
    type: "tool" | "assistant" | "other";
    toolCalls?: number;
    longRead?: boolean;
    checkpoint?: boolean;
  }

  export function isCheckpointKind(kind?: string): boolean;
  export function sourceRole(role?: string): string;
  export function messageText(message: unknown): string;
  export function isToolFailure(text: string, isError?: boolean): boolean;
  export function exitCodeOf(text: string): number | null;
  export function parseToolArguments(raw: unknown): Record<string, unknown>;
  export function callCommand(name: string, raw: unknown): string;
  export function callFilePath(raw: unknown): string;
  export function backgroundJobReceipt(text: string, name?: string): { id: string; marker: string } | undefined;
  export function backgroundJobId(text: string, name?: string): string;
  export function finishedToolRounds(events: VisibleToolRoundItem[]): Array<{ start: number; end: number }>;
  export function latestToolRound(events: VisibleToolRoundItem[]): { start: number; end: number } | null;
  export function roundHasLongRead(events: VisibleToolRoundItem[], round: { start: number; end: number }): boolean;
  export function keptToolRounds(
    events: VisibleToolRoundItem[],
    limit?: number,
    afterIndex?: number
  ): Array<{ start: number; end: number }>;
  export function reservedCutEnd(keepStart: number, first: number): number | null;
  export function cutLongReadRound(
    items: CutBoundaryItem[],
    start: number,
    end: number,
    options?: Record<string, unknown>
  ): SelectedCutSpan | null;
  export function selectCutIndexes(
    items: CutBoundaryItem[],
    options?: {
      engine?: "cloud" | "local";
      chunkMin?: number;
      chunkMax?: number;
      pointerMax?: number;
      minStart?: number;
      maxEnd?: number | null;
      totalTokens?: number;
      drain?: boolean;
      urgentTokens?: number;
      diagnostics?: { subReason?: string } | null;
    }
  ): SelectedCutSpan | null;
  export function pointerSpanAllowed(
    items: CutBoundaryItem[],
    start: number,
    end: number,
    engine?: "cloud" | "local"
  ): boolean;
  export function pointerOnlyText(pieces: PlanSpanPiece[]): string;
  export function formatCardUsageLine(usage: { usedTokens?: number; contextWindow?: number }): string;
  export function insertCardUsageLine(text: string, usage: { usedTokens?: number; contextWindow?: number }): string;
  export function checkpointPointers(
    compactionId: string,
    messages: Array<{ toolCallId?: string; content?: unknown }>
  ): { type: "text"; text: string };
  export function shadowSections(message: unknown): string;
  export function buildCard(
    spanText: string,
    liveText?: string,
    spans?: PlanSpanPiece[] | null,
    extras?: { jobs?: unknown[]; midTurn?: boolean; cwd?: string } | null
  ): BuiltCardResult;
  export function resolveEngine(opts?: {
    engineMode?: "auto" | "cloud" | "local";
    provider?: string;
    baseURL?: string;
    cacheObserved?: boolean;
    env?: Record<string, string | undefined>;
  }): { engine: "cloud" | "local"; source: string };
}

declare module "*/upstream/settings.js" {
  export function finite(value: unknown): number | undefined;
  export function bool(value: unknown, env: string | undefined, fallback: undefined): boolean | undefined;
  export function routeSettings(config?: Record<string, unknown>, env?: NodeJS.ProcessEnv): {
    engineMode?: "auto" | "cloud" | "local";
    appendOnlyReasoningGuard: "auto" | "on" | "off";
    statelessResponsesRoutes: Array<{ provider: string; model: string }>;
  };
  export function turnEndGainSetting(config?: Record<string, unknown>, env?: NodeJS.ProcessEnv): number | undefined;
  export function engineConfig(config?: Record<string, unknown>, env?: NodeJS.ProcessEnv): {
    thresholdRatio: number;
    headroomTokens: number;
    retainTokens?: number;
  };
  export const DEFAULTS: Readonly<{
    minTokens: number;
    turnEndMinGain: number;
    keepRounds: number;
    keepRoundTokens: number;
    pointerTokens: number;
    chunkMin: number;
    chunkMax: number;
    bigGate: number;
    cooldownMs: number;
  }>;
  export const ENGINE_DEFAULTS: Readonly<{
    auto: boolean;
    thresholdRatio: number;
    headroomTokens: number;
    retainTokens: number;
    compactionRetries: number;
    maxOverflowRetries: number;
  }>;
  export const HYBRID_DEFAULTS: Readonly<{
    penroPreset: string;
    activeWorkHysteresis: number;
    penroUsableWindow: number;
    billingMode: string;
    firstStepPrefix: boolean;
    showStatusPill: boolean;
    localCut: boolean;
    ingressOffload: boolean;
    ingressMinTokens: number;
    stageFold: boolean;
    foldConservatism: string;
  }>;
  export function hybridSettings(
    config?: Record<string, unknown>,
    env?: Record<string, string | undefined>
  ): {
    minTokensExplicit: boolean;
    bigGateExplicit: boolean;
    penroPreset: "latest" | "paper-v1" | "experimental";
    activeWorkHysteresis: number;
    penroUsableWindow: number;
    billingMode: "auto" | "metered" | "local" | "flat";
    firstStepPrefix: boolean;
    showStatusPill: boolean;
    localCut: boolean;
    ingressOffload: boolean;
    ingressMinTokens: number;
    stageFold: boolean;
    foldConservatism: "auto" | "light" | "standard" | number;
  };
  export function cutSettings(
    config?: Record<string, unknown>,
    env?: Record<string, string | undefined>
  ): ReturnType<typeof readSettings> & { minTokensExplicit: boolean; bigGateExplicit: boolean };
  export function readSettings(
    config?: Record<string, unknown>,
    env?: Record<string, string | undefined>
  ): Readonly<{
    minTokens: number;
    turnEndMinGain: number;
    keepRounds: number;
    keepRoundTokens: number;
    pointerTokens: number;
    chunkMin: number;
    chunkMax: number;
    bigGate: number;
    cooldownMs: number;
  }>;
}

declare module "*/upstream/cooldown.js" {
  export const DEFAULT_COOLDOWN_MS: number;
  export const OFFICIAL_COMPACTION_KIND: string;
  export function resolveCooldownMs(env?: Record<string, string | undefined>): number;
}

declare module "*/upstream/thunder.js" {
  export function buildBoundedPreSlim(options: {
    taskLine: string;
    facts: Array<{ role: string; line: string }>;
    uncovered: string;
    sourceText: string;
    windowLimit: number;
    estimateTokens: (text: string) => number;
  }): string;
  export function sharedPrefixLength(previous: string, next: string): number;
  export function decideThunder(opts: {
    previous?: string;
    next?: string;
    modelKind?: string;
    prefixTokens?: number;
    attachMaxTokens?: number;
  }): "send-less" | "attach";
  export function buildSendLess(opts: {
    taskLine?: string;
    uncovered?: string;
    facts?: Array<{ role?: string; line?: string } | string>;
    proseTokens?: number;
  }): string;
}
