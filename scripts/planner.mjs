/**
 * Extracts upstream index.js's local-cut planner and mid-turn cost guard verbatim
 * into an ESM module for esbuild virtual module resolution (`dsh:planner`).
 */
export function plannerSource(source) {
  const text = source;
  const slice = (start, end) => {
    const from = text.indexOf(start);
    if (from < 0) throw new Error(`plannerSource: missing start anchor: ${start}`);
    const to = text.indexOf(end, from);
    if (to < 0) throw new Error(`plannerSource: missing end anchor: ${end}`);
    return text.slice(from, to);
  };
  const nextTopLevel = (start) => {
    const from = text.indexOf(start);
    if (from < 0) throw new Error(`plannerSource: missing start anchor: ${start}`);
    const match = /\n(?:function |const |class |export )/g;
    match.lastIndex = from + start.length;
    const next = match.exec(text);
    if (!next) throw new Error("plannerSource: unterminated slice");
    return text.slice(from, next.index);
  };

  const hostSourceHelpers = slice(
    "const HOST_INJECTED_MESSAGE_KINDS =",
    "// Adapted from dsh-context-cache"
  );
  const constants = [
    slice('const MARK = "Spine extract.";', "function makeSpineCheckpoint"),
    nextTopLevel("const MAX_TAIL ="),
    nextTopLevel("const DEFAULT_KEY ="),
    nextTopLevel("function makeSpineCheckpoint("),
    nextTopLevel("function isCuttableTurnEnd("),
    nextTopLevel("function latestCompletedTurnEnd("),
  ].join("\n");
  const isCheckpointHelper = nextTopLevel("function isCheckpoint(session, seq)");
  const commandHelper = nextTopLevel("function commandFromCall(event)");
  const eventContentHelper = nextTopLevel("function eventContent(session, seq)");
  const eventTextHelper = nextTopLevel("function eventText(session, seq)");
  const roleAndClassify = slice("function eventRole(session, seq)", "function cutOk(fn, session, seq)");
  const cutOkHelper = nextTopLevel("function cutOk(fn, session, seq)");
  // Allow the host projection to provide per-tool command strings when DSH
  // tool/call records are derived from assistant tool-call blocks.
  const commandHelperSource = commandHelper.replace(
    '  if (event?.type !== "tool/call") return "";',
    '  if (event?.type === "assistant/message") {\n' +
    '    const calls = (event.data?.message?.content || []).filter((b) => b?.type === "tool-call");\n' +
    '    if (calls.length) { const a = parseToolArguments(calls[0].arguments); return String(a?.command || a?.cmd || calls[0].name || "").split("\\n")[0].trim(); }\n' +
    '  }\n' +
    '  if (event?.type !== "tool/call") return "";'
  );
  const todoHelpers = slice("function visibleTodoUpdates(session, nodes)", "export function selectNewestChunk(");
  const overflow = slice("  officialSummaryOverflow(error) {", "  async summarizeOfficial(");

  const selectNewestChunk = slice("export function selectNewestChunk(", "class LoneCheckpointCompactionError")
    .replace("export function ", "function ");

  return [
    'import { randomUUID } from "node:crypto";',
    'import {',
    '  isCheckpointKind, checkpointPointers, attachBackupHint, backgroundJobId,',
    '  buildCard, cutLongReadRound, finishedToolRounds, isToolFailure, jobCutDecision,',
    '  keptToolRounds, messageText, parseToolArguments, pointerOnlyText, pointerSpanAllowed,',
    '  reservedCutEnd, roundHasLongRead, selectCutIndexes, shadowSections,',
    '} from "./plan.js";',
    'import { rawExcerptText } from "./raw.js";',
    'import { drainRewrite } from "./shadow.js";',
    'import { hybridSettings, readSettings } from "./settings.js";',
    '',
    'const toolPairingBalancedBefore = (session, seq) => !session._indexEventBeforeUnbalanced(seq);',
    'const toolPairingBalancedAfter = (session, seq) => !session._indexEventAfterUnbalanced(seq);',
    'const createUserMessage = (msg) => ({ role: "user", ...msg });',
    '',
    '// Planning must never write placeholder files to disk. Shadow persistence lives in SQLite.',
    'function freshShadowFile(kind, key) {',
    '  const safeKey = String(key || "session").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);',
    '  return "spine-shadow://" + kind + "/" + safeKey + "/" + randomUUID();',
    '}',
    '',
    hostSourceHelpers,
    constants,
    nextTopLevel("function modelRoute(value)"),
    nextTopLevel("function sameRoute(a, b)"),
    nextTopLevel("const pendingSelections ="),
    nextTopLevel("function pendingModel(session)"),
    isCheckpointHelper,
    eventTextHelper,
    eventContentHelper,
    commandHelperSource,
    roleAndClassify,
    cutOkHelper,
    todoHelpers,
    selectNewestChunk,
    "export const officialSummaryOverflow = ({" + overflow + "}).officialSummaryOverflow;",
    "export { reserveStep };",
    '',
    'export { selectNewestChunk, visibleTodoUpdates, protectedTodoIndex, midTurnSkipReason, turnEndGainFloor, roomToDefer, routePressureLimit, projectedDrain, lowGainBatch, TODO_SPLIT, URGENT_TOKENS, MAX_TAIL, MID_TURN_MIN_GAIN, MID_TURN_WINDOW, MID_TURN_STEP_GAP, MID_TURN_MAX_CUTS, MID_TURN_REWRITE_LIMIT, MID_TURN_PREFIX_FLOOR, MID_TURN_REPEAT_GAIN };',
    '',
  ].join("\n");
}
