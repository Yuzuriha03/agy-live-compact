declare module "dsh:planner" {
  export function reserveStep(session: { id: string }, phase: "mid-turn" | "turn-end", seq: number):
    { committed: boolean; finish(): void } | null;
  type Todo = { index: number; open: boolean };
  export function visibleTodoUpdates(session: unknown, nodes: number[]): Todo[];
  export function protectedTodoIndex(updates: Todo[], start: number, end: number): number;
  export interface DrainNote { kind: "cut"; saved: number }
  interface DrainBatch { estimatedSaved: number; estimatedRewrite: number }
  export function routePressureLimit(agent: unknown, config: unknown, request?: unknown): number;
  export function roomToDefer(agent: unknown, config: unknown, settings: unknown, total: number, growth: number): boolean;
  export function turnEndGainFloor(agent: unknown, config: unknown, settings: unknown, total: number, growth: number): number;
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
