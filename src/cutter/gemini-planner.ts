// Integrates verbatim upstream `src/upstream/plan.js` & `src/upstream/penro-policy.js`
// with Google Antigravity's Dual-Protocol (`Code Assist v1internal` + `Gemini API v1beta`) wire format.
import { sha256Hex } from "./encoding.js";
import { resolveAndBindConversationKey } from "../host/conversation.js";
import { forkReplay, observeBridgeFork } from "../host/fork-lineage.js";
import { effectiveSessionSettings } from "../host/session-controls.js";
import { projectOfficialBackups, summaryBody } from "../host/official-backup.js";
import { recordReplacement } from "../host/dsh-history.js";
import { firstStepCommit, isStablePrefix } from "../host/first-step.js";
import { setFoldProvider } from "../host/tool-lifecycle.js";
import { canonicalJsonValue, isSpineContextTool, mcpBindingFingerprint } from "../host/mcp-binding.js";
import { isCodeAssistRequest, measureHeader, requestProvider, surfaceTokens, usageAdjustment } from "../host/request-meter.js";
import {
  type FirstStepPrefixCommit,
  type PenroRuntimeController,
  hydratePenroRuntime,
  observeAssistantSteps,
  observeNativeCompaction,
  rebasePenroSurface,
  serializePenroRuntime,
} from "../economics/penro-estimators.js";
import { validArchiveId } from "../upstream/penro-ids.js";
import { paused as isPaused } from "../upstream/penro-controls.js";
import {
  midTurnSkipReason as upstreamMidTurnSkipReason,
  officialSummaryPlan,
  summaryPressureBudget,
  selectNewestChunk as upstreamSelectNewestChunk,
  routePressureLimit,
  MID_TURN_STEP_GAP,
  TODO_SPLIT,
} from "dsh:planner";
import { hasPruneMarker } from "../upstream/prune-marker.js";
import { shadowFileBody } from "../upstream/shadow.js";
import { pressureEngine, runDshMaintenance, type PricedCard, type Selection } from "../host/dsh-maintenance.js";
import {
  buildSurfaceGroups,
  isCheckpointMessage,
  isHostSystemEnvelopeOnly,
  isRawHostSystemEnvelopeOnly,
  normalizeContentForFingerprint,
  rawFingerprintContent,
  SPINE_CHECKPOINT_PREAMBLE,
  SPINE_EXTRACT_MARK,
} from "../economics/penro-fold.js";
import { captureThunderPrefix, compactSummaryHistory, detectNativeCompaction, prepareThunder, restoreSummaryHistory } from "../host/thunder.js";
import { applyBridgeIngress } from "../host/bridge-ingress.js";
import { trackReplacements } from "../host/replacement-evidence.js";
import { captureBridgeResults } from "../host/raw-results.js";
import { applyLocalPrune, generateStageFoldNotice, locateFoldEvents, recordL3Diagnostics, sessionAttachment } from "../host/penro-session.js";
import { bindRequestGuard, resolveRequestEngine, updateRequestGuard } from "../host/route.js";
import { rawCallBinding } from "../economics/penro-ingress.js";
import type { RequestSavings } from "../economics/request-savings.js";
import {
  createGeminiDshSession, estimateContentTokens, formatGeminiToolResponseText as formatFunctionResponseBody,
  isGeminiToolError, isMixedToolResponse, isPluginNotice as isPluginInjectedNotice, pairToolResponses,
} from "./gemini-surface-session.js";
import { getModelRateProfile } from "../economics/penro-rates.js";
import {
  logSpineCutJsonl,
  logSpineDecisionJsonl,
  logSpineMaintenanceJsonl,
} from "../storage/jsonl-logs.js";
import type { ISpineStore, SaveBlobInput } from "../storage/shadow-db.js";
import { RESULT_ORDINAL } from "../types.js";
import type {
  CheckpointState,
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
  isToolFailure,
  shadowSections,
  type BuiltCardResult,
} from "../upstream/plan.js";

export const SPINE_CARD_MARK = SPINE_EXTRACT_MARK;

export function computeCutSpanHash(span: GeminiContent[], canonical = false): string {
  return sha256Hex(JSON.stringify(span.map(m => ({
    role: m.role, parts: canonical ? canonicalJsonValue(m.parts) : m.parts,
  }))));
}

// Anonymous calls can be byte-identical across tasks. Bind the original
// range to its predecessors, excluding transient host and plugin messages.
function predecessorHash(contents: GeminiContent[], start: number, fps: string[], isHost = isHostSystemEnvelopeOnly): string {
  const prefix: string[] = [];
  for (let i = 0; i < start; i++) {
    const msg = contents[i]!;
    if (!isHost(msg) && !isPluginInjectedNotice(msg)) prefix.push(fps[i]!);
  }
  return sha256Hex(prefix.join(","));
}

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

function legacyFingerprint(msg: GeminiContent): string {
  return sha256Hex(JSON.stringify({ role: msg.role, parts: msg.parts })).slice(0, 24);
}

// JSONL and HTTP may serialize object keys in a different order, and AGY can
// append or update volatile <USER_SETTINGS_CHANGE> suffixes on existing turns
// when the user switches models mid-session. Normalize both while preserving
// exact part order and all user-authored text.
export function fingerprintContent(msg: GeminiContent): string {
  return rawFingerprintContent(normalizeContentForFingerprint(msg));
}

// Gemini may coalesce parallel results or deliver them as separate rows.
// Keep all fields of each result part and preserve the order of the events.
function eventFingerprints(msg: GeminiContent, fp: string): string[] {
  if (msg.parts.length < 2 || isMixedToolResponse(msg) || !msg.parts.every(part => part.functionResponse)) return [fp];
  return msg.parts.map(part => fingerprintContent({ role: msg.role, parts: [part] }));
}

export function observationFingerprint(msg: GeminiContent): string {
  // A receipt and the next prompt/call may share a Gemini envelope. The
  // transcript emits them separately, so identify the non-result event alone.
  const normalized = normalizeContentForFingerprint(msg);
  const parts = isMixedToolResponse(normalized) ? normalized.parts.flatMap(part => {
    if (!part.functionResponse) return [part];
    const { functionResponse, ...rest } = part;
    return Object.keys(rest).length ? [rest] : [];
  }) : normalized.parts;
  return sha256Hex(JSON.stringify({ role: normalized.role, parts: canonicalJsonValue(parts) })).slice(0, 24);
}

// Older deliveries must not rewind the read estimator. Compare receipts as
// well as calls so a corrected result on a new branch is still processed.
export function acceptObservationHistory(
  runtime: PenroRuntimeController, contents: GeminiContent[], fingerprints: string[],
): boolean {
  // Parallel results can be split, coalesced or reordered across transports.
  // Bind each result to its issuing event, including repeated IDs in later
  // steps. A new or edited result must survive the older-prefix check.
  const current: string[] = [];
  const results = new Set<string>();
  const positions = new Map<number, number>();
  const { responseCallByPart } = pairToolResponses(contents);
  for (const [index, message] of contents.entries()) {
    if (isHostSystemEnvelopeOnly(message) || isPluginInjectedNotice(message)) continue;
    if (hasFunctionResponse(message)) {
      for (const [partIndex, part] of message.parts.entries()) {
        const response = part.functionResponse;
        if (!response) continue;
        const call = responseCallByPart.get(index + ":" + partIndex);
        const identity = call ? [positions.get(call.index), call.id, call.name] : [null, response.id, response.name];
        const digest = sha256Hex(JSON.stringify([identity, canonicalJsonValue(response.response)]));
        results.add("r:" + digest.slice(0, 24));
      }
      if (!isMixedToolResponse(message)) continue;
    }
    positions.set(index, current.length);
    current.push(fingerprints[index]!);
  }
  const previous = runtime.observedHistory;
  if (previous && current.length + results.size < previous.length &&
      current.every((fp, i) => fp === previous[i])) {
    const known = new Set(previous);
    if ([...results].every(fp => known.has(fp))) return false;
  }
  runtime.observedHistory = [...current, ...[...results].sort()];
  return true;
}

