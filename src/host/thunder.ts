import type {
  DualProtocolGeminiPayload,
  GeminiContent,
  GeminiPart,
  SessionRuntimeState,
} from "../types.js";
import { RESULT_ORDINAL } from "../types.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import { sha256Hex } from "../cutter/encoding.js";
import { decideThunder } from "../upstream/thunder.js";
import { buildThunderInput, estimateOfficialSummaryInput, preSlimOfficialInput } from "dsh:planner";
import { messageText } from "../upstream/plan.js";
import { createGeminiDshSession, estimateDshSurfaceMessage, isGeminiToolError, isMixedToolResponse, pairToolResponses } from "../cutter/gemini-surface-session.js";
import { canReplayStoredPreview, extractToolResultEnvelope, rawCallBinding, sameToolName } from "../economics/penro-ingress.js";
import { normalizeContentForFingerprint, stripVolatileUserSettingsChange } from "../economics/penro-fold.js";
import { validArchiveId } from "../upstream/penro-ids.js";
import { PRUNE_MARKER, pruneMarkerPositions } from "../upstream/prune-marker.js";
import { prunedTextContradictsOriginal } from "../upstream/raw.js";

/** DSH Live Compact 雷霆路径 (Thunder path), an experimental model summarization mode. */
export interface ThunderState {
  previous: string;
  prefixTokens: number;
}

export interface ThunderPrefix {
  characters: number;
  digest: string;
  prefixTokens: number;
}

export type ThunderDetection =
  | { kind: "passthrough"; reason: string }
  | {
      kind: "native-compaction";
      history: GeminiContent[];
      tail: GeminiContent[];
    };

export type ThunderResult =
  | {
      kind: "disabled" | "passthrough";
      mode: "passthrough";
      payload: DualProtocolGeminiPayload;
      reason: string;
    }
  | {
      kind: "attach";
      mode: "attach";
      payload: DualProtocolGeminiPayload;
      nextState: ThunderState;
      reason: string;
    }
  | {
      kind: "send-less";
      mode: "send-less";
      payload: DualProtocolGeminiPayload;
      nextState: ThunderState;
      taskLine: string;
      reason: string;
    };

export interface PrepareThunderOptions {
  enabled?: boolean;
  state?: Partial<ThunderState>;
  prefix?: ThunderPrefix;
  /** Reuse a prior detectNativeCompaction(payload) result to skip revalidation. */
  detection?: ThunderDetection;
  modelKind?: "27b" | "flash";
  prefixTokens?: number;
  attachMaxTokens?: number;
}

const KNOWN_PART_KEYS = new Set([
  "text",
  "thought",
  "thoughtSignature",
  "functionCall",
  "functionResponse",
]);

const SUMMARY_HEADER = "Write a continuation summary";
const SUMMARY_WRAP_END = "Wrap your response in <summary></summary> tags.";
const SUMMARY_BEGIN = "Begin your summary with the following line, verbatim";
const SUMMARY_END = "End your summary with the following block, verbatim";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readContents(
  payload: DualProtocolGeminiPayload,
): GeminiContent[] | undefined {
  const requestContents = payload.request?.contents;
  const rootContents = payload.contents;
  if (requestContents !== undefined && rootContents !== undefined && requestContents !== rootContents) {
    return undefined;
  }
  if (Array.isArray(requestContents)) return requestContents;
  if (Array.isArray(rootContents)) return rootContents;
  return undefined;
}

function plainText(content: GeminiContent): string | undefined {
  if (!content || (content.role !== "user" && content.role !== "model")) return undefined;
  if (!Array.isArray(content.parts) || content.parts.length === 0) return undefined;
  const texts: string[] = [];
  for (const part of content.parts) {
    if (!isRecord(part) || part.thought === true || typeof part.text !== "string") return undefined;
    for (const key of Object.keys(part)) {
      if (key !== "text" && key !== "thoughtSignature") return undefined;
    }
    texts.push(part.text);
  }
  return texts.join("");
}

function isWrapped(text: string, tag: string): boolean {
  const trimmed = text.trim();
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  return (
    trimmed.startsWith(open) &&
    trimmed.endsWith(close) &&
    trimmed.slice(open.length, -close.length).trim().length > 0
  );
}

