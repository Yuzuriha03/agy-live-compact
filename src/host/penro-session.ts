import { estimateMessage } from "../upstream/token-meter/estimate.js";
import { parseToolArguments } from "../upstream/plan.js";
import { createUserMessage, makeSpineCheckpoint, protectedTodoIndex, resolveDshPressureLimit, visibleTodoUpdates } from "dsh:planner";
import { foldPaused, observer, recordBundledFoldRejection, retainFoldRejections, retainSurface } from "../economics/penro-estimators.js";
import { sha256Hex } from "../cutter/encoding.js";
import { canonicalToolName } from "../cutter/gemini-surface-session.js";
import type { PenroRuntimeController, SerializedFoldGrant } from "../economics/penro-estimators.js";
import { AGY_CONTEXT_TOOL_NAME } from "../economics/penro-ingress.js";
import { MAX_FOLD_CHANGES, SPINE_CHECKPOINT_PREAMBLE, SPINE_EXTRACT_MARK } from "../economics/penro-fold.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import type {
  CommittedFoldSpanPlan, LiveCompactSettings, SerializedSurfaceGroup, SerializedSurfaceGroupMessage,
} from "../types.js";
import { activeUserSeq, content as foldContent, hasBridgeRoute, PenroSessionController } from "../upstream/penro-fold.js";
import { lookupEvidence, runWithFoldVaultScope } from "./fold-vault.js";
import { executeContext, prepareModelNotice } from "./dsh-tools.js";
import { isSpineContextTool } from "./mcp-binding.js";
import {
  buildDshToolExec,
  classifyFoldExecution,
  FOLD_BRIDGE_ERROR,
  FOLD_SOLO_ERROR,
  foldRoute,
  foldLifecycleError,
  isBridgeRoute,
  isToolCallSealed,
  isNestedToolExecution,
  markBridgeRoute,
  observeMcpBridge,
  outerCallIdOf,
  readSealedOuterIds,
  sealOuterCallId,
  throwIfExecutionAborted,
  type ToolExecutionContext,
} from "./tool-lifecycle.js";

type L3Diagnostics = PenroSessionController["l3SinceAttach"];

function emptyL3Diagnostics(): L3Diagnostics {
  return new PenroSessionController({}, {}, {}).l3SinceAttach;
}

export function readL3Diagnostics(store: ISpineStore, sessionId: string): L3Diagnostics {
  return store.updateCheckpoint(sessionId, state => ({ ...(state.l3?.counts ?? emptyL3Diagnostics()) }));
}

export function sessionAttachment(store: ISpineStore, sessionId: string): string | undefined {
  return store.updateCheckpoint(sessionId, state => state.l3?.attachment);
}

// Bridge, Hook and MCP reconstruct controllers in separate processes. Keep
// the counters under the checkpoint lock, outside policy snapshots and the
// historical cut ledger. Only a request can take over from another Bridge.
export function recordL3Diagnostics(
  store: ISpineStore, sessionId: string, delta: Partial<L3Diagnostics>, attachment?: string,
  onlyIfDetached = false,
): string | undefined {
  try {
    return store.updateCheckpoint(sessionId, state => {
      const previous = state.l3?.attachment;
      if (onlyIfDetached && previous && previous !== "detached") return;
      const owner = attachment ?? previous ?? "hook";
      const changed = previous !== undefined && previous !== owner;
      if (changed && delta.requests === undefined) return;
      if (!state.l3 || changed) state.l3 = { attachment: owner, counts: emptyL3Diagnostics() };
      const counts = state.l3.counts;
      counts.requests += delta.requests ?? 0;
      counts.evaluations += delta.evaluations ?? 0;
      counts.notices += delta.notices ?? 0;
      counts.submissions += delta.submissions ?? 0;
      counts.commits += delta.commits ?? 0;
      return changed ? previous : undefined;
    });
  } catch {
    // Diagnostics must not interrupt a request or a committed tool call.
    return;
  }
}

export function detachL3Diagnostics(store: ISpineStore, sessionId: string, instance: string): void {
  store.updateCheckpoint(sessionId, state => {
    if (state.l3?.attachment === instance) state.l3 = { attachment: "detached", counts: emptyL3Diagnostics() };
  });
}

