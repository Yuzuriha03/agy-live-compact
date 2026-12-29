import { bindGuardedPressure } from "dsh:planner";
import { sha256Hex } from "../cutter/encoding.js";
import { canonicalToolArgs as surfaceToolArgs, formatGeminiToolResponseText, shellStatus } from "../cutter/gemini-surface-session.js";
import { estimateTokens } from "../cutter/token-estimator.js";
import { withShadowDirectory, type IngressEngine, type IngressMessage } from "../host/ingress-vault.js";
import { bridgeIngress, postExecuteIngress, prepareIngress } from "../host/dsh-tools.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import type { CheckpointState, LiveCompactSettings, SerializedSurfaceGroup, SessionRuntimeState } from "../types.js";
import type { offload } from "../upstream/penro-ingress.js";
import { revisionText } from "../upstream/penro-revisions.js";
import { ingressHint } from "../upstream/penro-ingress-kind.js";
import { isBridgeCallId } from "../upstream/penro-fold.js";
import { ptcDispatches, readTargets } from "../upstream/penro-read-targets.js";
import { parseToolArguments } from "../upstream/plan.js";
import { hydratePenroRuntime, serializePenroRuntime, type PenroRuntimeController } from "./penro-estimators.js";
import { isToolCallSealed, markBridgeRoute } from "../host/tool-lifecycle.js";
import { isSpineContextTool } from "../host/mcp-binding.js";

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
export function policyToolName(name: string): string {
  const normalized = normalizeToolName(name);
  switch (normalized) {
    case "grep_search": return "grep";
    case "find_by_name": return "glob";
    case "list_directory": return "ls";
    case "update_todo": return "todo_write";
    default: return normalized;
  }
}

export function sameToolName(a: string, b: string): boolean {
  return normalizeToolName(a).toLowerCase() === normalizeToolName(b).toLowerCase();
}

export function isRecallTool(name: string, args: Record<string, unknown> = {}): boolean {
  const ownName = /^(?:live_compact_context|penro_context|mcp_(?:agy[-_])?live[-_]compact[-_](?:spine[-_])?(?:context|read|find|fold|replace))$/i;
  if (isSpineContextTool(name) || ownName.test(name)) return true;
  if (name !== "call_mcp_tool" && name !== "CallMcpTool") return false;
  const target = args.toolName ?? args.tool_name ?? args.ToolName ?? args.name;
  const server = args.serverName ?? args.server_name ?? args.ServerName ?? args.server;
  return /^(?:spine|(?:agy[-_])?live[-_]compact(?:[-_]spine)?)$/i.test(String(server ?? "")) ||
    (typeof target === "string" && ownName.test(target));
}

export interface ResultEnvelope {
  text?: string;
  field?: "output" | "content" | "result";
  isError: boolean;
  value?: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function toolTextField(response: Record<string, unknown>) {
  for (const field of ["output", "content", "result"] as const) {
    if (typeof response[field] === "string") return field;
  }
}

function containsAttachment(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsAttachment);
  const obj = asRecord(value);
  if (!obj) return false;
  if ("parts" in obj || "inlineData" in obj || "fileData" in obj) return true;
  if (obj.type === "image" || obj.type === "audio" || obj.type === "attachment") return true;
  return Object.values(obj).some(containsAttachment);
}

export function extractToolResultEnvelope(
  response: Record<string, unknown>,
  explicitIsError?: boolean,
  contextIsError?: boolean
): ResultEnvelope {
  const isError = explicitIsError ?? Boolean(
    response.isError || response.is_error || response.error || response.interrupted === true || contextIsError
  );
  const value = shellStatus(response);
  // Here replacement would cover the whole envelope. Preserve attachments
  // and use the same text as raw capture for plain streams and JSON results.
  const field = toolTextField(response);
  if (!field && (!asRecord(response) || containsAttachment(response))) return { isError, value };
  return { field, text: formatGeminiToolResponseText(response), isError, value };
}

function digestValue(value: unknown): string {
  return sha256Hex(JSON.stringify(value));
}

