import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const bundle = process.env.AGY_TEST_BUNDLE
  ? path.resolve(process.env.AGY_TEST_BUNDLE)
  : path.resolve("dist/agy-live-compact.mjs");
const app = await import(pathToFileURL(bundle).href);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ingress-audit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }));
  return dir;
}

function hook(dir, payload) {
  const run = spawnSync(process.execPath, [bundle, "hook", "post-tool-use"], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, SPINE_SHADOW_DIR: dir, SPINE_AUTO_BRIDGE: "0" },
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim() || "{}");
}

test("an oversized Hook result is only replaced after a confirmed immutable save", async t => {
  const dir = tempDir(t);
  const conversationId = "large-ingress";
  const input = {
    conversationId, stepIdx: 2, toolCall: { id: "large", name: "run_command", args: { command: "build" } },
    result: "long tool output\n".repeat(15000),
  };
  const accepted = hook(dir, input);
  assert.match(accepted.overwriteResult, /shadow:ingress:large/);
  const store = await app.openSpineStore(dir);
  try {
    assert.equal(store.getScopedBlob("ingress:large", conversationId, false).rawText, input.result);
    assert.deepEqual(hook(dir, { ...input, result: input.result + "changed" }), {});
    assert.equal(store.getScopedBlob("ingress:large", conversationId, false).rawText, input.result);
  } finally {
    store.close();
  }
});

function transcript(dir, rows, fullRows) {
  const main = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(main, rows.map(row => JSON.stringify(row)).join("\n") + "\n", "utf8");
  if (fullRows) {
    fs.writeFileSync(
      path.join(dir, "transcript_full.jsonl"),
      fullRows.map(row => JSON.stringify(row)).join("\n") + "\n",
      "utf8",
    );
  }
  return main;
}

test("vault protection uses settings.shadowDir even outside DSH path conventions", async (t) => {
  const dir = tempDir(t);
  const prior = process.env.SPINE_SHADOW_DIR;
  // Deliberately unrelated to ~/.dsh/compaction-spine/shadow or spine-shadow.
  process.env.SPINE_SHADOW_DIR = dir;
  t.after(() => {
    if (prior === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = prior;
  });
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir });
  const sessionState = {
    conversationId: "conv_vault",
    totalTokensEst: 0,
    penroStateJson: "",
  };
  const huge = "x".repeat(60000);
  for (const toolArgs of [
    { Path: path.join(dir, "spine.db") },
    { AbsolutePath: path.join(dir, "settings.json") },
    { Cwd: dir, CommandLine: "dir" },
  ]) {
    const name = "CommandLine" in toolArgs ? "run_command" : "read_file";
    const decision = app.evaluateIngressOffload({
      callId: "call_vault_" + name,
      toolName: name,
      toolArgs,
      rawText: huge,
      explicitIsError: false,
      settings,
      sessionState,
    });
    assert.equal(decision.shouldArchive, false, JSON.stringify(toolArgs));
    assert.equal(decision.reason, "excluded-tool-or-vault");
  }
});

test("Hook captures raw results without an ingress preview, including failed writes and context tools", async t => {
  const dir = tempDir(t);
  const conversationId = "standalone";
  const cfg = { shadowMaxBytes: 61_000, stageFold: false };
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(cfg));
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir });
  const command = { conversationId, stepIdx: 1, toolCall: { name: "read_file", id: "file" }, result: "a".repeat(60000) };
  assert.deepEqual(hook(dir, command), {});
  const store = await app.openSpineStore(dir, cfg.shadowMaxBytes);
  try {
    assert.equal(store.getScopedBlob("ingress:file", conversationId, false), undefined);
    assert.equal(store.getScopedBlob("raw:file", conversationId, false)?.rawText, command.result);
    const total = store.getSessionState(conversationId).totalTokensEst;
    assert.ok(total > 0);
    hook(dir, command);
    assert.equal(store.getSessionState(conversationId).totalTokensEst, total);
    const recall = { conversationId, stepIdx: 2, toolCall: { name: "live_compact_context", id: "recall" }, result: "line" };
    assert.deepEqual(hook(dir, recall), {});
    assert.equal(store.getScopedBlob("raw:recall", conversationId, false)?.rawText, "line");
    assert.ok(store.getStats(settings).totalBytesUsed <= cfg.shadowMaxBytes);
    assert.equal(store.getStats(settings).totalBlobs, 0);
  } finally {
    store.close();
  }
});

