import {
  bindMaintenance, CUT_SKIPPED, explainMidTurn, localCardPricer, localCutPolicy, makeSpineCheckpoint, projectedDrain,
  reserveStep, resolveDshPressureLimit, tokenThresholdReason, TODO_SPLIT, toolPairingBalancedAfter,
  toolPairingBalancedBefore, visibleTodoUpdates, genuineFoldUser,
  MID_TURN_STEP_GAP, URGENT_TOKENS, type CheckpointMessage, type TurnEndGuard,
} from "dsh:planner";
import { createGeminiDshSession, estimateDshSurfaceMessage } from "../cutter/gemini-surface-session.js";
import { observer, type PenroRuntimeController } from "../economics/penro-estimators.js";
import { isCheckpointMessage } from "../economics/penro-fold.js";
import { runWithFoldVaultScope } from "./fold-vault.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import { observeBatch } from "../upstream/penro-economics.js";
import { DEFAULTS } from "../upstream/settings.js";
import { checkpointPointers, type BuiltCardResult, type collectJobs, type indexToolCalls } from "../upstream/plan.js";
import { paused } from "../upstream/penro-controls.js";
import { OFFICIAL_COMPACTION_KIND } from "../upstream/cooldown.js";
import { surfaceTokens } from "./request-meter.js";
import { logSpineDecisionJsonl, logSpineMaintenanceJsonl } from "../storage/jsonl-logs.js";
import type { GeminiContent, LiveCompactSettings, SessionRuntimeState } from "../types.js";
import { effectiveSessionSettings } from "./session-controls.js";
import { withShadowDirectory } from "./dsh-shadow.js";

export type { TurnEndGuard } from "dsh:planner";

interface Candidate {
  prefix: number;
  tokens: number;
  cutId: string;
  card: BuiltCardResult;
  reminders: GeminiContent[];
  toolMessages: Array<{ toolCallId: string; content: unknown; missingRaw: boolean }>;
  todoSplit?: boolean;
}

export interface PricedCard {
  framedText: string;
  replacementMsgs: GeminiContent[];
  saved: number;
  rewrite: number;
}

// A Gemini user message carries all checkpoint text blocks in a single
// string. Retained host reminders are sent and billed with the replacement.
function wireCard(message: CheckpointMessage, reminders: GeminiContent[]) {
  const framedText = message.content.map((part, index) =>
    index === 1 && part.text.startsWith("\n") ? part.text.slice(1) : part.text).join("\n");
  const replacementMsgs: GeminiContent[] = [{ role: "user", parts: [{ text: framedText }] }, ...reminders];
  return { framedText, replacementMsgs };
}

export interface Selection {
  calls: ReturnType<typeof indexToolCalls>;
  jobs: ReturnType<typeof collectJobs>;
  settings: ReturnType<typeof import("../upstream/settings.js").readSettings>;
  midTurn: boolean;
  engine: LiveCompactSettings["engine"];
  drain: boolean;
  protectRecentTurns: boolean;
  retainedTables?: Set<number>;
  totalTokens: number;
  turnEnd?: TurnEndGuard;
  diagnostics: { subReason?: string };
}

interface Request<Chunk extends Candidate> {
  store: ISpineStore;
  synchronous: boolean;
  signal?: AbortSignal;
  working: GeminiContent[];
  settings: LiveCompactSettings;
  sess: SessionRuntimeState;
  penro: PenroRuntimeController;
  key: string;
  nowMs: number;
  midTurn: boolean;
  turnBase: number | null;
  wireFingerprint: string;
  header: { requestHeader(): unknown; requestContext(): unknown };
  route: { engine: string; source: string };
  measure(): number;
  guard(): boolean;
  select(options: Selection, reprojected: boolean): Chunk | null;
  commit(chunk: Chunk & PricedCard, trigger: "mid-turn" | "turn-end"): { ok: boolean; reason?: string };
}

type EngineLog = Extract<Parameters<typeof logSpineDecisionJsonl>[1], { phase: "engine" }>;
type Decision = EngineLog | {
  phase: "cut" | "cut-skip" | "maintenance-skip"; reason?: string; subReason?: string;
  before?: number; after?: number; saved?: number; totalTokens?: number;
};