type Block = { type: "text"; text: string } | { type: "tool-call"; name: string; id: string; arguments: string };
interface Message {
  role: SerializedSurfaceGroupMessage["role"] | "system";
  content: Block[];
  toolCallId?: string;
  isError?: boolean;
  source?: {
    kind: string;
    compactionId?: string;
    foldId?: string;
    foldTokenDelta?: number;
    backupName?: string;
    isDeleted?: boolean;
  };
}
interface ViewerEvent {
  data: { message: Message };
  type: string;
  seq: number;
  message: Message;
  tokens: number;
  before: boolean;
  after: boolean;
}

const checkpointHeading = SPINE_CHECKPOINT_PREAMBLE + "\n\n" + SPINE_EXTRACT_MARK;

function toMessage(m: SerializedSurfaceGroupMessage): Message {
  const content: Block[] = [];
  if (m.isCheckpoint && m.text.startsWith(SPINE_CHECKPOINT_PREAMBLE + "\n\n")) {
    // DSH reads the second text block for a checkpoint's range title.
    // Legacy cards put the extract marker on the same line as the body.
    const split = m.text.startsWith(checkpointHeading + "\n")
      ? checkpointHeading.length : SPINE_CHECKPOINT_PREAMBLE.length + 1;
    content.push({ type: "text", text: m.text.slice(0, split) });
    content.push({ type: "text", text: m.text.slice(split + 1) });
  } else if (m.calls?.length && m.callOffsets?.length === m.calls.length) {
    let start = 0;
    for (const [i, call] of m.calls.entries()) {
      const end = m.callOffsets[i]!;
      if (end > start) content.push({ type: "text", text: m.text.slice(start, end) });
      content.push({ type: "tool-call", ...call });
      start = end;
    }
    if (start < m.text.length) content.push({ type: "text", text: m.text.slice(start) });
  } else if (m.calls?.length) {
    // Older snapshots appended the rendered calls after a newline.
    for (const call of m.calls) content.push({ type: "tool-call", ...call });
    if (m.text) {
      const callText = foldContent({ content });
      const prefix = m.text.endsWith(callText) ? m.text.slice(0, -callText.length).replace(/\n$/, "") : m.text;
      if (prefix) content.unshift({ type: "text", text: prefix });
    }
  } else {
    content.push({ type: "text", text: m.text });
  }
  const message: Message = { role: m.role, toolCallId: m.toolCallId, content, isError: m.isError };
  if (m.isCheckpoint) {
    message.source = {
      kind: m.foldId ? "spine-fold" : "spine-checkpoint",
      compactionId: m.compactionId,
      foldId: m.foldId,
      backupName: m.hasBackup && !m.isDeleted ? m.compactionId : undefined,
      ...(m.isDeleted ? { isDeleted: true } : {}),
    };
  }
  return message;
}

// Replaying another occurrence of the same final message must not grant
// another retry. Host reminders can change between invocation and receipt.
function retryAnchor(groups: SerializedSurfaceGroup[], mirrored: boolean) {
  const visible = groups.filter(group => group.genuineUser !== false);
  if (mirrored) visible.pop();
  return "v2:" + sha256Hex(visible.flatMap(group => group.eventFps ?? group.msgFps).join(","));
}

function rememberRetry(
  grant: SerializedFoldGrant, groups: SerializedSurfaceGroup[], mirrored: boolean,
  action: string, exec?: ToolExecutionContext,
) {
  grant.retryStepFp = retryAnchor(groups, mirrored);
  grant.retryAction = action;
  grant.retryOuterCallId = outerCallIdOf(exec) ?? grant.observedCallId;
  grant.retryNested = isNestedToolExecution(exec) || undefined;
}

function retryStep(grant: SerializedFoldGrant, groups: SerializedSurfaceGroup[]): number | undefined {
  if (!grant.retryStepFp || !grant.retryAction || grant.parallel) return;
  const tail = groups.findLast(group => group.genuineUser !== false);
  const call = tail?.messages[0]?.calls?.[0];
  const outerId = grant.retryOuterCallId ?? grant.observedCallId;
  if (!tail?.complete || tail.toolCallCount !== 1 || !call || tail.messages.length !== 2 ||
      tail.messages[1]?.toolCallId !== call.id || (outerId && call.id !== outerId)) return;
  // Older grants stored only the last non-reminder fingerprint.
  const anchor = grant.retryStepFp.startsWith("v2:") ? retryAnchor(groups, true)
    : groups.findLast(group => group.startIdx < tail.startIdx && group.genuineUser !== false)?.startMsgFp;
  if (anchor !== grant.retryStepFp) return;
  const seq = Number(tail.id.slice(1));
  if (grant.retryNested) return outerId && call.name === "run_code" ? seq : undefined;
  if (!isSpineContextTool(call.name)) return;
  const action = parseToolArguments(call.arguments).action;
  if (typeof action === "string" && action.trim().toLowerCase() === grant.retryAction) return seq;
}

