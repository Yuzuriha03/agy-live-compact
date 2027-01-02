// Derived from Penro Loop v1.2.0 (Apache-2.0) and dsh-live-compact v1.3.0 (MIT).
import { cue, groupsOf, MAX_FOLD_CHANGES, rangeTitle } from "../upstream/penro-fold.js";
import {
  CHECKPOINT_PREAMBLE as SPINE_CHECKPOINT_PREAMBLE, MARK as SPINE_EXTRACT_MARK,
  genuineFoldUser, toolPairingBalancedAfter, toolPairingBalancedBefore, visibleTodoUpdates,
} from "dsh:planner";
import { estimateTokens } from "../cutter/token-estimator.js";
import { sha256Hex } from "../cutter/encoding.js";
import { canonicalJsonValue } from "../host/mcp-binding.js";
import {
  createGeminiDshSession, estimateContentTokens, formatGeminiToolResponseText,
  type GeminiDshEvent, type ToolPairingIndex,
} from "../cutter/gemini-surface-session.js";
import { RESULT_ORDINAL } from "../types.js";
import type {
  GeminiContent,
  SerializedSurfaceGroup,
  SerializedSurfaceGroupMessage,
} from "../types.js";

export { MAX_FOLD_CHANGES, SPINE_CHECKPOINT_PREAMBLE, SPINE_EXTRACT_MARK };

function hasFunctionResponse(msg: GeminiContent): boolean {
  return (msg.parts ?? []).some((p) => Boolean(p.functionResponse));
}

// Code Assist appends this time-dependent reminder after a user request.
// It belongs to that turn and must never move to the stable first-step prefix.
export function isCodeAssistReminder(msg: GeminiContent): boolean {
  if (msg.role !== "user" || msg.parts.length !== 1 || msg.parts[0]?.functionResponse) return false;
  const text = msg.parts[0]?.text?.trim();
  return Boolean(text?.startsWith("The following is a <SYSTEM_MESSAGE> not actually sent by the user.") &&
    /\r?\n\s*<SYSTEM_MESSAGE>[\s\S]+<\/SYSTEM_MESSAGE>$/.test(text) && !text.includes("<USER_REQUEST>"));
}

const SETTINGS_OPEN = "<USER_SETTINGS_CHANGE>";
const SETTINGS_CLOSE = "</USER_SETTINGS_CHANGE>";

// Work backwards one complete block at a time. A match from the first opening
// tag to the last closing tag could swallow a real edit between two blocks.
function* settingsSuffixes(text: string, partStarts?: Set<number>) {
  if (!text.includes(SETTINGS_CLOSE)) return;
  const requestEnd = text.lastIndexOf("</USER_REQUEST>");
  if (text.lastIndexOf("<USER_REQUEST>") > requestEnd) return;
  let end = text.length;
  while (end > 0) {
    const tail = text.slice(0, end).trimEnd();
    // Host metadata can follow a settings change. Keep it byte-for-byte.
    const metadata = tail.endsWith("</ADDITIONAL_METADATA>");
    const close = metadata ? "</ADDITIONAL_METADATA>" : SETTINGS_CLOSE;
    if (!tail.endsWith(close)) break;
    const open = tail.lastIndexOf(metadata ? "<ADDITIONAL_METADATA>" : SETTINGS_OPEN);
    if (open <= requestEnd || tail.indexOf(close, open) !== tail.length - close.length) break;
    // Inline examples in ordinary prose are user text. AGY appends a line,
    // a separate part, or a block immediately following its own envelope.
    const prefix = tail.slice(0, open);
    const prior = prefix.trimEnd();
    let start = open;
    if (!prior || prior.endsWith("</USER_REQUEST>") || prior.endsWith("</ADDITIONAL_METADATA>") ||
        prior.endsWith(SETTINGS_CLOSE)) start = prior.length;
    else if (!partStarts?.has(open)) {
      if (!prefix.endsWith("\n")) break;
      start -= prefix.endsWith("\r\n") ? 2 : 1;
    }
    if (!metadata) yield { start, end };
    end = start;
  }
}

