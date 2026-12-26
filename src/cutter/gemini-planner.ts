// Integrates verbatim upstream `src/upstream/plan.js` & `src/upstream/penro-policy.js`
// with Google Antigravity's Dual-Protocol (`Code Assist v1internal` + `Gemini API v1beta`) wire format.
import crypto from "node:crypto";
import { sha256Hex } from "./encoding.js";
import { resolveAndBindConversationKey } from "../host/conversation.js";
import { effectiveSessionSettings } from "../host/session-controls.js";
import { setFoldProvider } from "../host/tool-lifecycle.js";
import { measureHeader, surfaceTokens, usageAdjustment } from "../host/request-meter.js";
import {
  hydratePenroRuntime,
  observeAssistantSteps,
  observeNativeCompaction,
  observeNewUserTurn,
  rebasePenroSurface,
  serializePenroRuntime,
} from "../economics/penro-estimators.js";
import { validArchiveId } from "../upstream/penro-ids.js";
import {
  midTurnSkipReason as upstreamMidTurnSkipReason,
  selectNewestChunk as upstreamSelectNewestChunk,
  reserveStep,
  lowGainBatch,
  projectedDrain,
  roomToDefer,
  routePressureLimit,
  turnEndGainFloor,
  type DrainNote,
  MID_TURN_STEP_GAP,
  MID_TURN_WINDOW,
  MID_TURN_MAX_CUTS,
  MID_TURN_REWRITE_LIMIT,
  MID_TURN_MIN_GAIN,
  URGENT_TOKENS,
  MAX_TAIL,
  TODO_SPLIT,
} from "dsh:planner";
import { readSettings as readUpstreamSettings } from "../upstream/settings.js";
import { hasPruneMarker } from "../upstream/prune-marker.js";
import { flushDrainStats } from "../upstream/shadow.js";
import { observeBatch } from "../upstream/penro-economics.js";
import {
  buildSurfaceGroups,
  isCheckpointMessage,
  isHostSystemEnvelopeOnly,
  SPINE_CHECKPOINT_PREAMBLE,
  SPINE_EXTRACT_MARK,
} from "../economics/penro-fold.js";
import { captureThunderPrefix, compactSummaryHistory, detectNativeCompaction, prepareThunder } from "../host/thunder.js";
import { applyBridgeIngress } from "../host/bridge-ingress.js";
import { generateStageFoldNotice } from "../host/penro-session.js";
import { requestGuard, resolveRequestEngine } from "../host/route.js";
import { AGY_CONTEXT_TOOL_NAME } from "../economics/penro-ingress.js";
import { createGeminiDshSession, estimateContentTokens, formatGeminiToolResponseText as formatFunctionResponseBody } from "./gemini-surface-session.js";
import { getModelRateProfile } from "../economics/penro-rates.js";
import {
  logSpineCutJsonl,
  logSpineDecisionJsonl,
  logSpineMaintenanceJsonl,
} from "../storage/jsonl-logs.js";
import type { ISpineStore, SaveBlobInput } from "../storage/shadow-db.js";
import type {
  CommittedFoldSpanPlan,
  DualProtocolGeminiPayload,
  GeminiContent,
  GeminiPart,
  LiveCompactSettings,
  SpineCutRecord,
} from "../types.js";
import {
  checkpointPointers,
  collectJobs,
  insertCardUsageLine,
  isToolFailure,
  shadowSections,
  type BuiltCardResult,
} from "../upstream/plan.js";
import { inventoryContext } from "../upstream/penro-policy.js";

export const SPINE_CARD_MARK = SPINE_EXTRACT_MARK;

const MAX_ORDINARY_WINDOWS = 8;

interface TurnEndGuard {
  minGain: number;
  maxRewriteRatio: number;
  id: string;
  following?: DrainNote[];
}

export function computeCutSpanHash(span: GeminiContent[]): string {
  return sha256Hex(JSON.stringify(span.map((m) => ({ role: m.role, parts: m.parts }))));
}

