import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { spawn } from "node:child_process";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  applyGeminiLocalCuts, executeUpstreamContextTool, hydratePenroRuntime,
  loadSettings, openSpineStore, serializePenroRuntime, startSpineBridge,
} from "../dist/agy-live-compact.mjs";
import { importHost } from "./import-host.mjs";

const { classifyFoldExecution, contextFromMcpMeta, isToolCallSealed, sealOuterCallId } = await importHost("tool-lifecycle");
const bundlePath = path.resolve(import.meta.dirname, "../dist/agy-live-compact.mjs");
const CONTEXT_TOOL = "mcp_agy-live-compact_spine_context";

const user = (text) => ({ role: "user", parts: [{ text }] });
const modelText = (text) => ({ role: "model", parts: [{ text }] });
const modelCalls = (...calls) => ({
  role: "model",
  parts: calls.map(([id, name, args]) => ({ functionCall: { id, name, args: args ?? { Path: id + ".ts" } } })),
});
const toolResponses = (...responses) => ({
  role: "user",
  parts: responses.map(([id, name, response]) => ({
    functionResponse: { id, name, response: typeof response === "string" ? { output: response } : response },
  })),
});
const pair = (id) => [
  modelCalls([id, "execute_bash", { command: "step-" + id }]),
  toolResponses([id, "execute_bash", { output: ("evidence " + id + "\n").repeat(2500) }]),
];

let seq = 0;
async function makeHarness(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-nested-store-"));
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
    mode: "penro", contextWindow: 36000, penroUsableWindow: 30600, minTokens: 2000, stageFold: true, ...overrides,
  }));
  const store = await openSpineStore(dir);
  const settings = loadSettings({
    SPINE_SHADOW_DIR: dir,
    SPINE_MODE: "penro",
    SPINE_CONTEXT_WINDOW: "36000",
    SPINE_PENRO_USABLE_WINDOW: "30600",
    SPINE_MIN_TOKENS: "2000",
  });
  t.after(() => {
    try { store.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 });
  });
  async function fixture(prefix) {
    const id = prefix + "-" + (++seq);
    const base = [
      user("Phase 1"),
      ...pair("f1"), ...pair("f2"), ...pair("f3"),
      modelText("Phase 1 complete."),
      user("Phase 2"),
    ];
    const first = applyGeminiLocalCuts({ conversation_id: id, model: "gemini-2.5-pro", contents: base }, settings, store);
    assert.equal(first.stageFoldNoticeAttached, true, "fixture must obtain a fold grant notice");
    const allGroups = JSON.parse(store.getSessionState(id).surfaceGroupsJson);
    const work = allGroups.filter(g => g.kind === "work");
    assert.ok(work.length >= 2);
    const changes = [{ start_id: work[0].id, end_id: work.at(-1).id, text: "Concise summary of completed phase one." }];
    return { id, base, changes, work, allGroups };
  }
  return { dir, store, settings, fixture };
}

function ptcExec(outerId, subId, extra = {}) {
  return {
    transport: "synthetic",
    callId: subId,
    rootCallId: outerId,
    parentCallId: outerId,
    parentToolName: "run_code",
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Pure lifecycle classifier
// ---------------------------------------------------------------------------

test("fold lifecycle classifier covers direct, parallel, nested, sealed and aborted calls", () => {
  const allowed = (exec, opts) => assert.equal(classifyFoldExecution(exec, opts).allowed, true, JSON.stringify(exec));
  const rejected = (exec, reason, opts) => {
    const verdict = classifyFoldExecution(exec, opts);
    assert.equal(verdict.allowed, false, "expected rejection for " + reason);
    assert.equal(verdict.reason, reason);
  };

  allowed({ transport: "host-tool", callId: "c1" });
  allowed({ transport: "host-tool", callId: "c1", siblingCallIds: ["c1"] });
  allowed({ transport: "mcp-direct", signal: new AbortController().signal });
  rejected({ transport: "host-tool" }, "missing-call-id");
  rejected({ transport: "host-tool", callId: "c1", siblingCallIds: ["sib"] }, "sibling-calls");
  rejected({ transport: "host-tool", callId: "c1" }, "grant-parallel", { parallelGrant: true });

  allowed(ptcExec("outer", "outer:ptc:1", {
    priorDispatches: [{ type: "tool/ptc-dispatch-start", rootCallId: "outer", subCallId: "outer:ptc:1" }],
  }));
  rejected(ptcExec("outer", "outer:ptc:1", { parentToolName: undefined }), "missing-wrapper-name");
  rejected(ptcExec("outer", "outer:ptc:1", { parentToolName: "bash" }), "outer-wrapper-mismatch");
  rejected(ptcExec("outer", "outer:ptc:1", { parentCallId: "outer", rootCallId: undefined, callId: "outer" }), "root-call-id-conflict");
  rejected(ptcExec("outer", "outer:ptc:1", { siblingCallIds: ["outer:ptc:2"] }), "sibling-calls");
  rejected(ptcExec("outer", "outer:ptc:2", {
    priorDispatches: [{ type: "tool/ptc-dispatch-start", rootCallId: "outer", subCallId: "outer:ptc:1" }],
  }), "prior-sibling-dispatch");
  rejected(ptcExec("outer", "outer:ptc:2"), "sealed-outer", { sealedIds: ["outer"] });
  rejected({ transport: "host-tool", callId: "c1", aborted: true }, "aborted");
  const ac = new AbortController();
  ac.abort(Error("stop"));
  rejected({ transport: "host-tool", callId: "c1", signal: ac.signal }, "aborted");
});

test("later programs cannot reopen a sealed outer call in a long session", () => {
  const runtime = { sealedOuterCallIds: [] };
  for (let index = 0; index <= 256; index++) sealOuterCallId(runtime, "outer-" + index);
  assert.equal(isToolCallSealed(runtime, ptcExec("outer-0", "later")), true);
});

test("JSON-RPC _meta parser ignores non-whitelisted fields and untrusted shapes", () => {
  assert.deepEqual(contextFromMcpMeta(undefined), {});
  assert.deepEqual(contextFromMcpMeta("bad"), {});
  assert.deepEqual(contextFromMcpMeta({ progressToken: 123 }), {});
  const parsed = contextFromMcpMeta({
    progressToken: "p1",
    callId: 123,
    "agy-live-compact": {
      callId: " transport-call-1 ",
      rootCallId: "outer-9",
      parentToolName: "run_code",
      siblingCallIds: ["ok", 5, ""],
      extraSecret: "ignored",
    },
  });
  assert.equal(parsed.callId, "transport-call-1");
  assert.equal(parsed.rootCallId, "outer-9");
  assert.equal(parsed.parentToolName, "run_code");
  assert.deepEqual(parsed.siblingCallIds, ["ok"]);
  assert.equal("extraSecret" in parsed, false);
});

// ---------------------------------------------------------------------------
// Direct and nested fold lifecycle through executeUpstreamContextTool
// ---------------------------------------------------------------------------

test("direct solo fold with explicit transport callId commits and binds on its matching solo receipt", async (t) => {
  const { store, settings, fixture } = await makeHarness(t);
  const fx = await fixture("direct-solo");
  const res = await executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes }, store, settings, {
    transport: "host-tool", callId: "foldA", toolName: CONTEXT_TOOL,
  });
  assert.equal(res.isError, undefined, res.text);
  assert.equal(store.getStats(settings).byKind.fold.count, 1);
  const next = applyGeminiLocalCuts({
    conversation_id: fx.id,
    model: "gemini-2.5-pro",
    contents: [
      ...fx.base,
      modelCalls(["foldA", CONTEXT_TOOL, { action: "fold" }]),
      toolResponses(["foldA", CONTEXT_TOOL, { output: res.text }]),
    ],
  }, settings, store);
  assert.equal(next.stageFoldsBound, 1);
  const flat = next.payload.contents.flatMap(m => m.parts);
  assert.ok(flat.some(p => p.functionCall?.id === "foldA"));
  assert.ok(flat.some(p => p.functionResponse?.id === "foldA"));
});

