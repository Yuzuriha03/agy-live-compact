import { indexToolCalls } from "../upstream/plan.js";
import type { GeminiContent, GeminiPart } from "../types.js";
import { estimateMessage } from "../upstream/token-meter/estimate.js";
import { isCheckpointMessage, isHostSystemEnvelopeOnly } from "../economics/penro-fold.js";

export interface GeminiDshEvent {
  seq: number;
  /** Index in the source Gemini contents array. */
  workingIndex: number;
  type: "user/message" | "assistant/message" | "tool/result" | "system/message";
  data: Record<string, unknown>;
  source?: { kind?: string };
  turn?: number;
}

export interface GeminiDshSession {
  id: string;
  header?: { cwd?: string };
  surface: { nodes: number[] };
  eventAt(seq: number): GeminiDshEvent | undefined;
  deriveEventMessage(event: GeminiDshEvent | undefined): Record<string, unknown> | null;
  _indexEventBeforeUnbalanced(seq: number): boolean;
  _indexEventAfterUnbalanced(seq: number): boolean;
}

export interface ToolPairItem {
  index: number;
  id: string;
  originalId?: string;
  name: string;
}

export interface ToolPairingIndex {
  callIdByPart: Map<string, string>;
  responseCallByPart: Map<string, ToolPairItem>;
  unpairedIdByPart: Map<string, string>;
}

/**
 * Pair Gemini functionCall and functionResponse parts by exact ID. One Gemini
 * user turn may contain multiple parallel function responses, each paired to
 * its own preceding call.
 */
export function pairToolResponses(contents: GeminiContent[]): ToolPairingIndex {
  const callIdByPart = new Map<string, string>();
  const responseCallByPart = new Map<string, ToolPairItem>();
  const unpairedIdByPart = new Map<string, string>();
  const open = new Map<string, ToolPairItem[]>();
  // Synthetic IDs must not claim an actual call or result, including one
  // further down the transcript. Coordinates distinguish synthetic IDs.
  const reserved = new Set<string>();
  for (const msg of contents) {
    for (const part of msg.parts ?? []) {
      if (part.functionCall?.id) reserved.add(part.functionCall.id.trim());
      if (part.functionResponse?.id) reserved.add(part.functionResponse.id.trim());
    }
  }
  function syntheticId(id: string): string {
    while (reserved.has(id)) id += "_";
    return id;
  }

  for (let index = 0; index < contents.length; index++) {
    const msg = contents[index]!;
    const parts = msg.parts ?? [];
    // Resolve exact IDs before falling back to a unique name in the same
    // parallel batch. The projection still emits events in wire order.
    for (const exact of [true, false]) {
      for (const [partIndex, part] of parts.entries()) {
        const response = part.functionResponse;
        if (!response) continue;
        const id = response.id?.trim();
        if (Boolean(id) !== exact) continue;
        const name = canonicalToolName(response.name);
        const candidates = id ? open.get(id) : [...open.values()].flat().filter(entry => entry.name === name);
        const item = candidates?.length === 1 ? candidates[0] : undefined;
        const key = index + ":" + partIndex;
        if (item && item.name === name && open.get(item.id)?.length === 1) {
          open.delete(item.id);
          responseCallByPart.set(key, item);
        } else {
          unpairedIdByPart.set(key, syntheticId("unpaired_" + index + "_" + partIndex));
        }
      }
    }
    // Model-role receipts close the preceding step before any new calls
    // in the same message. Outstanding calls survive user interruptions.
    if (msg.role !== "model") continue;
    for (const [partIndex, part] of parts.entries()) {
      const call = part.functionCall;
      if (!call) continue;
      const originalId = call.id?.trim();
      const id = originalId || syntheticId("transcript_" + index + "_" + partIndex);
      callIdByPart.set(index + ":" + partIndex, id);
      const item: ToolPairItem = {
        index, id, name: canonicalToolName(call.name),
        ...(originalId ? { originalId } : {}),
      };
      const queue = open.get(id) ?? [];
      queue.push(item);
      open.set(id, queue);
    }
  }
  return { callIdByPart, responseCallByPart, unpairedIdByPart };
}

