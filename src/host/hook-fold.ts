import fs from "node:fs";
import path from "node:path";
import type {
  GeminiContent,
  LiveCompactSettings,
  PostToolUseInput,
  SessionRuntimeState,
} from "../types.js";
import { estimateContentTokens, fingerprintContent } from "../cutter/gemini-planner.js";
import {
  hydratePenroRuntime,
  observeProviderUsage,
  observeNewUserTurn,
  serializePenroRuntime,
} from "../economics/penro-estimators.js";
import {
  buildSurfaceGroups,
} from "../economics/penro-fold.js";
import { generateStageFoldNotice } from "./penro-session.js";
import { setFoldProvider } from "./tool-lifecycle.js";
import { requestGuard } from "./route.js";
import { isRecallTool } from "../economics/penro-ingress.js";

// Transcript step types are CORTEX_STEP_TYPE enum names. Only explicit tool
// execution steps can be the current PostToolUse result. Unknown/future step
// types fail open (never substitute an arbitrary generic step).
const NON_RESULT_TYPES = new Set([
  "USER_INPUT",
  "PLANNER_RESPONSE",
  "SYSTEM_MESSAGE",
  "EPHEMERAL_MESSAGE",
  "CHECKPOINT",
  "ERROR_MESSAGE",
  "EPHEMERAL_MESSAGE",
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

// Known non-tool step names observed in CORTEX_STEP_TYPE; anything not in
// KNOWN_TOOL_RESULT_TYPES is also refused when it is clearly non-tool metadata.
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
  for (const name of ["transcript_full.jsonl"]) {
    const fullPath = path.join(path.dirname(transcriptPath), name);
    if (path.resolve(fullPath) === path.resolve(transcriptPath)) continue;
    for (const s of readJsonLines(fullPath)) {
      const key = stepIndexOf(s, -1);
      if (key >= 0) map.set(key, map.has(key) ? null : s);
    }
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

function contentOf(step: TranscriptStep, full?: Map<number, TranscriptStep | null>): string | undefined {
  if (isTruncated(step)) {
    const idx = step.step_index;
    const f = typeof idx === "number" ? full?.get(idx) : undefined;
    const fullIndex = typeof f?.step_index === "number" ? f.step_index : -1;
    const origIndex = typeof step.step_index === "number" ? step.step_index : -1;
    if (!f || fullIndex < 0 || fullIndex !== origIndex || f.type !== step.type || isTruncated(f) || !isCompletedStep(f)) return undefined;
    const fc = stepCallId(f), sc = stepCallId(step);
    if (fc && sc && fc !== sc) return undefined;
    if (!isToolError(f) && typeof f.content !== "string" && f.content !== undefined) return undefined;
    return typeof f.content === "string" ? f.content : undefined;
  }
  if (isToolError(step)) {
    const message = typeof step.error === "string" ? step.error : step.content;
    return typeof message === "string" ? message : undefined;
  }
  return typeof step.content === "string" ? step.content : undefined;
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const v = JSON.parse(raw) as unknown;
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // Non-JSON argument payload.
    }
  }
  return {};
}

function parseCalls(step: TranscriptStep): ToolCallInfo[] {
  if (!Array.isArray(step.tool_calls)) return [];
  const list: ToolCallInfo[] = [];
  step.tool_calls.forEach((raw, i) => {
    if (!raw || typeof raw !== "object") return;
    const o = raw as Record<string, unknown>;
    const fc = o.functionCall && typeof o.functionCall === "object" ? (o.functionCall as Record<string, unknown>) : o;
    const explicit = typeof fc.id === "string" && fc.id.trim() ? fc.id.trim() : undefined;
    const stepIdx = typeof step.step_index === "number" ? step.step_index : i;
    list.push({
      id: explicit ?? `transcript_${stepIdx}_${i}`,
      name: typeof fc.name === "string" ? fc.name : "tool_output",
      args: parseArgs(fc.args ?? fc.arguments),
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
  return !["RUNNING", "PENDING", "IN_PROGRESS", "QUEUED"].includes(status);
}

function isToolError(step: TranscriptStep): boolean {
  const status = String(step.status ?? "").toUpperCase();
  return String(step.type ?? "").toUpperCase() === "ERROR_MESSAGE" ||
    status === "ERROR" || status === "FAILED" || status === "FAILURE";
}

function canonicalKey(obj: unknown): string {
  if (Array.isArray(obj)) return "[" + obj.map(canonicalKey).join(",") + "]";
  if (obj && typeof obj === "object") {
    const entries = Object.entries(obj as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return "{" + entries.map(([k, v]) => JSON.stringify(k) + ":" + canonicalKey(v)).join(",") + "}";
  }
  return JSON.stringify(obj);
}

function sameArgs(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const expand = (o: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      out[k] = v;
      if (!(k.toLowerCase() in out)) out[k.toLowerCase()] = v;
    }
    return out;
  };
  return canonicalKey(expand(a)) === canonicalKey(expand(b));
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
  return aliases[lower] ?? lower;
}

export interface ResolvedToolResult {
  text: string;
  isError: boolean;
  resultValue?: Record<string, unknown>;
}

function envelopeFromStep(step: TranscriptStep, input: PostToolUseInput): ResolvedToolResult | undefined {
  const full = isTruncated(step) ? fullIndexFor(input.transcriptPath!) : undefined;
  const content = contentOf(step, full);
  if (content === undefined) return undefined;
  const isError = Boolean(input.isError || input.error || isToolError(step) || step.is_error || step.isError);
  if (typeof step.exit_code === "number" && !isError) {
    return {
      text: content,
      isError: false,
      resultValue: { kind: "foreground", exitCode: step.exit_code },
    };
  }
  // Surface the host's error text in error tool outputs the same way DSH
  // receives error text blocks. When input.error is a short wrapper summary
  // and transcript already carries the full stderr, prefer the verbatim body.
  return { text: content, isError };
}

/**
 * Reads ONLY the exact tool result belonging to this PostToolUse invocation.
 * - Uses input.result verbatim when the caller/host supplied it (no CRLF/NUL/tag mutation).
 * - Otherwise requires an unambiguous step_index === input.stepIdx completed result row
 *   (or explicit tool_call_id match). Never falls back to a neighboring tool step.
 */
export function resolvePostToolResult(input: PostToolUseInput): ResolvedToolResult | undefined {
  if (typeof input.result === "string") {
    return {
      text: input.result,
      isError: Boolean(input.isError || input.error),
    };
  }
  if (!input.transcriptPath) return undefined;
  const steps = readJsonLines(input.transcriptPath);
  if (!steps.length) return undefined;

  const wantedStep = typeof input.stepIdx === "number" && Number.isSafeInteger(input.stepIdx)
    ? input.stepIdx
    : undefined;
  const wantedId = input.toolCall?.id?.trim() || undefined;
  const wantedName = input.toolCall?.name;

  const candidates: Array<{ step: TranscriptStep; pos: number }> = [];
  for (let pos = 0; pos < steps.length; pos++) {
    const step = steps[pos]!;
    const rowIdx = stepIndexOf(step, pos);
    if (wantedStep !== undefined && rowIdx !== wantedStep) continue;
    if (!isResultStep(step) && String(step.type ?? "").toUpperCase() !== "ERROR_MESSAGE") continue;
    candidates.push({ step, pos });
  }
  // Only fall back to explicit tool_call_id when stepIdx was omitted by host.
  if (wantedStep === undefined && wantedId) {
    candidates.length = 0;
    for (let pos = 0; pos < steps.length; pos++) {
      const step = steps[pos]!;
      if (!isResultStep(step) && String(step.type ?? "").toUpperCase() !== "ERROR_MESSAGE") continue;
      if (stepCallId(step) !== wantedId) continue;
      candidates.push({ step, pos });
    }
  }

  if (candidates.length !== 1) return undefined;
  const { step, pos } = candidates[0]!;
  if (!isCompletedStep(step)) return undefined;
  const rowCallId = stepCallId(step);
  if (wantedId && rowCallId && rowCallId !== wantedId) return undefined;

  const resolved = envelopeFromStep(step, input);
  if (!resolved) return undefined;

  // Find the nearest preceding PLANNER_RESPONSE carrying tool calls. Match by
  // explicit toolCallId first, then by order among its parallel tool calls.
  for (let i = pos - 1; i >= 0; i--) {
    const prev = steps[i]!;
    const ptype = String(prev.type ?? "").toUpperCase();
    if (ptype === "USER_INPUT") return undefined;
    if (ptype !== "PLANNER_RESPONSE") continue;
    const calls = parseCalls(prev);
    if (!calls.length) continue;
    const plannerIdx = stepIndexOf(prev, i);
    // Any prior tool results between planner response and this row advance the ordinal.
    let ordinal = calls.findIndex(c => wantedId && c.hasExplicitId && c.id === wantedId);
    if (ordinal < 0) {
      const priorResults = steps.slice(i + 1, pos).filter(s =>
        isResultStep(s) && s.status !== "RUNNING" && s.status !== "PENDING"
      );
      ordinal = priorResults.length;
    }
    const call = calls[ordinal];
    if (!call) return undefined;
    if (wantedId && call.hasExplicitId && call.id !== wantedId) return undefined;
    if (rowCallId && call.hasExplicitId && rowCallId !== call.id) return undefined;
    if (wantedName && normalizeToolName(call.name) !== normalizeToolName(wantedName)) return undefined;
    if (input.toolCall?.args && Object.keys(input.toolCall.args).length > 0) {
      if (!sameArgs(call.args, input.toolCall.args)) return undefined;
    }
    void plannerIdx;
    return resolved;
  }

  return rowCallId && wantedId && rowCallId === wantedId ? resolved : undefined;
}

export function transcriptToGeminiContents(
  transcriptPath: string,
  options?: { upToStepIdx?: number; steps?: TranscriptStep[] }
): GeminiContent[] {
  const steps = options?.steps ?? readJsonLines(transcriptPath);
  const full = steps.some(isTruncated) ? fullIndexFor(transcriptPath) : undefined;
  const out: GeminiContent[] = [];
  let pending: ToolCallInfo[] = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    const idx = stepIndexOf(step, i);
    if (options?.upToStepIdx !== undefined && idx > options.upToStepIdx) break;
    const type = String(step.type ?? "").toUpperCase();

    if (type === "USER_INPUT") {
      pending = [];
      const content = contentOf(step, full);
      if (content === undefined) return [];
      out.push({ role: "user", parts: [{ text: content }] });
      continue;
    }

    if (type === "PLANNER_RESPONSE") {
      pending = [];
      const content = contentOf(step, full);
      if (content === undefined && (isTruncated(step) || !step.tool_calls)) return [];
      const parts: GeminiContent["parts"] = [];
      if (typeof step.thinking === "string" && step.thinking) {
        parts.push({ thought: true, text: step.thinking });
      }
      if (content) parts.push({ text: content });
      pending = parseCalls(step);
      for (const c of pending) {
        parts.push({ functionCall: { id: c.id, name: c.name, args: c.args } });
      }
      if (parts.length) out.push({ role: "model", parts });
      continue;
    }

    if (type === "SYSTEM_MESSAGE" || type === "EPHEMERAL_MESSAGE") {
      const content = contentOf(step, full);
      if (content === undefined) return [];
      out.push({ role: "user", parts: [{ text: `<SYSTEM_MESSAGE>\n${content}\n</SYSTEM_MESSAGE>` }] });
      continue;
    }

    if (type === "CHECKPOINT") {
      pending = [];
      const content = contentOf(step, full);
      if (content === undefined) return [];
      out.push({ role: "user", parts: [{ text: "Spine extract.\n" + content }] });
      continue;
    }

    if (type === "ERROR_MESSAGE") {
      if (pending.length) {
        const target = pending[0]!;
        const msg = step.error ?? contentOf(step, full) ?? "tool error";
        const text = String(msg);
        out.push({
          role: "user",
          parts: [{ functionResponse: { id: target.id, name: target.name, response: { error: text, isError: true } } }],
        });
        pending = pending.slice(1);
      }
      continue;
    }

    if (isResultStep(step) && isCompletedStep(step)) {
      const content = contentOf(step, full);
      if (content === undefined) return [];
      const explicitId = step.tool_call_id;
      let call = explicitId ? pending.find((c) => c.id === explicitId) : undefined;
      if (!explicitId && pending.length) call = pending[0];
      if (!call) return [];
      const callId = call?.id ?? explicitId ?? `transcript_${idx}_0`;
      const callName = call?.name ?? String(step.type ?? "tool_output").toLowerCase();
      const isErr = isToolError(step);
      out.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              id: callId,
              name: callName,
              response: isErr ? { error: content, output: content, isError: true } : { output: content },
            },
          },
        ],
      });
      if (call) pending = pending.filter((c) => c.id !== call!.id);
    }
  }
  return out;
}