test("Hook replay keeps raw and ingress events with the same ID accessible by their own steps", async t => {
  const dir = tempDir(t);
  const conversationId = "typed-positions";
  const toolCall = { name: "read_file", id: "reused", args: { Path: "file.ts" } };
  hook(dir, { conversationId, toolCall, stepIdx: 0, result: "raw line" });
  hook(dir, { conversationId, toolCall, stepIdx: 9, result: "ingress line\n".repeat(21000) });
  const store = await app.openSpineStore(dir);
  try {
    const config = app.loadSettings({ SPINE_SHADOW_DIR: dir });
    const run = (action, args) => app.executeUpstreamContextTool(action, { conversationId, ...args }, store, config);
    assert.match((await run("read", { target: "reused" })).text, /reused#S0, reused#S9/);
    const page = async target => JSON.parse((await run("read", { target })).text);
    assert.equal((await page("reused#S0")).lines[0].text, "raw line");
    assert.equal((await page("reused#S9")).lines[0].text, "ingress line");
    const hits = JSON.parse((await run("find", { queries: ["raw line"] })).text).archiveMatches;
    assert.equal(hits[0].refId, "reused#S0");
  } finally {
    store.close();
  }
});

test("Bridge keeps Hook preview and inline receipts on their original steps across projection loss", async t => {
  const dir = tempDir(t);
  const conversationId = "mixed-hook-history";
  const toolCall = { name: "read_file", id: "reused", args: { Path: "file.ts" } };
  const original = "first large result\n".repeat(15000);
  const { overwriteResult } = hook(dir, { conversationId, toolCall, stepIdx: 3, result: original });
  assert.match(overwriteResult, /\[shadow:ingress:reused\]/);
  hook(dir, { conversationId, toolCall, stepIdx: 5, result: "second" });
  const store = await app.openSpineStore(dir);
  try {
    const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_STAGE_FOLD: "0" });
    const pair = output => [
      { role: "model", parts: [{ functionCall: toolCall }] },
      { role: "user", parts: [{ functionResponse: { name: toolCall.name, id: toolCall.id, response: { output } } }] },
    ];
    const task = { role: "user", parts: [{ text: "read" }] };
    const send = contents => app.applyGeminiLocalCuts({ session_id: conversationId, contents }, settings, store);
    const read = target => app.executeUpstreamContextTool("read", { conversationId, target, limit: 1 }, store, settings);
    send([task, ...pair(overwriteResult)]);
    send([task, ...pair(overwriteResult), ...pair("second")]);
    send([task, ...pair(original), ...pair("second")]);
    send([task]);
    assert.equal(store.listRawToolResults(conversationId, toolCall.id).length, 1);
    assert.match((await read("reused")).text, /reused#S3, reused#S5$/);
    assert.equal(JSON.parse((await read("reused#S5")).text).lines[0].text, "second");
    assert.equal(JSON.parse((await read("reused#S3")).text).lines[0].text, "first large result");

    // A later distinct call can return the same bytes as the first one.
    send([task, ...pair(overwriteResult), ...pair("second"), ...pair(original)]);
    send([task]);
    assert.match((await read("reused")).text, /reused#S3, reused#S5, reused#S7$/);
    assert.equal(JSON.parse((await read("reused#S7")).text).lines[0].text, "first large result");
  } finally {
    store.close();
  }
});

test("enabling ingress cannot recapture an already admitted inline result", async t => {
  const dir = tempDir(t);
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_STAGE_FOLD: "0" });
  const store = await app.openSpineStore(dir);
  try {
    const call = { id: "accepted", name: "read_file" };
    const contents = [
      { role: "user", parts: [{ text: "read" }] },
      { role: "model", parts: [{ functionCall: { ...call, args: {} } }] },
      { role: "user", parts: [{ functionResponse: { ...call, response: { output: "original\n".repeat(25000) } } }] },
    ];
    const request = { session_id: "switch", contents };
    app.applyGeminiLocalCuts(request, { ...settings, ingressOffload: false }, store);
    const before = store.getStats(settings).totalBytesUsed;
    assert.ok(before > 0);
    const replay = app.applyGeminiLocalCuts(request, settings, store);
    assert.deepEqual(replay.payload.contents, contents);
    assert.equal(store.getStats(settings).totalBytesUsed, before);
    assert.equal(store.getScopedBlob("ingress:accepted", "switch", false), undefined);
    const receipt = { conversationId: "switch", toolCall: call, stepIdx: 7, result: contents[2].parts[0].functionResponse.response.output };
    assert.deepEqual(hook(dir, receipt), {});
    assert.equal(store.getScopedBlob("ingress:accepted", "switch", false), undefined);
    assert.equal(store.listRawToolResults("switch", "accepted").length, 1);
    const next = { ...receipt, stepIdx: 9, toolCall: { ...call, args: { Path: "different.ts" } } };
    assert.match(hook(dir, next).overwriteResult, /\[shadow:ingress:accepted\]/);
  } finally {
    store.close();
  }
});

test("replaying an inline Hook step checks its own raw row and permits a different step", async t => {
  const dir = tempDir(t);
  const config = path.join(dir, "settings.json");
  fs.writeFileSync(config, JSON.stringify({ ingressOffload: false, localCut: true }));
  const conversationId = "hook_replay";
  const toolCall = { name: "read_file", id: "x", args: { Path: "test.ts" } };
  const receipt = { conversationId, toolCall, stepIdx: 4, result: "original\n".repeat(25000) };
  hook(dir, { ...receipt, stepIdx: 2, result: "short" });
  hook(dir, receipt);
  fs.writeFileSync(config, JSON.stringify({ ingressOffload: true, localCut: true }));
  assert.deepEqual(hook(dir, receipt), {});
  const store = await app.openSpineStore(dir);
  try {
    assert.equal(store.getScopedBlob("raw:x#S4", conversationId, false)?.rawText, receipt.result);
    assert.equal(store.getScopedBlob("ingress:x", conversationId, false), undefined);
    const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir });
    const pair = output => [
      { role: "model", parts: [{ functionCall: toolCall }] },
      { role: "user", parts: [{ functionResponse: { id: "x", name: toolCall.name, response: { output } } }] },
    ];
    const contents = [{ role: "user", parts: [{ text: "run" }] }, ...pair("short"), ...pair(receipt.result)];
    const replay = app.applyGeminiLocalCuts({ session_id: conversationId, contents }, settings, store);
    assert.deepEqual(replay.payload.contents, contents);
    assert.equal(store.getScopedBlob("ingress:x", conversationId, false), undefined);
    assert.equal(store.listRawToolResults(conversationId, "x").length, 2);
    assert.match(hook(dir, { ...receipt, stepIdx: 6 }).overwriteResult, /\[shadow:ingress:x\]/);
  } finally {
    store.close();
  }
});

test("foreground result.value exitCode participates in upstream shellExitMarker", async (t) => {
  const dir = tempDir(t);
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir });
  const sessionState = { conversationId: "conv_exit", totalTokensEst: 0, penroStateJson: "" };
  const base = {
    callId: "call_foreground",
    toolName: "run_command",
    toolArgs: { CommandLine: "npm test" },
    rawText: "ordinary output line\n".repeat(4000),
    explicitIsError: false,
    settings,
    sessionState,
  };
  const withoutValue = app.evaluateIngressOffload(base);
  const withValue = app.evaluateIngressOffload({
    ...base,
    callId: "call_foreground_value",
    resultValue: { kind: "foreground", exitCode: 7 },
  });
  assert.equal(withoutValue.shouldArchive, true);
  assert.ok(!withoutValue.previewCard.includes("[exit code:"));
  assert.equal(withValue.shouldArchive, true);
  assert.ok(withValue.previewCard.endsWith("\n[exit code: 7]"), withValue.previewCard.slice(-120));
});

