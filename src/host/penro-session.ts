import { estimateMessage } from "../upstream/token-meter/estimate.js";
import { visibleTodoUpdates, protectedTodoIndex } from "dsh:planner";
import { retainFoldRejections } from "../economics/penro-estimators.js";
import { sha256Hex } from "../cutter/encoding.js";
import type { PenroRuntimeController, SerializedFoldGrant } from "../economics/penro-estimators.js";
import { AGY_CONTEXT_TOOL_NAME } from "../economics/penro-ingress.js";
import { SPINE_CHECKPOINT_PREAMBLE, SPINE_EXTRACT_MARK } from "../economics/penro-fold.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import type {
  CommittedFoldSpanPlan, LiveCompactSettings, SerializedSurfaceGroup, SerializedSurfaceGroupMessage,
} from "../types.js";
import { PenroSessionController } from "../upstream/penro-fold.js";
import { runWithFoldVaultScope } from "./fold-vault.js";
import {
  buildDshToolExec,
  classifyFoldExecution,
  FOLD_BRIDGE_ERROR,
  FOLD_SOLO_ERROR,
  foldLifecycleError,
  isBridgeRoute,
  isToolCallSealed,
  isNestedToolExecution,
  observeMcpBridge,
  outerCallIdOf,
  readSealedOuterIds,
  sealOuterCallId,
  throwIfExecutionAborted,
  type ToolExecutionContext,
} from "./tool-lifecycle.js";