// The Bridge may receive the same tool range after the user changed tasks.
// Bind the plan before handing it to MCP, while the granting surface exists.
function predecessorHash(groups: SerializedSurfaceGroup[], start: number): string {
  const previous = groups.filter(group => group.startIdx < start && group.genuineUser !== false);
  return "events:" + previous.length + ":" + sha256Hex(previous.flatMap(group => group.eventFps ?? group.msgFps).join(","));
}

// The receipt can arrive after parallel tool results have been regrouped.
// Verify the authorized events and require both edges to be whole groups.
export function locateFoldEvents(groups: SerializedSurfaceGroup[], plan: CommittedFoldSpanPlan) {
  const visible = groups.filter(group => group.genuineUser !== false);
  const from = Number(plan.predecessorHash?.split(":")[1]);
  const first = visible[from];
  const expected = plan.msgFps;
  if (!first || !expected?.length || predecessorHash(visible, first.startIdx) !== plan.predecessorHash) return;
  let offset = 0;
  for (const group of visible.slice(from)) {
    // The controller checked eligibility at issuance. A newly appended
    // host reminder can move today's system boundary past the granted range.
    for (const fp of group.eventFps ?? group.msgFps) {
      if (fp !== expected[offset++]) return;
    }
    if (offset === expected.length) return { sIdx: first.startIdx, eIdx: group.endIdx };
  }
}

/** Plan emitted for an experimental (`correction:true`) tail-append. */
export type CorrectionDescriptor = CommittedFoldSpanPlan & {
  kind: "correction";
  sourceId: string;
};

