import { createUserMessage, firstStepKind, orderFirstStep } from "dsh:planner";
import { firstStepFromHistory, observeNativeStep, observePrompt } from "../upstream/penro-history.js";
import { prefixInspector } from "../upstream/penro-subagents.js";
import { hasExplicitSubagentSignal } from "./fork-lineage.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import { isHostSystemEnvelopeOnly, normalizeContentForFingerprint } from "../economics/penro-fold.js";
import type { FirstStepPrefixCommit } from "../economics/penro-estimators.js";
import type { CheckpointState, GeminiContent, HookCommonInput, PreInvocationInput, StepReading, StopHookInput } from "../types.js";

export function isStablePrefix(message: GeminiContent): boolean {
  // A settings suffix can be ignored for identity but still belongs after
  // the task. Never move a mixed instruction/settings row as a unit.
  return isHostSystemEnvelopeOnly(message) &&
    message.parts[0]?.text?.trimStart().startsWith("<SYSTEM_MESSAGE>") === true &&
    normalizeContentForFingerprint(message) === message;
}

function baseline(hostFps: string[], content: { type: string; text?: string }[]) {
  return createUserMessage({
    id: hostFps.join(","), content,
    source: {
      kind: "agent-instructions", form: "instructions", baseline: true,
      baselineIdentity: hostFps.join(","),
      changes: hostFps.map((digest, index) => ({ action: "set", path: "contents/" + (index + 1), digest })),
    },
  });
}

// Gemini can split a single instruction baseline across consecutive rows.
// Give DSH its ordered changes and keep the original wire coordinates for replay.
export function firstStepCommit(
  rows: GeminiContent[], id: string, seeded: boolean,
  fingerprint: (message: GeminiContent) => string, signal?: AbortSignal,
): FirstStepPrefixCommit | null {
  const host = rows.slice(1);
  if (!host.length || !host.every(isHostSystemEnvelopeOnly)) return null;
  const dynamic = host.findIndex(row => !isStablePrefix(row));
  const stable = dynamic < 0 ? host : host.slice(0, dynamic);
  if (!stable.length) return null;
  const hostFps = stable.map(fingerprint);
  const userFp = fingerprint(rows[0]!);
  const task = createUserMessage({ id: userFp, source: { kind: "user" } });
  const instructions = baseline(hostFps, stable.flatMap(row => row.parts.map(part => ({ type: "text", text: part.text }))));
  const messages = [task, instructions];
  const session = {
    id, header: { isSeeded: seeded }, inheritedEventCount: 0, surface: { nodes: [] },
    requestHeader: () => undefined,
  };
  const state = { statsPrefix: { session: new WeakRef(session) } };
  const engine = {
    standDown: () => false,
    liveConfig: { firstStepPrefix: true },
    sessionState: new Map([[id, state]]),
  };
  const agent = { session, ctx: { compaction: engine } };
  const decision = orderFirstStep(engine, { agent, messages: [task], signal }, { kind: "enter", messages }, agent, session);
  return decision.messages[0] === instructions ? { userFp, hostCount: stable.length, hostFps } : null;
}

// Rebuild only the first-step event kinds and their measured usage. Neither
// prompts nor tool output belong in the session statistics or child catalog.
function firstEvents(instructions: boolean, usage?: object) {
  const messages = [
    ...(instructions ? [baseline(["prefix"], [{ type: "text", text: "prefix" }])] : []),
    createUserMessage({ id: "task", source: { kind: "user" } }),
  ];
  return [
    ...messages.map((data, seq) => ({ seq, type: "user/message", surfaceOp: "append", data })),
    { seq: messages.length, type: "assistant/message", surfaceOp: "append", data: { turn: 1, step: 1, usage } },
  ];
}

export function recordStepUsage(
  state: CheckpointState, usage: object | undefined, first: boolean | undefined, replacement?: number,
) {
  if (replacement !== undefined && state.nativeReplacement?.count !== replacement) return;
  if (state.afterCompact?.state === "pending") {
    const session = { seq: 0 };
    const statsPrefix = { session: new WeakRef(session), nativeNext: 0, end: 0, afterCompact: state.afterCompact };
    observeNativeStep({ statsPrefix }, session, { seq: 0, type: "assistant/message", surfaceOp: "append", data: { usage } });
    state.afterCompact = statsPrefix.afterCompact;
  } else if (first !== undefined && !state.firstStep && !state.nativeReplacement) {
    const events = firstEvents(first, usage);
    // firstStepFromHistory hides task-only usage from the child roll-up.
    // Capture DSH's validated first-step receipt for the owning session.
    if (!first) {
      const receipt = { classify: firstStepKind, kinds: [], next: 0, result: undefined as object | undefined };
      const stats = { statsPrefix: { end: 0, first: receipt } };
      for (const event of events) observePrompt(stats, event);
      state.firstStep = { state: "absent", ...receipt.result };
      return;
    }
    state.firstStep = firstStepFromHistory({
      header: { isSeeded: false }, inheritedEventCount: 0, seq: events.length,
    }, events, firstStepKind);
  }
}

type Catalog = NonNullable<CheckpointState["childAgents"]>;

