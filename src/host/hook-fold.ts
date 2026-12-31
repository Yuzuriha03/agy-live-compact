import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  GeminiContent,
  LiveCompactSettings,
  PostToolUseInput,
  SessionRuntimeState,
} from "../types.js";
import {
  acceptObservationHistory, changedUserIndex, estimateContentTokens, fingerprintContent, isRealUserPrompt, observationFingerprint,
} from "../cutter/gemini-planner.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import { observePrompt, paused } from "../upstream/penro-controls.js";
import { applyBridgeIngress } from "./bridge-ingress.js";
import { surfaceTokens } from "./request-meter.js";
import { canonicalToolArgs, dispatchesFor } from "../economics/penro-ingress.js";
import {
  hydratePenroRuntime,
  observeProviderUsage,
  observeAssistantSteps,
  serializePenroRuntime,
} from "../economics/penro-estimators.js";
import { buildSurfaceGroups } from "../economics/penro-fold.js";
import { parseToolArguments } from "../upstream/plan.js";
import { generateStageFoldNotice, recordL3Diagnostics } from "./penro-session.js";
import { setFoldProvider } from "./tool-lifecycle.js";
import { requestGuard, updateRequestGuard } from "./route.js";
import { MID_TURN_STEP_GAP } from "dsh:planner";

// Transcript step types are CORTEX_STEP_TYPE enum names. Only explicit tool
// execution steps can be the current PostToolUse result. Unknown/future step
// types fail open (never substitute an arbitrary generic step).
const NON_RESULT_TYPES = new Set([
  "USER_INPUT",
  "PLANNER_RESPONSE",
  "SYSTEM_MESSAGE",
  "EPHEMERAL_MESSAGE",
  "CHECKPOINT",
  "CONVERSATION_HISTORY",
  "TOOL_CALL",
  "TOOL_CALL_PROPOSAL",
  "TOOL_CALL_CHOICE",
  "TOOL_SEARCH",
  "TASK_BOUNDARY",
  "KI_INSERTION",
  "DIRECTORY_RULES",
  "NOTIFY_USER",
  "SUGGESTED_RESPONSES",
  "FINISH",
  "ASK_QUESTION",
  "MANAGER_FEEDBACK",
]);

const KNOWN_NON_TOOL_PREFIXES = [
  "SYSTEM_", "EPHEMERAL_", "PLANNER_", "USER_", "CHECKPOINT", "CONVERSATION_HISTORY",
  "TOOL_CALL_", "TASK_BOUNDARY", "KI_", "DIRECTORY_", "SUGGESTED_", "FINISH", "ASK_QUESTION",
];

const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

interface ToolCallInfo {
  id: string;
  name: string;
  args: Record<string, unknown>;
  hasExplicitId: boolean;
}

interface TranscriptStep {
  step_index?: number;
  type?: string;
  status?: string;
  content?: unknown;
  thinking?: unknown;
  thoughtSignature?: string;
  thinkingSignature?: string;
  source?: unknown;
  error?: unknown;
  tool_call_id?: string;
  toolCallId?: string;
  id?: string;
  tool_calls?: unknown;
  is_error?: boolean;
  isError?: boolean;
  exit_code?: number;
  input_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  interrupted?: boolean;
  truncated_fields?: unknown;
}

function readJsonLines(filePath: string): TranscriptStep[] {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return [];
  }
  if (!stat.isFile() || stat.size > MAX_TRANSCRIPT_BYTES) return [];
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const out: TranscriptStep[] = [];
  for (const line of text.split("\n")) {
    const s = line.trim();
    if (!s) continue;
    try {
      const obj = JSON.parse(s) as unknown;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) out.push(obj as TranscriptStep);
    } catch {
      // Partially written trailing line.
    }
  }
  return out;
}