test("parallel fold with transport siblings is rejected at MCP time with zero writes", async (t) => {
  const { store, settings, fixture } = await makeHarness(t);
  for (const siblingCase of [
    { siblingCallIds: ["sib1"] },
    { siblingCallIds: ["fold1", "sib1"] },
  ]) {
    const fx = await fixture("parallel-zero-write");
    const beforeJson = store.getSessionState(fx.id).penroStateJson;
    const res = await executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes }, store, settings, {
      transport: "host-tool", callId: "fold1", ...siblingCase,
    });
    assert.equal(res.isError, true);
    assert.equal(res.text, "Fold must be called alone");
    assert.equal(store.getStats(settings).byKind.fold.count, 0, "no fold archive may be committed for parallel fold");
    assert.equal(store.listUnboundStageFolds(fx.id).length, 0);
    const withParallel = [
      ...fx.base,
      modelCalls(["fold1", CONTEXT_TOOL, { action: "fold", ...fx.changes }], ["sib1", "read_file", { Path: "a.ts" }]),
      toolResponses(["fold1", CONTEXT_TOOL, { error: res.text }], ["sib1", "read_file", { output: "ok" }]),
    ];
    const next = applyGeminiLocalCuts({ conversation_id: fx.id, model: "gemini-2.5-pro", contents: withParallel }, settings, store);
    assert.equal(next.stageFoldsBound, 0);
    assert.equal(next.payload.contents.some(m => m.parts.some(p => p.text?.includes("这是旧内容摘录"))), false);
    assert.ok(beforeJson, "grant remains retryable");
  }
});

test("lifecycle identity in model arguments is never trusted or used to spoof rejections", async (t) => {
  const { store, settings, fixture } = await makeHarness(t);
  const fx = await fixture("untrusted-args");
  const res = await executeUpstreamContextTool("fold", {
    conversationId: fx.id,
    changes: fx.changes,
    // Model-authored fields must be ignored by both directions.
    callId: "spoofed-self",
    rootCallId: "spoofed-root",
    siblingCallIds: ["spoofed-sibling"],
  }, store, settings, { transport: "host-tool", callId: "realSoloFold" });
  assert.equal(res.isError, undefined, res.text);
  assert.equal(store.getStats(settings).byKind.fold.count, 1);
});

test("nested run_code solo fold seals outer program across fold, find and read while other outer calls remain free", async (t) => {
  const { store, settings, fixture } = await makeHarness(t);
  const fx = await fixture("nested-seal");
  const nested1 = ptcExec("outer-1", "outer-1:ptc:1", {
    priorDispatches: [{ type: "tool/ptc-dispatch-start", rootCallId: "outer-1", subCallId: "outer-1:ptc:1" }],
  });
  const folded = await executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes }, store, settings, nested1);
  assert.equal(folded.isError, undefined, folded.text);
  const targets = JSON.parse(folded.text).folded;
  assert.ok(targets.length >= 1);

  // Seal must survive serialization through the store into a freshly hydrated runtime.
  const rehydrated = hydratePenroRuntime(settings, undefined, settings.contextWindow, undefined, store.getSessionState(fx.id).penroStateJson);
  assert.ok(rehydrated.sealedOuterCallIds.includes("outer-1"), "sealed outer ID must be persisted");
  assert.equal(isToolCallSealed(rehydrated, { transport: "host-tool", rootCallId: "outer-1", callId: "anything-else" }), true);

  const nested2 = ptcExec("outer-1", "outer-1:ptc:2");
  const laterFold = await executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes }, store, settings, nested2);
  assert.equal(laterFold.isError, true);
  assert.equal(laterFold.text, "Fold must be called alone");
  const laterReplace = await executeUpstreamContextTool("replace", { conversationId: fx.id, changes: fx.changes }, store, settings, nested2);
  assert.equal(laterReplace.isError, true);
  const laterFind = await executeUpstreamContextTool("find", { conversationId: fx.id, queries: ["evidence"] }, store, settings, nested2);
  assert.deepEqual(laterFind, { isError: true, text: "Fold must be called alone" });
  const laterRead = await executeUpstreamContextTool("read", { conversationId: fx.id, target: targets[0] }, store, settings, nested2);
  assert.deepEqual(laterRead, { isError: true, text: "Fold must be called alone" });
  assert.equal(store.getStats(settings).byKind.fold.count, 1, "sealed later fold/replace must not write archives");

  // Host pre-execute guard predicate for unrelated side-effecting tools in the same outer program.
  let writes = 0;
  const guardedMutate = (execCtx) => {
    if (isToolCallSealed(rehydrated, execCtx)) return false;
    writes++;
    return true;
  };
  assert.equal(guardedMutate(ptcExec("outer-1", "outer-1:ptc:3")), false);
  assert.equal(writes, 0, "sealed outer program must not perform later side effects");

  // An unrelated outer call is unaffected and can still read/find.
  const otherOuter = ptcExec("outer-other", "outer-other:ptc:1");
  const allowedRead = await executeUpstreamContextTool("read", { conversationId: fx.id, target: targets[0] }, store, settings, otherOuter);
  assert.equal(allowedRead.isError, undefined, allowedRead.text);
  assert.equal(isToolCallSealed(rehydrated, otherOuter), false);
});

test("nested fold rejects missing wrapper identity and never fabricates run_code", async (t) => {
  const { store, settings, fixture } = await makeHarness(t);
  const fx = await fixture("nested-strict");
  for (const badExec of [
    { transport: "host-tool", callId: "sub1", rootCallId: "outerX" }, // missing parentToolName
    { transport: "host-tool", callId: "sub1", rootCallId: "outerX", parentToolName: "shell" },
    { transport: "host-tool", rootCallId: "outerX", parentToolName: "run_code" }, // missing inner callId
  ]) {
    const res = await executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes }, store, settings, badExec);
    assert.equal(res.isError, true);
    assert.equal(res.text, "Fold must be called alone");
  }
  assert.equal(store.getStats(settings).byKind.fold.count, 0);
});

