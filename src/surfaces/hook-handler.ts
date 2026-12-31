import fs from "node:fs";
import { Worker } from "node:worker_threads";
import { loadSettings } from "../config/settings.js";
import { creditHookIngress } from "../economics/request-savings.js";
import { decodeToolBuffer } from "../cutter/encoding.js";
import { readTranscriptDelta } from "../cutter/token-estimator.js";
import {
  commitIngress, completedPtcSearch, dispatchesFor, evaluateHookIngressOffload, ingressHint, isRecallTool,
  outerResultBinding, ptcExclusionDigest,
} from "../economics/penro-ingress.js";
import { deferBridgeToolObservation, hydratePenroRuntime, serializePenroRuntime } from "../economics/penro-estimators.js";
import { sha256Hex } from "../cutter/encoding.js";
import { isGeminiToolError } from "../cutter/gemini-surface-session.js";
import { evaluateHookFoldNotice, expireHookGrantOnUserInput, prepareHookReplay, resolvePostToolResult } from "../host/hook-fold.js";
import { captureToolResults } from "../host/raw-results.js";
import { checkpointMessage } from "../host/checkpoint.js";
import { recordMcpBinding } from "../host/mcp-binding.js";
import { hasExplicitSubagentSignal, observeForkLineage } from "../host/fork-lineage.js";
import { revisionHistory } from "../host/ingress-revisions.js";
import { registerSubagent, settleSubagent } from "../host/first-step.js";
import { applySessionControl, clearSessionGrant, controlCommand, CONTROL_USAGE, effectiveSessionSettings, formatSessionStatus } from "../host/session-controls.js";
import { recordL3Diagnostics, sessionAttachment } from "../host/penro-session.js";
import { paused } from "../upstream/penro-controls.js";
import { logSpineMaintenanceJsonl } from "../storage/jsonl-logs.js";
import { openSpineStore, type ISpineStore } from "../storage/shadow-db.js";
import type {
  LiveCompactSettings,
  PostToolUseInput,
  PostToolUseOutput,
  PreInvocationInput,
  SessionRuntimeState,
  StopHookInput,
} from "../types.js";

const FORK_LINEAGE_EVENTS = new Set([
  "session-start",
  "pre-invocation",
  "pre-tool-use",
  "post-tool-use",
  "stop",
]);

function inferToolName(input: PostToolUseInput): string {
  if (input.toolName?.trim()) return input.toolName.trim();
  if (input.toolCall?.name?.trim()) return input.toolCall.name.trim();
  const args = input.toolCall?.args ?? {};
  if (["Content", "CodeContent", "TargetFile"].some(key => key in args)) return "edit";
  if (["Path", "AbsolutePath", "path", "file_path"].some(key => key in args)) return "read_file";
  if ("CommandLine" in args || "command" in args) return "run_command";
  if ("query" in args || "queries" in args) return "search_web";
  return "tool_output";
}