function isSupportedPart(part: GeminiPart): boolean {
  if (!isRecord(part)) return false;
  for (const key of Object.keys(part)) {
    if (!KNOWN_PART_KEYS.has(key)) return false;
  }
  if (part.text !== undefined && typeof part.text !== "string") return false;
  if (part.thought !== undefined && typeof part.thought !== "boolean") return false;
  if (part.thoughtSignature !== undefined && typeof part.thoughtSignature !== "string") return false;

  const hasCall = part.functionCall !== undefined;
  const hasResponse = part.functionResponse !== undefined;
  if (hasCall && hasResponse) return false;
  if (hasCall) {
    const call = part.functionCall;
    if (
      !isRecord(call) ||
      typeof call.name !== "string" ||
      call.name.length === 0 ||
      (call.id !== undefined && typeof call.id !== "string") ||
      (call.args !== undefined && !isRecord(call.args))
    ) {
      return false;
    }
  }
  if (hasResponse) {
    const response = part.functionResponse;
    if (
      !isRecord(response) ||
      typeof response.name !== "string" ||
      response.name.length === 0 ||
      (response.id !== undefined && typeof response.id !== "string") ||
      (response.response !== undefined && !isRecord(response.response))
    ) {
      return false;
    }
  }
  return hasCall || hasResponse || typeof part.text === "string";
}

function isSupportedContent(content: GeminiContent): boolean {
  if (!content || (content.role !== "user" && content.role !== "model")) return false;
  if (!Array.isArray(content.parts) || content.parts.length === 0) return false;
  return content.parts.every(isSupportedPart) && !isMixedToolResponse(content);
}

// AGY 1.6.x ships two native-compaction instruction families:
// 1. Default: asks for a continuation summary and ends with the <summary> wrap line.
// 2. Begin/End override: supplies verbatim begin/end blocks (and may also end with the wrap line).
// Neither real-family requires a <result> wrapper.
function isNativeSummaryInstruction(text: string, checkpoint: boolean): boolean {
  const trimmed = stripVolatileUserSettingsChange(text.trim()).trimEnd();
  // User requests quote templates inside <USER_REQUEST> in ordinary traffic.
  // Native compaction instructions are host-appended raw text.
  if (trimmed.startsWith("<USER_REQUEST>") || trimmed.startsWith("<SYSTEM_MESSAGE>") ||
      trimmed.startsWith("<ADDITIONAL_METADATA>") ||
      /<USER_REQUEST>[\s\S]*?<\/USER_REQUEST>/.test(trimmed)) {
    return false;
  }
  if (!trimmed.includes(SUMMARY_HEADER)) return false;
  if (checkpoint && trimmed.includes("<summary>") && trimmed.includes("</summary>")) return true;
  const defaultTemplate = trimmed.endsWith(SUMMARY_WRAP_END);
  const beginEndOverride =
    trimmed.includes(SUMMARY_BEGIN) &&
    trimmed.includes(SUMMARY_END);
  return defaultTemplate || beginEndOverride;
}

interface CandidateTail {
  history: GeminiContent[];
  tail: GeminiContent[];
}

// Matches the CLI-observed three-message tail first (the first message may carry
// ADDITIONAL_METADATA), then conservative shorter tails when the final user
// message carries a complete native summary instruction.
function matchCandidateTail(contents: GeminiContent[], checkpoint: boolean): CandidateTail | undefined {
  if (contents.length < 2) return undefined;
  const last = contents.at(-1);
  if (!last || last.role !== "user") return undefined;
  const instruction = plainText(last);
  if (instruction === undefined || !isNativeSummaryInstruction(instruction, checkpoint)) return undefined;

  // Code Assist can surround the system message with host-only delimiters.
  const system = contents.at(-2)!;
  const systemText = system.role === "user" ? plainText(system) : undefined;
  const hasSystem = systemText !== undefined && (isWrapped(systemText, "SYSTEM_MESSAGE") ||
    (checkpoint && /<SYSTEM_MESSAGE>[\s\S]+?<\/SYSTEM_MESSAGE>/.test(systemText)));

  if (hasSystem && contents.length >= 4 && parseCompactionDirective(contents.at(-3)!) !== undefined) {
    return { history: contents.slice(0, -3), tail: contents.slice(-3) };
  }

  // A directive-looking message that does not match the exact first-tail
  // shape (for example truncated metadata) is ambiguous; pass through.
  if (contents.length >= 3) {
    const maybeDirective = contents.at(-3)!;
    if (maybeDirective.role === "user") {
      const text = plainText(maybeDirective);
      if (text?.trim().startsWith("<USER_REQUEST>")) return undefined;
    }
  }

  if (hasSystem && contents.length >= 3) {
    return { history: contents.slice(0, -2), tail: contents.slice(-2) };
  }

  return { history: contents.slice(0, -1), tail: contents.slice(-1) };
}

