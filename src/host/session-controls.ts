import { withProfileLock } from "../bridge/lifecycle.js";
import { hydratePenroRuntime, serializePenroRuntime } from "../economics/penro-estimators.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import type { LiveCompactSettings, SessionRuntimeState } from "../types.js";
import { controlStatus, type SessionControls } from "../upstream/penro-controls.js";
import { controlHint, parseControlCommand } from "../upstream/penro-host.js";
import { resolvePreset } from "../upstream/penro-presets.js";
import { estimateMessage } from "../upstream/token-meter/estimate.js";
import { changeControls, controlSnapshot, readControls } from "./dsh-controls.js";
import { sessionHistory } from "./dsh-history.js";
import { readL3Diagnostics, sessionAttachment } from "./penro-session.js";
import { childReadings } from "./first-step.js";

export function effectiveSessionSettings(settings: LiveCompactSettings, conversationId: string): LiveCompactSettings {
  if (!conversationId || !settings.shadowDir) return settings;
  return withControls(settings, readControls(conversationId, settings.shadowDir));
}

function withControls(settings: LiveCompactSettings, controls: SessionControls): LiveCompactSettings {
  if (controls.frozen === undefined && controls.enabled === undefined && !controls.preset) return settings;
  return {
    ...settings,
    enabled: controls.enabled ?? settings.enabled,
    preset: controls.preset ?? settings.preset,
    frozen: controls.frozen ?? settings.frozen,
  };
}

export const CONTROL_USAGE = "Usage: /live-compact " + controlHint;
export const SESSION_ACTIONS = ["status", "enable", "disable", "freeze", "unfreeze", "preset"];

export function controlCommand(input: string) {
  const command = parseControlCommand(input);
  if ("kind" in command) throw Error(command.text);
  return command;
}

function validSession(id: string) {
  return typeof id === "string" && !!id.trim() && id.length <= 200 && !/[\\/\x00-\x1f\x7f]/.test(id) &&
    id !== "." && !id.includes("..") && !["__doctor__", "session-empty", "default-session", "stand-down"].includes(id);
}

function checkedSession(store: ISpineStore, id: string) {
  if (!validSession(id)) throw Error("Invalid Live Compact session");
  const canonical = store.resolveCanonicalSessionId(id);
  if (!validSession(canonical) || !store.hasSession(canonical)) throw Error("Unknown Live Compact session");
  return canonical;
}

function historyOnly(store: ISpineStore, id: string): boolean {
  const attachment = sessionAttachment(store, id);
  if (attachment) return attachment === "detached";
  // Older profiles have no attachment marker. Hook-only sessions can have
  // a complete runtime snapshot without ever holding a gateway lease.
  const session = store.getSessionState(id);
  if (session.gatewayActiveUntil > Date.now() || session.penroStateJson || session.surfaceGroupsJson ||
      session.transcriptByteCursor || session.stepCountEst || session.lastTurnAnchorFp) return false;
  return !!(session.archiveCount || store.recentArchivePointers(id).length ||
    store.sessionIngress(id).offloads || store.cutHistory(id).count);
}

function historyPreview(store: ISpineStore, settings: LiveCompactSettings, sessionId: string) {
  if (settings.showStatusPill === false) throw Error("Unknown Live Compact session");
  const child = store.updateCheckpoint(sessionId, state => Boolean(state.parentAgent));
  return { sessionId, cold: true, ...(child && { storedChild: true }),
    ...((child || settings.firstStepPrefix) && { inspectStored: true }) };
}

function statusContext(
  store: ISpineStore, settings: LiveCompactSettings, session: ReturnType<typeof sessionHistory>, dock: boolean,
) {
  const sessionId = session.id;
  const controls = readControls(sessionId, settings.shadowDir);
  const active = withControls(settings, controls);
  const snapshot = store.getSessionState(sessionId, active.mode);
  const runtime = hydratePenroRuntime(active, undefined, active.contextWindow, undefined, snapshot.penroStateJson);
  const ingress = store.sessionIngress(sessionId);
  const snapshotStats = store.updateCheckpoint(sessionId, state => ({
    native: state.nativeReplacement?.count, first: state.firstStep, after: state.afterCompact,
    parent: state.parentAgent, childCount: state.childAgents?.length ?? 0,
  }));
  const { first, parent, childCount, after } = snapshotStats;
  // The cut ledger contains no assistant messages. Supply the checkpoint
  // readings before DSH computes prefix status and the task-only receipt.
  const taskOnly = first?.state === "absent" && !parent?.seeded;
  Object.assign(session.state.statsPrefix as object, {
    afterCompact: after,
    first: taskOnly ? { kinds: ["task"], result: first } : undefined,
  });
  // AGY already persists these totals, including rotated ingress receipts.
  // Replace the seed on every poll, never add it to replayed L2/L3 entries.
  const state = Object.assign(session.state, {
    preset: controls.preset, enabled: active.enabled, frozen: active.frozen,
    guardedRequest: runtime.appendOnly,
    peakTokens: runtime.state?.peakTokens ?? 0, nativeCompactions: snapshotStats.native ?? runtime.state?.nativeCompactions ?? 0,
    cacheReads: runtime.state?.cacheReads ?? 0,
    promptTokens: runtime.state?.promptTokens ?? 0,
    ingressOffloadCount: ingress.offloads, ingressSavedTokens: ingress.savedTokens,
  });
  const engine = {
    sessionState: new Map([[sessionId, state]]),
    liveConfig: { penroPreset: settings.preset, showStatusPill: active.showStatusPill, firstStepPrefix: active.firstStepPrefix },
    ctx: { tokenMeter: { estimateMessage, measure: () => ({ totalTokens: Math.max(0, snapshot.totalTokensEst) }) } },
  };
  const controller = {
    state, policy: runtime.policy, contextWindow: runtime.contextWindow,
    regime: runtime.regime, foldCallCount: state.foldCallCount,
    l3SinceAttach: dock ? undefined : readL3Diagnostics(store, sessionId),
  };
  function report(status: Record<string, unknown> | null) {
    if (!status) throw Error("Session selection has changed");
    if (status.restoring) return status;
    const balance = store.updateCheckpoint(sessionId, state => state.requestSavings);
    const showFirst = active.firstStepPrefix || first?.state === "observed";
    const estimate = balance ? balance.usd : session.legacySavings(runtime.model, ingress.savedTokens);
    return {
      ...status,
      ...(parent && { subagent: true }),
      ...(showFirst && !taskOnly && { firstStepPrefix: parent?.seeded ? { state: "inherited" } : first ?? status.firstStepPrefix }),
      ...(showFirst && !parent && childCount > 0 && { childCount }),
      ...(!dock && { l3SinceAttach: controller.l3SinceAttach }),
      estimatedSavingsUsd: session.ready ? estimate : null,
    };
  }
  return { engine, agent: { session }, controller, report };
}

