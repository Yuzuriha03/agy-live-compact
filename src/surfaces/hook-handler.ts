import fs from "node:fs";
import { loadSettings } from "../config/settings.js";
import { decodeToolBuffer } from "../cutter/encoding.js";
import { readTranscriptDelta } from "../cutter/token-estimator.js";
import { commitIngress, evaluateIngressOffload, isRecallTool } from "../economics/penro-ingress.js";
import { evaluateHookFoldNotice, resolvePostToolResult } from "../host/hook-fold.js";
import { recordMcpBinding } from "../host/mcp-binding.js";
import { observeForkLineage } from "../host/fork-lineage.js";
import { logSpineMaintenanceJsonl } from "../storage/jsonl-logs.js";
import { openSpineStore, type ISpineStore } from "../storage/shadow-db.js";
import type {
  LiveCompactSettings,
  PostToolUseInput,
  PostToolUseOutput,
  SessionRuntimeState,
  StopHookInput,
} from "../types.js";
import { ensureBridgeDaemonRunning } from "./bridge-manager.js";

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

function onToolResult(
  input: PostToolUseInput,
  sess: SessionRuntimeState,
  settings: LiveCompactSettings,
  store: ISpineStore
): PostToolUseOutput {
  const toolName = input.toolCall?.name?.trim() || inferToolName(input);
  if (isRecallTool(toolName, input.toolCall?.args)) return {};
  const resolved = resolvePostToolResult(input);
  if (!resolved || !resolved.text) return {};
  const rawText = resolved.text;

  const callId = input.toolCall?.id?.trim() || `call_${input.stepIdx ?? sess.stepCountEst}`;
  const request = {
    callId,
    toolName,
    toolArgs: input.toolCall?.args,
    rawText,
    explicitIsError: resolved.isError,
    ...(resolved.resultValue ? { resultValue: resolved.resultValue } : {}),
    settings,
    model: input.modelName,
    sessionState: sess,
  };
  const decision = evaluateIngressOffload(request);
  let output = rawText;
  if (decision.shouldArchive && decision.previewCard) {
    const saved = commitIngress(store, request, decision, { stepIdx: input.stepIdx ?? sess.stepCountEst });
    if (!saved) {
      sess.totalTokensEst += decision.rawTokens;
      return {};
    }
    output = decision.previewCard;
  }
  sess.totalTokensEst += output === rawText ? decision.rawTokens : decision.previewTokens;

  const fold = evaluateHookFoldNotice({
    transcriptPath: input.transcriptPath,
    input,
    outputResult: output,
    settings,
    sess,
    model: input.modelName,
  });
  if (fold.penroStateJson !== undefined) sess.penroStateJson = fold.penroStateJson;
  if (fold.surfaceGroupsJson !== undefined) sess.surfaceGroupsJson = fold.surfaceGroupsJson;
  if (fold.attachedNotice) {
    sess.lastFoldNoticeStep = sess.stepCountEst;
    output = fold.text;
  }
  return output === rawText ? {} : { overwriteResult: output };
}

async function dispatchHook(event: string, input: PostToolUseInput & StopHookInput): Promise<PostToolUseOutput> {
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
    if (event === "session-start" && settings.autoStartBridge && (settings.localCut || settings.stageFold)) {
      await ensureBridgeDaemonRunning(settings, true);
    }

    const conversationId = store.resolveCanonicalSessionId(input.conversationId.trim());
    const sess = store.getSessionState(conversationId, settings.mode);
    const delta = readTranscriptDelta(input.transcriptPath, sess.transcriptByteCursor);
    sess.transcriptByteCursor = delta.newByteCursor;
    // Bridge already accounts for every visible message and provider usage.
    // Keep the cursor current for a later return to Hook-only operation.
    const bridgeActive = sess.gatewayActiveUntil > Date.now();
    if (!bridgeActive) {
      sess.totalTokensEst += delta.addedTokens;
      sess.stepCountEst += delta.addedSteps;
    }

    let output: PostToolUseOutput = {};
    if (event === "post-tool-use") {
      if (!bridgeActive) sess.stepCountEst = Math.max(sess.stepCountEst, (input.stepIdx ?? 0) + 1);
      output = onToolResult(input, sess, settings, store);
    }
    store.upsertSessionState(sess);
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

export async function runHookCommand(eventArg: string | undefined): Promise<void> {
  let output: PostToolUseOutput = {};
  try {
    const input = JSON.parse(decodeToolBuffer(fs.readFileSync(0)));
    output = await dispatchHook((eventArg ?? "").trim().toLowerCase(), input);
  } catch {
    // An empty reply leaves the original result in Antigravity.
  }
  process.stdout.write(JSON.stringify(output) + "\n");
}
