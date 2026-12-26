import crypto from "node:crypto";
import { estimateTokens } from "../cutter/token-estimator.js";
import type { IngressEngine } from "../host/ingress-vault.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import type { LiveCompactSettings, SessionRuntimeState } from "../types.js";
import { offload } from "../upstream/penro-ingress.js";
import { ptcDispatches, readTargets } from "../upstream/penro-read-targets.js";
import { hydratePenroRuntime, serializePenroRuntime, type PenroRuntimeController } from "./penro-estimators.js";
import { withShadowDirectory } from "../host/ingress-vault.js";

export const AGY_CONTEXT_TOOL_NAME = "mcp_agy-live-compact_spine_context";

const aliases: Record<string, string> = {
  [AGY_CONTEXT_TOOL_NAME]: "live_compact_context",
  view_file: "read_file",
  view_content_chunk: "read_file",
  execute_bash: "bash",
  run_command: "shell",
  execute_command: "shell",
  shell_exec: "shell",
  list_dir: "list_directory",
  edit_file: "edit",
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  write_file: "write",
  write_to_file: "write",
  task_boundary: "todo_write",
  invoke_subagent: "subagent_run",
  define_subagent: "subagent_run",
  manage_subagents: "subagent_run",
  send_message: "subagent_run",
};

function normalizeToolName(name: string): string {
  const clean = name.trim();
  return Object.hasOwn(aliases, clean) ? aliases[clean]! : clean;
}

// Keep the archive binding stable for previews saved before the search
// pressure exception existed. Translate AGY names only for policy evaluation.
function policyToolName(name: string): string {
  const normalized = normalizeToolName(name);
  switch (normalized) {
    case "grep_search": return "grep";
    case "find_by_name": return "glob";
    case "list_directory": return "ls";
    default: return normalized;
  }
}

function sameToolName(a: string, b: string): boolean {
  return normalizeToolName(a).toLowerCase() === normalizeToolName(b).toLowerCase();
}

export function isRecallTool(name: string, args: Record<string, unknown> = {}): boolean {
  const ownName = /^(?:live_compact_context|penro_context|mcp_(?:agy[-_])?live[-_]compact[-_](?:spine[-_])?(?:context|read|find|fold|replace))$/i;
  if (ownName.test(name)) return true;
  if (name !== "call_mcp_tool" && name !== "CallMcpTool") return false;
  const target = args.toolName ?? args.tool_name ?? args.ToolName ?? args.name;
  const server = args.serverName ?? args.server_name ?? args.ServerName ?? args.server;
  return /^(?:spine|(?:agy[-_])?live[-_]compact(?:[-_]spine)?)$/i.test(String(server ?? "")) ||
    (typeof target === "string" && ownName.test(target));
}

export interface ResultEnvelope {
  text?: string;
  isError: boolean;
  value?: Record<string, unknown>;
}

// Gemini clients encode tool responses either as {output: "..."} or as a
// JSON object carrying exitCode/stdout/stderr. Preserve DSH's explicit isError
// and foreground exitCode semantics for structured shell responses.
export function extractToolResultEnvelope(
  response: Record<string, unknown>,
  explicitIsError?: boolean,
  contextIsError?: boolean
): ResultEnvelope {
  if (typeof response.output === "string") {
    return {
      text: response.output,
      isError: explicitIsError ?? Boolean(response.isError || response.error || contextIsError),
    };
  }
  if (typeof response.content === "string" && typeof response.exitCode !== "number") {
    return {
      text: response.content,
      isError: explicitIsError ?? Boolean(response.isError || response.error || contextIsError),
    };
  }
  if (typeof response.result === "string") {
    return {
      text: response.result,
      isError: explicitIsError ?? Boolean(response.isError || response.error || contextIsError),
    };
  }
  if (response.isError === true || response.error || contextIsError) {
    return {
      text: JSON.stringify(response),
      isError: explicitIsError ?? true,
      value: response,
    };
  }
  if (typeof response.exitCode === "number" && (response.stdout !== undefined || response.stderr !== undefined)) {
    const stdout = typeof response.stdout === "string"
      ? response.stdout
      : typeof (response.stdout as { text?: unknown } | undefined)?.text === "string"
        ? String((response.stdout as { text: string }).text)
        : "";
    const stderr = typeof response.stderr === "string"
      ? response.stderr
      : typeof (response.stderr as { text?: unknown } | undefined)?.text === "string"
        ? String((response.stderr as { text: string }).text)
        : "";
    return {
      text: JSON.stringify(response),
      isError: explicitIsError ?? false,
      value: {
        ...response, kind: response.kind ?? "foreground", exitCode: response.exitCode,
        ...(stdout || stderr ? { stdout, stderr } : {}),
      },
    };
  }
  return { isError: explicitIsError ?? Boolean(response.isError || response.error || contextIsError) };
}

