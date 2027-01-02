import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildHost } from "../scripts/build.mjs";
import {
  backgroundJobId,
  buildCard,
  collectJobs,
  failureKeptLines,
  finishedToolRounds,
  jobCardLines,
  jobCutDecision,
  toolEvidenceLine,
} from "../src/upstream/plan.js";
import { readSettings as readUpstreamSettings } from "../src/upstream/settings.js";
import { PenroSessionController } from "../src/upstream/penro-fold.js";
import {
  applyGeminiLocalCuts,
  executeUpstreamContextTool,
  loadSettings,
  openSpineStore,
  startSpineBridge,
} from "../dist/agy-live-compact.mjs";

const rootDir = path.resolve(import.meta.dirname, "..");
const upstreamDir = path.join(rootDir, "src/upstream");
const CONTEXT_TOOL = "mcp_agy-live-compact_spine_context";

async function importBundle(entryPoints, options = {}) {
  const built = await buildHost({
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    ...options,
    ...(entryPoints ? { entryPoints } : {}),
  });
  const code = built.outputFiles[0].text;
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}

const surfaceProjection = await importBundle([
  path.join(rootDir, "src/cutter/gemini-surface-session.ts"),
]);

// Same in-memory dsh:planner binding as scripts/build.mjs, using the verbatim
// upstream index.js planner without touching dist/.
const upstreamPlanner = await importBundle(null, {
  stdin: { contents: "export * from 'dsh:planner';", resolveDir: upstreamDir, loader: "js" },
});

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
const pair = (id, name = "run_command", args = { command: "step " + id }, output) => [
  modelCalls([id, name, args]),
  toolResponses([id, name, { output: output ?? ("result " + id + "\n").repeat(1800) }]),
];

function makeSettings(dir, extra = {}) {
  return loadSettings({
    SPINE_SHADOW_DIR: dir,
    SPINE_MODE: "penro",
    SPINE_CONTEXT_WINDOW: "36000",
    SPINE_MIN_TOKENS: "2000",
    ...extra,
  });
}

async function withStore(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-lifecycle-"));
  const store = await openSpineStore(dir);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  });
  return { dir, store, settings: makeSettings(dir, extra) };
}

function assertEveryCallPaired(contents, context = "outgoing contents") {
  const open = new Set();
  for (const msg of contents) {
    for (const part of msg.parts ?? []) {
      if (part.functionCall) open.add(part.functionCall.id);
      if (part.functionResponse && part.functionResponse.id) open.delete(part.functionResponse.id);
    }
  }
  assert.deepEqual([...open], [], context + " contains unanswered calls: " + [...open].join(","));
}

// Count-based balance oracle matching @deepseek-ai/dsh-compaction tool-pairing.ts:
// assistant tool-call +1, tool/result -1, other events 0; negative is corrupt.
function countBalancedFlags(events) {
  let open = 0;
  const before = [], after = [];
  for (const ev of events) {
    before.push(open === 0);
    if (ev.type === "assistant/message") {
      open += (ev.data.message.content || []).filter((b) => b.type === "tool-call").length;
    } else if (ev.type === "tool/result") {
      open -= 1;
      assert.ok(open >= 0, "tool/result without preceding open tool-call in DSH oracle");
    }
    after.push(open === 0);
  }
  return { before, after };
}

// ---------------------------------------------------------------------------
// 1. Parallel tool calls and out-of-order / split responses
// ---------------------------------------------------------------------------

test("surface projection keeps notice-shaped assistant and tool text in its original role", () => {
  const notice = "<live_compact_notice>example</live_compact_notice>";
  const history = [
    user(notice),
    { ...modelText(notice), interrupted: true },
    modelCalls(["file", "view_file", { FilePath: "src/example.ts" }]),
    { ...toolResponses(["file", "view_file", notice]), role: "model" },
    { role: "user", parts: [{ text: notice }, { inlineData: { data: "YQ==" } }] },
  ];
  const view = surfaceProjection.createGeminiDshSession(history, "roles");
  assert.deepEqual(view.events.map(e => e.type), [
    "user/message", "assistant/message", "assistant/message", "tool/result", "user/message",
  ]);
  assert.equal(view.events[0].data.source.kind, "runtime-context");
  assert.equal(view.events[1].data.interrupted, true);
  assert.equal(view.calls.get("file").filePath, "src/example.ts");
  assert.equal(view.events[3].data.message.content[0].text, notice);
  assert.equal(view.session._indexEventAfterUnbalanced(4), false);
  assert.equal(view.events[4].data.source, undefined);
  assert.equal(view.events[4].data.content[1].type, "attachment");
});

test("surface projection preserves raw response fields and distinguishes failed TODO replacements", () => {
  const format = surfaceProjection.formatGeminiToolResponseText;
  assert.equal(format({ output: "", content: "other", result: "old", stdout: "stream" }), "");
  assert.equal(format({ content: "body", result: "old" }), "body");
  assert.equal(format({ stdout: "out", stderr: "err" }), "out\n[stderr]\nerr");
  for (const shell of [
    { stdout: "out", stderr: "err", exitCode: 2 },
    { stdout: "out", stderr: { text: "err" }, timedOut: true, exitCode: 7 },
    { stdout: { text: "out" }, stderr: "err", value: { exit_code: 7 } },
  ]) assert.equal(format(shell), JSON.stringify(shell));
  for (const status of [
    { is_error: true }, { interrupted: true }, { exit_code: 2 },
    { value: { exitCode: 3 }, isError: false }, { value: { timed_out: true } },
  ]) {
    const history = [
      modelCalls(["same", "Update_Todo", { todos: [{ status: "pending" }] }]),
      toolResponses(["same", "update_todo", { output: "1", exitCode: 0 }]),
      modelCalls(["same", "todo_write", { todos: [] }]),
      toolResponses(["same", "todo_write", { content: "raw", result: "old", ...status }]),
    ];
    const { session, events } = surfaceProjection.createGeminiDshSession(history, "todo");
    assert.equal(events[3].data.message.content[0].text, "raw");
    assert.equal(events[3].data.isError, true);
    assert.equal(events[3].data.message.isError, true);
    assert.equal(surfaceProjection.estimateContentTokens(history[3]), surfaceProjection.estimateContentTokens(
      toolResponses(["same", "todo_write", "raw"]),
    ));
    assert.deepEqual(upstreamPlanner.visibleTodoUpdates(session, session.surface.nodes), [{ index: 0, open: true }]);
  }
});