test("find-before-fold in the same run_code program rejects the later fold and commits no prune", async (t) => {
  const { store, settings, fixture } = await makeHarness(t);
  const fx = await fixture("find-before-fold");
  const found = await executeUpstreamContextTool("find", { conversationId: fx.id, queries: ["evidence"] },
    store, settings, ptcExec("outer-fb", "outer-fb:ptc:1"));
  assert.equal(found.isError, undefined, found.text);

  const folded = await executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes },
    store, settings, ptcExec("outer-fb", "outer-fb:ptc:2", {
      priorDispatches: [{ type: "tool/ptc-dispatch", rootCallId: "outer-fb", subCallId: "outer-fb:ptc:1" }],
    }));
  assert.equal(folded.isError, true);
  assert.equal(folded.text, "Fold must be called alone");
  assert.equal(store.getStats(settings).byKind.fold.count, 0);
});

test("aborted execution signal rejects fold/find before side effects and direct signal check works for read", async (t) => {
  const { store, settings, fixture } = await makeHarness(t);
  const fx = await fixture("abort-case");
  const ac = new AbortController();
  ac.abort(Error("user cancelled"));
  for (const action of ["fold", "find", "read"]) {
    const args = action === "fold"
      ? { conversationId: fx.id, changes: fx.changes }
      : action === "find"
        ? { conversationId: fx.id, queries: ["evidence"] }
        : { conversationId: fx.id, target: "ingress:missing" };
    const res = await executeUpstreamContextTool(action, args, store, settings, {
      transport: "mcp-direct", callId: "aborted-call", signal: ac.signal,
    });
    assert.equal(res.isError, true, action);
    assert.ok(res.text.length > 0, action + " must return an error message");
  }
  assert.equal(store.getStats(settings).byKind.fold.count, 0);
});

test("invalid reverse MCP lookups mark their route after cancellation checks and before validation", async t => {
  const { store, settings, fixture } = await makeHarness(t);
  for (const [action, invalid] of [
    ["read", { target: null, ref: "fold:index" }],
    ["find", { queries: "evidence", query: "evidence" }],
  ]) {
    const { id } = await fixture("reverse-" + action);
    const before = store.getSessionState(id).penroStateJson;
    const call = exec => executeUpstreamContextTool(action, { conversationId: id, ...invalid }, store, settings, exec);
    const exec = { transport: "mcp-direct", callId: "agy-mcp-" + action };
    assert.equal((await call({ ...exec, signal: AbortSignal.abort(Error("cancelled")) })).text, "cancelled");
    assert.equal(store.getSessionState(id).penroStateJson, before);
    const result = await call(exec);
    assert.equal(result.isError, true);
    const state = JSON.parse(store.getSessionState(id).penroStateJson);
    assert.equal(state.grant, null);
    assert.equal(state.state.bridgeRoutes.length, 1);
  }
});

test("hook-only fold and replace respect cancellation, solo calls and nested seals", async t => {
  const { store, settings } = await makeHarness(t);
  const conversationId = "hook-only-lifecycle";
  const args = { conversationId, summary: "Archive the completed step." };
  const nested = ptcExec("outer", "outer:1");
  const cancelled = await executeUpstreamContextTool("replace", args, store, settings, {
    ...nested, signal: AbortSignal.abort(Error("cancelled")),
  });
  assert.deepEqual(cancelled, { isError: true, text: "cancelled" });
  const bundled = await executeUpstreamContextTool("fold", args, store, settings, {
    ...nested, siblingCallIds: ["outer:2"],
  });
  assert.equal(bundled.text, "Fold must be called alone");
  assert.equal(store.getStats(settings).byKind.fold.count, 0);
  const folded = await executeUpstreamContextTool("replace", args, store, settings, nested);
  assert.equal(folded.isError, undefined, folded.text);
  for (const action of ["read", "find", "fold", "replace"]) {
    const result = await executeUpstreamContextTool(action, args, store, settings, ptcExec("outer", "outer:2"));
    assert.equal(result.text, "Fold must be called alone");
  }
  assert.equal(store.getStats(settings).byKind.fold.count, 1);
});

test("grant.parallel from Bridge observation rejects explicit-exec fold before writes", async (t) => {
  const { store, settings, fixture } = await makeHarness(t);
  const fx = await fixture("grant-parallel-exec");
  const sess = store.getSessionState(fx.id);
  const runtime = hydratePenroRuntime(settings, undefined, settings.contextWindow, undefined, sess.penroStateJson);
  assert.ok(runtime.grant);
  runtime.grant.parallel = true;
  const beforeJson = sess.penroStateJson;
  sess.penroStateJson = JSON.stringify({ ...JSON.parse(beforeJson), grant: runtime.grant });
  store.upsertSessionState(sess);

  const res = await executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes },
    store, settings, { transport: "host-tool", callId: "explicitSoloOnly" });
  assert.equal(res.isError, true);
  assert.equal(res.text, "Fold must be called alone");
  assert.equal(store.getStats(settings).byKind.fold.count, 0);
  assert.equal(store.listUnboundStageFolds(fx.id).length, 0);
});

test("a real fold provider switch revokes the direct projection grant even if the billing provider matches", async t => {
  const { store, settings, fixture } = await makeHarness(t);
  const fx = await fixture("provider-switch");
  const raw = store.getSessionState(fx.id).penroStateJson;
  const issued = JSON.parse(raw);
  assert.equal(issued.route.provider, "gemini");
  assert.equal(issued.state.provider, "antigravity");
  assert.ok(issued.grant);
  const next = hydratePenroRuntime(settings, issued.model, issued.contextWindow, undefined, raw, "wire", {
    provider: "gemini", codeAssist: false, foldProvider: "gemini",
  });
  assert.equal(next.grant, null);
  assert.equal(next.deferredGrant, undefined);
});

test("Bridge SSE multi-call generation sets grant.parallel and rejects fold with zero writes", async (t) => {
  const { dir, store, settings, fixture } = await makeHarness(t, { billingMode: "metered" });
  const fx = await fixture("bridge-sse-par");
  const priorDir = process.env.SPINE_SHADOW_DIR;
  process.env.SPINE_SHADOW_DIR = dir;
  const calls = modelCalls(
    ["foldSse", CONTEXT_TOOL, { action: "fold", changes: fx.changes }],
    ["sibSse", "run_command", { CommandLine: "pwd" }]
  );
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const part of calls.parts) {
      res.write("data: " + JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [part] } }] } }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const bridge = await startSpineBridge({
    host: "127.0.0.1", port: 0, codeAssistUpstream: "http://127.0.0.1:" + upstream.address().port,
  });
  try {
    const response = await fetch("http://127.0.0.1:" + bridge.address().port + "/v1internal:streamGenerateContent", {
      method: "POST",
      body: JSON.stringify({ conversation_id: fx.id, model: "gemini-2.5-pro", request: { contents: fx.base } }),
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /sibSse/);
  } finally {
    await bridge.closeAll();
    await new Promise(resolve => upstream.close(resolve));
    if (priorDir === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = priorDir;
  }
  assert.equal(JSON.parse(store.getSessionState(fx.id).penroStateJson).grant?.parallel, true);
  const folded = await executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes },
    store, settings, { transport: "host-tool", callId: "foldSse" });
  assert.equal(folded.isError, true);
  assert.equal(folded.text, "Fold must be called alone");
  assert.equal(store.getStats(settings).byKind.fold.count, 0);
  assert.equal(store.listUnboundStageFolds(fx.id).length, 0);
});