test("Bridge binds shell status and colliding path aliases to the exact stored preview", async t => {
  let store;
  t.after(() => store?.close());
  const dir = tempDir(t);
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  store = await app.openSpineStore(dir);
  const output = "ordinary output line\n".repeat(4000);
  const run = (id, response, args = { CommandLine: "make" }, name = "run_command") => {
    const contents = [
      { role: "user", parts: [{ text: "Go." }] },
      { role: "model", parts: [{ functionCall: { id, name, args } }] },
      { role: "user", parts: [{ functionResponse: { id, name, response } }] },
    ];
    return app.applyGeminiLocalCuts({ session_id: id, contents }, settings, store)
      .payload.contents[2].parts[0].functionResponse.response;
  };
  const first = run("status", { output, exitCode: 0 }).output;
  assert.ok(first.endsWith("\n[exit code: 0]"));
  assert.equal(run("status", { output, value: { kind: "foreground", exitCode: 0 } }).output, first);
  for (const change of [
    { exitCode: 7 }, { timedOut: true }, { stopped: false }, { aborted: true },
    { signal: "SIGTERM" }, { sandbox: { denied: true } }, { kind: "promoted" }, { isError: true },
  ]) {
    const response = { output, exitCode: 0, ...change };
    assert.deepEqual(run("status", response), response, JSON.stringify(change));
  }
  const content = run("content_status", { content: output, exit_code: 7 });
  assert.ok(content.content.endsWith("\n[exit code: 7]"));
  assert.equal(content.exit_code, 7);
  const stopped = run("stopped_status", { result: output, value: { kind: "foreground", exitCode: 0, stopped: false } });
  assert.match(stopped.result, /\[shadow:ingress:stopped_status\]/);
  assert.doesNotMatch(stopped.result, /\[exit code: 0\]/);
  const streams = { stdout: output, stderr: "warning\r\n" };
  const custom = { stdout: output, metrics: { elapsed: 10 }, extra: [1, "end"] };
  const structured = { records: [{ text: output, complete: true }] };
  for (const [id, response, original] of [
    ["streams", streams, output + "\n[stderr]\nwarning\r\n"],
    ["custom", custom, JSON.stringify(custom)],
    ["structured", structured, JSON.stringify(structured)],
  ]) {
    const preview = run(id, response);
    assert.match(preview.output, /\[shadow:ingress:/);
    assert.equal(store.getScopedBlob("ingress:" + id, id, false).rawText, original);
    assert.deepEqual(run(id, response), preview);
  }
  const changed = { ...custom, metrics: { elapsed: 11 } };
  assert.deepEqual(run("custom", changed), changed);
  const image = { inlineData: { mimeType: "image/png", data: "aW1n" } };
  const attached = { records: [image], stdout: output };
  assert.deepEqual(run("attached", attached), attached);
  assert.equal(store.getScopedBlob("ingress:attached", "attached", false), undefined);
  assert.deepEqual(run("mixed", { output, ...image }).inlineData, image.inlineData);
  for (const [id, response] of [
    ["tool_error", { error: output }],
    ["snake_error", { is_error: true, stdout: output }],
    ["interrupt", { interrupted: true, stdout: output }],
  ]) {
    const preview = run(id, response);
    assert.equal(preview.isError, true);
    assert.match(preview.output, /\[shadow:ingress:/);
    assert.deepEqual(run(id, response), preview);
    const groups = JSON.parse(store.getSessionState(id).surfaceGroupsJson);
    assert.equal(groups.flatMap(group => group.messages).find(message => message.role === "tool").isError, true);
  }

  const read = args => run("aliases", { output }, args, "view_file").output;
  const preview = read({ Path: "a", file_path: "fixed" });
  assert.match(preview, /\[shadow:ingress:aliases\]/);
  assert.equal(read({ file_path: "fixed", Path: "a" }), preview);
  assert.equal(read({ Path: "b", file_path: "fixed" }), output);
  assert.equal(read({ Path: "fixed" }), output);
});

test("run_code scopes PTC events, honors sealed calls and requires completed successful searches under pressure", t => {
  const dir = tempDir(t);
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const runtime = app.hydratePenroRuntime(settings, "gemini-helium", settings.contextWindow, 8192);
  runtime.appendOnly = true;
  runtime.sealedOuterCallIds = ["sealed"];
  app.observeProviderUsage(runtime, 797000, 100);
  const evaluate = (ptcDispatches, extra = {}) => app.evaluateIngressOffload({
    settings, runtime, callId: "outer", toolName: "run_code", explicitIsError: false,
    sessionState: { conversationId: "conv_ptc", totalTokensEst: 797000, penroStateJson: "" },
    rawText: "build ready ok\n".repeat(1200),
    guardedPressure: { limit: 800000, used: () => 797000 },
    ptcDispatches, ...extra,
  });
  const start = { name: "grep_search", type: "tool/ptc-dispatch-start", subCallId: "one" };
  const end = { name: "grep_search", subCallId: "one", isError: false };
  assert.equal(evaluate([start]).shouldArchive, false);
  assert.equal(evaluate([start, { ...end, error: "failed" }]).shouldArchive, false);
  assert.equal(evaluate([start, end], { parentCallId: "parent" }).shouldArchive, false);
  assert.equal(evaluate([start, end], { settings: { ...settings, auto: false } }).shouldArchive, false);
  const unrelated = { data: { callId: "other", name: "read" } };
  assert.equal(evaluate([unrelated, start, end]).reason, "append-only-pressure");
  const stale = { type: "tool/ptc-dispatch", data: { rootCallId: "outer", name: "read", arguments: { path: dir } } };
  const unscoped = { type: "tool/ptc-dispatch", data: { name: "read", arguments: { path: dir } } };
  for (const issued of [
    { type: "tool/call", data: { callId: "outer" } },
    { type: "assistant/message", data: { message: { content: [{ type: "tool-call", id: "outer" }] } } },
  ]) {
    assert.equal(evaluate([stale, issued, unscoped, start, end]).reason, "append-only-pressure");
    assert.equal(evaluate([start, issued, end]).shouldArchive, false);
  }
  const query = { Query: path.join(dir, "spine.db"), SearchDirectory: "src" };
  assert.equal(evaluate([], { toolName: "grep_search", toolArgs: query }).reason, "append-only-pressure");
  assert.equal(evaluate([{ ...start, args: query }, end]).reason, "append-only-pressure");
  assert.equal(evaluate([{ ...start, args: { ...query, SearchDirectory: dir } }, end]).shouldArchive, false);
  const reset = app.hydratePenroRuntime(settings, "gemini-helium", settings.contextWindow, 8192);
  const afterReset = evaluate([], { runtime: reset, toolName: "bash" });
  assert.equal(afterReset.thresholdTokens, 1300);
  assert.equal(afterReset.reason, "penro-ev-positive");
  const large = { rawText: "x".repeat(210000) };
  assert.equal(evaluate([], { ...large, rootCallId: "sealed" }).shouldArchive, false);
  assert.equal(evaluate([], { ...large, signal: AbortSignal.abort() }).shouldArchive, false);
  const vault = { name: "run_command", args: { CommandLine: "dir", Cwd: dir } };
  assert.equal(evaluate([vault], large).shouldArchive, false);
  const command = JSON.stringify({ commandLine: 'cat "' + path.join(dir, "spine.db") + '"' });
  assert.equal(evaluate([{ data: { name: "run_command", arguments: command } }], large).shouldArchive, false);
  assert.equal(evaluate([{ ...vault, data: { callId: "other" } }], large).shouldArchive, true);
});

test("Bridge and Hook price trusted operation hints and ignore tool-authored read claims", async t => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ localCut: false, stageFold: false }));
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const store = await app.openSpineStore(dir);
  const output = "a".repeat(14000);
  const read = { liveCompact: { ingress: "read" } };
  const ordinary = { liveCompact: { ingress: "default" } };
  const run = (session_id, call, meta) => {
    const response = { output, meta: read, ...read };
    const contents = [
      { role: "user", parts: [{ text: "inspect" }] },
      { role: "model", parts: [{ functionCall: call }] },
      { role: "user", parts: [{ functionResponse: { id: call.id, name: call.name, response, meta } }] },
    ];
    return app.applyGeminiLocalCuts({ session_id, contents }, settings, store)
      .payload.contents[2].parts[0].functionResponse.response.output;
  };
  try {
    const call = { name: "library", id: "call", args: { readOnlyHint: true, ...read } };
    const ops = { ...call, name: "ops_read_files" };
    assert.equal(run("bridge_read", call, read), output);
    assert.match(run("bridge_untrusted", call), /\[shadow:ingress:call\]/);
    assert.equal(run("bridge_ops", ops), output);
    const preview = run("bridge_default", ops, ordinary);
    assert.match(preview, /\[shadow:ingress:call\]/);
    assert.equal(run("bridge_default", ops, read), output);
    assert.equal(run("bridge_default", ops, ordinary), preview);
    const submit = (conversationId, toolCall, resultMeta) => hook(dir, {
      conversationId, toolCall, result: output, resultMeta, stepIdx: 7,
    });
    assert.deepEqual(submit("hook_read", call, read), {});
    assert.equal(run("hook_read", call), output);
    const op = { toolOperation: { version: 1, operation: "read", mutates: false, resultKind: "content" } };
    assert.deepEqual(submit("hook_operation", call, op), {});
    assert.equal(run("hook_operation", call), output);
    const write = { toolOperation: { ...op.toolOperation, mutates: true } };
    const previewOp = submit("hook_receipt", ops, write).overwriteResult;
    assert.match(previewOp, /\[shadow:ingress:call\]/);
    assert.equal(run("hook_receipt", ops), previewOp);
    assert.equal(run("hook_receipt", ops, op), output);
    const fromHook = submit("hook_default", ops, ordinary).overwriteResult;
    assert.match(fromHook, /\[shadow:ingress:call\]/);
    assert.equal(run("hook_default", ops), fromHook);
    assert.equal(run("hook_default", ops, read), output);
    assert.equal(run("hook_default", { ...ops, args: { op: "other" } }), output);
  } finally {
    store.close();
  }
});