test("mixed tool receipts preserve the user task, attachment and atomic wire boundary", async t => {
  const { settings, store } = await withStore(t, {
    SPINE_ENGINE: "local", SPINE_LOCAL_CUT: "1", SPINE_KEEP_ROUNDS: "1", SPINE_INGRESS_OFFLOAD: "0", SPINE_STAGE_FOLD: "0",
  });
  const contents = [
    user("Review output"),
    ...[1, 2, 3, 4].flatMap(n => pair("step" + n)),
    modelText("Done"), user("Continue"),
  ];
  const mixed = contents[4];
  mixed.parts.push({ text: "Keep this user task" }, { inlineData: { mimeType: "image/png", data: "YQ==" } });
  const { events, session, measurement } = surfaceProjection.createGeminiDshSession(contents, "mixed");
  const [receipt, task] = events.filter(event => event.workingIndex === 4);
  assert.equal(receipt.type, "tool/result");
  assert.equal(task.type, "user/message");
  assert.equal(task.turn, receipt.turn + 1);
  assert.deepEqual(task.data.content.map(block => block.type), ["text", "attachment"]);
  assert.equal(task.data.content[0].text, mixed.parts[1].text);
  assert.equal(session._indexEventAfterUnbalanced(receipt.seq), true);
  assert.equal(session._indexEventBeforeUnbalanced(task.seq), true);
  assert.equal(session._indexEventAfterUnbalanced(task.seq), false);
  assert.equal(measurement.totalTokens, contents.reduce((sum, msg) => sum + surfaceProjection.estimateContentTokens(msg), 0));

  const result = applyGeminiLocalCuts({ conversation_id: "mixed", contents }, settings, store);
  const index = result.payload.contents.findIndex(msg => msg.parts.some(part => part.functionResponse?.id === "step2"));
  assert.deepEqual(result.payload.contents.slice(index - 1, index + 1), contents.slice(3, 5));
  const groups = JSON.parse(store.getSessionState("mixed").surfaceGroupsJson);
  const boundary = groups.find(group => group.startIdx === index);
  assert.equal(boundary.kind, "user");
  assert.equal(boundary.complete, false);
  assert.equal(boundary.messages.at(-1).text, mixed.parts[1].text);
  assert.equal(groups.find(group => group.endIdx === index - 1).complete, false);

  const inline = toolResponses(["inline", "read", "result"]);
  inline.parts[0].text = "Another task";
  const view = surfaceProjection.createGeminiDshSession([modelCalls(["inline", "read"]), inline], "inline");
  assert.equal(view.events.at(-1).type, "user/message");
  assert.equal(view.events.at(-1).data.content[0].text, "Another task");

  const continued = surfaceProjection.createGeminiDshSession([
    modelCalls(["before", "read"]),
    { role: "model", parts: [
      ...toolResponses(["before", "read", "returned"]).parts,
      ...modelCalls(["after", "read"]).parts,
    ] },
    toolResponses(["after", "read", "done"]),
  ], "continued");
  assert.equal(continued.events.at(-1).data.message.toolCallId, "after");
  assert.equal(continued.session._indexEventAfterUnbalanced(4), false);

  const modelHistory = [
    user("Review output"),
    ...[1, 2, 3, 4, 5, 6].flatMap(n => pair("cmd" + n, "run_command", { command: "run " + n },
      ("worker " + n + " log line\n").repeat(900))),
    modelText("Done"), user("Continue"),
  ];
  modelHistory[4].role = "model";
  modelHistory[4].parts.push({ text: "Assistant note between results" });
  const modelResult = applyGeminiLocalCuts({ conversation_id: "mixed-model", contents: modelHistory }, settings, store);
  const note = modelResult.payload.contents.find(msg => msg.parts.some(p => p.functionResponse?.id === "cmd2"));
  assert.ok(note, "mixed model receipt was removed");
  assert.deepEqual(note, modelHistory[4]);
});

test("structured mixed streams round-trip through raw capture and visible reads", async t => {
  const { settings, store } = await withStore(t, { SPINE_LOCAL_CUT: "1", SPINE_INGRESS_OFFLOAD: "0" });
  const body = { exitCode: 7, stdout: "OUT", stderr: { text: "ERROR" }, timedOut: true };
  const contents = [
    user("Run"),
    modelCalls(["streams", "run_command", { command: "check" }]),
    toolResponses(["streams", "run_command", body]),
  ];
  const conversationId = "structured-streams";
  applyGeminiLocalCuts({ conversation_id: conversationId, contents }, settings, store);
  const raw = store.getScopedBlob("raw:streams", conversationId, false);
  assert.equal(raw.rawText, JSON.stringify(body));
  assert.equal(raw.isError, true);
  const reply = await executeUpstreamContextTool("read", { conversationId, target: "streams" }, store, settings);
  assert.equal(reply.isError, undefined, reply.text);
  assert.equal(JSON.parse(reply.text).lines.map(line => line.text).join("\n"), raw.rawText);

  const long = {
    ...body, stdout: "running\n".repeat(1500) + "STDOUT_CAUSE: missing",
    stderr: { text: "STDERR_CAUSE: failed" },
  };
  const view = surfaceProjection.createGeminiDshSession([
    contents[1], toolResponses(["streams", "run_command", long]),
  ], "large-streams");
  const diagnostics = failureKeptLines(view.events[1].data.message.content[0].text);
  assert.ok(diagnostics.includes("STDOUT_CAUSE: missing"));
  assert.ok(diagnostics.includes("STDERR_CAUSE: failed"));
  assert.equal(surfaceProjection.formatGeminiToolResponseText(long), JSON.stringify(long));
});

test("synthetic IDs cannot close unrelated calls or consume an ambiguous ID", () => {
  const { createGeminiDshSession: project } = surfaceProjection;
  for (const history of [
    [modelCalls(["unpaired_1_0", "read"]), toolResponses(["other", "read", "wrong"])],
    [modelCalls([undefined, "read"]), toolResponses(["transcript_0_0", "read", "wrong"])],
    [modelCalls(["dup", "read"], ["dup", "bash"]), toolResponses([undefined, "bash", "ambiguous"])],
  ]) {
    const view = project(history, "collision");
    assert.equal(view.pairing.responseCallByPart.size, 0);
    assert.equal(view.session._indexEventAfterUnbalanced(2), true);
  }
  const view = project([
    modelCalls([undefined, "read"], ["transcript_0_0", "bash"]),
    toolResponses(["transcript_0_0", "bash", "explicit"], [undefined, "read", "implicit"]),
  ], "reserved");
  assert.equal(view.pairing.responseCallByPart.get("1:0").originalId, "transcript_0_0");
  assert.equal(view.pairing.responseCallByPart.get("1:1").originalId, undefined);
  assert.equal(view.session._indexEventAfterUnbalanced(3), false);
});

