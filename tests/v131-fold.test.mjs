import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyGeminiLocalCuts, applySessionControl, executeUpstreamContextTool, loadSettings, openSpineStore,
} from "../dist/agy-live-compact.mjs";

const user = text => ({ role: "user", parts: [{ text }] });
const round = (id, output = "report evidence\n".repeat(1600)) => [
  { role: "model", parts: [{ functionCall: { id, name: "execute_bash", args: { command: id } } }] },
  { role: "user", parts: [{ functionResponse: {
    id, name: "execute_bash", response: { output },
  } }] },
];

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-v131-fold-"));
  const store = await openSpineStore(dir);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8 });
  });
  const settings = loadSettings({
    SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro", SPINE_CONTEXT_WINDOW: "12000",
    SPINE_LOCAL_CUT: "0", SPINE_INGRESS_OFFLOAD: "0", SPINE_STAGE_FOLD: "1",
  });
  const conversationId = "fold-131";
  const contents = [user("Inspect"), ...round("a"), ...round("b"), ...round("c"), user("Continue")];
  const send = (provider = "antigravity") => applyGeminiLocalCuts({
    conversation_id: conversationId, model: "gemini-2.5-pro", provider, contents,
  }, settings, store);
  const state = () => JSON.parse(store.getSessionState(conversationId).penroStateJson);
  const call = (action, args, exec) => executeUpstreamContextTool(
    action, { conversationId, ...args }, store, settings, exec,
  );
  assert.equal(send().stageFoldNoticeAttached, true);
  const ids = state().grant.spans.map(([id]) => id);
  assert.equal(ids.length, 3);
  const range = ids[0] + ".." + ids[2];
  const fold = (extra = {}, exec) => call("fold", {
    changes: [{ start_id: range, text: "Verified report", ...extra }],
  }, exec);
  return { store, settings, conversationId, state, send, call, fold, ids, range, contents };
}

test("multi-turn economics authorizes the oldest four ranges without billing the protected suffix per batch", async t => {
  const { store, settings } = await fixture(t);
  const conversationId = "many-turns";
  const contents = Array.from({ length: 16 }, (_, i) =>
    [user("Check " + i), ...round("tool-" + i, "evidence lines\n".repeat(2800))]).flat();
  contents.push(user("Continue"), ...round("recent", "evidence lines\n".repeat(6500)));
  const request = { conversation_id: conversationId, model: "gemini-helium", provider: "antigravity", contents };
  const config = { ...settings, contextWindow: 1_000_000 };
  for (let step = 1; step <= 4; step++) {
    const result = applyGeminiLocalCuts(request, config, store);
    assert.equal(result.stageFoldNoticeAttached, step === 4);
    if (step < 4) contents.push(...round("next-" + step, "evidence lines\n".repeat(8)));
  }
  const { grant } = JSON.parse(store.getSessionState(conversationId).penroStateJson);
  assert.equal(grant.decision.mode, "done");
  assert.deepEqual(grant.allowed, ["r000002", "r000005", "r000008", "r000011"]);
  const changes = grant.entries.map(({ label }) => ({ start_id: label, text: "Verified " + label }));
  const result = await executeUpstreamContextTool("fold", { conversationId, changes }, store, config);
  assert.equal(result.isError, undefined, result.text);
  assert.equal(JSON.parse(result.text).folded.length, 4);
});

test("ignored fold invitations retain upstream deadlines across Gemini replays", async t => {
  const { state, contents, send } = await fixture(t);
  const notices = [0];
  for (let step = 1; step <= 15; step++) {
    const pair = round("ignored-" + step);
    pair[1].parts[0].functionResponse.response.output = "short evidence";
    contents.push(...pair);
    const notice = send().stageFoldNoticeAttached;
    const before = state().foldRejections;
    if (notice) notices.push(step);
    assert.equal(send().stageFoldNoticeAttached, notice);
    assert.deepEqual(state().foldRejections, before);
    if (step % 5 === 1) {
      assert.equal(before.urgentCooldown - state().steps, 4);
      assert.equal(before.noticeCooldown - state().steps, [8, 16, 32][Math.floor(step / 5)]);
    }
  }
  assert.deepEqual(notices, [0, 5, 10, 15]);
});

