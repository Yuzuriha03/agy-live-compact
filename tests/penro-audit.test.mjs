import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  applyGeminiLocalCuts, executeUpstreamContextTool, extractGeminiUsageMetadata,
  hydratePenroRuntime, loadSettings, observeProviderUsage, openSpineStore, serializePenroRuntime,
} from "../dist/agy-live-compact.mjs";
import { PenroSessionController } from "../src/upstream/penro-fold.js";
import { engineConfig, hybridSettings, readSettings } from "../src/upstream/settings.js";

const user = text => ({ role: "user", parts: [{ text }] });
const model = text => ({ role: "model", parts: [{ text }] });
const toolName = "mcp_agy-live-compact_spine_context";
const pair = (id, name, args, output) => [
  { role: "model", parts: [{ functionCall: { id, name, args } }] },
  { role: "user", parts: [{ functionResponse: { id, name, response: { output } } }] },
];
const history = [
  user("Report findings"),
  ...pair("a", "run_command", { command: "collect" }, "evidence A\n".repeat(3100)),
  ...pair("b", "run_command", { command: "inspect" }, "evidence B\n".repeat(3100)),
  ...pair("c", "run_command", { command: "verify" }, "evidence C\n".repeat(3100)),
  model("Checks complete"),
  user("What should we do next?"),
];

async function fixture(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agy-penro-audit-"));
  const cfg = loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro", SPINE_CONTEXT_WINDOW: "30000", ...extra });
  const store = await openSpineStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const id = "case";
  const state = () => store.getSessionState(id);
  const runtime = () => hydratePenroRuntime(cfg, undefined, undefined, undefined, state().penroStateJson);
  const send = (contents, settings = cfg) => applyGeminiLocalCuts({ conversation_id: id, contents }, settings, store);
  const call = (action, args = {}, settings = cfg) =>
    executeUpstreamContextTool(action, { conversationId: id, ...args }, store, settings);
  return { id, store, cfg, send, call, state, runtime };
}