export function isPluginNotice(msg: GeminiContent): boolean {
  if (msg.role !== "user" || msg.parts.length !== 1) return false;
  const part = msg.parts[0]!;
  if (part.thought || part.functionResponse || part.functionCall || typeof part.text !== "string") return false;
  const raw = part.text.trim();
  return raw.startsWith("<live_compact_notice>") && raw.endsWith("</live_compact_notice>");
}

export function canonicalToolName(name: string): string {
  if (/^(?:todo_write|task_boundary|update_todo)$/i.test(name)) return "todo_write";
  switch (name) {
    case "read_file":
    case "view_file":
    case "view_content_chunk":
      return "read";
    case "execute_bash":
    case "run_command":
    case "execute_command":
      return "bash";
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
      return "edit";
    case "write_to_file":
    case "write_file":
      return "write";
    default:
      return name;
  }
}

export function canonicalToolArgs(args: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!args) return {};
  const out = { ...args };
  const path = args.file_path ?? args.path ?? args.filePath ?? args.Path ?? args.AbsolutePath ??
    args.TargetFile ?? args.FilePath ?? args.absolutePath ?? args.targetFile;
  const command = args.command ?? args.CommandLine ?? args.commandLine ?? args.cmd;
  if (out.file_path === undefined && path !== undefined) out.file_path = path;
  if (out.path === undefined && path !== undefined) out.path = path;
  if (out.command === undefined && command !== undefined) out.command = command;
  return out;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

// DSH supplies result.value separately. AGY may place the same status beside
// the output, including on transcript rows with snake_case field names.
export function shellStatus(response: Record<string, unknown>): Record<string, unknown> | undefined {
  const value = asRecord(response.value);
  const exitCode = value?.exitCode ?? value?.exit_code ?? response.exitCode ?? response.exit_code;
  const kind = value?.kind ?? response.kind ?? (typeof exitCode === "number" ? "foreground" : undefined);
  const timedOut = value?.timedOut ?? value?.timed_out ?? response.timedOut ?? response.timed_out;
  const stopped = value?.stopped ?? response.stopped;
  const aborted = value?.aborted ?? response.aborted;
  const signal = value?.signal ?? response.signal;
  const denied = asRecord(value?.sandbox)?.denied ?? asRecord(response.sandbox)?.denied;
  if (kind === undefined && !timedOut && stopped == null && !aborted && !signal && !denied) return;
  return { kind, exitCode, timedOut, stopped, aborted, signal, sandbox: { denied } };
}

export function isGeminiToolError(response?: Record<string, unknown>): boolean {
  if (!response) return false;
  if (response.isError || response.is_error || response.error || response.interrupted === true) return true;
  const value = shellStatus(response);
  if (!value) return false;
  return Boolean(value.timedOut || value.stopped != null || value.aborted || value.signal ||
    asRecord(value.sandbox)?.denied ||
    (value.kind === "foreground" && typeof value.exitCode === "number" && value.exitCode !== 0));
}

export function formatGeminiToolResponseText(respObj: Record<string, unknown>, forSurface = false): string {
  if (typeof respObj.output === "string") return respObj.output;
  if (typeof respObj.content === "string") return respObj.content;
  if (typeof respObj.result === "string") return respObj.result;
  // Preserve the complete structured shell envelope used by ingress and raw
  // archives. Only the legacy plain stream pair has a text-only rendering.
  if ((typeof respObj.stdout === "string" || typeof respObj.stderr === "string") &&
      Object.keys(respObj).every(key => (key === "stdout" || key === "stderr") && typeof respObj[key] === "string")) {
    const parts: string[] = [];
    if (typeof respObj.stdout === "string" && respObj.stdout) parts.push(respObj.stdout);
    if (typeof respObj.stderr === "string" && respObj.stderr) parts.push("[stderr]\n" + respObj.stderr);
    return parts.join("\n") || JSON.stringify(respObj);
  }
  // DSH extracts large diagnostics from stream.text. Adapt string streams
  // only for its event surface, leaving raw captures and reads byte-identical.
  if (forSurface && (typeof respObj.stdout === "string" || typeof respObj.stderr === "string")) {
    const body = { ...respObj };
    if (typeof body.stdout === "string") body.stdout = { text: body.stdout };
    if (typeof body.stderr === "string") body.stderr = { text: body.stderr };
    return JSON.stringify(body);
  }
  return JSON.stringify(respObj);
}