/**
 * Strip host-appended `<USER_SETTINGS_CHANGE>...</USER_SETTINGS_CHANGE>` blocks
 * outside `<USER_REQUEST>...</USER_REQUEST>` so mid-session model/setting toggles
 * do not invalidate message fingerprints, committed cut replay hashes, or `conv-`
 * session aliases. Quoted tags inside `<USER_REQUEST>` are preserved verbatim.
 */
export function stripVolatileUserSettingsChange(text: string): string {
  for (const { start, end } of settingsSuffixes(text)) {
    text = text.slice(0, start) + text.slice(end);
  }
  return text;
}

/**
 * Return a fingerprint-normalized view of a Gemini message with volatile host
 * `<USER_SETTINGS_CHANGE>` suffixes removed from user text parts. Never mutates
 * the wire payload.
 */
export function normalizeContentForFingerprint(msg: GeminiContent): GeminiContent {
  if (msg.role !== "user" || !Array.isArray(msg.parts) || msg.parts.length === 0) return msg;
  if (msg.parts.length === 1 && !msg.parts[0]?.text?.includes(SETTINGS_CLOSE)) return msg;
  // A request or a quoted tag may span multiple text parts. Keep their wire
  // boundaries and use a barrier at every non-text part, including receipts.
  const partStarts = new Set<number>();
  const offsets: number[] = [];
  let text = "";
  for (const part of msg.parts) {
    offsets.push(text.length);
    partStarts.add(text.length);
    text += typeof part.text === "string" && !part.thought && !part.functionCall && !part.functionResponse
      ? part.text : "\0";
  }
  let parts: GeminiContent["parts"] | undefined;
  let index = msg.parts.length - 1;
  for (const { start, end } of settingsSuffixes(text, partStarts)) {
    if (text.slice(start, end).includes("\0")) return msg;
    parts ??= msg.parts.slice();
    while (index >= 0 && offsets[index]! >= end) index--;
    while (index >= 0) {
      const part = parts[index]!;
      const offset = offsets[index]!;
      const cleaned = part.text!.slice(0, Math.max(0, start - offset)) + part.text!.slice(end - offset);
      if (!cleaned && Object.keys(part).length === 1) parts.splice(index, 1);
      else parts[index] = { ...part, text: cleaned };
      if (offset <= start) break;
      index--;
    }
  }
  if (!parts) return msg;
  return { ...msg, parts: parts.length ? parts : [{ text: "" }] };
}

export function rawFingerprintContent(msg: GeminiContent): string {
  return sha256Hex(JSON.stringify({ role: msg.role, parts: canonicalJsonValue(msg.parts) })).slice(0, 24);
}

export function isHostSystemEnvelopeOnly(msg: GeminiContent): boolean {
  if (msg.role !== "user" || msg.parts.some(p => p.thought || p.functionCall)) return false;
  return isRawHostSystemEnvelopeOnly(normalizeContentForFingerprint(msg));
}

// Pre-normalization receipts included standalone settings rows as user events.
export function isRawHostSystemEnvelopeOnly(msg: GeminiContent): boolean {
  if (msg.role !== "user" || !msg.parts.length || msg.parts.some(p => typeof p.text !== "string" || p.functionResponse)) return false;
  const t = msg.parts.map(p => p.text).join("\n").trim();
  if (!t) return true;
  if (t.includes("<USER_REQUEST>")) return false;
  return (
    isCodeAssistReminder(msg) ||
    (t.startsWith("<SYSTEM_MESSAGE>") && t.endsWith("</SYSTEM_MESSAGE>")) ||
    (t.startsWith("<EPHEMERAL_MESSAGE>") && t.endsWith("</EPHEMERAL_MESSAGE>")) ||
    (t.startsWith("<ADDITIONAL_METADATA>") && t.endsWith("</ADDITIONAL_METADATA>"))
  );
}