export function canonicalToolArgs(args: Record<string, unknown> = {}) {
  const entries = Object.entries(args).filter(([, value]) => value !== undefined).map(([key, value]) => {
    const lower = key.toLowerCase();
    let canonical = lower;
    if (["path", "absolutepath", "targetfile", "file_path", "filepath"].includes(lower)) canonical = "path";
    if (["directory", "directorypath", "searchdirectory", "cwd"].includes(lower)) canonical = "directory";
    if (["command", "commandline", "cmd"].includes(lower)) canonical = "command";
    if ((canonical === "path" || canonical === "directory") && typeof value === "string") {
      value = value.replaceAll("\\", "/");
    }
    return { canonical, key, value };
  });
  // Preserve the legacy object for unambiguous calls. For collisions, bind
  // every spelling and value in a distinct JSON shape, independent of order.
  if (new Set(entries.map(entry => entry.canonical)).size !== entries.length) {
    return entries.sort((a, b) => a.key.localeCompare(b.key));
  }
  entries.sort((a, b) => a.canonical.localeCompare(b.canonical));
  return Object.fromEntries(entries.map(({ canonical, value }) => [canonical, value]));
}

export function rawCallBinding(toolName: string, toolArgs?: Record<string, unknown>): string {
  return digestValue({ toolName: normalizeToolName(toolName), args: canonicalToolArgs(toolArgs) });
}

// A Hook step and a Bridge contents index have different origins. Only a
// single matching response on the active Bridge can identify a handoff.
export function uniqueBridgeResult(
  store: ISpineStore, conversationId: string, id: string, text: string,
): boolean {
  const session = store.getSessionState(conversationId);
  if (session.gatewayActiveUntil <= Date.now() || !session.surfaceGroupsJson) return false;
  try {
    const groups: SerializedSurfaceGroup[] = JSON.parse(session.surfaceGroupsJson);
    let found = false;
    for (const group of groups) {
      for (const message of group.messages) {
        if (message.role !== "tool" || message.toolCallId !== id) continue;
        if (found || message.resultOrdinal !== 0 || message.text !== text) return false;
        found = true;
      }
    }
    return found;
  } catch {
    return false;
  }
}

// Only the Hook sees the nested dispatches. Bind its decision to the exact
// outer result so Bridge retries can honor it without storing dispatch data.
export function ptcExclusionDigest(callId: string, args: Record<string, unknown> | undefined, text: string): string {
  return digestValue([callId, rawCallBinding("run_code", args), sha256Hex(text)]);
}

// Upstream result.value / result.isError is part of the ingress decision
// (shellExitMarker, structured preview and error floor). The Bridge can only
// replay a stored preview when those same decision inputs match.
type PreviewContext = Pick<IngressInput,
  "toolName" | "explicitIsError" | "resultValue" | "resultMeta" | "toolArgs" | "ptcDispatches" | "session" |
  "rootCallId" | "parentCallId" | "parent" | "signal"
> & { callId?: string };

// Bind only the host's pricing signal. Neither raw tool values nor arguments
// are presentation metadata. DSH itself resolves precedence in readIngress.
export { ingressHint };

function presentationMeta(meta: unknown) {
  const source = asRecord(meta);
  const ingress = asRecord(source?.liveCompact)?.ingress;
  if (ingress === undefined && source?.toolOperation === undefined) return;
  return {
    liveCompact: ingress === undefined ? undefined : { ingress },
    toolOperation: source?.toolOperation,
  };
}

function previewBinding(input: PreviewContext, dispatches = dispatchesFor(input)): string {
  const value = input.resultValue;
  const meta = input.toolName.trim() === "run_code" ? undefined : presentationMeta(input.resultMeta);
  return digestValue({
    v: 1,
    toolName: normalizeToolName(input.toolName),
    isError: input.explicitIsError,
    exitCode: value?.kind === "foreground" ? value.exitCode ?? null : null,
    valueKind: value?.kind ?? null,
    args: canonicalToolArgs(input.toolArgs),
    // Omit inactive flags so ordinary v1 bindings remain byte compatible.
    // Upstream treats even stopped:false as a present stop reason.
    timedOut: value?.timedOut || undefined,
    stopped: value?.stopped ?? undefined,
    aborted: value?.aborted || undefined,
    signal: value?.signal || undefined,
    denied: asRecord(value?.sandbox)?.denied || undefined,
    rootCallId: input.rootCallId !== input.callId ? input.rootCallId : undefined,
    parent: input.parentCallId || (input.parent ? true : undefined),
    dispatches: dispatches.length ? dispatches : undefined,
    ingress: meta?.liveCompact?.ingress,
    toolOperation: meta?.toolOperation,
    table: asRecord(input.resultMeta?.liveCompact)?.table,
  });
}