test("v132 L3 counts requests, evaluations, notices, submissions and bound entries per attachment", async t => {
  const { store, settings, conversationId, contents, ids, call } = await fixture(t);
  const other = await openSpineStore(settings.shadowDir);
  const report = () => applySessionControl(other, settings, conversationId, "status");
  const empty = { requests: 0, evaluations: 0, notices: 0, submissions: 0, commits: 0 };
  const request = (instance, frozen = false, extra = {}) => applyGeminiLocalCuts({
    conversation_id: conversationId, model: "gemini-2.5-pro", provider: "antigravity", contents, ...extra,
  }, { ...settings, frozen }, store, "", Date.now(), undefined, { pid: process.pid, instance });
  try {
    assert.deepEqual((await report()).l3SinceAttach, { ...empty, requests: 1, evaluations: 1, notices: 1 });
    request("first", true, { requestType: "checkpoint" });
    assert.equal((await report()).l3SinceAttach.notices, 1);
    assert.equal(request("first", true).stageFoldNoticeAttached, false);
    assert.deepEqual((await report()).l3SinceAttach, { ...empty, requests: 1 });
    assert.equal(request("first").stageFoldNoticeAttached, true);
    assert.equal(request("first").stageFoldNoticeAttached, true);
    const offered = { ...empty, requests: 3, evaluations: 1, notices: 2 };
    assert.deepEqual((await report()).l3SinceAttach, offered);
    const exec = { transport: "host-tool", callId: "fold-count" };
    const refused = await call("fold", { changes: [] }, exec);
    assert.equal(refused.isError, true);
    assert.deepEqual((await report()).l3SinceAttach, { ...offered, submissions: 1 });
    const changes = ids.slice(0, 2).map(start_id => ({ start_id, text: "Verified report" }));
    const result = await call("replace", { changes }, exec);
    assert.equal(result.isError, undefined, result.text);
    assert.deepEqual((await report()).l3SinceAttach, { ...offered, submissions: 2 });
    const tool = { id: exec.callId, name: "context" };
    contents.push(
      { role: "model", parts: [{ functionCall: { ...tool, args: { action: "replace", changes } } }] },
      { role: "user", parts: [{ functionResponse: { ...tool, response: { output: result.text } } }] },
    );
    assert.equal(request("first").stageFoldsBound, 2);
    assert.equal((await report()).l3SinceAttach.commits, 2);
    assert.equal(request("first").stageFoldsBound, 0);
    assert.equal((await report()).l3SinceAttach.commits, 2);
    request("second", true);
    const reattached = await report();
    assert.deepEqual(reattached.l3SinceAttach, { ...empty, requests: 1 });
    assert.equal(reattached.folds, 2);
  } finally {
    other.close();
  }
});

test("v132 standard stage notice requests verbatim codebooks, schemas and mappings", async t => {
  const { state } = await fixture(t);
  assert.match(state().grant.notice, /verbatim task codebooks\/schemas\/mappings/);
  assert.match(state().grant.notice, /never fabricate missing definitions/);
});

test("#150 displayed range is accepted and still requires every authorized group", async t => {
  const { state, store, conversationId, fold, range } = await fixture(t);
  const saved = state();
  assert.ok(saved.grant.notice.includes(range));
  assert.match(saved.grant.notice, /A\.\.B pass {"start_id":"A","end_id":"B"}/);
  delete saved.grant.entries; // v1.4.1 persisted only the span fingerprints.
  saved.grant.spans.splice(1, 1);
  store.upsertSessionState({ ...store.getSessionState(conversationId), penroStateJson: JSON.stringify(saved) });
  assert.match((await fold()).text, /Protected or stale range.*submit separate changes: r000002, r000006.*1 retry left/);
  assert.equal(store.getSessionState(conversationId).archiveCount, 0);
});