export function changedUserIndex(
  runtime: PenroRuntimeController, contents: GeminiContent[], fingerprints: string[], lastAnchorFp: string,
): number | undefined {
  const previous = runtime.observedUserFps;
  let latest: number | undefined;
  let count = 0;
  let changed = false;
  for (const [index, message] of contents.entries()) {
    if (!isRealUserPrompt(message)) continue;
    latest = index;
    if (previous && previous[count] !== fingerprints[index]) changed = true;
    count++;
  }
  if (latest === undefined) return;
  if (previous) return changed || previous.length !== count ? latest : undefined;
  return lastAnchorFp === latest + ":" + fingerprints[latest] ? undefined : latest;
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
    const model = payload.model ?? payload.request.model;
    const rawModel = typeof model === "string" ? model.replace(/^models\//, "") : undefined;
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

export function isRealUserPrompt(msg: GeminiContent): boolean {
  return isUserPrompt(msg, isHostSystemEnvelopeOnly);
}

function isUserPrompt(msg: GeminiContent, isHost: typeof isHostSystemEnvelopeOnly): boolean {
  if (msg.role !== "user") return false;
  if (hasFunctionResponse(msg)) return isMixedToolResponse(msg);
  if (isCheckpointMessage(msg).isCheckpoint) return false;
  if (isHost(msg) || isPluginInjectedNotice(msg)) return false;
  return msg.parts.some(p => typeof p.text !== "string" || p.text.trim().length > 0);
}

// DSH runs maintenance before admitting the next user task. AGY sends the
// completed turn and that new task (including transient reminders) together.
function maintenanceBoundary(contents: GeminiContent[]) {
  let end = contents.length;
  const reminder = (msg: GeminiContent) => isHostSystemEnvelopeOnly(msg) || isPluginInjectedNotice(msg);
  while (end > 1 && reminder(contents[end - 1]!)) end--;
  const last = contents[end - 1]!;
  if (isMixedToolResponse(last)) return { end, midTurn: false };
  const midTurn = hasFunctionResponse(last);
  if (end > 2 && isRealUserPrompt(last)) {
    end--;
    while (end > 1 && reminder(contents[end - 1]!)) end--;
  }
  return { end, midTurn };
}

function stepHistory(contents: GeminiContent[], observed: string[]): string {
  return sha256Hex(observed.filter((_, i) =>
    (!hasFunctionResponse(contents[i]!) || isMixedToolResponse(contents[i]!)) && !isHostSystemEnvelopeOnly(contents[i]!) &&
    !isPluginInjectedNotice(contents[i]!)).join(","));
}

function projectionKey(contents: GeminiContent[], fingerprints: string[]): string {
  return fingerprints.flatMap((fp, i) => {
    const msg = contents[i]!;
    return isHostSystemEnvelopeOnly(msg) || isPluginInjectedNotice(msg) ? [] : eventFingerprints(msg, fp);
  }).join(",");
}

// AGY can send the full transcript or continue from the prepared messages.
// Proof of the entire previous prefix lets us change coordinates without
// observing a surviving assistant step twice. Store fingerprints only.
function alignProjection(
  runtime: PenroRuntimeController, contents: GeminiContent[], current: string, observed: string[],
): string | undefined {
  const prior = runtime.observedProjection;
  if (!prior?.prepared || !prior.submitted) return;
  if (current === prior.submitted || current.startsWith(prior.submitted + ",")) {
    return prior.prepared + current.slice(prior.submitted.length);
  }
  if (current !== prior.prepared && !current.startsWith(prior.prepared + ",")) return;
  let remaining = prior.prepared.split(",").length;
  let length = 0;
  while (remaining > 0 && length < contents.length) {
    const msg = contents[length++]!;
    if (!isHostSystemEnvelopeOnly(msg) && !isPluginInjectedNotice(msg)) {
      remaining -= hasFunctionResponse(msg) && !isMixedToolResponse(msg) ? msg.parts.length : 1;
    }
  }
  if (remaining !== 0) return;
  const prefix = contents.slice(0, length);
  const modelFps = observed.slice(0, length).filter((_, i) =>
    prefix[i]!.role === "model" && (!hasFunctionResponse(prefix[i]!) || isMixedToolResponse(prefix[i]!)));
  // Only completed spans can disappear. Retain unfinished steps when the
  // same call is still at the corresponding offset from the tail.
  const shift = modelFps.length - runtime.observedModelFps.length;
  const remap = (key: string) => {
    const [index, fp] = key.split(":");
    const next = Number(index) + shift;
    if (fp && modelFps[next] === fp) return next + key.slice(index!.length);
  };
  runtime.pendingReadSteps = runtime.pendingReadSteps?.flatMap(([key, step, evidence]) => {
    const mapped = remap(key);
    return mapped ? [[mapped, step, evidence]] : [];
  });
  if (runtime.failedReadSteps) {
    const failed = new Map<string, number>();
    for (const [key, step] of runtime.failedReadSteps) {
      const mapped = remap(key);
      if (mapped) failed.set(mapped, step);
    }
    runtime.failedReadSteps = failed;
  }
  runtime.observedModelFps = modelFps;
  runtime.observedHistory = undefined;
  runtime.stepFingerprint = stepHistory(prefix, observed.slice(0, length));
  return prior.submitted + current.slice(prior.prepared.length);
}

function findOfficialCompactionInfo(contents: GeminiContent[]): { fp: string; index: number } | null {
  for (let i = contents.length - 1; i >= 0; i--) {
    const m = contents[i]!;
    if (m.role === "user" && isCheckpointMessage(m).native) {
      // A transient clock or regrouped receipt cannot make an old summary
      // live again. Preserve the ordinal of repeated, identical checkpoints.
      const ordinal = contents.slice(0, i).filter(row => isCheckpointMessage(row).native).length;
      return { fp: "native:" + ordinal + ":" + fingerprintContent(m), index: i };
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
  return shadowFileBody(conversationKey, sections.join("\n\n"));
}

// Standalone settings used to count as user events. The raw fallback must
// restore the original positions as well as the original text digests.
const currentFormat = { fingerprint: fingerprintContent, isHost: isHostSystemEnvelopeOnly };
const rawFormat = { fingerprint: rawFingerprintContent, isHost: isRawHostSystemEnvelopeOnly };

function isFoldReminder(msg: GeminiContent): boolean {
  return isTransientNotice(msg, currentFormat);
}

function isTransientNotice(msg: GeminiContent, format: typeof currentFormat): boolean {
  return isPluginInjectedNotice(msg) || (format.isHost(msg) && !isStablePrefix(msg));
}

function foldPositions(contents: GeminiContent[], format = currentFormat): number[] {
  const positions: number[] = [];
  for (const [index, message] of contents.entries()) {
    if (!isTransientNotice(message, format)) positions.push(index);
  }
  return positions;
}

function foldEvents(contents: GeminiContent[], fps: string[], format = currentFormat) {
  const positions: number[] = [];
  const fingerprints: string[] = [];
  for (const index of foldPositions(contents, format)) {
    for (const fingerprint of eventFingerprints(contents[index]!, fps[index]!)) {
      positions.push(index);
      fingerprints.push(fingerprint);
    }
  }
  return { positions, fingerprints };
}

// The replaced range and the evidence authorizing it end at different
// positions. Bind both in the visible history through the receipt. Later
// turns and transient clock notices do not change that history.
function committedSpanHash(contents: GeminiContent[], start: number, end: number, receipt = end): string {
  const prefix = contents.slice(0, receipt + 1);
  const { positions, fingerprints } = foldEvents(prefix, prefix.map(fingerprintContent));
  const first = positions.indexOf(start);
  const last = positions.lastIndexOf(end);
  if (first < 0 || last < first) {
    const span = contents.slice(start, end + 1);
    const before = predecessorHash(contents, start, prefix.map(fingerprintContent));
    return ["v2", span.length, before, computeCutSpanHash(span.map(normalizeContentForFingerprint), true)].join(":");
  }
  const hash = sha256Hex([first, last, ...fingerprints].join(","));
  return ["v3", first, last, positions.length, hash].join(":");
}

// Commit replacements only after a matching solo tool response arrives.
function bindPendingStageFoldsInWorking(
  working: GeminiContent[],
  conversationKey: string,
  store: ISpineStore,
  settings: LiveCompactSettings,
  nowMs: number,
  savings?: RequestSavings,
  evidence?: ReturnType<typeof trackReplacements>,
): number {
  const { shadowDir } = settings;
  const unbound = store.listUnboundStageFolds(conversationKey);
  if (unbound.length === 0) return 0;

  let boundCount = 0;

  for (const pending of unbound) {
    let plans: Array<CommittedFoldSpanPlan & { receiptSurfaceHash?: string }> = [];
    try {
      plans = JSON.parse(pending.plansJson || "[]") as CommittedFoldSpanPlan[];
    } catch {
      plans = [];
    }

    // Pair on the current surface: an earlier pending fold can move the
    // invocation and its result to different Gemini indexes.
    const { receiptCallId, receiptAction, receiptFingerprint, receiptUserHash, receiptSurfaceHash } = plans[0] ?? {};
    const correction = plans.some(plan => plan.append);
    if (correction && plans[0]?.receiptAttachment && plans[0].receiptAttachment !== sessionAttachment(store, conversationKey)) {
      store.markStageFoldBound(pending.foldId);
      continue;
    }
    // Some hosts echo only the action. Check all supplied arguments on a
    // mirrored call as well as on the eventual invocation/receipt pair.
    function matchesInvocation(call: NonNullable<GeminiPart["functionCall"]>) {
      if (receiptCallId && call.id?.trim() !== receiptCallId) return false;
      const args = call.args;
      const action = typeof args?.action === "string" ? args.action.trim().toLowerCase() : args?.action;
      if (action !== undefined && action !== "fold" && action !== "replace") return false;
      if (receiptAction && action !== undefined && action !== receiptAction) return false;
      return !receiptFingerprint || args?.changes === undefined ||
        mcpBindingFingerprint({ action: action ?? receiptAction, changes: args.changes }) === receiptFingerprint;
    }
    const targetPattern = /(?<![A-Za-z0-9_@.-])fold:[A-Za-z0-9_@.-]+(?![A-Za-z0-9_@.#:-])/g;
    const { responseCallByPart } = pairToolResponses(working);
    let reply: GeminiPart["functionResponse"];
    let foldCallIdx = -1;
    let replyIdx = -1;
    for (let i = working.length - 1; i >= 1; i--) {
      const m = working[i]!;
      if (!hasFunctionResponse(m)) continue;
      const partIndex = m.parts.findIndex((p, j) => {
        if (!p.functionResponse || !isSpineContextTool(p.functionResponse.name)) return false;
        const paired = responseCallByPart.get(i + ":" + j);
        // Later reads and searches can quote the same archive. A known
        // invocation is identified by its call ID, including ID-less replies.
        if (receiptCallId && (paired?.originalId ?? p.functionResponse.id?.trim()) !== receiptCallId) return false;
        const call = paired && working[paired.index]?.parts.find(part =>
          part.functionCall && part.functionCall.id?.trim() === paired.originalId
        )?.functionCall;
        const action = call?.args?.action;
        if (typeof action === "string" && /^(read|find|checkpoint)$/i.test(action.trim())) return false;
        if (receiptCallId) return true;
        const raw = JSON.stringify(p.functionResponse.response ?? {});
        const targets = raw.match(targetPattern);
        return plans.some(plan => targets?.includes(plan.target));
      });
      if (partIndex >= 0) {
        reply = m.parts[partIndex]!.functionResponse;
        replyIdx = i;
        foldCallIdx = responseCallByPart.get(i + ":" + partIndex)?.index ?? -1;
        break;
      }
    }

    // Older plans bind the full user text, including host settings. Check
    // every piece of issuing evidence with the same fingerprint format.
    let formats = [currentFormat, rawFormat];
    if (correction && receiptSurfaceHash) {
      // The outer invocation may already be mirrored while we wait for its
      // result. Any other assistant step, new task or edit cancels the plan
      // immediately, even if an older delivery later supplies that result.
      const issuingEnd = (format: typeof currentFormat) => {
        if (reply) return foldCallIdx;
        let end = working.length;
        while (end && isTransientNotice(working[end - 1]!, format)) end--;
        const last = working[end - 1];
        const calls = last?.parts.filter(part => part.functionCall) ?? [];
        const call = calls[0]?.functionCall;
        if (last?.role === "model" && calls.length === 1 && call && isSpineContextTool(call.name) &&
            (receiptCallId || call.args?.changes !== undefined) && matchesInvocation(call)) end--;
        return end;
      };
      const normalized = receiptSurfaceHash.startsWith("v2:");
      const issuedHash = (format: typeof currentFormat) => {
        const end = issuingEnd(format);
        if (end < 0) return;
        const { fingerprint, isHost } = format;
        const issued = working.slice(0, end).filter(msg => !isHost(msg) && !isPluginInjectedNotice(msg));
        const issuedFps = issued.flatMap(msg => {
          const fp = fingerprint(msg);
          return normalized ? eventFingerprints(msg, fp) : [fp];
        });
        return (normalized ? "v2:" : "") + sha256Hex(issuedFps.join(","));
      };
      const matched = formats.find(format => issuedHash(format) === receiptSurfaceHash);
      if (!matched) {
        store.markStageFoldBound(pending.foldId);
        continue;
      }
      formats = [matched];
    }
    if (!reply) continue;

    const body = reply.response ?? {};
    // The MCP result can be encoded as JSON text, a direct object, or a
    // single content block. Only old plain-text receipts lack a folded list.
    function receiptTargets(value: unknown, depth = 0): unknown[] {
      if (depth > 5) return [];
      if (typeof value === "string") {
        try {
          return receiptTargets(JSON.parse(value), depth + 1);
        } catch {
          // Legacy receipts say "Folded fold:<id>". Free-form failures
          // and catalog text can contain identical pointers.
          const legacy = /^(?:folded|replaced):?\s+(.+)$/i.exec(value.trim());
          return legacy ? legacy[1]!.split(/\s*,\s*|\s+/) : [];
        }
      }
      if (Array.isArray(value)) return value.length === 1 ? receiptTargets(value[0], depth + 1) : [];
      if (!value || typeof value !== "object") return [];
      const data = value as Record<string, unknown>;
      if (isGeminiToolError(data)) return [];
      if ("folded" in data) return Array.isArray(data.folded) ? data.folded : [];
      return receiptTargets(data.output ?? data.content ?? data.result ?? data.text, depth + 1);
    }
    const targets = receiptTargets(body);
    const failure = isToolFailure(formatFunctionResponseBody(body), isGeminiToolError(body));
    // A host cancellation can arrive after the MCP archive committed. Retire
    // that plan without replacing history, even if the error quotes its ID.
    if (failure || targets.length !== plans.length || !plans.every(plan => targets.includes(plan.target))) {
      store.markStageFoldBound(pending.foldId);
      continue;
    }

    // Enforce upstream `soloCall`: `"Fold must be called alone"`
    const callPartsOnFoldTurn = working[foldCallIdx]?.parts.filter(p => p.functionCall) ?? [];
    const invocation = callPartsOnFoldTurn[0]?.functionCall;
    const mismatch = invocation && !matchesInvocation(invocation);
    if (foldCallIdx < 0 || !working.slice(foldCallIdx + 1, replyIdx).every(isFoldReminder) ||
        working[replyIdx]!.parts.length !== 1 ||
        isMixedToolResponse(working[replyIdx]!) ||
        callPartsOnFoldTurn.length !== 1 || !invocation || invocation.name !== reply.name || mismatch) {
      store.markStageFoldBound(pending.foldId);
      logSpineDecisionJsonl(shadowDir, {
        conversationKey,
        phase: "stage-fold",
        result: "skipped",
        reason: mismatch ? "fold-argument-mismatch" : "fold-not-called-alone",
      });
      continue;
    }

    // A delayed receipt can arrive alongside a later user request. Only
    // the user turns preceding this call belong to its issuing history.
    const prior = working.slice(0, foldCallIdx);
    const planFormat = formats.find(({ fingerprint, isHost }) => {
      if (!receiptUserHash) return true;
      const priorUsers = prior.filter(msg => isUserPrompt(msg, isHost));
      return receiptUserHash === sha256Hex(priorUsers.map(fingerprint).join(","));
    });
    if (!planFormat) {
      store.markStageFoldBound(pending.foldId);
      logSpineDecisionJsonl(shadowDir, {
        conversationKey, phase: "stage-fold", result: "skipped", reason: "fold-user-mismatch",
      });
      continue;
    }

    if (plans.length > 0) {
      if (correction && (settings.preset !== "experimental" || plans.length !== 1 ||
          !working.slice(replyIdx + 1).every(isFoldReminder))) {
        store.markStageFoldBound(pending.foldId);
        continue;
      }
      // A v321 pending fold has no verifiable interior. Keep its archive
      // readable, and require a fresh grant before changing this surface.
      const fps = working.map(fingerprintContent);
      const positions = foldPositions(working, planFormat);
      let groups: ReturnType<typeof buildSurfaceGroups> | undefined;
      let rawFps: string[] | undefined;
      let legacyFps: string[] | undefined;
      const located = plans.map(pl => {
        if (pl.predecessorHash?.startsWith("events:")) {
          groups ??= buildSurfaceGroups(working, planFormat.fingerprint, estimateContentTokens);
          const range = locateFoldEvents(groups, pl);
          return { pl, sIdx: range?.sIdx ?? -1, eIdx: range?.eIdx ?? -1 };
        }
        const span = pl.msgFps ?? [];
        const expectedStart = Number(pl.startId?.slice(1)) - 1;
        const matchSpan = (i: number, ids: string[]) => span.length && i >= 0 && i + span.length <= positions.length &&
          span.every((expected, k) => ids[positions[i + k]!] === expected) &&
          (!pl.predecessorHash || predecessorHash(working, positions[i]!, ids, planFormat.isHost) === pl.predecessorHash);
        const matches = (i: number) =>
          matchSpan(i, fps) ||
          matchSpan(i, rawFps ??= working.map(rawFingerprintContent)) ||
          matchSpan(i, legacyFps ??= working.map(legacyFingerprint));
        const preferred = positions.indexOf(expectedStart);
        const candidates = matches(preferred) ? [preferred] : positions.flatMap((_, i) => matches(i) ? [i] : []);
        if (candidates.length !== 1) return { pl, sIdx: -1, eIdx: -1 };
        const first = candidates[0]!;
        return { pl, sIdx: positions[first]!, eIdx: positions[first + span.length - 1]! };
      }).sort((a, b) => b.sIdx - a.sIdx);

      if (located.some(({ sIdx, eIdx }, i) =>
        sIdx < 0 || eIdx >= (located[i - 1]?.sIdx ?? foldCallIdx) ||
        (correction && (sIdx !== eIdx || !isCheckpointMessage(working[sIdx]!).isCheckpoint)) ||
        working.slice(sIdx, eIdx + 1).some(message =>
          isRealUserPrompt(message) || isMixedToolResponse(message) || isStablePrefix(message))
      )) {
        store.markStageFoldBound(pending.foldId);
        logSpineDecisionJsonl(shadowDir, {
          conversationKey,
          phase: "stage-fold",
          result: "skipped",
          reason: "fold-range-fingerprint-mismatch",
        });
        continue;
      }
      const cutRecsToRecord: Array<SpineCutRecord> = [];
      let growth = 0;
      const next = working.slice();

      for (const { pl, sIdx, eIdx } of located) {
        // Bind corrections to the whole range from the original summary to
        // the successful receipt so a rollback or edit invalidates replay.
        const end = correction ? replyIdx : eIdx;
        const span = working.slice(sIdx, end + 1);
        const replacement = buildReplacementMessages(span, pl.checkpointText);
        if (!correction) replacement.push(...span.filter(isFoldReminder));
        const beforeTok = correction ? 0 : span.reduce((s, m) => s + estimateContentTokens(m), 0);
        const afterTok = replacement.reduce((s, m) => s + estimateContentTokens(m), 0);
        const delta = correction ? 0 : Number.isSafeInteger(pl.foldTokenDelta) ? pl.foldTokenDelta! : beforeTok - afterTok;
        if (delta < 0) growth -= delta;
        const suffixTok = next.slice(end + 1).reduce((s, m) => s + estimateContentTokens(m), 0);
        // Multi-range commits replay in descending order. Each record sees
        // the replacements of the preceding records in the same batch.
        const cutSpanHash = committedSpanHash(next, sIdx, end, replyIdx + next.length - working.length);
        const cutId = `fold_${pl.compactionId}_${correction ? "append_" : ""}${cutSpanHash.slice(-8)}`;

        const cutRec: SpineCutRecord = {
          cutId,
          conversationKey,
          startMsgFp: fps[sIdx]!,
          endMsgFp: fps[end]!,
          cutSpanHash,
          cardText: pl.checkpointText,
          pointerOnly: false,
          savedTokens: Math.max(0, delta),
          rewriteTokens: afterTok + suffixTok,
          triggerType: "stage-fold",
          stepEndSeq: end,
          createdAt: nowMs,
        };
        // stage-fold cuts never participate in edge-only cut replay. Their archive is
        // already saved under fold:<target> by MCP, so record the cut ledger entry only
        // after all spans have been verified on the surface.
        if (correction) next.splice(end + 1, 0, ...replacement);
        else {
          evidence?.replace(span, replacement[0]!, cutRec);
          next.splice(sIdx, end - sIdx + 1, ...replacement);
        }
        cutRecsToRecord.push(cutRec);
      }
      // The store and old readers expect nonnegative individual rows. Settle
      // signed DSH deltas once per tool call, before any history pagination.
      for (const row of cutRecsToRecord) {
        if (!growth) break;
        const absorbed = Math.min(growth, row.savedTokens);
        row.savedTokens -= absorbed;
        growth -= absorbed;
      }
      store.bindStageFold(pending.foldId, cutRecsToRecord);
      working.splice(0, working.length, ...next);
      for (const cutRec of cutRecsToRecord) {
        savings?.cut(cutRec);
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

interface EvaluatedGeminiChunk {
  startIdx: number;
  endIdx: number;
  backupSpan: GeminiContent[];
  tokens: number;
  after: number;
  keptTokens: number;
  prefix: number;
  card: BuiltCardResult;
  cutId: string;
  cutSpanHash: string;
  reminders: GeminiContent[];
  pointerOnly: boolean;
  todoSplit?: boolean;
  toolNames: string[];
  hasError: boolean;
  toolMessages: Array<{
    toolCallId: string;
    rawCallBinding?: string;
    resultOrdinal?: number;
    isError: boolean;
    missingRaw: boolean;
    content: Array<{ type: "text"; text: string }>;
  }>;
}

// The wire contains no turn/end events. A final assistant answer followed by
// another user task closes the previous tool rounds. A user interruption
// without that answer is not proof of completion.
function completedHistory(
  working: GeminiContent[], projection: ReturnType<typeof createGeminiDshSession>,
) {
  const historicalEvents = [];
  const originals = new Set<string>();
  const pairedIds = new Set([...projection.pairing.responseCallByPart.values()].map(call => call.originalId));
  const seen = new Set<string>();
  let answer;
  for (const event of projection.events) {
    const message = working[event.workingIndex]!;
    if (event.type === "user/message") {
      if (!isRealUserPrompt(message)) continue;
      if (answer) {
        historicalEvents.push({ type: "turn/end", seq: answer.seq,
          data: { turn: answer.turn, reason: { kind: "completed" } } });
      }
      answer = undefined;
    } else if (event.type === "assistant/message") {
      const complete = !event.data.interrupted && !hasFunctionCall(message) &&
        message.parts.some(p => !p.thought && p.text?.trim());
      answer = complete && !projection.session._indexEventAfterUnbalanced(event.seq) ? event : undefined;
    } else if (event.type === "tool/result") {
      answer = undefined;
      const result = event.data.message as { toolCallId: string; content: Array<{ text: string }> };
      const id = result.toolCallId;
      const text = result.content[0]?.text;
      // The original must be available for the atomic cut + raw write.
      if (seen.has(id)) originals.delete(id);
      else if (text && pairedIds.has(id) && validArchiveId("ingress", id) && !hasPruneMarker(text)) originals.add(id);
      seen.add(id);
    }
  }
  return { historicalEvents, canRestoreHistorical: (id: string) => originals.has(id) };
}

// Hooks identify the parent turn, not an exact tool sequence. Verify both
// anchors against the submitted history before replay can replace either one.
function subagentHistory(
  children: CheckpointState["childAgents"], working: GeminiContent[], observed: string[],
) {
  if (!children?.length) return;
  const turns = new Map<string, number>();
  const rows = new WeakMap<GeminiContent, number>();
  for (const [index, message] of working.entries()) {
    if (isRealUserPrompt(message)) turns.set(index + ":" + observed[index], turns.size + 1);
    rows.set(message, Math.max(1, turns.size));
  }
  const events = [];
  for (const child of children) {
    const start = child.startAnchor && turns.get(child.startAnchor);
    if (!start) continue;
    const end = child.settled?.anchor && turns.get(child.settled.anchor);
    if (child.settled && (!end || end < start)) continue;
    events.push({ type: "subagent/catalog", data: {
      turn: start, childId: child.id, name: child.name, mode: "unknown",
    } });
    if (end) events.push({ type: "user/message", data: {
      turn: end, source: { kind: "subagent-settled", senderSessionId: child.id, stopReason: child.settled?.reason },
    } });
  }
  if (events.length) return { rows, jobs: collectJobs(events) };
}

function selectNewestGeminiChunk(
  working: GeminiContent[],
  options: Selection & {
    reprojected: boolean;
    cardUsage: boolean;
    systemMessage?: ReturnType<typeof measureHeader>["systemMessage"];
    conversationKey: string;
    restoreOriginals: (contents: GeminiContent[]) => GeminiContent[];
    children: ReturnType<typeof subagentHistory>;
  }
): EvaluatedGeminiChunk | null {
  if (working.length === 0) {
    if (options.diagnostics) options.diagnostics.subReason = "invalid-surface";
    return null;
  }
  const key = options.conversationKey;
  const projection = createGeminiDshSession(working, key, options.systemMessage);
  // Keep the surface price of the submitted excerpt. Feed the selector only
  // verified evidence, as in rawExcerptText, and keep missing originals out
  // of the card while retaining their visible text in the cut archive.
  const restored = options.restoreOriginals(working);
  if (restored !== working) {
    for (const event of projection.events) {
      if (event.type !== "tool/result") continue;
      const message = event.data.message as { content: Array<{ text: string }> };
      const block = message.content[0]!;
      if (!hasPruneMarker(block.text)) continue;
      const part = restored[event.workingIndex]!.parts[Number(event.data.resultPartIndex)]!;
      const full = formatFunctionResponseBody(part.functionResponse?.response ?? {});
      block.text = hasPruneMarker(full) ? "" : full;
    }
  }
  // Reuse DSH's lazy indexes. A committed cut can renumber anonymous calls
  // and job ranges, while a restored excerpt can reveal a job receipt.
  const { children } = options;
  if (children) {
    // DSH compares the turn of a card's source rows to the job's start and
    // end turns. A mixed row finishes the previous turn before starting one.
    for (const event of projection.events) {
      const row = working[event.workingIndex];
      const turn = row && children.rows.get(row);
      if (!turn) continue;
      event.data.turn = event.type === "tool/result" && isMixedToolResponse(row)
        ? Math.max(1, turn - 1) : turn;
    }
  }
  const jobs = options.reprojected || restored !== working ? collectJobs(projection.events) : options.jobs;
  const selected = upstreamSelectNewestChunk(
    projection.session,
    { ...projection.measurement, totalTokens: options.totalTokens },
    key,
    {
      settings: options.settings,
      cardUsage: options.cardUsage,
      ...(options.engine === "local" && options.drain ? completedHistory(working, projection) : {}),
      midTurn: options.midTurn,
      protectRecentTurns: options.protectRecentTurns,
      retainedTables: options.retainedTables,
      engine: options.engine,
      totalTokens: options.totalTokens,
      drain: options.drain,
      calls: options.reprojected ? projection.calls : options.calls,
      jobs: children ? jobs.concat(children.jobs) : jobs,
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
  if (spanSlice.some(isMixedToolResponse)) {
    if (options.diagnostics) options.diagnostics.subReason = "mixed-tool-response";
    return null;
  }
  return {
    ...archiveSpan(working, restored, projection.pairing, key, startIdx, endIdx),
    tokens: selected.tokens, after: selected.after, keptTokens: selected.keptTokens, prefix: selected.prefix,
    card: selected.card, pointerOnly: Boolean(selected.pointerOnly), todoSplit: Boolean(selected[TODO_SPLIT]),
  };
}

function archiveSpan(
  working: GeminiContent[], restored: GeminiContent[], pairing: ReturnType<typeof pairToolResponses>,
  key: string, startIdx: number, endIdx: number,
) {
  const toolNames = new Set<string>();
  const toolMessages: EvaluatedGeminiChunk["toolMessages"] = [];
  let hasError = false;
  for (let idx = startIdx; idx <= endIdx; idx++) {
    const m = restored[idx]!;
    for (const [partIndex, p] of m.parts.entries()) {
      if (p.functionCall) toolNames.add(p.functionCall.name);
      if (p.functionResponse) {
        const text = formatFunctionResponseBody((p.functionResponse.response ?? {}) as Record<string, unknown>);
        const failed = isToolFailure(text, isGeminiToolError(p.functionResponse.response));
        if (failed) hasError = true;
        toolNames.add(p.functionResponse.name);
        const call = pairing.responseCallByPart.get(idx + ":" + partIndex);
        if (!call?.originalId) continue;
        const issued = working[call.index]!.parts.find(part => part.functionCall?.id?.trim() === call.originalId)?.functionCall;
        // Every occurrence contributes evidence. Only the completed set of
        // pointers can be deduplicated, since a later result may be a preview.
        const missingRaw = hasPruneMarker(text);
        toolMessages.push({
          toolCallId: call.originalId, missingRaw, content: [{ type: "text", text }],
          rawCallBinding: issued && rawCallBinding(issued.name, issued.args),
          isError: isGeminiToolError(p.functionResponse.response),
          resultOrdinal: working[idx]!.parts[partIndex]![RESULT_ORDINAL],
        });
      }
    }
  }

  // Commit prices the exact archive pointer and retained reminders together.
  const cutSpanHash = committedSpanHash(working, startIdx, endIdx);
  const cutId = `c_${sha256Hex(JSON.stringify([key, cutSpanHash])).slice(0, 12)}`;
  const reminders = cutSpanHash.startsWith("v3:") ? working.slice(startIdx, endIdx + 1).filter(isFoldReminder) : [];

  return {
    startIdx,
    endIdx,
    backupSpan: restored.slice(startIdx, endIdx + 1),
    cutId, cutSpanHash, reminders,
    toolNames: [...toolNames],
    hasError,
    toolMessages,
  };
}

// Use the upstream pairing and open-TODO checks. A host interruption can
// leave an unfinished tail, which must stay byte-for-byte on the request.
function recoverableTools(working: GeminiContent[], keepRounds: number) {
  const groups = buildSurfaceGroups(working, fingerprintContent, estimateContentTokens);
  const tools = groups.filter(group => group.kind === "work" && group.tool);
  const ranges: Array<{ start: number; end: number }> = [];
  for (const group of tools.slice(0, -Math.max(1, keepRounds))) {
    const { startIdx: start, endIdx: end } = group;
    if (!group.complete || start >= end || group.messages.some(message => message.isError)) continue;
    const span = working.slice(start, end + 1);
    if (span.some(m => m.interrupted || isMixedToolResponse(m) || isCheckpointMessage(m).isCheckpoint)) continue;
    if (span[0]!.parts.some(part => part.functionCall
      ? !part.functionCall.id || isSpineContextTool(part.functionCall.name)
      : typeof part.text !== "string" || (!part.thought && !!part.text.trim()))) continue;
    const receipts = span.slice(1).flatMap(message => message.parts);
    if (receipts.length !== group.toolCallCount || receipts.some(part => {
      const result = part.functionResponse;
      const body = result?.response;
      return !result?.id || !body || "parts" in result || "parts" in body ||
        "inlineData" in body || "fileData" in body || "inlineData" in part || "fileData" in part;
    })) continue;
    const previous = ranges.at(-1);
    if (previous && previous.end + 1 === start) previous.end = end;
    else ranges.push({ start, end });
  }
  return ranges;
}

export interface LocalCutOutcome {
  firstStepInstructions?: boolean;
  payload: DualProtocolGeminiPayload;
  requestFingerprint?: string;
  checkpointId?: string;
  officialBackupRef?: string;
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
  retryHistory?: () => LocalCutOutcome | undefined;
  skipReason?: string;
}

function replayFirstStepPrefix(working: GeminiContent[], commit: FirstStepPrefixCommit | null): boolean {
  if (!commit) return false;
  const { userFp, hostCount, hostFps } = commit;
  if (
    hostCount <= 0 ||
    working.length < 1 + hostCount ||
    (fingerprintContent(working[0]!) !== userFp && rawFingerprintContent(working[0]!) !== userFp)
  ) return false;
  if (!working.slice(1, 1 + hostCount).every((message, i) =>
    isStablePrefix(message) && (!hostFps || hostFps[i] === fingerprintContent(message)))) return false;
  const task = working.shift()!;
  working.splice(hostCount, 0, task);
  return true;
}

// Legacy entries contain only the original span digest. New entries also
// distinguish identical tool rounds on different branches of the session.
function locateCommittedSpan(working: GeminiContent[], fps: string[], cut: SpineCutRecord, format = currentFormat) {
  const binding = cut.cutSpanHash!.split(":");
  if (binding[0] === "v3") {
    if (binding.length !== 5) return;
    const [start, end, count] = binding.slice(1, 4).map(Number) as [number, number, number];
    const { positions, fingerprints } = foldEvents(working, fps, format);
    if (![start, end, count].every(Number.isSafeInteger) || start < 0 || end < start ||
        end >= count || count > positions.length ||
        (cut.triggerType !== "stage-fold" && end + 1 !== count)) return;
    const startIdx = positions[start]!;
    const endIdx = positions[end]!;
    // Regrouping can move a result across wire boundaries. Never remove
    // unrelated parts of a message that straddles either end of the range.
    if (positions[start - 1] === startIdx || positions[end + 1] === endIdx ||
        positions[count - 1] === positions[count] ||
        sha256Hex([start, end, ...fingerprints.slice(0, count)].join(",")) !== binding[4]) return;
    return { startIdx, endIdx, through: positions[count - 1]! };
  }
  const bound = binding[0] === "v2";
  function startFor(end: number) {
    if (fps[end] !== cut.endMsgFp) return -1;
    if (bound) {
      const start = end + 1 - Number(binding[1]);
      if (start < 0 || start > end || fps[start] !== cut.startMsgFp ||
          predecessorHash(working, start, fps, format.isHost) !== binding[2]) return -1;
      const span = working.slice(start, end + 1);
      const boundSpan = format === rawFormat ? span : span.map(normalizeContentForFingerprint);
      return computeCutSpanHash(boundSpan, true) === binding[3] ? start : -1;
    }
    for (let i = end; i >= 0; i--) {
      if (fps[i] === cut.startMsgFp && computeCutSpanHash(working.slice(i, end + 1)) === cut.cutSpanHash &&
          !working.slice(0, i).some(msg => isCheckpointMessage(msg).native)) return i;
    }
    return -1;
  }
  const preferred = startFor(cut.stepEndSeq);
  if (preferred >= 0) return { startIdx: preferred, endIdx: cut.stepEndSeq, through: cut.stepEndSeq };
  let found;
  for (let endIdx = 0; endIdx < fps.length; endIdx++) {
    const startIdx = startFor(endIdx);
    if (startIdx < 0) continue;
    if (found) return undefined;
    found = { startIdx, endIdx, through: endIdx };
  }
  return found;
}

function replayCommittedCuts(
  working: GeminiContent[], store: ISpineStore, conversationKey: string, savings?: RequestSavings,
  evidence?: ReturnType<typeof trackReplacements>,
): number {
  let inherited = 0;
  const own = store.listCuts(conversationKey);
  const fork = forkReplay(store, conversationKey);
  if (!fork && !own.length) return 0;
  const bindings = store.updateCheckpoint(conversationKey, state => state.replayBindings) ?? {};
  const learned: Record<string, string> = {};
  if (fork) {
    // Apply the parent ledger to a private copy of the shared prefix only.
    // Never let a grouped response straddle the verified fork boundary.
    const { positions } = foldEvents(working, working.map(fingerprintContent));
    const sharedEvents = Math.min(fork.events, positions.length);
    const end = positions[sharedEvents - 1];
    if (end !== undefined && positions[sharedEvents] !== end) {
      const shared = working.slice(0, end + 1);
      const previous = store.updateCheckpoint(fork.parentId, state => state.replayBindings);
      const accepted: SpineCutRecord[] = [];
      const count = replayLedger(shared, fork.cuts, { ...previous, ...bindings }, learned, undefined, undefined,
        (cut, ref) => {
          if (!fork.authorize(cut, ref)) return false;
          accepted.push(cut);
          return true;
        });
      if (count && fork.commit()) {
        working.splice(0, end + 1, ...shared);
        for (const cut of accepted) savings?.cut(cut);
        inherited = count;
      }
    }
  }
  const applied = replayLedger(working, own, bindings, learned, savings, evidence);
  if (Object.keys(learned).length) {
    store.updateCheckpoint(conversationKey, state => {
      state.replayBindings = { ...state.replayBindings, ...learned };
    });
  }
  return inherited + applied;
}

function replayLedger(
  working: GeminiContent[], priorCuts: SpineCutRecord[], bindings: Record<string, string>,
  learned: Record<string, string>, savings?: RequestSavings,
  evidence?: ReturnType<typeof trackReplacements>,
  authorize?: (cut: SpineCutRecord, refId: string) => boolean,
): number {
  if (!priorCuts.length) return 0;
  let replayedCuts = 0;
  const fps = working.map(fingerprintContent);
  let rawFps: string[] | undefined;
  let legacyFps: string[] | undefined;
  const present = new Set(working.map(isCheckpointMessage).map(cp => cp.compactionId).filter(Boolean));

  for (const cut of priorCuts) {
    if (!cut.cutSpanHash) continue;
    const id = cut.triggerType === "stage-fold"
      ? isCheckpointMessage({ role: "user", parts: [{ text: cut.cardText }] }).foldId : cut.cutId;
    if (id && present.has(id)) continue;
    const modern = /^v[23]:/.test(cut.cutSpanHash);
    let location = locateCommittedSpan(
      working,
      modern ? fps : (legacyFps ??= working.map(legacyFingerprint)),
      cut,
    );
    const verified = bindings[cut.cutSpanHash];
    if (!location && modern && verified?.startsWith("v3:")) {
      location = locateCommittedSpan(working, fps, { ...cut, cutSpanHash: verified });
    }
    // Preserve replay compatibility for cuts committed before volatile
    // <USER_SETTINGS_CHANGE> suffixes were stripped from canonical fingerprints.
    let matchedRaw = false;
    if (!location && modern) {
      rawFps ??= working.map(rawFingerprintContent);
      if (rawFps.some((fp, i) => fp !== fps[i])) {
        location = locateCommittedSpan(working, rawFps, cut, rawFormat);
        matchedRaw = !!location;
      }
    }
    if (!location) continue;
    const { startIdx, endIdx } = location;
    const targetSpan = working.slice(startIdx, endIdx + 1);
    const append = cut.triggerType === "stage-fold" && cut.cutId.includes("_append_");
    if (!append && targetSpan.some(isMixedToolResponse)) continue;
    if (authorize && (!id || !authorize(cut, (cut.triggerType === "stage-fold" ? "fold:" : "cut:") + id))) continue;
    if (matchedRaw && (cut.triggerType !== "stage-fold" || cut.cutSpanHash.startsWith("v3:"))) {
      const normalized = committedSpanHash(working, startIdx, endIdx, location.through);
      if (normalized.startsWith("v3:")) learned[cut.cutSpanHash] = normalized;
    }
    const replacement = buildReplacementMessages(targetSpan, cut.cardText);
    legacyFps = undefined;
    if (append) {
      // A prior wire projection may carry an ephemeral notice on the
      // correction itself. Its durable fold identity still matches.
      const following = working[endIdx + 1];
      const original = isCheckpointMessage(replacement[0]!);
      if (!following || !original.foldId || isCheckpointMessage(following).foldId !== original.foldId) {
        working.splice(endIdx + 1, 0, ...replacement);
        fps.splice(endIdx + 1, 0, ...replacement.map(fingerprintContent));
        rawFps?.splice(endIdx + 1, 0, ...replacement.map(rawFingerprintContent));
      }
    } else {
      if (cut.cutSpanHash.startsWith("v3:")) replacement.push(...targetSpan.filter(isFoldReminder));
      evidence?.replace(targetSpan, replacement[0]!, cut);
      working.splice(startIdx, endIdx - startIdx + 1, ...replacement);
      fps.splice(startIdx, endIdx - startIdx + 1, ...replacement.map(fingerprintContent));
      rawFps?.splice(startIdx, endIdx - startIdx + 1, ...replacement.map(rawFingerprintContent));
    }
    savings?.cut(cut);
    replayedCuts++;
  }
  return replayedCuts;
}

export function applyGeminiLocalCuts(
  payload: DualProtocolGeminiPayload, settings: LiveCompactSettings, store: ISpineStore,
  urlPath?: string, nowMs?: number, onGatewayLease?: (session: string, until: number) => void,
  leaseOwner?: { pid: number; instance: string },
): LocalCutOutcome;
export function applyGeminiLocalCuts(
  payload: DualProtocolGeminiPayload, settings: LiveCompactSettings, store: ISpineStore,
  urlPath: string, nowMs: number, onGatewayLease: (session: string, until: number) => void,
  leaseOwner: { pid: number; instance: string } | undefined, mode: "bridge", signal?: AbortSignal,
  savings?: RequestSavings,
): LocalCutOutcome | Promise<LocalCutOutcome>;
export function applyGeminiLocalCuts(
  payload: DualProtocolGeminiPayload,
  settings: LiveCompactSettings,
  store: ISpineStore,
  urlPath = "",
  nowMs = Date.now(),
  onGatewayLease?: (session: string, until: number) => void,
  leaseOwner?: { pid: number; instance: string },
  mode?: "bridge",
  signal?: AbortSignal,
  savings?: RequestSavings,
): LocalCutOutcome | Promise<LocalCutOutcome> {
  signal?.throwIfAborted();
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

  const { header, tokens: headerTokens, systemMessage } = measureHeader(payload, activeModel, urlPath);
  const conversationKey = settings.standDown ? "stand-down" : resolveAndBindConversationKey(payload, origContents, store);
  if (settings.standDown || conversationKey === "session-empty") {
    const tok = headerTokens + surfaceTokens(origContents);
    if (settings.standDown) {
      logSpineDecisionJsonl(settings.shadowDir, {
        conversationKey, phase: "cut-skip", result: "skipped", reason: "stand-down", tokensBefore: tok,
      });
    }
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
      skipReason: conversationKey,
    };
  }
  settings = effectiveSessionSettings(settings, conversationKey);
  const paused = isPaused(settings);
  const sess = paused ? store.getSessionState(conversationKey, settings.mode)
    : store.touchGatewayLease(conversationKey, 600_000, settings.mode, leaseOwner);
  if (!paused) onGatewayLease?.(sess.conversationId, sess.gatewayActiveUntil);
  savings?.begin(sess, activeModel);

  // Hydrate upstream `PolicyController` + `SessionEstimators` upfront so persistent `firstStepPrefixCommit`
  // and `observedModelFps` are available immediately.
  const provider = requestProvider(payload, urlPath);
  const codeAssist = isCodeAssistRequest(payload, urlPath);
  // A direct projection has no HTTP route. Its AGY fold grant can be
  // delivered with the same conversation in a Code Assist envelope.
  const suppliedProvider = payload.provider ?? payload.request?.provider;
  const foldProvider = suppliedProvider || urlPath ? provider : "antigravity";
  const replayGuard = bindRequestGuard(origContents, settings, activeModel, payload, conversationKey);
  const guard = replayGuard.reason;
  const penro = hydratePenroRuntime(
    settings,
    activeModel,
    contextWindow,
    env.maxOutputTokens,
    sess.penroStateJson,
    "wire",
    { provider, codeAssist, foldProvider, appendOnly: Boolean(guard) },
  );

  const detection = detectNativeCompaction(payload);
  const auxiliary = detection.kind === "native-compaction" || payload.requestType === "checkpoint";
  const attachment = leaseOwner?.instance ?? "direct";
  function checkAttachment() {
    if (!leaseOwner) return;
    signal?.throwIfAborted();
    if (sessionAttachment(store, conversationKey) !== attachment) throw Error("Superseded Bridge attachment");
  }
  const previousAttachment = auxiliary ? undefined
    : recordL3Diagnostics(store, conversationKey, { requests: 1 }, attachment);
  if (!auxiliary && codeAssist && mode === "bridge") {
    observeBridgeFork(store, conversationKey);
  }
  // A Hook may have issued the notice for this very HTTP generation.
  // Preserve its grant until the normal route and surface checks run.
  const handoff = previousAttachment === "hook" || previousAttachment === "direct";
  if (previousAttachment && (paused || !handoff)) {
    penro.grant = null;
    penro.deferredGrant = undefined;
    penro.noticeFingerprint = undefined;
    penro.foldRejections = undefined;
  }
  if (paused) {
    const reason = settings.enabled === false ? "session-disabled" : "frozen";
    const beforeTokens = headerTokens + surfaceTokens(origContents);
    // Summary prompts belong to an auxiliary request, even during a pause.
    if (auxiliary) {
      return {
        payload, conversationKey, activeModel, replayedCuts: 0, newCuts: 0, stageFoldsBound: 0,
        stageFoldNoticeAttached: false, beforeTokens, afterTokens: beforeTokens, skipReason: reason,
      };
    }
    const working = cloneContents(origContents);
    const tagged = !guard && projectOfficialBackups(store, conversationKey, working);
    const reordered = !guard && replayFirstStepPrefix(working, penro.firstStepPrefixCommit);
    // Remember which messages passed during the pause. On resume they must
    // not feed file-reuse observations or count as new assistant steps.
    const fingerprints = working.map(observationFingerprint);
    const submitted = projectionKey(working, working.map(fingerprintContent));
    const delayed = penro.observedProjection?.prepared.startsWith(submitted + ",");
    const alternate = alignProjection(penro, working, submitted, fingerprints);
    const accepted = !delayed && acceptObservationHistory(penro, working, fingerprints);
    if (accepted) {
      const user = changedUserIndex(penro, working, fingerprints, sess.lastTurnAnchorFp);
      observeAssistantSteps(penro, working, fingerprints, settings.shadowDir, user, isRealUserPrompt);
      if (user !== undefined) {
        sess.lastTurnAnchorFp = user + ":" + fingerprints[user];
        sess.lastMidTurnAttemptStep = sess.stepCountEst - MID_TURN_STEP_GAP;
        penro.midTurnCharges = [];
        penro.midTurnAfterTokens = null;
      }
    }
    const previewed = applyBridgeIngress(working, sess, settings, store, undefined, undefined, savings);
    if (savings && (previewed || tagged)) savings.beforeHistory = headerTokens + surfaceTokens(working);
    const replayedCuts = guard ? 0 : replayCommittedCuts(working, store, conversationKey, savings);
    if (accepted) {
      const prepared = replayedCuts ? projectionKey(working, working.map(fingerprintContent)) : alternate;
      penro.observedProjection = prepared ? { submitted, prepared } : undefined;
    }
    const changed = tagged || reordered || previewed || replayedCuts > 0;
    const afterTokens = changed ? headerTokens + surfaceTokens(working) : beforeTokens;
    // Bind the response to this request without providing a calibration
    // baseline to the active policy when compression resumes.
    penro.wireFingerprint = sha256Hex(reason + header + sha256Hex(fingerprints.join(",")));
    penro.meteredRequest = undefined;
    const stats = penro.state ??= {};
    stats.peakTokens = Math.max(stats.peakTokens ?? 0, afterTokens);
    sess.totalTokensEst = afterTokens;
    sess.surfaceGroupsJson = JSON.stringify(buildSurfaceGroups(working, fingerprintContent, estimateContentTokens));
    sess.penroStateJson = serializePenroRuntime(penro);
    store.upsertSessionState(sess);
    logSpineDecisionJsonl(settings.shadowDir, {
      conversationKey, phase: "cut-skip", trigger: hasFunctionResponse(origContents.at(-1)!) ? "mid-turn" : "turn-end",
      result: "skipped", reason, tokensBefore: beforeTokens, tokensAfter: afterTokens,
    });
    return {
      payload: changed ? replacePayloadContents(payload, env.isCodeAssistV1Internal, working) : payload,
      conversationKey, activeModel, replayedCuts, newCuts: 0, stageFoldsBound: 0,
      requestFingerprint: penro.wireFingerprint,
      stageFoldNoticeAttached: false, beforeTokens, afterTokens, skipReason: reason,
    };
  }

  // A native summary is an auxiliary model call. Do not count it as a turn,
  // arm a fold grant, or let its usage supersede ordinary generation usage.
  if (auxiliary) {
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
    const { preSlim, retryEligible } = officialSummaryPlan(historyTokens, contextWindow);

    // Both paths require a verified, immutable original before substituting a card.
    const restored = restoreSummaryHistory(detection.history, store, sess);
    const rawText = shadowFileBody(conversationKey, JSON.stringify(restored));
    if (Buffer.byteLength(rawText) > settings.shadowMaxBytes) {
      return { ...outcome, skipReason: "native-summary-backup-failed" };
    }
    const refId = "cut:official_" + sha256Hex(rawText).slice(0, 24);
    const backup = store.saveBlob({
      conversationId: conversationKey, refId,
      kind: "cut", toolName: "native-compaction", rawText,
      meta: mode === "bridge" ? { officialBackup: true } : undefined,
    });
    if (!backup.ok) return { ...outcome, skipReason: "native-summary-backup-failed" };
    outcome.officialBackupRef = refId;
    outcome.checkpointId ??= sha256Hex(refId + "\0" + (payload.requestId ?? ""));
    // AGY chooses the summary model. Only use a previous protected budget
    // when that exact route is still active and the host supplied no cap.
    const previousRoute = penro.meteredRequest?.guardedRequest;
    const target = { provider, model: activeModel };
    const protectedRoute = previousRoute && settings.auto !== false && settings.appendOnlyReasoningGuard !== "off" &&
      previousRoute.provider === target.provider && previousRoute.model === target.model &&
      previousRoute.contextWindow === contextWindow && Number.isSafeInteger(previousRoute.maxTokens) &&
      previousRoute.maxTokens >= 0 && previousRoute.maxTokens < contextWindow;
    const engine = pressureEngine(settings, () => Boolean(protectedRoute));
    const reserve = protectedRoute ? previousRoute.maxTokens : 0;
    const budget = summaryPressureBudget(engine, target, contextWindow, reserve);
    const body = env.isCodeAssistV1Internal ? summary.payload.request : summary.payload;
    if (payload.requestType === "checkpoint" && budget.adjusted && budget.maxTokens > 0 &&
        Math.max(historyTokens, penro.latest) >= budget.thresholdTokens && body &&
        body.generationConfig?.maxOutputTokens === undefined) {
      const generationConfig = { ...body.generationConfig, maxOutputTokens: budget.maxTokens };
      outcome.payload = env.isCodeAssistV1Internal
        ? { ...summary.payload, request: { ...body, generationConfig } }
        : { ...summary.payload, generationConfig };
    } else {
      outcome.payload = summary.payload;
    }
    if (summary.mode === "passthrough") {
      if (!preSlim && !retryEligible) return outcome;
      const slim = (): LocalCutOutcome => {
        if (!preSlim && store.getScopedBlob(refId, conversationKey, false)?.sha256 !== backup.sha256) {
          return { ...outcome, skipReason: "native-summary-backup-failed" };
        }
        // An explicit overflow can reveal a lower effective limit than the
        // catalog window. Keep the single retry below the rejected input.
        const limit = preSlim ? contextWindow : Math.min(contextWindow, historyTokens);
        // Keep whole recent turns within the original half-window budget.
        // A late tool receipt may cross a user interruption.
        const retention = preSlim ? budget : summaryPressureBudget(engine, target, limit, 0);
        const retain = Math.min(Math.floor(limit / 4), retention.retainTokens);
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
        const keptTokens = surfaceTokens(kept);
        const tools = payload.request?.tools ?? payload.tools;
        const priorInput = payload.request?.inputTokens ?? payload.inputTokens;
        const { slimTokens, inputTokens, ...history } = compactSummaryHistory(
          detection.history.slice(0, keepFrom), limit - 2 * keptTokens, tools,
          typeof priorInput === "number" ? priorInput : undefined,
        );
        const contents = [history, ...kept, ...detection.tail];
        const suffixTokensSent = keptTokens + surfaceTokens(detection.tail);
        const afterTokens = headerTokens + slimTokens + suffixTokensSent;
        if (afterTokens >= beforeTokens) return outcome;
        const shortened = replacePayloadContents(outcome.payload, env.isCodeAssistV1Internal, contents);
        // The host appends the retained turns and native instructions to DSH's priced input.
        const request = env.isCodeAssistV1Internal ? shortened.request : undefined;
        if (inputTokens !== undefined) {
          if (payload.inputTokens !== undefined) shortened.inputTokens = inputTokens + suffixTokensSent;
          if (request?.inputTokens !== undefined) request.inputTokens = inputTokens + suffixTokensSent;
        }
        return {
          ...outcome, afterTokens, skipReason: "native-summary-pre-slim",
          payload: shortened,
        };
      };
      return preSlim ? slim() : { ...outcome, retrySummary: slim };
    }
    const sent = extractProtocolEnvelope(summary.payload).contents!;
    return {
      ...outcome, thunderMode: summary.mode,
      afterTokens: headerTokens + surfaceTokens(sent),
    };
  }

  updateRequestGuard(penro, settings, conversationKey, guard);
  function onReplacement() {
    if (settings.statelessResponsesRoutes?.length) {
      updateRequestGuard(penro, settings, conversationKey, replayGuard.afterReplacement());
    }
  }
  setFoldProvider(penro, foldProvider);
  const route = resolveRequestEngine(settings, codeAssist, provider, penro.observedCache);
  const config = { provider, model: env.activeModel, maxTokens: env.maxOutputTokens, contextWindow };
  const guardedRequest = guard && env.activeModel && env.maxOutputTokens !== undefined
    ? { provider, model: env.activeModel, maxTokens: env.maxOutputTokens, contextWindow } : undefined;
  const session = { requestHeader: () => ({ config }), requestContext: () => config };
  settings = { ...settings, engine: route.engine };
  let working = cloneContents(origContents);
  if (!guard) projectOfficialBackups(store, conversationKey, working);
  // A previously emitted notice is an ephemeral prompt, not another
  // history node. Only remove the exact notice issued for this session.
  const issuedNotice = (penro.grant ?? penro.deferredGrant)?.notice;
  if (!guard && issuedNotice && working.length > 1 && isPluginInjectedNotice(working.at(-1)!) &&
      working.at(-1)!.parts[0]!.text === issuedNotice) working.pop();
  // PreInvocation can observe the first user line before the first model call.
  const isFirstObservedStep = !penro.wireFingerprint && !sess.lastTurnAnchorFp && penro.steps === 0;
  const firstStep = penro.steps === 0 && !working.some(message => message.role === "model");
  // Explicit subagents record inheritance in the parent catalog, outside fork lineage.
  const seeded = firstStep && (Boolean(store.getForkLineage(conversationKey)) ||
    store.updateCheckpoint(conversationKey, state => state.parentAgent?.seeded === true));
  if (!guard && settings.firstStepPrefix && isFirstObservedStep && working.length <= 5 && isRealUserPrompt(working[0]!)) {
    penro.firstStepPrefixCommit = firstStepCommit(working, conversationKey, seeded, fingerprintContent, signal);
  }
  const reordered = !guard && replayFirstStepPrefix(working, penro.firstStepPrefixCommit);
  const firstStepInstructions = firstStep && !seeded && working.filter(isRealUserPrompt).length === 1
    ? reordered || (isStablePrefix(working[0]!) && working.findIndex(isRealUserPrompt) > 0)
    : undefined;

  // Identify delayed prefixes before a summary can reset either cursor.
  const fingerprints = working.map(fingerprintContent);
  const observed = working.map((msg, index) => isMixedToolResponse(msg) ? observationFingerprint(msg) : fingerprints[index]!);
  const submitted = projectionKey(working, fingerprints);
  const earlierProjection = penro.observedProjection?.prepared.startsWith(submitted + ",");
  const alternate = alignProjection(penro, working, submitted, observed);
  const delayed = earlierProjection || !acceptObservationHistory(penro, working, observed);
  const official = delayed ? null : findOfficialCompactionInfo(working);
  // A distinct, successful checkpoint request can produce the exact same
  // text at the exact same position. Consume that confirmation just once.
  const summaryText = official && origContents[official.index]?.parts[0]?.text;
  const summaryHash = summaryText ? sha256Hex(summaryBody(summaryText)) : undefined;
  const pendingCheckpoint = !delayed && penro.checkpoint?.pending === true;
  const confirmed = pendingCheckpoint && (!official || !penro.checkpoint?.summaryHash ||
    penro.checkpoint.summaryHash === summaryHash);
  const receipt = penro.checkpoint && "receipt:" + penro.checkpoint.id;
  // Some AGY requests omit the summary wrapper. Require both a successful
  // Bridge receipt and a completed host CHECKPOINT for that receipt.
  const transcriptConfirmed = !official && confirmed && store.updateCheckpoint(conversationKey, state =>
    state.bridgeCheckpoint === penro.checkpoint?.id && state.awaitingTranscript === false &&
    (!state.nativeReplacement || state.nativeReplacement.receipt === penro.checkpoint?.id) &&
    Number.isSafeInteger(state.checkpointStep));
  let nativeCompacted = transcriptConfirmed;
  if (official && (confirmed || (!pendingCheckpoint && official.fp !== sess.lastSeenOfficialCompactionFp))) {
    let realUsersAfterOfficial = 0;
    for (let k = official.index + 1; k < origContents.length; k++) {
      if (isRealUserPrompt(origContents[k]!)) realUsersAfterOfficial++;
    }
    const isOldRestoredBaseline = isFirstObservedStep && realUsersAfterOfficial >= 2;
    const marker = fingerprintContent(origContents[official.index]!);
    const previousMarker = sess.lastSeenOfficialCompactionFp;
    const previousIndex = origContents.slice(0, official.index).filter(msg => !isFoldReminder(msg)).length;
    const legacyBaseline = previousMarker === marker || previousMarker === official.index + ":" + marker ||
      previousMarker === previousIndex + ":" + marker;
    const countedByTranscript = receipt && sess.lastSeenOfficialCompactionFp === receipt;
    nativeCompacted = confirmed || (!isOldRestoredBaseline && !legacyBaseline && !countedByTranscript);
    sess.lastSeenOfficialCompactionFp = official.fp;
  } else if (transcriptConfirmed && receipt) {
    sess.lastSeenOfficialCompactionFp = receipt;
  }
  if (nativeCompacted) {
    const count = store.updateCheckpoint(conversationKey, state =>
      recordReplacement(state, sess, penro.state?.nativeCompactions ?? 0, {
        wire: sess.lastSeenOfficialCompactionFp,
        receipt: confirmed ? penro.checkpoint?.id : undefined,
        summaryHash,
      }));
    if (penro.checkpoint) penro.checkpoint.pending = false;
    sess.skipNextCutForOfficialCompaction = true;
    sess.lastOfficialCompactionMs = nowMs;
    observeNativeCompaction(penro, count);
    sess.prevMeasuredTokens = 0;
  }

  const prefix = sha256Hex(fingerprints.join(","));
  const wireFingerprint = sha256Hex(header + prefix);
  const priorGrant = penro.grant;
  const baseTokens = headerTokens + usageAdjustment(penro, header, fingerprints, working);
  if (savings) savings.previousPrompt = penro.usageAnchor?.prompt;
  const beforeTokens = baseTokens + surfaceTokens(working);
  const telemetry = penro.state ??= {};
  telemetry.peakTokens = Math.max(telemetry.peakTokens ?? 0, beforeTokens);
  if (alternate && priorGrant && !penro.grant) penro.deferredGrant = priorGrant;
  if (delayed) {
    // Price the request actually sent, but retain the step and maintenance
    // cursors of the longer delivery. A different next branch is admitted.
    const previewed = applyBridgeIngress(working, sess, settings, store, undefined, undefined, savings);
    if (savings && previewed) savings.beforeHistory = baseTokens + surfaceTokens(working);
    const evidence = trackReplacements(working, conversationKey);
    const replayedCuts = guard ? 0 : replayCommittedCuts(working, store, conversationKey, savings, evidence);
    const afterTokens = baseTokens + surfaceTokens(working);
    penro.wireFingerprint = wireFingerprint;
    penro.meteredRequest = {
      header, prefix, count: fingerprints.length, guardedRequest, estimated: headerTokens + surfaceTokens(working),
    };
    if (priorGrant) penro.deferredGrant = priorGrant;
    penro.grant = null;
    sess.totalTokensEst = afterTokens;
    const groups = buildSurfaceGroups(working, fingerprintContent, estimateContentTokens);
    evidence?.bind(working, groups);
    sess.surfaceGroupsJson = JSON.stringify(groups);
    sess.penroStateJson = serializePenroRuntime(penro, activeModel);
    store.upsertSessionState(sess);
    return {
      payload: replacePayloadContents(payload, env.isCodeAssistV1Internal, working),
      conversationKey, activeModel, requestFingerprint: wireFingerprint,
      beforeTokens, afterTokens, replayedCuts, newCuts: 0, stageFoldsBound: 0, stageFoldNoticeAttached: false,
    };
  }
  const stepFingerprint = stepHistory(working, observed);
  const advanced = penro.stepFingerprint !== undefined
    ? penro.stepFingerprint !== stepFingerprint : penro.wireFingerprint !== wireFingerprint;
  if (advanced) {
    const assistantCount = working.filter(m => m.role === "model" &&
      (!hasFunctionResponse(m) || isMixedToolResponse(m))).length;
    sess.stepCountEst += Math.max(1, assistantCount - penro.observedModelFps.length);
  }
  penro.stepFingerprint = stepFingerprint;
  penro.wireFingerprint = wireFingerprint;
  const newUserIndex = changedUserIndex(penro, working, observed, sess.lastTurnAnchorFp);
  if (newUserIndex !== undefined) {
    sess.lastTurnAnchorFp = newUserIndex + ":" + observed[newUserIndex];
    sess.rollingWindowStartStep = sess.stepCountEst;
    sess.lastMidTurnAttemptStep = sess.stepCountEst - MID_TURN_STEP_GAP;
    sess.rollingCutCount = 0;
    sess.rollingRewriteTokens = 0;
  }
  observeAssistantSteps(penro, working, observed, settings.shadowDir, newUserIndex, isRealUserPrompt);

  // The preceding request issued the call. Its protected route and budget
  // must still agree with this delivery before a new result can bypass pricing.
  const previous = penro.meteredRequest;
  const samePrefix = previous && previous.count <= fingerprints.length &&
    previous.prefix === sha256Hex(fingerprints.slice(0, previous.count).join(","));
  const pressureLimit = guard && settings.auto !== false && samePrefix &&
      previous.count < fingerprints.length && previous.guardedRequest
    ? routePressureLimit({ session }, pressureEngine(settings, () => Boolean(guard)), previous.guardedRequest) : 0;
  const previewed = applyBridgeIngress(working, sess, settings, store, penro, { baseTokens, pressureLimit }, savings);
  if (savings && previewed) savings.beforeHistory = baseTokens + surfaceTokens(working);

  // DSH captures original tool results on receipt, even below minTokens.
  // Only an exact original prefix can carry the capture cursor across HTTP.
  const captured = samePrefix && previous.rawCaptured ? previous.count : 0;
  const rawCaptured = settings.localCut && captureBridgeResults(store, conversationKey, working, captured);

  // Only span selection needs the child catalog. Keep the original row
  // references until then, since replay mutates the working array in place.
  const submittedRows = settings.localCut && !guard ? working.slice() : [];
  const evidence = trackReplacements(working, conversationKey);
  const replayedCuts = guard ? 0 : replayCommittedCuts(working, store, conversationKey, savings, evidence);

  let stageFoldsBound = 0;
  if (!guard && settings.stageFold) {
    const beforeFold = surfaceTokens(working);
    stageFoldsBound = bindPendingStageFoldsInWorking(working, conversationKey, store, settings, nowMs, savings, evidence);
    if (stageFoldsBound) {
      onReplacement();
      rebasePenroSurface(penro, surfaceTokens(working) - beforeFold);
    }
  }

  const { end, midTurn: isMidTurn } = maintenanceBoundary(working);
  const trailing = working.slice(end);
  if (trailing.length) working = working.slice(0, end);
  const boundary = working.at(-1)!;
  const completedTurn = !isMidTurn && boundary.role === "model" && !hasFunctionCall(boundary) &&
    !hasFunctionResponse(boundary) && boundary.interrupted !== true;
  let currentTokens = baseTokens + surfaceTokens(working);
  if (stageFoldsBound > 0) sess.lastFoldTokensEst = currentTokens + surfaceTokens(trailing);

  // DSH stops routine maintenance at bigGate because its host can compact.
  // AGY may instead resend the entire transcript after cancelling a retry.
  // Only intervene at the physical input limit or after an explicit rejection.
  const outputReserve = env.maxOutputTokens && env.maxOutputTokens < contextWindow ? env.maxOutputTokens : 0;
  const inputLimit = contextWindow - outputReserve;
  const canRecover = settings.localCut && settings.auto !== false && !guard &&
    (!isMidTurn || settings.midTurnCut) && !settings.bigGateExplicit;

  function recoverHistory(rejected: boolean) {
    if (!canRecover || penro.appendOnly || (!rejected && currentTokens < inputLimit)) return 0;
    const active = effectiveSessionSettings(settings, conversationKey);
    if (isPaused(active) || !active.localCut || active.standDown) return 0;
    const ranges = recoverableTools(working, settings.keepRounds);
    if (!ranges.length) return 0;
    const restored = restoreSummaryHistory(working, store, sess);
    const pairing = pairToolResponses(working);
    const beforeRecovery = currentTokens;
    let recovered = 0;
    // Right to left keeps the original indices and every earlier prefix valid.
    for (const { start, end } of ranges.reverse()) {
      signal?.throwIfAborted();
      const span = archiveSpan(working, restored, pairing, conversationKey, start, end);
      if (!span.toolMessages.length || span.hasError || span.toolMessages.some(m => m.missingRaw)) continue;
      const pointers = checkpointPointers(span.cutId, span.toolMessages);
      const framedText = [SPINE_CHECKPOINT_PREAMBLE, "", SPINE_EXTRACT_MARK, pointers.text].join("\n");
      const replacementMsgs = buildReplacementMessages(span.backupSpan, framedText);
      const tokens = surfaceTokens(working.slice(start, end + 1));
      const saved = tokens - surfaceTokens(replacementMsgs);
      if (saved <= 0) continue;
      const rewrite = surfaceTokens(working.slice(end + 1)) + tokens - saved;
      const result = writeChunk({ ...span, tokens, saved, rewrite, pointerOnly: true, framedText, replacementMsgs },
        isMidTurn ? "mid-turn" : "turn-end");
      if (!result.ok) continue;
      recovered++;
      if (penro.appendOnly || (!rejected && currentTokens < Math.min(inputLimit, penro.usableWindow))) break;
    }
    if (recovered) {
      logSpineDecisionJsonl(settings.shadowDir, {
        conversationKey, phase: "cut", result: "committed", reason: "context-overflow-recovery",
        tokensBefore: beforeRecovery, tokensAfter: currentTokens, saved: beforeRecovery - currentTokens,
      });
    }
    return recovered;
  }

  const finalizeAndMaybeAttachFoldNotice = (
    newCuts: number,
    skipReason?: string,
    retryCuts = 0,
  ): LocalCutOutcome => {
    checkAttachment();
    if (!retryCuts && trailing.length) {
      working = working.concat(trailing);
      currentTokens += surfaceTokens(trailing);
    }
    const recovered = retryCuts || recoverHistory(false);
    if (recovered) {
      newCuts += recovered;
      skipReason = undefined;
      if (savings) savings.noticeTokens = 0;
    }
    if (completedTurn && !guard && settings.localCut) sess.prevMeasuredTokens = currentTokens - surfaceTokens(trailing);
    const afterCutTokens = currentTokens;
    sess.totalTokensEst = afterCutTokens;
    // Build exact Penro surface groups (`r000001`, `x000005`, `u000009`) on the post-cut surface
    const groups = buildSurfaceGroups(working, fingerprintContent, estimateContentTokens);
    evidence?.bind(working, groups);
    sess.surfaceGroupsJson = JSON.stringify(groups);
    const prepared = newCuts || replayedCuts || stageFoldsBound
      ? projectionKey(working, working.map(fingerprintContent)) : alternate;
    penro.observedProjection = prepared ? { submitted, prepared } : undefined;

    let outgoingContents = working;
    let stageFoldNoticeAttached = false;

    const diagnostics = { evaluations: 0 };
    const noticeXml = recovered ? undefined :
      generateStageFoldNotice(penro, groups, settings, afterCutTokens, diagnostics,
        { store, conversationId: conversationKey, modelRequest: true });
    if (noticeXml && !isPluginInjectedNotice(working.at(-1)!)) {
      // DSH appends the notice for this request only. Never edit the task,
      // signed assistant message or tool receipt that preceded it.
      outgoingContents = [...working, { role: "user", parts: [{ text: noticeXml }] }];
      if (savings) savings.noticeTokens = estimateContentTokens(outgoingContents.at(-1)!);
      sess.lastFoldNoticeStep = sess.stepCountEst;
      stageFoldNoticeAttached = true;
    }
    if (!retryCuts && (diagnostics.evaluations || stageFoldNoticeAttached || stageFoldsBound)) {
      recordL3Diagnostics(store, conversationKey, {
        evaluations: diagnostics.evaluations, notices: Number(stageFoldNoticeAttached), commits: stageFoldsBound,
      }, attachment);
    }

    penro.meteredRequest = {
      header, prefix, count: fingerprints.length, rawCaptured, guardedRequest,
      estimated: headerTokens + surfaceTokens(outgoingContents),
      thunderPrefix: captureThunderPrefix(working, afterCutTokens),
    };
    sess.penroStateJson = serializePenroRuntime(penro, activeModel);
    store.upsertSessionState(sess);

    const retryHistory = !retryCuts && mode === "bridge" && canRecover && !penro.appendOnly &&
      working.some(hasFunctionResponse) ? () => {
        signal?.throwIfAborted();
        checkAttachment();
        const current = store.getSessionState(conversationKey, settings.mode);
        if (current.penroStateJson !== sess.penroStateJson || current.surfaceGroupsJson !== sess.surfaceGroupsJson) return;
        const cuts = recoverHistory(true);
        if (!cuts || currentTokens >= afterCutTokens) return;
        return finalizeAndMaybeAttachFoldNotice(newCuts, skipReason, cuts);
      } : undefined;
    return {
      payload: replacePayloadContents(payload, env.isCodeAssistV1Internal, outgoingContents),
      retryHistory,
      firstStepInstructions,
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

  if (penro.appendOnly || !settings.localCut) {
    const reason = penro.appendOnly ? "append-only" : "local-cut-disabled";
    logSpineDecisionJsonl(settings.shadowDir, {
      conversationKey, phase: "cut-skip", result: "skipped", reason,
      trigger: isMidTurn ? "mid-turn" : "turn-end",
      stepEndSeq: sess.stepCountEst, tokensBefore: currentTokens,
    });
    return finalizeAndMaybeAttachFoldNotice(0, reason);
  }

  if (isMixedToolResponse(boundary)) return finalizeAndMaybeAttachFoldNotice(0, "mixed-tool-response");
  if (!isMidTurn && boundary.role === "model" && boundary.interrupted === true) {
    return finalizeAndMaybeAttachFoldNotice(0, "interrupted");
  }
  if (hasFunctionCall(boundary) && !hasFunctionResponse(boundary)) {
    return finalizeAndMaybeAttachFoldNotice(0, "unpaired-trailing-tool-call");
  }

  if (isMidTurn && (!settings.midTurnCut || settings.auto === false)) {
    return finalizeAndMaybeAttachFoldNotice(0, "mid-turn-disabled");
  }

  const restoreOriginals = (contents: GeminiContent[]) => restoreSummaryHistory(contents, store, sess);
  function writeChunk(
    chunk: ReturnType<typeof archiveSpan> & PricedCard & { tokens: number; pointerOnly: boolean },
    trigger: "mid-turn" | "turn-end"
  ): { ok: boolean; saved: number; rewrite: number; reason?: string } {
    const startMsgFp = fingerprintContent(working[chunk.startIdx]!);
    const endMsgFp = fingerprintContent(working[chunk.endIdx]!);
    const { cutId, cutSpanHash, saved, rewrite } = chunk;
    const rawShadowBody = buildUpstreamShadowBody(conversationKey, chunk.backupSpan);
    if (Buffer.byteLength(rawShadowBody) > settings.shadowMaxBytes) {
      return { ok: false, saved: 0, rewrite, reason: "shadow-backup-failed" };
    }
    const rawRefs: string[] = [];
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
        rawRefs,
        pointerOnly: chunk.pointerOnly,
        stepEndSeq: chunk.endIdx,
      },
    }];

    const inherited = new Set(store.getForkLineage(conversationKey)?.grants.map(grant => grant.refId));
    const originals = new Map<string, ReturnType<ISpineStore["listRawToolResults"]>>();
    const protectedRefs = new Set<string>();
    for (const tm of chunk.toolMessages) {
      const id = tm.toolCallId;
      const rawToolText = tm.content.map(b => b.text).join("\n");
      if (!rawToolText || tm.missingRaw || !validArchiveId("ingress", id)) continue;
      const rawRef = "raw:" + id;
      if (inherited.has(rawRef) && store.getInheritedBlob(conversationKey, rawRef)?.rawText === rawToolText) continue;
      const ingress = store.getScopedBlob("ingress:" + id, conversationKey, false);
      if (ingress) {
        const meta = JSON.parse(ingress.metaJson);
        if (meta.preview === rawToolText &&
            (meta.previewSha256 === undefined || meta.previewSha256 === sha256Hex(rawToolText))) {
          protectedRefs.add(ingress.refId);
          continue;
        }
      }
      // A quoted or orphaned preview is evidence for the cut archive only.
      if (rawToolText.includes(`[shadow:ingress:${id}]\n[Live Compact ingress preview:`)) continue;

      let rows = originals.get(id);
      if (!rows) {
        try {
          rows = store.listRawToolResults(conversationKey, id);
        } catch {
          return { ok: false, saved: 0, rewrite, reason: "raw-original-verification-failed" };
        }
        originals.set(id, rows);
      }
      // Hook steps and Bridge ordinals are distinct coordinates. Pin every
      // indistinguishable original without inventing a step for this result.
      const matches = rows.filter(row => {
        if (row.rawText !== rawToolText) return false;
        const meta = JSON.parse(row.metaJson);
        if (meta.rawCallBinding !== undefined &&
            (meta.rawCallBinding !== tm.rawCallBinding || row.isError !== tm.isError)) return false;
        return meta.resultOrdinal === undefined || meta.resultOrdinal === tm.resultOrdinal;
      });
      if (matches.length) {
        for (const row of matches) protectedRefs.add(row.refId);
        continue;
      }
      if (ingress?.rawText === rawToolText) {
        protectedRefs.add(ingress.refId);
        continue;
      }
      if (ingress || rows.length) {
        return { ok: false, saved: 0, rewrite, reason: ingress ? "ingress-ref-conflict" : "archive-ref-conflict" };
      }
      protectedRefs.add(rawRef);
      blobs.push({
        refId: rawRef,
        conversationId: conversationKey,
        kind: "cut",
        toolName: chunk.toolNames.join(",") || "tool",
        rawText: rawToolText,
        isError: tm.isError,
        meta: { cutId, rawToolResult: true, rawCallBinding: tm.rawCallBinding, resultOrdinal: tm.resultOrdinal },
      });
    }
    rawRefs.push(...protectedRefs);

    const record: SpineCutRecord = {
      cutId,
      conversationKey,
      startMsgFp,
      endMsgFp,
      cutSpanHash,
      cardText: chunk.framedText,
      pointerOnly: chunk.pointerOnly,
      savedTokens: saved,
      rewriteTokens: rewrite,
      triggerType: trigger,
      stepEndSeq: chunk.endIdx,
      createdAt: nowMs,
    };
    checkAttachment();
    const atomic = store.saveCutWithBlobs(record, blobs);

    if (!atomic.ok) {
      sess.shadowWarnedOnce = true;
      return { ok: false, saved: 0, rewrite, reason: atomic.reason || "shadow-backup-failed" };
    }

    const beforePrune = currentTokens;
    savings?.cut(record);
    evidence?.replace(working.slice(chunk.startIdx, chunk.endIdx + 1), chunk.replacementMsgs[0]!, record);
    working.splice(chunk.startIdx, chunk.endIdx - chunk.startIdx + 1, ...chunk.replacementMsgs);
    onReplacement();
    currentTokens = baseTokens + surfaceTokens(working);

    const groups = buildSurfaceGroups(working, fingerprintContent, estimateContentTokens);
    applyLocalPrune(penro, groups, settings, beforePrune, currentTokens, chunk.startIdx, chunk.tokens);

    sess.archiveCount += 1;
    sess.lastCutStep = sess.stepCountEst;
    sess.lastCutTokensEst = currentTokens;

    return { ok: true, saved, rewrite };
  }

  let children: ReturnType<typeof subagentHistory>;
  const outcome = runDshMaintenance<EvaluatedGeminiChunk>({
    store,
    synchronous: mode !== "bridge", working, settings, sess, penro, route, header: session, signal,
    key: store.dbPath + "\0" + conversationKey, nowMs, midTurn: isMidTurn, turnBase: sess.prevMeasuredTokens || null, wireFingerprint,
    measure: () => currentTokens,
    guard: () => Boolean(penro.appendOnly),
    select(options, reprojected) {
      if (!reprojected) {
        const catalog = store.updateCheckpoint(conversationKey, state => state.childAgents);
        children = subagentHistory(catalog, submittedRows, observed);
      }
      return selectNewestGeminiChunk(working, {
        ...options, reprojected, cardUsage: settings.cardUsage, restoreOriginals, systemMessage, conversationKey, children,
      });
    },
    commit: writeChunk,
  });
  const finish = (result: { count: number; reason?: string }) =>
    finalizeAndMaybeAttachFoldNotice(result.count, result.reason);
  return outcome instanceof Promise ? outcome.then(finish) : finish(outcome);
}