test("parallel responses pair by ID in reverse arrival order within one user turn and across split user messages", () => {
  const base = [
    user("Read both files"),
    modelCalls(["a", "read_file", { Path: "a.ts" }], ["b", "read_file", { Path: "b.ts" }]),
  ];
  const partial = surfaceProjection.createGeminiDshSession([
    ...base, toolResponses([undefined, "read_file", "B"], ["a", "read_file", "A"]),
  ], "parallel-partial");
  assert.deepEqual(partial.events.slice(2).map(e => e.data.message.toolCallId), ["b", "a"]);
  assert.equal(partial.session._indexEventAfterUnbalanced(4), false);
  for (const responses of [
    [toolResponses(["b", "read_file", { output: "B body" }], ["a", "read_file", { output: "A body" }])],
    [
      toolResponses(["b", "read_file", { output: "B body" }]),
      user("<live_compact_notice>notice between split parallel replies</live_compact_notice>"),
      toolResponses(["a", "read_file", { output: "A body" }]),
    ],
  ]) {
    const contents = [...base, ...responses];
    const paired = surfaceProjection.pairToolResponses(contents);
    const view = surfaceProjection.createGeminiDshSession(contents, "parallel-oo");
    const results = view.events.filter((e) => e.type === "tool/result");
    assert.deepEqual(results.map((e) => e.data.message.toolCallId), ["b", "a"]);
    assert.deepEqual(results.map((e) => e.data.message.content[0].text), ["B body", "A body"]);
    for (const [workingIndex, msg] of contents.entries()) {
      for (const [partIndex, part] of msg.parts.entries()) {
        if (!part.functionResponse) continue;
        const call = paired.responseCallByPart.get(workingIndex + ":" + partIndex);
        assert.equal(call?.id, part.functionResponse.id, "part " + workingIndex + ":" + partIndex);
      }
    }
    // No cut may land between the parallel call and its last response.
    assert.equal(view.session._indexEventAfterUnbalanced(results[0].seq), true);
    assert.equal(view.session._indexEventAfterUnbalanced(results[1].seq), false);
    assert.equal(view.session._indexEventBeforeUnbalanced(results[1].seq), true);
  }

  // Plain DSH round accounting also treats the parallel batch as one open round
  // until its second tool result arrives.
  const roundItems = [{ type: "other", toolCalls: 2 }, { type: "tool" }];
  assert.deepEqual(finishedToolRounds(roundItems), []);
  assert.deepEqual(finishedToolRounds([...roundItems, { type: "tool" }]), [{ start: 0, end: 2 }]);
});

test("out-of-order parallel replies survive local cut without splitting the batch and keep archived originals", async (t) => {
  const { store, settings } = await withStore(t, {
    SPINE_ENGINE: "local", SPINE_BILLING_MODE: "metered", SPINE_LOCAL_CUT: "1",
    SPINE_INGRESS_OFFLOAD: "0", SPINE_KEEP_ROUNDS: "1", SPINE_KEEP_ROUND_TOKENS: "0",
  });
  const big = (tag) => tag + " evidence\n".repeat(2200);
  const contents = [
    user("Parallel investigation"),
    ...pair("p0"),
    modelCalls(["pa", "read_file", { Path: "a.ts" }], ["pb", "read_file", { Path: "b.ts" }]),
    toolResponses(["pb", "read_file", { output: big("B_UNIQUE") }]),
    toolResponses(["pa", "read_file", { output: big("A_UNIQUE") }]),
    ...pair("p1"),
    ...pair("p2"),
    modelText("phase done"),
    user("next phase"),
  ];
  const outcome = applyGeminiLocalCuts({ conversation_id: "parallel-cut", contents }, settings, store);
  assert.ok(outcome.newCuts >= 1, JSON.stringify({ newCuts: outcome.newCuts, skip: outcome.skipReason }));
  assertEveryCallPaired(outcome.payload.contents);
  // Neither member of the split parallel round may remain orphaned in outgoing contents.
  const callsInOut = outcome.payload.contents.flatMap((m) => m.parts.map((p) => p.functionCall?.id).filter(Boolean));
  const respsInOut = outcome.payload.contents.flatMap((m) => m.parts.map((p) => p.functionResponse?.id).filter(Boolean));
  assert.equal(callsInOut.includes("pa") && !respsInOut.includes("pa"), false);
  assert.equal(callsInOut.includes("pb") && !respsInOut.includes("pb"), false);
});

test("mismatched response name or ambiguous duplicate ID never completes a tool group", async (t) => {
  const { store, settings } = await withStore(t);
  const mismatch = [
    user("Mismatch"),
    modelCalls(["m1", "read_file", { Path: "a.ts" }]),
    toolResponses(["m1", "run_command", { output: "wrong tool name" }]),
  ];
  const mView = surfaceProjection.createGeminiDshSession(mismatch, "mismatch");
  assert.equal(mView.events.at(-1).data.message.toolCallId.startsWith("unpaired_"), true);
  assert.equal(mView.session._indexEventAfterUnbalanced(mView.events.at(-1).seq), true);

  const duplicate = [
    user("Duplicate"),
    modelCalls(["dup", "read_file", { Path: "a.ts" }], ["dup", "read_file", { Path: "b.ts" }]),
    toolResponses(["dup", "read_file", { output: "one" }], ["dup", "read_file", { output: "two" }]),
  ];
  const dView = surfaceProjection.createGeminiDshSession(duplicate, "dup");
  assert.equal(dView.session._indexEventAfterUnbalanced(dView.events.at(-1).seq), true);

  applyGeminiLocalCuts({
    conversation_id: "group-incomplete",
    contents: [...mismatch, ...pair("after", "run_command", { command: "ok" }, "fine\n".repeat(2000))],
  }, settings, store);
  const workGroups = JSON.parse(store.getSessionState("group-incomplete").surfaceGroupsJson).filter((g) => g.tool);
  assert.equal(workGroups[0].complete, false, "unrelated tool-name response must not complete the group");
});

// ---------------------------------------------------------------------------
// 2. Missing / cancelled tool results
// ---------------------------------------------------------------------------

test("trailing unanswered tool call skips local cut and remains untouched on the wire", async (t) => {
  const { store, settings } = await withStore(t, {
    SPINE_ENGINE: "local", SPINE_BILLING_MODE: "metered", SPINE_LOCAL_CUT: "1",
    SPINE_INGRESS_OFFLOAD: "0", SPINE_KEEP_ROUNDS: "1", SPINE_KEEP_ROUND_TOKENS: "0",
  });
  const contents = [
    user("Start"),
    ...pair("r1"),
    ...pair("r2"),
    modelCalls(["pending", "run_command", { command: "long-task" }]),
  ];
  const snapshot = JSON.parse(JSON.stringify(contents));
  const outcome = applyGeminiLocalCuts({ conversation_id: "pending-tail", contents }, settings, store);
  assert.equal(outcome.newCuts, 0);
  assert.equal(outcome.skipReason, "unpaired-trailing-tool-call");
  assert.deepEqual(outcome.payload.contents, snapshot);
  assert.equal(store.listCuts(outcome.conversationKey).length, 0);
});