function hasNonResultContent(part: GeminiPart): boolean {
  return !part.functionResponse || typeof part.text === "string" ||
    part.inlineData !== undefined || part.fileData !== undefined || Boolean(part.functionCall);
}

function contentBlocksForGemini(msg: GeminiContent, index: number, pairing?: ToolPairingIndex): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  for (const [partIndex, p] of msg.parts.entries()) {
    if (!hasNonResultContent(p)) continue;
    if (typeof p.text === "string") {
      blocks.push({ type: p.thought ? "reasoning" : "text", text: p.text });
    } else if (p.functionCall) {
      blocks.push({
        type: "tool-call",
        id: pairing?.callIdByPart.get(index + ":" + partIndex) ||
          p.functionCall.id?.trim() || "transcript_" + index + "_" + partIndex,
        name: canonicalToolName(p.functionCall.name),
        arguments: JSON.stringify(canonicalToolArgs(p.functionCall.args)),
      });
    } else {
      const { functionResponse: _response, ...attachment } = p;
      blocks.push({ type: "attachment", ...attachment });
    }
  }
  return blocks;
}

function hasFunctionResponse(msg: GeminiContent): boolean {
  return (msg.parts ?? []).some((p) => Boolean(p.functionResponse));
}

export function isMixedToolResponse(msg: GeminiContent): boolean {
  return hasFunctionResponse(msg) && msg.parts.some(hasNonResultContent);
}

function visibleGeminiText(msg: GeminiContent): string {
  return (msg.parts ?? []).filter((p) => typeof p.text === "string" && !p.thought).map((p) => String(p.text)).join("\n");
}

export function estimateDshSurfaceMessage(message: unknown): number {
  if (!message || typeof message !== "object" || !("content" in message)) return 0;
  const role = "role" in message ? String(message.role) : "user";
  const content = Array.isArray(message.content)
    ? message.content
    : [{ type: "text", text: String(message.content ?? "") }];
  return estimateMessage({ role, content });
}

export function estimateContentTokens(msg: GeminiContent): number {
  const content = contentBlocksForGemini(msg, 0);
  let tokens = 0;
  let hasResult = false;
  for (const part of msg.parts) {
    if (!part.functionResponse) continue;
    hasResult = true;
    const text = formatGeminiToolResponseText(part.functionResponse.response ?? {}, true);
    tokens += estimateMessage({ role: "tool", content: [{ type: "text", text }] });
  }
  if (hasResult && !content.length) return tokens;
  return tokens + estimateMessage({ role: msg.role === "model" ? "assistant" : "user", content });
}

/**
 * Project a Gemini conversation into DSH surface events.
 *
 * Tool calls appear as assistant/message nodes with their function-call blocks,
 * followed by tool/result events (one event per functionResponse part). Host
 * system envelopes and plugin notices carry runtime-context source metadata so
 * upstream classifyUserEvent does not treat them as genuine user boundaries.
 */