test("Bridge requires an unconsumed call and resolves missing response IDs after exact matches", async t => {
  const dir = tempDir(t);
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const store = await app.openSpineStore(dir);
  const name = "view_file";
  const call = (id, Path) => ({ functionCall: { id, name, args: { Path } } });
  const response = (output, id) => ({ functionResponse: { name, ...(id ? { id } : {}), response: { output } } });
  const task = { role: "user", parts: [{ text: "inspect" }] };
  const large = "source line\n".repeat(20000);
  const run = (session_id, ...messages) => app.applyGeminiLocalCuts(
    { session_id, contents: [task, ...messages] }, settings, store,
  ).payload.contents.at(-1).parts;
  try {
    const a = { role: "model", parts: [call("a", "first")] };
    const signed = { role: "model", parts: [{ thought: true, thoughtSignature: "opaque", text: "reason" }, call("a", "second")] };
    const big = { role: "user", parts: [response(large, "a")] };
    assert.deepEqual(run("overlap", a, task, signed, big), big.parts);
    assert.deepEqual(run("consumed", a, { role: "user", parts: [response("small", "a")] }, big), big.parts);
    const parallel = { role: "model", parts: [call("a", "first"), call("b", "second")] };
    const results = { role: "user", parts: [response(large), response("small", "b")] };
    const output = run("by_name", parallel, results);
    assert.match(output[0].functionResponse.response.output, /\[shadow:ingress:a\]/);
    assert.equal(output[0].functionResponse.id, undefined);
    assert.deepEqual(run("by_name", parallel, results), output);
    assert.equal(store.getSessionState("by_name").archiveCount, 1);
  } finally {
    store.close();
  }
});