test("a missing middle parallel result stays open and blocks cutting across it even after later prompts", async (t) => {
  const { store, settings } = await withStore(t, { SPINE_ENGINE: "local", SPINE_KEEP_ROUNDS: "1" });
  const contents = [
    user("Parallel with lost result"),
    modelCalls(["m1", "read_file", { Path: "a.ts" }], ["m2", "read_file", { Path: "b.ts" }]),
    toolResponses(["m1", "read_file", { output: "A only" }]),
    user("User moved on without m2 result"),
    ...pair("clean1"),
    ...pair("clean2"),
    modelText("done"),
    user("Next turn"),
  ];
  const view = surfaceProjection.createGeminiDshSession(contents, "missing-middle");
  const lastSeq = view.events.at(-1).seq;
  assert.equal(view.session._indexEventAfterUnbalanced(lastSeq), true);
  const outcome = applyGeminiLocalCuts({ conversation_id: "missing-middle", contents }, settings, store);
  assert.equal(outcome.newCuts, 0);
  const outgoingCalls = outcome.payload.contents.flatMap((m) => m.parts.map((p) => p.functionCall?.id).filter(Boolean));
  assert.ok(outgoingCalls.includes("m2"), "unanswered m2 call must not be silently discarded from wire contents");
});

test("cancelled tool results pair normally, close the round and retain failure evidence", async (t) => {
  const { store, settings } = await withStore(t, { SPINE_ENGINE: "local", SPINE_KEEP_ROUNDS: "1" });
  const cancelledResp = { error: "Cancelled by user", isError: true };
  const contents = [
    user("Run cancellable work"),
    modelCalls(["cx", "run_command", { command: "sleep 100" }]),
    toolResponses(["cx", "run_command", cancelledResp]),
    ...pair("after-c1"),
    ...pair("after-c2"),
    ...pair("after-c3"),
    modelText("done"),
    user("Continue"),
  ];
  const view = surfaceProjection.createGeminiDshSession(contents, "cancelled");
  const resultEv = view.events.filter((e) => e.type === "tool/result")[0];
  assert.equal(resultEv.data.message.toolCallId, "cx");
  assert.equal(resultEv.data.message.isError, true);
  assert.equal(view.session._indexEventAfterUnbalanced(resultEv.seq), false);

  const line = toolEvidenceLine({
    name: "bash", text: "Cancelled by user", isError: true, turn: 1, toolCallId: "cx",
  });
  assert.match(line, /失败/);
  assert.match(line, /\[cx\]/);

  applyGeminiLocalCuts({ conversation_id: "cancelled", contents }, settings, store);
  const work = JSON.parse(store.getSessionState("cancelled").surfaceGroupsJson).filter((g) => g.tool);
  assert.equal(work[0].complete, true);
});

// ---------------------------------------------------------------------------
// 3. Unfinished background jobs
// ---------------------------------------------------------------------------

test("upstream jobCutDecision cuts open jobs and writes explicit open-job warnings to the card", () => {
  const text = "started background job bash-9";
  const events = [
    { type: "tool/call", seq: 1, data: { turn: 1, name: "bash", callId: "id", arguments: '{"command":"build"}' } },
    { type: "tool/result", seq: 2, data: { turn: 1, message: { toolCallId: "id", content: [{ type: "text", text }] } } },
  ];
  const jobs = collectJobs(events);
  assert.deepEqual(jobs.map((j) => [j.jobId, j.open]), [["bash-9", true]]);
  assert.equal(jobCutDecision(jobs).cut, true);
  assert.equal(toolEvidenceLine({ name: "bash", text, toolCallId: "id", turn: 1 }), "");
  assert.equal(jobCardLines(jobs).length, 1);
  assert.match(jobCardLines(jobs)[0], /bash-9.*切时未结束/);
  const card = buildCard(text, "", [{ role: "tool", name: "bash", text, toolCallId: "id", turn: 1, command: "build" }], { jobs });
  assert.match(card.text, /后台任务 bash-9.*切时未结束/);
});

test("Gemini local cut over an open background job receipt records the upstream open-job card warning", async (t) => {
  const { store, settings } = await withStore(t, {
    SPINE_ENGINE: "local", SPINE_BILLING_MODE: "metered", SPINE_LOCAL_CUT: "1", SPINE_KEEP_ROUNDS: "1",
  });
  const jobOut = "working line\n".repeat(2000) + "[still running after 500ms; moved to background job bash-77]";
  const contents = [
    user("Run background job then continue"),
    ...pair("bg1", "run_command", { command: "sleep 60" }, jobOut),
    ...pair("fg2"),
    ...pair("fg3"),
    modelText("done phase"),
    user("next prompt"),
  ];
  const outcome = applyGeminiLocalCuts({ conversation_id: "gemini-open-job", contents }, settings, store);
  assert.ok(outcome.newCuts >= 1, "expected a committed local cut, got skip " + outcome.skipReason);
  const cards = outcome.payload.contents
    .filter((m) => m.parts.some((p) => p.text?.startsWith("这是旧内容摘录")))
    .map((m) => m.parts.map((p) => p.text).join("\n"));
  assert.equal(cards.length, 1);
  const bgSection = cards[0].slice(cards[0].indexOf("后台任务:"), cards[0].indexOf("原文指针:"));
  assert.match(bgSection, /bash-77/, "expected open job in background section, got:\n" + bgSection);
  assert.match(cards[0], /切时未结束/, "expected open-job warning on checkpoint card");
});

// ---------------------------------------------------------------------------
// 4. Late-arriving receipts and background settlement lifecycle
// ---------------------------------------------------------------------------