test("incomplete prior parallel tool group blocks fold even when siblings are already answered partially", async (t) => {
  const { store, settings, fixture } = await makeHarness(t);
  const fx = await fixture("incomplete-prior-group");
  const baseWork = fx.work[0];
  const tailIdx = Math.max(...fx.allGroups.map(g => g.endIdx)) + 2;
  const incomplete = {
    ...baseWork,
    id: "r-incomplete",
    complete: false,
    tool: true,
    toolCallCount: 2,
    startIdx: tailIdx,
    endIdx: tailIdx + 1,
    messages: [
      { role: "assistant", text: "", calls: [
        { id: "p1", name: "read_file", arguments: "{}" },
        { id: "p2", name: "read_file", arguments: "{}" },
      ] },
      { role: "tool", toolCallId: "p1", text: "first result only" },
    ],
  };
  const sess = store.getSessionState(fx.id);
  sess.surfaceGroupsJson = JSON.stringify([...fx.allGroups, incomplete]);
  store.upsertSessionState(sess);

  const res = await executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes },
    store, settings, { transport: "host-tool", callId: "lateFold" });
  assert.equal(res.isError, true);
  assert.equal(res.text, "Fold must be called alone");
  assert.equal(store.getStats(settings).byKind.fold.count, 0);
});

test("cancelled fold receipt never rewrites the Gemini surface or splits the call pair", async (t) => {
  const { store, settings, fixture } = await makeHarness(t);
  const fx = await fixture("cancelled-receipt");
  const folded = await executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes },
    store, settings, { transport: "host-tool", callId: "foldCancel" });
  assert.equal(folded.isError, undefined, folded.text);

  const next = applyGeminiLocalCuts({
    conversation_id: fx.id,
    model: "gemini-2.5-pro",
    contents: [
      ...fx.base,
      modelCalls(["foldCancel", CONTEXT_TOOL, { action: "fold" }]),
      toolResponses(["foldCancel", CONTEXT_TOOL, { error: "Cancelled by user", isError: true }]),
    ],
  }, settings, store);
  assert.equal(next.stageFoldsBound, 0);
  assert.equal(next.payload.contents.some(m => m.parts.some(p => p.text?.includes("这是旧内容摘录"))), false);
  assert.ok(next.payload.contents.flatMap(m => m.parts).some(p => p.functionResponse?.id === "foldCancel"));
  assert.equal(store.listUnboundStageFolds(fx.id).length, 0);
  assert.equal(store.listCuts(fx.id).length, 0);
});

test("a failed host reply quoting the fold target cannot commit a checkpoint", async t => {
  const { store, settings, fixture } = await makeHarness(t);
  const fx = await fixture("cancelled-quoted");
  const folded = await executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes }, store, settings);
  assert.equal(folded.isError, undefined, folded.text);
  const contents = [
    ...fx.base,
    modelCalls(["cancel", CONTEXT_TOOL, { action: "fold" }]),
    toolResponses(["cancel", CONTEXT_TOOL, { isError: true, error: "Cancelled " + folded.text }]),
  ];
  const next = applyGeminiLocalCuts({ conversation_id: fx.id, contents }, settings, store);
  assert.equal(next.stageFoldsBound, 0);
  assert.equal(store.listUnboundStageFolds(fx.id).length, 0);
  assert.equal(store.listCuts(fx.id).length, 0);
});

test("rootCallId/parentCallId contradictions reject, and parentCallId-only resolves and seals canonical outer ID", async (t) => {
  const { store, settings, fixture } = await makeHarness(t);
  const conflicts = [
    { transport: "host-tool", callId: "sub1", rootCallId: "outerA", parentCallId: "outerB", parentToolName: "run_code" },
    { transport: "host-tool", callId: "self", parentCallId: "self", parentToolName: "run_code" },
  ];
  for (const bad of conflicts) {
    assert.equal(classifyFoldExecution(bad).reason, "root-call-id-conflict");
    const fx = await fixture("id-conflict");
    const res = await executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes }, store, settings, bad);
    assert.equal(res.isError, true);
    assert.equal(res.text, "Fold must be called alone");
    const readRes = await executeUpstreamContextTool("read", { conversationId: fx.id, target: "ingress:none" }, store, settings, bad);
    assert.equal(readRes.isError, true);
  }
  assert.equal(store.getStats(settings).byKind.fold.count, 0);

  // No rootCallId: immediate parentCallId is the canonical outer ID everywhere.
  const fx = await fixture("parent-only-outer");
  const first = await executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes },
    store, settings, { transport: "synthetic", callId: "po:1", parentCallId: "outer-parent-only", parentToolName: "run_code" });
  assert.equal(first.isError, undefined, first.text);
  const hydrated = hydratePenroRuntime(settings, undefined, settings.contextWindow, undefined, store.getSessionState(fx.id).penroStateJson);
  assert.ok(hydrated.sealedOuterCallIds.includes("outer-parent-only"));
  assert.equal(hydrated.sealedOuterCallIds.includes("po:1"), false, "inner sub-call ID must not be sealed as outer ID");

  const laterFind = await executeUpstreamContextTool("find", { conversationId: fx.id, queries: ["evidence"] },
    store, settings, { transport: "synthetic", callId: "po:2", parentCallId: "outer-parent-only", parentToolName: "run_code" });
  assert.deepEqual(laterFind, { isError: true, text: "Fold must be called alone" });
});

test("abort during fold await commits zero archives, consumes no grant and seals nothing; retry then succeeds", async (t) => {
  const { store, settings, fixture } = await makeHarness(t);
  const fx = await fixture("abort-at-commit");
  const beforeJson = store.getSessionState(fx.id).penroStateJson;
  const beforeArchives = store.getSessionState(fx.id).archiveCount;
  const ac = new AbortController();

  // executeFold yields at upstream commit()'s session flush; abort lands before resume.
  const pending = executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes },
    store, settings, ptcExec("race-outer", "race-outer:1", { signal: ac.signal }));
  ac.abort(Error("cancelled while awaiting fold commit"));
  const res = await pending;
  assert.equal(res.isError, true);
  assert.equal(store.getSessionState(fx.id).penroStateJson, beforeJson, "aborted fold must not rewrite persisted session state");
  assert.equal(store.getSessionState(fx.id).archiveCount, beforeArchives);
  assert.equal(store.getStats(settings).byKind.fold.count, 0);
  assert.equal(store.listUnboundStageFolds(fx.id).length, 0);
  const hydrated = hydratePenroRuntime(settings, undefined, settings.contextWindow, undefined, beforeJson);
  assert.equal(hydrated.sealedOuterCallIds.includes("race-outer"), false);

  const retry = await executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes },
    store, settings, ptcExec("retry-outer", "retry-outer:1"));
  assert.equal(retry.isError, undefined, retry.text);
});

