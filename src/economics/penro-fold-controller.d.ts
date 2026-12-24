declare module "*/upstream/penro-fold.js" {
  export const MAX_FOLD_CHANGES: number;
  export class PenroSessionController {
    constructor(engine: unknown, state: Record<string, unknown>, pairing: unknown);
    pending: Map<string, number>;
    sealedOuterIds: Set<string>;
    steps: number;
    lastRead: Map<string, number>;
    latest: number;
    latestFromUsage: boolean;
    lastOutputTokens: number | undefined;
    busy: boolean | undefined;
    turnFoldRejections: number;
    consecutiveFoldRejections: number;
    foldPausedForTurn: boolean;
    foldCooldownUntilStep: number;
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
    notice(agent: unknown, options?: Record<string, unknown>): string | undefined;
    execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<unknown>;
    invalidateGrant(): void;
    onSurfaceChanged(): void;
    onNativeCompacted(): void;
    rebaseSurface(delta: number, session: unknown): void;
    recordReread(target: string): void;
    recordArchiveMiss(): void;
    expireOffloads(force?: boolean): void;
    observe(event: Record<string, unknown>, session?: unknown): void;
  }
}