test("Gemini cuts project only direct subagent Hooks bound to the current parent turn", async t => {
  const { dir, settings, store } = await withStore(t, {
    SPINE_ENGINE: "local", SPINE_BILLING_MODE: "metered", SPINE_LOCAL_CUT: "1", SPINE_KEEP_ROUNDS: "1",
  });
  const parent = "parent-jobs";
  const hook = (event, child, extra = {}) => execFileSync(process.execPath, [
    "--no-warnings", path.join(rootDir, "dist/agy-live-compact.mjs"), "hook", event,
  ], {
    input: JSON.stringify({ conversationId: child, parentConversationId: parent, origin: "subagent", ...extra }),
    env: { ...process.env, GEMINI_HOME: dir, SPINE_SHADOW_DIR: dir }, windowsHide: true,
  });
  const run = contents => applyGeminiLocalCuts({ conversation_id: parent, contents }, settings, store);
  run([user("discarded branch")]);
  hook("session-start", "old-branch");
  const prompt = user("Inspect the workspace");
  run([prompt]);
  hook("session-start", "child-running", { subagentName: "worker" });
  hook("stop", "child-running", { fullyIdle: true, continuationActive: true });
  hook("stop", "child-running", { fullyIdle: true, parentConversationId: "other-parent" });
  hook("session-start", "child-done", { subagentName: "reviewer" });
  hook("pre-invocation", "child-done", { invocationNum: 0, initialNumSteps: 3 });
  hook("stop", "child-done", { fullyIdle: true, terminationReason: "completed" });
  hook("session-start", "child-done");
  hook("pre-invocation", "child-done", { invocationNum: 0, initialNumSteps: 3 });
  hook("pre-invocation", "resumed", { invocationNum: 0, initialNumSteps: 2 });
  hook("stop", "resumed", { fullyIdle: true, executionNum: 0 });
  hook("pre-invocation", "resumed", { invocationNum: 1, initialNumSteps: 5 });
  hook("stop", "resumed", { fullyIdle: true, executionNum: 1 });
  const result = run([prompt, ...pair("call1"), ...pair("call2"), ...pair("call3"), modelText("done"), user("next")]);
  assert.ok(result.newCuts >= 1, result.skipReason);
  const card = result.payload.contents.flatMap(message => message.parts)
    .find(part => part.text?.startsWith("这是旧内容摘录")).text;
  assert.match(card, /子代理 worker \(child-running\) 第 1 轮启动.*仍在运行/);
  assert.match(card, /子代理 reviewer \(child-done\) 第 1 轮启动，第 1 轮结束（completed）/);
  assert.match(card, /子代理 resumed 第 1 轮启动.*仍在运行/);
  assert.doesNotMatch(card, /old-branch/);
});

test("DSH scopes nested subagent launches and reopens only successful sends against continuable children", () => {
  const events = [
    { type: "tool/ptc-dispatch-start", data: { name: "subagent_run", rootCallId: "outer", turn: 1 } },
    { type: "subagent/catalog", data: { childId: "child", name: "worker", mode: "continuable" } },
    { type: "tool/ptc-dispatch", data: { name: "subagent_run", rootCallId: "outer" } },
    { type: "user/message", data: { source: { kind: "subagent-settled", senderSessionId: "child" } } },
  ];
  const send = { name: "send_message", arguments: { target: "worker" }, rootCallId: "wake" };
  const [closed] = collectJobs([...events, { type: "tool/ptc-dispatch", data: { ...send, isError: true } }]);
  assert.deepEqual([closed.open, closed.toolCallId], [false, "outer"]);
  const [opened] = collectJobs([...events, { type: "tool/ptc-dispatch", data: send }]);
  assert.deepEqual([opened.open, opened.toolCallId], [true, "wake"]);
  const projection = surfaceProjection.createGeminiDshSession([user("ping"), ...pair("direct", "send_message", {
    sessionId: "child",
  }, "sent")], "send");
  assert.equal(projection.calls.get("direct").target, "child");
  assert.equal(collectJobs([...events, ...projection.events])[0].toolCallId, "direct");
});

test("upstream collectJobs reconciles receipts with late registration and later settlement", () => {
  const base = [
    { type: "tool/call", seq: 1, data: { turn: 3, name: "bash", callId: "id", arguments: "{}" } },
    { type: "tool/result", seq: 2, data: { turn: 3, message: { toolCallId: "id", content: [{ type: "text", text: "started background job bash-9" }] } } },
  ];
  const data = { turn: 3, jobId: "bash-9", toolCall: { callId: "id" }, label: "build" };
  const registered = { seq: 5, type: "job/registered", data };
  const settled = { seq: 8, type: "job/settled", data: { ...data, turn: 4, status: "failed" } };

  for (const input of [[...base, registered, settled], [...base, { ...settled, data: { ...settled.data, status: "failed" } }]]) {
    const jobs = collectJobs(input);
    assert.deepEqual(jobs.map((j) => [j.jobId, j.startSeq, j.endSeq, j.open, j.status]), [
      ["bash-9", 2, 8, false, "failed"],
    ]);
    assert.equal(jobCutDecision(jobs).cut, true);
  }
  // Receipt arrives before registration: label and lifecycle identity recover from registered event.
  const beforeReg = collectJobs([base[0], base[1], registered]);
  assert.deepEqual(beforeReg.map((j) => [j.jobId, j.label, j.open]), [["bash-9", "build", true]]);
  // Example text or failed shell results cannot fake a background start.
  assert.equal(backgroundJobId("Example: started background job bash-9"), "");
  assert.equal(collectJobs([
    base[0],
    { ...base[1], data: { ...base[1].data, isError: true, message: { ...base[1].data.message, isError: true } } },
  ]).length, 0);
});

