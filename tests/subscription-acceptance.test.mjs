import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyGeminiLocalCuts, executeUpstreamContextTool, hydratePenroRuntime, loadSettings, openSpineStore,
} from "../dist/agy-live-compact.mjs";

async function setup(t, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "agy-subscription-test-"));
  const store = await openSpineStore(root);
  const cfg = loadSettings({
    SPINE_SHADOW_DIR: root, SPINE_AUTO_BRIDGE: "0", SPINE_ENGINE: "cloud",
    SPINE_KEEP_ROUNDS: "1", SPINE_KEEP_ROUND_TOKENS: "3000", SPINE_MIN_TOKENS: "3000",
    SPINE_CHUNK_MIN: "600", SPINE_MID_TURN: "0", ...extra,
  });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const id = "subscription-test";
  const send = contents => applyGeminiLocalCuts(
    { conversation_id: id, request: { contents } }, cfg, store, "/v1internal:streamGenerateContent"
  );
  const state = () => store.getSessionState(id);
  const runtime = () => hydratePenroRuntime(cfg, undefined, undefined, undefined, state().penroStateJson);
  return { store, cfg, id, send, state, runtime };
}

const user = text => ({ role: "user", parts: [{ text }] });
const model = text => ({ role: "model", parts: [{ text }] });
function pair(id, output, name = "read_file", args = { Path: id + ".txt" }) {
  // Code Assist 1.6.1 sends BOTH a call and its result with role=model.
  return [
    { role: "model", parts: [{ functionCall: { name, id, args } }] },
    { role: "model", parts: [{ functionResponse: { name, id, response: { output } } }] },
  ];
}

test("model-role responses close their own calls, archive at ingress and do not add assistant steps", async t => {
  const { send, store, id, runtime } = await setup(t);
  const original = "archivable example line\n".repeat(3000);
  const payload = [user("test"), ...pair("large", original)];
  const after = send(payload);
  const last = after.payload.request.contents.at(-1);
  assert.equal(last.role, "model");
  assert.match(last.parts[0].functionResponse.response.output, /\[shadow:ingress:large\]/);
  assert.equal(store.getScopedBlob("ingress:large", id).rawText, original);
  assert.equal(runtime().steps, 1);
  assert.equal(payload.at(-1).parts[0].functionResponse.response.output, original);
});

