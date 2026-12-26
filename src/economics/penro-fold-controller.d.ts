declare module "*/upstream/penro-fold.js" {
  export const MAX_FOLD_CHANGES: number;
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
    pending: Map<string, number>;
    recalledThisTurn: Set<string>;
    routeKey: string;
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
      retryStep?: number;
      retry: boolean;
      decision: import("../upstream/penro-policy.js").PolicyDecision;
      window: number;
      notice: string;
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