// Use the same tool message boundaries, shell rendering and reasoning blocks
// as the meter. Host reminders cannot become the last user task.
function summaryMessages(history: GeminiContent[]) {
  const { events, session } = createGeminiDshSession(history, "summary");
  return events.map(event => {
    const message = session.deriveEventMessage(event)!;
    const role = event.type === "user/message" && event.data.source ? "system" : String(message.role);
    return { role, content: message.content };
  });
}

function parseCompactionDirective(content: GeminiContent): string | undefined {
  if (content.role !== "user") return undefined;
  const text = plainText(content);
  if (text === undefined) return undefined;
  return extractUserRequestDirective(text);
}

function extractUserRequestDirective(text: string): string | undefined {
  const match = /^<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>([\s\S]*)$/.exec(stripVolatileUserSettingsChange(text.trim()));
  if (!match) return undefined;
  const directive = match[1]?.trim();
  if (!directive) return undefined;
  const rest = match[2]?.trim() ?? "";
  if (rest && !isWrapped(rest, "ADDITIONAL_METADATA")) return undefined;
  return directive;
}

// The DSH renderer inserts newlines between blocks. Reassemble split envelope
// tags for directive detection without changing the rendered summary history.
function taskText(message: { role: string; content: unknown }): string {
  const blocks = message.content;
  if (Array.isArray(blocks) && blocks.length > 1 && blocks.every(block => block.type === "text")) {
    const parts = blocks.map(block => ({ text: block.text }));
    const task = normalizeContentForFingerprint({ role: "user", parts });
    const joined = task.parts.map(part => part.text).join("");
    if (task.parts !== parts || joined.trimStart().startsWith("<USER_REQUEST>")) return joined;
  }
  return messageText(message);
}

function selectTaskLine(history: { role: string; content: unknown }[]): string {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const item = history[index];
    if (!item || item.role !== "user") continue;
    const text = taskText(item).trim();
    const directive = extractUserRequestDirective(text);
    if (directive !== undefined) return directive;
    if (/^<\/?USER_REQUEST>/.test(text)) continue;
    if (!text || /^<(?:SYSTEM_MESSAGE|ADDITIONAL_METADATA|EPHEMERAL_MESSAGE)>/.test(text)) continue;
    const task = stripVolatileUserSettingsChange(text).trimEnd();
    if (task) return task;
  }
  return "";
}

export function detectNativeCompaction(payload: DualProtocolGeminiPayload): ThunderDetection {
  if (!isRecord(payload)) return { kind: "passthrough", reason: "payload is not an object" };
  const contents = readContents(payload);
  if (!contents) return { kind: "passthrough", reason: "contents are missing or ambiguous" };
  const checkpoint = payload.requestType === "checkpoint";
  if (payload.requestType !== undefined && !checkpoint) {
    return { kind: "passthrough", reason: "ordinary host request" };
  }
  const candidate = matchCandidateTail(contents, checkpoint);
  if (!candidate) {
    return { kind: "passthrough", reason: "request lacks a complete native compaction instruction" };
  }
  if (candidate.history.length === 0) {
    return { kind: "passthrough", reason: "native compaction instruction lacks preceding history" };
  }

  for (const content of candidate.history) {
    if (!isSupportedContent(content)) {
      return { kind: "passthrough", reason: "history contains unsupported parts or attachments" };
    }
  }

  return { kind: "native-compaction", history: candidate.history, tail: candidate.tail };
}

