import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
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

function runHook(env, payload, event = "post-tool-use") {
  const res = spawnSync(process.execPath, ["--no-warnings", bundle, "hook", event], {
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

function hookSession(shadow) {
  const db = new DatabaseSync(path.join(shadow, "spine.db"), { readOnly: true });
  try {
    return db.prepare("SELECT penro_state_json, total_tokens_est, surface_groups_json FROM session_state").get();
  } finally {
    db.close();
  }
}

function hookState(shadow) {
  return JSON.parse(hookSession(shadow).penro_state_json);
}

test("Hook prices a missing or empty transcript once and replaces it with the late replay", t => {
  const s = setupEnv();
  t.after(s.cleanup);
  const transcriptPath = path.join(s.root, "transcript.jsonl");
  const toolCall = { id: "file", name: "read_file", args: { Path: "ok.ts" } };
  const payload = { conversationId: "late", transcriptPath, toolCall, stepIdx: 2, result: "sample line\n".repeat(300) };
  runHook(s.env, payload);
  const first = hookSession(s.shadow).total_tokens_est;
  assert.ok(first > 0);
  fs.writeFileSync(transcriptPath, "");
  runHook(s.env, payload);
  assert.equal(hookSession(s.shadow).total_tokens_est, first);
  const second = { ...payload, stepIdx: 4, toolCall: { ...toolCall, id: "second" } };
  runHook(s.env, second);
  assert.equal(hookSession(s.shadow).total_tokens_est, 2 * first);
  writeTranscript(s.root, [
    { type: "USER_INPUT", step_index: 0, content: "inspect" },
    { type: "PLANNER_RESPONSE", step_index: 1, status: "DONE", tool_calls: [toolCall] },
    { type: "VIEW_FILE", step_index: 2, status: "DONE", content: payload.result },
    { type: "PLANNER_RESPONSE", step_index: 3, status: "DONE", tool_calls: [second.toolCall] },
    { type: "VIEW_FILE", step_index: 4, status: "DONE", content: second.result },
  ]);
  runHook(s.env, second);
  const replayed = hookSession(s.shadow);
  const groups = JSON.parse(replayed.surface_groups_json);
  assert.equal(replayed.total_tokens_est, groups.reduce((sum, group) => sum + group.tokens, 0));
  assert.ok(replayed.total_tokens_est < 3 * first);
});

test("Hook matches a PostToolUse event without input.result against its completed transcript step", (t) => {
  const s = setupEnv({ SPINE_MODE: "fusion" });
  t.after(s.cleanup);
  const huge = "line of source code here\n".repeat(3200);
  const tp = writeTranscript(s.root, [
    { step_index: 0, type: "USER_INPUT", status: "DONE", content: "Inspect file" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "", tool_calls: [{ id: "call_read_1", name: "read_file", args: { Path: "src/big.ts" } }] },
    { step_index: 2, type: "VIEW_FILE", status: "DONE", content: huge },
  ]);
  const payload = {
    conversationId: "conv_hook_real_1",
    transcriptPath: tp,
    stepIdx: 2,
    toolCall: { id: "call_read_1", name: "read_file", args: { Path: "src/big.ts" } },
    hookEventName: "PostToolUse",
  };
  const out = runHook(s.env, payload);
  assert.ok(out.overwriteResult, "Expected overwriteResult from transcript-only PostToolUse, got " + JSON.stringify(out));
  assert.match(out.overwriteResult, /\[shadow:ingress:call_read_1\]/);
  assert.ok(out.overwriteResult.length < huge.length / 4);
  assert.deepEqual(hookState(s.shadow).pending, [["ingress:call_read_1", 1]]);
  const first = hookSession(s.shadow);
  const groups = JSON.parse(first.surface_groups_json);
  assert.equal(first.total_tokens_est, groups.reduce((sum, g) => sum + g.tokens, 0));
  assert.ok(first.total_tokens_est < 4000);
  assert.deepEqual(runHook(s.env, payload), out);
  assert.equal(hookSession(s.shadow).total_tokens_est, first.total_tokens_est);
  const next = { id: "second", name: "read_file", args: { Path: "src/small.ts" } };
  fs.appendFileSync(tp, JSON.stringify({
    type: "PLANNER_RESPONSE", status: "DONE", step_index: 3, tool_calls: [next],
  }) + "\n");
  runHook(s.env, { ...payload, stepIdx: 4, toolCall: next, result: "tiny" });
  assert.ok(hookSession(s.shadow).total_tokens_est < first.total_tokens_est + 200);
});

test("Hook restores parallel calls and error receipts by ID, observing only the current prefix", (t) => {
  const s = setupEnv({ SPINE_STAGE_FOLD: "0" });
  t.after(s.cleanup);
  const successful = { id: "ok", name: "read_file", args: { Path: "ok.ts" } };
  const failed = { id: "bad", name: "read_file", args: { Path: "bad.ts" } };
  const planner = {
    step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 890, cache_read_tokens: 110,
    output_tokens: 120, tool_calls: [successful, failed],
  };
  const error = { step_index: 2, type: "ERROR_MESSAGE", status: "ERROR", toolCallId: "bad", error: "missing" };
  const rows = [
    { step_index: 0, type: "USER_INPUT", content: "inspect" },
    { ...planner, tool_calls: [], truncated_fields: ["tool_calls"] },
    { ...error, error: "...", truncated_fields: ["error"] },
    { step_index: 3, type: "VIEW_FILE", status: "DONE", content: "ok" },
    { step_index: 4, type: "USER_INPUT", content: "inspect" },
    { ...planner, step_index: 5, input_tokens: 9000, tool_calls: [failed], thinking: { type: "reasoning", signature: "signed" } },
  ];
  const transcriptPath = writeTranscript(s.root, rows, [planner, error]);
  const payload = { conversationId: "parallel_receipts", transcriptPath, stepIdx: 3, toolCall: successful };
  runHook(s.env, { ...payload, stepIdx: 2, toolCall: failed });
  runHook(s.env, payload);
  const total = hookSession(s.shadow).total_tokens_est;
  runHook(s.env, payload);
  assert.equal(hookSession(s.shadow).total_tokens_est, total);
  const first = hookState(s.shadow);
  assert.equal(first.steps, 1);
  assert.equal(first.state.promptTokens, 1000);
  assert.equal(first.state.cacheReads, 110);
  assert.equal(first.observedCache, true);
  assert.equal(first.latest, 1000);
  assert.equal(first.lastOutputTokens, 120);
  assert.equal(first.appendOnly, false);
  assert.deepEqual(first.lastRead, [["ok.ts", 1]]);
  const retry = { ...payload, stepIdx: 6, toolCall: failed, result: "missing", isError: true };
  runHook(s.env, retry);
  runHook(s.env, payload);
  runHook(s.env, retry);
  const next = hookState(s.shadow);
  assert.equal(next.steps, 2);
  assert.equal(next.state.promptTokens, 10110);
  assert.equal(next.state.cacheReads, 220);
  assert.equal(next.appendOnly, true);
  assert.deepEqual(next.lastRead, []);
});

test("Hook meters paused usage and cache evidence without learning paused reads", t => {
  const s = setupEnv({ SPINE_STAGE_FOLD: "0" });
  t.after(s.cleanup);
  const rows = [{ step_index: 0, type: "USER_INPUT", content: "inspect" }];
  function append(id, frozen) {
    const toolCall = { id, name: "read_file", args: { Path: id + ".ts" } };
    rows.push({
      step_index: rows.length, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [toolCall],
      input_tokens: frozen ? 95 : 100, cache_read_tokens: 0, cache_write_tokens: frozen ? 5 : 0,
    });
    rows.push({ step_index: rows.length, type: "VIEW_FILE", status: "DONE", content: frozen ? "ok".repeat(8000) : "ok" });
    const payload = {
      conversationId: "pause", transcriptPath: writeTranscript(s.root, rows), stepIdx: rows.length - 1, toolCall,
    };
    const env = { ...s.env, SPINE_FROZEN: frozen ? "1" : "0" };
    runHook(env, payload);
    if (frozen) runHook(env, payload);
    return payload;
  }
  append("before", false);
  assert.notEqual(hookState(s.shadow).observedCache, true);
  const during = append("during", true);
  const paused = hookState(s.shadow);
  assert.equal(paused.steps, 1);
  assert.equal(paused.observedModelFps.length, 2);
  assert.deepEqual(paused.lastRead, []);
  assert.equal(paused.state.promptTokens, 200);
  assert.equal(paused.latestFromUsage, false);
  assert.equal(paused.observedCache, true);
  const session = hookSession(s.shadow);
  const groups = JSON.parse(session.surface_groups_json);
  assert.equal(session.total_tokens_est, groups.reduce((sum, g) => sum + g.tokens, 0));
  assert.equal(paused.state.peakTokens, session.total_tokens_est);
  append("after", false);
  runHook(s.env, during);
  const resumed = hookState(s.shadow);
  assert.equal(resumed.steps, 2);
  assert.equal(resumed.state.promptTokens, 300);
  assert.equal(resumed.state.cacheReads, 0);
  assert.equal(resumed.observedCache, true);
  assert.deepEqual(resumed.lastRead, [["after.ts", 2]]);
});

test("Hook counts a Bridge-billed assistant once and detaches later usage from its HTTP prefix", t => bridgeHandoff(t, false));
test("Frozen Hook deduplicates a late Bridge receipt before resuming", t => bridgeHandoff(t, true));

async function bridgeHandoff(t, frozen) {
  const { startSpineBridge } = await import("../dist/agy-live-compact.mjs");
  const s = setupEnv({ SPINE_STAGE_FOLD: "0" });
  const previous = process.env.SPINE_SHADOW_DIR;
  process.env.SPINE_SHADOW_DIR = s.shadow;
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = previous;
    s.cleanup();
  });
  const conversationId = "hook-handoff";
  const call = { id: "first", name: "read_file", args: { Path: "first.ts" } };
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ response: {
      candidates: [{ content: { parts: [{ functionCall: call }] } }],
      usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 110, candidatesTokenCount: 30 },
    } }));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const bridge = await startSpineBridge({
    host: "127.0.0.1", port: 0, codeAssistUpstream: "http://127.0.0.1:" + upstream.address().port,
  });
  try {
    const response = await fetch("http://127.0.0.1:" + bridge.address().port + "/v1internal:generateContent", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversation_id: conversationId, model: "gemini-2.5-pro",
        request: { contents: [{ role: "user", parts: [{ text: "inspect" }] }] },
      }),
    });
    await response.text();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-spine-conversation"), conversationId);
  } finally {
    await bridge.closeAll();
    await new Promise(resolve => upstream.close(resolve));
  }
  assert.equal(hookState(s.shadow).state.promptTokens, 1000);
  const rows = [{ step_index: 0, type: "USER_INPUT", content: "inspect" }];
  function receive(toolCall, input_tokens, paused = false) {
    rows.push({
      type: "PLANNER_RESPONSE", step_index: rows.length, status: "DONE", tool_calls: [toolCall],
      input_tokens, cache_read_tokens: 110, output_tokens: 30,
    });
    rows.push({ type: "VIEW_FILE", step_index: rows.length, status: "DONE", content: "ok" });
    runHook({ ...s.env, SPINE_FROZEN: paused ? "1" : "0" }, {
      conversationId, modelName: "gemini-2.5-pro", transcriptPath: writeTranscript(s.root, rows),
      stepIdx: rows.length - 1, toolCall,
    });
    return hookState(s.shadow);
  }
  const echo = receive(call, 890, frozen);
  assert.equal(echo.state.promptTokens, 1000);
  assert.equal(echo.state.cacheReads, 110);
  assert.equal(echo.steps, frozen ? 0 : 1);
  assert.equal(echo.observedCache, true);
  const next = receive({ ...call, id: "second" }, 2000);
  assert.equal(next.state.promptTokens, 3110);
  assert.equal(next.state.cacheReads, 220);
  assert.equal(next.latest, 2110);
  assert.equal(next.usageAnchor, undefined);
  assert.equal(next.meteredRequest, undefined);
}