test("the persisted grant reports the actual count and the remaining retry budget", async t => {
  const { state, call, range, ids } = await fixture(t);
  assert.deepEqual(state().grant.entries, [{ label: range, ids }]);
  const tooMany = Array.from({ length: 12 }, () => ({ start_id: ids[0], text: "report" }));
  assert.match((await call("fold", { changes: tooMany })).text, /Expected 1–8 changes \(got 12; submit at most 8 .*1 retry left/);
  assert.match((await call("fold", { changes: [] })).text, /got 0; pass 1–8 .*0 retries left; stage fold is now paused/);
  assert.equal(state().foldRejections.foldPausedForTurn, true);
  assert.equal(state().grant, null);
});

test("#150 shorthand with an empty end_id archives the whole range", async t => {
  const { fold, call } = await fixture(t);
  const result = await fold({ end_id: "" });
  assert.equal(result.isError, undefined, result.text);
  const [target] = JSON.parse(result.text).folded;
  const read = await call("read", { target });
  assert.match(read.text, /report evidence/);
});

test("find and fold preserve text interleaved with calls, including trailing spaces", async t => {
  const { send, contents, call, store, conversationId } = await fixture(t);
  const [first, second] = [contents[1].parts[0], contents[3].parts[0]];
  const replies = [...contents[2].parts, ...contents[4].parts];
  contents.splice(1, 4, {
    role: "model",
    parts: [{ text: "Inspect 🔎   " }, first, { text: "one" }, { text: "two\n" }, second, { text: "tail" }],
  }, { role: "user", parts: replies });
  assert.ok(send().stageFoldNoticeAttached);
  const find = async query => JSON.parse((await call("find", { queries: [query] })).text).matches;
  assert.deepEqual(await find("tail\nexecute_bash"), []);
  assert.deepEqual((await find("Inspect 🔎   \nexecute_bash")).map(row => row.id), ["r000002"]);
  const folded = await call("fold", { changes: [{ start_id: "r000002", text: "Reviewed both commands" }] });
  assert.equal(folded.isError, undefined, folded.text);
  const [ref] = JSON.parse(folded.text).folded;
  const blob = store.getScopedBlob(ref, conversationId, false);
  assert.deepEqual(JSON.parse(blob.metaJson).messages[0].content, [
    { type: "text", text: "Inspect 🔎   " },
    { type: "tool-call", name: "execute_bash", id: "a", arguments: '{"command":"a"}' },
    { type: "text", text: "one\ntwo\n" },
    { type: "tool-call", name: "execute_bash", id: "b", arguments: '{"command":"b"}' },
    { type: "text", text: "tail" },
  ]);
});

test("legacy serialized call suffixes still restore the original assistant text", async t => {
  const { store, conversationId, call } = await fixture(t);
  const session = store.getSessionState(conversationId);
  const groups = JSON.parse(session.surfaceGroupsJson);
  const assistant = groups[1].messages[0];
  assistant.text = 'legacy   \nexecute_bash {"command":"a"}';
  delete assistant.callOffsets;
  store.upsertSessionState({ ...session, surfaceGroupsJson: JSON.stringify(groups) });
  const found = await call("find", { queries: ["legacy   \nexecute_bash"] });
  assert.deepEqual(JSON.parse(found.text).matches.map(row => row.id), ["r000002"]);
});

test("a mixed parallel receipt keeps the following user event as the MCP grant owner", async t => {
  const { send, state, store, conversationId, contents, call, ids } = await fixture(t);
  const [a, ra] = round("parallel-a");
  const [b, rb] = round("parallel-b");
  contents.splice(-1, 1,
    { role: "model", parts: [...a.parts, ...b.parts] },
    { role: "user", parts: [...rb.parts, ...ra.parts, { text: "Continue" }] });
  assert.equal(send().stageFoldNoticeAttached, true);
  const groups = JSON.parse(store.getSessionState(conversationId).surfaceGroupsJson);
  const [work, task] = groups.slice(-2);
  assert.equal(work.complete, false);
  assert.equal(task.complete, false);
  assert.deepEqual(work.messages.slice(1).map(message => message.toolCallId), ["parallel-b", "parallel-a"]);
  assert.deepEqual(task.messages.map(message => message.text), ["Continue"]);
  assert.ok(work.tokens > task.tokens);
  assert.equal(state().grant.userGroupId, "u000011");
  assert.equal(state().grant.userGroupId, task.id);
  const result = await call("fold", { changes: [{ start_id: ids[0], text: "Verified report" }] });
  assert.equal(result.isError, undefined, result.text);
});

test("a persisted mixed user group with leading receipts restores the original grant", async t => {
  const { send, state, store, conversationId, contents, call, ids } = await fixture(t);
  const [step, reply] = round("legacy");
  reply.parts.push({ text: "Continue" });
  contents.splice(-1, 1, step, reply);
  assert.ok(send().stageFoldNoticeAttached);
  const session = store.getSessionState(conversationId);
  const groups = JSON.parse(session.surfaceGroupsJson);
  const [work, task] = groups.slice(-2);
  const saved = state();
  task.messages.unshift(work.messages.pop());
  delete work.eventFps;
  task.id = saved.grant.userGroupId = "u000009";
  store.upsertSessionState({ ...session, surfaceGroupsJson: JSON.stringify(groups), penroStateJson: JSON.stringify(saved) });
  const result = await call("fold", { changes: [{ start_id: ids[0], text: "Verified report" }] });
  assert.equal(result.isError, undefined, result.text);
});

test("#150 malformed shorthand explains how to split the endpoints", async t => {
  const { fold, ids } = await fixture(t);
  assert.match((await fold({ end_id: ids[2] })).text, /Split notice A\.\.B/);
});

for (const callId of ["agy-mcp-external", "unmirrored"]) {
  test("#158 out-of-band fold suppresses only the incompatible route: " + callId, async t => {
    const { state, send, call, fold, store, conversationId } = await fixture(t);
    const exec = { transport: "mcp-direct", callId };
    const before = state().foldRejections;
    assert.match((await fold({}, exec)).text, /out-of-band MCP bridge/);
    assert.equal(store.getSessionState(conversationId).archiveCount, 0);
    assert.equal(state().grant, null);
    assert.deepEqual(state().foldRejections, before);
    assert.equal(send().stageFoldNoticeAttached, false);
    assert.equal((await call("read", { target: "fold:index" }, exec)).isError, undefined);
    const found = await call("find", { queries: ["report evidence"] }, exec);
    assert.ok(JSON.parse(found.text).matches.length);
    assert.equal(send("native").stageFoldNoticeAttached, true);
    assert.equal(send().stageFoldNoticeAttached, false);
  });
}

for (const id of ["agytc-restored", "agy-mcp-ordinary"]) {
  test("#158 the first incompatible tool suppresses notices only on its route: " + id, async t => {
    const { send, contents, state } = await fixture(t);
    contents.splice(-1, 0, ...round(id));
    assert.equal(send().stageFoldNoticeAttached, false);
    assert.equal(state().grant, null);
    assert.equal(state().state.bridgeRoutes.length, 1);
    assert.equal(send("native").stageFoldNoticeAttached, true);
    assert.equal(send().stageFoldNoticeAttached, false);
  });
}

test("#158 synthetic recall suppresses notices across route switches", async t => {
  const { call, send } = await fixture(t);
  const exec = { transport: "mcp-direct", callId: "agy-mcp-recall" };
  await call("read", { target: "fold:index" }, exec);
  assert.equal(send("workbuddy").stageFoldNoticeAttached, true);
  await call("find", { queries: ["evidence"] }, exec);
  assert.equal(send("native").stageFoldNoticeAttached, true);
  assert.equal(send("workbuddy").stageFoldNoticeAttached, false);
  assert.equal(send().stageFoldNoticeAttached, false);
});

test("a projected unfinished tool cannot be replaced with an unrelated MCP invocation", async t => {
  const { store, conversationId, state, contents, send, call, fold } = await fixture(t);
  contents.push(round("still-running")[0]);
  assert.equal(send().stageFoldNoticeAttached, false, "upstream waits for the unfinished tool before another notice");
  const found = await call("find", { queries: ["report evidence"] }, { transport: "host-tool", callId: "other" });
  assert.equal(found.isError, undefined, found.text);
  assert.equal(state().grant, null);
  const result = await fold({}, { transport: "host-tool", callId: "separate-fold" });
  assert.equal(result.text, "Fold must be called alone");
  assert.equal(store.listUnboundStageFolds(conversationId).length, 0);
  assert.equal(store.getSessionState(conversationId).archiveCount, 0);
});

test("Hook-only directory line anchors account for multiline headings and summaries", async t => {
  const { store, settings } = await fixture(t);
  const conversationId = "hook-only-lines";
  const stageTitle = "Inspect\n<logs>";
  const summary = "First line\nSecond line";
  const result = await executeUpstreamContextTool("fold", { conversationId, stageTitle, summary }, store, settings);
  assert.equal(result.isError, undefined, result.text);
  const { folded: [target], directory } = JSON.parse(result.text);
  assert.match(directory, /Inspect logs \[\d+ tok\]/);
  const [, from, to] = directory.match(/#L(\d+)-L(\d+)/);
  const lines = store.getScopedBlob(target, conversationId, false).rawText.split("\n");
  assert.equal(lines.slice(Number(from) - 1, Number(to)).join("\n"), "## " + stageTitle + "\n" + summary);
});

test("#158 a returned sibling consumes the grant without marking a bridge", async t => {
  const { store, conversationId, state, fold, send } = await fixture(t);
  const session = store.getSessionState(conversationId);
  const groups = JSON.parse(session.surfaceGroupsJson);
  const calls = ["agy-mcp-fold", "other"].map(id => ({ id, name: "context", arguments: "{}" }));
  groups.push({
    tool: true, complete: false, toolCallCount: 2,
    messages: [{ role: "assistant", calls }, { role: "tool", toolCallId: "other", text: "ok" }],
  });
  store.upsertSessionState({ ...session, surfaceGroupsJson: JSON.stringify(groups) });
  const result = await fold({}, { transport: "mcp-direct", callId: "agy-mcp-fold" });
  assert.equal(result.text, "Fold must be called alone");
  assert.equal(state().grant, null);
  assert.equal(state().foldRejections.turnFoldRejections, 1);
  assert.equal(send("native").stageFoldNoticeAttached, true);
  assert.equal(send().stageFoldNoticeAttached, true);
});

const reminder = time => user("The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n" +
  "<SYSTEM_MESSAGE>" + time + "</SYSTEM_MESSAGE>");

test("retained system rows split priced ranges and cannot be removed by spanning their endpoints", async t => {
  const { contents, state, send, call, store, conversationId } = await fixture(t);
  contents.splice(3, 0, user("<SYSTEM_MESSAGE>Keep these instructions</SYSTEM_MESSAGE>"));
  assert.equal(send().stageFoldNoticeAttached, true);
  const groups = JSON.parse(store.getSessionState(conversationId).surfaceGroupsJson);
  assert.ok(groups[1].trailingTokens > 0);
  const { grant } = state();
  const [[start_id], , [end_id]] = grant.spans;
  assert.ok(!grant.notice.includes(start_id + ".." + end_id));
  const result = await call("fold", { changes: [{ start_id, end_id, text: "Report" }] });
  assert.match(result.text, /non-contiguous range/);
  assert.equal(store.getSessionState(conversationId).archiveCount, 0);
});

for (const pause of [{ frozen: true }, { enabled: false }]) {
  test("a genuine turn while " + Object.keys(pause)[0] + "=" + Object.values(pause)[0] +
    " clears the turn pause and preserves the rejection streak", async t => {
    const { contents, state, call, store, settings, conversationId } = await fixture(t);
    for (let i = 0; i < 2; i++) assert.ok((await call("fold", { changes: [] })).isError);
    assert.equal(state().foldRejections.foldPausedForTurn, true);
    const replay = () => applyGeminiLocalCuts({
      conversation_id: conversationId, model: "gemini-2.5-pro", provider: "antigravity", contents,
    }, { ...settings, ...pause }, store);
    contents.push(reminder("time"));
    replay();
    assert.equal(state().foldRejections.foldPausedForTurn, true);
    contents.push(user("Computer use activity update"));
    replay();
    const counters = state().foldRejections;
    assert.equal(counters.foldPausedForTurn, false);
    assert.equal(counters.turnFoldRejections, 0);
    assert.equal(counters.consecutiveFoldRejections, 2);
  });
}

test("clock reminders split fold ranges and keep validation retries bound to the genuine user", async t => {
  const { contents, state, send, call } = await fixture(t);
  contents.splice(3, 0, reminder("earlier"));
  contents.push(reminder("time 1"));
  assert.equal(send().stageFoldNoticeAttached, true);
  const { grant } = state();
  assert.equal(grant.userGroupId, "u000009");
  const [[start_id], , [end_id]] = grant.spans;
  assert.ok(!grant.notice.includes(start_id + ".." + end_id));
  const changes = [{ start_id, end_id, text: "Report" }];
  const result = await call("fold", { changes });
  assert.equal(grant.entries.length, 2);
  assert.ok(result.text.includes("submit separate changes: " + grant.entries.map(entry => entry.label).join(", ")));
  assert.match(result.text, /1 retry left/);
  contents.pop();
  contents.push(reminder("time 2"),
    { role: "model", parts: [{ functionCall: { id: "fix", name: "context", args: { action: "fold", changes } } }] },
    { role: "user", parts: [{ functionResponse: { id: "fix", name: "context", response: { error: result.text } } }] });
  assert.equal(send().stageFoldNoticeAttached, true);
  assert.equal(state().grant.retry, true);
  assert.equal(state().grant.userGroupId, grant.userGroupId);
  assert.deepEqual(state().grant.spans, grant.spans);
});

test("subscription context aliases consume the one immediate fold retry", async t => {
  const { contents, state, send, call } = await fixture(t);
  const name = "mcp_lc-probe_spine_context";
  const args = { action: "fold", changes: [] };
  for (const id of ["try1", "try2"]) {
    const result = await call("fold", args, { transport: "host-tool", callId: id });
    assert.equal(result.isError, true);
    contents.push(
      { role: "model", parts: [{ functionCall: { id, name, args } }] },
      { role: "model", parts: [{ functionResponse: { id, name, response: { error: result.text } } }] },
    );
    const attempt = send();
    assert.equal(attempt.stageFoldNoticeAttached, id === "try1");
    if (id === "try1") assert.equal(state().grant.retry, true);
    else assert.equal(state().grant, null);
  }
});

for (const action of ["fold", "find"]) {
  for (const scenario of ["other ID", "trailing clock", "nested", "intervening step"]) {
    test(action + " retry follows only its immediate solo outer receipt: " + scenario, async t => {
      const { contents, state, send, call } = await fixture(t);
      const original = state().grant;
      const nested = scenario === "nested";
      const name = nested ? "run_code" : "mcp_lc-probe_spine_context";
      const args = action === "fold" ? { action, changes: [] } : { action, queries: ["evidence"] };
      const result = await call(action, args, {
        transport: "host-tool", callId: nested ? "try1:inner" : "try1",
        ...(nested ? { rootCallId: "try1", parentToolName: "run_code" } : {}),
      });
      assert.equal(Boolean(result.isError), action === "fold", result.text);
      assert.equal(state().grant.retryOuterCallId, "try1");
      const id = scenario === "other ID" ? "try2" : "try1";
      if (scenario === "intervening step") contents.push(...round("intervening"));
      const response = result.isError ? { error: result.text } : { output: result.text };
      contents.push(
        { role: "model", parts: [{ functionCall: { id, name, args: nested ? { code: "await tools.context()" } : args } }] },
        { role: "model", parts: [{ functionResponse: { id, name, response } }] },
      );
      if (scenario === "trailing clock") contents.push(reminder("later"));
      send();
      const grant = state().grant;
      if (scenario === "other ID" || scenario === "intervening step") {
        assert.notEqual(grant?.retry, true);
      } else {
        assert.equal(grant?.retry, true);
        assert.deepEqual(grant.spans, original.spans);
      }
    });
  }
}

test("a completed alias update cannot be folded alone when that would revive an open todo", async t => {
  const { contents, send, state, call } = await fixture(t);
  for (const [index, status] of [[1, "in_progress"], [3, "completed"]]) {
    const tool = contents[index].parts[0].functionCall;
    tool.name = "update_todo";
    tool.args = { todos: [{ status }] };
    const result = contents[index + 1].parts[0].functionResponse;
    result.name = tool.name;
    delete result.id;
  }
  assert.equal(send().stageFoldNoticeAttached, true);
  assert.ok(state().grant.allowed.includes("r000004"));
  const result = await call("fold", { changes: [{ start_id: "r000004", text: "Done" }] });
  assert.match(result.text, /Unbalanced or non-contiguous range/);
  contents[4].parts[0].functionResponse.response.is_error = true;
  send();
  assert.ok(!state().grant.allowed.includes("r000002"));
});

test("fold groups serialize the same structured output as visible reads", async t => {
  const { contents, send, store, conversationId, call } = await fixture(t);
  contents[2].parts[0].functionResponse.response = { result: "other", content: "primary" };
  contents[3].parts[0].functionCall.id = "a";
  contents[4].parts[0].functionResponse.id = "a";
  contents[4].parts[0].functionResponse.response = { stdout: "out", stderr: "err" };
  send();
  const groups = JSON.parse(store.getSessionState(conversationId).surfaceGroupsJson);
  for (const [index, id, expected] of [[1, "a#S3", "primary"], [2, "a#S5", "out\n[stderr]\nerr"]]) {
    assert.equal(groups[index].messages[1].text, expected);
    assert.ok(!("resultOrdinal" in groups[index].messages[0]));
    const read = await call("read", { target: id });
    assert.equal(read.isError, undefined, read.text);
    assert.equal(JSON.parse(read.text).lines.map(line => line.text).join("\n"), expected);
  }
});