// The Bridge receives the original outer call but no nested dispatches.
// Bind the complete observable result separately from the Hook-only proof.
export function outerResultBinding(input: PreviewContext & { rawText: string }): string {
  return digestValue([
    input.callId, sha256Hex(input.rawText),
    previewBinding({ ...input, resultMeta: undefined, ptcDispatches: undefined, session: undefined }),
  ]);
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

interface ResultPositionContext {
  stepIdx?: number;
  resultFrom?: number;
  resultOrdinal?: number;
  resultPositions?: readonly number[];
}

// Like upstream lookup(), a stored preview belongs to the first result for this
// call ID at or after resultFrom. A later repeated ID keeps its own inline text.
function matchesResultPosition(
  meta: { source?: unknown; resultFrom?: unknown; stepIdx?: unknown; resultOrdinal?: unknown },
  input: ResultPositionContext
): boolean {
  if (meta.resultOrdinal !== undefined && input.resultOrdinal !== undefined) {
    return nonNegativeInt(meta.resultOrdinal) === input.resultOrdinal;
  }
  if (nonNegativeInt(input.resultFrom) === undefined) return true;
  const current = input.resultFrom!;
  const positions = input.resultPositions;
  // Hook transcript steps and Bridge content indexes have different origins.
  // Only a unique result can be identified across them without an ordinal.
  if (positions && meta.source !== "bridge") return positions.length === 1 && positions[0] === current;
  if (input.stepIdx !== undefined && meta.source === "bridge") return false;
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
  ptcSearch?: boolean;
  readLike?: boolean;
  reason: string;
  previewCard?: string;
  updatedPenroJson?: string;
  lengths?: number[];
  resultFrom?: number;
  previewSha256?: string;
}

export interface IngressInput {
  current?: () => boolean;
  callId: string;
  hookStepIdx?: number;
  resultPositions?: readonly number[];
  rootCallId?: string;
  parentCallId?: string;
  parent?: unknown;
  signal?: AbortSignal;
  toolName: string;
  toolArgs?: Record<string, unknown>;
  rawText: string;
  explicitIsError: boolean;
  resultValue?: Record<string, unknown>;
  // Execution identities and definitions are in-process host capabilities.
  // A serialized call ID is never an execution token.
  token?: symbol | object;
  definition?: { presentCall?: (args: Record<string, unknown>) => unknown };
  resultMeta?: Record<string, unknown>;
  settings: LiveCompactSettings;
  sessionState: SessionRuntimeState;
  runtime?: PenroRuntimeController;
  guardedPressure?: { limit: number; used: () => number };
  model?: string;
  // Transport/host-supplied PTC dispatches for a run_code outer call. Never
  // read these from model-authored tool arguments.
  ptcDispatches?: readonly IngressPtcDispatch[];
  session?: {
    id?: string;
    seq?: number;
    snapshotEvents?: () => unknown[];
    eventAt?: (seq: number) => unknown;
    surface?: { nodes: number[] };
    inheritedEventCount?: number;
    header?: { isSeeded?: boolean; origin?: string };
  };
  revisionHistory?: Pick<NonNullable<IngressInput["session"]>, "seq" | "eventAt" | "surface">;
}

export interface IngressPtcDispatch {
  type?: string;
  name?: string;
  arguments?: Record<string, unknown> | string;
  args?: Record<string, unknown> | string;
  isError?: boolean;
  error?: unknown;
  meta?: Record<string, unknown>;
  rootCallId?: string;
  subCallId?: string;
  callId?: string;
  data?: Record<string, unknown>;
}

function policyArgs(args: Record<string, unknown>) {
  const result = surfaceToolArgs(args);
  // DSH ignores grep patterns when collecting input paths. Keeping the AGY
  // spelling too would make that same pattern look like a second operand.
  if (result.Query !== undefined) {
    result.query ??= result.Query;
    delete result.Query;
  }
  result.directory ??= args.DirectoryPath ?? args.directoryPath ?? args.SearchDirectory ?? args.searchDirectory ??
    args.Cwd ?? args.cwd;
  return result;
}

export function dispatchesFor(input: Pick<PreviewContext, "callId" | "toolName" | "session" | "ptcDispatches">) {
  const { callId, session } = input;
  if (!callId || policyToolName(input.toolName) !== "run_code") return [];
  // Expand compact Hook receipts before letting DSH scope the event stream.
  // Keep issuance events so reused IDs cannot inherit a previous call's reads.
  const source = session?.eventAt || session?.snapshotEvents ? session : {
    snapshotEvents: () => (input.ptcDispatches ?? []).map(record => {
      // Complete events must supply their own rootCallId or legacy callId.
      if (!record || (record.type && record.data)) return record;
      const type = record.type ?? "tool/ptc-dispatch";
      const data = record.data;
      return {
        type,
        data: {
          ...record,
          ...data,
          rootCallId: data?.rootCallId ?? record.rootCallId ?? data?.callId ?? record.callId ?? callId,
          arguments: data?.arguments ?? data?.args ?? record.arguments ?? record.args,
        },
      };
    }),
  };
  return ptcDispatches(source, callId).map(({ type, data }) => ({
    type,
    data: {
      rootCallId: callId,
      callId: data.callId,
      subCallId: data.subCallId,
      name: typeof data.name === "string" ? policyToolName(data.name) : "",
      arguments: policyArgs(parseToolArguments(data.arguments ?? data.args)),
      isError: data.isError,
      error: Boolean(data.error),
      meta: type === "tool/ptc-dispatch" ? presentationMeta(data.meta) : undefined,
    },
  }));
}

// Upstream pressureCandidate has already verified the search events. Strip
// their arguments and substitute local labels before the Bridge handoff.
type PtcSearch = NonNullable<CheckpointState["hookPtcSearches"]>[number];

export function completedPtcSearch(
  input: IngressInput, decision: IngressDecision, events: ReturnType<typeof dispatchesFor>, stepIdx?: number,
): PtcSearch | undefined {
  if (!decision.ptcSearch || decision.readLike) return;
  const dispatches: PtcSearch["dispatches"] = [];
  const labels = new Map<string, string>();
  for (const { type, data } of events) {
    const { name, subCallId } = data;
    if (typeof subCallId !== "string") return;
    const label = labels.get(subCallId) ?? String(labels.size);
    labels.set(subCallId, label);
    dispatches.push({ type, name, subCallId: label, isError: data.isError === false ? false : undefined });
  }
  return { binding: outerResultBinding(input), stepIdx, dispatches };
}

// DSH can meter a bare sample and several frames of different lengths.
// Only the last footer in each frame is ours, earlier ones may be quotations.
function previewRenderer(target: string) {
  const header = "\n[shadow:" + target + "]\n[Live Compact ingress preview:";
  const pointer = "Verbatim output archived as " + target + " — call ";
  return (text: string) => {
    const offset = text.lastIndexOf(header);
    if (offset < 0) return text;
    return text.slice(0, offset) + text.slice(offset).replace(
      pointer + "live_compact_context {", pointer + AGY_CONTEXT_TOOL_NAME + " {",
    );
  };
}

interface PreparedIngress {
  args: Parameters<typeof offload>;
  finish(response: ReturnType<typeof offload>): IngressDecision;
}

function prepareOffload(input: IngressInput): IngressDecision | PreparedIngress {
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
  if (settings.standDown || settings.enabled === false) return result;
  // Even a child with no output can veto pure-read pricing for its parent.
  if ((!settings.ingressOffload || !rawText) && !input.parent && !input.token && !isBridgeCallId(callId)) return result;
  if (settings.frozen) {
    result.reason = "frozen";
    return result;
  }

  const name = policyToolName(toolName);
  const runtime = input.runtime ?? hydratePenroRuntime(
    settings, input.model, settings.contextWindow, undefined, sessionState.penroStateJson, "receipt"
  );
  const args = policyArgs(toolArgs);
  const outerDispatches = dispatchesFor(input);
  // The shell operand parser correctly ignores commands like "dir". AGY
  // also supplies Cwd separately, which can itself be the archive root.
  const inVault = (directory: unknown) => typeof directory === "string" &&
    readTargets("read", { path: directory }, settings.shadowDir).length > 0;
  const history = name === "run_code" ? undefined : input.revisionHistory ?? input.session;
  const session = {
    id: sessionState.conversationId,
    seq: history?.seq ?? input.session?.seq,
    eventAt: (seq: number) => history?.eventAt?.(seq),
    surface: history?.surface ?? { nodes: [] },
    inheritedEventCount: input.session?.inheritedEventCount,
    header: input.session?.header,
    stage: (target: string, text: string, lengths: number[], extra?: { resultFrom?: number }) =>
      engine.stage(target, text, lengths, extra),
    snapshotEvents: () => outerDispatches,
  };
  const render = previewRenderer(result.refId);
  let measuredText = false;
  let measuredPreview = false;
  // DSH can put complete rows in a second text block. Both AGY transports
  // emit a single string, so meter the same joined text that we publish.
  function renderContent(content: IngressMessage["content"]) {
    return content
      .filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
      .map((block, index) => index === 0 ? render(block.text) : block.text)
      .join("\n");
  }
  const pressure = settings.auto !== false && runtime.appendOnly && input.guardedPressure;
  const engine = {
    current: input.current ?? (() => true),
    observeIngress(threshold, read, ptcSearch, large) {
      result.thresholdTokens = threshold;
      if (read) result.readLike = true;
      if (ptcSearch) result.ptcSearch = true;
      result.reason = large ? "large-hard-cap" : read ? "read-hard-cap" : "penro-ev-positive";
    },
    config: { auto: settings.auto !== false },
    appendOnlyGuard: () => runtime.appendOnly,
    ctx: {
      tokenMeter: {
        measure: () => ({ totalTokens: pressure ? pressure.used() : sessionState.totalTokensEst }),
        estimateMessage(message) {
          measuredPreview = true;
          return estimateTokens(renderContent(message.content));
        },
      },
    },
    avoidsGuardedPressure: bindGuardedPressure((_agent, _config, request) =>
      pressure && request === pressure ? pressure.limit : 0),
    tableFits(_agent, controller, total) {
      const ctrl = controller as { contextWindow: number; latest: number };
      const window = ctrl.contextWindow;
      if (!Number.isSafeInteger(window) || window <= 0) return false;
      const limit = (pressure ? pressure.limit : 0) || Math.floor(window / 2);
      const used = Math.max(ctrl.latest, engine.ctx.tokenMeter.measure().totalTokens);
      return Number.isSafeInteger(used) && used >= 0 && used + total + 512 < limit;
    },
    tableChange(_agent, request, body) {
      // AGY's projection supplies the verified original inline. Never
      // follow a printed pointer through the upstream filesystem vault.
      if (request.preview || request.inline === undefined) return;
      try {
        return revisionText(session.id, request, body);
      } catch {
        return;
      }
    },
    stage(target, text, lengths, extra) {
      if (target !== result.refId || text !== rawText) throw Error("Unexpected ingress archive");
      result.lengths = lengths;
      const fromStage = input.revisionHistory ? undefined : nonNegativeInt(extra?.resultFrom);
      if (fromStage !== undefined) result.resultFrom = fromStage;
    },
  } satisfies IngressEngine & Record<string, unknown>;
  const exec = prepareIngress({
    name, callId, arguments: args, agent: { session },
    rootCallId: input.rootCallId, parent: input.parent || input.parentCallId, signal: input.signal,
    token: input.token,
    // Presentation sees the original operation, before path alias expansion.
    definition: input.definition && { presentCall: () => input.definition?.presentCall?.(toolArgs) },
  });
  const toolResult = {
    content: [{ type: "text" as const, text: rawText }],
    isError: explicitIsError,
    value: input.resultValue,
    meta: input.resultMeta,
  };
  const controller: Parameters<typeof offload>[3] = {
    ...runtime,
    markBridge() {
      markBridgeRoute(runtime);
      sessionState.penroStateJson = serializePenroRuntime(runtime);
    },
    state: {
      ...runtime.state, frozen: Boolean(settings.frozen || runtime.frozen || runtime.state?.frozen),
      guardedRequest: pressure,
    },
    // Report the last stage DSH reached, including its pressure-adjusted
    // fast paths, without recomputing a threshold or metering a result twice.
    estimate(text) {
      if (text === rawText) {
        measuredText = true;
        return rawTokens;
      }
      measuredPreview = true;
      return estimateTokens(render(text));
    },
    sealed: () => inVault(args.directory) || outerDispatches.some(event => inVault(event.data.arguments.directory)) ||
      isRecallTool(toolName, toolArgs) || isToolCallSealed(runtime, {
        transport: "host-tool", callId, rootCallId: input.rootCallId, parentCallId: input.parentCallId,
      }),
    log(_kind, details, record) {
      record?.();
      result.savedTokens = details.ingressSavedTokens;
      if (details.reason) result.reason = details.reason;
    },
  };
  return {
    args: [engine, exec, toolResult, controller, settings],
    finish(response) {
      if (!response || !result.lengths) {
        if (!result.thresholdTokens) result.reason = "excluded-tool-or-vault";
        else if (!measuredText) result.reason = "below-byte-fastpath";
        else if (!measuredPreview) result.reason = "below-penro-threshold";
        else result.reason = "measured-ev-negative";
        return result;
      }
      result.shouldArchive = true;
      result.previewCard = renderContent(response.content);
      result.previewSha256 = sha256Hex(result.previewCard);
      result.previewTokens = rawTokens - result.savedTokens;
      result.updatedPenroJson = serializePenroRuntime(runtime);
      return result;
    },
  };
}

export function evaluateIngressOffload(input: IngressInput): IngressDecision {
  const pending = prepareOffload(input);
  if (!("args" in pending)) return pending;
  const declared = asRecord(input.resultMeta?.liveCompact)?.table !== undefined;
  return pending.finish(withShadowDirectory(input.settings.shadowDir, () => bridgeIngress(declared, ...pending.args)));
}

export async function evaluateHookIngressOffload(input: IngressInput): Promise<IngressDecision> {
  const pending = prepareOffload(input);
  if (!("args" in pending)) return pending;
  return pending.finish(await withShadowDirectory(input.settings.shadowDir, () => postExecuteIngress(...pending.args)));
}

export function commitIngress(
  store: ISpineStore,
  input: IngressInput,
  decision: IngressDecision,
  metadata: Record<string, unknown>
): boolean {
  if (!decision.shouldArchive || !decision.previewCard || input.signal?.aborted || input.current?.() === false) return false;
  const resultFrom = nonNegativeInt(metadata.resultFrom)
    ?? nonNegativeInt(metadata.stepIdx)
    ?? decision.resultFrom;
  // Upstream keys ingress archives by (session.id, target): independent
  // sessions may legitimately share toolCallIds such as call_1.
  const existing = store.getScopedBlob(decision.refId, input.sessionState.conversationId, false);
  if (existing) {
    return canReplayStoredPreview(existing, store, {
      ...input,
      stepIdx: nonNegativeInt(metadata.stepIdx),
      resultOrdinal: nonNegativeInt(metadata.resultOrdinal),
      ...(resultFrom !== undefined ? { resultFrom } : {}),
    }) === decision.previewCard;
  }
  // A completed event may return after a setting change or a retry. It has
  // already been admitted inline, so don't charge a second copy as ingress.
  const conversationId = input.sessionState.conversationId;
  let hookStepIdx: number | undefined;
  let originals;
  try {
    originals = store.listRawToolResults(conversationId, input.callId);
  } catch {
    return false;
  }
  for (const raw of originals) {
    if (raw.rawText !== input.rawText) continue;
    const prior = JSON.parse(raw.metaJson || "{}");
    const fromBridge = prior.source === "bridge";
    if (fromBridge === (metadata.source === "bridge")) {
      const sameEvent = fromBridge
        ? prior.resultOrdinal === metadata.resultOrdinal
        : prior.stepIdx !== undefined && prior.stepIdx === metadata.stepIdx;
      if (sameEvent) return false;
      continue;
    }
    if (raw.isError !== input.explicitIsError ||
        prior.rawCallBinding !== rawCallBinding(input.toolName, input.toolArgs)) continue;
    if (!fromBridge && input.resultPositions?.length === 1) {
      // Only now does Bridge know whether the same Hook receipt can avoid
      // pressure. Preserve its original selector for subsequent bare reads.
      const step = nonNegativeInt(prior.stepIdx);
      if (decision.reason !== "append-only-pressure" || step === undefined || hookStepIdx !== undefined) return false;
      if (input.toolName.trim() === "run_code" && (step !== input.hookStepIdx || !input.ptcDispatches?.length)) return false;
      hookStepIdx = step;
    }
    if (fromBridge && prior.resultOrdinal === 0 &&
        uniqueBridgeResult(store, conversationId, input.callId, input.rawText)) return false;
  }
  const previewSha256 = sha256Hex(decision.previewCard);
  const dispatches = dispatchesFor(input);
  const binding = previewBinding(input, dispatches);
  const handoff = dispatches.length ? digestValue([binding, outerResultBinding(input)]) : undefined;
  const table = asRecord(input.resultMeta?.liveCompact)?.table;
  const hookResult = metadata.source !== "bridge" && (ingressHint(input.resultMeta) !== undefined || table !== undefined)
    ? digestValue([binding, outerResultBinding(input)]) : undefined;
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
      previewBinding: binding,
      table,
      ...(handoff ? { ptcOuterBinding: handoff } : {}),
      ...(hookResult ? { hookResultBinding: hookResult } : {}),
      ...(hookStepIdx !== undefined ? { hookStepIdx, rawCallBinding: rawCallBinding(input.toolName, input.toolArgs) } : {}),
      lengths: decision.lengths,
      reason: decision.reason,
      rawTokens: decision.rawTokens,
      previewTokens: decision.previewTokens,
      savedTokens: decision.savedTokens,
    },
  });
  if (!saved.ok || input.current?.() === false) return false;
  if (input.rawText.length > 200000) {
    const stored = store.getScopedBlob(decision.refId, conversationId, false);
    if (!stored || stored.sha256 !== saved.sha256 || stored.rawText !== input.rawText) return false;
  }
  input.sessionState.archiveCount++;
  if (decision.updatedPenroJson) input.sessionState.penroStateJson = decision.updatedPenroJson;
  return true;
}

