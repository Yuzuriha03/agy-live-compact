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

test("one parallel assistant step with three staggered receipts spends one step of the rolling budget", async t => {
  const { send, state } = await setup(t, { SPINE_STAGE_FOLD: "0" });
  const pairs = ["a", "b", "c"].map(key => pair(key, "output"));
  const contents = [user("go"), { role: "model", parts: pairs.map(([call]) => call.parts[0]) }];
  for (const [, result] of pairs) {
    contents.push(result);
    send(contents);
    assert.equal(state().stepCountEst, 1);
  }
  send([...contents, ...pair("d", "ok"), ...pair("e", "ok")]);
  assert.equal(state().stepCountEst, 3);
});

test("ephemeral host reminders preserve new ingress eligibility and duplicated previews keep their own occurrence", async t => {
  const { send, store, id, cfg } = await setup(t, { SPINE_STAGE_FOLD: "0", SPINE_MODE: "penro" });
  const history = [user("go"), ...pair("repeat", "original\n".repeat(20000))];
  const result = send([...history, user("<EPHEMERAL_MESSAGE>time</EPHEMERAL_MESSAGE>")]);
  const preview = result.payload.request.contents[2].parts[0].functionResponse.response.output;
  assert.match(preview, /shadow:ingress:repeat/);
  send([...history, ...pair("repeat", "different"), ...pair("repeat", preview)]);
  const read = async target => JSON.parse((await executeUpstreamContextTool(
    "read", { target, conversationId: id }, store, cfg)).text);
  assert.equal((await read("repeat#S3")).totalLines, 20001);
  assert.equal((await read("repeat#S5")).lines[0].text, "different");
  assert.equal((await read("repeat#S7")).totalLines, preview.split("\n").length);
});

