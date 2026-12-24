import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundle = path.join(repoRoot, "dist", "agy-live-compact.mjs");

function setupEnv(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hookfold-test-"));
  const shadow = path.join(root, "shadow");
  fs.mkdirSync(shadow, { recursive: true });
  return {
    root,
    shadow,
    env: {
      ...process.env,
      SPINE_SHADOW_DIR: shadow,
      SPINE_AUTO_BRIDGE: "0",
      SPINE_STAND_DOWN: "0",
      ...extra,
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

function runHook(env, payload) {
  const res = spawnSync(process.execPath, ["--no-warnings", bundle, "hook", "post-tool-use"], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env,
    windowsHide: true,
  });
  assert.equal(res.status, 0, "hook failed: " + res.stderr);
  return JSON.parse(res.stdout.trim() || "{}");
}

function writeTranscript(dir, rows, fullRows) {
  const tp = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  if (fullRows) {
    fs.writeFileSync(
      path.join(dir, "transcript_full.jsonl"),
      fullRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8"
    );
  }
  return tp;
}

test("Hook matches a PostToolUse event without input.result against its completed transcript step", (t) => {
  const s = setupEnv({ SPINE_MODE: "fusion" });
  t.after(s.cleanup);
  const huge = "line of source code here\n".repeat(3200);
  const tp = writeTranscript(s.root, [
    { step_index: 0, type: "USER_INPUT", status: "DONE", content: "Inspect file" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "", tool_calls: [{ id: "call_read_1", name: "read_file", args: { Path: "src/big.ts" } }] },
    { step_index: 2, type: "VIEW_FILE", status: "DONE", content: huge },
  ]);
  const out = runHook(s.env, {
    conversationId: "conv_hook_real_1",
    transcriptPath: tp,
    stepIdx: 2,
    toolCall: { id: "call_read_1", name: "read_file", args: { Path: "src/big.ts" } },
    hookEventName: "PostToolUse",
  });
  assert.ok(out.overwriteResult, "Expected overwriteResult from transcript-only PostToolUse, got " + JSON.stringify(out));
  assert.match(out.overwriteResult, /\[shadow:ingress:call_read_1\]/);
  assert.ok(out.overwriteResult.length < huge.length / 4);
});

test("Hook preserves CRLF in the native DSH excerpt when the host supplies input.result", (t) => {
  const s = setupEnv({ SPINE_MODE: "fusion" });
  t.after(s.cleanup);
  const body = ("<custom_tag>keep CRLF</custom_tag>\r\n").repeat(2500) + "end";
  const out = runHook(s.env, {
    conversationId: "conv_crlf",
    stepIdx: 5,
    toolCall: { id: "call_crlf", name: "read_file", args: { Path: "notes.txt" } },
    result: body,
  });
  assert.ok(out.overwriteResult);
  assert.ok(out.overwriteResult.startsWith("<custom_tag>keep CRLF</custom_tag>\r\n"));
  assert.match(out.overwriteResult, /\[shadow:ingress:call_crlf\]/);
});

test("Hook does NOT substitute an older tool result when current step is absent from transcript", (t) => {
  const s = setupEnv({ SPINE_MODE: "fusion" });
  t.after(s.cleanup);
  const huge = "UNIQUE_OLD_RESULT\n" + "abcdefgh\n".repeat(40000);
  const tp = writeTranscript(s.root, [
    { step_index: 0, type: "USER_INPUT", status: "DONE", content: "Run command" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ id: "old_call", name: "run_command", args: { CommandLine: "make old" } }] },
    { step_index: 2, type: "GENERIC", status: "DONE", content: huge },
    { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ id: "cur_call", name: "run_command", args: { CommandLine: "make cur" } }] },
  ]);
  const out = runHook(s.env, {
    conversationId: "conv_no_guess",
    transcriptPath: tp,
    stepIdx: 4,
    toolCall: { id: "cur_call", name: "run_command", args: { CommandLine: "make cur" } },
  });
  assert.deepEqual(out, {}, "Must fail open rather than archive wrong tool output: " + JSON.stringify(out).slice(0, 120));
});

test("Hook reads truncated_fields content from transcript_full.jsonl by exact step_index", (t) => {
  const s = setupEnv({ SPINE_MODE: "fusion" });
  t.after(s.cleanup);
  const full = "START_OF_FULL\n" + "log detail\n".repeat(45000);
  const tp = writeTranscript(
    s.root,
    [
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ id: "tr_call", name: "run_command", args: { CommandLine: "pytest" } }] },
      { step_index: 2, type: "GENERIC", status: "DONE", content: "START_OF_FULL\n... [truncated] ...", truncated_fields: ["content"] },
    ],
    [{ step_index: 2, type: "GENERIC", status: "DONE", content: full }]
  );
  const out = runHook(s.env, {
    conversationId: "conv_trunc",
    transcriptPath: tp,
    stepIdx: 2,
    toolCall: { id: "tr_call", name: "run_command", args: { CommandLine: "pytest" } },
  });
  assert.ok(out.overwriteResult);
  assert.match(out.overwriteResult, /\[shadow:ingress:tr_call\]/);
});