export function sessionStatus(store: ISpineStore, settings: LiveCompactSettings, id: string, dock = false) {
  const session = sessionHistory(store, checkedSession(store, id), true);
  const { engine, agent, controller, report } = statusContext(store, settings, session, dock);
  return report(controlSnapshot(engine, agent, controller, { dock: true, sessionTotals: true }));
}

async function restoredStatus(store: ISpineStore, settings: LiveCompactSettings, id: string, dock: boolean) {
  let session = sessionHistory(store, id, false);
  const loading = !session.ready;
  if (loading && await session.restore(dock)) {
    // Include operations committed while the first pages yielded to the
    // host, without chasing a continuously growing ledger indefinitely.
    session = sessionHistory(store, id, false);
    if (!session.ready) await session.restore(dock);
  }
  if (store.resolveCanonicalSessionId(id) !== id) throw Error("Session selection has changed");
  if (loading && dock && historyOnly(store, id)) return historyPreview(store, settings, id);
  const { engine, agent, controller, report } = statusContext(store, settings, session, dock);
  // restore(dock) already resolved command retry semantics. Both AGY views
  // expose DSH's full display counters from the same bound prefix.
  return report(await controlStatus(engine, agent, controller, { dock: true }));
}

export function formatSessionStatus(status: Record<string, unknown>) {
  return "Live Compact " + JSON.stringify(status, null, 2);
}

export function clearSessionGrant(session: SessionRuntimeState, settings: LiveCompactSettings, rebound = false) {
  const runtime = hydratePenroRuntime(settings, undefined, settings.contextWindow, undefined, session.penroStateJson);
  runtime.grant = null;
  runtime.deferredGrant = undefined;
  runtime.noticeFingerprint = undefined;
  if (rebound) runtime.foldRejections = undefined;
  else if (runtime.foldRejections) runtime.foldRejections.invitation = null;
  session.penroStateJson = serializePenroRuntime(runtime);
}

export async function applySessionControl(
  store: ISpineStore, settings: LiveCompactSettings, id: string, action: string, value?: string,
  { dock = false, details = false } = {},
) {
  if (settings.standDown) {
    if (dock && action === "status" && value === undefined && checkedSession(store, id) === id) {
      return { sessionId: id, managed: false, showStatusPill: false, reason: "other-compaction-engine" };
    }
    throw Error("Live Compact has yielded to another compaction engine");
  }
  const sessionId = checkedSession(store, id);
  // Structured App arguments must occupy exactly the same fields as the
  // DSH command. Keep the public API's specific unknown-preset error.
  if (action === "preset" && value && value !== "inherit") value = resolvePreset(value);
  const command = controlCommand(value === undefined ? action : action + " " + value);
  if (command.action !== action || command.preset !== value) throw Error(CONTROL_USAGE);
  if (dock && sessionId !== id) throw Error("Session selection has changed");
  if (action === "status") {
    const cold = dock && historyOnly(store, sessionId);
    if (cold) {
      const preview = historyPreview(store, settings, sessionId);
      if (!details || !preview.inspectStored) return preview;
    }
    const status: Record<string, unknown> = await restoredStatus(store, settings, sessionId, dock && !cold);
    if (dock && details && status.childCount) {
      const children = store.updateCheckpoint(sessionId, state => state.childAgents ?? []);
      status.children = await childReadings(store, sessionId, children);
      if (store.resolveCanonicalSessionId(sessionId) !== sessionId) throw Error("Session selection has changed");
    }
    if (cold) {
      if (status.prefixOptimization) Object.assign(status.prefixOptimization, { state: "history" });
      return { ...status, cold: true, readOnly: true };
    }
    return status;
  }
  await withProfileLock(settings.shadowDir, async () => {
    // An App action may have waited while the selected session was detached
    // or rebound. Never follow an old view into a different conversation.
    if (dock && (checkedSession(store, id) !== sessionId || historyOnly(store, sessionId))) {
      throw Error("Session is not active");
    }
    const state = changeControls(sessionId, settings, action, command.preset);
    if (!state) return;

    // The controller is reconstructed between AGY events. Invalidate durable
    // grants and retire unconsumed receipts as well as the in-memory decision.
    const session = store.getSessionState(sessionId, settings.mode);
    const expected = session.penroStateJson;
    clearSessionGrant(session, withControls(settings, state));
    store.commitFold(session, expected, []);
    for (const pending of store.listUnboundStageFolds(sessionId)) store.markStageFoldBound(pending.foldId);
  }, 5000, "session-controls.lock");
  return restoredStatus(store, settings, sessionId, dock);
}