test("overlapping concurrent folds on one conversation both reject with zero writes, release lock, and do not block other conversations", async (t) => {
  const { store, settings, fixture } = await makeHarness(t);
  const fx = await fixture("concurrent-folds");
  const [r1, r2] = await Promise.all([
    executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes },
      store, settings, { transport: "host-tool", callId: "concA" }),
    executeUpstreamContextTool("fold", { conversationId: fx.id, changes: fx.changes },
      store, settings, { transport: "host-tool", callId: "concB" }),
  ]);
  assert.deepEqual([r1.isError, r2.isError], [true, true]);
  assert.deepEqual([r1.text, r2.text], ["Fold must be called alone", "Fold must be called alone"]);
  assert.equal(store.getStats(settings).byKind.fold.count, 0);
  assert.equal(store.listUnboundStageFolds(fx.id).length, 0);
  const grantAfter = hydratePenroRuntime(settings, undefined, settings.contextWindow, undefined, store.getSessionState(fx.id).penroStateJson).grant;
  assert.ok(grantAfter, "concurrent fold rejection must not consume the grant");

  // In-flight marker was cleaned up: an independent conversation pair folds concurrently.
  const [fxB, fxC] = [await fixture("parallel-conv-b"), await fixture("parallel-conv-c")];
  const [okB, okC] = await Promise.all([
    executeUpstreamContextTool("fold", { conversationId: fxB.id, changes: fxB.changes }, store, settings),
    executeUpstreamContextTool("fold", { conversationId: fxC.id, changes: fxC.changes }, store, settings),
  ]);
  assert.equal(okB.isError, undefined, okB.text);
  assert.equal(okC.isError, undefined, okC.text);
});

test("find returns readable raw targets and preserves long-line selectors across repeated IDs", async t => {
  const { store, settings, fixture } = await makeHarness(t);
  const { id, allGroups } = await fixture("find-raw");
  const call = async (action, args) => {
    const result = await executeUpstreamContextTool(action, { conversationId: id, ...args }, store, settings);
    assert.equal(result.isError, undefined, result.text);
    return JSON.parse(result.text);
  };
  const save = (refId, rawText) => {
    const kind = refId.startsWith("raw:") ? "cut" : "ingress";
    assert.ok(store.saveBlob({ conversationId: id, refId, rawText, kind, toolName: "execute_bash" }).ok);
  };
  const marker = "raw-original-needle";
  const raw = "\n" + "x".repeat(500) + marker;
  const messages = allGroups.flatMap(group => group.messages);
  const tools = messages.filter(message => message.role === "tool");
  tools[0].toolCallId = "same";
  tools[1].toolCallId = "same";
  tools[1].text = raw;
  tools[2].toolCallId = "changed";
  const project = () => store.upsertSessionState({
    ...store.getSessionState(id), surfaceGroupsJson: JSON.stringify(allGroups),
  });
  project();
  for (const name of ["same", "changed", "hidden", "shadowed"]) save("raw:" + name, raw);
  save("ingress:shadowed", "different archived content");
  save("ingress:public", raw);
  const search = async () => (await call("find", { queries: [marker] })).archiveMatches;
  const before = store.getSessionState(id).recallCount;
  const hits = await search();
  assert.equal(store.getSessionState(id).recallCount, before);
  const repeated = "same#S" + (messages.indexOf(tools[1]) + 1);
  assert.deepEqual(hits.map(hit => hit.refId).sort(), ["hidden", "ingress:public", repeated]);
  for (const hit of hits) {
    assert.equal(hit.line, 2);
    assert.ok(hit.column > 0);
    const page = await call("read", { target: hit.refId + "#L" + hit.line, column: hit.column });
    assert.ok(page.lines[0].text.includes(marker));
  }
  const inFlight = search();
  tools[1].text = raw + " changed while finding";
  project();
  assert.equal((await inFlight).some(hit => hit.refId === repeated), false);
  tools[1].text = raw;
  tools[0].toolCallId = "other";
  project();
  assert.ok((await search()).some(hit => hit.refId === "same"));
  tools[1].text = raw + " changed tail";
  project();
  assert.equal((await search()).some(hit => hit.refId === "same"), false);
  assert.ok(store.findMatches([marker], id).some(hit => hit.refId === "raw:same"));
});