// DSH uses numeric event IDs and object identity. The wire format sends the
// entire history each time, so the durable grant stores content fingerprints.
function openSession(
  runtime: PenroRuntimeController,
  groups: SerializedSurfaceGroup[],
  settings: LiveCompactSettings,
  totalTokens: number,
  id?: string,
  exec?: ToolExecutionContext,
  pendingCall?: Record<string, unknown>,
) {
  const events = new Map<number, ViewerEvent>();
  const prices = new Map<Message, number>();
  const owners = new Map<number, SerializedSurfaceGroup>();
  const seqs = new Map<string, number[]>();
  const plans: CommittedFoldSpanPlan[] = [];
  const callId = exec?.callId?.trim() || runtime.grant?.observedCallId || "mcp-fold";
  const outerCallId = outerCallIdOf(exec) || callId;
  const nested = isNestedToolExecution(exec);
  let currentTokens = totalTokens;
  for (const group of groups) {
    const ids: number[] = [];
    const messages = group.messages.map(toMessage);
    const start = Number(group.id.slice(1));
    // Legacy groups used wire indices as IDs, so several responses may
    // need to fit inside one old slot until the next surface is prepared.
    const legacyBatch = !group.eventFps && messages.length > group.msgFps.length;
    let remaining = group.tokens;
    for (const [i, message] of messages.entries()) {
      const seq = start + (legacyBatch ? i / messages.length : i);
      const last = i === messages.length - 1;
      const tokens = last ? Math.max(0, remaining) : Math.max(0, Math.min(remaining, estimateMessage(message)));
      remaining -= tokens;
      ids.push(seq);
      prices.set(message, tokens);
      owners.set(seq, group);
      // visibleTodoUpdates reads event.data.message. Keep the original tool
      // names in deriveEventMessage for literal search and verbatim archives.
      const projected = message.role === "assistant" ? {
        ...message,
        content: message.content.map(block => block.type === "tool-call"
          ? { ...block, name: canonicalToolName(block.name) }
          : block),
      } : message;
      events.set(seq, {
        type: message.role === "tool" ? "tool/result" : message.role + "/message",
        seq, data: { message: projected }, message, tokens, before: i === 0 && group.complete, after: last,
      });
    }
    seqs.set(group.id, ids);
    // Reconstruct the system boundary omitted from the saved transcript.
    if (group.trailingTokens !== undefined) {
      const seq = start + messages.length;
      const message: Message = { role: "system", content: [] };
      events.set(seq, {
        type: "system/message", seq, data: { message }, message,
        tokens: group.trailingTokens, before: true, after: true,
      });
    }
  }
  // Older snapshots put the preceding receipts at the start of a mixed
  // user group. Resolve the actual user event while retaining its saved ID.
  const userSeq = activeUserSeq(groups.map(({ kind, genuineUser, id }) => ({
    kind, genuineUser, start: seqs.get(id)!.at(-1)!,
  })));
  const lastUser = userSeq === undefined ? undefined : owners.get(userSeq);
  const nodes = [...events.keys()];
  let nextSeq = Math.floor(nodes.at(-1) ?? 0) + 1;
  if (pendingCall) {
    // Only a live tool execution can extend the pre-generation history.
    // The outer program's arguments are not visible to a nested tool.
    const seq = nextSeq++;
    const message: Message = {
      role: "assistant", content: [{
        type: "tool-call", id: outerCallId, name: nested ? exec?.parentToolName ?? "" : "live_compact_context",
        arguments: nested ? "{}" : JSON.stringify(pendingCall),
      }],
    };
    nodes.push(seq);
    events.set(seq, {
      type: "assistant/message",
      seq, data: { message }, message,
      tokens: 0, before: true, after: false,
    });
  }
  // A Gemini replay carries old calls across provider/model switches but
  // omits DSH's request/context events. Keep both boundaries off the surface.
  const startContext = {
    seq: 0,
    type: "request/context",
    data: { model: runtime.model, provider: runtime.state?.provider ?? "antigravity" },
  };
  const lastTool = runtime.state?.lastToolRoute;
  const context = lastTool && lastTool.route !== foldRoute(runtime) &&
      lastTool.fingerprint === groups.findLast(group => group.tool)?.startMsgFp
    ? { seq: nextSeq++, type: "request/context", data: { model: runtime.model, provider: runtime.state?.provider } }
    : undefined;
  const dispatchStart = nextSeq;
  const snapshotDispatches = (exec?.priorDispatches ?? []).flatMap(record => {
    const type = record.type || "tool/ptc-dispatch";
    if (type !== "tool/ptc-dispatch" && type !== "tool/ptc-dispatch-start") return [];
    return [{ type, seq: nextSeq++, data: {
      rootCallId: record.rootCallId?.trim() || outerCallId,
      subCallId: record.subCallId?.trim() || record.callId?.trim(),
    } }];
  });
  const surface = { nodes, contentGeneration: 0 };
  const session = {
    id,
    seq: nextSeq,
    surface,
    eventAt: (seq: number) => seq === context?.seq
      ? context
      : events.get(seq) ?? (seq === startContext.seq ? startContext : snapshotDispatches[seq - dispatchStart]),
    snapshotEvents: () => [...events.values(), ...snapshotDispatches],
    deriveMessages: () => nodes.map(seq => events.get(seq)!.message),
    deriveEventMessage: (event: ViewerEvent) => {
      const message = event.message;
      if (message.role !== "assistant" || runtime.grant?.retryAction !== "find") return message;
      const content = message.content.map(block =>
        block.type === "tool-call" && isSpineContextTool(block.name)
          ? { ...block, name: "live_compact_context" } : block);
      return { ...message, content };
    },
    append(
      type: string,
      data: Message | { shadowedTokenCount: number },
      opts?: { surfaceOp?: "append" | { op: "replace"; startSeq: number; endSeq: number } },
    ) {
      const seq = this.seq++;
      if (type === "compaction/prune" && "shadowedTokenCount" in data) {
        currentTokens = Math.max(0, currentTokens - data.shadowedTokenCount);
      } else if (type === "user/message" && "content" in data) {
        const replaceOp = opts?.surfaceOp && typeof opts.surfaceOp === "object" ? opts.surfaceOp : undefined;
        const tokens = estimateMessage(data);
        prices.set(data, tokens);
        events.set(seq, {
          type: "user/message", seq, data: { message: data }, message: data,
          tokens, before: true, after: true,
        });
        if (replaceOp) {
          const { startSeq, endSeq } = replaceOp;
          const start = nodes.indexOf(startSeq);
          const end = nodes.indexOf(endSeq);
          const first = owners.get(startSeq);
          const last = owners.get(endSeq);
          if (!first || !last || start < 0 || end < start) throw Error("Protected or stale range");
          nodes.splice(start, end - start + 1, seq);
          const span = groups.slice(groups.indexOf(first), groups.indexOf(last) + 1);
          plans.push({
            target: "fold:" + data.source!.compactionId,
            compactionId: data.source!.compactionId!,
            startId: first.id, endId: last.id,
            predecessorHash: predecessorHash(groups, first.startIdx),
            startMsgFp: first.startMsgFp, endMsgFp: last.endMsgFp,
            msgFps: span.flatMap(g => g.eventFps ?? g.msgFps),
            checkpointText: foldContent(data),
            foldTokenDelta: data.source?.foldTokenDelta,
            ...(data.source?.isDeleted && { isDeleted: true }),
          });
        } else {
          nodes.push(seq);
        }
        surface.contentGeneration++;
        currentTokens += tokens;
      }
      return { seq };
    },
  };
  const meter = {
    measure: () => ({
      totalTokens: currentTokens,
      nodes: nodes.map(seq => ({ seq, tokens: events.get(seq)!.tokens })),
    }),
    estimateMessage(msg: Message) {
      return prices.get(msg) ?? estimateMessage(msg);
    },
  };
  const engine = {
    liveConfig: settings,
    config: {
      ...settings,
      retainTokens: settings.retainRatio === undefined ? settings.retainTokens : undefined,
      maxTokens: settings.maxTokens ?? settings.headroomTokens,
    },
    disposed: false,
    appendOnlyGuard: () => runtime.appendOnly || settings.appendOnlyReasoningGuard === "on",
    standDown: () => settings.standDown,
    lookupEvidence,
    engineFor: () => ({
      engine: runtime.regime === "local" ? "local" : "cloud",
      source: settings.engineMode === "local" ? "config" : "default",
    }),
    resolveDshPressureLimit(
      a: unknown,
      route: { provider?: string; model?: string; reserveTokens?: number; maxTokens?: number } | undefined,
      window: number,
      reserve?: number,
    ) {
      return resolveDshPressureLimit(a, this, route, window, reserve, { penro: true });
    },
    ctx: { tokenMeter: meter, sessions: { flush: async () => {} }, logger: { warn: () => {} } },
    recordDecision(_state: unknown, _event: Record<string, unknown>) {},
  };
  const pairing = {
    genuineUser: (_session: unknown, seq: number) => owners.get(seq)?.genuineUser !== false,
    before: (_session: unknown, seq: number) => events.get(seq)?.before,
    after: (_session: unknown, seq: number) => events.get(seq)?.after,
    visibleTodoUpdates,
    protectedTodoIndex,
    createUserMessage,
    checkpoint: makeSpineCheckpoint,
  };
  const controller: PenroSessionController = observer(runtime, engine, pairing);
  // Hydration already configured this policy. Restore the priced route so
  // notice() can run its own configure() without invalidating a valid retry.
  Object.assign(controller, {
    session: new WeakRef(session), provider: runtime.state?.provider ?? "antigravity",
    model: runtime.model, contextWindow: runtime.contextWindow,
    routeKey: foldRoute(runtime), tier: runtime.tier, rates: runtime.rates, cacheWriteMultiplier: runtime.cacheWriteMultiplier,
    regime: runtime.regime, observedRequests: runtime.observedRequests ?? 0,
    observedCacheRead: runtime.observedCacheRead ?? 0,
    consecutiveUncachedRequests: runtime.consecutiveUncachedRequests ?? 0,
    uncachedObserved: runtime.uncachedObserved ?? false,
    latestSurfaceGen: 0, requestGeneration: 0,
    sealedOuterIds: new Set(readSealedOuterIds(runtime)),
  });
  const agent = {
    session,
    options: {
      provider: runtime.state?.provider ?? "antigravity",
      maxTokens: runtime.maxTokens ?? 0,
    },
  };
  const saved = runtime.grant;
  if (saved && saved.userGroupId === lastUser?.id && saved.window === runtime.contextWindow &&
      (!saved.userFp || saved.userFp === lastUser?.startMsgFp) && !settings.frozen &&
      settings.enabled !== false && !isBridgeRoute(runtime)) {
    const spans = new Map<string, string>();
    for (const [key, fps] of saved.spans) {
      const current = groups.find(g => g.id === key);
      if (current?.complete && (current.eventFps ?? current.msgFps).join(",") === fps) {
        spans.set(key, seqs.get(key)!.join(","));
      }
    }
    if (spans.size === saved.spans.length) {
      const retry = retryStep(saved, groups);
      const end = saved.end ?? retry ?? (pendingCall ? nextSeq - 1 : nextSeq);
      controller.requestSeq = end;
      controller.requestUser = userSeq;
      controller.requestStep = saved.step;
      controller.grant = {
        decision: saved.decision, retry: saved.retry, provider: agent.options.provider,
        model: runtime.model, step: saved.step ?? runtime.steps, end, window: saved.window, notice: saved.notice,
        // Before v1.4 every notice allowed the full tool limit.
        maxChanges: saved.maxChanges ?? MAX_FOLD_CHANGES,
        bypass: saved.bypass, minimumRelief: saved.minimumRelief,
        searchId: saved.retryAction === "find" && retry !== undefined && !saved.retryNested
          ? groups.at(-1)?.messages[0]?.calls?.[0]?.id : saved.searchId,
        // Pre-1.4.4 grants saved only individual IDs. Keep those as hints
        // without inferring a range across a protected group.
        entries: saved.entries ?? Array.from(spans.keys(), id => ({ label: id, ids: [id] })),
        allowed: new Set(saved.allowed), spans, user: userSeq,
        session: new WeakRef(session), retryStep: retry,
      };
    }
  }
  return { agent, controller, plans, callId, lastUser };
}

