import { withProfileLock } from "../bridge/lifecycle.js";
import { hydratePenroRuntime, serializePenroRuntime } from "../economics/penro-estimators.js";
import { modelPrice } from "../economics/model-price.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import type { LiveCompactSettings, SpineCutRecord } from "../types.js";
import { changeControls, paused, readControls, type SessionControls } from "../upstream/penro-controls.js";
import { resolvePreset } from "../upstream/penro-presets.js";
import { drainRewrite } from "../upstream/shadow.js";

export function effectiveSessionSettings(settings: LiveCompactSettings, conversationId: string): LiveCompactSettings {
  if (!conversationId) return settings;
  return withControls(settings, readControls(conversationId, undefined, settings.shadowDir));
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

export const CONTROL_USAGE = "Usage: /live-compact status | enable | disable | freeze | unfreeze | preset latest|vnext|paper-v1|experimental|inherit";
export const SESSION_ACTIONS = ["status", "enable", "disable", "freeze", "unfreeze", "preset"];

export function controlCommand(input: string) {
  const [action = "status", preset, extra] = input.trim() ? input.trim().split(/\s+/) : [];
  if (extra) throw Error(CONTROL_USAGE);
  return validateCommand(action, preset);
}

function validateCommand(action: string, preset?: string) {
  if (!SESSION_ACTIONS.includes(action) || (action === "preset" ? !preset : preset !== undefined)) {
    throw Error(CONTROL_USAGE);
  }
  if (preset && preset !== "inherit") return { action, preset: resolvePreset(preset) };
  return { action, preset };
}

function checkedSession(store: ISpineStore, id: string) {
  if (typeof id !== "string" || !id.trim() || id.length > 200 || /[\\/\x00-\x1f\x7f]/.test(id) ||
      id.includes("..") || ["__doctor__", "session-empty", "default-session", "stand-down"].includes(id)) {
    throw Error("Invalid Live Compact session");
  }
  const canonical = store.resolveCanonicalSessionId(id);
  if (!canonical || !store.hasSession(canonical)) throw Error("Unknown Live Compact session");
  return canonical;
}

// Project one use at the session model's rates. Ingress avoids new input.
// History avoids cache reads and pays for the changed suffix once per batch.
function estimatedSavingsUsd(model: string, ingressTokens: number, entries: SpineCutRecord[]) {
  const price = modelPrice(model);
  if (!price) return null;
  let savings = ingressTokens * price.input;
  for (const batch of Map.groupBy(entries, row => row.createdAt).values()) {
    const cuts = batch.filter(row => row.triggerType !== "stage-fold");
    const rewrite = drainRewrite(cuts.map(row => ({
      kind: "cut", saved: row.savedTokens, afterPrefix: row.rewriteTokens,
    })));
    // A fold may cover several disjoint spans. Only the longest affected suffix is rewritten.
    const foldRewrite = batch.reduce((max, row) =>
      row.triggerType === "stage-fold" ? Math.max(max, row.rewriteTokens) : max, 0);
    const cutSavings = cuts.reduce((sum, row) => sum + row.savedTokens, 0);
    const saved = batch.reduce((sum, row) => sum + row.savedTokens, 0);
    savings += saved * price.cache - Math.max(rewrite, foldRewrite - cutSavings) * (price.input - price.cache);
  }
  return savings / 1_000_000;
}

export function sessionStatus(store: ISpineStore, settings: LiveCompactSettings, id: string) {
  const sessionId = checkedSession(store, id);
  const controls = readControls(sessionId, undefined, settings.shadowDir);
  const active = withControls(settings, controls);
  const session = store.getSessionState(sessionId, active.mode);
  const runtime = hydratePenroRuntime(active, undefined, active.contextWindow, undefined, session.penroStateJson);
  const entries = store.listCuts(sessionId).filter(cut => !cut.cutId.startsWith("fold_ack_"));
  const ingress = store.sessionIngress(sessionId);
  const savedByLayer = { offloads: ingress.savedTokens, cuts: 0, folds: 0 };
  let folds = 0;
  for (const entry of entries) {
    if (entry.triggerType === "stage-fold") {
      folds++;
      savedByLayer.folds += entry.savedTokens;
    } else {
      savedByLayer.cuts += entry.savedTokens;
    }
  }
  const usage = runtime.state;
  const activeTokens = Math.max(0, session.totalTokensEst);
  return {
    sessionId, enabled: active.enabled !== false, frozen: active.frozen,
    preset: active.preset, defaultPreset: settings.preset, presetOverride: controls.preset !== undefined,
    showStatusPill: active.showStatusPill !== false,
    activeTokens, window: runtime.contextWindow,
    peakTokens: Math.max(activeTokens, usage?.peakTokens ?? 0),
    sessionTotals: true, savedByLayer,
    savedTokens: savedByLayer.offloads + savedByLayer.cuts + savedByLayer.folds,
    estimatedSavingsUsd: estimatedSavingsUsd(runtime.model, ingress.savedTokens, entries),
    cacheHitRate: usage?.promptTokens ? (usage.cacheReads ?? 0) / usage.promptTokens : null,
    cacheReadTokens: usage?.promptTokens ? usage.cacheReads ?? 0 : null,
    measuredPromptTokens: usage?.promptTokens || null,
    offloads: ingress.offloads, cuts: entries.length - folds, folds,
    nativeCompactions: usage?.nativeCompactions ?? 0,
    tau: runtime.policy.getReuseTau(),
    offload_q: runtime.policy.getOffloadPrior(),
  };
}

export function formatSessionStatus(status: ReturnType<typeof sessionStatus>) {
  return "Live Compact " + JSON.stringify(status, null, 2);
}

export async function applySessionControl(
  store: ISpineStore, settings: LiveCompactSettings, id: string, action: string, value?: string,
) {
  if (settings.standDown) throw Error("Live Compact has yielded to another compaction engine");
  const sessionId = checkedSession(store, id);
  const command = validateCommand(action, value);
  if (action === "status") return sessionStatus(store, settings, sessionId);
  return withProfileLock(settings.shadowDir, async () => {
    const before = readControls(sessionId, undefined, settings.shadowDir);
    const state = {
      key: sessionId,
      shadowDir: settings.shadowDir,
      enabled: before.enabled ?? (settings.enabled !== false),
      frozen: before.frozen ?? settings.frozen,
      preset: before.preset,
    };
    const requestedPreset = command.preset === "inherit" ? undefined : command.preset;
    if ((action === "preset" && before.preset === requestedPreset) ||
        (action === "freeze" && before.frozen === true) ||
        (action === "unfreeze" && before.frozen === false) ||
        (action === "disable" && before.enabled === false) ||
        (action === "enable" && before.enabled === true)) {
      return sessionStatus(store, settings, sessionId);
    }
    changeControls(state, null, action, command.preset);

    // The controller is reconstructed between AGY events. Invalidate durable
    // grants and retire unconsumed receipts as well as the in-memory decision.
    const session = store.getSessionState(sessionId, settings.mode);
    const after = effectiveSessionSettings(settings, sessionId);
    const runtime = hydratePenroRuntime(after, undefined, after.contextWindow, undefined, session.penroStateJson);
    runtime.grant = null;
    runtime.noticeFingerprint = undefined;
    if (paused(state)) runtime.lastRead.clear();
    const expected = session.penroStateJson;
    session.penroStateJson = serializePenroRuntime(runtime);
    store.commitFold(session, expected, []);
    for (const pending of store.listUnboundStageFolds(sessionId)) store.markStageFoldBound(pending.foldId);
    return sessionStatus(store, settings, sessionId);
  }, 5000, "session-controls.lock");
}