export function isCheckpointMessage(msg: GeminiContent): {
  isCheckpoint: boolean;
  native?: boolean;
  foldId?: string;
  compactionId?: string;
  hasBackup?: boolean;
  isDeleted?: boolean;
} {
  const raw = (msg.parts ?? [])
    .filter((p) => typeof p.text === "string")
    .map((p) => String(p.text))
    .join("\n");
  // Deletion tombstone: minimal body on wire (no local cut card header), still a fold
  // summary checkpoint whose removed evidence lives in the companion archive.
  const deletedHit = msg.role === "user" && msg.parts.length === 1 && !hasFunctionResponse(msg)
    ? /^<live_compact_deleted\/>\s*\[shadow:fold:([a-f0-9-]{36}|[A-Za-z0-9_@.-]+)\]$/.exec(raw.trim())
    : null;
  if (deletedHit) {
    return {
      isCheckpoint: true,
      foldId: deletedHit[1],
      compactionId: deletedHit[1],
      hasBackup: true,
      isDeleted: true,
    };
  }
  if (msg.role === "user" && msg.parts.length === 1 && !hasFunctionResponse(msg) &&
      /^(?:# Resuming from a compaction(?:\r?\n|$)|<compacted-summary>|<CONTEXT_SUMMARY>[\s\S]+<\/CONTEXT_SUMMARY>$)/.test(raw.trim())) {
    return { isCheckpoint: true, native: true };
  }
  if (msg.role !== "user" || hasFunctionResponse(msg) || (
      !raw.startsWith(SPINE_CHECKPOINT_PREAMBLE) && !raw.startsWith(SPINE_EXTRACT_MARK + "\n") &&
      !raw.startsWith(SPINE_EXTRACT_MARK + " Archived "))) {
    return { isCheckpoint: false };
  }
  // checkpointPointers ends a local cut with its own pointer followed by
  // optional ingress links and missing-original notes. The excerpt itself
  // may quote earlier cards, including a complete fold directory.
  const cutOwner = /(?:^|\n)\[shadow:cut:([A-Za-z0-9_@.-]+)\](?:\r?\n(?:\[shadow:ingress:|无完整备份 \[)[^\]\r\n]+\])*\s*$/.exec(raw)?.[1];
  if (cutOwner) return { isCheckpoint: true, compactionId: cutOwner, hasBackup: true };

  // foldCheckpoint writes the owner immediately before the directory.
  // References in the summary and catalog belong to other archives.
  const foldOwner = /(?:^|\n)\[shadow:fold:([A-Za-z0-9_@.-]+)\]\r?\n<penro_directory>/.exec(raw)?.[1] ??
    /<penro_directory\s+id="fold:([^"]+)"/.exec(raw)?.[1];
  if (foldOwner) return { isCheckpoint: true, foldId: foldOwner, compactionId: foldOwner, hasBackup: true };

  // Older cards may only have an inline pointer.
  const foldHit = /\[shadow:fold:([A-Za-z0-9_@.-]+)\]/.exec(raw);
  const cutHit = /\[shadow:cut:([A-Za-z0-9_@.-]+)\]/.exec(raw);
  return {
    isCheckpoint: true,
    foldId: foldHit?.[1],
    compactionId: cutHit?.[1] ?? foldHit?.[1],
    hasBackup: Boolean(cutHit || foldHit),
  };
}

function serializeGeminiEvent(
  msg: GeminiContent, event: GeminiDshEvent, pairing: ToolPairingIndex,
): SerializedSurfaceGroupMessage {
  if (event.type === "tool/result") {
    const partIndex = Number(event.data.resultPartIndex);
    const part = msg.parts[partIndex]!;
    const response = part.functionResponse!;
    const call = pairing.responseCallByPart.get(event.workingIndex + ":" + partIndex);
    return {
      role: "tool",
      isError: Boolean(event.data.isError),
      toolCallId: call?.originalId || response.id?.trim() || response.name,
      text: formatGeminiToolResponseText(response.response ?? {}),
      ...(part[RESULT_ORDINAL] !== undefined ? { resultOrdinal: part[RESULT_ORDINAL] } : {}),
    };
  }
  const cp = isCheckpointMessage(msg);
  if (cp.isCheckpoint) {
    const raw = (msg.parts ?? [])
      .filter((p) => typeof p.text === "string" && !p.thought)
      .map((p) => String(p.text))
      .join("\n");
    return {
      role: msg.role === "model" ? "assistant" : "user",
      text: raw,
      isCheckpoint: true,
      foldId: cp.foldId,
      compactionId: cp.compactionId,
      hasBackup: cp.hasBackup,
      ...(cp.isDeleted ? { isDeleted: true } : {}),
    };
  }

  let text = "";
  const calls: NonNullable<SerializedSurfaceGroupMessage["calls"]> = [];
  const callOffsets: number[] = [];
  for (const p of msg.parts ?? []) {
    if (p.functionCall) {
      const call = p.functionCall;
      calls.push({ id: call.id?.trim() || call.name, name: call.name, arguments: JSON.stringify(call.args ?? {}) });
      callOffsets.push(text.length);
    } else if (!p.thought && p.text) {
      // DSH inserts a newline between blocks. Leave that separator to
      // the renderer whenever a call separates two pieces of text.
      if (text && callOffsets.at(-1) !== text.length) text += "\n";
      text += p.text;
    }
  }
  return {
    role: msg.role === "model" ? "assistant" : "user",
    text,
    calls,
    ...(calls.length && text ? { callOffsets } : {}),
  };
}