export function applyLocalPrune(
  runtime: PenroRuntimeController, groups: SerializedSurfaceGroup[], settings: LiveCompactSettings,
  beforeTokens: number, afterTokens: number, chunkEnd: number, removedTokens: number,
): void {
  const { agent, controller } = openSession(runtime, groups, settings, afterTokens);
  const card = groups.find(group => group.startIdx <= chunkEnd && group.endIdx >= chunkEnd);
  controller.onLocalPrune({
    beforeTokens, afterTokens, removedTokens,
    chunkEnd: card ? Number(card.id.slice(1)) : chunkEnd + 1,
  }, agent.session);
  retainSurface(runtime, controller);
  retainFoldRejections(runtime, controller);
}

export function generateStageFoldNotice(
  runtime: PenroRuntimeController,
  groups: SerializedSurfaceGroup[],
  settings: LiveCompactSettings,
  totalTokens: number,
  diagnostics: Pick<L3Diagnostics, "evaluations">,
  request: { store?: ISpineStore; conversationId: string; modelRequest: boolean },
): string | undefined {
  const deferred = runtime.deferredGrant;
  runtime.deferredGrant = undefined;
  const state = runtime.state ??= {};
  const fingerprint = groups.findLast(group => group.tool)?.startMsgFp;
  if (fingerprint && state.lastToolRoute?.fingerprint !== fingerprint) {
    state.lastToolRoute = { fingerprint, route: foldRoute(runtime) };
  }
  if (settings.standDown || settings.enabled === false || settings.frozen || !settings.stageFold || foldPaused(runtime) ||
      runtime.appendOnly || settings.appendOnlyReasoningGuard === "on" || isBridgeRoute(runtime)) {
    runtime.grant = null;
    runtime.noticeFingerprint = undefined;
    return;
  }
  const key = sha256Hex(JSON.stringify([
    runtime.state?.provider, runtime.model, runtime.contextWindow, runtime.usableWindow, settings.foldConservatism,
    runtime.preset, settings.activeWorkHysteresis, runtime.regime,
    groups.map(g => [g.id, g.complete, g.genuineUser === false ? g.tokens : g.eventFps ?? g.msgFps, g.trailingTokens]),
  ]));
  if (runtime.noticeFingerprint === key) {
    // An older delivery cannot use the grant. Only its full issuing
    // history, model, route and settings can reactivate it.
    runtime.grant ??= deferred ?? null;
    return runtime.grant?.notice;
  }
  const { controller, agent, lastUser } = openSession(runtime, groups, settings, totalTokens, request.conversationId);
  const options = {
    provider: agent.options.provider, model: runtime.model, contextWindow: runtime.contextWindow,
    cacheWriteMultiplier: runtime.cacheWriteMultiplier,
  };
  // Only the HTTP entry has a prepared model request. A Hook receipt can
  // ask the same controller for a notice without impersonating that request.
  const evaluate = () => request.modelRequest
    ? prepareModelNotice(agent, controller, settings, agent.session.deriveMessages(), options, Boolean(runtime.appendOnly))
    : controller.notice(agent, options);
  // DSH prices the real directory, including references to prior archives.
  const text = request.store
    ? runWithFoldVaultScope({ store: request.store, conversationId: request.conversationId }, evaluate).value
    : evaluate();
  if (hasBridgeRoute(agent.session, controller.routeKey)) {
    markBridgeRoute(runtime);
    return;
  }
  const notice = text?.replace("Call live_compact_context alone", "Call " + AGY_CONTEXT_TOOL_NAME + " alone");
  retainFoldRejections(runtime, controller);
  diagnostics.evaluations += controller.l3SinceAttach.evaluations;
  const grant = controller.grant;
  runtime.noticeFingerprint = key;
  runtime.grant = grant ? {
    window: grant.window, retry: grant.retry, decision: grant.decision, notice, maxChanges: grant.maxChanges,
    step: grant.step, end: grant.end, bypass: grant.bypass, minimumRelief: grant.minimumRelief,
    userGroupId: lastUser?.id, userFp: lastUser?.startMsgFp, allowed: [...grant.allowed], entries: grant.entries,
    spans: groups.filter(g => grant.spans.has(g.id)).map(g => [g.id, (g.eventFps ?? g.msgFps).join(",")]),
  } : null;
  return notice;
}