test("Bridge replay preserves readable repeated results after projection removal", async t => {
  const { store, settings } = await makeHarness(t);
  const conversationId = "bridge-repeated-raw";
  const active = { ...settings, localCut: true, stageFold: false, ingressOffload: false };
  const contents = [user("go")];
  for (const output of ["first", "second"]) {
    contents.push(modelCalls(["x", "execute_bash", { command: "pwd" }]),
      toolResponses(["x", "execute_bash", { output: "needle\n" + output }]));
  }
  const send = () => applyGeminiLocalCuts({
    conversation_id: conversationId, model: "gemini-2.5-pro", contents,
  }, active, store);
  send();
  send();
  const read = target => executeUpstreamContextTool("read", { conversationId, target }, store, active);
  for (const projected of [true, false]) {
    if (!projected) store.upsertSessionState({ ...store.getSessionState(conversationId), surfaceGroupsJson: "" });
    assert.match((await read("x")).text, /x#S3, x#S5$/);
    const found = await executeUpstreamContextTool("find", { conversationId, queries: ["needle"] }, store, active);
    assert.deepEqual(JSON.parse(found.text).archiveMatches.map(hit => hit.refId).sort(), ["x#S3", "x#S5"]);
    assert.equal(JSON.parse((await read("x#S3#L2")).text).lines[0].text, "first");
    assert.equal(JSON.parse((await read("x#S5#L2")).text).lines[0].text, "second");
    for (const target of ["x#S2", "x#S4", "raw:x#B5", "x#B5"]) assert.equal((await read(target)).isError, true);
  }
  // Identical numbers from a Hook step and a Bridge message cannot select a unique event.
  assert.ok(store.saveBlob({
    conversationId, refId: "raw:x#S5", kind: "cut", toolName: "execute_bash", rawText: "needle\nsecond",
    meta: { rawToolResult: true, stepIdx: 5 },
  }).ok);
  assert.equal((await read("x#S5")).isError, true);
  assert.match((await read("x")).text, /x#S3$/);
});

test("find uses stored Hook steps for unprojected raw results, including zero and ambiguous steps", async t => {
  const { store, settings } = await makeHarness(t);
  const conversationId = "unprojected-search";
  const call = async (action, args) => {
    const result = await executeUpstreamContextTool(action, { conversationId, ...args }, store, settings);
    assert.equal(result.isError, undefined, result.text);
    return JSON.parse(result.text);
  };
  for (const [id, stepIdx] of [["repeat", 9], ["ambiguous", 0]]) {
    assert.ok(store.saveBlob({
      conversationId, refId: "raw:" + id, kind: "cut", toolName: "bash",
      rawText: "first\nraw line", meta: { rawToolResult: true, stepIdx: 0 },
    }).ok);
    assert.ok(store.saveBlob({
      conversationId, refId: "ingress:" + id, kind: "ingress", toolName: "bash",
      rawText: "second\ningress line", meta: { stepIdx, resultFrom: stepIdx, preview: "preview" },
    }).ok);
  }
  const raw = await call("find", { queries: ["raw line"] });
  assert.deepEqual(raw.archiveMatches.map(hit => hit.refId), ["repeat#S0"]);
  const [hit] = raw.archiveMatches;
  const page = await call("read", { target: hit.refId + "#L" + hit.line });
  assert.deepEqual(page.lines, [{ line: 2, text: "raw line" }]);
  const ingress = await call("find", { queries: ["ingress line"] });
  assert.deepEqual(ingress.archiveMatches.map(item => item.refId).sort(), ["ingress:ambiguous", "ingress:repeat"]);
});

test("find returns only inherited raw results readable under the child session", async t => {
  const { store, settings } = await makeHarness(t);
  const parentId = "search-parent";
  const childId = "search-child";
  const refId = "raw:inherited";
  assert.ok(store.saveBlob({
    conversationId: parentId, refId, kind: "cut", toolName: "bash",
    rawText: "parent\npre-fork-needle", meta: { rawToolResult: true, stepIdx: 0 },
  }).ok);
  const blob = store.getScopedBlob(refId, parentId, false);
  const metaSha256 = createHash("sha256").update(blob.metaJson).digest("hex");
  assert.ok(store.saveForkLineage(childId, {
    parentId, boundary: 2, grants: [{ ownerId: parentId, refId, sha256: blob.sha256, metaSha256, step: 0 }],
  }));
  const find = async () => {
    const result = await executeUpstreamContextTool("find", {
      conversationId: childId, queries: ["pre-fork-needle"],
    }, store, settings);
    assert.equal(result.isError, undefined, result.text);
    return JSON.parse(result.text).archiveMatches ?? [];
  };
  // A local ID with no unique selector fills the storage hit limit. Those
  // unreadable lines must not displace the child's readable inherited hit.
  assert.ok(store.saveBlob({
    conversationId: childId, refId: "raw:ambiguous", kind: "cut", toolName: "bash",
    rawText: "pre-fork-needle\n".repeat(20), meta: { rawToolResult: true },
  }).ok);
  assert.ok(store.saveBlob({
    conversationId: childId, refId: "ingress:ambiguous", kind: "ingress", toolName: "bash", rawText: "other",
  }).ok);
  assert.equal(store.findMatches(["pre-fork-needle"], childId).length, 20);
  const [hit] = await find();
  assert.match(hit.refId, /^inherited(?:#S0)?$/);
  const read = await executeUpstreamContextTool("read", {
    conversationId: childId, target: hit.refId, offset: hit.line,
  }, store, settings);
  assert.equal(read.isError, undefined, read.text);
  assert.deepEqual(JSON.parse(read.text).lines, [{ line: 2, text: "pre-fork-needle" }]);
  assert.ok(store.saveBlob({
    conversationId: childId, refId: "ingress:inherited", kind: "ingress", toolName: "bash", rawText: "local result",
  }).ok);
  assert.deepEqual(await find(), []);
});

test("find continues past full pages of unreadable local candidates", async t => {
  const { store, settings } = await makeHarness(t);
  const conversationId = "local-search-pages";
  const rows = [{ refId: "raw:visible", rawText: "needle readable original", kind: "cut" }];
  for (let index = 0; index < 42; index++) {
    rows.push(
      { refId: "raw:stale" + index, rawText: "needle", kind: "cut" },
      { refId: "ingress:stale" + index, rawText: "unrelated", kind: "ingress" },
    );
  }
  assert.ok(store.saveBlobsAtomic(rows.map(row => ({
    ...row, conversationId, toolName: "bash", meta: { rawToolResult: row.kind === "cut", stepIdx: 0 },
  }))).ok);
  const found = await executeUpstreamContextTool("find", { conversationId, queries: ["needle"] }, store, settings);
  assert.deepEqual(JSON.parse(found.text).archiveMatches.map(hit => hit.refId), ["visible"]);
});

test("unprojected parent and child results use distinct authorized Hook steps in read and find", async t => {
  const { store, settings } = await makeHarness(t);
  const parentId = "fork-origin";
  const conversationId = "fork-current";
  const save = (owner, refId, rawText, stepIdx) => {
    assert.ok(store.saveBlob({
      conversationId: owner, refId, kind: "cut", toolName: "bash", rawText,
      meta: { rawToolResult: true, stepIdx },
    }).ok);
  };
  const grants = [];
  for (const [id, step] of [["ambiguous", 1], ["forktool", 4]]) {
    const refId = "raw:" + id;
    save(parentId, refId, id === "ambiguous" ? "needle\n".repeat(20) : "parent\nneedle original", step);
    const blob = store.getScopedBlob(refId, parentId, false);
    const metaSha256 = createHash("sha256").update(blob.metaJson).digest("hex");
    grants.push({ ownerId: parentId, refId, sha256: blob.sha256, metaSha256, step });
  }
  assert.ok(store.saveForkLineage(conversationId, { parentId, boundary: 6, grants }));
  save(conversationId, "raw:forktool", "child\nneedle new", 7);
  save(conversationId, "raw:forktool#S10", "parent\nneedle original", 10);
  // This row claims a pre-fork step and cannot disambiguate either owner.
  save(conversationId, "raw:ambiguous", "needle\n".repeat(20), 2);
  const read = target => executeUpstreamContextTool("read", { conversationId, target }, store, settings);
  assert.match((await read("forktool")).text, /forktool#S4, forktool#S7, forktool#S10/);
  for (const target of ["forktool#S5", "forktool#S6", "ambiguous#S1", "ambiguous#S2"]) {
    assert.equal((await read(target)).isError, true, target);
  }
  const found = await executeUpstreamContextTool("find", { conversationId, queries: ["needle"] }, store, settings);
  const hits = JSON.parse(found.text).archiveMatches;
  assert.deepEqual(hits.map(hit => hit.refId).sort(), ["forktool#S10", "forktool#S4", "forktool#S7"]);
  assert.equal(hits.at(-1).refId, "forktool#S4", "local hits retain priority");
  for (const hit of hits) {
    const result = await read(hit.refId + "#L" + hit.line);
    assert.equal(JSON.parse(result.text).lines[0].text, hit.refId === "forktool#S7" ? "needle new" : "needle original");
  }
});

test("forked Bridge read and find retain verified parent positions independently of Hook steps", async t => {
  const { store, settings } = await makeHarness(t);
  const parentId = "fork-bridge-parent";
  const conversationId = "fork-bridge-child";
  const refId = "raw:x";
  assert.ok(store.saveBlob({
    conversationId: parentId, refId, kind: "cut", toolName: "execute_bash",
    rawText: "needle parent", meta: { rawToolResult: true, stepIdx: 1 },
  }).ok);
  const original = store.getScopedBlob(refId, parentId, false);
  const metaSha256 = createHash("sha256").update(original.metaJson).digest("hex");
  const grant = { ownerId: parentId, refId, sha256: original.sha256, metaSha256, step: 1 };
  const lineage = { parentId, boundary: 4, grants: [grant] };
  assert.ok(store.saveForkLineage(conversationId, lineage));
  const active = { ...settings, stageFold: false, localCut: true, ingressOffload: false };
  const run = output => [
    modelCalls(["x", "execute_bash", { command: "pwd" }]), toolResponses(["x", "execute_bash", { output }]),
  ];
  const call = (id, action, args) => executeUpstreamContextTool(action, { conversationId: id, ...args }, store, active);
  for (const contents of [
    [user("go"), ...run("needle parent"), user("child"), ...run("needle child")],
    [user("new request")],
  ]) {
    applyGeminiLocalCuts({ conversation_id: conversationId, model: "gemini-2.5-pro", contents }, active, store);
    const read = target => call(conversationId, "read", { target });
    assert.match((await read("x")).text, /x#S3, x#S6$/);
    assert.equal((await read("x#S1")).isError, true);
    assert.equal(JSON.parse((await read("x#S3")).text).lines[0].text, "needle parent");
    assert.equal(JSON.parse((await read("x#S6")).text).lines[0].text, "needle child");
    const found = await call(conversationId, "find", { queries: ["needle"] });
    assert.deepEqual(JSON.parse(found.text).archiveMatches.map(hit => hit.refId), ["x#S6", "x#S3"]);
  }
  const largeChild = "fork-bridge-preview";
  assert.ok(store.saveForkLineage(largeChild, lineage));
  const childText = "needle large child\n" + "large body\n".repeat(20000);
  for (const contents of [
    [user("go"), ...run("needle parent"), user("child"), ...run(childText)],
    [user("new request")],
  ]) {
    applyGeminiLocalCuts({ conversation_id: largeChild, model: "gemini-2.5-pro", contents },
      { ...active, ingressOffload: true, auto: false }, store);
    assert.equal(store.getScopedBlob("ingress:x", largeChild, false)?.rawText, childText);
    const read = target => call(largeChild, "read", { target, limit: 1 });
    assert.match((await read("x")).text, /x#S3, x#S6$/);
    assert.equal((await read("x#S1")).isError, true);
    assert.equal(JSON.parse((await read("x#S3")).text).lines[0].text, "needle parent");
    assert.equal(JSON.parse((await read("x#S6")).text).lines[0].text, "needle large child");
    const found = await call(largeChild, "find", { queries: ["needle"] });
    assert.deepEqual(JSON.parse(found.text).archiveMatches.map(hit => hit.refId), ["ingress:x", "x#S3"]);
  }
  for (const [id, inheritedResult] of [
    ["missing-link", undefined],
    ["wrong-boundary", { ...grant, boundary: 8, resultSeq: 3 }],
    ["wrong-digest", { ...grant, boundary: 4, resultSeq: 3, metaSha256: "0".repeat(64) }],
  ]) {
    assert.ok(store.saveForkLineage(id, lineage));
    assert.ok(store.saveBlob({
      conversationId: id, refId: "raw:x#B6", kind: "cut", toolName: "execute_bash", rawText: "needle child",
      meta: { rawToolResult: true, source: "bridge", resultSeq: 6, resultFrom: 5, resultOrdinal: 1, inheritedResult },
    }).ok);
    for (const target of ["x#S1", "x#S3", "x#S6"]) assert.equal((await call(id, "read", { target })).isError, true);
    assert.equal(JSON.parse((await call(id, "find", { queries: ["needle"] })).text).archiveMatches, undefined);
    const previewOwner = id + "-preview";
    assert.ok(store.saveForkLineage(previewOwner, lineage));
    assert.ok(store.saveBlob({
      conversationId: previewOwner, refId: "ingress:x", kind: "ingress", toolName: "execute_bash", rawText: "needle child",
      meta: { source: "bridge", resultSeq: 6, resultFrom: 5, resultOrdinal: 1, inheritedResult,
        preview: "card", previewSha256: createHash("sha256").update("card").digest("hex") },
    }).ok);
    for (const target of ["x#S1", "x#S3", "x#S6"]) {
      assert.equal((await call(previewOwner, "read", { target })).isError, true);
    }
  }
});

test("pressure ingress coalesces with only its verified Hook original and preserves both selectors", async t => {
  const { store, settings } = await makeHarness(t);
  const conversationId = "pressure-bridge";
  const rawCallBinding = "a".repeat(64);
  const read = target => executeUpstreamContextTool("read", { conversationId, target }, store, settings);
  for (const [id, extra] of [
    ["linked", {}], ["different-call", { rawCallBinding: "b".repeat(64) }],
    ["wrong-step", { hookStepIdx: 2 }], ["ordinary", { reason: "large-hard-cap" }],
  ]) {
    const base = { conversationId, toolName: "run_code", rawText: "same" };
    assert.ok(store.saveBlob({ ...base, refId: "raw:" + id, kind: "cut",
      meta: { rawToolResult: true, stepIdx: 0, rawCallBinding },
    }).ok);
    assert.ok(store.saveBlob({ ...base, refId: "ingress:" + id, kind: "ingress",
      meta: { source: "bridge", resultFrom: 2, resultSeq: 3, resultOrdinal: 0, reason: "append-only-pressure",
        hookStepIdx: 0, rawCallBinding, ...extra },
    }).ok);
    if (id !== "linked") assert.match((await read(id)).text, /Ambiguous tool call ID/);
  }
  for (const target of ["linked", "linked#S0", "linked#S3"]) {
    assert.equal(JSON.parse((await read(target)).text).lines[0].text, "same");
  }
});

test("find cancellation during execution preserves the reason and skips retry bookkeeping", async t => {
  const { store, settings, fixture } = await makeHarness(t);
  const { id } = await fixture("cancel-find");
  const before = store.getSessionState(id).penroStateJson;
  const abort = new AbortController();
  const pending = executeUpstreamContextTool("find", { conversationId: id, queries: ["evidence"] }, store, settings, {
    transport: "host-tool", callId: "find", signal: abort.signal,
  });
  abort.abort(Error("cancelled during search"));
  assert.deepEqual(await pending, { isError: true, text: "cancelled during search" });
  assert.equal(store.getSessionState(id).penroStateJson, before);
});

test("find retry bookkeeping after await never clobbers a state commit made while find was in flight", async (t) => {
  const { store, settings, fixture } = await makeHarness(t);

  // Non-vacuity control: an undisturbed find actually writes retryStepFp into grant.
  const controlFx = await fixture("find-control");
  const control = await executeUpstreamContextTool("find", { conversationId: controlFx.id, queries: ["evidence"] },
    store, settings, { transport: "host-tool", callId: "findControl" });
  assert.equal(control.isError, undefined, control.text);
  const ctlPenro = hydratePenroRuntime(settings, undefined, settings.contextWindow, undefined, store.getSessionState(controlFx.id).penroStateJson);
  assert.ok(ctlPenro.grant?.retryStepFp, "control must exercise the retryStepFp persistence branch");

  const fx = await fixture("find-concurrent-commit");
  const beforePenro = hydratePenroRuntime(settings, undefined, settings.contextWindow, undefined, store.getSessionState(fx.id).penroStateJson);
  beforePenro.grant = null;
  beforePenro.sealedOuterCallIds = ["seal-from-concurrent"];
  const concurrentJson = serializePenroRuntime(beforePenro);

  let getCalls = 0;
  let concurrentInjected = false;
  let staleUpsert = false;
  const injectConcurrent = () => {
    if (concurrentInjected) return;
    concurrentInjected = true;
    store.upsertSessionState({ ...store.getSessionState(fx.id), penroStateJson: concurrentJson });
  };
  const proxyStore = new Proxy(store, {
    get(target, prop) {
      if (prop === "getSessionState") {
        return (...args) => {
          getCalls++;
          if (getCalls === 2) injectConcurrent();
          return target.getSessionState(...args);
        };
      }
      if (prop === "upsertSessionState") {
        return (state) => {
          injectConcurrent();
          if (state.penroStateJson !== concurrentJson) staleUpsert = true;
          return target.upsertSessionState(state);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const res = await executeUpstreamContextTool("find", { conversationId: fx.id, queries: ["evidence"] },
    proxyStore, settings, { transport: "host-tool", callId: "findInFlight" });
  assert.equal(res.isError, undefined, res.text);
  assert.equal(concurrentInjected, true);
  assert.equal(staleUpsert, false, "find attempted to write pre-concurrent penroStateJson over newer state");
  assert.equal(store.getSessionState(fx.id).penroStateJson, concurrentJson);
});

// ---------------------------------------------------------------------------
// Real MCP stdio transport tests (JSON-RPC _meta, untrusted args, notifications/cancelled)
// ---------------------------------------------------------------------------

function startMcpClient(dir) {
  const child = spawn(process.execPath, ["--no-warnings", bundlePath, "mcp"], {
    env: {
      ...process.env,
      SPINE_SHADOW_DIR: dir,
      SPINE_MODE: "penro",
      SPINE_CONTEXT_WINDOW: "36000",
      SPINE_MIN_TOKENS: "2000",
      SPINE_AUTO_BRIDGE: "0",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  const pending = new Map();
  const unsolicited = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        entry.resolve(msg);
      } else {
        unsolicited.push(msg);
      }
    }
  });
  return {
    child,
    unsolicited,
    sendRaw(text) { child.stdin.write(text); },
    request(id, method, params) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error("MCP request timeout for " + method + " id " + id)), 10000);
        pending.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); } });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    async close() {
      if (child.exitCode !== null) return;
      const exited = new Promise(resolve => child.once("exit", resolve));
      child.stdin.end();
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 4000))]);
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
}

test("real MCP stdio transport enforces _meta solo context, persists nested seals and honors notifications/cancelled", async (t) => {
  const { dir, store, settings, fixture } = await makeHarness(t);
  const fxMetaPar = await fixture("rpc-meta-par");
  const fxForgedArgs = await fixture("rpc-forged-args");
  const fxCancel = await fixture("rpc-cancel");
  const fxNestedRpc = await fixture("rpc-nested");
  const cancelArchiveBefore = store.getSessionState(fxCancel.id).archiveCount;
  const cancelPenroBefore = store.getSessionState(fxCancel.id).penroStateJson;

  const client = startMcpClient(dir);
  try {
    const init = await client.request(1, "initialize", { protocolVersion: "2024-11-05" });
    assert.equal(init.result.serverInfo.version, settings.version ?? init.result.serverInfo.version);
    const listed = await client.request("schema", "tools/list", {});
    const schema = listed.result.tools.find(tool => tool.name === "context").inputSchema;
    assert.equal(schema.additionalProperties, false);
    assert.equal(schema.properties.changes.items.additionalProperties, false);
    const invalidAction = await client.request("invalid-action", "tools/call", {
      name: "context", _meta: { conversationId: fxMetaPar.id },
      arguments: { action: ["replace"], changes: fxMetaPar.changes },
    });
    assert.equal(invalidAction.result.content[0].text, "Unsupported action");
    const conflict = await client.request("conflicting-identity", "tools/call", {
      name: "context",
      _meta: { conversationId: fxMetaPar.id, callId: "host-call", "agy-live-compact": { callId: "other-call" } },
      arguments: { action: "find", queries: ["evidence"] },
    });
    assert.equal(conflict.result.isError, true);
    assert.equal(conflict.result.content[0].text, "Unknown or unavailable session archive");

    // 1) Parallel siblings supplied only via transport _meta are rejected with zero fold writes.
    const parRes = await client.request(2, "tools/call", {
      name: "context",
      arguments: { action: "fold", conversationId: fxMetaPar.id, changes: fxMetaPar.changes },
      _meta: { conversationId: fxMetaPar.id, "agy-live-compact": { callId: "rpcPar", siblingCallIds: ["rpcSib"] } },
    });
    assert.equal(parRes.result.isError, true);
    assert.equal(parRes.result.content[0].text, "Fold must be called alone");

    // 2) Nested fold through real JSON-RPC _meta seals its outer call ID in SQLite.
    const nestedRes = await client.request(3, "tools/call", {
      name: "context",
      arguments: { action: "fold", conversationId: fxNestedRpc.id, changes: fxNestedRpc.changes },
      _meta: { conversationId: fxNestedRpc.id, "agy-live-compact": { callId: "rpcOuter:ptc:1", rootCallId: "rpcOuter", parentToolName: "run_code" } },
    });
    assert.equal(nestedRes.result.isError, undefined, JSON.stringify(nestedRes.result));
    const rpcTargets = JSON.parse(nestedRes.result.content[0].text).folded;

    // 3) Model-authored spoofed lifecycle fields in arguments must not reject an allowed fold.
    const forgedRes = await client.request(4, "tools/call", {
      name: "context",
      _meta: { conversationId: fxForgedArgs.id },
      arguments: {
        action: "fold", conversationId: fxForgedArgs.id, changes: fxForgedArgs.changes,
        callId: "fake", rootCallId: "fake-root", siblingCallIds: ["fake-sib"], parentToolName: "bash",
      },
    });
    assert.equal(forgedRes.result.isError, undefined, JSON.stringify(forgedRes.result));

    // 4) Cancel an in-flight fold with notifications/cancelled in the same stdin write:
    // no response for the cancelled request ID may be emitted and no fold archive may commit.
    const cancelBytes = JSON.stringify({
      jsonrpc: "2.0", id: 99, method: "tools/call",
      params: { name: "context", _meta: { conversationId: fxCancel.id }, arguments: { action: "fold", conversationId: fxCancel.id, changes: fxCancel.changes } },
    }) + "\n" + JSON.stringify({
      jsonrpc: "2.0", method: "notifications/cancelled",
      params: { requestId: 99, reason: "test cancellation" },
    }) + "\n";
    client.sendRaw(cancelBytes);

    // Follow up with normal requests; after ping round-trip, id 99 must not appear.
    const pong = await client.request(100, "ping", {});
    assert.deepEqual(pong.result, {});
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(client.unsolicited.some(m => m.id === 99), false, "cancelled request 99 must not produce a response");

    // 5) Cross-process seal verification from a brand-new MCP process on the same shadowDir.
    const second = startMcpClient(dir);
    try {
      await second.request(1, "initialize", {});
      const sealedRead = await second.request(5, "tools/call", {
        name: "context",
        arguments: { action: "read", conversationId: fxNestedRpc.id, target: rpcTargets[0] },
        _meta: { conversationId: fxNestedRpc.id, callId: "rpcOuter:ptc:9", rootCallId: "rpcOuter", parentToolName: "run_code" },
      });
      assert.equal(sealedRead.result.isError, true);
      assert.equal(sealedRead.result.content[0].text, "Fold must be called alone");
    } finally {
      await second.close();
    }

    // Cancelled and parallel attempts did not commit new archives to those sessions.
    assert.equal(store.getSessionState(fxCancel.id).archiveCount, cancelArchiveBefore);
    assert.equal(store.getSessionState(fxCancel.id).penroStateJson, cancelPenroBefore, "cancelled fold must not consume grant or rewrite penro state");
  } finally {
    await client.close();
  }
});