function fullIndexFor(transcriptPath: string): Map<number, TranscriptStep | null> {
  const map = new Map<number, TranscriptStep | null>();
  const fullPath = path.join(path.dirname(transcriptPath), "transcript_full.jsonl");
  if (path.resolve(fullPath) === path.resolve(transcriptPath)) return map;
  for (const step of readJsonLines(fullPath)) {
    const key = stepIndexOf(step, -1);
    if (key >= 0) map.set(key, map.has(key) ? null : step);
  }
  return map;
}

function stepCallId(step: TranscriptStep): string | undefined {
  for (const value of [step.tool_call_id, step.toolCallId, step.id]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function stepIndexOf(step: TranscriptStep, fallback: number): number {
  return typeof step.step_index === "number" && Number.isSafeInteger(step.step_index)
    ? step.step_index
    : fallback;
}

function isTruncated(step: TranscriptStep): boolean {
  return Array.isArray(step.truncated_fields) && step.truncated_fields.length > 0;
}

function restoredStep(step: TranscriptStep, full?: Map<number, TranscriptStep | null>): TranscriptStep | undefined {
  if (!isTruncated(step)) return step;
  const complete = full?.get(stepIndexOf(step, -1));
  if (!complete || complete.type !== step.type || isTruncated(complete) || !isCompletedStep(complete)) return;
  const id = stepCallId(step);
  if (id && stepCallId(complete) && id !== stepCallId(complete)) return;
  // Never carry a truncated value forward when the complete row lacks that field.
  for (const field of step.truncated_fields as unknown[]) {
    if (typeof field !== "string" || !Object.hasOwn(complete, field)) return;
  }
  return { ...step, ...complete, truncated_fields: undefined };
}

function contentOf(step: TranscriptStep): string | undefined {
  if (isToolError(step) && typeof step.error === "string" && step.error) return step.error;
  return typeof step.content === "string" ? step.content : undefined;
}

function parseCalls(step: TranscriptStep): ToolCallInfo[] {
  if (!Array.isArray(step.tool_calls)) return [];
  const list: ToolCallInfo[] = [];
  step.tool_calls.forEach((raw, i) => {
    if (!raw || typeof raw !== "object") return;
    const o = raw as Record<string, unknown>;
    const fc = o.functionCall && typeof o.functionCall === "object" ? (o.functionCall as Record<string, unknown>) : o;
    const explicit = stepCallId(fc) ?? stepCallId(o);
    const args = parseToolArguments(fc.args ?? fc.arguments);
    const stepIdx = typeof step.step_index === "number" ? step.step_index : i;
    list.push({
      id: explicit ?? `transcript_${stepIdx}_${i}`,
      name: typeof fc.name === "string" ? fc.name : "tool_output",
      args: Array.isArray(args) ? {} : args,
      hasExplicitId: Boolean(explicit),
    });
  });
  return list;
}

function isResultStep(step: TranscriptStep): boolean {
  const type = String(step.type ?? "").toUpperCase();
  if (!type || NON_RESULT_TYPES.has(type)) return false;
  if (KNOWN_NON_TOOL_PREFIXES.some(prefix => type.startsWith(prefix))) return false;
  return true;
}

function isCompletedStep(step: TranscriptStep): boolean {
  const status = String(step.status ?? "").toUpperCase();
  return ["DONE", "COMPLETED", "SUCCESS", "ERROR", "FAILED", "FAILURE"].includes(status);
}

function isToolError(step: TranscriptStep): boolean {
  const status = String(step.status ?? "").toUpperCase();
  return step.is_error === true || step.isError === true || String(step.type ?? "").toUpperCase() === "ERROR_MESSAGE" ||
    status === "ERROR" || status === "FAILED" || status === "FAILURE";
}

function normalizeToolName(name: string): string {
  const lower = name.trim().toLowerCase();
  const aliases: Record<string, string> = {
    view_file: "read_file",
    view_content_chunk: "read_file",
    run_command: "execute_bash",
    execute_command: "execute_bash",
    shell_exec: "execute_bash",
    list_directory: "list_dir",
    edit_notebook: "write_to_file",
    propose_code: "edit_file",
  };
  return Object.hasOwn(aliases, lower) ? aliases[lower]! : lower;
}

export interface ResolvedToolResult {
  text: string;
  isError: boolean;
  resultValue?: Record<string, unknown>;
  toolCall?: ToolCallInfo;
  transcript?: TranscriptStep[];
}

// Explicit receipt IDs may complete out of order. Without one, only the
// next unconsumed call can own the result, even for parallel calls.
function takeCall(pending: ToolCallInfo[], step: TranscriptStep): ToolCallInfo | undefined {
  const id = stepCallId(step);
  const index = id ? pending.findIndex(c => c.id === id) : 0;
  const call = pending[index];
  if (!call || pending.some(other => other !== call && other.id === call.id)) return;
  const type = String(step.type).toUpperCase();
  if (!id && type !== "GENERIC" && type !== "ERROR_MESSAGE" &&
      normalizeToolName(type) !== normalizeToolName(call.name)) return;
  pending.splice(index, 1);
  return call;
}

function matchesInput(call: ToolCallInfo, input: PostToolUseInput): boolean {
  const id = input.toolCall?.id?.trim();
  const name = input.toolCall?.name || input.toolName;
  const args = input.toolCall?.args;
  if (id && call.hasExplicitId && id !== call.id) return false;
  if (name && normalizeToolName(call.name) !== normalizeToolName(name)) return false;
  return !args || !Object.keys(args).length || isDeepStrictEqual(canonicalToolArgs(call.args), canonicalToolArgs(args));
}

function receiptIndex(steps: TranscriptStep[], input: PostToolUseInput): number | undefined {
  const id = input.toolCall?.id?.trim();
  if (input.stepIdx === undefined && !id) return;
  const start = input.stepIdx === undefined ? steps.findLastIndex(s => s.type === "PLANNER_RESPONSE") + 1 : 0;
  let found: number | undefined;
  for (let i = start; i < steps.length; i++) {
    const step = steps[i]!;
    if (input.stepIdx !== undefined) {
      if (stepIndexOf(step, -1) < 0 || step.step_index !== input.stepIdx) continue;
    } else if (!isResultStep(step) || stepCallId(step) !== id) continue;
    if (found !== undefined) return;
    found = i;
  }
  return found;
}

/** Prefer the host body verbatim. A transcript substitute needs an exact
 * step or call ID and must agree with the owning planner response. */
export function resolvePostToolResult(input: PostToolUseInput): ResolvedToolResult | undefined {
  const hostError = Boolean(input.isError || input.error);
  if (typeof input.result === "string") return { text: input.result, isError: hostError };
  if (!input.transcriptPath) return;
  const steps = readJsonLines(input.transcriptPath);
  const pos = receiptIndex(steps, input);
  if (pos === undefined) return;
  const row = steps[pos]!;
  if (!isResultStep(row) || !isCompletedStep(row)) return;
  const full = steps.some(isTruncated) ? fullIndexFor(input.transcriptPath) : undefined;
  const step = restoredStep(row, full);
  if (!step) return;
  const id = input.toolCall?.id?.trim();
  const rowId = stepCallId(step);
  if (id && rowId && id !== rowId) return;
  const text = contentOf(step);
  if (text === undefined) return;

  let matched = Boolean(id && id === rowId);
  let toolCall: ToolCallInfo | undefined;
  for (let i = pos - 1; i >= 0; i--) {
    const prev = steps[i]!;
    const type = String(prev.type).toUpperCase();
    if (type === "USER_INPUT" || type === "CHECKPOINT") return;
    if (type !== "PLANNER_RESPONSE") continue;
    const planner = restoredStep(prev, full);
    if (!planner || !isCompletedStep(prev)) return;
    const pending = parseCalls(planner);
    for (let j = i + 1; j < pos; j++) {
      const prior = steps[j]!;
      if (!isResultStep(prior) || !isCompletedStep(prior)) continue;
      const receipt = restoredStep(prior, full);
      if (!receipt || !takeCall(pending, receipt)) return;
    }
    toolCall = takeCall(pending, step);
    matched = Boolean(toolCall && matchesInput(toolCall, input));
    break;
  }
  if (!matched) return;
  const isError = hostError || isToolError(step);
  return {
    text, isError, toolCall,
    resultValue: !isError && typeof step.exit_code === "number"
      ? { kind: "foreground", exitCode: step.exit_code } : undefined,
    transcript: steps.slice(0, pos + 1).map(s => restoredStep(s, full) ?? s),
  };
}

function plannerParts(step: TranscriptStep, calls: ToolCallInfo[]): GeminiContent["parts"] {
  const parts: GeminiContent["parts"] = [];
  const thoughts = Array.isArray(step.thinking) ? step.thinking : [step.thinking];
  for (const thought of thoughts) {
    if (typeof thought === "string" && (thought || step.thoughtSignature || step.thinkingSignature)) {
      parts.push({ thought: true, text: thought, thoughtSignature: step.thoughtSignature, thinkingSignature: step.thinkingSignature });
    } else if (thought && typeof thought === "object") {
      // Signature-only reasoning still needs a text block for the DSH meter.
      const text = "text" in thought && typeof thought.text === "string" ? thought.text : "";
      parts.push({ ...thought, thought: true, text });
    }
  }
  if (typeof step.content === "string" && step.content) parts.push({ text: step.content });
  for (const { id, name, args } of calls) parts.push({ functionCall: { id, name, args } });
  return parts;
}

export function transcriptToGeminiContents(
  transcriptPath: string,
  options?: {
    upToStepIdx?: number;
    steps?: TranscriptStep[];
    current?: PostToolUseInput;
    planners?: Map<number, TranscriptStep>;
  }
): GeminiContent[] {
  const steps = options?.steps ?? readJsonLines(transcriptPath);
  const full = steps.some(isTruncated) ? fullIndexFor(transcriptPath) : undefined;
  const out: GeminiContent[] = [];
  let pending: ToolCallInfo[] = [];

  for (const [i, row] of steps.entries()) {
    if (options?.upToStepIdx !== undefined && stepIndexOf(row, i) > options.upToStepIdx) break;
    const type = String(row.type ?? "").toUpperCase();
    if (!isResultStep(row) && !["USER_INPUT", "PLANNER_RESPONSE", "SYSTEM_MESSAGE", "EPHEMERAL_MESSAGE", "CHECKPOINT"].includes(type)) continue;
    if (isResultStep(row) && !isCompletedStep(row)) continue;
    const step = restoredStep(row, full);
    if (!step) return [];
    const content = contentOf(step);
    if (type === "PLANNER_RESPONSE") {
      if (!isCompletedStep(step)) return [];
      pending = parseCalls(step);
      const parts = plannerParts(step, pending);
      if (!parts.length) return [];
      options?.planners?.set(out.length, step);
      out.push({ role: "model", parts, ...(step.source ? { source: step.source } : {}) });
      continue;
    }
    if (type === "ERROR_MESSAGE" && !pending.length) {
      if (i === steps.length - 1 && options?.current) return [];
      continue;
    }
    if (content === undefined) return [];
    if (type === "USER_INPUT" || type === "CHECKPOINT") {
      pending = [];
      const text = type === "CHECKPOINT" ? "Spine extract.\n" + content : content;
      out.push({ role: "user", parts: [{ text }] });
    } else if (type === "SYSTEM_MESSAGE" || type === "EPHEMERAL_MESSAGE") {
      out.push({ role: "user", parts: [{ text: `<SYSTEM_MESSAGE>\n${content}\n</SYSTEM_MESSAGE>` }] });
    } else {
      const call = takeCall(pending, step);
      if (!call || (i === steps.length - 1 && options?.current && !matchesInput(call, options.current))) return [];
      const response = {
        output: content,
        ...(isToolError(step) ? { isError: true } : {}),
        ...(typeof step.exit_code === "number" ? { exitCode: step.exit_code } : {}),
      };
      out.push({ role: "user", parts: [{ functionResponse: { id: call.id, name: call.name, response } }] });
    }
  }
  return out;
}

interface HookReplayParams {
  store?: ISpineStore;
  transcriptPath?: string;
  input: PostToolUseInput;
  resolved: ResolvedToolResult;
  settings: LiveCompactSettings;
  sess: SessionRuntimeState;
  model?: string;
}

function replaySteps(transcriptPath: string, input: PostToolUseInput, resolved: ResolvedToolResult) {
  if (resolved.transcript) return resolved.transcript;
  const steps = readJsonLines(transcriptPath);
  if (!steps.length) return [];
  const pos = receiptIndex(steps, input);
  const id = input.toolCall?.id?.trim();
  if (pos !== undefined) {
    const row = steps[pos]!;
    if (!isResultStep(row) || (id && stepCallId(row) && stepCallId(row) !== id)) return [];
    steps.length = pos + 1;
    steps[pos] = {
      ...row, content: resolved.text, error: undefined, truncated_fields: undefined,
      isError: isToolError(row) || resolved.isError, status: "DONE",
    };
  } else {
    // AGY may deliver PostToolUse before appending its transcript row.
    // Attach to an outstanding call without inventing an assistant step.
    const planner = steps.findLastIndex(step => step.type === "PLANNER_RESPONSE");
    if (!id || planner < 0 || steps.slice(planner + 1).some(step => isResultStep(step) && stepCallId(step) === id)) return [];
    if (input.stepIdx !== undefined && steps.some(step => stepIndexOf(step, -1) >= input.stepIdx!)) return [];
    steps.push({
      type: "GENERIC", status: "DONE", step_index: input.stepIdx,
      tool_call_id: id, content: resolved.text, isError: resolved.isError,
    });
  }
  return steps;
}

// The first tool in a new turn can be MCP fold, before any PostToolUse.
// Confirm an appended user row against the grant's observed history. Leave
// turn accounting to the normal replay, which also has the assistant steps.
export function expireHookGrantOnUserInput(
  sess: SessionRuntimeState, settings: LiveCompactSettings, transcriptPath: string,
): void {
  if (!sess.penroStateJson) return;
  const runtime = hydratePenroRuntime(settings, undefined, undefined, undefined, sess.penroStateJson);
  const previous = runtime.observedUserFps;
  if (!runtime.grant || !previous) return;
  const steps = readJsonLines(transcriptPath).filter(step =>
    step.type === "USER_INPUT" && (!step.status || isCompletedStep(step)) && !isToolError(step));
  if (steps.length <= previous.length) return;
  const users = transcriptToGeminiContents(transcriptPath, { steps }).filter(isRealUserPrompt);
  if (users.length <= previous.length ||
      previous.some((fp, index) => fp !== observationFingerprint(users[index]!))) return;
  runtime.grant = null;
  // Keep the notice fingerprint so a late retry cannot reissue this grant.
  sess.penroStateJson = serializePenroRuntime(runtime);
}

/** Observe the transcript before ingress so turn/start expires only older
 * offloads and the current tool decision sees the actual route and usage. */
export function prepareHookReplay(params: HookReplayParams): GeminiContent[] | undefined {
  const { transcriptPath, input, resolved, settings, sess, model } = params;
  if (sess.gatewayActiveUntil > Date.now()) return;
  if (!transcriptPath && !sess.penroStateJson) return;
  const provider = (typeof input._meta?.provider === "string" && input._meta.provider.trim()) || "antigravity";
  const runtime = hydratePenroRuntime(
    settings, model, settings.contextWindow, undefined, sess.penroStateJson, "receipt", { provider },
  );
  try {
    const steps = transcriptPath ? replaySteps(transcriptPath, input, resolved) : [];
    const planners = new Map<number, TranscriptStep>();
    const contents = transcriptPath ? transcriptToGeminiContents(transcriptPath, { steps, current: input, planners }) : [];
    const receipt = contents.at(-1)?.parts[0]?.functionResponse;
    if (!receipt?.response) {
      if (runtime.grant) {
        runtime.grant = null;
        runtime.noticeFingerprint = undefined;
        sess.penroStateJson = serializePenroRuntime(runtime, model);
      }
      return;
    }
    if (resolved.isError) receipt.response.isError = true;

    const inactive = paused(settings);
    const fingerprints = contents.map(observationFingerprint);
    // A delayed duplicate can target an older transcript row. Keep the
    // newer cursor, usage and grant when the entire earlier turn prefix agrees.
    if (!runtime.observedHistory && planners.size < runtime.observedModelFps.length && runtime.observedUserFps) {
      const users = runtime.observedUserFps;
      let userIndex = 0;
      let modelIndex = 0;
      const earlier = contents.every((message, index) => {
        if (isRealUserPrompt(message)) return users[userIndex++] === fingerprints[index];
        if (message.role === "model") return runtime.observedModelFps[modelIndex++] === fingerprints[index];
        return true;
      });
      if (earlier) return [];
    }
    if (!acceptObservationHistory(runtime, contents, fingerprints)) return [];
    if (!inactive) setFoldProvider(runtime, provider);
    const user = changedUserIndex(runtime, contents, fingerprints, sess.lastTurnAnchorFp);
    const dispatches = inactive ? undefined : dispatchesFor({
      callId: receipt.id,
      toolName: receipt.name,
      ptcDispatches: Array.isArray(input.ptcDispatches) ? input.ptcDispatches : undefined,
    });
    // A planner can emit several receipts. Charge its prompt only when the
    // shared observer first admits that assistant event.
    const hookStep = input.stepIdx ?? steps.at(-1)?.step_index;
    observeAssistantSteps(runtime, contents, fingerprints, settings.shadowDir, user, isRealUserPrompt, dispatches, (index, echo) => {
      const planner = planners.get(index);
      if (!planner || planner.interrupted) return;
      const usage = {
        inputTokens: planner.input_tokens,
        cacheReadTokens: planner.cache_read_tokens,
        cacheWriteTokens: planner.cache_write_tokens,
        outputTokens: planner.output_tokens,
        totalTokens: planner.total_tokens,
      };
      const prompt = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
      if ([usage.cacheReadTokens, usage.cacheWriteTokens].some(n => typeof n === "number" && Number.isSafeInteger(n) && n > 0)) {
        runtime.observedCache = true;
      }
      const calls = contents[index]!.parts.filter(part => part.functionCall);
      const matchesReply = echo && (echo.callIds.length
        ? echo.callIds.every(id => calls.some(part => part.functionCall?.id === id))
        : prompt === echo.prompt);
      if (!matchesReply || !echo.counted) {
        observePrompt(runtime.state ??= {}, { type: "assistant/message", seq: index, data: { usage } });
      }
      if (inactive || matchesReply) return;
      // The next Hook-only planner did not use the previous HTTP prefix.
      runtime.meteredRequest = undefined;
      runtime.usageAnchor = undefined;
      observeProviderUsage(runtime, usage);
    }, hookStep);
    if (user !== undefined) sess.lastTurnAnchorFp = user + ":" + fingerprints[user];
    if (inactive) {
      if (params.store) applyBridgeIngress(contents, sess, settings, params.store);
      sess.totalTokensEst = surfaceTokens(contents);
      const state = runtime.state ??= {};
      state.peakTokens = Math.max(state.peakTokens ?? 0, sess.totalTokensEst);
      sess.surfaceGroupsJson = JSON.stringify(buildSurfaceGroups(contents, fingerprintContent, estimateContentTokens));
      sess.penroStateJson = serializePenroRuntime(runtime, model);
      return contents;
    }
    updateRequestGuard(runtime, settings, sess.conversationId,
      requestGuard(contents, settings, runtime.model, input._meta, sess.conversationId));
    if (user !== undefined) {
      sess.rollingWindowStartStep = sess.stepCountEst;
      sess.lastMidTurnAttemptStep = sess.stepCountEst - MID_TURN_STEP_GAP;
      sess.rollingCutCount = 0;
      sess.rollingRewriteTokens = 0;
    }
    // A transcript may still contain the original body after the host
    // displayed a preview. Only replay committed previews from earlier steps.
    if (params.store) applyBridgeIngress(contents.slice(0, -1), sess, settings, params.store);
    sess.totalTokensEst = surfaceTokens(contents);
    sess.penroStateJson = serializePenroRuntime(runtime, model);
    return contents;
  } catch {
    return;
  }
}

export interface HookFoldNoticeParams {
  store?: ISpineStore;
  replay?: GeminiContent[];
  outputResult: string;
  settings: LiveCompactSettings;
  sess: SessionRuntimeState;
  model?: string;
  transcriptPath?: string;
  input?: PostToolUseInput;
}

export function evaluateHookFoldNotice(params: HookFoldNoticeParams): {
  text: string;
  penroStateJson?: string;
  surfaceGroupsJson?: string;
  attachedNotice: boolean;
} {
  const { replay: contents, settings, sess, model, outputResult: cleanOutput } = params;
  const response = contents?.at(-1)?.parts[0]?.functionResponse?.response;
  if (!contents || !response || settings.standDown || settings.frozen || settings.enabled === false) {
    return { text: cleanOutput, attachedNotice: false };
  }
  try {
    response.output = cleanOutput;
    const runtime = hydratePenroRuntime(settings, model, settings.contextWindow, undefined, sess.penroStateJson, "receipt");
    const measuredTokens = surfaceTokens(contents);
    sess.totalTokensEst = measuredTokens;
    const state = runtime.state ??= {};
    state.peakTokens = Math.max(state.peakTokens ?? 0, measuredTokens);
    const groups = buildSurfaceGroups(contents, fingerprintContent, estimateContentTokens);
    // A Hook-only receipt can trigger an evaluation and deliver a notice,
    // but it is not itself an observed model request.
    if (params.store && recordL3Diagnostics(params.store, sess.conversationId, { requests: 0 }, "hook")) {
      runtime.grant = null;
      runtime.deferredGrant = undefined;
      runtime.noticeFingerprint = undefined;
      runtime.foldRejections = undefined;
    }
    const diagnostics = { evaluations: 0 };
    const notice = generateStageFoldNotice(runtime, groups, settings, measuredTokens, diagnostics,
      { store: params.store, conversationId: sess.conversationId, modelRequest: false });

    sess.lastFoldTokensEst = measuredTokens;

    const penroStateJson = serializePenroRuntime(runtime, model);
    const surfaceGroupsJson = JSON.stringify(groups);
    if (params.store) {
      recordL3Diagnostics(params.store, sess.conversationId, {
        evaluations: diagnostics.evaluations, notices: Number(Boolean(notice)),
      }, "hook");
    }
    if (!notice) {
      return { text: cleanOutput, penroStateJson, surfaceGroupsJson, attachedNotice: false };
    }
    return {
      text: `${cleanOutput}\n\n${notice}`,
      penroStateJson,
      surfaceGroupsJson,
      attachedNotice: true,
    };
  } catch {
    return { text: cleanOutput, attachedNotice: false };
  }
}
