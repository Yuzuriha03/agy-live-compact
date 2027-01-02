declare module "*/upstream/penro-fold.js" {
  export function isBridgeCallId(callId: unknown): boolean;
  export function hasBridgeRoute(session: object, route: string): boolean;
  export const MAX_FOLD_CHANGES: number;
  export interface FoldGroup {
    start: number;
    end: number;
    id: string;
    kind: "user" | "summary" | "work";
    complete: boolean;
    genuineUser?: boolean;
    barrierBefore: boolean;
    tokens: number;
    seqs: number[];
    messages: unknown[];
    tool: boolean;
  }
  export function groupsOf(controller: { engine: object; pairing: object }, session: unknown, measurement: object): FoldGroup[];
  export function cue(text: string): string;
  export function content(message: { content: Array<{ type: string; text?: string; name?: string; arguments?: string }> }): string;
  export function rangeTitle(group: FoldGroup): string;
  export function activeUserSeq(groups: Pick<FoldGroup, "kind" | "start" | "genuineUser">[]): number | undefined;
  export interface PenroFoldState {
    key?: string;
    preset?: string;
    frozen?: boolean;
    enabled?: boolean;
    archiveMissCount?: number;
    foldCorrectionCount?: number;
    foldDeleteCount?: number;
    foldSavedTokens?: number;
    peakTokens?: number;
    ingressSavedTokens?: number;
    ingressOffloadCount?: number;
    stageFoldCount?: number;
    foldCallCount?: number;
    cutSavedTokens?: number;
    localCutCount?: number;
    nativeCompactions?: number;
    recallCount?: number;
    cacheReads?: number;
    promptTokens?: number;
    opPin?: boolean;
    maintenanceJob?: boolean;
    [key: string]: unknown;
  }
  export class PenroSessionController {
    constructor(engine: unknown, state: Record<string, unknown>, pairing: unknown);
    l3SinceAttach: {
      requests: number;
      evaluations: number;
      notices: number;
      submissions: number;
      commits: number;
    };
    pending: Map<string, number>;
    recalledThisTurn: Set<string>;
    routeKey: string;
    regime?: import("../upstream/penro-rates.js").BillingRegime;
    observedRequests?: number;
    observedCacheRead?: number;
    consecutiveUncachedRequests?: number;
    uncachedObserved?: boolean;
    session?: WeakRef<object>;
    provider?: string;
    postFoldUntil: number;
    postL3Until?: number;
    readonly defersLocalCut: boolean;
    hasFoldableSpan(session: object, measurement: object): boolean;
    readonly foldCallCount?: number;
    exchangeTokens: number;
    detachedSteps: number;
    ignoreStreak: number;
    noticeCooldown: number;
    urgentCooldown: number;
    detachedRepeatStep?: number;
    invitation?: { step: number; end: number; urgent: boolean; searchAttempted?: boolean } | null;
    requestUser?: number;
    requestStep?: number;
    sealedOuterIds: Set<string>;
    steps: number;
    lastRead: Map<string, number>;
    readSteps: Map<string, { step: number; messages: unknown[]; remaining: Set<string> }>;
    latest: number;
    latestFromUsage: boolean;
    latestSurfaceGen: number | undefined;
    lastOutputTokens: number | undefined;
    busy: boolean | undefined;
    turnFoldRejections: number;
    consecutiveFoldRejections: number;
    foldPausedForTurn: boolean;
    foldCooldownUntilStep: number;
    engine: unknown;
    state: PenroFoldState;
    pairing: unknown;
    configureOptions: Record<string, unknown> | undefined;
    pendingCorrection:
      | {
          agent: unknown;
          session: unknown;
          target: string;
          message: unknown;
          outerId: string;
          innerId: string;
          outerSeq: number;
          sourceId: string;
          sourceSeqs: string;
          generation: number;
          signal?: { aborted?: boolean; throwIfAborted?: () => void };
        }
      | undefined;
    correctionFlush: Promise<void> | undefined;
    foldPaused(): boolean;
    recordFoldRejection(reason: string, alreadyPaused?: boolean): void;
    grant: {
      provider?: string;
      model?: string;
      step: number;
      end: number;
      bypass?: boolean;
      minimumRelief?: number;
      maxChanges?: number;
      searchId?: string;
      retryStep?: number;
      retry: boolean;
      decision: import("../upstream/penro-policy.js").PolicyDecision;
      window: number;
      notice?: string;
      entries: Array<{ label: string; ids: string[] }>;
      allowed: Set<string>;
      spans: Map<string, string>;
      session: WeakRef<object>;
      user?: number;
    } | null;
    requestSeq: number | undefined;
    requestGeneration: number | undefined;
    contextWindow: number;
    model: string;
    tier: { lambda: number; activeWorkHysteresis: number; fidelityContract: boolean };
    rates: [number, number, number];
    cacheWriteMultiplier: number;
    policy: import("../upstream/penro-policy.js").PolicyController;
    estimate: (text: string) => number;
    configure(agent: unknown, options?: Record<string, unknown>): this;
    refreshPreset(agent: unknown): this;
    cancelCorrection(): void;
    flushCorrection(
      session: unknown,
      event: { type: string; seq?: number; data?: Record<string, unknown> }
    ): void;
    notice(agent: unknown, options?: Record<string, unknown>): string | undefined;
    execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<unknown>;
    log(kind: string, details: Record<string, unknown>): void;
    sealed(exec: { rootCallId?: string; callId?: string }): boolean;
    invalidateGrant(): void;
    resetFoldRejections(): void;
    onSurfaceChanged(): void;
    onNativeCompacted(): void;
    onLocalPrune(info: Record<string, unknown>, session: unknown): void;
    rebaseSurface(delta: number, session: unknown): void;
    recordReread(target: string): void;
    recordArchiveMiss(source?: string): void;
    expireOffloads(force?: boolean): void;
    observe(event: Record<string, unknown>, session?: unknown): void;
    observeFiles(paths: Iterable<string>, step: number): void;
    observeReads(messages: unknown[], step: number, session: unknown): void;
  }
}