test("Bridge honors Hook PTC exclusions only for the matching outer call and result", async t => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ localCut: false }));
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const store = await app.openSpineStore(dir);
  const session_id = "ptc_handoff";
  const task = { role: "user", parts: [{ text: "inspect" }] };
  const call = { id: "outer", name: "run_code", args: { code: "await tools.read()" } };
  const result = "nested line\n".repeat(20000);
  try {
    app.applyGeminiLocalCuts({ session_id, contents: [task] }, settings, store);
    assert.deepEqual(hook(dir, {
      conversationId: session_id, stepIdx: 2, toolCall: call, result,
      ptcDispatches: [{ name: "read_file", arguments: { path: path.join(dir, "spine.db") } }],
    }), {});
    const run = output => app.applyGeminiLocalCuts({ session_id, contents: [
      task, { role: "model", parts: [{ functionCall: call }] },
      { role: "user", parts: [{ functionResponse: { id: call.id, name: call.name, response: { output } } }] },
    ] }, settings, store).payload.contents[2].parts[0].functionResponse.response.output;
    assert.equal(run(result), result);
    assert.equal(store.getScopedBlob("ingress:outer", session_id, false), undefined);
    assert.match(run("other\n" + result), /\[shadow:ingress:outer\]/);
  } finally {
    store.close();
  }
});

test("a PTC preview can cross from Hook to Bridge only for one exact outer result", async t => {
  const dir = tempDir(t);
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const session_id = "ptc_preview";
  const call = { id: "outer", name: "run_code", args: { code: "await tools.read()" } };
  const output = "nested line\n".repeat(20000);
  const { overwriteResult } = hook(dir, {
    conversationId: session_id, stepIdx: 7, toolCall: call, result: output,
    ptcDispatches: [{ name: "read_file", arguments: { path: "private-path.txt" } }],
  });
  assert.match(overwriteResult, /\[shadow:ingress:outer\]/);
  const store = await app.openSpineStore(dir);
  const pair = (args = call.args, response = { output }) => [
    { role: "model", parts: [{ functionCall: { ...call, args } }] },
    { role: "user", parts: [{ functionResponse: { id: call.id, name: call.name, response } }] },
  ];
  const run = messages => app.applyGeminiLocalCuts({
    session_id, contents: [{ role: "user", parts: [{ text: "go" }] }, ...messages],
  }, settings, store).payload.contents.slice(1);
  try {
    assert.deepEqual(run(pair()), pair(call.args, { output: overwriteResult }));
    for (const messages of [
      pair({ code: "other" }), pair(call.args, { output, isError: true }),
      pair(call.args, { output: "different\n" + output }), [...pair(), ...pair()],
    ]) assert.deepEqual(run(messages), messages);
    assert.equal(store.getSessionState(session_id).archiveCount, 1);

    const mixed = "ptc-mixed";
    const card = hook(dir, {
      conversationId: mixed, stepIdx: 3, toolCall: call, result: output,
      ptcDispatches: [{ name: "read_file", arguments: { path: "private-path.txt" } }],
    }).overwriteResult;
    assert.match(card, /\[shadow:ingress:outer\]/);
    hook(dir, { conversationId: mixed, stepIdx: 5, toolCall: call, result: "second" });
    const contents = [
      { role: "user", parts: [{ text: "go" }] },
      ...pair(call.args, { output: card }), ...pair(call.args, { output: "second" }),
    ];
    const replay = app.applyGeminiLocalCuts({ session_id: mixed, contents }, settings, store);
    assert.deepEqual(replay.payload.contents, contents);
    assert.equal(store.listRawToolResults(mixed, call.id).length, 1);
  } finally {
    store.close();
  }
});

test("the Bridge can price a Hook search under pressure only with a complete, unique receipt", async t => {
  const dir = tempDir(t);
  const settings = {
    ...app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_CONTEXT_WINDOW: "1000000", SPINE_STAGE_FOLD: "0" }),
    appendOnlyReasoningGuard: "on", thresholdRatio: 0.8, headroomTokens: 65536,
  };
  const store = await app.openSpineStore(dir);
  const output = "build ready ok\n".repeat(1200);
  const start = { name: "grep_search", type: "tool/ptc-dispatch-start", subCallId: "private-id", args: { query: "private-query" } };
  const end = { name: start.name, subCallId: start.subCallId, isError: false };
  const run = (session_id, ptcDispatches, repeat = false) => {
    const task = { role: "user", parts: [{ text: "go" }] };
    const name = ptcDispatches ? "run_code" : "grep_search";
    const call = { name, id: "search", args: {} };
    const payload = { session_id, model: "gemini-helium", generationConfig: { maxOutputTokens: 8192 }, contents: [task] };
    app.applyGeminiLocalCuts(payload, settings, store);
    const state = store.getSessionState(session_id);
    const runtime = app.hydratePenroRuntime(settings, payload.model, settings.contextWindow, 8192, state.penroStateJson);
    app.observeProviderUsage(runtime, 797000, 100);
    state.penroStateJson = app.serializePenroRuntime(runtime);
    store.upsertSessionState(state);
    assert.deepEqual(hook(dir, { conversationId: session_id, stepIdx: 7, toolCall: call, result: output, ptcDispatches }), {});
    const pair = [
      { role: "model", parts: [{ functionCall: call }] },
      { role: "user", parts: [{ functionResponse: { name, id: call.id, response: { output } } }] },
    ];
    const request = { ...payload, contents: [task, ...pair, ...(repeat ? structuredClone(pair) : [])] };
    const response = app.applyGeminiLocalCuts(request, settings, store).payload;
    assert.doesNotMatch(JSON.stringify(response), /private-id|private-query|hookPtcSearches|ptcDispatches/);
    const blob = store.getScopedBlob("ingress:search", session_id, false);
    if (!blob) {
      assert.deepEqual(response, request);
      return;
    }
    assert.deepEqual(app.applyGeminiLocalCuts(request, settings, store).payload, response);
    assert.equal(store.getSessionState(session_id).archiveCount, 1);
    const meta = JSON.parse(blob.metaJson);
    assert.equal(meta.hookStepIdx, 7);
    return meta.reason;
  };
  try {
    assert.equal(run("ptc_success", [start, end]), "append-only-pressure");
    assert.equal(run("ptc_read", [start, { ...end, meta: { liveCompact: { ingress: "read" } } }]), undefined);
    assert.equal(run("direct_success"), "append-only-pressure");
    assert.equal(run("ptc_incomplete", [start]), undefined);
    assert.equal(run("ptc_failed", [start, { ...end, error: "failed" }]), undefined);
    assert.equal(run("ptc_repeated", [start, end], true), undefined);
    assert.equal(run("ptc_vault", [{ ...start, args: { path: dir } }, end]), undefined);
  } finally {
    store.close();
  }
});