test("settings: shared configuration agrees with DSH for zero, numeric strings and empty environment values", t => {
  const dir = mkdtempSync(join(tmpdir(), "agy-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const val of ["", "0", "15", "7500"]) {
    const env = { SPINE_SHADOW_DIR: dir, SPINE_KEEP_ROUNDS: val, SPINE_INGRESS_MIN_TOKENS: val,
      SPINE_RETAIN_TOKENS: val, SPINE_HEADROOM_TOKENS: val, SPINE_CHUNK_MIN: val };
    const settings = loadSettings(env);
    const basic = readSettings({}, env);
    const engine = engineConfig({}, env);
    assert.equal(settings.keepRounds, basic.keepRounds);
    assert.equal(settings.ingressMinTokens, hybridSettings({}, env).ingressMinTokens);
    assert.equal(settings.chunkMinTokens, basic.chunkMin);
    assert.equal(settings.headroomTokens, engine.headroomTokens);
    assert.equal(settings.retainTokens, engine.retainTokens);
  }
});

test("usage: prompt baseline falls back to total minus completion, including thoughts", () => {
  const usage = extractGeminiUsageMetadata(JSON.stringify({
    usageMetadata: { totalTokenCount: 500, candidatesTokenCount: 350, thoughtsTokenCount: 25 },
  }));
  assert.deepEqual(usage, { promptTokens: 125, outputTokens: 375 });
});

test("read: reject ill-typed paging, count only successful recall, and require a cut header", async t => {
  const { store, id, call, state, cfg } = await fixture(t);
  const input = { conversationId: id, toolName: "read_file", rawText: "original", kind: "ingress", refId: "ingress:test" };
  assert.ok(store.saveBlob(input).ok);
  assert.ok(store.saveBlob({ ...input, refId: "cut:missing", kind: "cut" }).ok);
  const before = state().recallCount;
  for (const args of [{ offset: "1" }, { limit: 0 }, { column: 1.1 }, { query: 1 }, { offset: 2 }]) {
    assert.equal((await call("read", { target: "ingress:test", ...args })).isError, true, JSON.stringify(args));
  }
  assert.equal((await call("read", { target: "cut:missing" })).isError, true);
  assert.equal((await call("read", { target: "missing" })).isError, true);
  assert.equal((await call("read", { target: "ingress:test" }, { ...cfg, standDown: true })).isError, true);
  assert.equal(state().recallCount, before);
  assert.equal(JSON.parse((await call("read", { target: "test" })).text).lines[0].text, "original");
  assert.equal(state().recallCount, before + 1);
});

test("fold: an empty session cannot synthesize a checkpoint or consume an absent grant", async t => {
  const { call, cfg, store } = await fixture(t);
  for (const action of ["fold", "replace"]) {
    const result = await call(action);
    assert.equal(result.isError, true);
    assert.match(result.text, /No current fold notice/);
  }
  assert.equal(store.getStats(cfg).totalBlobs, 0);
});

test("an archive keeps its original byte identity when the host later supplies a canonical ID", async t => {
  const { store, id, call } = await fixture(t);
  const refId = "cut:c_verified";
  const from = "derived-key";
  const rawText = "# spine-session " + from + "\noriginal lines";
  assert.ok(store.saveBlob({ refId, conversationId: from, kind: "cut", toolName: "read_file", rawText }).ok);
  store.bindSessionAlias(from, id);
  assert.equal(store.getScopedBlob(refId, id, false).rawText, rawText);
  assert.equal(JSON.parse((await call("read", { target: refId })).text).lines[0].text, "original lines");
});

test("first-step prefix leaves dynamic context and changed snapshots in place", async t => {
  const { send } = await fixture(t, { SPINE_FIRST_STEP_PREFIX: "1" });
  const task = user("Check logs");
  const rules = user("<SYSTEM_MESSAGE>Static rules</SYSTEM_MESSAGE>");
  const time = user("<EPHEMERAL_MESSAGE>09:00</EPHEMERAL_MESSAGE>");
  assert.deepEqual(send([task, rules, time]).payload.contents, [rules, task, time]);
  const changed = [task, user("<SYSTEM_MESSAGE>New rules</SYSTEM_MESSAGE>"), time];
  assert.deepEqual(send(changed).payload.contents, changed);
});

test("an unrelated function response cannot complete a protected tool group", async t => {
  const { send, state } = await fixture(t);
  const sample = structuredClone(history);
  sample[2].parts[0].functionResponse.id = "unrelated";
  send(sample);
  const firstWork = JSON.parse(state().surfaceGroupsJson).find(g => g.tool);
  assert.equal(firstWork.complete, false);
});

test("provider completion reserve survives MCP hydration for the last priced request", async t => {
  const { cfg, store, id, runtime, call } = await fixture(t, { SPINE_CONTEXT_WINDOW: "80000" });
  applyGeminiLocalCuts({
    conversation_id: id,
    request: { contents: history, generationConfig: { maxOutputTokens: 4096 } },
  }, cfg, store);
  assert.equal(runtime().usableWindow, 75904);
  await call("find", { queries: ["evidence"] });
  assert.equal(runtime().usableWindow, 75904);
});

test("notice: repeated wire sends are idempotent, repeated assistant messages at different positions are separate steps", async t => {
  const { send, runtime, state } = await fixture(t);
  const contents = [user("Start"), model("OK"), user("Next"), model("OK"), user("End")];
  send(contents);
  assert.equal(runtime().steps, 2);
  const first = state();
  send(structuredClone(contents));
  const replay = state();
  assert.equal(replay.stepCountEst, first.stepCountEst);
  assert.equal(replay.penroStateJson, first.penroStateJson);
});

test("history longer than 256 model events does not relearn an old step on every request", async t => {
  const { send, runtime } = await fixture(t, { SPINE_CONTEXT_WINDOW: "200000" });
  const contents = [user("Start"), ...Array.from({ length: 275 }, (_, i) => model("event " + i)), user("Continue")];
  send(contents);
  send(contents);
  assert.equal(runtime().steps, 275);
  send([...contents, model("event 275")]);
  assert.equal(runtime().steps, 276);
});

test("native compaction clears stale provider usage and authorization like DSH onNativeCompacted", async t => {
  const { send, runtime, store, state } = await fixture(t);
  assert.ok(send(history).stageFoldNoticeAttached);
  const prior = runtime();
  observeProviderUsage(prior, 80000, 222);
  store.upsertSessionState({ ...state(), penroStateJson: serializePenroRuntime(prior) });
  const baseline = new PenroSessionController({}, {}, {});
  baseline.policy = prior.policy;
  baseline.latest = prior.latest;
  baseline.latestFromUsage = true;
  baseline.lastOutputTokens = prior.lastOutputTokens;
  baseline.onNativeCompacted();
  send([user("# Resuming from a compaction\nDone."), user("Continue")]);
  const after = runtime();
  for (const field of ["latestFromUsage", "latest", "lastOutputTokens", "grant"]) {
    assert.equal(after[field], baseline[field], field);
  }
});

test("literal marker in quoted documentation or model prose does not trigger native cooldown", async t => {
  const { send, state } = await fixture(t, { SPINE_MODE: "fusion" });
  send([user("Start")]);
  send([user("Start"), model("Example: # Resuming from a compaction"), user("Explain <compacted-summary> in the docs")]);
  assert.equal(state().lastSeenOfficialCompactionFp, "");
});

for (const action of ["find", "fold"]) {
  test("one immediate retry after " + action + " preserves the original allowed ranges", async t => {
    const { call, send, runtime } = await fixture(t);
    let contents = history;
    assert.ok(send(contents).stageFoldNoticeAttached);
    const original = runtime().grant;
    const args = action === "find" ? { queries: ["evidence"] } : { changes: [] };
    for (const n of [1, 2]) {
      const result = await call(action, args);
      assert.equal(Boolean(result.isError), action === "fold");
      contents = [...contents, ...pair("outer" + n, toolName, { action, ...args }, result.text)];
      const outcome = send(contents);
      assert.equal(outcome.stageFoldNoticeAttached, n === 1, "attempt " + n);
      if (n === 1) {
        assert.equal(runtime().grant.retry, true);
        assert.deepEqual(runtime().grant.spans, original.spans);
      } else assert.equal(runtime().grant, null);
    }
  });
}