export function createGeminiDshSession(
  working: GeminiContent[],
  conversationKey: string,
  systemMessage?: { role: "system"; content: Array<Record<string, unknown>> },
  isHostMessage = isHostSystemEnvelopeOnly,
) {
  const events: GeminiDshEvent[] = [];
  const seqToEvent = new Map<number, GeminiDshEvent>();
  let currentTurn = 0;
  const pairing = pairToolResponses(working);

  const push = (workingIndex: number, type: GeminiDshEvent["type"], data: Record<string, unknown>, turn: number) => {
    const seq = events.length + (systemMessage ? 0 : 1);
    const ev: GeminiDshEvent = { seq, workingIndex, type, data, turn };
    events.push(ev);
    seqToEvent.set(seq, ev);
  };

  // The selector includes the system prompt in the retained prefix. Use
  // node zero so receipt references keep their original surface sequences.
  if (systemMessage) push(-1, "system/message", systemMessage, 0);

  for (let i = 0; i < working.length; i++) {
    const msg = working[i]!;
    const cp = isCheckpointMessage(msg);
    if (isHostMessage(msg) || isPluginNotice(msg)) {
      push(i, "user/message", {
        turn: Math.max(1, currentTurn),
        content: [{ type: "text", text: visibleGeminiText(msg) }],
        source: { kind: "runtime-context" },
      }, Math.max(1, currentTurn));
      continue;
    }
    if (cp.isCheckpoint) {
      push(i, "user/message", {
        turn: Math.max(1, currentTurn),
        content: [{ type: "text", text: visibleGeminiText(msg) }],
        source: { kind: cp.native ? "compact-checkpoint" : "spine-checkpoint", compactionId: cp.compactionId || "cp-" + i },
      }, Math.max(1, currentTurn));
      continue;
    }
    if (hasFunctionResponse(msg)) {
      for (const [partIdx, part] of (msg.parts ?? []).entries()) {
        const response = part.functionResponse;
        if (!response) continue;
        const key = i + ":" + partIdx;
        const id = pairing.responseCallByPart.get(key)?.id ?? pairing.unpairedIdByPart.get(key)!;
        const text = formatGeminiToolResponseText(response.response ?? {}, true);
        const isErr = isGeminiToolError(response.response);
        push(i, "tool/result", {
          turn: Math.max(1, currentTurn),
          resultPartIndex: partIdx,
          isError: isErr,
          message: {
            role: "tool", toolCallId: id, isError: isErr, content: [{ type: "text", text }],
          },
        }, Math.max(1, currentTurn));
      }
      // A single wire message can close a tool step and carry the next
      // request. Price and classify both without splitting the wire message.
      if (!isMixedToolResponse(msg)) continue;
    }
    if (msg.role === "model") {
      currentTurn = Math.max(1, currentTurn);
      const blocks = contentBlocksForGemini(msg, i, pairing);
      push(i, "assistant/message", {
        turn: currentTurn,
        ...(msg.interrupted === true ? { interrupted: true } : {}),
        message: { role: "assistant", content: blocks },
      }, currentTurn);
      continue;
    }
    currentTurn++;
    push(i, "user/message", {
      turn: currentTurn, content: contentBlocksForGemini(msg, i),
    }, currentTurn);
  }

  const indexBefore = new Map<number, boolean>();
  const indexAfter = new Map<number, boolean>();
  const pendingIds = new Set<string>();
  let orphaned = false;
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    indexBefore.set(event.seq, !orphaned && pendingIds.size === 0 && events[i - 1]?.workingIndex !== event.workingIndex);
    const callsInEvent = event.type === "assistant/message"
      ? ((event.data.message as { content?: Array<{ type?: string; id?: string }> } | undefined)?.content || [])
          .filter((block) => block.type === "tool-call")
      : [];
    const id = event.type === "tool/result"
      ? String((event.data.message as { toolCallId?: string }).toolCallId || "")
      : "";
    if (event.type === "tool/result") {
      if (!pendingIds.delete(id)) orphaned = true;
    }
    for (const block of callsInEvent) {
      if (!block.id || pendingIds.has(block.id)) orphaned = true;
      else pendingIds.add(block.id);
    }
    indexAfter.set(event.seq, !orphaned && pendingIds.size === 0 && events[i + 1]?.workingIndex !== event.workingIndex);
  }

  const session: GeminiDshSession = {
    id: conversationKey,
    surface: { nodes: events.map((e) => e.seq) },
    eventAt: (seq) => seqToEvent.get(seq),
    deriveEventMessage: (event) => {
      if (!event) return null;
      if (event.type === "assistant/message" || event.type === "tool/result") {
        return event.data.message as Record<string, unknown>;
      }
      return { role: event.type === "system/message" ? "system" : "user", content: event.data.content };
    },
    _indexEventBeforeUnbalanced: (seq) => !indexBefore.get(seq),
    _indexEventAfterUnbalanced: (seq) => !indexAfter.get(seq),
  };

  // Measurements and fold previews do not need the L2 tool index.
  let calls: ReturnType<typeof indexToolCalls> | undefined;
  const priced = events.map((event) => estimateDshSurfaceMessage(session.deriveEventMessage(event)));
  const totalTokens = priced.reduce((s, n) => s + n, 0);
  return {
    session,
    pairing,
    events,
    get calls() {
      return calls ??= indexToolCalls(events);
    },
    estimateMessage: estimateDshSurfaceMessage,
    measurement: { totalTokens, nodes: events.map((e, i) => ({ seq: e.seq, tokens: priced[i] || 0 })) },
    workingIndexOfSeq(seq: number): number {
      return seqToEvent.get(seq)?.workingIndex ?? -1;
    },
  };
}