function consistentParent(input: HookCommonInput, parent: string) {
  return [input.parentConversationId, input.parent_conversation_id, input._meta?.parentConversationId]
    .every(value => value === undefined || value === parent);
}

// Only an explicit subagent Hook with a direct parent can add a catalog
// entry. The root conversation alone cannot distinguish a nested agent.
export function registerSubagent(store: ISpineStore, id: string, input: PreInvocationInput, invocation: boolean) {
  if (!hasExplicitSubagentSignal({ ...input })) return;
  const parent = input.parentConversationId ?? input.parent_conversation_id ?? input._meta?.parentConversationId;
  if (typeof parent !== "string" || !parent || parent === id || !store.hasSession(parent) ||
      store.resolveCanonicalSessionId(parent) !== parent || store.getForkLineage(id)) return;
  if (!consistentParent(input, parent)) return;
  const owner = store.updateCheckpoint(id, state =>
    state.parentAgent ??= { id: parent, createdAt: Date.now(), seeded: input.isSeeded === true || input._meta?.isSeeded === true });
  if (owner.id !== parent) return;
  const startAnchor = store.getSessionState(parent).lastTurnAnchorFp;
  const invocationNum = invocation && Number.isSafeInteger(input.invocationNum) ? input.invocationNum : undefined;
  const initialNumSteps = invocation && Number.isSafeInteger(input.initialNumSteps) ? input.initialNumSteps : undefined;
  store.updateCheckpoint(parent, state => {
    const existing = state.childAgents?.find(child => child.id === id);
    if (existing) {
      if (!invocation || existing.createdAt !== owner.createdAt || !startAnchor) return;
      // The same parent turn can resume a child. A repeated delivery of an
      // earlier PreInvocation must not reopen an already completed run.
      const nextTurn = existing.settled?.anchor !== startAnchor;
      if (initialNumSteps !== undefined && existing.initialNumSteps !== undefined) {
        if (initialNumSteps < existing.initialNumSteps) return;
        if (initialNumSteps === existing.initialNumSteps && (invocationNum ?? 0) <= (existing.invocationNum ?? 0)) return;
      } else if (existing.settled && !nextTurn &&
          (invocationNum === undefined || invocationNum <= (existing.invocationNum ?? -1))) return;
      if (existing.settled || !existing.startAnchor) {
        existing.startAnchor = startAnchor;
        delete existing.settled;
      }
      existing.invocationNum = invocationNum;
      existing.initialNumSteps = initialNumSteps;
      return;
    }
    const children = new Map<string, Catalog[number]>();
    observePrompt({ statsPrefix: { children } }, { type: "subagent/catalog", data: {
      mode: "unknown", childId: id, name: input.subagentName ?? input._meta?.subagentName, childCreatedAt: owner.createdAt,
    } });
    const child = children.get(id);
    if (child) (state.childAgents ??= []).push({ ...child, startAnchor, invocationNum, initialNumSteps });
  });
}

export function settleSubagent(store: ISpineStore, id: string, input: StopHookInput) {
  // Stop attempts count continuations within a turn, separately from model invocations.
  const continuing = input.continuationActive ?? (input.executionNum ?? 0) > 0;
  if (input.fullyIdle !== true || continuing || input.conversationId?.trim() !== id) return;
  const owner = store.updateCheckpoint(id, state => state.parentAgent);
  if (!owner || !consistentParent(input, owner.id) || !store.hasSession(owner.id) ||
      store.resolveCanonicalSessionId(owner.id) !== owner.id || store.getForkLineage(id)) return;
  const anchor = store.getSessionState(owner.id).lastTurnAnchorFp;
  const reason = input.terminationReason;
  store.updateCheckpoint(owner.id, state => {
    const child = state.childAgents?.find(row => row.id === id && row.createdAt === owner.createdAt);
    if (child) child.settled ??= {
      anchor, reason: typeof reason === "string" && /^[\w-]{1,64}$/.test(reason) ? reason : undefined,
    };
  });
}

const inspect = prefixInspector(firstStepKind);
export async function childReadings(store: ISpineStore, parent: string, children: Catalog) {
  const sessions = {
    get(id: string) {
      if (store.resolveCanonicalSessionId(id) !== id || !store.hasSession(id)) return;
      const { owner, first } = store.updateCheckpoint(id, state => ({ owner: state.parentAgent, first: state.firstStep }));
      if (!owner || owner.id !== parent) return;
      const events = childEvents(first);
      return {
        header: { id, origin: "subagent", parentSession: owner.id, createdAt: owner.createdAt, isSeeded: owner.seeded },
        inheritedEventCount: 0, seq: events.length, snapshotEvents: () => events,
      };
    },
  };
  return inspect.children({ hostService: (name: string) => name === "sessions" ? sessions : undefined },
    parent, new Map(children.map(row => [row.id, row])));
}

function childEvents(first?: StepReading) {
  if (!first || first.state === "pending") return [];
  if (first.state !== "observed" && first.state !== "absent") return [{ seq: 0, type: "turn/end" }];
  const { cacheReadTokens, measuredPromptTokens } = first;
  const usage = cacheReadTokens != null && measuredPromptTokens != null
    ? { cacheReadTokens, inputTokens: measuredPromptTokens - cacheReadTokens } : undefined;
  return firstEvents(first.instructions === true, usage);
}