test("Bridge offloads parallel tool responses split across consecutive user messages", async (t) => {
  const dir = tempDir(t);
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const store = await app.openSpineStore(dir);
  const call1 = { name: "view_file", id: "call_parallel_view", args: { AbsolutePath: "src/a.ts" } };
  const call2 = { name: "run_command", id: "call_parallel_cmd", args: { CommandLine: "pytest -q" } };
  const output1 = "source line\n".repeat(40000);
  const structuredFailure = { exitCode: 23, stdout: { text: "stdout tail\n".repeat(25000) }, stderr: { text: "stderr cause\n".repeat(25000) } };
  try {
    const contents = [
      { role: "user", parts: [{ text: "Inspect and test." }] },
      { role: "model", parts: [{ functionCall: call1 }, { functionCall: call2 }] },
      { role: "user", parts: [{ functionResponse: { ...call1, response: { output: output1 } } }] },
      { role: "user", parts: [{ functionResponse: { ...call2, response: structuredFailure } }] },
    ];
    const result = app.applyGeminiLocalCuts(
      { conversation_id: "conv_parallel", model: "gemini-2.5-pro", request: { contents } },
      settings,
      store,
    );
    const out = result.payload.request.contents;
    const preview1 = out[2].parts[0].functionResponse.response.output;
    const preview2 = out[3].parts[0].functionResponse.response.output;
    assert.match(preview1, /\[shadow:ingress:call_parallel_view\]/);
    assert.match(preview2, /\[shadow:ingress:call_parallel_cmd\]/);
    assert.ok(preview2.endsWith("\n[exit code: 23]"), preview2.slice(-100));
    assert.equal(contents[2].parts[0].functionResponse.response.output, output1, "input payload is not mutated");
    assert.equal(store.getScopedBlob("ingress:call_parallel_view", "conv_parallel").rawText, output1);
    assert.ok(store.getScopedBlob("ingress:call_parallel_cmd", "conv_parallel").rawText.includes("stderr cause"));
    const count = store.getSessionState("conv_parallel").archiveCount;
    assert.equal(count, 2);

    // Replaying the stateless request yields the very same previews and no additional archives.
    const replayContents = structuredClone(result.payload.request.contents);
    const replay = app.applyGeminiLocalCuts(
      { conversation_id: "conv_parallel", model: "gemini-2.5-pro", request: { contents: replayContents } },
      settings,
      store,
    );
    const replayed = replay.payload.request.contents;
    assert.equal(replayed[2].parts[0].functionResponse.response.output, preview1);
    assert.equal(replayed[3].parts[0].functionResponse.response.output, preview2);
    assert.equal(store.getSessionState("conv_parallel").archiveCount, 2);
  } finally {
    store.close();
  }
});

test("Bridge replays immutable preview when Antigravity tool alias differs, but not after arguments change", async (t) => {
  const dir = tempDir(t);
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const store = await app.openSpineStore(dir);
  const body = "file content line\n".repeat(20000);
  try {
    const archived = hook(dir, {
      conversationId: "conv_alias", stepIdx: 1,
      toolCall: { id: "call_alias", name: "read_file", args: { Path: "src/module.ts" } },
      result: body,
    });
    assert.match(archived.overwriteResult ?? "", /\[shadow:ingress:call_alias\]/);

    const run = (callArgs) => {
      const call = { name: "view_file", id: "call_alias", args: callArgs };
      const contents = [
        { role: "user", parts: [{ text: "Read it." }] },
        { role: "model", parts: [{ functionCall: call }] },
        { role: "user", parts: [{ functionResponse: { ...call, response: { output: body } } }] },
      ];
      return app.applyGeminiLocalCuts(
        { conversation_id: "conv_alias", model: "gemini-2.5-pro", request: { contents } },
        settings,
        store,
      ).payload.request.contents[2].parts[0].functionResponse.response.output;
    };
    const same = run({ AbsolutePath: "src/module.ts" });
    assert.ok(same.startsWith("file content line\n"));
    assert.match(same, /\[shadow:ingress:call_alias\]/);
    const changedArgs = run({ AbsolutePath: "src/other.ts" });
    assert.equal(changedArgs, body, "different path must not reuse another call's preview");
  } finally {
    store.close();
  }
});