export function rememberThunderPrefix(
  contents: readonly GeminiContent[],
  previousTokens: number,
): ThunderState {
  const texts = summaryMessages(contents.filter(isSupportedContent)).map(messageText);
  return {
    previous: texts.join("\n"),
    prefixTokens: Number.isFinite(previousTokens) ? previousTokens : 0,
  };
}

// decideThunder only tests whether at least 90% of the previous text agrees.
// Store a digest of that prefix instead of a second copy of the conversation.
export function captureThunderPrefix(contents: GeminiContent[], tokens: number): ThunderPrefix | undefined {
  if (process.env.SPINE_THUNDER !== "1" || !contents.every(isSupportedContent)) return undefined;
  const { previous } = rememberThunderPrefix(contents, tokens);
  if (!previous) return undefined;
  const characters = Math.ceil(previous.length * 0.9);
  return { characters, digest: sha256Hex(previous.slice(0, characters)), prefixTokens: tokens };
}

function verifiedPrefix(next: string, prefix?: ThunderPrefix): string {
  if (!prefix || prefix.characters > next.length) return "";
  const text = next.slice(0, prefix.characters);
  return sha256Hex(text) === prefix.digest ? text : "";
}

// Restore only the local backup. The summary still sees the exact history
// selected by the host, including any already pruned tool responses.
export function restoreSummaryHistory(
  history: GeminiContent[], store: ISpineStore, session: SessionRuntimeState,
): GeminiContent[] {
  const counts = new Map<string, number>();
  let hasExcerpt = false;
  for (const message of history) {
    for (const part of message.parts) {
      const id = (part.functionCall?.id ?? part.functionResponse?.id)?.trim();
      if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
      const body = part.functionResponse?.response;
      if (body && !hasExcerpt) hasExcerpt = ["output", "content", "result"].some(field =>
        typeof body[field] === "string" && (body[field].includes(PRUNE_MARKER) ||
          body[field].includes("[Live Compact ingress preview:")));
    }
  }
  if (!hasExcerpt) return history;
  const { responseCallByPart } = pairToolResponses(history);
  const restore = (part: GeminiPart, index: number, position: number): GeminiPart => {
    const result = part.functionResponse;
    if (!result?.response) return part;
    const paired = responseCallByPart.get(index + ":" + position);
    const id = paired?.originalId;
    // An ID-less response contributes no explicit ID to the count. The
    // pairing must still resolve to exactly one issued call with a real ID.
    if (!id || counts.get(id) !== (result.id?.trim() ? 2 : 1) || !validArchiveId("ingress", id)) return part;
    const envelope = extractToolResultEnvelope(result.response);
    const { field, text } = envelope;
    if (!field || !text) return part;
    const markers = pruneMarkerPositions(text);
    const offset = markers[0];
    const excerpt = markers.length === 1 && offset !== undefined &&
      !!text.slice(0, offset).trim() && !!text.slice(offset + PRUNE_MARKER.length).trim();
    if (!excerpt && !text.includes(`[shadow:ingress:${id}]\n[Live Compact ingress preview:`)) return part;
    const call = history[paired.index]!.parts.find(p => p.functionCall?.id?.trim() === id)?.functionCall;
    if (!call || !sameToolName(call.name, result.name)) return part;

    // A Hook can record multiple steps for the same ID. Keep distinct
    // verified bodies, counting matching ingress and raw copies only once.
    const matches = new Set<string>();
    const ingress = store.getScopedBlob("ingress:" + id, session.conversationId, false);
    const ordinal = part[RESULT_ORDINAL] ?? 0;
    if (ingress) {
      const preview = canReplayStoredPreview(ingress, store, {
        sessionState: session, callId: id, toolName: call.name, toolArgs: call.args,
        rawText: ingress.rawText, explicitIsError: envelope.isError, resultValue: envelope.value, resultMeta: result.meta,
        resultOrdinal: ordinal, resultFrom: index, resultPositions: [index],
      });
      if (preview === text) {
        return { ...part, functionResponse: { ...result, response: { ...result.response, [field]: ingress.rawText } } };
      }
      if (preview && excerpt && !prunedTextContradictsOriginal(text, ingress.rawText)) matches.add(ingress.rawText);
    }
    if (!excerpt) return part;
    const binding = rawCallBinding(call.name, call.args);
    const isError = isGeminiToolError(result.response);
    try {
      for (const blob of store.listRawToolResults(session.conversationId, id)) {
        if (!sameToolName(blob.toolName, call.name) || blob.isError !== isError) continue;
        const meta = JSON.parse(blob.metaJson);
        if (meta.rawCallBinding !== binding) continue;
        if (meta.resultOrdinal !== undefined && meta.resultOrdinal !== ordinal) continue;
        if (!prunedTextContradictsOriginal(text, blob.rawText)) matches.add(blob.rawText);
      }
    } catch {
      // A corrupt sibling makes the candidate set unverifiable.
      return part;
    }
    if (matches.size !== 1) return part;
    const [original] = matches;
    return { ...part, functionResponse: { ...result, response: { ...result.response, [field]: original } } };
  };
  return history.map((message, index) => ({
    ...message, parts: message.parts.map((part, position) => restore(part, index, position)),
  }));
}

