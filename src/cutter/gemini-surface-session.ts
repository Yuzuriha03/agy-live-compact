import { indexToolCalls } from "../upstream/plan.js";
import type { GeminiContent } from "../types.js";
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
  name: string;
}

export interface ToolPairingIndex {
  responseCallByPart: Map<string, ToolPairItem>;
}

/**
 * Pair Gemini functionCall and functionResponse parts by exact ID. One Gemini
 * user turn may contain multiple parallel function responses, each paired to
 * its own preceding call.
 */
export function pairToolResponses(contents: GeminiContent[]): ToolPairingIndex {
  const responseCallByPart = new Map<string, ToolPairItem>();
  const open = new Map<string, ToolPairItem[]>();

  for (let index = 0; index < contents.length; index++) {
    const msg = contents[index]!;
    const parts = msg.parts ?? [];
    // Code Assist may put functionResponse on a model-role message. Only
    // the part kind distinguishes it from a new assistant step. Retain
    // outstanding IDs across a user interruption for late replies.
    if (msg.role === "model" && !hasFunctionResponse(msg)) {
      for (const [partIndex, part] of parts.entries()) {
        const call = part.functionCall;
        if (!call) continue;
        const id = call.id?.trim() || "transcript_" + index + "_" + partIndex;
        const item: ToolPairItem = {
          index, id, name: canonicalToolName(call.name),
        };
        const queue = open.get(id) ?? [];
        queue.push(item);
        open.set(id, queue);
      }
      continue;
    }

    for (const [partIndex, part] of parts.entries()) {
      const response = part.functionResponse;
      if (!response) continue;
      const id = response.id?.trim();
      let item: ToolPairItem | undefined;
      if (id && open.get(id)?.length === 1 && open.get(id)?.[0]?.name === canonicalToolName(response.name)) {
        const queue = open.get(id)!;
        item = queue.shift()!;
        if (!queue.length) open.delete(id);
      } else if (!id) {
        const candidates = [...open.values()].flat().filter((entry) =>
          entry.name === canonicalToolName(response.name)
        );
        if (candidates.length === 1) {
          item = candidates[0]!;
          const queue = open.get(item.id)!;
          queue.shift();
          if (!queue.length) open.delete(item.id);
        }
      }
      if (item) responseCallByPart.set(index + ":" + partIndex, item);
    }
  }
  return { responseCallByPart };
}

function isPluginNotice(msg: GeminiContent): boolean {
  if (isHostSystemEnvelopeOnly(msg) || isCheckpointMessage(msg).isCheckpoint) return false;
  const raw = visibleGeminiText(msg).trim();
  return raw.startsWith("<live_compact_notice>") && raw.endsWith("</live_compact_notice>");
}

export function canonicalToolName(name: string): string {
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
    case "task_boundary":
    case "update_todo":
      return "todo_write";
    default:
      return name;
  }
}

export function canonicalToolArgs(args: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!args) return {};
  const out = { ...args };
  const path = args.file_path ?? args.path ?? args.Path ?? args.AbsolutePath ?? args.TargetFile ?? args.filePath;
  const command = args.command ?? args.CommandLine ?? args.cmd;
  if (out.file_path === undefined && path !== undefined) out.file_path = path;
  if (out.path === undefined && path !== undefined) out.path = path;
  if (out.command === undefined && command !== undefined) out.command = command;
  return out;
}

export function formatGeminiToolResponseText(respObj: Record<string, unknown>): string {
  if (typeof respObj.stdout === "string" || typeof respObj.stderr === "string") {
    if (typeof respObj.exitCode === "number") {
      return JSON.stringify({
        exitCode: respObj.exitCode,
        stdout: { text: typeof respObj.stdout === "string" ? respObj.stdout : "" },
        stderr: { text: typeof respObj.stderr === "string" ? respObj.stderr : "" },
      });
    }
    const parts: string[] = [];
    if (typeof respObj.stdout === "string" && respObj.stdout) parts.push(respObj.stdout);
    if (typeof respObj.stderr === "string" && respObj.stderr) parts.push("[stderr]\n" + respObj.stderr);
    return parts.join("\n") || JSON.stringify(respObj);
  }
  if (typeof respObj.output === "string") return respObj.output;
  if (typeof respObj.result === "string") return respObj.result;
  if (typeof respObj.content === "string") return respObj.content;
  return JSON.stringify(respObj);
}