test("Bridge-less Hook emits notice and MCP fold consumes the same cross-process grant with appliedToHost:false", (t) => {
  const s = setupEnv({
    SPINE_MODE: "penro",
    SPINE_LOCAL_CUT: "0",
    SPINE_STAGE_FOLD: "1",
    SPINE_CONTEXT_WINDOW: "36000",
  });
  t.after(s.cleanup);
  const rows = [{ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Phase 1" }];
  let idx = 1;
  for (let i = 1; i <= 6; i++) {
    rows.push({
      step_index: idx++,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "",
      input_tokens: 25000 + i * 800,
      output_tokens: 400,
      tool_calls: [{ id: "ph1_" + i, name: "execute_bash", args: { command: "check-" + i } }],
    });
    rows.push({
      step_index: idx++,
      type: "GENERIC",
      status: "DONE",
      content: ("phase1 evidence item " + i + " ").repeat(7000),
    });
  }
  rows.push({ step_index: idx++, type: "PLANNER_RESPONSE", status: "DONE", content: "Phase 1 complete" });
  rows.push({ step_index: idx++, type: "USER_INPUT", status: "DONE", content: "Phase 2: fix the login test" });
  rows.push({ step_index: idx++, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ id: "cur", name: "run_command", args: { CommandLine: "npm test" } }] });
  rows.push({ step_index: idx++, type: "GENERIC", status: "DONE", content: "Tests passed\n" });
  const tp = writeTranscript(s.root, rows);

  let noticeText;
  for (let attempt = 0; attempt < 12 && !noticeText; attempt++) {
    const stepIdx = idx + attempt * 2;
    rows.push({ step_index: stepIdx - 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ id: "step_" + attempt, name: "run_command", args: { CommandLine: "ls " + attempt } }] });
    rows.push({ step_index: stepIdx, type: "GENERIC", status: "DONE", content: ("directory entry " + attempt + " ").repeat(600) });
    writeTranscript(s.root, rows);
    const out = runHook(s.env, {
      conversationId: "conv_hf_loop",
      transcriptPath: tp,
      stepIdx,
      toolCall: { id: "step_" + attempt, name: "run_command", args: { CommandLine: "ls " + attempt } },
    });
    if (out.overwriteResult?.includes("<live_compact_notice>")) noticeText = out.overwriteResult;
  }
  assert.ok(noticeText, "Expected upstream Penro notice under low context window");

  const rangeLine = noticeText.split("<live_compact_notice>")[1].split("\n")[0];
  const firstToken = rangeLine.replace("Completed ranges: ", "").split(",")[0].trim();
  const startId = firstToken.split("..")[0];

  const mcpRes = spawnSync(process.execPath, ["--no-warnings", bundle, "mcp"], {
    input: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "context",
        _meta: { conversationId: "conv_hf_loop" },
        arguments: {
          action: "fold",
          conversationId: "conv_hf_loop",
          transcriptPath: tp,
          changes: [{ start_id: startId, text: "Phase 1 summary: verified six build checks; all constraints and outputs archived." }],
        },
      },
    }) + "\n",
    encoding: "utf8",
    env: s.env,
    windowsHide: true,
  });
  assert.equal(mcpRes.status, 0, mcpRes.stderr);
  const rpc = JSON.parse(mcpRes.stdout.trim().split("\n")[0]);
  assert.ok(rpc.result, "Expected MCP result, got " + mcpRes.stdout);
  const text = rpc.result.content[0].text;
  const parsed = JSON.parse(text);
  assert.notEqual(rpc.result.isError, true, "Fold failed: " + text);
  assert.ok(Array.isArray(parsed.folded) && parsed.folded.length >= 1);
  assert.equal(parsed.appliedToHost, false);

  const repeat = spawnSync(process.execPath, ["--no-warnings", bundle, "mcp"], {
    input: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "context", _meta: { conversationId: "conv_hf_loop" }, arguments: { action: "fold", conversationId: "conv_hf_loop", transcriptPath: tp, changes: [{ start_id: startId, text: "Again" }] } },
    }) + "\n",
    encoding: "utf8",
    env: s.env,
    windowsHide: true,
  });
  const repeatRpc = JSON.parse(repeat.stdout.trim().split("\n")[0]);
  assert.equal(repeatRpc.result.isError, true);
  assert.match(repeatRpc.result.content[0].text, /No current fold notice/);
});