export function canReplayStoredPreview(
  blob: { conversationId: string; toolName: string; metaJson: string; rawText: string } | undefined,
  store: ISpineStore,
  input: PreviewContext & Pick<IngressInput, "sessionState" | "rawText"> & ResultPositionContext
): string | undefined {
  if (!blob || input.signal?.aborted) return undefined;
  if (blob.rawText !== input.rawText) return undefined;
  const canonical = store.resolveCanonicalSessionId(input.sessionState.conversationId);
  if (store.resolveCanonicalSessionId(blob.conversationId) !== canonical) return undefined;
  if (!sameToolName(blob.toolName, input.toolName)) return undefined;
  try {
    const meta = JSON.parse(blob.metaJson) as {
      source?: unknown;
      preview?: unknown;
      previewBinding?: unknown;
      ptcOuterBinding?: unknown;
      hookResultBinding?: unknown;
      previewSha256?: unknown;
      resultFrom?: unknown;
      resultOrdinal?: unknown;
      stepIdx?: unknown;
    };
    if (typeof meta.preview !== "string" || typeof meta.previewBinding !== "string") return undefined;
    if (meta.previewSha256 !== undefined && meta.previewSha256 !== sha256Hex(meta.preview)) return undefined;
    if (meta.previewBinding !== previewBinding(input)) {
      if (!input.callId || input.ptcDispatches || input.session || input.resultPositions?.length !== 1) return undefined;
      const ptc = input.toolName.trim() === "run_code";
      if (!ptc && (meta.source === "bridge" || ingressHint(input.resultMeta) !== undefined ||
          asRecord(input.resultMeta?.liveCompact)?.table !== undefined)) return undefined;
      const expected = ptc ? meta.ptcOuterBinding : meta.hookResultBinding;
      if (expected !== digestValue([meta.previewBinding, outerResultBinding(input)])) return undefined;
    }
    if (!matchesResultPosition(meta, input)) return undefined;
    return meta.preview;
  } catch {
    return undefined;
  }
}