function contentBlocksForGemini(msg: GeminiContent, index: number): Array<Record<string, unknown>> {
  if (hasFunctionResponse(msg)) {
    return (msg.parts ?? []).filter((p) => Boolean(p.functionResponse)).map((p) => {
      const resp = (p.functionResponse!.response ?? {}) as Record<string, unknown>;
      const text = formatGeminiToolResponseText(resp);
      return { type: "text", text };
    });
  }
  const blocks: Array<Record<string, unknown>> = [];
  for (const [partIndex, p] of msg.parts.entries()) {
    if (typeof p.text === "string") {
      blocks.push({ type: p.thought ? "reasoning" : "text", text: p.text });
    } else if (p.functionCall) {
      blocks.push({
        type: "tool-call",
        id: p.functionCall.id?.trim() || "transcript_" + index + "_" + partIndex,
        name: canonicalToolName(p.functionCall.name),
        arguments: JSON.stringify(canonicalToolArgs(p.functionCall.args)),
      });
    } else {
      blocks.push({ type: "attachment", ...p });
    }
  }
  return blocks;
}

function hasFunctionResponse(msg: GeminiContent): boolean {
  return (msg.parts ?? []).some((p) => Boolean(p.functionResponse));
}

function visibleGeminiText(msg: GeminiContent): string {
  if (hasFunctionResponse(msg)) {
    return (msg.parts ?? []).filter((p) => Boolean(p.functionResponse)).map((p) =>
      formatGeminiToolResponseText((p.functionResponse!.response ?? {}) as Record<string, unknown>)
    ).join("\n");
  }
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
  // Each functionResponse part is projected onto a separate DSH event.
  if (hasFunctionResponse(msg)) {
    return content.reduce((sum, block) => sum + estimateMessage({ role: "tool", content: [block] }), 0);
  }
  return estimateMessage({ role: msg.role === "model" ? "assistant" : "user", content });
}

/**
 * Project a Gemini conversation into DSH surface events.
 *
 * Tool calls appear as assistant/message nodes with their function-call blocks,
 * followed by tool/result events (one event per functionResponse part). Host
 * system envelopes and plugin notices carry runtime-context source metadata so
 * upstream classifyUserEvent does not treat them as genuine user boundaries.
 */
export function createGeminiDshSession(working: GeminiContent[], conversationKey: string) {
  const events: GeminiDshEvent[] = [];
  const seqToEvent = new Map<number, GeminiDshEvent>();
  let currentTurn = 0;
  const pairing = pairToolResponses(working);

  const push = (workingIndex: number, type: GeminiDshEvent["type"], data: Record<string, unknown>, turn: number) => {
    const seq = events.length + 1;
    const ev: GeminiDshEvent = { seq, workingIndex, type, data, turn };
    events.push(ev);
    seqToEvent.set(seq, ev);
  };

  for (let i = 0; i < working.length; i++) {
    const msg = working[i]!;
    const cp = isCheckpointMessage(msg);
    if (isHostSystemEnvelopeOnly(msg) || isPluginNotice(msg)) {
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
    if (msg.role === "model" && !hasFunctionResponse(msg)) {
      currentTurn = Math.max(1, currentTurn);
      const blocks = contentBlocksForGemini(msg, i);
      push(i, "assistant/message", {
        turn: currentTurn,
        message: { role: "assistant", content: blocks },
      }, currentTurn);
      continue;
    }
    if (hasFunctionResponse(msg)) {
      for (const [partIdx, part] of (msg.parts ?? []).entries()) {
        const response = part.functionResponse;
        if (!response) continue;
        const call = pairing.responseCallByPart.get(i + ":" + partIdx);
        const id = call?.id || "unpaired_" + i + "_" + partIdx;
        const text = formatGeminiToolResponseText((response.response ?? {}) as Record<string, unknown>);
        const isErr = Boolean(response.response?.isError || response.response?.error);
        push(i, "tool/result", {
          turn: Math.max(1, currentTurn),
          isError: isErr,
          message: {
            role: "tool", toolCallId: id, isError: isErr, content: [{ type: "text", text }],
          },
        }, Math.max(1, currentTurn));
      }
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
    indexBefore.set(event.seq, !orphaned && pendingIds.size === 0);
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
    indexAfter.set(event.seq, !orphaned && pendingIds.size === 0);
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
      return { role: "user", content: event.data.content };
    },
    _indexEventBeforeUnbalanced: (seq) => !indexBefore.get(seq),
    _indexEventAfterUnbalanced: (seq) => !indexAfter.get(seq),
  };

  const calls = indexToolCalls(events);
  const priced = events.map((event) => estimateDshSurfaceMessage(session.deriveEventMessage(event)));
  const totalTokens = priced.reduce((s, n) => s + n, 0);
  return {
    session,
    events,
    calls,
    estimateMessage: estimateDshSurfaceMessage,
    measurement: { totalTokens, nodes: events.map((e, i) => ({ seq: e.seq, tokens: priced[i] || 0 })) },
    workingIndexOfSeq(seq: number): number {
      return seqToEvent.get(seq)?.workingIndex ?? -1;
    },
  };
}