async function onToolResult(
  input: PostToolUseInput,
  sess: SessionRuntimeState,
  settings: LiveCompactSettings,
  store: ISpineStore
): Promise<PostToolUseOutput> {
  const resolved = resolvePostToolResult(input);
  if (!resolved) return {};
  const toolName = input.toolCall?.name?.trim() || resolved.toolCall?.name || inferToolName(input);
  const toolArgs = resolved.toolCall?.args ?? input.toolCall?.args;
  const rawText = resolved.text;
  const replay = prepareHookReplay({
    transcriptPath: input.transcriptPath, input, resolved, settings, sess, model: input.modelName, store,
  });
  if (paused(settings)) return {};

  const bridgeActive = sess.gatewayActiveUntil > Date.now();
  const stableId = input.toolCall?.id?.trim() || (resolved.toolCall?.hasExplicitId ? resolved.toolCall.id : undefined);
  const callId = stableId || `call_${input.stepIdx ?? sess.stepCountEst}`;
  const stepIdx = Number.isSafeInteger(input.stepIdx) && input.stepIdx! >= 0 ? input.stepIdx : undefined;
  const recall = isRecallTool(toolName, toolArgs);
  const id = sess.conversationId;
  const attachment = sessionAttachment(store, id);
  function current() {
    return store.resolveCanonicalSessionId(id) === id && sessionAttachment(store, id) === attachment;
  }
  const request = {
    current,
    callId,
    toolName,
    toolArgs,
    ptcDispatches: Array.isArray(input.ptcDispatches) ? input.ptcDispatches : undefined,
    rawText,
    explicitIsError: resolved.isError,
    resultMeta: input.resultMeta,
    revisionHistory: stableId && replay && !input.isSeeded && !input._meta?.isSeeded && !hasExplicitSubagentSignal({ ...input })
      ? revisionHistory(store, sess, replay, replay.length - 1, callId, toolName, rawText)
      : undefined,
    ...(resolved.resultValue ? { resultValue: resolved.resultValue } : {}),
    settings,
    model: bridgeActive ? undefined : input.modelName,
    sessionState: sess,
  };
  const decision = await evaluateHookIngressOffload(request);
  if (!current()) throw Error("Superseded Hook attachment");
  const dispatches = dispatchesFor(request);
  if (stableId && ingressHint(input.resultMeta) && toolName !== "run_code" &&
      decision.readLike && !decision.shouldArchive) {
    const binding = outerResultBinding(request);
    store.updateCheckpoint(sess.conversationId, state => {
      const reads = state.hookReadIngress ??= [];
      if (!reads.includes(binding)) reads.push(binding);
      if (reads.length > 256) reads.shift();
    });
  }
  if (stableId && settings.ingressOffload && !decision.shouldArchive && dispatches.length) {
    const digest = ptcExclusionDigest(stableId, toolArgs, rawText);
    const search = completedPtcSearch(request, decision, dispatches, stepIdx);
    store.updateCheckpoint(sess.conversationId, state => {
      if (search) {
        const searches = state.hookPtcSearches ??= [];
        const prior = searches.find(entry => entry.binding === search.binding);
        if (!prior) {
          searches.push(search);
          if (searches.length > 256) searches.shift();
          return;
        }
        if (prior.stepIdx === stepIdx) return;
        // Multiple Hook steps with identical outer bytes are ambiguous.
      }
      const exclusions = state.hookPtcExclusions ??= [];
      if (!exclusions.includes(digest)) exclusions.push(digest);
      if (exclusions.length > 256) exclusions.shift();
    });
  }
  let output = rawText;
  let newOffload = false;
  if (!recall && decision.shouldArchive && decision.previewCard) {
    const count = sess.archiveCount;
    const active = effectiveSessionSettings(settings, id);
    if (!paused(active) && active.ingressOffload && active.preset === settings.preset &&
        commitIngress(store, request, decision, { stepIdx })) {
      output = decision.previewCard;
      newOffload = sess.archiveCount > count;
      if (newOffload && !bridgeActive) {
        try {
          creditHookIngress(store, sess.conversationId, input.modelName || settings.activeModel, decision.refId, decision.savedTokens);
        } catch {
          // Accounting is independent of delivering a committed preview.
        }
      }
    }
  }
  if (output === rawText && settings.localCut && stableId) {
    captureToolResults(store, sess.conversationId, [{
      id: stableId, name: toolName, args: toolArgs, text: rawText, isError: resolved.isError, stepIdx,
    }]);
  }
  if (bridgeActive && stableId && (newOffload || request.ptcDispatches?.length)) {
    const runtime = hydratePenroRuntime(settings, undefined, undefined, undefined, sess.penroStateJson);
    const failed = resolved.isError || isGeminiToolError(resolved.resultValue);
    deferBridgeToolObservation(runtime, stableId, failed ? [] : dispatches, newOffload, settings.shadowDir, stepIdx);
    sess.penroStateJson = serializePenroRuntime(runtime);
  }
  // A path can be announced before the first transcript write. Remember
  // priced replays too, in case a retry arrives after the file disappears.
  const missing = !input.transcriptPath || !sess.transcriptByteCursor || !fs.existsSync(input.transcriptPath);
  if (!bridgeActive && (replay || missing)) {
    const key = sha256Hex(JSON.stringify([stepIdx, callId, toolName, rawText]));
    const fresh = store.updateCheckpoint(sess.conversationId, state => {
      const seen = state.hookReceipts ??= [];
      if (seen.includes(key)) return false;
      seen.push(key);
      if (seen.length > 256) seen.shift();
      return true;
    });
    if (fresh && !replay) sess.totalTokensEst += output === rawText ? decision.rawTokens : decision.previewTokens;
  }
  if (recall) return {};

  const fold = evaluateHookFoldNotice({
    store,
    replay,
    outputResult: output,
    settings,
    sess,
    model: input.modelName,
  });
  if (fold.penroStateJson !== undefined) sess.penroStateJson = fold.penroStateJson;
  if (fold.surfaceGroupsJson !== undefined) sess.surfaceGroupsJson = fold.surfaceGroupsJson;
  if (fold.attachedNotice) {
    sess.lastFoldNoticeStep = sess.stepCountEst;
    if (stableId) {
      const digest = sha256Hex(JSON.stringify([stableId, fold.text]));
      store.updateCheckpoint(sess.conversationId, state => {
        const notices = state.hookNotices ??= [];
        if (!notices.some(([key]) => key === digest)) notices.push([digest, output.length]);
        if (notices.length > 256) notices.shift();
      });
    }
    output = fold.text;
  }
  return output === rawText ? {} : { overwriteResult: output };
}