// DSH receives the resolved Basic budget and the live settings separately.
// A configured retention ratio replaces Basic's default retained count.
export function pressureEngine(settings: LiveCompactSettings, appendOnlyGuard: () => boolean) {
  const config = {
    ...settings,
    retainTokens: settings.retainRatio === undefined ? settings.retainTokens : undefined,
    maxTokens: settings.maxTokens ?? settings.headroomTokens,
  };
  return {
    config,
    liveConfig: settings,
    appendOnlyGuard,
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

// Adapt a stateless Gemini request to DSH's live step boundary. The original
// engine owns admission, the drain loop, cooldown and rewrite accounting.
export function runDshMaintenance<Chunk extends Candidate>(input: Request<Chunk>) {
  const { settings, sess, penro, midTurn, working, nowMs } = input;
  if (input.signal?.aborted) return { count: 0, reason: "maintenance-aborted" };
  const conversationKey = sess.conversationId;
  const trigger = midTurn ? "mid-turn" : "turn-end";
  // DSH treats any supplied positive minTokens as an explicit override.
  // Keep AGY's compatibility defaults out of the live policy inputs.
  const { minTokens, ...liveConfig } = settings;
  // Programmatic callers can also override a field after loadSettings().
  const explicitMin = settings.minTokensExplicit || minTokens !== DEFAULTS.minTokens;
  const explicitBig = settings.bigGateExplicit || settings.stopCutCeiling !== DEFAULTS.bigGate;
  const midTurnMin = midTurn && settings.midTurnMinTokens !== URGENT_TOKENS ? settings.midTurnMinTokens : undefined;
  const override = Math.max(explicitMin ? minTokens : 0, midTurnMin ?? 0);
  let view = createGeminiDshSession(working, conversationKey);
  const last = view.events.at(-1)!;
  const turn = last.turn ?? 1;
  const step = sess.stepCountEst + 1;
  const end = { seq: last.seq + 1, type: "step/end", data: { turn, step: step - 1 } };
  const pending = sess.skipNextCutForOfficialCompaction;
  // A confirmed checkpoint may have no wrapper on the wire. Its virtual
  // node is visible to cooldown.js only, never to the content selector.
  const checkpoint = { type: "user/message", data: { source: { kind: OFFICIAL_COMPACTION_KIND } },
    time: sess.lastOfficialCompactionMs, seq: 0 };
  const session = {
    ...view.session, ...input.header,
    id: input.key + "\0" + step,
    seq: end.seq + 1,
    firstLiveSeq: pending ? 0 : end.seq,
    surface: { nodes: pending || sess.lastOfficialCompactionMs ? [0, ...view.session.surface.nodes] : view.session.surface.nodes },
    eventAt(seq: number) {
      if (seq === 0) return checkpoint;
      if (seq === end.seq) return end;
      const event = view.session.eventAt(seq);
      return event?.data.source && (event.data.source as { kind?: string }).kind === OFFICIAL_COMPACTION_KIND
        ? { ...event, time: sess.lastOfficialCompactionMs || undefined } : event;
    },
  };
  const budget = {
    turn, nextStep: sess.lastMidTurnAttemptStep + MID_TURN_STEP_GAP + 1,
    charges: penro.midTurnCharges.map(row => ({ ...row, step: row.step + 1 })),
    after: penro.midTurnAfterTokens, spent: 0, step: 0,
  };
  const tokenMeter = {
    measure: () => ({ totalTokens: input.measure(), nodes: view.measurement.nodes }),
    estimateMessage: estimateDshSurfaceMessage,
  };
  const controller = observer(penro, { ctx: { tokenMeter } }, {
    before: toolPairingBalancedBefore, after: toolPairingBalancedAfter,
    visibleTodoUpdates, checkpoint: makeSpineCheckpoint, genuineUser: genuineFoldUser,
  });
  controller.contextWindow = penro.contextWindow;
  const penroAdapter = {
    policy: penro.policy,
    provider: penro.route?.provider ?? penro.state?.provider ?? "antigravity",
    model: penro.model,
    contextWindow: penro.contextWindow,
    regime: penro.regime,
    defersLocalCut: Boolean(penro.grant || controller.defersLocalCut),
    foldPaused: () => controller.foldPaused(),
    hasFoldableSpan(_session: object, measurement: object) {
      // The virtual cooldown checkpoint has no foldable content. Expose
      // the wire checkpoints' source markers to DSH's group classifier.
      const surface = view.session;
      const session = {
        ...surface,
        deriveEventMessage(event: Parameters<typeof surface.deriveEventMessage>[0]) {
          const message = surface.deriveEventMessage(event);
          if ((event?.data.source as { kind?: string } | undefined)?.kind === "spine-checkpoint" && event) {
            const card = isCheckpointMessage(working[event.workingIndex]!);
            return { ...message, source: {
              kind: card.foldId ? "spine-fold" : "spine-checkpoint",
              foldId: card.foldId,
              compactionId: card.compactionId,
              backupName: card.hasBackup && !card.isDeleted ? card.compactionId : undefined,
            } };
          }
          return event?.data.source ? { ...message, source: event.data.source } : message;
        },
      };
      return runWithFoldVaultScope({ store: input.store, conversationId: conversationKey }, () =>
        controller.hasFoldableSpan(session, measurement)).value;
    },
    configureOptions: {
      model: penro.model,
      contextWindow: penro.contextWindow,
      ...(penro.regime === "local" ? { transport: "local" } : {}),
      ...(penro.maxTokens !== undefined ? { maxTokens: penro.maxTokens } : {}),
    },
  };
  const state = {
    key: conversationKey, turnBase: input.turnBase, midTurnBudget: budget,
    preset: penro.policy.settings.preset,
    penro: penroAdapter,
    maintenanceAbort: { signal: input.signal ?? new AbortController().signal },
  };
  const observation: { reason?: string } = {};
  let skipDecision: Decision | undefined;
  let reason: string | undefined;
  let count = 0;
  let rewrite = 0;
  const routeInfo = {
    provider: penroAdapter.provider,
    model: penro.model,
    baseURL: penro.route && (penro.route.codeAssist ? settings.codeAssistUpstream : settings.geminiApiUpstream),
  };
  const services = {
    session, nowMs, observedCacheRoutes: penro.observedCacheRoutes,
    selectNewestChunk(_session: unknown, _measurement: unknown, _key: string, options: Selection) {
      state.maintenanceAbort.signal.throwIfAborted();
      const chunk = input.select(options, count > 0);
      state.maintenanceAbort.signal.throwIfAborted();
      if (!chunk) return null;
      return Object.assign(chunk, { [TODO_SPLIT]: chunk.todoSplit });
    },
    shadowDirectory: () => settings.shadowDir,
    observeBatch(_state: unknown, _session: unknown, notes: object[], kind: string) {
      if (process.env.SPINE_OBSERVE_CUTS === "1") {
        withShadowDirectory(settings.shadowDir, () => observeBatch(penro.cutUsage ??= {}, {
          surface: { contentGeneration: input.wireFingerprint },
        }, notes, kind));
      }
    },
  };
  const methods = bindMaintenance(services, input.synchronous);
  const engine = {
    ...methods,
    ...pressureEngine(settings, input.guard),
    liveConfig: {
      ...liveConfig,
      ...(override > 0 ? { minTokens: override } : {}),
      chunkMin: settings.chunkMinTokens, chunkMax: settings.chunkMaxTokens,
      ...(explicitBig ? { bigGate: settings.stopCutCeiling } : {}),
    },
    ctx: { tokenMeter },
    stateFor: () => state,
    sessionState: new Map([[session.id, state]]),
    engineFor: () => input.route,
    providerRoute: () => routeInfo,
    standDown: () => settings.standDown,
    pendingCatchups: new Map(),
    catalogCache: [],
    // AGY captures originals synchronously before handing off this request.
    flushPendingCaptures() {},
    ensurePruneGuard() {},
    rememberPrefix() {},
    runDriverMaintenance(_agent: unknown, signal: AbortSignal, _turn: number, stepEndSeq: number) {
      // tryMidTurnCut combines the driver's signal with its pre-step timeout.
      // finishTurn consumes this signal and adds its own maintenance timeout.
      state.maintenanceAbort.signal = signal;
      sess.lastMidTurnAttemptStep = sess.stepCountEst;
      return this.finishTurn(agent, view.events, { stoppingTurn: turn, stepEndSeq, skipCapture: true, observation });
    },
    recordDecision(_state: unknown, entry: Decision) {
      if (entry.phase === "engine") {
        logSpineDecisionJsonl(settings.shadowDir, { ...entry, conversationKey, stepEndSeq: sess.stepCountEst });
        return;
      }
      if (entry.reason === "official-checkpoint") sess.skipNextCutForOfficialCompaction = false;
      if (entry.phase === "cut" && entry.saved) {
        logSpineDecisionJsonl(settings.shadowDir, {
          ...entry, conversationKey, phase: "cut", result: "committed", trigger, reason: trigger + "-committed",
          tokensBefore: entry.before, tokensAfter: entry.after, saved: entry.saved, rewrite, stepEndSeq: sess.stepCountEst,
        });
      } else {
        skipDecision = entry;
        reason = entry.reason === "official-checkpoint" ? "official-compaction-skip-once" :
          entry.reason === "cooldown" ? "official-compaction-cooldown" : entry.subReason ?? entry.reason;
      }
    },
    commitSelectedSpan(_agent: unknown, chunk: Chunk, signal: AbortSignal, options: Selection) {
      signal.throwIfAborted();
      const active = effectiveSessionSettings(settings, conversationKey);
      if (paused(active)) {
        reason = active.enabled === false ? "session-disabled" : "frozen";
        return CUT_SKIPPED;
      }
      const pointers = checkpointPointers(chunk.cutId, chunk.toolMessages);
      const missing = new Set(chunk.toolMessages.filter(message => message.missingRaw)
        .map(message => `无完整备份 [${message.toolCallId}]`));
      if (missing.size) pointers.text = [pointers.text, ...missing].join("\n");
      const meter = {
        estimateMessage: (message: CheckpointMessage) => surfaceTokens(wireCard(message, chunk.reminders).replacementMsgs),
      };
      const skip = (why: string): typeof CUT_SKIPPED => {
        reason = why;
        return CUT_SKIPPED;
      };
      const price = localCardPricer(settings.cardUsage).call(
        { ctx: { tokenMeter: meter }, recordDecision: this.recordDecision },
        state, session, chunk, options, pointers, !missing.size, skip,
      );
      if (price === CUT_SKIPPED) return price;
      const card = wireCard(price.checkpointMessage, chunk.reminders);
      const { estimatedSaved: saved, estimatedRewrite } =
        projectedDrain(options.totalTokens, chunk, chunk.tokens - price.framedTokens, []);
      signal.throwIfAborted();
      const result = input.commit(Object.assign(chunk, card, { saved, rewrite: estimatedRewrite }), trigger);
      if (!result.ok) {
        reason = result.reason ?? "shadow-backup-failed";
        return false;
      }
      count++;
      rewrite = estimatedRewrite;
      price.afterCommit();
      if (!midTurn && state.preset !== "paper-v1") {
        // The next pass prices retained tool batches by current surface
        // sequence. Replacements can shift every later result's sequence.
        view = createGeminiDshSession(working, conversationKey);
        session.surface.nodes = view.session.surface.nodes;
      }
      return true;
    },
  };

  const agent = { session, status: "running", ctx: { compaction: engine } };
  function thresholdReason(policy = localCutPolicy(agent, engine, state, input.route)) {
    const measurement = tokenMeter.measure();
    const minTokens = midTurn ? Math.max(policy.minTokens, URGENT_TOKENS) : policy.minTokens;
    const code = tokenThresholdReason(measurement, { ...policy, minTokens }, state, session, midTurn);
    return code === "below-min-tokens" ? `below-threshold(${measurement.totalTokens}<${minTokens})` : code;
  }
  // reserveStep is process-local. A different Bridge can already have
  // committed the same host step and persisted its cursor.
  if (sess.lastCutStep === sess.stepCountEst) return { count: 0, reason: thresholdReason() ?? "step-already-committed" };
  const reservation = reserveStep({ id: input.key }, trigger, sess.stepCountEst, state);
  if (!reservation) return { count: 0, reason: thresholdReason() ?? "step-already-committed" };
  function finish() {
    if (midTurn) {
      if (!budget.step && !reason) {
        const policy = localCutPolicy(agent, engine, state, input.route);
        reason = thresholdReason(policy) ?? explainMidTurn(session, last, step, budget, policy, input.measure(), state);
      }
      penro.midTurnCharges = budget.charges.map(row => ({ ...row, step: row.step - 1 }));
      penro.midTurnAfterTokens = budget.after;
      sess.rollingCutCount = budget.charges.length;
      sess.rollingRewriteTokens = budget.charges.reduce((sum, row) => sum + row.rewrite, 0);
    } else if (count || observation.reason) {
      logSpineMaintenanceJsonl(settings.shadowDir, {
        conversationKey, operation: "turn-end-drain", status: observation.reason ? "failed" : "completed",
        cuts: count, reason: observation.reason,
      });
    }
    reason ??= observation.reason?.startsWith("summary is not smaller than the shadowed content")
      ? "card-not-smaller" : observation.reason;
    if (reason === "below-min-tokens") reason = thresholdReason();
    if (!count && reason) logSpineDecisionJsonl(settings.shadowDir, {
      ...skipDecision,
      conversationKey, phase: "cut-skip", trigger, result: "skipped", reason, tokensBefore: input.measure(),
    });
    return { count, reason: count ? undefined : reason };
  }
  const release = () => {
    reservation.committed = count > 0;
    reservation.finish();
  };
  try {
    const result = midTurn
      ? engine.tryMidTurnCut({ agent, turn, step, signal: state.maintenanceAbort.signal }, session.seq)
      : engine.finishTurn(agent, view.events, { stoppingTurn: turn, skipCapture: true, observation });
    if (result instanceof Promise) return result.then(finish).finally(release);
    const completed = finish();
    release();
    return completed;
  } catch (error) {
    release();
    throw error;
  }
}