export function compactSummaryHistory(history: GeminiContent[], windowLimit: number, tools?: unknown[], inputTokens?: number) {
  const messages = summaryMessages(history);
  const host = {
    ctx: { tokenMeter: { estimateMessage: estimateDshSurfaceMessage } },
    estimateOfficialSummaryInput,
    recordDecision(state: { slimTokens: number }, decision: { slimTokens: number }) {
      state.slimTokens = decision.slimTokens;
    },
  };
  const state = { slimTokens: 0 };
  const estimated = host.estimateOfficialSummaryInput(messages);
  for (const message of messages) {
    if (message.role === "user") message.content = extractUserRequestDirective(taskText(message)) ?? message.content;
  }
  const slim = preSlimOfficialInput.call(host, { messages, tools, inputTokens }, state, estimated, windowLimit);
  return {
    role: "user" as const, parts: [{ text: slim.messages[0].content[0].text }],
    slimTokens: state.slimTokens, inputTokens: slim.inputTokens,
  };
}

export function prepareThunder(
  payload: DualProtocolGeminiPayload,
  options: PrepareThunderOptions = {},
): ThunderResult {
  const enabled = options.enabled ?? process.env.SPINE_THUNDER === "1";
  if (!enabled) {
    return { kind: "disabled", mode: "passthrough", payload, reason: "The experimental Thunder path is disabled" };
  }

  const detection = options.detection ?? detectNativeCompaction(payload);
  if (detection.kind !== "native-compaction") {
    return { kind: "passthrough", mode: "passthrough", payload, reason: detection.reason };
  }

  const messages = summaryMessages(detection.history);
  const texts = messages.map(messageText);
  const joined = texts.join("\n\n");
  const modelKind = options.modelKind ?? (process.env.SPINE_THUNDER_MODEL === "27b" ? "27b" : "flash");
  const prefixTokens = options.prefixTokens ?? options.state?.prefixTokens ?? options.prefix?.prefixTokens ?? 0;
  const previous = options.state?.previous ?? verifiedPrefix(joined, options.prefix);
  const mode = decideThunder({
    previous,
    next: joined,
    modelKind,
    prefixTokens,
    attachMaxTokens: options.attachMaxTokens,
  });

  const nextState: ThunderState = {
    previous: texts.join("\n"),
    prefixTokens,
  };

  if (mode === "attach") {
    return { kind: "attach", mode: "attach", payload, nextState, reason: "Thunder path (attach): shared prefix meets the threshold" };
  }

  const taskLine = selectTaskLine(messages).slice(0, 500);
  const slim = buildThunderInput(messages, joined, taskLine);
  const slimContent: GeminiContent = { role: "user", parts: [{ text: slim }] };
  const nextContents = [slimContent, ...detection.tail];
  const nextPayload: DualProtocolGeminiPayload =
    payload.request && Array.isArray(payload.request.contents)
      ? { ...payload, request: { ...payload.request, contents: nextContents } }
      : { ...payload, contents: nextContents };

  return {
    kind: "send-less",
    mode: "send-less",
    payload: nextPayload,
    nextState,
    taskLine,
    reason: "Thunder path (send-less): missing or insufficient shared prefix, or 27B prefix limit exceeded",
  };
}