async function dispatchHook(event: string, input: PostToolUseInput & StopHookInput & PreInvocationInput): Promise<PostToolUseOutput> {
  const settings = loadSettings();
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  if (settings.standDown || typeof input.conversationId !== "string" || !input.conversationId.trim()) return {};
  if (event === "stop" && (input.fullyIdle === false || input.terminationReason === "error")) return {};

  if (event === "pre-tool-use") {
    recordMcpBinding(settings.shadowDir, input);
  }

  const store = await openSpineStore(settings.shadowDir, settings.shadowMaxBytes);
  try {
    if (FORK_LINEAGE_EVENTS.has(event)) {
      try {
        observeForkLineage(input, store, settings, event);
      } catch {
        // Fork lineage observation is best-effort and must never break host hooks.
      }
    }

    // PreToolUse only binds MCP identity and observes lineage: never count steps,
    // advance transcript cursors, run ingress offload, or rotate archives here.
    if (event === "pre-tool-use") return {};

    const conversationId = store.resolveCanonicalSessionId(input.conversationId.trim());
    if (event === "session-start" || event === "pre-invocation") {
      registerSubagent(store, conversationId, input, event === "pre-invocation");
    } else if (event === "stop") {
      settleSubagent(store, conversationId, input);
    }
    const sess = store.getSessionState(conversationId, settings.mode);
    const delta = readTranscriptDelta(input.transcriptPath, sess.transcriptByteCursor);
    sess.transcriptByteCursor = delta.newByteCursor;
    // Bridge already accounts for every visible message and provider usage.
    // Keep the cursor current for a later return to Hook-only operation.
    const bridgeActive = sess.gatewayActiveUntil > Date.now();
    const active = effectiveSessionSettings(settings, conversationId);
    // A real host invocation reopens a stored conversation even when
    // compression is paused. A panel poll cannot claim this attachment.
    if (!bridgeActive && (event === "session-start" || event === "pre-invocation") &&
        recordL3Diagnostics(store, conversationId, { requests: 0 }, "hook", true)) {
      clearSessionGrant(sess, active, true);
    }
    if (!bridgeActive && !paused(active)) {
      sess.totalTokensEst += delta.addedTokens;
      sess.stepCountEst += delta.addedSteps;
    }

    let output: PostToolUseOutput = {};
    if (event === "post-tool-use") {
      if (!bridgeActive && !paused(active)) sess.stepCountEst = Math.max(sess.stepCountEst, (input.stepIdx ?? 0) + 1);
      output = await onToolResult(input, sess, active, store);
    }
    if (event === "pre-invocation" && !bridgeActive && !paused(active) && input.transcriptPath) {
      expireHookGrantOnUserInput(sess, active, input.transcriptPath);
    }
    store.upsertSessionState(sess);
    // Only the host's current user input can issue a session command. Do not
    // scan transcripts, tool results or assistant text for control messages.
    if (event === "pre-invocation") {
      const match = typeof input.lastUserInput === "string" &&
        /^\/(?:agy-live-compact:)?live-compact(?:[ \t]+([^\r\n]+))?$/.exec(input.lastUserInput.trim());
      if (match) {
        let text: string;
        try {
          const { action, preset } = controlCommand(match[1] ?? "");
          const status = await applySessionControl(store, settings, conversationId, action, preset);
          text = formatSessionStatus(status);
        } catch {
          text = CONTROL_USAGE;
        }
        return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
      }
      if (active.enabled === false) return {};
      const message = checkpointMessage(store, sess, active, input.transcriptPath);
      if (message) return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
    }
    if (event === "stop") {
      const ev = store.evictToBudget(settings.shadowMaxBytes);
      logSpineMaintenanceJsonl(settings.shadowDir, {
        conversationKey: conversationId,
        operation: "turn-end-shadow-rotation",
        status: ev.ok ? "completed" : "failed",
        evicted: ev.evictedCount,
      });
    }
    return output;
  } finally {
    store.close();
  }
}

// AGY runs one Hook event per process. The Bridge already serializes store
// operations on its planning worker. Move large Hook inputs and their quota
// scans off the CLI thread, including results read from the transcript.
export async function runIngressWorker(input: PostToolUseInput) {
  return dispatchHook("post-tool-use", input);
}

async function backgroundIngress(input: PostToolUseInput): Promise<PostToolUseOutput> {
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { role: "agy-live-compact-ingress", input },
    execArgv: ["--no-warnings"],
  });
  return new Promise((resolve, reject) => {
    let result: PostToolUseOutput | undefined;
    worker.once("message", value => { result = value; });
    worker.once("error", reject);
    worker.once("exit", code => resolve(code === 0 && result ? result : {}));
  });
}

export async function runHookCommand(eventArg: string | undefined): Promise<void> {
  let output: PostToolUseOutput = {};
  try {
    const body = fs.readFileSync(0);
    const input = JSON.parse(decodeToolBuffer(body));
    const event = (eventArg ?? "").trim().toLowerCase();
    output = event === "post-tool-use" && (body.length > 200000 || (input.transcriptPath && input.result == null))
      ? await backgroundIngress(input) : await dispatchHook(event, input);
  } catch {
    // An empty reply leaves the original result in Antigravity.
  }
  process.stdout.write(JSON.stringify(output) + "\n");
}