test("Hook counts successful nested reads only for the current run_code receipt", (t) => {
  const s = setupEnv();
  t.after(s.cleanup);
  const toolCall = { id: "outer", name: "run_code", args: {} };
  const transcriptPath = writeTranscript(s.root, [
    { step_index: 0, type: "USER_INPUT", content: "inspect" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [toolCall] },
  ]);
  const read = { name: "read_file", subCallId: "ok", arguments: { Path: "file.ts" }, isError: false };
  runHook(s.env, {
    conversationId: "nested_reads", transcriptPath, stepIdx: 2, toolCall, result: "ok",
    ptcDispatches: [
      read,
      { ...read, subCallId: "bad", arguments: { Path: "missing.ts" }, isError: true },
      { ...read, rootCallId: "other", subCallId: "foreign", arguments: { Path: "other.ts" } },
    ],
  });
  assert.deepEqual(hookState(s.shadow).lastRead, [["file.ts", 1]]);
});

test("Hook rejects missing identities, unfinished receipts and mismatched parallel ordinals", (t) => {
  const s = setupEnv({ SPINE_MODE: "fusion" });
  t.after(s.cleanup);
  const toolCall = { id: "first", name: "read_file", args: { Path: "first.ts" } };
  const second = { ...toolCall, id: "second" };
  const planner = { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [toolCall, second] };
  const receipt = { step_index: 2, type: "VIEW_FILE", status: "DONE", content: "source line\n".repeat(9000) };
  const transcriptPath = writeTranscript(s.root, [planner, receipt]);
  const payload = { conversationId: "unverified", transcriptPath };
  assert.deepEqual(runHook(s.env, payload), {});
  assert.deepEqual(runHook(s.env, { ...payload, stepIdx: 2, toolCall: second }), {});
  writeTranscript(s.root, [planner, { ...receipt, status: "CANCELLED" }]);
  assert.deepEqual(runHook(s.env, { ...payload, stepIdx: 2, toolCall }), {});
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

function issueHookGrant(t) {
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
  return { s, tp, startId, rows };
}

test("PreInvocation retires a Hook grant before the next user's first MCP call", t => {
  const { s, tp, rows } = issueHookGrant(t);
  const lastUserInput = rows.findLast(row => row.type === "USER_INPUT").content;
  const payload = { conversationId: "conv_hf_loop", transcriptPath: tp, lastUserInput };
  const original = hookState(s.shadow).grant;
  assert.ok(original);
  rows.push({ step_index: rows.at(-1).step_index + 1, type: "SYSTEM_MESSAGE", status: "DONE", content: "time" });
  writeTranscript(s.root, rows);
  runHook(s.env, payload, "pre-invocation");
  assert.deepEqual(hookState(s.shadow).grant, original);
  rows.push({ step_index: rows.at(-1).step_index + 1, type: "USER_INPUT", status: "DONE", content: lastUserInput });
  writeTranscript(s.root, rows);
  runHook(s.env, payload, "pre-invocation");
  assert.equal(hookState(s.shadow).grant, null);
});

test("Bridge-less Hook emits notice and MCP fold consumes the same cross-process grant with appliedToHost:false", (t) => {
  const { s, tp, startId } = issueHookGrant(t);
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