test("Hook pairs the requested tool across interleaved host messages and ignores non-tool rows", async (t) => {
  const dir = tempDir(t);
  const bigA = "RUN_A_OUTPUT\n" + "a-line\n".repeat(30000);
  const bigB = "READ_B_OUTPUT\n" + "b-line\n".repeat(30000);
  const tp = transcript(dir, [
    { step_index: 0, type: "USER_INPUT", status: "DONE", content: "Do both" },
    {
      step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "",
      tool_calls: [
        { id: "call_A", name: "run_command", args: { CommandLine: "make" } },
        { id: "call_B", name: "view_file", args: { Path: "src/b.ts" } },
      ],
    },
    { step_index: 2, type: "SYSTEM_MESSAGE", status: "DONE", content: "host context" },
    { step_index: 3, type: "RUN_COMMAND", status: "DONE", content: bigA },
    { step_index: 4, type: "VIEW_FILE", status: "DONE", content: bigB },
    { step_index: 5, type: "CONVERSATION_HISTORY", status: "DONE", content: "META_NOT_TOOL" },
  ]);
  const env = { ...process.env, SPINE_SHADOW_DIR: dir, SPINE_AUTO_BRIDGE: "0" };
  const hookOut = (payload) => {
    const r = spawnSync(process.execPath, [bundle, "hook", "post-tool-use"], {
      input: JSON.stringify(payload), encoding: "utf8", windowsHide: true, env,
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim() || "{}");
  };
  const a = hookOut({
    conversationId: "conv_tools", transcriptPath: tp, stepIdx: 3,
    toolCall: { id: "call_A", name: "run_command", args: { CommandLine: "make" } },
  });
  assert.match(a.overwriteResult ?? "", /\[shadow:ingress:call_A\]/);
  assert.match(a.overwriteResult ?? "", /RUN_A_OUTPUT/);
  const b = hookOut({
    conversationId: "conv_tools", transcriptPath: tp, stepIdx: 4,
    toolCall: { id: "call_B", name: "view_file", args: { Path: "src/b.ts" } },
  });
  assert.match(b.overwriteResult ?? "", /\[shadow:ingress:call_B\]/);
  assert.match(b.overwriteResult ?? "", /READ_B_OUTPUT/);
  const nonTool = hookOut({
    conversationId: "conv_tools", transcriptPath: tp, stepIdx: 5,
    toolCall: { id: "call_C", name: "run_command", args: { CommandLine: "make" } },
  });
  assert.deepEqual(nonTool, {}, "CONVERSATION_HISTORY is not a tool result");
  const wrongName = hookOut({
    conversationId: "conv_tools", transcriptPath: tp, stepIdx: 4,
    toolCall: { id: "call_C", name: "run_command", args: { CommandLine: "other" } },
  });
  assert.deepEqual(wrongName, {}, "mismatched tool name must fail open");
});

test("Hook fails closed on duplicate truncated full rows and archives ERROR_MESSAGE tools", async (t) => {
  const dir = tempDir(t);
  const env = { ...process.env, SPINE_SHADOW_DIR: dir, SPINE_AUTO_BRIDGE: "0" };
  const dupMain = transcript(
    path.join(dir),
    [
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ id: "dup_call", name: "run_command", args: { CommandLine: "make" } }] },
      { step_index: 2, type: "RUN_COMMAND", status: "DONE", content: "short... [truncated]", truncated_fields: ["content"] },
    ],
    [
      { step_index: 2, type: "RUN_COMMAND", status: "DONE", content: "FIRST_FULL\n" + "x\n".repeat(40000) },
      { step_index: 2, type: "RUN_COMMAND", status: "DONE", content: "SECOND_FULL\n" + "y\n".repeat(40000) },
    ],
  );
  const r1 = spawnSync(process.execPath, [bundle, "hook", "post-tool-use"], {
    input: JSON.stringify({
      conversationId: "conv_dup", transcriptPath: dupMain, stepIdx: 2,
      toolCall: { id: "dup_call", name: "run_command", args: { CommandLine: "make" } },
    }),
    encoding: "utf8", windowsHide: true, env,
  });
  assert.deepEqual(JSON.parse(r1.stdout), {});

  const dir2 = path.join(dir, "error");
  fs.mkdirSync(dir2);
  const errorText = "Traceback (most recent call last):\n" + "error detail line\n".repeat(20000);
  const errorTranscript = transcript(dir2, [
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ id: "fail_call", name: "run_command", args: { CommandLine: "npm test" } }] },
    { step_index: 2, type: "ERROR_MESSAGE", status: "ERROR", error: errorText },
  ]);
  const r2 = spawnSync(process.execPath, [bundle, "hook", "post-tool-use"], {
    input: JSON.stringify({
      conversationId: "conv_err", transcriptPath: errorTranscript, stepIdx: 2, error: "exit status 1",
      toolCall: { id: "fail_call", name: "run_command", args: { CommandLine: "npm test" } },
    }),
    encoding: "utf8", windowsHide: true, env: { ...env, SPINE_SHADOW_DIR: dir2 },
  });
  const out = JSON.parse(r2.stdout);
  assert.match(out.overwriteResult ?? "", /\[shadow:ingress:fail_call\]/);
  assert.match(out.overwriteResult ?? "", /Traceback/);
});

test("sessions with the same toolCallId keep independent originals (upstream session.id isolation)", async (t) => {
  const dir = tempDir(t);
  const rawA = "session A output\\n".repeat(5000);
  const rawB = "session B output\\n".repeat(5000);
  const a = hook(dir, {
    conversationId: "conv_A", stepIdx: 1,
    toolCall: { id: "call_1", name: "read_file", args: { Path: "a" } },
    result: rawA,
  });
  assert.match(a.overwriteResult ?? "", /\[shadow:ingress:call_1\]/);
  const b = hook(dir, {
    conversationId: "conv_B", stepIdx: 1,
    toolCall: { id: "call_1", name: "read_file", args: { Path: "b" } },
    result: rawB,
  });
  assert.match(b.overwriteResult ?? "", /\[shadow:ingress:call_1\]/);
  const store = await app.openSpineStore(dir);
  try {
    assert.equal(store.getScopedBlob("ingress:call_1", "conv_A").rawText, rawA);
    assert.equal(store.getScopedBlob("ingress:call_1", "conv_B").rawText, rawB);
  } finally {
    store.close();
  }
});

