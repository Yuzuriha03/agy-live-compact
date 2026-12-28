// Derived from Penro Loop v1.2.0 (Apache-2.0) and dsh-live-compact v1.3.0 (MIT).
import { cue, groupsOf, MAX_FOLD_CHANGES, rangeTitle } from "../upstream/penro-fold.js";
import {
  CHECKPOINT_PREAMBLE as SPINE_CHECKPOINT_PREAMBLE, MARK as SPINE_EXTRACT_MARK,
  classifyUserEvent, toolPairingBalancedAfter, toolPairingBalancedBefore, visibleTodoUpdates,
} from "dsh:planner";
import { estimateTokens } from "../cutter/token-estimator.js";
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

export function isHostSystemEnvelopeOnly(msg: GeminiContent): boolean {
  if (msg.role !== "user" || msg.parts.some(p => typeof p.text !== "string" || p.functionResponse)) return false;
  const texts = (msg.parts ?? []).filter((p) => typeof p.text === "string").map((p) => String(p.text));
  if (!texts.length) return false;
  const t = texts.join("\n").trim();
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
  const projection = createGeminiDshSession(working, "fold");
  const { events, pairing, workingIndexOfSeq } = projection;
  for (const event of events) {
    const row = working[event.workingIndex]!;
    if (isHostSystemEnvelopeOnly(row) && !isCodeAssistReminder(row)) event.type = "system/message";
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
    genuineUser: (_session: unknown, seq: number) => classifyUserEvent(session, seq).isGenuineUserBoundary,
  };
  const groups = groupsOf({ engine: { ctx: { tokenMeter: meter } }, pairing: boundaries }, session, meter.measure());

  const result: SerializedSurfaceGroup[] = [];
  for (const group of groups) {
    const startIdx = workingIndexOfSeq(group.start);
    let endIdx = workingIndexOfSeq(group.end);
    // A receipt and the next prompt can share a row. Keep the row indivisible
    // for replacement, but preserve DSH's event ownership and prices.
    if (workingIndexOfSeq(group.end + 1) === endIdx) endIdx--;
    const fps = working.slice(startIdx, endIdx + 1).map(fingerprintFn);
    const members = group.seqs.map(seq => session.eventAt(seq)!);
    const messages = members.map(event => serializeGeminiEvent(working[event.workingIndex]!, event, pairing));
    const eventFps = members.length > fps.length ? members.map(event => {
      const row = working[event.workingIndex]!;
      return event.type === "tool/result"
        ? fingerprintFn({ role: row.role, parts: [row.parts[Number(event.data.resultPartIndex)]!] })
        : fingerprintFn(row);
    }) : undefined;
    const id = group.kind === "user" ? "u" + group.id.slice(1) : group.id;
    const startMsgFp = fps[0] ?? fingerprintFn(working[startIdx]!);
    result.push({
      id, kind: group.kind, complete: group.complete, tokens: group.tokens,
      ...(group.genuineUser === false && { genuineUser: false }),
      startIdx, endIdx: Math.max(startIdx, endIdx), startMsgFp, endMsgFp: fps.at(-1) ?? startMsgFp, msgFps: fps,
      ...(eventFps && { eventFps }),
      title: rangeTitle(group), tool: group.tool, toolCallCount: messages[0]?.calls?.length ?? 0, messages,
    });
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