test("subscription turn-end cut keeps the prefix, replays byte-for-byte and handles rollback", async t => {
  const { send } = await setup(t, { SPINE_STAGE_FOLD: "0" });
  const prefix = user("<USER_REQUEST>Keep constraint 18</USER_REQUEST>");
  const phase = [prefix, ...["a", "b", "c", "d"].flatMap(k => pair(k, ("sample " + k + "\n").repeat(1150)))];
  const original = [...phase, model("reviewed"), user("continue")];
  const first = send(original);
  assert.ok(first.newCuts > 0, first.skipReason);
  assert.equal(JSON.stringify(first.payload.request.contents[0]), JSON.stringify(prefix));
  const cards = JSON.stringify(first.payload.request.contents);
  assert.match(cards, /\[shadow:cut:/);
  const again = send(structuredClone(original));
  assert.equal(again.replayedCuts, first.newCuts);
  assert.equal(JSON.stringify(again.payload.request.contents), cards);
  const rollback = [prefix, ...pair("a", "corrected"), user("new branch")];
  const branch = send(rollback);
  assert.equal(branch.replayedCuts, 0);
  assert.deepEqual(branch.payload.request.contents, rollback);
});

test("subscription fold binds only upon a matching model-role tool receipt", async t => {
  const { send, id, cfg, state, store } = await setup(t, {
    SPINE_MODE: "penro", SPINE_CONTEXT_WINDOW: "21000",
  });
  const phase = [user("task 1"), ...["a", "b", "c"].flatMap(k => pair(k, "evidence\n".repeat(3600))),
    model("reviewed"), user("task 2")];
  assert.equal(send(phase).stageFoldNoticeAttached, true);
  const first = JSON.parse(state().surfaceGroupsJson).find(g => g.tool);
  assert.equal(first.complete, true);
  const args = { action: "fold", changes: [{ start_id: first.id, text: "Evidence reviewed." }] };
  const folded = await executeUpstreamContextTool("fold", { ...args, conversationId: id }, store, cfg);
  assert.equal(folded.isError, undefined, folded.text);
  const result = send([...phase, ...pair("f1", folded.text, "mcp_lc-probe_spine_context", args)]);
  assert.equal(result.stageFoldsBound, 1);
  assert.match(JSON.stringify(result.payload), /<penro_directory>/);
});

test("repeated CONTEXT_SUMMARY at a new position yields once per occurrence, not on resend", async t => {
  const { send } = await setup(t);
  const summary = user("<CONTEXT_SUMMARY>preserved</CONTEXT_SUMMARY>");
  const first = [summary, user("next")];
  assert.equal(send(first).skipReason, "official-compaction-skip-once");
  assert.notEqual(send(first).skipReason, "official-compaction-skip-once");
  const second = [...first, model("done"), summary, user("continue")];
  assert.equal(send(second).skipReason, "official-compaction-skip-once");
  assert.notEqual(send(second).skipReason, "official-compaction-skip-once");
});

test("a mixed attachment is not a stable first-step prefix or an official summary", async t => {
  const { send, state } = await setup(t, { SPINE_FIRST_STEP_PREFIX: "1" });
  const media = { inlineData: { mimeType: "text/plain", data: "YWJj" } };
  for (const text of ["<SYSTEM_MESSAGE>notes</SYSTEM_MESSAGE>", "<CONTEXT_SUMMARY>notes</CONTEXT_SUMMARY>"]) {
    const contents = [user("first task"), { role: "user", parts: [{ text }, media] }];
    assert.deepEqual(send(contents).payload.request.contents, contents);
    assert.equal(state().lastSeenOfficialCompactionFp, "");
  }
});

test("CLI checkpoint and the prefixed system reminder do not create phantom user turns", async t => {
  const { send, state } = await setup(t, { SPINE_MODE: "penro", SPINE_CONTEXT_WINDOW: "30000" });
  const summary = user("<CONTEXT_SUMMARY>Prior work</CONTEXT_SUMMARY>");
  const task = user("<USER_REQUEST>Check results</USER_REQUEST>");
  const reminder = value => user("The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>" + value + "</SYSTEM_MESSAGE>");
  const history = [summary, ...pair("done", "evidence\n".repeat(3500)), model("Done."), task];
  send([...history, reminder("time 1")]);
  const first = state();
  const groups = JSON.parse(first.surfaceGroupsJson);
  assert.deepEqual(groups.map(g => g.kind), ["summary", "work", "work", "user"]);
  assert.equal(groups[1].complete, true);
  send([...history, reminder("time 2")]);
  assert.equal(state().lastTurnAnchorFp, first.lastTurnAnchorFp);
  assert.equal(state().rollingWindowStartStep, first.rollingWindowStartStep);
});

test("1.2.4 honors structured reasoning guards, keeps recall, and resumes on a clean surface", async t => {
  const { send, store, state, cfg, id } = await setup(t, { SPINE_CONTEXT_WINDOW: "32000" });
  const protectedMessage = { role: "model", parts: [{ text: "private thought", thought: true, thoughtSignature: "signed" }] };
  const base = [user("Review this"), ...["a", "b", "c", "d"].flatMap(k => pair(k, ("sample " + k + "\n").repeat(2700)))];
  const history = [...base, protectedMessage, user("Continue")];
  const guarded = send(history);
  assert.equal(guarded.skipReason, "append-only");
  assert.equal(guarded.newCuts, 0);
  assert.equal(guarded.stageFoldNoticeAttached, false);
  assert.deepEqual(guarded.payload.request.contents, history);
  const fold = await executeUpstreamContextTool("fold", { conversationId: id, changes: [] }, store, cfg);
  assert.match(fold.text, /Append-only reasoning guard/);
  const ingress = send([...history, ...pair("long", "incoming output\n".repeat(4200))]);
  assert.match(JSON.stringify(ingress.payload), /shadow:ingress:long/);
  const read = await executeUpstreamContextTool("read", { target: "ingress:long", conversationId: id }, store, cfg);
  assert.match(read.text, /incoming output/);
  const clean = send([...base, model("The word thoughtSignature is quoted here."), user("Next")]);
  assert.ok(clean.newCuts > 0, clean.skipReason);
  assert.equal(JSON.parse(state().penroStateJson).appendOnly, false);
});

test("1.2.4 publishes only backed visible checkpoints in fold:index and disambiguates reused IDs", async t => {
  const { send, store, cfg, id } = await setup(t, { SPINE_STAGE_FOLD: "0" });
  const read = target => executeUpstreamContextTool("read", { conversationId: id, target }, store, cfg);
  const phase = [user("Run"), ...["a","b","c","d"].flatMap(k => pair(k, "tool result\n".repeat(1300))), model("done"), user("Continue")];
  const first = send(phase);
  assert.ok(first.newCuts > 0);
  const index = await read("fold:index");
  assert.match(index.text, /cut:c_[a-f0-9]+/);
  const next = [user("New"), ...pair("same", "first event"), ...pair("same", "second event")];
  send(next);
  assert.match((await read("fold:index")).text, /No visible/);
  const ambiguous = await read("same");
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.text, /same#S3, same#S5/);
  assert.equal(JSON.parse((await read("same#S3#L1")).text).lines[0].text, "first event");
  assert.equal(JSON.parse((await read("same#S5")).text).lines[0].text, "second event");
  assert.equal((await read("same#S4")).isError, true);
  assert.equal((await read("ingress:same#S3")).isError, true);
});

test("1.2.4 recognizes forced route and append-only overrides independently", async t => {
  const { cfg, store, id } = await setup(t, { SPINE_APPEND_ONLY_GUARD: "on", SPINE_TURN_END_MIN_GAIN: "12000" });
  assert.equal(cfg.turnEndMinGain, 12000);
  assert.equal(cfg.appendOnlyReasoningGuard, "on");
  const turn = { session_id: id, provider: "host", api: "responses", model: "gpt-6.2", contents: [user("Inspect")] };
  const check = (payload, mode) => applyGeminiLocalCuts(payload, { ...cfg, appendOnlyReasoningGuard: mode }, store).skipReason;
  assert.equal(check(turn, "auto"), "append-only");
  assert.notEqual(check(turn, "off"), "append-only");
  assert.notEqual(check({ ...turn, api: "gemini" }, "auto"), "append-only");
  assert.equal(check({ ...turn, api: "gemini" }, "on"), "append-only");
});

test("a turn-end gain floor defers an expensive rewrite with headroom and yields to pressure", async t => {
  const { store, cfg } = await setup(t, {
    SPINE_MODE: "classic", SPINE_CONTEXT_WINDOW: "256000", SPINE_KEEP_ROUNDS: "3", SPINE_KEEP_ROUND_TOKENS: "32000",
  });
  const contents = [
    user("prior context\n".repeat(11000)), ...pair("small", "abc def\n".repeat(900), "run_command"),
    ...["a", "b", "c"].flatMap(k => pair(k, "abc def\n".repeat(5600), "run_command")),
    model("completed"), user("next"),
  ];
  for (const engineMode of ["local", "cloud"]) {
    const evaluate = (turnEndMinGain, contextWindow) => applyGeminiLocalCuts({
      conversation_id: "gain-" + engineMode + "-" + turnEndMinGain + "-" + contextWindow,
      model: "gemini-2.5-pro", generationConfig: { maxOutputTokens: 8192 }, contents,
    }, { ...cfg, engineMode, turnEndMinGain, contextWindow }, store);
    assert.ok(evaluate(0, 256000).newCuts > 0);
    const delayed = evaluate(8000, 256000);
    assert.equal(delayed.skipReason, "turn-end-low-gain");
    assert.deepEqual(delayed.payload.contents, contents);
    assert.equal(store.listCuts(delayed.conversationKey).length, 0);
    assert.ok(evaluate(8000, 90000).newCuts > 0);
  }
});
