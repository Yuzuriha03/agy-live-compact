import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyGeminiLocalCuts, executeUpstreamContextTool, loadSettings, openSpineStore,
} from "../dist/agy-live-compact.mjs";

const user = text => ({ role: "user", parts: [{ text }] });
const round = id => [
  { role: "model", parts: [{ functionCall: { id, name: "execute_bash", args: { command: id } } }] },
  { role: "user", parts: [{ functionResponse: {
    id, name: "execute_bash", response: { output: "report evidence\n".repeat(1600) },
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
  return { store, conversationId, state, send, call, fold, ids, range };
}

test("#150 displayed range is accepted and still requires every authorized group", async t => {
  const { state, store, conversationId, fold, range } = await fixture(t);
  const saved = state();
  assert.ok(saved.grant.notice.includes(range));
  assert.match(saved.grant.notice, /A\.\.B pass {"start_id":"A","end_id":"B"}/);
  saved.grant.spans.splice(1, 1);
  store.upsertSessionState({ ...store.getSessionState(conversationId), penroStateJson: JSON.stringify(saved) });
  assert.match((await fold()).text, /Protected or stale range/);
  assert.equal(store.getSessionState(conversationId).archiveCount, 0);
});

test("#150 shorthand with an empty end_id archives the whole range", async t => {
  const { fold, call } = await fixture(t);
  const result = await fold({ end_id: "" });
  assert.equal(result.isError, undefined, result.text);
  const [target] = JSON.parse(result.text).folded;
  const read = await call("read", { target });
  assert.match(read.text, /report evidence/);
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
  assert.equal(send("native").stageFoldNoticeAttached, true);
  assert.equal(send().stageFoldNoticeAttached, true);
});