// DSH owns all boundary, tool-pair, todo, title and eligibility decisions.
// AGY retains the original wire rows for archive lookup and later replacement.
export function buildSurfaceGroups(
  working: GeminiContent[],
  fingerprintFn: (m: GeminiContent) => string,
  estimateMsgFn: (m: GeminiContent) => number
): SerializedSurfaceGroup[] {
  const legacy = fingerprintFn === rawFingerprintContent;
  const isHostMessage = legacy ? isRawHostSystemEnvelopeOnly : isHostSystemEnvelopeOnly;
  const projection = createGeminiDshSession(working, "fold", undefined, isHostMessage);
  const { events, pairing, workingIndexOfSeq } = projection;
  let needsLegacyGroups = false;
  for (const event of events) {
    const row = working[event.workingIndex]!;
    if (!isHostMessage(row)) continue;
    if (!legacy && !isRawHostSystemEnvelopeOnly(row)) needsLegacyGroups = true;
    if (!isCodeAssistReminder(legacy ? row : normalizeContentForFingerprint(row))) event.type = "system/message";
  }
  const session = {
    ...projection.session,
    deriveEventMessage(event: GeminiDshEvent) {
      const message = projection.session.deriveEventMessage(event);
      return event.data.source ? { ...message, source: event.data.source } : message;
    },
  };
  const meter = {
    estimateMessage: projection.estimateMessage,
    measure: () => estimateMsgFn === estimateContentTokens ? projection.measurement : ({
      nodes: events.map(({ seq, workingIndex }, i) => ({
        seq, tokens: events[i + 1]?.workingIndex === workingIndex ? 0 : estimateMsgFn(working[workingIndex]!),
      })),
    }),
  };
  const boundaries = {
    before: toolPairingBalancedBefore,
    after: toolPairingBalancedAfter,
    visibleTodoUpdates,
    genuineUser: genuineFoldUser,
  };
  const measurement = meter.measure();
  const groups = groupsOf({ engine: { ctx: { tokenMeter: meter } }, pairing: boundaries }, session, measurement);

  // Pending receipts created before settings normalization bind the exact old
  // fingerprints. Keep a second list only where the two representations differ.
  function fingerprints(rows: GeminiContent[]) {
    const fps = rows.map(fingerprintFn);
    if (legacy) return { fps };
    let rawFps: string[] | undefined;
    for (const [index, row] of rows.entries()) {
      if (normalizeContentForFingerprint(row) === row) continue;
      const raw = rawFingerprintContent(row);
      if (raw !== fps[index]) (rawFps ??= fps.slice())[index] = raw;
    }
    return { fps, rawFps };
  }

  const result: SerializedSurfaceGroup[] = [];
  for (const group of groups) {
    const startIdx = workingIndexOfSeq(group.start);
    let endIdx = workingIndexOfSeq(group.end);
    // A receipt and the next prompt can share a row. Keep the row indivisible
    // for replacement, but preserve DSH's event ownership and prices.
    if (workingIndexOfSeq(group.end + 1) === endIdx) endIdx--;
    const { fps, rawFps } = fingerprints(working.slice(startIdx, endIdx + 1));
    const members = group.seqs.map(seq => session.eventAt(seq)!);
    const messages = members.map(event => serializeGeminiEvent(working[event.workingIndex]!, event, pairing));
    const eventHashes = members.length > fps.length ? fingerprints(members.map(event => {
      const row = working[event.workingIndex]!;
      return event.type === "tool/result"
        ? { role: row.role, parts: [row.parts[Number(event.data.resultPartIndex)]!] }
        : row;
    })) : undefined;
    const id = group.kind === "user" ? "u" + group.id.slice(1) : group.id;
    const startMsgFp = fps[0] ?? fingerprintFn(working[startIdx]!);
    // DSH now drops system rows after detecting the boundary. MCP reconstructs
    // the surface later, so retain the gap in the existing snapshot format.
    // This projection starts at seq 1, making group.end the next row index.
    let trailingTokens: number | undefined;
    for (let i = group.end; events[i]?.type === "system/message"; i++) {
      trailingTokens = (trailingTokens ?? 0) + measurement.nodes[i]!.tokens;
    }
    result.push({
      id, kind: group.kind, complete: group.complete, tokens: group.tokens,
      ...(trailingTokens !== undefined && { trailingTokens }),
      ...(group.genuineUser === false && { genuineUser: false }),
      startIdx, endIdx: Math.max(startIdx, endIdx), startMsgFp, endMsgFp: fps.at(-1) ?? startMsgFp, msgFps: fps,
      ...(rawFps && { rawMsgFps: rawFps }),
      ...(eventHashes && { eventFps: eventHashes.fps }),
      ...(eventHashes?.rawFps && { rawEventFps: eventHashes.rawFps }),
      title: rangeTitle(group), tool: group.tool, toolCallCount: messages[0]?.calls?.length ?? 0, messages,
    });
  }
  // A standalone settings row used to create its own group. Reconstruct the
  // old boundaries only in that case, retaining fingerprints, not a transcript.
  if (needsLegacyGroups && result.length) {
    result[0]!.rawReceiptGroups = buildSurfaceGroups(working, rawFingerprintContent, estimateMsgFn)
      .filter(group => group.genuineUser !== false)
      .map(({ id, kind, startMsgFp, msgFps, eventFps, toolCallCount, messages }) => ({
        id, kind, startMsgFp, msgFps, eventFps,
        soleCallId: toolCallCount === 1 && messages.length === 1 ? messages[0]?.calls?.[0]?.id : undefined,
      }));
  }
  return result;
}