test("Bridge keeps committed previews in middle history and does not re-offload old uncommitted turns", async (t) => {
  const dir = tempDir(t);
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const store = await app.openSpineStore(dir);
  const body = "middle turn evidence\n".repeat(20000);
  try {
    const call = { name: "read_file", id: "call_middle" };
    const contents = [
      { role: "user", parts: [{ text: "First task" }] },
      { role: "model", parts: [{ functionCall: { ...call, args: { Path: "mid.md" } } }] },
      { role: "user", parts: [{ functionResponse: { ...call, response: { output: body } } }] },
      { role: "model", parts: [{ text: "Middle answer" }] },
      { role: "user", parts: [{ text: "Next task" }] },
    ];
    // Not the active tail -> do not suddenly offload a completed middle turn.
    const unchanged = app.applyGeminiLocalCuts(
      { conversation_id: "conv_mid", request: { contents: structuredClone(contents) } },
      settings,
      store,
    );
    assert.equal(unchanged.newCuts, 0);
    assert.equal(unchanged.payload.request.contents[2].parts[0].functionResponse.response.output, body);
    assert.equal(store.getScopedBlob("ingress:call_middle", "conv_mid"), undefined);

    // Hook offloads that tool while the result was still eligible upstream.
    hook(dir, {
      conversationId: "conv_mid", stepIdx: 2,
      toolCall: { id: "call_middle", name: "read_file", args: { Path: "mid.md" } },
      result: body,
    });
    const preview = store.getScopedBlob("ingress:call_middle", "conv_mid") &&
      JSON.parse(store.getScopedBlob("ingress:call_middle", "conv_mid").metaJson).preview;
    const advanced = app.applyGeminiLocalCuts(
      { conversation_id: "conv_mid", request: { contents: structuredClone(contents) } },
      settings,
      store,
    );
    assert.equal(advanced.payload.request.contents[2].parts[0].functionResponse.response.output, preview);
  } finally {
    store.close();
  }
});

test("Bridge fails open when a stored ingress ID is reused for different bytes", async (t) => {
  const dir = tempDir(t);
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const store = await app.openSpineStore(dir);
  const original = "bridge original\n".repeat(10000);
  const replacement = "bridge replacement with a different tail\n".repeat(10000);
  try {
    const call = { name: "read_file", id: "call_same_id" };
    const messages = [
      { role: "user", parts: [{ text: "Read it." }] },
      { role: "model", parts: [{ functionCall: { ...call, args: { Path: "notes.md" } } }] },
      { role: "user", parts: [{ functionResponse: { ...call, response: { output: original } } }] },
    ];
    const first = app.applyGeminiLocalCuts(
      { conversation_id: "conv_reused_id", request: { contents: structuredClone(messages) } },
      settings,
      store,
    ).payload.request.contents[2].parts[0].functionResponse.response.output;
    assert.match(first, /\[shadow:ingress:call_same_id\]/);
    assert.equal(store.getScopedBlob("ingress:call_same_id", "conv_reused_id").rawText, original);

    const edited = structuredClone(messages);
    edited[2].parts[0].functionResponse.response.output = replacement;
    const second = app.applyGeminiLocalCuts(
      { conversation_id: "conv_reused_id", request: { contents: edited } },
      settings,
      store,
    ).payload.request.contents[2].parts[0].functionResponse.response.output;
    assert.equal(second, replacement, "different bytes must not be replaced by the first immutable preview");
    assert.equal(store.getScopedBlob("ingress:call_same_id", "conv_reused_id").rawText, original);
    assert.equal(store.getSessionState("conv_reused_id").archiveCount, 1);
  } finally {
    store.close();
  }
});

for (const same of [false, true]) {
  test("Bridge cut protects both Hook originals sharing an ID, identical text: " + same, async t => {
    const dir = tempDir(t);
    const conversationId = "hook-cut";
    const toolCall = { id: "x", name: "read_file", args: { Path: "src/file.ts" } };
    const bodies = ["line a\n".repeat(6000), (same ? "line a\n" : "line b\n").repeat(6000)];
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
      engineMode: "local", billingMode: "metered", minTokens: 1000, chunkMinTokens: 600, auto: false, ingressOffload: false,
    }));
    for (const [i, result] of bodies.entries()) {
      hook(dir, { conversationId, toolCall, stepIdx: 2 + 2 * i, result });
    }
    const store = await app.openSpineStore(dir);
    try {
      const cfg = app.loadSettings({ SPINE_SHADOW_DIR: dir });
      const originals = store.listRawToolResults(conversationId, "x");
      assert.deepEqual(originals.map(row => row.refId), ["raw:x", "raw:x#S4"]);
      const contents = [
        { role: "user", parts: [{ text: "hello" }] },
        ...bodies.flatMap(output => [
          { role: "model", parts: [{ functionCall: toolCall }] },
          { role: "user", parts: [{ functionResponse: { id: "x", name: toolCall.name, response: { output } } }] },
        ]),
        { role: "model", parts: [{ text: "done" }] },
        { role: "user", parts: [{ text: "hello" }] },
      ];
      const run = () => app.applyGeminiLocalCuts({ conversation_id: conversationId, contents }, cfg, store);
      const result = run();
      assert.ok(result.newCuts > 0, result.skipReason);
      const refs = store.listCuts(conversationId).flatMap(({ cutId }) => {
        const blob = store.getScopedBlob("cut:" + cutId, conversationId, false);
        return JSON.parse(blob.metaJson).rawRefs;
      });
      const captured = store.listRawToolResults(conversationId, "x");
      assert.deepEqual([...new Set(refs)].sort(), captured.map(row => row.refId).sort());
      assert.ok(refs.includes("raw:x") && refs.includes("raw:x#S4"));
      assert.equal(run().replayedCuts, result.newCuts);
      for (const row of originals) {
        const after = store.getScopedBlob(row.refId, conversationId, false);
        assert.equal(after.metaJson, row.metaJson);
        assert.equal(after.rawText, row.rawText);
      }
    } finally {
      store.close();
    }
  });
}
