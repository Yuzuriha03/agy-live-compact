declare module "*/upstream/penro-route.js" {
  export function adapter(route?: object): unknown;
  export const boundApis: ReadonlySet<string>;
  export function reasoningModel(model: unknown): boolean;
}

declare module "*/upstream/penro-host.js" {
  export function installHybrid(engine: object, pairing: object): (() => void) | undefined;
  export const controlHint: string;
  export function parseControlCommand(rawInput: string): { action: string; preset?: string } | { kind: "error"; text: string };
  export interface ContextTool {
    name: string;
    description: string;
    execute(args: object, exec: object): Promise<string>;
    parameters: {
      type: "object";
      required: string[];
      additionalProperties: false;
      properties: {
        action: { type: "string"; enum: string[] };
        changes: { maxItems: number; items: { properties: Record<string, object> } };
        [name: string]: object;
      };
    };
  }
}

declare module "dsh:planner" {
  export function firstStepKind(message: unknown): string | undefined;
  export function officialSummaryPlan(tokens: number, window: number): { preSlim: boolean; retryEligible: boolean };
  export function orderFirstStep<M>(
    engine: object, event: { agent: object; messages: M[]; signal?: AbortSignal },
    decision: { kind: "enter"; messages: M[] }, agent?: object, session?: object,
  ): { kind: "enter"; messages: M[] };
  export function createUserMessage<Input extends object>(input: Input): Input & { role: "user" };
  export function buildThunderInput(messages: unknown[], joined: string, taskLine: string): string;
  interface CutPolicy {
    minTokens: number;
    bigGate: number;
    keepRoundTokens: number;
    pressureStart: number;
    usableWindow: number;
    stageFoldActive: boolean;
    preserve: boolean;
  }
  export function localCutPolicy(agent: object, engine: object, state: object, resolved: object): CutPolicy;
  export function tokenThresholdReason(
    measurement: { totalTokens: number; nodes: Array<{ seq: number; tokens: number }> },
    settings: CutPolicy, state: object, session: object, midTurn: boolean,
  ): "preserve-kv" | "stage-fold-cooldown" | "above-big-gate" | "below-min-tokens" | undefined;
  export function explainMidTurn(
    session: object, tool: object, step: number, budget: object,
    settings: { keepRoundTokens: number; preserve?: boolean; pressureStart?: number }, totalTokens: number,
    state?: { penro?: { defersLocalCut?: boolean } },
  ): string;
  export function bindGuardedPressure(limit: (agent: unknown, config: unknown, request: unknown) => number):
    (agent: unknown, request: unknown, original: number, preview: number) => boolean;
  export function toolPairingBalancedBefore(session: unknown, seq: number): boolean;
  export function toolPairingBalancedAfter(session: unknown, seq: number): boolean;
  export function classifyUserEvent(session: unknown, seq: number): { isGenuineUserBoundary: boolean };
  export function genuineFoldUser(session: unknown, seq: number): boolean;
  export function estimateOfficialSummaryInput(messages: unknown[]): number;
  export function tagOfficialSummary<Block extends string | { type: string; text: string }>(
    officialResult: { summary: Block[] }, backupName: string,
  ): { summary: Array<Block | { type: "text"; text: string }> };
  export function preSlimOfficialInput(
    input: { messages: unknown[]; tools?: unknown[]; inputTokens?: number },
    state: unknown, estimatedInputTokens: number, windowLimit: number,
  ): { messages: [{ role: "user"; content: [{ type: "text"; text: string }] }]; inputTokens?: number };
  export const CUT_SKIPPED: unique symbol;
  export type CheckpointMessage = { role: "user"; content: Array<{ type: "text"; text: string }> };
  export function localCardPricer(cardUsage: boolean): (
    this: {
      ctx: { tokenMeter: { estimateMessage(message: CheckpointMessage): number } };
      recordDecision(state: object, entry: { phase: "cut-skip"; reason: string }): void;
    },
    state: object, session: object, chunk: object, options: object,
    pointers: { type: "text"; text: string }, claimOk: boolean, skip: (reason: string) => typeof CUT_SKIPPED,
  ) => typeof CUT_SKIPPED | { checkpointMessage: CheckpointMessage; framedTokens: number; afterCommit(): void };
  export function checkTurnEndCommit(
    this: { recordDecision(state: object, entry: { phase: "cut-skip"; reason: "turn-end-low-gain" }): void },
    state: object,
    chunk: { tokens: number; prefix: number; framedTokens: number },
    options: { totalTokens: number; drain: boolean; turnEnd?: TurnEndGuard },
  ): typeof CUT_SKIPPED | undefined;
  export const CHECKPOINT_PREAMBLE: string;
  export const MARK: string;
  export function makeSpineCheckpoint<Block, Source extends { kind: string }>(
    blocks: Block[], source: Source,
  ): { role: "user"; source: Source; content: Array<{ type: "text"; text: string } | Block> };
  export function bindMaintenance(services: object, synchronous: boolean): {
    tryMidTurnCut(event: object, revision: number): void | Promise<void>;
    finishTurn(agent: object, events: unknown[], options: object): boolean | null | Promise<boolean | null>;
  };
  export function cacheRouteKey(provider: string, model: string, baseURL?: string): string;
  export function reserveStep(session: { id: string }, phase: "mid-turn" | "turn-end", seq: number, owner: object):
    { committed: boolean; finish(): void } | null;
  type Todo = { index: number; open: boolean };
  export function visibleTodoUpdates(session: unknown, nodes: number[]): Todo[];
  export function protectedTodoIndex(updates: Todo[], start: number, end: number): number;
  export interface DrainNote { kind: "cut"; saved: number }
  export interface TurnEndGuard {
    minGain: number;
    maxRewriteRatio: number;
    keepRoundTokens: number;
    id: string;
    following?: DrainNote[];
    fallbackFollowing?: DrainNote[];
    residualBound?: number;
  }
  interface DrainBatch { estimatedSaved: number; estimatedRewrite: number }
  type PressureEngine = ReturnType<typeof import("./dsh-maintenance.js").pressureEngine>;
  export function summaryPressureBudget(
    engine: PressureEngine, route: { provider: string; model: string }, window: number, reserve: number,
  ): { thresholdTokens: number; headroomTokens: number; retainTokens: number; maxTokens: number; adjusted: boolean };
  export function routePressureLimit(agent: unknown, engine: PressureEngine, request?: unknown): number;
  export function roomToDefer(agent: unknown, engine: PressureEngine, settings: unknown, total: number, growth: number): boolean;
  export function turnEndGainFloor(agent: unknown, engine: PressureEngine, settings: unknown, total: number, growth: number): number;
  export function resolveDshPressureLimit(
    agent: unknown, engine: PressureEngine, route: { provider?: string; model?: string; reserveTokens?: number; maxTokens?: number } | undefined,
    window: number, reserve?: number, options?: { penro?: boolean },
  ): number;
  export function effectiveCutSettings<S extends { minTokens: number; bigGate: number; keepRoundTokens: number }>(
    settings: S, usableWindow: number, brakingMargin: number, stageFoldActive: boolean,
  ): S & { pressureStart: number; preserve?: boolean };
  export function projectedDrain(total: number, chunk: { prefix: number }, saved: number, following: DrainNote[]): DrainBatch;
  export function lowGainBatch(batch: DrainBatch, guard: { minGain: number; maxRewriteRatio: number }): boolean;
  export function officialSummaryOverflow(error: unknown): boolean;
  export const TODO_SPLIT: unique symbol;
  export const URGENT_TOKENS: number;
  export const MAX_TAIL: number;
  export const MID_TURN_MIN_GAIN: number;
  export const MID_TURN_WINDOW: number;
  export const MID_TURN_STEP_GAP: number;
  export const MID_TURN_MAX_CUTS: number;
  export const MID_TURN_REWRITE_LIMIT: number;
  export const MID_TURN_PREFIX_FLOOR: number;
  export const MID_TURN_REPEAT_GAIN: number;

  export function midTurnSkipReason(
    chunk: { tokens: number; prefix: number; [TODO_SPLIT]?: boolean },
    total: number,
    framed: number,
    spent: number
  ): string | null;

  export function selectNewestChunk(
    session: unknown,
    measurement: { totalTokens: number; nodes: Array<{ seq: number; tokens: number }> },
    key: string,
    context?: Record<string, unknown>
  ): (Record<string, unknown> & {
    start: number;
    end: number;
    tokens: number;
    after: number;
    keptTokens: number;
    prefix: number;
    card: import("../upstream/plan.js").BuiltCardResult;
    pointerOnly: boolean;
    [TODO_SPLIT]?: boolean;
  }) | null;
}