test("subscription turn-end cut keeps the prefix, replays byte-for-byte and handles rollback", async t => {
  const { send, cfg, id, store } = await setup(t, { SPINE_STAGE_FOLD: "0" });
  const prefix = user("<USER_REQUEST>Keep constraint 18</USER_REQUEST>");
  const phase = [prefix, ...["a", "b", "c", "d"].flatMap(k => pair(k, ("sample " + k + "\n").repeat(1150))),
    ...pair("recent", "exit code 0", "run_command", { CommandLine: "check" })];
  const original = [...phase, model("reviewed"), user("continue")];
  for (const message of original) {
    const part = message.parts[0];
    if (part.functionCall) part.thoughtSignature = "signed-" + part.functionCall.id;
    if (message.role === "model" && part.text) part.thoughtSignature = "signed-text";
  }
  const snapshot = structuredClone(original);
  const first = send(original);
  assert.ok(first.newCuts > 0, first.skipReason);
  assert.ok(first.afterTokens < first.beforeTokens);
  assert.deepEqual(original, snapshot);
  assert.deepEqual(first.payload.request.contents.slice(-4), snapshot.slice(-4));
  assert.equal(JSON.stringify(first.payload.request.contents[0]), JSON.stringify(prefix));
  const cards = JSON.stringify(first.payload.request.contents);
  assert.match(cards, /\[shadow:cut:/);
  const again = send(structuredClone(original));
  assert.equal(again.replayedCuts, first.newCuts);
  assert.equal(JSON.stringify(again.payload.request.contents), cards);
  for (const options of [{ frozen: true }, { enabled: false }, { localCut: false }]) {
    const payload = { conversation_id: id, request: { contents: original } };
    const replay = applyGeminiLocalCuts(payload, { ...cfg, ...options }, store);
    assert.equal(replay.newCuts, 0);
    assert.equal(replay.replayedCuts, first.newCuts);
    assert.deepEqual(replay.payload.request.contents, first.payload.request.contents);
    const edit = structuredClone(payload);
    edit.request.contents[2].parts[0].functionResponse.response.output = "edited";
    assert.equal(applyGeminiLocalCuts(edit, { ...cfg, ...options }, store).replayedCuts, 0);
  }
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
  phase[1].parts[0].thoughtSignature = "signed-call";
  phase.at(-2).parts[0].thoughtSignature = "signed-text";
  const admission = send(phase);
  assert.equal(admission.stageFoldNoticeAttached, true);
  assert.deepEqual(admission.payload.request.contents.slice(0, -1), phase);
  assert.equal(admission.payload.request.contents.at(-1).role, "user");
  assert.match(admission.payload.request.contents.at(-1).parts[0].text, /^<live_compact_notice>/);
  const first = JSON.parse(state().surfaceGroupsJson).find(g => g.tool);
  assert.equal(first.complete, true);
  const args = { action: "fold", changes: [{ start_id: first.id, text: "Evidence reviewed." }] };
  const folded = await executeUpstreamContextTool("fold", { ...args, conversationId: id }, store, cfg);
  assert.equal(folded.isError, undefined, folded.text);
  const contents = [...phase, ...pair("f1", folded.text, "mcp_lc-probe_spine_context", args)];
  const result = send(contents);
  assert.equal(result.stageFoldsBound, 1);
  assert.match(JSON.stringify(result.payload), /<penro_directory>/);
  const changedTask = [user("unrelated task"), ...contents.slice(1)];
  const other = applyGeminiLocalCuts({ conversation_id: id, request: { contents: changedTask } },
    { ...cfg, frozen: true }, store);
  assert.equal(other.replayedCuts, 0);
  assert.deepEqual(other.payload.request.contents, changedTask);
  for (const options of [{ stageFold: false }, { frozen: true }, { enabled: false }]) {
    const replay = applyGeminiLocalCuts({ conversation_id: id, request: { contents } }, { ...cfg, ...options }, store);
    assert.equal(replay.stageFoldsBound, 0);
    assert.equal(replay.stageFoldNoticeAttached, false);
    assert.equal(replay.replayedCuts, 1);
    assert.match(JSON.stringify(replay.payload), /<penro_directory>/);
  }
});

test("a successful fold receipt for an edited range cannot be applied by replaying an old branch", async t => {
  const { send, id, cfg, state, store } = await setup(t, {
    SPINE_MODE: "penro", SPINE_CONTEXT_WINDOW: "21000",
  });
  const history = [user("review"), ...["a", "b", "c"].flatMap(k => pair(k, "evidence\n".repeat(3600))),
    model("reviewed"), user("continue")];
  assert.equal(send(history).stageFoldNoticeAttached, true);
  const first = JSON.parse(state().surfaceGroupsJson).find(group => group.tool);
  const args = { action: "fold", changes: [{ start_id: first.id, text: "Reviewed." }] };
  const folded = await executeUpstreamContextTool("fold", { ...args, conversationId: id }, store, cfg);
  assert.equal(folded.isError, undefined, folded.text);
  const receipt = pair("f1", folded.text, "mcp_lc-probe_spine_context", args);
  const edited = structuredClone(history);
  edited[2].parts[0].functionResponse.response.output = "different evidence";
  assert.equal(send([...edited, ...receipt]).stageFoldsBound, 0);
  assert.equal(store.listUnboundStageFolds(id).length, 0);
  assert.equal(send([...history, ...receipt]).stageFoldsBound, 0);
});

test("repeated CONTEXT_SUMMARY at a new position yields once per occurrence, not on resend", async t => {
  const { send, state, store, runtime } = await setup(t, { SPINE_MIN_TOKENS: "1" });
  const summary = user("<CONTEXT_SUMMARY>preserved</CONTEXT_SUMMARY>");
  const first = [summary, user("next")];
  assert.equal(send(first).skipReason, "official-compaction-skip-once");
  assert.notEqual(send(first).skipReason, "official-compaction-skip-once");
  const withClock = [user("<EPHEMERAL_MESSAGE>time</EPHEMERAL_MESSAGE>"), ...first];
  const legacy = state();
  legacy.lastSeenOfficialCompactionFp = "0:" + legacy.lastSeenOfficialCompactionFp.split(":").at(-1);
  store.upsertSessionState(legacy);
  assert.notEqual(send(withClock).skipReason, "official-compaction-skip-once");
  assert.notEqual(send(first).skipReason, "official-compaction-skip-once");
  const second = [...first, model("done"), summary, user("continue")];
  assert.equal(send(second).skipReason, "official-compaction-skip-once");
  assert.notEqual(send(withClock).skipReason, "official-compaction-skip-once");
  assert.notEqual(send(second).skipReason, "official-compaction-skip-once");
  assert.equal(runtime().state.nativeCompactions, 2);
});

test("small and over-gate requests preserve the one-pass checkpoint skip for eligible maintenance", async t => {
  const { send, state } = await setup(t, { SPINE_BIG_GATE: "16000" });
  const summary = user("<CONTEXT_SUMMARY>prior work</CONTEXT_SUMMARY>");
  const next = user("Continue");
  assert.match(send([summary, next]).skipReason, /^below-threshold/);
  assert.equal(state().skipNextCutForOfficialCompaction, true);
  const turn = n => [summary, next, ...pair("a", "result\n".repeat(n)), model("done"), user("again")];
  assert.equal(send(turn(12000)).skipReason, "above-big-gate");
  assert.equal(state().skipNextCutForOfficialCompaction, true);
  assert.equal(send(turn(3000)).skipReason, "official-compaction-skip-once");
  assert.equal(state().skipNextCutForOfficialCompaction, false);
});

test("turn-end pressure, rewrite and provider rebase exclude the next user request", async t => {
  const { store, cfg } = await setup(t, { SPINE_BIG_GATE: "16000", SPINE_STAGE_FOLD: "0" });
  const completed = [user("task"), ...["a", "b", "c", "d"].flatMap(k => pair(k, ("sample " + k + "\n").repeat(1150))), model("done")];
  const run = (id, prompt) => {
    const result = applyGeminiLocalCuts({ session_id: id, contents: [...completed, prompt] }, cfg, store);
    assert.ok(result.newCuts > 0, result.skipReason);
    assert.deepEqual(result.payload.contents.at(-1), prompt);
    return store.listCuts(id).map(cut => [cut.savedTokens, cut.rewriteTokens]);
  };
  assert.deepEqual(run("large", user("next prompt ".repeat(11000))), run("small", user("next")));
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
  assert.deepEqual(groups.map(g => g.kind), ["summary", "work", "work", "user", "user"]);
  assert.equal(groups.at(-1).genuineUser, false);
  assert.notEqual(groups.at(-2).genuineUser, false);
  assert.equal(groups[1].complete, true);
  send([...history, reminder("time 2")]);
  assert.equal(state().lastTurnAnchorFp, first.lastTurnAnchorFp);
  assert.equal(state().rollingWindowStartStep, first.rollingWindowStartStep);
  assert.equal(state().stepCountEst, first.stepCountEst);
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
    }, { ...cfg, engineMode, billingMode: "metered", headroomTokens: 8192, turnEndMinGain, contextWindow }, store);
    assert.ok(evaluate(0, 256000).newCuts > 0);
    const delayed = evaluate(8000, 256000);
    assert.equal(delayed.skipReason, "turn-end-low-gain");
    assert.deepEqual(delayed.payload.contents, contents);
    assert.equal(store.listCuts(delayed.conversationKey).length, 0);
    assert.ok(evaluate(8000, 100000).newCuts > 0);
  }
});