function isSyntheticUserText(text: string): boolean {
  const t = text.trim();
  return !t || t.startsWith("<SYSTEM_MESSAGE>") || t.startsWith("<EPHEMERAL_MESSAGE>") ||
    t.startsWith("Spine extract.") || /^<live_compact_notice>[\s\S]*<\/live_compact_notice>$/.test(t);
}

function latestUserAnchor(contents: GeminiContent[]): string {
  for (let i = contents.length - 1; i >= 0; i--) {
    const m = contents[i]!;
    if (m.role !== "user" || m.parts.some((p) => p.functionResponse)) continue;
    const text = m.parts.filter((p) => p.text).map((p) => String(p.text)).join("\n");
    if (!isSyntheticUserText(text)) return fingerprintContent(m);
  }
  return "";
}

export interface HookFoldNoticeParams {
  transcriptPath?: string;
  input?: PostToolUseInput;
  outputResult: string;
  settings: LiveCompactSettings;
  sess: SessionRuntimeState;
  model?: string;
}

export function evaluateHookFoldNotice(params: HookFoldNoticeParams): {
  text: string;
  penroStateJson?: string;
  surfaceGroupsJson?: string;
  attachedNotice: boolean;
} {
  const { transcriptPath, input, settings, sess, model } = params;
  const cleanOutput = params.outputResult;
  if (!settings.stageFold || settings.standDown || settings.frozen || settings.enabled === false) {
    return { text: cleanOutput, attachedNotice: false };
  }
  if (sess.gatewayActiveUntil > Date.now()) {
    return { text: cleanOutput, attachedNotice: false };
  }
  const toolName = input?.toolCall?.name ?? input?.toolName ?? "";
  if (isRecallTool(toolName, input?.toolCall?.args)) {
    return { text: cleanOutput, attachedNotice: false };
  }
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { text: cleanOutput, attachedNotice: false };
  }

  try {
    const rawSteps = readJsonLines(transcriptPath);
    const contents = transcriptToGeminiContents(transcriptPath, { upToStepIdx: input?.stepIdx, steps: rawSteps });
    if (!contents.length) return { text: cleanOutput, attachedNotice: false };

    const callId = input?.toolCall?.id;
    const response = contents.at(-1)?.parts.find(p => p.functionResponse?.id === callId)?.functionResponse;
    if (response?.response && callId) {
      response.response.output = cleanOutput;
    } else if (callId && input?.result !== undefined) {
      if (contents.some(msg => msg.parts.some(p => p.functionResponse?.id === callId))) {
        return { text: cleanOutput, attachedNotice: false };
      }
      if (!contents.at(-1)?.parts.some(p => p.functionCall?.id === callId)) {
        contents.push({ role: "model", parts: [{ functionCall: { id: callId, name: toolName, args: input.toolCall?.args } }] });
      }
      contents.push({ role: "user", parts: [{ functionResponse: { id: callId, name: toolName, response: { output: cleanOutput } } }] });
    }

    const runtime = hydratePenroRuntime(
      settings,
      model,
      settings.contextWindow || undefined,
      undefined,
      sess.penroStateJson
    );
    setFoldProvider(runtime, input?._meta?.provider);

    for (let i = rawSteps.length - 1; i >= 0; i--) {
      const s = rawSteps[i]!;
      if (s.type !== "PLANNER_RESPONSE") continue;
      const prompt = Number(s.input_tokens ?? 0) + Number(s.cache_read_tokens ?? 0) + Number(s.cache_write_tokens ?? 0);
      observeProviderUsage(runtime, prompt, Number(s.output_tokens ?? 0));
      break;
    }

    const anchor = latestUserAnchor(contents);
    if (anchor && anchor !== sess.lastTurnAnchorFp) {
      sess.lastTurnAnchorFp = anchor;
      observeNewUserTurn(runtime);
    }

    const stepCount = rawSteps.filter((s) => s.type === "PLANNER_RESPONSE").length;
    if (stepCount > runtime.steps) runtime.steps = stepCount;

    runtime.appendOnly = Boolean(requestGuard(contents, settings, runtime.model));
    const measuredTokens = contents.reduce((sum, m) => sum + estimateContentTokens(m), 0);
    const groups = buildSurfaceGroups(contents, fingerprintContent, estimateContentTokens);
    const notice = generateStageFoldNotice(runtime, groups, settings, measuredTokens);

    sess.lastFoldTokensEst = measuredTokens;

    const penroStateJson = serializePenroRuntime(runtime, model);
    const surfaceGroupsJson = JSON.stringify(groups);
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