export interface FoldSectionInput {
  title: string;
  summary: string;
  rawNotes?: string;
}

export function buildHookOnlyPenroFoldArtifact(
  foldId: string,
  conversationId: string,
  stageTitle: string,
  summary: string,
  sections: FoldSectionInput[]
): {
  fullArchiveText: string;
  catalogText: string;
  directoryXml: string;
} {
  const target = `fold:${foldId}`;
  const blocks = [
    `# Penro Stage Fold (${target})`,
    `Session: ${conversationId}`,
    `Stage: ${stageTitle}`,
    `Summary: ${summary}`,
    "",
  ].join("\n").split("\n");
  // Hook-only archives have a Markdown header and section anchors rather
  // than the event transcript produced by DSH's stage-fold directory.
  const catalogEntries: string[] = [];
  const entries: FoldSectionInput[] = sections.length ? sections : [{ title: stageTitle, summary }];
  for (const section of entries) {
    const lineStart = blocks.length + 1;
    const body = section.rawNotes?.trim() ? `${section.summary}\n${section.rawNotes}` : section.summary;
    blocks.push(...`## ${section.title}\n${body}`.split("\n"));
    if (sections.length) blocks.push("");
    catalogEntries.push(`- ${cue(section.title)} [${estimateTokens(body)} tok] → ${target}#L${lineStart}-L${blocks.length}`);
  }
  const catalogText = catalogEntries.join("\n");
  return {
    fullArchiveText: blocks.join("\n"),
    catalogText,
    directoryXml: `<penro_directory>\n${catalogText}\n</penro_directory>`,
  };
}