function digestValue(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

export function canonicalToolArgs(args: Record<string, unknown> = {}): Record<string, unknown> {
  const entries = Object.entries(args).filter(([, value]) => value !== undefined).map(([key, value]) => {
    const lower = key.toLowerCase();
    if (["path", "absolutepath", "targetfile", "file_path", "filepath"].includes(lower)) return ["path", String(value).replaceAll("\\", "/")];
    if (["directory", "directorypath", "searchdirectory", "cwd"].includes(lower)) return ["directory", String(value).replaceAll("\\", "/")];
    if (["command", "commandline", "cmd"].includes(lower)) return ["command", value];
    return [lower, value];
  });
  // If a tool supplies two aliases, keep both entries so distinct values are visible.
  return Object.fromEntries(entries.sort(([a], [b]) => String(a).localeCompare(String(b))));
}

// Upstream result.value / result.isError is part of the ingress decision
// (shellExitMarker, structured preview and error floor). The Bridge can only
// replay a stored preview when those same decision inputs match.
type PreviewContext = Pick<IngressInput, "toolName" | "explicitIsError" | "resultValue" | "toolArgs">;

function previewBinding(input: PreviewContext): string {
  return digestValue({
    v: 1,
    toolName: normalizeToolName(input.toolName),
    isError: input.explicitIsError,
    exitCode: input.resultValue?.kind === "foreground" ? input.resultValue.exitCode ?? null : null,
    valueKind: input.resultValue?.kind ?? null,
    args: canonicalToolArgs(input.toolArgs),
  });
}

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

interface ResultPositionContext {
  resultFrom?: number;
  resultPositions?: readonly number[];
}

// Like upstream lookup(), a stored preview belongs to the first result for this
// call ID at or after resultFrom. A later repeated ID keeps its own inline text.
function matchesResultPosition(
  meta: { resultFrom?: unknown; stepIdx?: unknown },
  input: ResultPositionContext
): boolean {
  if (nonNegativeInt(input.resultFrom) === undefined) return true;
  const current = input.resultFrom!;
  const positions = input.resultPositions;
  const storedFrom = nonNegativeInt(meta.resultFrom) ?? nonNegativeInt(meta.stepIdx);
  if (storedFrom === undefined) return !positions || positions.length <= 1;
  if (positions && positions.length > 0) {
    return positions.find(position => position >= storedFrom) === current;
  }
  return current === storedFrom;
}

export interface IngressDecision {
  shouldArchive: boolean;
  refId: string;
  isError: boolean;
  rawTokens: number;
  previewTokens: number;
  savedTokens: number;
  thresholdTokens: number;
  reason: string;
  previewCard?: string;
  updatedPenroJson?: string;
  lengths?: number[];
  resultFrom?: number;
  previewSha256?: string;
}

export interface IngressInput {
  callId: string;
  toolName: string;
  toolArgs?: Record<string, unknown>;
  rawText: string;
  explicitIsError: boolean;
  resultValue?: Record<string, unknown>;
  settings: LiveCompactSettings;
  sessionState: SessionRuntimeState;
  runtime?: PenroRuntimeController;
  guardedPressure?: { limit: number; used: () => number };
  model?: string;
  // Transport/host-supplied PTC dispatches for a run_code outer call. Never
  // read these from model-authored tool arguments.
  ptcDispatches?: readonly IngressPtcDispatch[];
  session?: { id?: string; seq?: number; snapshotEvents?: () => unknown[]; eventAt?: (seq: number) => unknown };
}

export interface IngressPtcDispatch {
  type?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  args?: Record<string, unknown>;
  isError?: boolean;
  rootCallId?: string;
  subCallId?: string;
  callId?: string;
  data?: Record<string, unknown>;
}

const ptcReads = new Set(["read", "read_file", "view", "fs_read"]);

function toDispatchEvents(callId: string, records: readonly IngressPtcDispatch[] | undefined) {
  if (!records?.length) return [];
  return records.map(record => {
    const data: Record<string, unknown> = { ...(record.data ?? {}) };
    const rawName = data.name ?? record.name ?? "";
    data.name = typeof rawName === "string" ? policyToolName(rawName) : rawName;
    data.arguments = data.arguments ?? record.arguments ?? record.args ?? {};
    if (data.subCallId === undefined && record.subCallId !== undefined) data.subCallId = record.subCallId;
    if (data.isError === undefined && record.isError !== undefined) data.isError = record.isError;
    // Match upstream ptcDispatches' `data.rootCallId ?? data.callId` rule:
    // prefer an explicit rootCallId, else preserve an explicit legacy callId.
    if (data.rootCallId === undefined) {
      if (record.rootCallId !== undefined) data.rootCallId = record.rootCallId;
      else if (record.callId !== undefined) data.callId = record.callId;
      else data.rootCallId = callId;
    }
    return {
      type: record.type === "tool/ptc-dispatch-start" ? "tool/ptc-dispatch-start" : "tool/ptc-dispatch",
      data,
    };
  });
}

export function evaluateIngressOffload(input: IngressInput): IngressDecision {
  const { settings, sessionState, rawText, callId, toolName, explicitIsError, toolArgs = {} } = input;
  const rawTokens = Math.max(1, estimateTokens(rawText));
  const result: IngressDecision = {
    shouldArchive: false,
    refId: "ingress:" + callId,
    isError: explicitIsError,
    rawTokens,
    previewTokens: 0,
    savedTokens: 0,
    thresholdTokens: 0,
    reason: "ingress-disabled",
  };
  if (settings.standDown || settings.enabled === false || !settings.ingressOffload || !rawText) return result;
  if (settings.frozen) {
    result.reason = "frozen";
    return result;
  }

  const name = policyToolName(toolName);
  const runtime = input.runtime ?? hydratePenroRuntime(
    settings, input.model, settings.contextWindow, undefined, sessionState.penroStateJson
  );
  const command = toolArgs.command ?? toolArgs.CommandLine ?? toolArgs.cmd;
  const args = {
    ...toolArgs,
    path: toolArgs.path ?? toolArgs.Path ?? toolArgs.AbsolutePath ?? toolArgs.TargetFile,
    directory: toolArgs.directory ?? toolArgs.DirectoryPath ?? toolArgs.SearchDirectory ?? toolArgs.Cwd,
    ...(command !== undefined ? { command } : {}),
  };
  // The shell operand parser correctly ignores commands like "dir". AGY
  // also supplies Cwd separately, which can itself be the archive root.
  if (typeof args.directory === "string" &&
      readTargets("read", { path: args.directory }, settings.shadowDir).length) {
    result.reason = "excluded-tool-or-vault";
    return result;
  }
  const dispatchEvents = toDispatchEvents(callId, input.ptcDispatches);
  const session = input.session
    ? { id: sessionState.conversationId, ...input.session }
    : dispatchEvents.length
      ? { id: sessionState.conversationId, snapshotEvents: () => dispatchEvents }
      : { id: sessionState.conversationId };
  const outerDispatches = name === "run_code" ? ptcDispatches(session, callId) : [];
  const readLike = ["read", "read_file", "view", "fs_read", "str_replace_editor"].includes(name) ||
    (outerDispatches.length > 0 && outerDispatches.every(event => ptcReads.has(String(event.data.name))));
  const pressure = runtime.appendOnly && input.guardedPressure;
  const engine: IngressEngine & {
    avoidsGuardedPressure(agent: unknown, request: unknown, original: number, preview: number): boolean;
  } = {
    thresholdTokens: 0,
    avoidsGuardedPressure(_agent, request, original, preview) {
      if (!pressure || pressure !== request || !(pressure.limit > 0)) return false;
      const used = pressure.used();
      return Number.isSafeInteger(used) && used >= 0 &&
        used + original >= pressure.limit && used + preview < pressure.limit;
    },
    stage(target, text, lengths, extra) {
      if (target !== result.refId || text !== rawText) throw Error("Unexpected ingress archive");
      result.lengths = lengths;
      if (typeof extra?.previewSha256 === "string") result.previewSha256 = extra.previewSha256;
      const fromStage = nonNegativeInt(extra?.resultFrom);
      if (fromStage !== undefined) result.resultFrom = fromStage;
    },
  };
  const response = withShadowDirectory(settings.shadowDir, () => offload(
    engine,
    { name, callId, arguments: args, agent: { session: session as { id: string } } },
    { content: [{ type: "text", text: rawText }], isError: explicitIsError, ...(input.resultValue ? { value: input.resultValue } : {}) },
    {
      ...runtime,
      state: {
        ...runtime.state, frozen: Boolean(settings.frozen || runtime.frozen || runtime.state?.frozen),
        guardedRequest: pressure,
      },
      latest: runtime.latest || sessionState.totalTokensEst,
      estimate: estimateTokens,
      sealed: () => isRecallTool(toolName, toolArgs),
      log(_kind, details) {
        result.savedTokens = details.ingressSavedTokens;
        if (details.reason) result.reason = details.reason;
      },
    },
    settings
  ));
  result.thresholdTokens = engine.thresholdTokens;
  if (!response || !result.lengths) {
    if (!engine.thresholdTokens) result.reason = "excluded-tool-or-vault";
    else if (Buffer.byteLength(rawText) * 2 < engine.thresholdTokens) result.reason = "below-byte-fastpath";
    else if (rawTokens <= engine.thresholdTokens) result.reason = "below-penro-threshold";
    else result.reason = "measured-ev-negative";
    return result;
  }

  result.shouldArchive = true;
  result.previewCard = response.content[0]!.text;
  result.previewTokens = estimateTokens(result.previewCard);
  result.updatedPenroJson = serializePenroRuntime(runtime);
  if (result.reason !== "append-only-pressure") {
    result.reason = rawText.length > 200_000 ? "large-hard-cap" : readLike ? "read-hard-cap" : "penro-ev-positive";
  }
  return result;
}

export function commitIngress(
  store: ISpineStore,
  input: IngressInput,
  decision: IngressDecision,
  metadata: Record<string, unknown>
): boolean {
  if (!decision.shouldArchive || !decision.previewCard) return false;
  const resultFrom = nonNegativeInt(metadata.resultFrom)
    ?? nonNegativeInt(metadata.stepIdx)
    ?? decision.resultFrom;
  // Upstream keys ingress archives by (session.id, target): independent
  // sessions may legitimately share toolCallIds such as call_1.
  const existing = store.getScopedBlob(decision.refId, input.sessionState.conversationId, false);
  if (existing) {
    return canReplayStoredPreview(existing, store, {
      ...input,
      ...(resultFrom !== undefined ? { resultFrom } : {}),
    }) === decision.previewCard;
  }
  const previewSha256 = sha256Hex(decision.previewCard);
  const saved = store.saveBlob({
    refId: decision.refId,
    conversationId: input.sessionState.conversationId,
    kind: "ingress",
    toolName: input.toolName,
    rawText: input.rawText,
    isError: decision.isError,
    meta: {
      ...metadata,
      ...(resultFrom !== undefined ? { resultFrom } : {}),
      preview: decision.previewCard,
      previewSha256,
      previewBinding: previewBinding(input),
      lengths: decision.lengths,
      reason: decision.reason,
      rawTokens: decision.rawTokens,
      previewTokens: decision.previewTokens,
      savedTokens: decision.savedTokens,
    },
  });
  if (!saved.ok) return false;
  input.sessionState.archiveCount++;
  if (decision.updatedPenroJson) input.sessionState.penroStateJson = decision.updatedPenroJson;
  return true;
}

export function canReplayStoredPreview(
  blob: { conversationId: string; toolName: string; metaJson: string; rawText: string } | undefined,
  store: ISpineStore,
  input: Pick<IngressInput, "toolName" | "explicitIsError" | "resultValue" | "toolArgs" | "sessionState" | "rawText">
    & ResultPositionContext
): string | undefined {
  if (!blob) return undefined;
  if (blob.rawText !== input.rawText) return undefined;
  const canonical = store.resolveCanonicalSessionId(input.sessionState.conversationId);
  if (store.resolveCanonicalSessionId(blob.conversationId) !== canonical) return undefined;
  if (!sameToolName(blob.toolName, input.toolName)) return undefined;
  try {
    const meta = JSON.parse(blob.metaJson) as {
      preview?: unknown;
      previewBinding?: unknown;
      previewSha256?: unknown;
      resultFrom?: unknown;
      stepIdx?: unknown;
    };
    if (typeof meta.preview !== "string" || typeof meta.previewBinding !== "string") return undefined;
    if (meta.previewSha256 !== undefined && meta.previewSha256 !== sha256Hex(meta.preview)) return undefined;
    if (meta.previewBinding !== previewBinding(input)) return undefined;
    if (!matchesResultPosition(meta, input)) return undefined;
    return meta.preview;
  } catch {
    return undefined;
  }
}