export async function readContext(
  runtime: PenroRuntimeController, settings: LiveCompactSettings,
  conversationId: string, store: ISpineStore, args: Record<string, unknown>,
  exec?: ToolExecutionContext,
) {
  // Archive lookup projects its own verified events lazily. Loading the
  // full live surface here would needlessly read it twice for every page.
  const { agent, controller, callId } = openSession(runtime, [], settings, 0, conversationId, exec);
  return runWithFoldVaultScope({ store, conversationId }, () =>
    executeContext(agent, controller, settings, { ...args, action: "read" }, buildDshToolExec(agent, exec, callId))
  ).value;
}

interface FindResult {
  matches: Array<{ id: string; tokens: number; cue: string }>;
  truncated?: boolean;
  hint?: string;
}

function inFlight(group: SerializedSurfaceGroup | undefined): boolean {
  return Boolean(group?.tool && !group.complete && group.messages.length <= group.toolCallCount);
}

export async function findGroups(
  runtime: PenroRuntimeController,
  groups: SerializedSurfaceGroup[],
  settings: LiveCompactSettings,
  conversationId: string,
  queries: unknown,
  exec?: ToolExecutionContext
): Promise<FindResult> {
  throwIfExecutionAborted(exec);
  if (isToolCallSealed(runtime, exec)) throw Error(FOLD_SOLO_ERROR);
  const total = groups.reduce((sum, g) => sum + g.tokens, 0);
  const outerId = outerCallIdOf(exec) ?? runtime.grant?.observedCallId;
  const tail = groups.at(-1);
  const mirrored = inFlight(tail);
  const args = { action: "find", queries };
  const { controller, agent, callId } = openSession(
    runtime, groups, settings, total, conversationId, exec, mirrored ? undefined : args,
  );
  const result = await executeContext(agent, controller, settings, args, buildDshToolExec(agent, exec, callId));
  throwIfExecutionAborted(exec);
  if (runtime.grant && controller.grant?.retryStep !== undefined &&
      (!mirrored || tail?.messages[0]?.calls?.[0]?.id === outerId)) {
    retainFoldRejections(runtime, controller);
    runtime.grant.searchId = controller.grant.searchId;
    rememberRetry(runtime.grant, groups, mirrored, "find", exec);
  }
  return result as FindResult;
}

