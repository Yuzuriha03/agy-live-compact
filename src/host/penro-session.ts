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
  FOLD_SOLO_ERROR,
  foldLifecycleError,
  isToolCallSealed,
  isNestedToolExecution,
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
  source?: { kind: string; compactionId?: string; foldId?: string; backupName?: string };
}
interface ViewerEvent {
  data: { message: Message };
  type: string;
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
      backupName: m.hasBackup ? m.compactionId : undefined,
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

// DSH uses numeric event IDs and object identity. The wire format sends the
// entire history each time, so the durable grant stores content fingerprints.
function openSession(
  runtime: PenroRuntimeController,
  groups: SerializedSurfaceGroup[],
  settings: LiveCompactSettings,
  totalTokens: number,
  id?: string,
  exec?: ToolExecutionContext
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
  for (const group of groups) {
    const ids: number[] = [];
    const messages = group.messages.map(toMessage);
    let remaining = group.tokens;
    for (const [i, message] of messages.entries()) {
      // A parallel Gemini response can contain several DSH tool results in a single slot.
      const seq = group.startIdx + 1 + i / messages.length;
      const last = i === messages.length - 1;
      const tokens = last ? remaining : Math.min(remaining, estimateMessage(message));
      remaining -= tokens;
      ids.push(seq);
      prices.set(message, tokens);
      owners.set(seq, group);
      events.set(seq, {
        type: message.role === "tool" ? "tool/result" : message.role + "/message",
        data: { message }, message, tokens, before: i === 0 && group.complete, after: last,
      });
    }
    seqs.set(group.id, ids);
  }
  const invocationSeq = (groups.at(-1)?.endIdx ?? -1) + 2;
  if (id) {
    // The MCP invocation is in flight and has no result on the submitted surface yet.
    const message: Message = {
      role: "assistant", content: [{ type: "tool-call", id: outerCallId, name: outerToolName, arguments: "{}" }],
    };
    events.set(invocationSeq, {
      type: "assistant/message",
      data: { message }, message,
      tokens: 0, before: true, after: false,
    });
  }
  const snapshotDispatches = (exec?.priorDispatches ?? []).map((record, index) => ({
    type: record.type === "tool/ptc-dispatch-start" ? "tool/ptc-dispatch-start" : "tool/ptc-dispatch",
    seq: -(index + 1),
    data: {
      rootCallId: record.rootCallId ?? outerCallId,
      ...(record.subCallId !== undefined ? { subCallId: record.subCallId } : {}),
      ...(record.callId !== undefined ? { callId: record.callId } : {}),
    },
  }));
  const nodes = [...events.keys()];
  const session = {
    id,
    seq: nodes.at(-1) ?? 0,
    surface: { nodes, contentGeneration: 0 },
    eventAt: (seq: number) => events.get(seq),
    snapshotEvents: () => snapshotDispatches,
    deriveEventMessage: (event: ViewerEvent) => event.message,
    append(type: string, data: Message | { shadowedRange: { start: number; end: number } }) {
      if (type === "compaction/prune" && "shadowedRange" in data) {
        const { start, end } = data.shadowedRange;
        const first = owners.get(start)!;
        const last = owners.get(end)!;
        const span = groups.slice(groups.indexOf(first), groups.indexOf(last) + 1);
        ranges.push({ first, last, msgFps: span.flatMap(g => g.msgFps) });
      } else if (type === "user/message" && "content" in data) {
        checkpoints.push(data);
      }
      return { seq: ++this.seq };
    },
  };
  const ranges: Array<{ first: SerializedSurfaceGroup; last: SerializedSurfaceGroup; msgFps: string[] }> = [];
  const checkpoints: Message[] = [];
  const meter = {
    measure: () => ({ totalTokens, nodes: nodes.map(seq => ({ seq, tokens: events.get(seq)!.tokens })) }),
    estimateMessage(msg: Message) {
      return prices.get(msg) ?? estimateMessage(msg);
    },
  };
  const engine = {
    liveConfig: settings,
    appendOnlyGuard: () => runtime.appendOnly || settings.appendOnlyReasoningGuard === "on",
    standDown: () => settings.standDown,
    ctx: { tokenMeter: meter, sessions: { flush: async () => {} } },
    recordDecision(_state: unknown, event: CommittedFoldSpanPlan["observation"] & { target: string }) {
      if (!event.target) return;
      const i = plans.length;
      const { first, last, msgFps } = ranges[i]!;
      const message = checkpoints[i]!;
      const checkpointText = message.content.map(b => b.type === "text" ? b.text : "").join("\n");
      const { target, ...observation } = event;
      plans.push({
        target, compactionId: message.source!.compactionId!,
        startId: first.id, endId: last.id,
        startMsgFp: first.startMsgFp, endMsgFp: last.endMsgFp, msgFps,
        checkpointText, removedTokens: event.removedTokens, summaryTokens: event.summaryTokens,
        observation: { ...observation, kind: event.removedSummaryCount ? "fold" : "append" },
      });
    },
  };
  const pairing = {
    before: (_session: unknown, seq: number) => events.get(seq)?.before,
    after: (_session: unknown, seq: number) => events.get(seq)?.after,
    visibleTodoUpdates,
    protectedTodoIndex,
    checkpoint(blocks: Block[], source: Message["source"]): Message {
      const heading: Block = { type: "text", text: SPINE_CHECKPOINT_PREAMBLE + "\n\n" + SPINE_EXTRACT_MARK };
      return { role: "user", source, content: [heading, ...blocks] };
    },
  };
  const controller = new PenroSessionController(engine, {}, pairing);
  Object.assign(controller, {
    ...runtime.foldRejections, steps: runtime.steps,
    model: runtime.model, contextWindow: runtime.contextWindow, policy: runtime.policy,
    latest: runtime.latest, latestSurfaceGen: 0, lastOutputTokens: runtime.lastOutputTokens,
    requestGeneration: 0,
    sealedOuterIds: new Set(readSealedOuterIds(runtime)),
  });
  const saved = runtime.grant;
  if (saved && saved.userGroupId === lastUser?.id && saved.window === runtime.contextWindow &&
      (!saved.userFp || saved.userFp === lastUser?.startMsgFp)) {
    const spans = new Map<string, string>();
    for (const [key, fps] of saved.spans) {
      const current = groups.find(g => g.id === key);
      if (current?.complete && current.msgFps.join(",") === fps) spans.set(key, seqs.get(key)!.join(","));
    }
    if (spans.size === saved.spans.length) controller.grant = {
      decision: saved.decision, retry: saved.retry, window: saved.window, notice: saved.notice,
      allowed: new Set(saved.allowed), spans, user: lastUser && lastUser.startIdx + 1,
      session: new WeakRef(session), retryStep: retryStep(saved, groups),
    };
  }
  const agent = { session, options: { maxTokens: runtime.contextWindow - runtime.usableWindow } };
  return { agent, controller, plans, callId, lastUser };
}

export function generateStageFoldNotice(
  runtime: PenroRuntimeController,
  groups: SerializedSurfaceGroup[],
  settings: LiveCompactSettings,
  totalTokens: number
): string | undefined {
  const key = sha256Hex(JSON.stringify([
    runtime.model, runtime.contextWindow, runtime.usableWindow, settings.foldConservatism,
    groups.map(g => [g.id, g.complete, g.msgFps]),
  ]));
  if (settings.standDown || !settings.stageFold || runtime.appendOnly || settings.appendOnlyReasoningGuard === "on") {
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
) {
  throwIfExecutionAborted(exec);
  if (isToolCallSealed(runtime, exec)) throw Error(FOLD_SOLO_ERROR);
  const { controller, agent, callId } = openSession(runtime, groups, settings, 0, conversationId, exec);
  const result = await controller.execute(
    { action: "find", queries },
    buildDshToolExec(agent, exec, callId)
  ) as {
    matches: Array<{ id: string; tokens: number; cue: string }>;
  };
  throwIfExecutionAborted(exec);
  if (runtime.grant && controller.grant?.retryStep !== undefined) {
    runtime.grant.retryStepFp = groups.at(-1)?.startMsgFp;
    runtime.grant.retryAction = "find";
  }
  return result.matches;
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
  if (runtime.grant?.parallel || groups.some(g => g.tool && !g.complete && g.messages.length <= g.toolCallCount)) {
    throw Error(FOLD_SOLO_ERROR);
  }
  const verdict = classifyFoldExecution(exec, {
    parallelGrant: runtime.grant?.parallel,
    sealedIds: readSealedOuterIds(runtime),
  });
  if (exec && !verdict.allowed) throw foldLifecycleError(verdict.reason);
  const total = groups.reduce((sum, g) => sum + g.tokens, 0);
  const { controller, agent, callId, plans } = openSession(runtime, groups, settings, total, conversationId, exec);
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
  // Upstream commit() yields at session flush; never seal or hand plans to a
  // cancelled caller after that await boundary.
  throwIfExecutionAborted(exec);
  if (!plans.length || plans.length !== staged.length) throw Error("Invalid stage fold");
  retainFoldRejections(runtime, controller);
  if (exec && verdict.nested) sealOuterCallId(runtime, verdict.outerId);
  return { plans, staged };
}