test("DSH reference planner cuts clean rounds after a late cross-turn receipt; Gemini adapter also cuts them", async (t) => {
  // Equivalent DSH event log: 4 clean rounds, call late, user prompt, late tool
  // result, 5 more clean rounds. DSH tool-pairing counts open calls (user msg delta 0).
  const raw = [{ type: "user/message", data: { message: { role: "user", content: [{ type: "text", text: "initial prompt" }] }, turn: 1 } }];
  const pushRound = (id, text) => {
    raw.push({
      type: "assistant/message",
      data: { message: { role: "assistant", content: [{ type: "tool-call", id, name: "bash", arguments: JSON.stringify({ command: id }) }] }, turn: 1 },
    }, {
      type: "tool/result",
      data: { message: { role: "tool", toolCallId: id, content: [{ type: "text", text }] }, turn: 1 },
    });
  };
  for (let r = 1; r <= 4; r++) pushRound("pre" + r, "pre " + r + " marker\n" + "data\n".repeat(2500));
  raw.push({
    type: "assistant/message",
    data: { message: { role: "assistant", content: [{ type: "tool-call", id: "late", name: "bash", arguments: '{"command":"sleep"}' }] }, turn: 1 },
  });
  raw.push({ type: "user/message", data: { message: { role: "user", content: [{ type: "text", text: "interrupt prompt" }] }, turn: 2 } });
  raw.push({
    type: "tool/result",
    data: { message: { role: "tool", toolCallId: "late", content: [{ type: "text", text: "done late\n" + "data\n".repeat(2500) }] }, turn: 2 },
  });
  for (let r = 1; r <= 5; r++) pushRound("r" + r, "out " + r + " marker\n" + "data\n".repeat(2500));

  const balanced = countBalancedFlags(raw);
  const nodes = raw.map((_, i) => i + 1);
  const map = new Map(raw.map((ev, i) => [i + 1, { seq: i + 1, ...ev }]));
  const session = {
    surface: { nodes },
    eventAt: (seq) => map.get(seq),
    deriveEventMessage: (ev) => ev.data.message,
    _indexEventBeforeUnbalanced: (seq) => !balanced.before[seq - 1],
    _indexEventAfterUnbalanced: (seq) => !balanced.after[seq - 1],
  };
  const settings = readUpstreamSettings({}, { SPINE_KEEP_ROUNDS: "1", SPINE_MIN_TOKENS: "1000" });
  const measurement = {
    totalTokens: 80000,
    nodes: nodes.map((seq) => ({ seq, tokens: raw[seq - 1].type === "tool/result" ? 2500 : 20 })),
  };
  const diagnostics = {};
  const upstreamChunk = upstreamPlanner.selectNewestChunk(session, measurement, "s", {
    settings, midTurn: false, drain: true, totalTokens: 80000, contextWindow: 36000, calls: new Map(), diagnostics,
  });
  assert.ok(upstreamChunk, "upstream planner should cut clean rounds after late receipt; subReason=" + diagnostics.subReason);
  const lateResultSeq = 12; // user(1) + 4 rounds(8) + late call(10) + interrupt user(11) -> late result is seq 12
  assert.ok(upstreamChunk.start > lateResultSeq, "upstream cut starts after the late receipt: start=" + upstreamChunk.start + " lateSeq=" + lateResultSeq);

  // Same wire history through the Gemini adapter entry point.
  const contents = [
    user("initial prompt"),
    ...[1, 2, 3, 4].flatMap((r) => pair("pre" + r, "run_command", { command: "pre" + r }, "pre " + r + " marker\n" + "data\n".repeat(2500))),
    modelCalls(["late", "run_command", { command: "sleep" }]),
    user("interrupt prompt"),
    toolResponses(["late", "run_command", { output: "done late\n" + "data\n".repeat(2500) }]),
    ...[1, 2, 3, 4, 5].flatMap((r) => pair("r" + r, "run_command", { command: "r" + r }, "out " + r + " marker\n" + "data\n".repeat(2500))),
    modelText("done"),
    user("next prompt"),
  ];
  // Direct boundary predicate parity: after the late result (user message has
  // delta 0 in DSH tool-pairing), both call and response are closed, so the cut
  // immediately after the late result is balanced.
  const geminiView = surfaceProjection.createGeminiDshSession(contents, "late-boundary-check");
  const lateResultEv = geminiView.events.find((e) =>
    e.type === "tool/result" && e.data.message.content[0].text.startsWith("done late")
  );
  assert.ok(lateResultEv, "late tool result event must exist in projection");
  assert.equal(
    geminiView.session._indexEventAfterUnbalanced(lateResultEv.seq),
    false,
    "Gemini projection treats a cross-user-message late receipt as permanently unbalanced"
  );

  const { store, settings: adapterSettings } = await withStore(t, {
    SPINE_ENGINE: "cloud",
    SPINE_LOCAL_CUT: "1",
    SPINE_INGRESS_OFFLOAD: "0",
    SPINE_KEEP_ROUNDS: "1",
    SPINE_CONTEXT_WINDOW: "200000",
    SPINE_MIN_TOKENS: "1000",
  });
  let growing = contents.slice(0, contents.findIndex((m) => m.role === "user" && m.parts.some((p) => p.functionResponse?.id === "late")) + 1);
  let outcome;
  for (let turn = 1; turn <= 3; turn++) {
    growing = [
      ...growing,
      ...[1, 2, 3, 4].flatMap((r) => pair("t" + turn + "_" + r, "run_command", { command: "t" }, "turn " + turn + " out " + r + "\n" + "data\n".repeat(4500))),
      modelText("done " + turn),
      user("prompt " + (turn + 1)),
    ];
    outcome = applyGeminiLocalCuts({ conversation_id: "late-cross-turn", contents: growing }, adapterSettings, store);
  }
  const remainingRespIds = new Set(outcome.payload.contents.flatMap((m) => m.parts.map((p) => p.functionResponse?.id).filter(Boolean)));
  const cutPostLateRounds = Array.from({ length: 12 }, (_, i) => "t" + (Math.floor(i / 4) + 1) + "_" + (i % 4 + 1))
    .filter((id) => !remainingRespIds.has(id));
  assert.ok(
    cutPostLateRounds.length > 0,
    "adapter never cut any clean post-receipt rounds across 3 turns (upstream planner did; remaining skip=" + outcome.skipReason + ")"
  );
  assertEveryCallPaired(outcome.payload.contents);
});

// ---------------------------------------------------------------------------
// 5. Fold solo-call exclusivity, parallel/nested calls, mismatched IDs and PTC seal
// ---------------------------------------------------------------------------

function makeSoloCallHarness({ outerParts, tailResults = [], priorEvents = [], prefixEvents = [] }) {
  const events = [];
  const push = (type, data) => events.push({ seq: events.length + 1, type, data });
  push("user/message", { message: { role: "user", content: [{ type: "text", text: "Task" }] } });
  for (const e of prefixEvents) push(e.type, e.data);
  push("assistant/message", { message: { role: "assistant", content: outerParts } });
  for (const r of tailResults) push("tool/result", { message: { role: "tool", toolCallId: r.id, content: [{ type: "text", text: "ok" }] } });
  for (const e of priorEvents) push(e.type, e.data);

  const map = new Map(events.map((e) => [e.seq, e]));
  const nonSurfaceTypes = new Set(["tool/ptc-dispatch-start", "tool/ptc-dispatch"]);
  const nodes = events.filter((e) => !nonSurfaceTypes.has(e.type)).map((e) => e.seq);
  const session = {
    id: "solo-harness",
    // DSH v1.3 scans [0, seq) for dispatches. This fixture numbers events from 1.
    seq: events.length + 1,
    surface: { nodes, contentGeneration: 0 },
    eventAt: (seq) => map.get(seq),
    deriveEventMessage: (e) => e.data.message,
    snapshotEvents: () => events,
    append() { return { seq: ++this.seq }; },
  };
  const engine = {
    liveConfig: { stageFold: true },
    appendOnlyGuard: () => false,
    ctx: {
      tokenMeter: {
        measure: () => ({ totalTokens: nodes.length * 10, nodes: nodes.map((seq) => ({ seq, tokens: 10 })) }),
        estimateMessage: () => 10,
      },
    },
  };
  const countOpen = (limitSeq) => {
    let open = 0;
    for (const e of events) {
      if (e.seq > limitSeq) break;
      if (e.type === "assistant/message") open += (e.data.message.content || []).filter((b) => b.type === "tool-call").length;
      if (e.type === "tool/result") open -= 1;
    }
    return open;
  };
  const pairing = {
    before: (_s, seq) => countOpen(seq - 1) === 0,
    after: (_s, seq) => countOpen(seq) === 0,
    visibleTodoUpdates: () => [],
  };
  return { session, engine, pairing };
}