const OFFICIAL_COMPACTION_RE = /^(?:# Resuming from a compaction(?:\r?\n|$)|<compacted-summary>|<CONTEXT_SUMMARY>)/;

/**
 * Direct call into upstream `index.js` `midTurnSkipReason` (extracted verbatim
 * via `dsh:planner`), keeping the `todoSplit` property compatibility alias.
 */
export function midTurnSkipReason(
  chunk: { tokens: number; prefix: number; todoSplit?: boolean },
  total: number,
  framed: number,
  spent: number
): string | null {
  return upstreamMidTurnSkipReason(
    { tokens: chunk.tokens, prefix: chunk.prefix, [TODO_SPLIT]: Boolean(chunk.todoSplit) },
    total,
    framed,
    spent
  );
}

export function fingerprintContent(msg: GeminiContent): string {
  return sha256Hex(JSON.stringify({ role: msg.role, parts: msg.parts })).slice(0, 24);
}

export { estimateContentTokens };

function cloneContents(contents: GeminiContent[]): GeminiContent[] {
  return contents.map((c) => ({
    ...c,
    parts: (c.parts ?? []).map((p) => {
      const copy: GeminiPart = { ...p };
      if (p.functionCall) {
        copy.functionCall = {
          ...p.functionCall,
          ...(p.functionCall.args ? { args: { ...p.functionCall.args } } : {}),
        };
      }
      if (p.functionResponse) {
        copy.functionResponse = {
          ...p.functionResponse,
          ...(p.functionResponse.response ? { response: { ...p.functionResponse.response } } : {}),
        };
      }
      return copy;
    }),
  }));
}

export function extractProtocolEnvelope(
  payload: DualProtocolGeminiPayload,
  urlPath = ""
): {
  isCodeAssistV1Internal: boolean;
  contents: GeminiContent[] | undefined;
  activeModel: string | undefined;
  maxOutputTokens: number | undefined;
} {
  if (payload.request && Array.isArray(payload.request.contents)) {
    const rawModel = typeof payload.model === "string" ? payload.model.replace(/^models\//, "") : undefined;
    const maxOut =
      typeof payload.request.generationConfig?.maxOutputTokens === "number"
        ? (payload.request.generationConfig.maxOutputTokens as number)
        : undefined;
    return {
      isCodeAssistV1Internal: true,
      contents: payload.request.contents,
      activeModel: rawModel,
      maxOutputTokens: maxOut,
    };
  }
  const urlMatch = urlPath.match(/\/models\/([^:/?]+)/);
  const rawModel =
    (typeof payload.model === "string" ? payload.model.replace(/^models\//, "") : undefined) ?? urlMatch?.[1];
  const maxOut =
    typeof payload.generationConfig?.maxOutputTokens === "number"
      ? (payload.generationConfig.maxOutputTokens as number)
      : undefined;
  return {
    isCodeAssistV1Internal: false,
    contents: Array.isArray(payload.contents) ? payload.contents : undefined,
    activeModel: rawModel,
    maxOutputTokens: maxOut,
  };
}

function replacePayloadContents(
  payload: DualProtocolGeminiPayload,
  isCodeAssistV1Internal: boolean,
  newContents: GeminiContent[]
): DualProtocolGeminiPayload {
  if (isCodeAssistV1Internal && payload.request) {
    return {
      ...payload,
      request: {
        ...payload.request,
        contents: newContents,
      },
    };
  }
  return {
    ...payload,
    contents: newContents,
  };
}

export { resolveAndBindConversationKey };

function hasFunctionCall(msg: GeminiContent): boolean {
  return (msg.parts ?? []).some((p) => Boolean(p.functionCall));
}

function hasFunctionResponse(msg: GeminiContent): boolean {
  return (msg.parts ?? []).some((p) => Boolean(p.functionResponse));
}

function isPluginInjectedNotice(msg: GeminiContent): boolean {
  if (msg.role !== "user" || hasFunctionResponse(msg)) return false;
  const raw = (msg.parts ?? [])
    .filter((p) => typeof p.text === "string")
    .map((p) => String(p.text))
    .join("\n")
    .trim();
  return raw.startsWith("<live_compact_notice>") && raw.endsWith("</live_compact_notice>");
}

function isRealUserPrompt(msg: GeminiContent): boolean {
  if (msg.role !== "user" || hasFunctionResponse(msg)) return false;
  if (isCheckpointMessage(msg).isCheckpoint) return false;
  if (isHostSystemEnvelopeOnly(msg) || isPluginInjectedNotice(msg)) return false;
  return msg.parts.some(p => typeof p.text !== "string" || p.text.trim().length > 0);
}

function isStablePrefix(msg: GeminiContent): boolean {
  return isHostSystemEnvelopeOnly(msg) && msg.parts[0]?.text?.trimStart().startsWith("<SYSTEM_MESSAGE>") === true;
}

function findOfficialCompactionInfo(contents: GeminiContent[]): { fp: string; index: number } | null {
  for (let i = contents.length - 1; i >= 0; i--) {
    const m = contents[i]!;
    if (m.role !== "user" || m.parts.length !== 1 || hasFunctionResponse(m)) continue;
    const text = m.parts[0]?.text;
    if (typeof text === "string" && OFFICIAL_COMPACTION_RE.test(text.trimStart())) {
      // An appended summary can have exactly the same text as an earlier one.
      // Track its position in the submitted history before replaying local cuts.
      return { fp: i + ":" + fingerprintContent(m), index: i };
    }
  }
  return null;
}

export function buildReplacementMessages(span: GeminiContent[], cardText: string): GeminiContent[] {
  // DSH replaces every selected span with one user-role spine-checkpoint node.
  void span;
  return [{ role: "user", parts: [{ text: cardText }] }];
}

/**
 * Formats a Gemini span into upstream `shadowSections` (`# spine-session <key>\n...`),
 * preserving `[assistant:reasoning]` blocks in the Shadow archive while keeping them out of `buildCard`.
 */
function buildUpstreamShadowBody(conversationKey: string, span: GeminiContent[]): string {
  const sections = span.map((msg) => {
    if (hasFunctionResponse(msg)) {
      const toolTexts = (msg.parts ?? [])
        .filter((p) => Boolean(p.functionResponse))
        .map((p) => formatFunctionResponseBody((p.functionResponse!.response ?? {}) as Record<string, unknown>));
      return shadowSections({
        role: "tool",
        content: toolTexts.map((text) => ({ type: "text", text })),
      });
    }
    const contentBlocks: Array<{ type: string; text: string }> = [];
    for (const p of msg.parts ?? []) {
      if (p.thought && typeof p.text === "string" && p.text) {
        contentBlocks.push({ type: "reasoning", text: p.text });
      } else if (typeof p.text === "string" && p.text) {
        contentBlocks.push({ type: "text", text: p.text });
      } else if (p.functionCall) {
        contentBlocks.push({
          type: "text",
          text: `[tool-call ${p.functionCall.name}${p.functionCall.id ? ` ${p.functionCall.id}` : ""}] ${JSON.stringify(p.functionCall.args ?? {})}`,
        });
      }
    }
    return shadowSections({
      role: msg.role === "model" ? "assistant" : "user",
      content: contentBlocks,
    });
  });
  return `# spine-session ${conversationKey}\n${sections.join("\n\n")}`;
}

function isSpineFoldToolName(name: string): boolean {
  return name === AGY_CONTEXT_TOOL_NAME || name === "live_compact_context" ||
    name === "context" || /^mcp_.+_spine_context$/.test(name);
}

// Commit replacements only after a matching solo tool response arrives.
function bindPendingStageFoldsInWorking(
  working: GeminiContent[],
  conversationKey: string,
  store: ISpineStore,
  settings: LiveCompactSettings,
  nowMs: number
): number {
  const { shadowDir } = settings;
  const unbound = store.listUnboundStageFolds(conversationKey);
  if (unbound.length === 0) return 0;

  let boundCount = 0;

  for (const pending of unbound) {
    let plans: CommittedFoldSpanPlan[] = [];
    try {
      plans = JSON.parse(pending.plansJson || "[]") as CommittedFoldSpanPlan[];
    } catch {
      plans = [];
    }

    // Locate the matching `fold` functionResponse on the surface
    const receiptCallId = plans[0]?.receiptCallId;
    let reply: GeminiPart["functionResponse"];
    let foldCallIdx = -1;
    let replyIdx = -1;
    for (let i = working.length - 1; i >= 1; i--) {
      const m = working[i]!;
      if (!hasFunctionResponse(m)) continue;
      const hit = m.parts.find((p) => {
        if (!p.functionResponse || !isSpineFoldToolName(p.functionResponse.name)) return false;
        if (receiptCallId && p.functionResponse.id === receiptCallId) return true;
        const raw = JSON.stringify(p.functionResponse.response ?? {});
        return raw.includes(pending.foldId) || plans.some((pl) => raw.includes(pl.target));
      });
      if (hit?.functionResponse) {
        reply = hit.functionResponse;
        replyIdx = i;
        let previous = i - 1;
        while (previous >= 0 && working[previous]!.parts.every(p => p.functionResponse)) previous--;
        if (working[previous]?.role === "model" && hasFunctionCall(working[previous]!)) foldCallIdx = previous;
        break;
      }
    }

    if (!reply || foldCallIdx < 0) {
      continue;
    }

    const body = reply.response ?? {};
    const raw = JSON.stringify(body);
    const failure = isToolFailure(formatFunctionResponseBody(body), Boolean(body.error || body.isError));
    // A host cancellation can arrive after the MCP archive committed. Retire
    // that plan without replacing history, even if the error quotes its ID.
    if (failure || (receiptCallId && receiptCallId !== reply.id) ||
        !plans.every(plan => raw.includes(plan.target))) {
      store.markStageFoldBound(pending.foldId);
      continue;
    }

    // Enforce upstream `soloCall`: `"Fold must be called alone"`
    const callPartsOnFoldTurn = (working[foldCallIdx]!.parts ?? []).filter((p) => Boolean(p.functionCall));
    const invocation = callPartsOnFoldTurn[0]?.functionCall;
    const action = invocation?.args?.action;
    if (callPartsOnFoldTurn.length !== 1 || !invocation || invocation.name !== reply.name ||
        (action !== undefined && action !== "fold" && action !== "replace") ||
        (invocation.id && reply.id && invocation.id !== reply.id)) {
      store.markStageFoldBound(pending.foldId);
      logSpineDecisionJsonl(shadowDir, {
        conversationKey,
        phase: "stage-fold",
        result: "skipped",
        reason: "fold-not-called-alone",
      });
      continue;
    }

    if (plans.length > 0) {
      const correction = plans.some(plan => plan.append);
      if (correction && (settings.preset !== "experimental" || plans.length !== 1 ||
          replyIdx !== working.length - 1 || foldCallIdx + 1 !== replyIdx ||
          working[replyIdx]!.parts.filter(p => p.functionResponse).length !== 1)) {
        store.markStageFoldBound(pending.foldId);
        continue;
      }
      // A v321 pending fold has no verifiable interior. Keep its archive
      // readable, and require a fresh grant before changing this surface.
      const fps = working.map(fingerprintContent);
      const located = plans.map(pl => {
        const span = pl.msgFps;
        const sIdx = span?.length ? fps.findIndex((fp, i) =>
          fp === span[0] && span.every((expected, k) => fps[i + k] === expected)
        ) : -1;
        return { pl, sIdx, eIdx: sIdx + (span?.length ?? 0) - 1 };
      }).sort((a, b) => b.sIdx - a.sIdx);

      if (located.some(({ sIdx, eIdx }, i) =>
        sIdx < 0 || eIdx >= (located[i - 1]?.sIdx ?? foldCallIdx) ||
        (correction && (sIdx !== eIdx || !isCheckpointMessage(working[sIdx]!).isCheckpoint)) ||
        working.slice(sIdx, eIdx + 1).some(isRealUserPrompt)
      )) {
        if (correction) store.markStageFoldBound(pending.foldId);
        logSpineDecisionJsonl(shadowDir, {
          conversationKey,
          phase: "stage-fold",
          result: "skipped",
          reason: "fold-range-fingerprint-mismatch",
        });
        continue;
      }
      const cutRecsToRecord: Array<SpineCutRecord> = [];
      const next = working.slice();

      for (const { pl, sIdx, eIdx } of located) {
        // Bind corrections to the whole range from the original summary to
        // the successful receipt so a rollback or edit invalidates replay.
        const end = correction ? replyIdx : eIdx;
        const span = working.slice(sIdx, end + 1);
        const replacement = buildReplacementMessages(span, pl.checkpointText);
        const beforeTok = correction ? 0 : span.reduce((s, m) => s + estimateContentTokens(m), 0);
        const afterTok = replacement.reduce((s, m) => s + estimateContentTokens(m), 0);
        const suffixTok = next.slice(end + 1).reduce((s, m) => s + estimateContentTokens(m), 0);
        const cutSpanHash = computeCutSpanHash(span);
        const cutId = `fold_${pl.compactionId}_${correction ? "append_" : ""}${cutSpanHash.slice(0, 8)}`;

        const cutRec: SpineCutRecord = {
          cutId,
          conversationKey,
          startMsgFp: pl.startMsgFp,
          endMsgFp: fps[end]!,
          cutSpanHash,
          cardText: pl.checkpointText,
          pointerOnly: false,
          savedTokens: Math.max(0, beforeTok - afterTok),
          rewriteTokens: afterTok + suffixTok,
          triggerType: "stage-fold",
          stepEndSeq: end,
          createdAt: nowMs,
        };
        // stage-fold cuts never participate in edge-only cut replay. Their archive is
        // already saved under fold:<target> by MCP, so record the cut ledger entry only
        // after all spans have been verified on the surface.
        if (correction) next.splice(end + 1, 0, ...replacement);
        else next.splice(sIdx, end - sIdx + 1, ...replacement);
        cutRecsToRecord.push(cutRec);
      }
      store.bindStageFold(pending.foldId, cutRecsToRecord);
      working.splice(0, working.length, ...next);
      for (const cutRec of cutRecsToRecord) {
        logSpineCutJsonl(shadowDir, {
          cutId: cutRec.cutId,
          conversationKey,
          trigger: "stage-fold",
          stepEndSeq: cutRec.stepEndSeq,
          pointerOnly: false,
          saved: cutRec.savedTokens,
          rewrite: cutRec.rewriteTokens,
        });
        boundCount++;
      }
    }
  }

  return boundCount;
}

function attachEphemeralNoticeToTail(working: GeminiContent[], rawNoticeXml: string): GeminiContent[] {
  if (working.length === 0 || !rawNoticeXml.trim()) return working;
  const out = cloneContents(working);
  const last = out[out.length - 1]!;
  const wrapped = rawNoticeXml.trim().startsWith("<live_compact_notice>")
    ? `\n\n${rawNoticeXml.trim()}`
    : `\n\n<live_compact_notice>\n${rawNoticeXml.trim()}\n</live_compact_notice>`;

  for (let idx = last.parts.length - 1; idx >= 0; idx--) {
    const p = last.parts[idx]!;
    if (p.functionResponse && p.functionResponse.response) {
      const resp = { ...p.functionResponse.response };
      if (typeof resp.output === "string") {
        resp.output = resp.output + wrapped;
      } else if (typeof resp.result === "string") {
        resp.result = resp.result + wrapped;
      } else if (typeof resp.content === "string") {
        resp.content = resp.content + wrapped;
      } else {
        resp._live_compact_notice = wrapped.trim();
      }
      p.functionResponse = { ...p.functionResponse, response: resp };
      return out;
    }
  }

  for (let idx = last.parts.length - 1; idx >= 0; idx--) {
    const p = last.parts[idx]!;
    if (typeof p.text === "string" && !p.thought) {
      p.text = p.text + wrapped;
      return out;
    }
  }

  last.parts.push({ text: wrapped.trim() });
  return out;
}

interface EvaluatedGeminiChunk {
  startIdx: number;
  endIdx: number;
  tokens: number;
  after: number;
  keptTokens: number;
  prefix: number;
  card: BuiltCardResult;
  tempCutId: string;
  framedText: string;
  replacementMsgs: GeminiContent[];
  framedTokens: number;
  pointerOnly: boolean;
  todoSplit?: boolean;
  toolNames: string[];
  hasError: boolean;
  toolMessages: Array<{ toolCallId: string; missingRaw: boolean; content: Array<{ type: "text"; text: string }> }>;
}

/**
 * Exact adaptation of upstream `index.js` `selectNewestChunk` (`lines 1310–1976`),
 * calling `src/upstream/plan.js` (`selectCutIndexes`, `cutLongReadRound`, `keptToolRounds`,
 * `finishedToolRounds`, `roundHasLongRead`, `reservedCutEnd`, `pointerSpanAllowed`,
 * `pointerOnlyText`, `buildCard`, `insertCardUsageLine`, `checkpointPointers`) directly!
 */
function selectNewestGeminiChunk(
  working: GeminiContent[],
  settings: LiveCompactSettings,
  options: {
    midTurn: boolean;
    drain: boolean;
    totalTokens: number;
    contextWindow: number;
    hasRaw: (callId: string) => boolean;
    turnEnd?: TurnEndGuard;
    diagnostics?: { subReason?: string };
  }
): EvaluatedGeminiChunk | null {
  if (working.length === 0) {
    if (options.diagnostics) options.diagnostics.subReason = "invalid-surface";
    return null;
  }
  const key = "session";
  const projection = createGeminiDshSession(working, key);
  const selected = upstreamSelectNewestChunk(
    projection.session,
    { ...projection.measurement, totalTokens: options.totalTokens },
    key,
    {
      settings: readSettingsForPlanner(settings),
      midTurn: options.midTurn,
      engine: settings.engine,
      totalTokens: options.totalTokens,
      drain: options.drain,
      calls: projection.calls,
      jobs: collectJobs(projection.events),
      diagnostics: options.diagnostics ?? {},
      estimateMessage: projection.estimateMessage,
      turnEnd: options.turnEnd,
    }
  );
  if (!selected) return null;

  const startIdx = projection.workingIndexOfSeq(selected.start);
  const endIdx = projection.workingIndexOfSeq(selected.end);
  if (startIdx < 0 || endIdx < startIdx || endIdx >= working.length) {
    if (options.diagnostics) options.diagnostics.subReason = "invalid-surface";
    return null;
  }
  const spanSlice = working.slice(startIdx, endIdx + 1);
  const toolNames = new Set<string>();
  const toolMessages: EvaluatedGeminiChunk["toolMessages"] = [];
  let hasError = false;
  for (let idx = startIdx; idx <= endIdx; idx++) {
    const m = working[idx]!;
    for (const p of m.parts ?? []) {
      if (p.functionCall) toolNames.add(p.functionCall.name);
      if (p.functionResponse) {
        const text = formatFunctionResponseBody((p.functionResponse.response ?? {}) as Record<string, unknown>);
        const failed = isToolFailure(text, Boolean((p.functionResponse.response as Record<string, unknown> | undefined)?.isError));
        if (failed) hasError = true;
        toolNames.add(p.functionResponse.name);
        const callId = p.functionResponse.id || p.functionResponse.name || ("seq_" + (idx + 1));
        if (!toolMessages.some((tm) => tm.toolCallId === callId)) {
          const missingRaw = hasPruneMarker(text) && !options.hasRaw(callId);
          toolMessages.push({ toolCallId: callId, missingRaw, content: [{ type: "text", text }] });
        }
      }
    }
  }

  const tempCutId = options.turnEnd?.id ?? crypto.randomUUID().slice(0, 12);
  const missing = toolMessages.filter(message => message.missingRaw);
  const pointersBlock = [
    checkpointPointers(tempCutId, toolMessages).text,
    ...missing.map(message => `无完整备份 [${message.toolCallId}]`),
  ].join("\n");
  const assemble = (b: string) => SPINE_CHECKPOINT_PREAMBLE + "\n\n" + SPINE_EXTRACT_MARK + "\n" +
    (b.startsWith(SPINE_EXTRACT_MARK + "\n") ? b.slice(SPINE_EXTRACT_MARK.length + 1) : b) + "\n" + pointersBlock;
  let bodyText = selected.card.text;
  let framedText = assemble(bodyText);
  let replacementMsgs = buildReplacementMessages(spanSlice, framedText);
  let framedTokens = replacementMsgs.reduce((sum, m) => sum + estimateContentTokens(m), 0);

  if (settings.cardUsage && !selected.pointerOnly && options.contextWindow > 0) {
    const usedTokens = Math.max(0, options.totalTokens - selected.tokens + framedTokens);
    const withUsage = insertCardUsageLine(bodyText, { usedTokens, contextWindow: options.contextWindow });
    if (withUsage !== bodyText) {
      const candFramed = assemble(withUsage);
      const candMsgs = buildReplacementMessages(spanSlice, candFramed);
      const candTok = candMsgs.reduce((sum, m) => sum + estimateContentTokens(m), 0);
      if (candTok < selected.tokens) {
        framedText = candFramed;
        replacementMsgs = candMsgs;
        framedTokens = candTok;
      }
    }
  }

  return {
    startIdx,
    endIdx,
    tokens: selected.tokens,
    after: selected.after,
    keptTokens: selected.keptTokens,
    prefix: selected.prefix,
    card: selected.card,
    tempCutId,
    framedText,
    replacementMsgs,
    framedTokens,
    pointerOnly: Boolean(selected.pointerOnly),
    todoSplit: Boolean((selected as unknown as Record<string | symbol, unknown>)[TODO_SPLIT]),
    toolNames: [...toolNames],
    hasError,
    toolMessages,
  };
}

function readSettingsForPlanner(settings: LiveCompactSettings): ReturnType<typeof readUpstreamSettings> {
  return readUpstreamSettings(
    {
      minTokens: settings.minTokens,
      keepRounds: settings.keepRounds,
      keepRoundTokens: settings.keepRoundTokens,
      pointerTokens: settings.pointerTokens,
      chunkMin: settings.chunkMinTokens,
      turnEndMinGain: settings.turnEndMinGain,
      chunkMax: settings.chunkMaxTokens,
      bigGate: settings.stopCutCeiling,
      cooldownMs: settings.cooldownMs,
    },
    {}
  );
}

export interface LocalCutOutcome {
  payload: DualProtocolGeminiPayload;
  requestFingerprint?: string;
  checkpointId?: string;
  conversationKey: string;
  activeModel: string;
  replayedCuts: number;
  newCuts: number;
  stageFoldsBound: number;
  stageFoldNoticeAttached: boolean;
  beforeTokens: number;
  afterTokens: number;
  thunderMode?: "attach" | "send-less" | "passthrough";
  retrySummary?: () => LocalCutOutcome;
  skipReason?: string;
}

export function applyGeminiLocalCuts(
  payload: DualProtocolGeminiPayload,
  settings: LiveCompactSettings,
  store: ISpineStore,
  urlPath = "",
  nowMs = Date.now(),
  onGatewayLease?: (session: string, until: number) => void,
  leaseOwner?: { pid: number; instance: string },
): LocalCutOutcome {
  const env = extractProtocolEnvelope(payload, urlPath);
  const origContents = env.contents;
  const activeModel = env.activeModel || settings.activeModel;
  const modelRates = getModelRateProfile(activeModel);
  const contextWindow = settings.contextWindow || modelRates.defaultContextWindow;

  if (!Array.isArray(origContents) || origContents.length === 0) {
    return {
      payload,
      conversationKey: "session-empty",
      activeModel,
      replayedCuts: 0,
      newCuts: 0,
      stageFoldsBound: 0,
      stageFoldNoticeAttached: false,
      beforeTokens: 0,
      afterTokens: 0,
      skipReason: "empty-contents",
    };
  }

  const { header, tokens: headerTokens } = measureHeader(payload, activeModel);
  if (settings.standDown) {
    const tok = headerTokens + surfaceTokens(origContents);
    logSpineDecisionJsonl(settings.shadowDir, {
      conversationKey: "stand-down", phase: "cut-skip", result: "skipped",
      reason: "stand-down", tokensBefore: tok,
    });
    return {
      payload,
      conversationKey: "stand-down",
      activeModel,
      replayedCuts: 0,
      newCuts: 0,
      stageFoldsBound: 0,
      stageFoldNoticeAttached: false,
      beforeTokens: tok,
      afterTokens: tok,
      skipReason: "stand-down",
    };
  }

  const conversationKey = resolveAndBindConversationKey(payload, origContents, store);
  settings = effectiveSessionSettings(settings, conversationKey);
  if (settings.enabled === false || settings.frozen) {
    const reason = settings.enabled === false ? "session-disabled" : "frozen";
    const tokens = headerTokens + surfaceTokens(origContents);
    logSpineDecisionJsonl(settings.shadowDir, {
      conversationKey, phase: "cut-skip", trigger: hasFunctionResponse(origContents.at(-1)!) ? "mid-turn" : "turn-end",
      result: "skipped", reason, tokensBefore: tokens,
    });
    return {
      payload, conversationKey, activeModel, replayedCuts: 0, newCuts: 0, stageFoldsBound: 0,
      stageFoldNoticeAttached: false, beforeTokens: tokens, afterTokens: tokens, skipReason: reason,
    };
  }
  if (conversationKey === "session-empty") {
    const tok = headerTokens + surfaceTokens(origContents);
    return {
      payload,
      conversationKey,
      activeModel,
      replayedCuts: 0,
      newCuts: 0,
      stageFoldsBound: 0,
      stageFoldNoticeAttached: false,
      beforeTokens: tok,
      afterTokens: tok,
      skipReason: "session-empty",
    };
  }
  const sess = store.touchGatewayLease(conversationKey, 600_000, settings.mode, leaseOwner);
  onGatewayLease?.(sess.conversationId, sess.gatewayActiveUntil);

  // Hydrate upstream `PolicyController` + `SessionEstimators` upfront so persistent `firstStepPrefixCommit`
  // and `observedModelFps` are available immediately.
  const penro = hydratePenroRuntime(
    settings,
    activeModel,
    contextWindow,
    env.maxOutputTokens,
    sess.penroStateJson
  );

  // A native summary is an auxiliary model call. Do not count it as a turn,
  // arm a fold grant, or let its usage supersede ordinary generation usage.
  const detection = detectNativeCompaction(payload);
  if (detection.kind === "native-compaction" || payload.requestType === "checkpoint") {
    const beforeTokens = headerTokens + surfaceTokens(origContents);
    const outcome: LocalCutOutcome = {
      payload, conversationKey, activeModel, beforeTokens, afterTokens: beforeTokens,
      replayedCuts: 0, newCuts: 0, stageFoldsBound: 0, stageFoldNoticeAttached: false,
      thunderMode: "passthrough", skipReason: "native-summary",
      requestFingerprint: penro.wireFingerprint,
      checkpointId: payload.requestType === "checkpoint" && typeof payload.requestId === "string"
        ? sha256Hex(payload.requestId) : undefined,
    };
    if (detection.kind !== "native-compaction") return { ...outcome, skipReason: "native-summary-unsupported" };
    const summary = prepareThunder(payload, { detection, prefix: penro.meteredRequest?.thunderPrefix });
    const historyTokens = surfaceTokens(detection.history);
    const preSlim = historyTokens > Math.floor(contextWindow * (settings.summaryTriggerRatio ?? 0.82));
    if (summary.mode === "passthrough" && !preSlim && historyTokens <= 64_000) return outcome;

    // Both paths require a verified, immutable original before substituting a card.
    const rawText = "# spine-session " + conversationKey + "\n" + JSON.stringify(detection.history);
    const backup = store.saveBlob({
      conversationId: conversationKey,
      refId: "cut:official_" + sha256Hex(rawText).slice(0, 24),
      kind: "cut", toolName: "native-compaction", rawText,
    });
    if (!backup.ok) return { ...outcome, skipReason: "native-summary-backup-failed" };
    if (summary.mode === "passthrough") {
      const slim = (): LocalCutOutcome => {
        // An explicit overflow can reveal a lower effective limit than the
        // catalog window. Keep the single retry below the rejected input.
        const limit = preSlim ? contextWindow : Math.min(contextWindow, historyTokens);
        // Keep whole recent turns within the original half-window budget.
        // A late tool receipt may cross a user interruption.
        const retain = Math.min(Math.floor(limit / 4),
          settings.retainRatio ? Math.floor(limit * settings.retainRatio) : settings.retainTokens);
        let keepFrom = detection.history.length;
        let suffixTokens = 0;
        for (let i = detection.history.length - 1; i > 0; i--) {
          const message = detection.history[i]!;
          suffixTokens += estimateContentTokens(message);
          if (suffixTokens > retain) break;
          if (isRealUserPrompt(message)) keepFrom = i;
        }
        if (keepFrom < detection.history.length) {
          const view = createGeminiDshSession(detection.history, conversationKey);
          const boundary = view.events.find(event => event.workingIndex === keepFrom);
          if (!boundary || view.session._indexEventBeforeUnbalanced(boundary.seq)) keepFrom = detection.history.length;
        }
        const kept = detection.history.slice(keepFrom);
        const history = compactSummaryHistory(detection.history.slice(0, keepFrom), limit - 2 * surfaceTokens(kept));
        const contents = [history, ...kept, ...detection.tail];
        const afterTokens = headerTokens + surfaceTokens(contents);
        if (afterTokens >= beforeTokens) return outcome;
        return {
          ...outcome, afterTokens, skipReason: "native-summary-pre-slim",
          payload: replacePayloadContents(payload, env.isCodeAssistV1Internal, contents),
        };
      };
      return preSlim ? slim() : { ...outcome, retrySummary: slim };
    }
    const sent = extractProtocolEnvelope(summary.payload).contents!;
    return {
      ...outcome, payload: summary.payload, thunderMode: summary.mode,
      afterTokens: headerTokens + surfaceTokens(sent),
    };
  }

  const guard = requestGuard(origContents, settings, activeModel, payload, conversationKey);
  penro.appendOnly = Boolean(guard);
  if (guard) penro.grant = null;
  const suppliedProvider = payload.provider ?? payload.request?.provider;
  const provider = typeof suppliedProvider === "string" ? suppliedProvider :
    env.isCodeAssistV1Internal ? "antigravity" : "gemini";
  // A hook projection has no HTTP route. Keep its grant on the AGY route
  // when the same conversation arrives inside a Code Assist envelope.
  setFoldProvider(penro, suppliedProvider ?? (urlPath ? provider : undefined));
  const route = resolveRequestEngine(settings, env.isCodeAssistV1Internal, provider, penro.observedCache);
  const config = { provider, model: env.activeModel, maxTokens: env.maxOutputTokens, contextWindow };
  const session = { requestHeader: () => ({ config }), requestContext: () => config };
  settings = { ...settings, engine: route.engine };
  let working = cloneContents(origContents);
  // PreInvocation can observe the first user line before the first model call.
  const isFirstObservedStep = !penro.wireFingerprint && !sess.lastTurnAnchorFp && penro.steps === 0;
  // Upstream v1.2.2 opt-in `firstStepPrefix` (`SPINE_FIRST_STEP_PREFIX=1`, default `false`):
  // Commits `[userTask, hostContext...]` -> `[hostContext..., userTask]` ONLY on a brand-new 1st-step conversation,
  // and replays that committed prefix on subsequent stateless HTTP turns so the KV cache prefix never reverts!
  if (
    !guard && settings.firstStepPrefix &&
    isFirstObservedStep &&
    working.length >= 2 &&
    working.length <= 5 &&
    isRealUserPrompt(working[0]!) &&
    working.slice(1).every(isHostSystemEnvelopeOnly) &&
    isStablePrefix(working[1]!)
  ) {
    // Only the stable leading block can move. Time snapshots and ephemeral
    // instructions stay after the task, in their original order.
    const firstDynamic = working.slice(1).findIndex(m => !isStablePrefix(m));
    const hostCount = firstDynamic < 0 ? working.length - 1 : firstDynamic;
    penro.firstStepPrefixCommit = {
      userFp: fingerprintContent(working[0]!),
      hostCount,
      hostFps: working.slice(1, 1 + hostCount).map(fingerprintContent),
    };
  }
  if (!guard && penro.firstStepPrefixCommit) {
    const { userFp, hostCount, hostFps } = penro.firstStepPrefixCommit;
    if (
      hostCount > 0 &&
      working.length >= 1 + hostCount &&
      fingerprintContent(working[0]!) === userFp &&
      working.slice(1, 1 + hostCount).every((m, i) =>
        isStablePrefix(m) && (!hostFps || hostFps[i] === fingerprintContent(m))
      )
    ) {
      working = [...working.slice(1, 1 + hostCount), working[0]!, ...working.slice(1 + hostCount)];
    }
  }

  // Upstream `cooldown.js` Official Compaction Identity & Baseline Check
  const official = findOfficialCompactionInfo(origContents);
  // A distinct, successful checkpoint request can produce the exact same
  // text at the exact same position. Consume that confirmation just once.
  const confirmed = penro.checkpoint?.pending === true;
  if (official && (confirmed || official.fp !== sess.lastSeenOfficialCompactionFp)) {
    if (penro.checkpoint) penro.checkpoint.pending = false;
    let realUsersAfterOfficial = 0;
    for (let k = official.index + 1; k < origContents.length; k++) {
      if (isRealUserPrompt(origContents[k]!)) realUsersAfterOfficial++;
    }
    const isOldRestoredBaseline = isFirstObservedStep && realUsersAfterOfficial >= 2 &&
      !origContents[official.index]!.parts[0]?.text?.trimStart().startsWith("<CONTEXT_SUMMARY>");
    const legacyBaseline = sess.lastSeenOfficialCompactionFp === fingerprintContent(origContents[official.index]!);
    sess.lastSeenOfficialCompactionFp = official.fp;
    if (confirmed || (!isOldRestoredBaseline && !legacyBaseline)) {
      sess.skipNextCutForOfficialCompaction = true;
      sess.lastOfficialCompactionMs = nowMs;
      observeNativeCompaction(penro);
      sess.prevMeasuredTokens = 0;
    }
  }

  const fingerprints = working.map(fingerprintContent);
  const prefix = sha256Hex(fingerprints.join(","));
  const wireFingerprint = sha256Hex(header + prefix);
  const baseTokens = headerTokens + usageAdjustment(penro, header, fingerprints, working);
  const beforeTokens = baseTokens + surfaceTokens(working);
  const telemetry = penro.state ??= {};
  telemetry.peakTokens = Math.max(telemetry.peakTokens ?? 0, beforeTokens);
  if (penro.wireFingerprint !== wireFingerprint) sess.stepCountEst += 1;
  penro.wireFingerprint = wireFingerprint;
  // Detect new genuine user turn -> resets 48-step mid-turn budget & notifies `PolicyController.onUserTurn()`
  let lastRealUserIdx = -1;
  for (let i = working.length - 1; i >= 0; i--) {
    if (isRealUserPrompt(working[i]!)) {
      lastRealUserIdx = i;
      break;
    }
  }
  if (lastRealUserIdx !== -1) {
    const realUserFp = lastRealUserIdx + ":" + fingerprints[lastRealUserIdx];
    if (realUserFp !== sess.lastTurnAnchorFp) {
      sess.lastTurnAnchorFp = realUserFp;
      sess.rollingWindowStartStep = sess.stepCountEst;
      sess.rollingCutCount = 0;
      sess.rollingRewriteTokens = 0;
      observeNewUserTurn(penro);
    }
  }

  // Two distinct steps may have the same text. Compare ordered positions,
  // not set membership, so an HTTP resend cannot count the prefix again.
  observeAssistantSteps(penro, working, fingerprints, settings.shadowDir);

  // Register new offloads after the turn change expires earlier requests.
  const pressureLimit = guard ? routePressureLimit({ session }, settings, config) : 0;
  applyBridgeIngress(working, sess, settings, store, penro, { baseTokens, pressureLimit });

  // Step 1: Replay committed cuts ONLY when the entire original span matches
  // `cutSpanHash`. Matching merely the first and last message fingerprints
  // would swallow new user messages or edits inserted inside a cut interval.
  const priorCuts = guard ? [] : store.listCuts(conversationKey).filter(cut =>
    cut.triggerType === "stage-fold" ? settings.stageFold : settings.localCut
  );
  let replayedCuts = 0;

  for (const cut of priorCuts) {
    if (!cut.cutSpanHash) continue;
    const fps = working.map(fingerprintContent);
    let endIdx = -1;
    let startIdx = -1;
    for (let i = 0; i < fps.length; i++) {
      if (fps[i] !== cut.startMsgFp) continue;
      for (let j = i; j < fps.length; j++) {
        if (fps[j] !== cut.endMsgFp) continue;
        if (computeCutSpanHash(working.slice(i, j + 1)) !== cut.cutSpanHash) continue;
        startIdx = i;
        endIdx = j;
        break;
      }
      if (endIdx !== -1) break;
    }
    if (startIdx === -1 || endIdx === -1) continue;
    const targetSpan = working.slice(startIdx, endIdx + 1);
    const replacement = buildReplacementMessages(targetSpan, cut.cardText);
    if (cut.triggerType === "stage-fold" && cut.cutId.includes("_append_")) {
      // A prior wire projection may carry an ephemeral notice on the
      // correction itself. Its durable fold identity still matches.
      const following = working[endIdx + 1];
      const original = isCheckpointMessage(replacement[0]!);
      if (!following || !original.foldId || isCheckpointMessage(following).foldId !== original.foldId) {
        working.splice(endIdx + 1, 0, ...replacement);
      }
    } else {
      working.splice(startIdx, endIdx - startIdx + 1, ...replacement);
    }
    replayedCuts++;
  }

  // Step 2: Bind any newly committed `mcp_agy-live-compact_spine_context` `fold` / `replace` plans
  const preFoldBindTokens = working.reduce((s, m) => s + estimateContentTokens(m), 0);
  const stageFoldsBound = !guard && settings.stageFold
    ? bindPendingStageFoldsInWorking(working, conversationKey, store, settings, nowMs)
    : 0;
  if (stageFoldsBound > 0) {
    const postFoldBindTokens = working.reduce((s, m) => s + estimateContentTokens(m), 0);
    rebasePenroSurface(penro, postFoldBindTokens - preFoldBindTokens);
  }

  let currentTokens = baseTokens + surfaceTokens(working);
  // Exact upstream `index.js` lines 3505-3508 `turnBase` semantics:
  // `prevMeasuredTokens` (`turnBase`) settles ONLY on non-mid-turn boundaries (never overwritten mid-turn!).
  // When `prevMeasuredTokens === 0` on a newly observed multi-turn payload, infer `turnBase` from the prefix
  // through the start of the completed turn so whole-turn growth is measured accurately.
  const inferredTurnBase = (() => {
    if (sess.prevMeasuredTokens > 0) return sess.prevMeasuredTokens;
    const realUserIndices = [];
    for (let idx = 0; idx < working.length; idx++) {
      if (isRealUserPrompt(working[idx]!)) realUserIndices.push(idx);
    }
    if (realUserIndices.length >= 2) {
      const prevTurnUserIdx = realUserIndices[realUserIndices.length - 2]!;
      return baseTokens + surfaceTokens(working.slice(0, prevTurnUserIdx + 1));
    }
    return currentTokens;
  })();
  const observedDeltaTokens = Math.max(0, currentTokens - inferredTurnBase);

  if (stageFoldsBound > 0) {
    sess.lastFoldTokensEst = currentTokens;
  }

  sess.totalTokensEst = currentTokens;

  const cutNotes: Array<DrainNote & { afterPrefix: number; prefix: number; tokens: number; total: number }> = [];
  const finalizeAndMaybeAttachFoldNotice = (
    newCuts: number,
    skipReason?: string
  ): LocalCutOutcome => {
    const afterCutTokens = baseTokens + surfaceTokens(working);
    sess.totalTokensEst = afterCutTokens;
    const trailingIsMidTurn = working.length > 0 && hasFunctionResponse(working[working.length - 1]!);
    if (cutNotes.length) {
      const trigger = trailingIsMidTurn ? "mid-turn" : "turn-end";
      try {
        flushDrainStats(settings.shadowDir, cutNotes, {
          sid: conversationKey, trigger, drain: cutNotes.length > 1, stepEndSeq: sess.stepCountEst,
        });
        if (process.env.SPINE_OBSERVE_CUTS === "1") {
          observeBatch(penro.cutUsage ??= {}, {
            shadowDir: settings.shadowDir, surface: { contentGeneration: wireFingerprint },
          }, cutNotes, trigger);
        }
      } catch {
        // Metrics are best effort. The transactional cut ledger is authoritative.
      }
    }
    if (!trailingIsMidTurn) {
      sess.prevMeasuredTokens = afterCutTokens;
    }

    // Build exact Penro surface groups (`r000001`, `x000005`, `u000009`) on the post-cut surface
    const groups = buildSurfaceGroups(working, fingerprintContent, estimateContentTokens);
    sess.surfaceGroupsJson = JSON.stringify(groups);

    let outgoingContents = working;
    let stageFoldNoticeAttached = false;

    const noticeXml = generateStageFoldNotice(penro, groups, settings, afterCutTokens);
    if (noticeXml) {
      outgoingContents = attachEphemeralNoticeToTail(working, noticeXml);
      sess.lastFoldNoticeStep = sess.stepCountEst;
      stageFoldNoticeAttached = true;
    }

    penro.meteredRequest = {
      header, prefix, count: fingerprints.length,
      estimated: headerTokens + surfaceTokens(outgoingContents),
      thunderPrefix: captureThunderPrefix(working, afterCutTokens),
    };
    sess.penroStateJson = serializePenroRuntime(penro, activeModel);
    store.upsertSessionState(sess);

    return {
      payload: replacePayloadContents(payload, env.isCodeAssistV1Internal, outgoingContents),
      requestFingerprint: wireFingerprint,
      conversationKey,
      activeModel,
      replayedCuts,
      newCuts,
      stageFoldsBound,
      stageFoldNoticeAttached,
      beforeTokens,
      afterTokens: afterCutTokens,
      ...(skipReason ? { skipReason } : {}),
    };
  };

  if (guard || !settings.localCut) {
    const reason = guard ? "append-only" : "local-cut-disabled";
    logSpineDecisionJsonl(settings.shadowDir, {
      conversationKey, phase: "cut-skip", result: "skipped", reason,
      trigger: hasFunctionResponse(working.at(-1)!) ? "mid-turn" : "turn-end",
      stepEndSeq: sess.stepCountEst, tokensBefore: currentTokens,
    });
    return finalizeAndMaybeAttachFoldNotice(0, reason);
  }

  if (sess.skipNextCutForOfficialCompaction) {
    sess.skipNextCutForOfficialCompaction = false;
    logSpineDecisionJsonl(settings.shadowDir, {
      conversationKey,
      phase: "cut-skip",
      result: "skipped",
      reason: "official-compaction-skip-once",
      tokensBefore: currentTokens,
    });
    return finalizeAndMaybeAttachFoldNotice(0, "official-compaction-skip-once");
  }

  if (
    settings.cooldownMs > 0 &&
    sess.lastOfficialCompactionMs > 0 &&
    nowMs - sess.lastOfficialCompactionMs < settings.cooldownMs
  ) {
    return finalizeAndMaybeAttachFoldNotice(0, "official-compaction-cooldown");
  }

  const lastMsg = working[working.length - 1]!;
  if (hasFunctionCall(lastMsg) && !hasFunctionResponse(lastMsg)) {
    return finalizeAndMaybeAttachFoldNotice(0, "unpaired-trailing-tool-call");
  }

  const isMidTurn = hasFunctionResponse(lastMsg);
  if (isMidTurn && !settings.midTurnCut) {
    return finalizeAndMaybeAttachFoldNotice(0, "mid-turn-disabled");
  }

  const minTriggerTokens = isMidTurn
    ? Math.max(settings.minTokens, settings.midTurnMinTokens)
    : settings.minTokens;

  if (currentTokens < minTriggerTokens) {
    return finalizeAndMaybeAttachFoldNotice(0, `below-threshold(${currentTokens}<${minTriggerTokens})`);
  }

  if (currentTokens >= settings.stopCutCeiling) {
    logSpineDecisionJsonl(settings.shadowDir, {
      conversationKey,
      phase: "cut-skip",
      result: "skipped",
      reason: "above-big-gate",
      tokensBefore: currentTokens,
    });
    return finalizeAndMaybeAttachFoldNotice(0, "above-big-gate");
  }

  const hasRaw = (callId: string) => Boolean(store.getScopedBlob(`raw:${callId}`, conversationKey, false));
  const writeChunk = (
    chunk: EvaluatedGeminiChunk,
    trigger: "mid-turn" | "turn-end"
  ): { ok: boolean; saved: number; rewrite: number; reason?: string } => {
    const startMsgFp = fingerprintContent(working[chunk.startIdx]!);
    const endMsgFp = fingerprintContent(working[chunk.endIdx]!);
    const spanSlice = working.slice(chunk.startIdx, chunk.endIdx + 1);
    const cutSpanHash = computeCutSpanHash(spanSlice);
    const cutId = `c_${sha256Hex(`${conversationKey}:${cutSpanHash}`).slice(0, 12)}`;
    const finalFramedText = chunk.framedText.replaceAll(`[shadow:cut:${chunk.tempCutId}]`, `[shadow:cut:${cutId}]`);
    const finalReplacement = buildReplacementMessages(spanSlice, finalFramedText);
    const finalFramedTokens = finalReplacement.reduce((s, m) => s + estimateContentTokens(m), 0);
    const saved = chunk.tokens - finalFramedTokens;
    const rewrite = Math.max(0, currentTokens - saved - chunk.prefix);

    if (saved <= 0) {
      return { ok: false, saved: 0, rewrite, reason: "card-not-smaller" };
    }

    const rawShadowBody = buildUpstreamShadowBody(conversationKey, spanSlice);
    if (Buffer.byteLength(rawShadowBody) > settings.shadowMaxBytes) {
      return { ok: false, saved: 0, rewrite, reason: "shadow-backup-failed" };
    }
    const blobs: SaveBlobInput[] = [{
      refId: `cut:${cutId}`,
      conversationId: conversationKey,
      kind: "cut",
      toolName: chunk.toolNames.join(",") || "turn-span",
      rawText: rawShadowBody,
      isError: chunk.hasError,
      meta: {
        startMsgFp,
        endMsgFp,
        cutSpanHash,
        trigger,
        pointerOnly: chunk.pointerOnly,
        stepEndSeq: chunk.endIdx,
      },
    }];

    for (const tm of chunk.toolMessages) {
      const rawToolText = tm.content.map((b) => b.text).join("\n");
      if (rawToolText && validArchiveId("ingress", tm.toolCallId)) {
        const ingress = store.getScopedBlob(`ingress:${tm.toolCallId}`, conversationKey, false);
        if (ingress) {
          if (ingress.rawText === rawToolText || rawToolText.includes(`[shadow:${ingress.refId}]`)) continue;
          return { ok: false, saved: 0, rewrite, reason: "ingress-ref-conflict" };
        }
        if (tm.missingRaw) {
          // The host already pruned this result. Preserve its visible excerpt
          // in the cut archive without publishing it as a complete raw result.
          continue;
        }
        blobs.push({
          refId: `raw:${tm.toolCallId}`,
          conversationId: conversationKey,
          kind: "cut",
          toolName: chunk.toolNames.join(",") || "tool",
          rawText: rawToolText,
          isError: chunk.hasError,
          meta: { cutId, rawToolResult: true },
        });
      }
    }

    const atomic = store.saveCutWithBlobs({
      cutId,
      conversationKey,
      startMsgFp,
      endMsgFp,
      cutSpanHash,
      cardText: finalFramedText,
      pointerOnly: chunk.pointerOnly,
      savedTokens: saved,
      rewriteTokens: rewrite,
      triggerType: trigger,
      stepEndSeq: chunk.endIdx,
      createdAt: nowMs,
    }, blobs);

    if (!atomic.ok) {
      sess.shadowWarnedOnce = true;
      return { ok: false, saved: 0, rewrite, reason: atomic.reason || "shadow-backup-failed" };
    }

    const beforePrune = currentTokens;
    const activeUserBefore = [...working].reverse().findIndex((m) => isRealUserPrompt(m));
    const lastUserIdxBefore = activeUserBefore >= 0 ? working.length - 1 - activeUserBefore : -1;
    const isDonePool = lastUserIdxBefore >= 0 && chunk.endIdx < lastUserIdxBefore;

    working.splice(chunk.startIdx, chunk.endIdx - chunk.startIdx + 1, ...finalReplacement);
    currentTokens = baseTokens + surfaceTokens(working);

    // Update Penro `PolicyController` baseline, `latest`, & rent proportionally (`penro-fold.js` `onLocalPrune`)
    const delta = currentTokens - beforePrune;
    rebasePenroSurface(penro, delta);
    if (penro.foldRejections) penro.foldRejections.foldCooldownUntilStep = 0;
    const postGroups = buildSurfaceGroups(working, fingerprintContent, estimateContentTokens);
    const inv = inventoryContext(postGroups);
    penro.policy.onLocalWorkPruned(
      isDonePool ? "done" : "active",
      isDonePool ? inv.completedTokens : inv.activeTotalTokens,
      chunk.tokens
    );

    sess.archiveCount += 1;
    sess.lastCutStep = sess.stepCountEst;
    sess.lastCutTokensEst = currentTokens;

    cutNotes.push({
      kind: "cut", saved, afterPrefix: rewrite, prefix: chunk.prefix, tokens: chunk.tokens, total: beforePrune,
    });

    return { ok: true, saved, rewrite };
  };

  // DSH reserves one step per phase across engines. All windows of a single
  // drain belong to that same step. A refused write releases its reservation.
  const commitChunkToSurface = (chunk: EvaluatedGeminiChunk, trigger: "mid-turn" | "turn-end") => {
    const skip = (reason: string) => {
      logSpineDecisionJsonl(settings.shadowDir, {
        conversationKey, phase: "cut-skip", result: "skipped", trigger, reason,
        stepEndSeq: sess.stepCountEst, tokensBefore: currentTokens,
      });
      return { ok: false, saved: 0, rewrite: 0, reason };
    };
    const active = effectiveSessionSettings(settings, conversationKey);
    if (active.enabled === false) return skip("session-disabled");
    if (active.frozen) return skip("frozen");
    const first = cutNotes.length === 0;
    if (first && sess.lastCutStep === sess.stepCountEst) return skip("step-already-committed");
    const reservation = first ? reserveStep({ id: store.dbPath + "\0" + conversationKey }, trigger, sess.stepCountEst) : null;
    if (first && !reservation) return skip("step-already-committed");
    try {
      const result = writeChunk(chunk, trigger);
      if (!result.ok) return skip(result.reason ?? "shadow-backup-failed");
      if (reservation) reservation.committed = true;
      return result;
    } finally {
      reservation?.finish();
    }
  };

  // ==================== MID-TURN LOCAL CUT ====================
  if (isMidTurn) {
    if (sess.stepCountEst - sess.lastMidTurnAttemptStep < MID_TURN_STEP_GAP) {
      return finalizeAndMaybeAttachFoldNotice(0, "mid-turn-step-interval");
    }

    const activeCharges = penro.midTurnCharges.filter(
      (entry) => sess.stepCountEst - entry.step < MID_TURN_WINDOW
    );
    penro.midTurnCharges = activeCharges;
    const slidingSpent = activeCharges.reduce((sum, entry) => sum + entry.rewrite, 0);
    sess.rollingCutCount = activeCharges.length;
    sess.rollingRewriteTokens = slidingSpent;

    if (activeCharges.length >= MID_TURN_MAX_CUTS || slidingSpent >= MID_TURN_REWRITE_LIMIT) {
      logSpineDecisionJsonl(settings.shadowDir, {
        conversationKey,
        phase: "cut-skip",
        result: "skipped",
        reason: "rewrite-budget",
        trigger: "mid-turn",
        tokensBefore: currentTokens,
      });
      return finalizeAndMaybeAttachFoldNotice(0, "rewrite-budget");
    }

    // Exact upstream `index.js` line 2768: require `+MID_TURN_MIN_GAIN` (+8,000) fresh growth after a committed
    // mid-turn cut BEFORE advancing `lastMidTurnAttemptStep`!
    if (penro.midTurnAfterTokens !== null && currentTokens < penro.midTurnAfterTokens + MID_TURN_MIN_GAIN) {
      return finalizeAndMaybeAttachFoldNotice(0, "mid-turn-awaiting-growth");
    }

    if (currentTokens <= settings.keepRoundTokens) {
      return finalizeAndMaybeAttachFoldNotice(0, "below-keep-round-tokens");
    }

    sess.lastMidTurnAttemptStep = sess.stepCountEst;

    const diagnostics: { subReason?: string } = {};
    const chunk = selectNewestGeminiChunk(working, settings, {
      hasRaw,
      midTurn: true,
      drain: true,
      totalTokens: currentTokens,
      contextWindow,
      diagnostics,
    });

    if (!chunk) {
      const reason = diagnostics.subReason || "no-legal-span";
      logSpineDecisionJsonl(settings.shadowDir, {
        conversationKey,
        phase: "cut-skip",
        result: "skipped",
        reason,
        trigger: "mid-turn",
        tokensBefore: currentTokens,
      });
      return finalizeAndMaybeAttachFoldNotice(0, reason);
    }

    const skipReason = midTurnSkipReason(chunk, currentTokens, chunk.framedTokens, slidingSpent);
    if (skipReason) {
      logSpineDecisionJsonl(settings.shadowDir, {
        conversationKey,
        phase: "cut-skip",
        result: "skipped",
        reason: skipReason,
        trigger: "mid-turn",
        tokensBefore: currentTokens,
      });
      return finalizeAndMaybeAttachFoldNotice(0, skipReason);
    }

    const committed = commitChunkToSurface(chunk, "mid-turn");
    if (!committed.ok) {
      return finalizeAndMaybeAttachFoldNotice(0, committed.reason || "shadow-backup-failed");
    }

    penro.midTurnCharges.push({ step: sess.stepCountEst, rewrite: committed.rewrite });
    penro.midTurnAfterTokens = currentTokens;
    sess.rollingCutCount = penro.midTurnCharges.length;
    sess.rollingRewriteTokens = slidingSpent + committed.rewrite;

    logSpineDecisionJsonl(settings.shadowDir, {
      conversationKey,
      phase: "cut",
      result: "committed",
      reason: "mid-turn-committed",
      trigger: "mid-turn",
      tokensBefore: beforeTokens,
      tokensAfter: currentTokens,
      saved: committed.saved,
      rewrite: committed.rewrite,
    });

    return finalizeAndMaybeAttachFoldNotice(1);
  }

  // ==================== TURN-END & MULTI-WINDOW DRAIN (`index.js` lines 3504–3683) ====================
  // In DSH, `finishTurn` executes at `turn/end` BEFORE the next user prompt (`User_{T+1}`) is appended.
  // In HTTP proxy mode, `User_{T+1}` is at the tail of `working`. Temporarily detach the trailing `User_{T+1}`
  // (and any trailing host system envelopes attached to it) so `selectNewestGeminiChunk` sees the exact
  // completed-turn surface (making `local` mode `lastUser`, `cloud` phase boundaries, and `MAX_TAIL = 2200` 100% identical to DSH!),
  // then re-attach `trailingNewTurnSuffix` immediately after the turn-end pass!
  let trailingSplitIdx = working.length;
  let split = working.length - 1;
  while (split > 0 && isHostSystemEnvelopeOnly(working[split]!)) split--;
  if (isRealUserPrompt(working[split]!)) {
    while (split > 1 && isHostSystemEnvelopeOnly(working[split - 1]!)) {
      split--;
    }
    if (split > 1) trailingSplitIdx = split;
  }
  const trailingNewTurnSuffix = working.slice(trailingSplitIdx);
  if (trailingNewTurnSuffix.length > 0) {
    working = working.slice(0, trailingSplitIdx);
  }
  const trailingSuffixTokens = trailingNewTurnSuffix.reduce((s, m) => s + estimateContentTokens(m), 0);

  const restoreTrailingSuffix = () => {
    if (trailingNewTurnSuffix.length > 0) {
      working = [...working, ...trailingNewTurnSuffix];
      currentTokens = baseTokens + surfaceTokens(working);
    }
  };

  const turnSurfaceTokensInitial = baseTokens + surfaceTokens(working);
  const growth = Math.max(penro.maxTurnGrowth ?? 0, observedDeltaTokens);
  penro.maxTurnGrowth = growth;
  const projected = growth > 0 && turnSurfaceTokensInitial + growth > settings.keepRoundTokens;
  const proxy = route.engine === "local" && route.source === "address" && penro.observedCache;
  const urgentLocal = turnSurfaceTokensInitial >= URGENT_TOKENS && turnSurfaceTokensInitial > settings.keepRoundTokens;
  const drain = route.engine === "local" ? urgentLocal || Boolean(proxy && projected)
    : projected || turnSurfaceTokensInitial >= URGENT_TOKENS;
  const turnSettings = proxy && !urgentLocal ? { ...settings, engine: "cloud" as const } : settings;
  const plannerSettings = readSettingsForPlanner(settings);
  const floor = turnEndGainFloor({ session }, settings, plannerSettings, turnSurfaceTokensInitial, growth);
  const maxRewriteRatio = (route.engine === "cloud" || proxy) && settings.turnEndMinGain == null &&
    roomToDefer({ session }, settings, plannerSettings, turnSurfaceTokensInitial, growth) ? 8 : 0;

  let turnEndCutsCommitted = 0;
  let lastTurnEndSkipReason: string | undefined;

  for (let pass = 0; pass < MAX_ORDINARY_WINDOWS; pass++) {
    const turnTokens = baseTokens + surfaceTokens(working);
    currentTokens = turnTokens + trailingSuffixTokens;
    if (drain && turnTokens <= settings.keepRoundTokens) break;
    if (turnTokens < settings.minTokens) {
      if (turnEndCutsCommitted === 0) {
        lastTurnEndSkipReason = `below-threshold(${turnTokens}<${settings.minTokens})`;
      }
      break;
    }

    const diagnostics: { subReason?: string } = {};
    const turnEnd: TurnEndGuard | undefined = pass === 0 && (floor || maxRewriteRatio)
      ? { id: crypto.randomUUID().slice(0, 14), minGain: floor, maxRewriteRatio } : undefined;
    const chunk = selectNewestGeminiChunk(working, turnSettings, {
      hasRaw,
      midTurn: false,
      turnEnd,
      drain,
      totalTokens: turnTokens,
      contextWindow,
      diagnostics,
    });

    if (!chunk) {
      if (turnEndCutsCommitted === 0) {
        lastTurnEndSkipReason = diagnostics.subReason || "no-legal-span";
      }
      break;
    }

    // Exact upstream non-drain tail guard (`index.js` line 3593: `MAX_TAIL = 2200`)
    const tailBeyondKept = chunk.after - (chunk.keptTokens || 0);
    if (!drain && tailBeyondKept > MAX_TAIL && turnTokens < URGENT_TOKENS) {
      if (turnEndCutsCommitted === 0) lastTurnEndSkipReason = "tail-beyond-kept";
      break;
    }

    if (turnEnd?.following) {
      const saved = chunk.tokens - chunk.framedTokens;
      const batch = projectedDrain(turnTokens, chunk, saved, turnEnd.following);
      if (saved > 0 && lowGainBatch(batch, turnEnd)) {
        lastTurnEndSkipReason = "turn-end-low-gain";
        break;
      }
    }
    const committed = commitChunkToSurface(chunk, "turn-end");
    if (!committed.ok) {
      if (turnEndCutsCommitted === 0) {
        lastTurnEndSkipReason = committed.reason || "shadow-backup-failed";
      }
      restoreTrailingSuffix();
      logSpineMaintenanceJsonl(settings.shadowDir, {
        conversationKey,
        operation: "turn-end-drain",
        status: "failed",
        cuts: turnEndCutsCommitted,
        reason: committed.reason || "shadow-backup-failed",
      });
      return finalizeAndMaybeAttachFoldNotice(turnEndCutsCommitted, committed.reason || "shadow-backup-failed");
    }

    turnEndCutsCommitted++;
    if (!drain) break;
    // A stateless Responses declaration authorizes only the prepared surface.
    // Once replaced, there is no matching wire snapshot for a second pass.
    if (settings.statelessResponsesRoutes?.length && requestGuard(working, settings, activeModel, payload)) break;
  }

  restoreTrailingSuffix();

  if (turnEndCutsCommitted > 0) {
    logSpineMaintenanceJsonl(settings.shadowDir, {
      conversationKey,
      operation: "turn-end-drain",
      status: "completed",
      cuts: turnEndCutsCommitted,
    });
    logSpineDecisionJsonl(settings.shadowDir, {
      conversationKey,
      phase: "cut",
      result: "committed",
      reason: "turn-end-committed",
      trigger: "turn-end",
      tokensBefore: beforeTokens,
      tokensAfter: currentTokens,
    });
  } else if (lastTurnEndSkipReason) {
    logSpineDecisionJsonl(settings.shadowDir, {
      conversationKey,
      phase: "cut-skip",
      result: "skipped",
      reason: lastTurnEndSkipReason,
      trigger: "turn-end",
      tokensBefore: currentTokens,
    });
  }

  return finalizeAndMaybeAttachFoldNotice(
    turnEndCutsCommitted,
    turnEndCutsCommitted === 0 ? lastTurnEndSkipReason : undefined
  );
}