type Block = { type: "text"; text: string } | { type: "tool-call"; name: string; id: string; arguments: string };
interface Message {
  role: SerializedSurfaceGroupMessage["role"];
  content: Block[];
  toolCallId?: string;
  isError?: boolean;
  source?: {
    kind: string;
    compactionId?: string;
    foldId?: string;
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

function toMessage(m: SerializedSurfaceGroupMessage): Message {
  const content: Block[] = [];
  if (m.calls?.length) {
    const callText = m.calls.map(c => c.name + " " + c.arguments).join("\n");
    const prefix = m.text.endsWith(callText) ? m.text.slice(0, -callText.length).trimEnd() : m.text;
    if (prefix) content.push({ type: "text", text: prefix });
    for (const call of m.calls) content.push({ type: "tool-call", ...call });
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

// At MCP time the outer call is still in flight. Its completed pair appears
// immediately after the recorded tail on the next host request.
function retryStep(grant: SerializedFoldGrant, groups: SerializedSurfaceGroup[]): number | undefined {
  if (!grant.retryStepFp || !grant.retryAction) return;
  const tail = groups.at(-1);
  const call = tail?.messages[0]?.calls?.[0];
  if (!tail?.complete || tail.toolCallCount !== 1 || !call ||
      groups.at(-2)?.startMsgFp !== grant.retryStepFp ||
      ![AGY_CONTEXT_TOOL_NAME, "context", "live_compact_context"].includes(call.name)) return;
  if (JSON.parse(call.arguments)?.action === grant.retryAction) return tail.startIdx + 1;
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
  mirrored = false,
) {
  const events = new Map<number, ViewerEvent>();
  const prices = new Map<Message, number>();
  const owners = new Map<number, SerializedSurfaceGroup>();
  const seqs = new Map<string, number[]>();
  const plans: CommittedFoldSpanPlan[] = [];
  const lastUser = groups.findLast(group => group.kind === "user");
  const callId = exec?.callId?.trim() || "mcp-fold";
  const outerCallId = outerCallIdOf(exec) || callId;
  const nested = isNestedToolExecution(exec);
  const outerToolName = nested ? (exec?.parentToolName ?? "") : "live_compact_context";
  const preset = settings.preset ?? "latest";
  const liveConfig = {
    ...settings,
    penroPreset: preset,
    activeWorkHysteresis: settings.activeWorkHysteresis,
  };
  let currentTokens = totalTokens;
  for (const group of groups) {
    const ids: number[] = [];
    const messages = group.messages.map(toMessage);
    let remaining = group.tokens;
    for (const [i, message] of messages.entries()) {
      // A parallel Gemini response can contain several DSH tool results in a single slot.
      const seq = group.startIdx + 1 + i / messages.length;
      const last = i === messages.length - 1;
      const tokens = last ? Math.max(0, remaining) : Math.max(0, Math.min(remaining, estimateMessage(message)));
      remaining -= tokens;
      ids.push(seq);
      prices.set(message, tokens);
      owners.set(seq, group);
      events.set(seq, {
        type: message.role === "tool" ? "tool/result" : message.role + "/message",
        seq, data: { message }, message, tokens, before: i === 0 && group.complete, after: last,
      });
    }
    seqs.set(group.id, ids);
  }
  const invocationSeq = (groups.at(-1)?.endIdx ?? -1) + 2;
  if (id && !mirrored) {
    // The MCP invocation is in flight and has no result on the submitted surface yet.
    const message: Message = {
      role: "assistant", content: [{ type: "tool-call", id: outerCallId, name: outerToolName, arguments: "{}" }],
    };
    events.set(invocationSeq, {
      type: "assistant/message",
      seq: invocationSeq, data: { message }, message,
      tokens: 0, before: true, after: false,
    });
  }
  const snapshotDispatches: Array<Record<string, unknown>> = (exec?.priorDispatches ?? []).map((record, index) => {
    const subId = record.subCallId ?? record.callId ?? "";
    return {
      type: record.type === "tool/ptc-dispatch-start" ? "tool/ptc-dispatch-start" : "tool/ptc-dispatch",
      seq: invocationSeq + index + 1,
      data: {
        rootCallId: record.rootCallId ?? outerCallId,
        subCallId: subId,
        ...(record.callId !== undefined ? { callId: record.callId } : {}),
      },
    };
  });
  const nodes = [...events.keys()].sort((a, b) => a - b);
  const surface = { nodes, contentGeneration: 0 };
  const priceOf = (msg: Message | undefined, fallback: number) =>
    msg ? (prices.get(msg) ?? estimateMessage(msg)) : fallback;
  let lastPrune: { first: SerializedSurfaceGroup; last: SerializedSurfaceGroup; span: SerializedSurfaceGroup[]; msgFps: string[]; insertIndex: number } | undefined;
  const session = {
    id,
    seq: invocationSeq + snapshotDispatches.length + 1,
    surface,
    eventAt: (seq: number) => events.get(seq) ?? snapshotDispatches[seq - invocationSeq - 1],
    snapshotEvents: () => [...events.values(), ...snapshotDispatches],
    deriveEventMessage: (event: ViewerEvent) => event.message,
    append(
      type: string,
      data: Message | { shadowedRange: { start: number; end: number } },
      opts?: { surfaceOp?: "append" | { op: "replace"; startSeq: number; endSeq: number } },
    ) {
      const seq = this.seq++;
      if (type === "compaction/prune" && "shadowedRange" in data) {
        const { start, end } = data.shadowedRange;
        const first = owners.get(start)!;
        const last = owners.get(end)!;
        const span = groups.slice(groups.indexOf(first), groups.indexOf(last) + 1);
        const insertIndex = Math.max(0, nodes.findIndex(n => n === seqs.get(first.id)?.[0]));
        lastPrune = { first, last, span, msgFps: span.flatMap(g => g.msgFps), insertIndex };
        currentTokens = Math.max(0, currentTokens - span.reduce((sum, g) => sum + g.tokens, 0));
        const removedSeqs = new Set(span.flatMap(g => seqs.get(g.id) ?? []));
        for (let i = nodes.length - 1; i >= 0; i--) if (removedSeqs.has(nodes[i]!)) nodes.splice(i, 1);
      } else if (type === "user/message" && "content" in data) {
        const replaceOp = opts?.surfaceOp && typeof opts.surfaceOp === "object" ? opts.surfaceOp : undefined;
        const tokens = estimateMessage(data);
        prices.set(data, tokens);
        events.set(seq, {
          type: "user/message", seq, data: { message: data }, message: data,
          tokens, before: true, after: true,
        });
        if (replaceOp && lastPrune) {
          const { first, last, span, msgFps, insertIndex } = lastPrune;
          lastPrune = undefined;
          nodes.splice(Math.min(insertIndex, nodes.length), 0, seq);
          currentTokens += tokens;
          const deleted = data.source?.isDeleted === true;
          const removedTokens = span.reduce((sum, g) => sum + g.tokens, 0);
          const removedSummaryTokens = span
            .filter(g => g.kind === "summary")
            .reduce((sum, g) => sum + g.tokens, 0);
          const summaryCount = span.filter(g => g.kind === "summary").length;
          const lastUserAt = groups.findLastIndex(g => g.kind === "user");
          const pool = removedTokens === removedSummaryTokens
            ? "fold"
            : (groups.indexOf(first) > lastUserAt ? "active" : "done");
          plans.push({
            target: "fold:" + data.source!.compactionId,
            compactionId: data.source!.compactionId!,
            startId: first.id, endId: last.id,
            startMsgFp: first.startMsgFp, endMsgFp: last.endMsgFp, msgFps,
            checkpointText: data.content.map(b => b.type === "text" ? b.text : "").join("\n"),
            removedTokens, summaryTokens: tokens,
            ...(deleted ? { isDeleted: true } : {}),
            observation: {
              kind: deleted ? "delete" : summaryCount ? "fold" : "append",
              removedTokens, summaryTokens: tokens,
              removedSummaryTokens, removedSummaryCount: summaryCount,
              pool,
            },
          });
        } else {
          nodes.push(seq);
          surface.contentGeneration++;
          currentTokens += tokens;
        }
      }
      return { seq };
    },
  };
  const meter = {
    measure: () => ({
      totalTokens: currentTokens,
      nodes: nodes.map(seq => ({ seq, tokens: priceOf(events.get(seq)?.message, events.get(seq)?.tokens ?? 0) })),
    }),
    estimateMessage(msg: Message) {
      return priceOf(msg, estimateMessage(msg));
    },
  };
  const engine = {
    liveConfig,
    disposed: false,
    appendOnlyGuard: () => runtime.appendOnly || settings.appendOnlyReasoningGuard === "on",
    standDown: () => settings.standDown,
    ctx: { tokenMeter: meter, sessions: { flush: async () => {} }, logger: { warn: () => {} } },
    // `log()` records stage-fold/correction diagnostics here. Committed plans
    // are built directly from session.append() in this host adapter so that
    // `observation.kind` (fold/append/delete) survives the `kind` overwrite.
    recordDecision(_state: unknown, _event: Record<string, unknown>) {},
  };
  const pairing = {
    before: (_session: unknown, seq: number) => events.get(seq)?.before,
    after: (_session: unknown, seq: number) => events.get(seq)?.after,
    visibleTodoUpdates,
    protectedTodoIndex,
    createUserMessage(input: { content: Block[]; source?: Message["source"] }): Message {
      return { role: "user", content: input.content, source: input.source };
    },
    checkpoint(blocks: Block[], source: Message["source"]): Message {
      const heading: Block = { type: "text", text: SPINE_CHECKPOINT_PREAMBLE + "\n\n" + SPINE_EXTRACT_MARK };
      return { role: "user", source, content: [heading, ...blocks] };
    },
  };
  const state = runtime.state ?? { frozen: settings.frozen, preset };
  state.preset = preset;
  state.frozen = settings.frozen;
  state.enabled = settings.enabled;
  runtime.state = state;
  const controller = new PenroSessionController(engine, state as unknown as Record<string, unknown>, pairing);
  Object.assign(controller, {
    ...runtime.foldRejections, steps: runtime.steps,
    model: runtime.model, contextWindow: runtime.contextWindow, policy: runtime.policy,
    latest: runtime.latest, latestSurfaceGen: 0, lastOutputTokens: runtime.lastOutputTokens,
    pending: runtime.pending, lastRead: runtime.lastRead,
    requestGeneration: 0,
    sealedOuterIds: new Set(readSealedOuterIds(runtime)),
  });
  const agent = {
    session,
    options: { provider: state.provider, maxTokens: runtime.contextWindow - runtime.usableWindow },
  };
  // execute() never calls configure() (the request boundary usually does),
  // so settle policy preset/hysteresis from effective settings first.
  controller.configure(agent, {
    model: runtime.model, contextWindow: runtime.contextWindow,
    priceRates: runtime.rates, cacheWriteMultiplier: runtime.cacheWriteMultiplier,
  });
  runtime.policy = controller.policy;
  runtime.tier = controller.tier;
  const saved = runtime.grant;
  if (saved && saved.userGroupId === lastUser?.id && saved.window === runtime.contextWindow &&
      (!saved.userFp || saved.userFp === lastUser?.startMsgFp) && !settings.frozen &&
      settings.enabled !== false && !isBridgeRoute(runtime)) {
    const spans = new Map<string, string>();
    for (const [key, fps] of saved.spans) {
      const current = groups.find(g => g.id === key);
      if (current?.complete && current.msgFps.join(",") === fps) spans.set(key, seqs.get(key)!.join(","));
    }
    if (spans.size === saved.spans.length) controller.grant = {
      decision: saved.decision, retry: saved.retry, window: saved.window, notice: saved.notice,
      allowed: new Set(saved.allowed), spans, user: lastUser ? lastUser.startIdx + 1 : undefined,
      session: new WeakRef(session), retryStep: retryStep(saved, groups),
    };
  }
  return { agent, controller, plans, callId, lastUser };
}

export function generateStageFoldNotice(
  runtime: PenroRuntimeController,
  groups: SerializedSurfaceGroup[],
  settings: LiveCompactSettings,
  totalTokens: number
): string | undefined {
  const key = sha256Hex(JSON.stringify([
    runtime.state?.provider, runtime.model, runtime.contextWindow, runtime.usableWindow, settings.foldConservatism,
    settings.preset ?? "latest", settings.activeWorkHysteresis, settings.frozen === true,
    groups.map(g => [g.id, g.complete, g.msgFps]),
  ]));
  if (settings.standDown || settings.enabled === false || settings.frozen || !settings.stageFold ||
      runtime.appendOnly || settings.appendOnlyReasoningGuard === "on" || isBridgeRoute(runtime)) {
    runtime.grant = null;
    runtime.noticeFingerprint = undefined;
    return;
  }
  if (runtime.noticeFingerprint === key) return runtime.grant?.notice;
  const { controller, agent, lastUser } = openSession(runtime, groups, settings, totalTokens);
  const notice = controller.notice(agent, {
    model: runtime.model, contextWindow: runtime.contextWindow, priceRates: runtime.rates,
    cacheWriteMultiplier: runtime.cacheWriteMultiplier,
  })?.replace("Call live_compact_context alone", "Call " + AGY_CONTEXT_TOOL_NAME + " alone");
  const grant = controller.grant;
  runtime.noticeFingerprint = key;
  runtime.grant = grant && notice ? {
    window: grant.window, retry: grant.retry, decision: grant.decision, notice,
    userGroupId: lastUser?.id, userFp: lastUser?.startMsgFp, allowed: [...grant.allowed],
    spans: groups.filter(g => grant.spans.has(g.id)).map(g => [g.id, g.msgFps.join(",")]),
  } : null;
  return notice;
}

export async function findGroups(
  runtime: PenroRuntimeController,
  groups: SerializedSurfaceGroup[],
  settings: LiveCompactSettings,
  conversationId: string,
  queries: string[],
  exec?: ToolExecutionContext
): Promise<{
  matches: Array<{ id: string; tokens: number; cue: string }>;
  truncated?: boolean;
  hint?: string;
}> {
  throwIfExecutionAborted(exec);
  if (isToolCallSealed(runtime, exec)) throw Error(FOLD_SOLO_ERROR);
  const total = groups.reduce((sum, g) => sum + g.tokens, 0);
  const { controller, agent, callId } = openSession(runtime, groups, settings, total, conversationId, exec);
  const result = await controller.execute(
    { action: "find", queries },
    buildDshToolExec(agent, exec, callId)
  ) as {
    matches: Array<{ id: string; tokens: number; cue: string }>;
    truncated?: boolean;
    hint?: string;
  };
  throwIfExecutionAborted(exec);
  if (runtime.grant && controller.grant?.retryStep !== undefined) {
    runtime.grant.retryStepFp = groups.at(-1)?.startMsgFp;
    runtime.grant.retryAction = "find";
  }
  return result.truncated
    ? { matches: result.matches, truncated: true, hint: result.hint }
    : { matches: result.matches };
}

export async function executeFold(
  action: string,
  changes: unknown,
  runtime: PenroRuntimeController,
  groups: SerializedSurfaceGroup[],
  settings: LiveCompactSettings,
  conversationId: string,
  store: ISpineStore,
  exec?: ToolExecutionContext
) {
  throwIfExecutionAborted(exec);
  const verdict = classifyFoldExecution(exec, {
    parallelGrant: runtime.grant?.parallel,
    sealedIds: readSealedOuterIds(runtime),
  });
  if (!verdict.allowed) {
    if (verdict.reason === "grant-parallel" || verdict.reason === "sibling-calls") runtime.grant = null;
    throw foldLifecycleError(verdict.reason);
  }
  // A sibling result can already be present in the trailing group. Consuming
  // that bundled call's grant must not disable notices on a native route.
  const tail = groups.at(-1);
  const matched = tail?.messages[0]?.calls?.find(call => call.id === verdict.outerId);
  if (tail && matched && (tail.toolCallCount !== 1 || tail.messages.length !== 1 ||
      tail.messages[0]?.role !== "assistant" || (!verdict.nested &&
      ![AGY_CONTEXT_TOOL_NAME, "context", "live_compact_context", "call_mcp_tool", "CallMcpTool"].includes(matched.name)))) {
    runtime.grant = null;
    throw Error(FOLD_SOLO_ERROR);
  }
  if (groups.some(g => g.tool && !g.complete && g.messages.length <= g.toolCallCount && !(matched && g === tail))) {
    throw Error(FOLD_SOLO_ERROR);
  }
  const observed = runtime.grant?.observedCallId;
  if (verdict.nested && observed && observed !== verdict.outerId && !exec?.callId?.startsWith("agy-mcp-")) {
    throw Error(FOLD_SOLO_ERROR);
  }
  if (isBridgeRoute(runtime) || (!matched && observeMcpBridge(runtime, exec, action))) throw Error(FOLD_BRIDGE_ERROR);
  const total = groups.reduce((sum, g) => sum + g.tokens, 0);
  const opened = openSession(runtime, groups, settings, total, conversationId, exec, Boolean(matched));
  const { controller, agent, callId, plans } = opened;
  const { value, staged } = runWithFoldVaultScope({ store, conversationId }, () =>
    controller.execute({ action, changes }, buildDshToolExec(agent, exec, callId))
  );
  try {
    await value;
  } catch (error) {
    retainFoldRejections(runtime, controller);
    if (!controller.grant) runtime.grant = null;
    if (runtime.grant) {
      if (controller.grant?.retryStep !== undefined) {
        runtime.grant.retryStepFp = groups.at(-1)?.startMsgFp;
        runtime.grant.retryAction = action;
      } else {
        delete runtime.grant.retryStepFp;
        delete runtime.grant.retryAction;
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
    const pendingMessage = message as Message;
    const checkpointText = pendingMessage.content.map(b => b.type === "text" ? b.text : "").join("\n");
    if (!sourceGroup || !target.startsWith("fold:") || !checkpointText ||
        staged.length !== 1 || staged[0]?.refId !== target) throw Error("Invalid stage fold");
    retainFoldRejections(runtime, controller);
    if (!controller.grant) runtime.grant = null;
    const compactionId = target.slice("fold:".length);
    const summaryTokens = estimateMessage(pendingMessage);
    const correctionPlan: CorrectionDescriptor = {
      kind: "correction",
      append: true,
      sourceId: sourceGroup.id,
      target,
      compactionId,
      startId: sourceGroup.id, endId: sourceGroup.id,
      startMsgFp: sourceGroup.startMsgFp, endMsgFp: sourceGroup.endMsgFp, msgFps: sourceGroup.msgFps,
      checkpointText,
      removedTokens: 0,
      summaryTokens,
      observation: {
        kind: "append", removedTokens: 0, summaryTokens,
        removedSummaryTokens: 0, removedSummaryCount: 0, pool: "active",
      },
    };
    if (exec && verdict.nested) sealOuterCallId(runtime, verdict.outerId);
    return { plans: [], staged, correction: correctionPlan };
  }
  // Upstream commit() yields at session flush; never seal or hand plans to a
  // cancelled caller after that await boundary.
  throwIfExecutionAborted(exec);
  if (!plans.length || plans.length !== staged.length) throw Error("Invalid stage fold");
  retainFoldRejections(runtime, controller);
  if (exec && verdict.nested) sealOuterCallId(runtime, verdict.outerId);
  return { plans, staged, correction: undefined };
}