const tc = (id, name = "run_code") => ({ type: "tool-call", id, name, arguments: "{}" });

test("upstream Penro soloCall accepts solo direct and solo nested run_code fold and rejects parallel, wrapper mismatch and stale outer IDs", async () => {
  const cases = [
    ["solo direct", { outerParts: [tc("fold1", "live_compact_context")] }, { callId: "fold1" }, true],
    ["parallel fold + sibling", { outerParts: [tc("fold1", "live_compact_context"), tc("b1", "bash")] }, { callId: "fold1" }, false],
    ["nested run_code solo", { outerParts: [tc("outer1")] }, { parent: {}, rootCallId: "outer1", callId: "outer1:ptc:1" }, true],
    ["nested non-run_code wrapper", { outerParts: [tc("outer1", "bash")] }, { parent: {}, rootCallId: "outer1", callId: "outer1:ptc:1" }, false],
    ["nested mismatched rootCallId", { outerParts: [tc("outer1")] }, { parent: {}, rootCallId: "older-root", callId: "outer1:ptc:1" }, false],
    ["nested same-id root and subcall", { outerParts: [tc("outer1")] }, { parent: {}, rootCallId: "outer1", callId: "outer1" }, false],
    ["outer pair already closed", { outerParts: [tc("outer1")], tailResults: [{ id: "outer1" }] }, { parent: {}, rootCallId: "outer1", callId: "outer1:ptc:1" }, false],
    [
      "prior sibling dispatch-start",
      { outerParts: [tc("outer1")] },
      { parent: {}, rootCallId: "outer1", callId: "outer1:ptc:1" },
      false,
      [{ type: "tool/ptc-dispatch-start", data: { rootCallId: "outer1", subCallId: "outer1:ptc:0", callId: "outer1:ptc:0" } }],
    ],
    [
      "prior sibling dispatch result",
      { outerParts: [tc("outer1")] },
      { parent: {}, rootCallId: "outer1", callId: "outer1:ptc:1" },
      false,
      [{ type: "tool/ptc-dispatch", data: { rootCallId: "outer1", subCallId: "outer1:ptc:0", callId: "outer1:ptc:0" } }],
    ],
    [
      "unfinished prior parallel group",
      { outerParts: [tc("outer1")] },
      { parent: {}, rootCallId: "outer1", callId: "outer1:ptc:1" },
      false,
      [],
      [
        { type: "assistant/message", data: { message: { role: "assistant", content: [tc("u1", "bash"), tc("u2", "bash")] } } },
        { type: "tool/result", data: { message: { role: "tool", toolCallId: "u1", content: [{ type: "text", text: "1" }] } } },
      ],
    ],
  ];

  for (const [label, cfg, exec, shouldPassSolo, priorEvents = [], prefixEvents = []] of cases) {
    const h = makeSoloCallHarness({ ...cfg, priorEvents, prefixEvents });
    const controller = new PenroSessionController(h.engine, {}, h.pairing).configure({ session: h.session });
    const nodesBefore = [...h.session.surface.nodes];
    let message = "";
    try {
      await controller.execute({ action: "fold", changes: [] }, { ...exec, agent: { session: h.session } });
    } catch (err) {
      message = err.message;
    }
    if (shouldPassSolo) {
      assert.match(message, /^No current fold notice .*wait for a new <live_compact_notice>/, label + " should pass soloCall, got " + message);
    } else {
      assert.equal(message, "Fold must be called alone", label + " should be rejected by soloCall, got " + message);
    }
    assert.deepEqual(h.session.surface.nodes, nodesBefore, label + " must not mutate surface on rejection");
  }
});

test("upstream PTC seal after nested fold rejects later fold, find and read in the same outer program", async () => {
  const h = makeSoloCallHarness({ outerParts: [tc("outer1")] });
  const controller = new PenroSessionController(h.engine, {}, h.pairing).configure({ session: h.session });
  // Mirror the exact state set by upstream commit() before returning to the program.
  controller.sealedOuterIds.add("outer1");
  for (const args of [
    { action: "fold", changes: [] },
    { action: "replace", changes: [] },
    { action: "find", queries: ["Task"] },
    { action: "read", target: "ingress:outer1:ptc:1" },
  ]) {
    await assert.rejects(
      controller.execute(args, { parent: {}, rootCallId: "outer1", callId: "outer1:ptc:2", agent: { session: h.session } }),
      /Fold must be called alone/
    );
  }
});

async function foldFixture(t) {
  const { dir, store, settings } = await withStore(t);
  const id = "fold-case-" + path.basename(dir).replace(/\W/g, "");
  const base = [
    user("Phase 1"),
    ...pair("f1", "execute_bash", { command: "step-1" }, "alpha evidence\n".repeat(2500)),
    ...pair("f2", "execute_bash", { command: "step-2" }, "beta evidence\n".repeat(2500)),
    ...pair("f3", "execute_bash", { command: "step-3" }, "gamma evidence\n".repeat(2500)),
    modelText("Phase 1 complete."),
    user("Phase 2"),
  ];
  const first = applyGeminiLocalCuts({ conversation_id: id, model: "gemini-2.5-pro", contents: base }, settings, store);
  assert.equal(first.stageFoldNoticeAttached, true, "fixture must obtain a fold grant notice");
  const groups = JSON.parse(store.getSessionState(id).surfaceGroupsJson).filter((g) => g.kind === "work");
  assert.ok(groups.length >= 2);
  return { store, settings, id, base, groups };
}

function foldArgs(groups) {
  return { changes: [{ start_id: groups[0].id, end_id: groups.at(-1).id, text: "Concise summary of completed phase." }] };
}