function rejectBundledFold(runtime: PenroRuntimeController): never {
  recordBundledFoldRejection(runtime);
  runtime.grant = null;
  throw Error(FOLD_SOLO_ERROR);
}

export async function executeFold(
  action: string,
  changes: unknown,
  runtime: PenroRuntimeController,
  groups: SerializedSurfaceGroup[],
  settings: LiveCompactSettings,
  conversationId: string,
  store: ISpineStore,
  exec?: ToolExecutionContext,
  pendingCorrection = false,
) {
  throwIfExecutionAborted(exec);
  const verdict = classifyFoldExecution(exec, {
    parallelGrant: runtime.grant?.parallel,
    sealedIds: readSealedOuterIds(runtime),
  });
  if (!verdict.allowed) {
    if (verdict.reason === "grant-parallel" || verdict.reason === "sibling-calls" ||
        verdict.reason === "prior-sibling-dispatch") rejectBundledFold(runtime);
    throw foldLifecycleError(verdict.reason);
  }
  // A different in-flight step cannot be covered by an extra invocation.
  // DSH's soloCall checks the complete projected history for older siblings.
  const tail = groups.at(-1);
  const observed = runtime.grant?.observedCallId;
  const matched = tail?.messages[0]?.calls?.find(call => call.id === (verdict.outerId ?? observed));
  if (!matched && inFlight(tail)) rejectBundledFold(runtime);
  if (tail && matched && (tail.toolCallCount !== 1 || tail.messages.length !== 1 ||
      tail.messages[0]?.role !== "assistant" || (!verdict.nested &&
      !isSpineContextTool(matched.name) && !["call_mcp_tool", "CallMcpTool"].includes(matched.name)))) {
    rejectBundledFold(runtime);
  }
  if (verdict.nested && observed && observed !== verdict.outerId && !exec?.callId?.startsWith("agy-mcp-")) {
    throw Error(FOLD_SOLO_ERROR);
  }
  if (isBridgeRoute(runtime) || (!matched && observeMcpBridge(runtime, exec, action))) throw Error(FOLD_BRIDGE_ERROR);
  const total = groups.reduce((sum, g) => sum + g.tokens, 0);
  const args = { action, changes };
  const opened = openSession(runtime, groups, settings, total, conversationId, exec, matched ? undefined : args);
  const { controller, agent, callId, plans } = opened;
  if (pendingCorrection) controller.busy = true;
  const { value, staged } = runWithFoldVaultScope({ store, conversationId }, () =>
    executeContext(agent, controller, settings, args, buildDshToolExec(agent, exec, callId))
  );
  let reply;
  try {
    reply = await value as { folded: string[]; corrected?: string; pending?: boolean };
  } catch (error) {
    retainFoldRejections(runtime, controller);
    if (!controller.grant) runtime.grant = null;
    if (runtime.grant) {
      if (controller.grant?.retryStep !== undefined) {
        rememberRetry(runtime.grant, groups, Boolean(matched), action, exec);
      } else {
        delete runtime.grant.retryStepFp;
        delete runtime.grant.retryAction;
        delete runtime.grant.retryOuterCallId;
        delete runtime.grant.retryNested;
      }
    }
    throw error;
  }
  if (controller.pendingCorrection) {
    // Upstream stageCorrection does not flush at MCP time — AGY persists the
    // correction archive and a pending tail-append plan bound to this receipt.
    throwIfExecutionAborted(exec);
    const { sourceId, target, message } = controller.pendingCorrection;
    const sourceGroup = groups.find(g => g.id === sourceId);
    const checkpointText = foldContent(message as Message);
    if (!sourceGroup || !target.startsWith("fold:") || !checkpointText ||
        staged.length !== 1 || staged[0]?.refId !== target) throw Error("Invalid stage fold");
    retainFoldRejections(runtime, controller);
    if (!controller.grant) runtime.grant = null;
    const compactionId = target.slice("fold:".length);
    const correctionPlan: CorrectionDescriptor = {
      kind: "correction",
      append: true,
      sourceId: sourceGroup.id,
      target,
      compactionId,
      startId: sourceGroup.id, endId: sourceGroup.id,
      predecessorHash: predecessorHash(groups, sourceGroup.startIdx),
      startMsgFp: sourceGroup.startMsgFp, endMsgFp: sourceGroup.endMsgFp, msgFps: sourceGroup.eventFps ?? sourceGroup.msgFps,
      checkpointText,
    };
    if (exec && verdict.nested) sealOuterCallId(runtime, verdict.outerId);
    return { plans: [], staged, correction: correctionPlan, reply };
  }
  // Upstream commit() yields at session flush; never seal or hand plans to a
  // cancelled caller after that await boundary.
  throwIfExecutionAborted(exec);
  if (!plans.length || plans.length !== staged.length) throw Error("Invalid stage fold");
  retainFoldRejections(runtime, controller);
  if (exec && verdict.nested) sealOuterCallId(runtime, verdict.outerId);
  return { plans, staged, correction: undefined, reply };
}