test("solo direct fold commits via MCP and binds into a checkpoint on its matching solo response", async (t) => {
  const { store, settings, id, base, groups } = await foldFixture(t);
  const folded = await executeUpstreamContextTool("fold", { conversationId: id, ...foldArgs(groups) }, store, settings);
  assert.equal(folded.isError, undefined, folded.text);
  const targets = JSON.parse(folded.text).folded;
  const withReceipt = [
    ...base,
    modelCalls(["foldA", CONTEXT_TOOL, { action: "fold" }]),
    toolResponses(["foldA", CONTEXT_TOOL, { output: JSON.stringify({ folded: targets }) }]),
  ];
  const next = applyGeminiLocalCuts({ conversation_id: id, contents: withReceipt }, settings, store);
  assert.equal(next.stageFoldsBound, 1);
  assert.ok(next.payload.contents.some((m) => m.parts.some((p) => p.text?.startsWith("这是旧内容摘录"))));
  // The outer fold tool call and its matching response must stay on the surface.
  const flat = next.payload.contents.flatMap((m) => m.parts);
  assert.ok(flat.some((p) => p.functionCall?.id === "foldA"));
  assert.ok(flat.some((p) => p.functionResponse?.id === "foldA"));
});

test("parallel fold from the generation stream is rejected before any archive write", async (t) => {
  const { store, settings, id, base, groups } = await foldFixture(t);
  const prior = process.env.SPINE_SHADOW_DIR;
  process.env.SPINE_SHADOW_DIR = settings.shadowDir;
  fs.writeFileSync(path.join(settings.shadowDir, "settings.json"), JSON.stringify({
    mode: "penro", contextWindow: settings.contextWindow, billingMode: "metered",
  }));
  const calls = modelCalls(["fold1", CONTEXT_TOOL, { action: "fold", ...foldArgs(groups) }],
    ["sib1", "execute_bash", { command: "pwd" }]);
  // Supply both calls before the MCP invocation, in two consecutive SSE events.
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const part of calls.parts) {
      const response = { candidates: [{ content: { role: "model", parts: [part] } }] };
      res.write("data: " + JSON.stringify({ response }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const bridge = await startSpineBridge({
    host: "127.0.0.1", port: 0, codeAssistUpstream: "http://127.0.0.1:" + upstream.address().port,
  });
  try {
    const url = "http://127.0.0.1:" + bridge.address().port + "/v1internal:streamGenerateContent";
    const response = await fetch(url, {
      method: "POST", body: JSON.stringify({ conversation_id: id, model: "gemini-2.5-pro", request: { contents: base } }),
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /sib1/);
  } finally {
    await bridge.closeAll();
    await new Promise(resolve => upstream.close(resolve));
    if (prior === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = prior;
  }
  assert.equal(JSON.parse(store.getSessionState(id).penroStateJson).grant?.parallel, true);
  const folded = await executeUpstreamContextTool("fold", { conversationId: id, ...foldArgs(groups) }, store, settings);
  assert.equal(folded.isError, true, "parallel fold returned false success to model: " + folded.text);
  assert.equal(folded.text, "Fold must be called alone");
  assert.equal(store.getStats(settings).byKind.fold.count, 0);
  assert.equal(store.listUnboundStageFolds(id).length, 0);
  const withParallel = [
    ...base,
    calls,
    toolResponses(
      ["fold1", CONTEXT_TOOL, { error: folded.text }],
      ["sib1", "execute_bash", { output: "/tmp" }]
    ),
  ];
  const next = applyGeminiLocalCuts({ conversation_id: id, contents: withParallel }, settings, store);
  const hasCheckpoint = next.payload.contents.some((m) => m.parts.some((p) => p.text?.startsWith("这是旧内容摘录")));
  assert.equal(hasCheckpoint, false, "parallel fold must never rewrite the Gemini surface");
  assert.equal(next.stageFoldsBound, 0);

});

test("parallel fold split across consecutive user response messages never binds and leaves no permanently stuck pending fold", async (t) => {
  for (const siblingFirst of [true, false]) {
    await t.test(siblingFirst ? "sibling response first" : "fold response first", async (st) => {
      const { store, settings, id, base, groups } = await foldFixture(st);
      const folded = await executeUpstreamContextTool("fold", { conversationId: id, ...foldArgs(groups) }, store, settings);
      const targets = JSON.parse(folded.text).folded ?? [];
      const foldReply = toolResponses(["foldSplit", CONTEXT_TOOL, { output: JSON.stringify({ folded: targets }) }]);
      const siblingReply = toolResponses(["sibSplit", "execute_bash", { output: "/tmp" }]);
      const withSplit = [
        ...base,
        modelCalls(["foldSplit", CONTEXT_TOOL, { action: "fold" }], ["sibSplit", "execute_bash", { command: "pwd" }]),
        ...(siblingFirst ? [siblingReply, foldReply] : [foldReply, siblingReply]),
      ];
      const next = applyGeminiLocalCuts({ conversation_id: id, contents: withSplit }, settings, store);
      assert.equal(next.stageFoldsBound, 0);
      assert.equal(next.payload.contents.some((m) => m.parts.some((p) => p.text?.startsWith("这是旧内容摘录"))), false);
      assert.equal(store.listUnboundStageFolds(id).length, 0, "no unverifiable parallel fold may stay pending forever");
    });
  }
});

test("fold response with mismatched outer/inner call ID or non-solo wrapper never replaces the span", async (t) => {
  const { store, settings, id, base, groups } = await foldFixture(t);
  const folded = await executeUpstreamContextTool("fold", { conversationId: id, ...foldArgs(groups) }, store, settings);
  const targets = JSON.parse(folded.text).folded ?? [];

  // Inner response names a different call ID from the model's fold call.
  const mismatchedId = [
    ...base,
    modelCalls(["outerFold", CONTEXT_TOOL, { action: "fold" }]),
    toolResponses(["innerOtherId", CONTEXT_TOOL, { output: JSON.stringify({ folded: targets }) }]),
  ];
  const mOut = applyGeminiLocalCuts({ conversation_id: id, contents: mismatchedId }, settings, store);
  assert.equal(mOut.stageFoldsBound, 0);
  assert.equal(mOut.payload.contents.some((m) => m.parts.some((p) => p.text?.startsWith("这是旧内容摘录"))), false);

  // Non-context wrapper (e.g. run_code text) cannot trigger direct fold binding.
  const wrapped = [
    ...base,
    modelCalls(["runCodeOuter", "run_code", { code: "await tools.live_compact_context({action:'fold'})" }]),
    toolResponses(["runCodeOuter", "run_code", { output: JSON.stringify({ folded: targets }) }]),
  ];
  const wOut = applyGeminiLocalCuts({ conversation_id: id, contents: wrapped }, settings, store);
  assert.equal(wOut.stageFoldsBound, 0);
  assert.equal(wOut.payload.contents.some((m) => m.parts.some((p) => p.text?.startsWith("这是旧内容摘录"))), false);
});
