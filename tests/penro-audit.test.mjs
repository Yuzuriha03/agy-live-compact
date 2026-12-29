import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyGeminiLocalCuts, executeUpstreamContextTool, extractGeminiUsageMetadata,
  hydratePenroRuntime, loadSettings, observeProviderUsage, openSpineStore, serializePenroRuntime,
} from "../dist/agy-live-compact.mjs";
import { PenroSessionController } from "../src/upstream/penro-fold.js";
import { engineConfig, hybridSettings, readSettings } from "../src/upstream/settings.js";
import { importHost } from "./import-host.mjs";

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

test("chunk limits stay independent and only the documented numeric switches change mid-turn and card usage", t => {
  const dir = mkdtempSync(join(tmpdir(), "agy-chunk-limits-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { SPINE_SHADOW_DIR: dir, SPINE_CHUNK_MIN: "2000", SPINE_CHUNK_MAX: "1000" };
  const expected = readSettings({}, env);
  for (const value of ["0", "1", "false", "true", ""]) {
    const cfg = loadSettings({ ...env, SPINE_MID_TURN: value, SPINE_CARD_USAGE: value });
    assert.equal(cfg.chunkMinTokens, expected.chunkMin);
    assert.equal(cfg.chunkMaxTokens, expected.chunkMax);
    assert.equal(cfg.midTurnCut, value !== "0");
    assert.equal(cfg.cardUsage, value === "1");
  }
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
  const { cfg, store, id, runtime, call } = await fixture(t, {
    SPINE_CONTEXT_WINDOW: "80000", SPINE_HEADROOM_TOKENS: "4096", SPINE_THRESHOLD_RATIO: "0.99",
  });
  applyGeminiLocalCuts({
    conversation_id: id,
    request: { contents: history, generationConfig: { maxOutputTokens: 4096 } },
  }, cfg, store);
  assert.equal(runtime().usableWindow, 75904);
  await call("find", { queries: ["evidence"] });
  assert.equal(runtime().usableWindow, 75904);
  // Under default 65536 headroom on an 80k window, v1.4.0 hostPressureLimit caps usableWindow to 14464.
  const capped = await fixture(t, { SPINE_CONTEXT_WINDOW: "80000" });
  applyGeminiLocalCuts({
    conversation_id: capped.id,
    request: { contents: history, generationConfig: { maxOutputTokens: 4096 } },
  }, capped.cfg, capped.store);
  assert.equal(capped.runtime().usableWindow, 14464);
});

test("Hook receipts preserve the issuing reserve and use DSH's total-only usage fallback", async () => {
  const { prepareHookReplay, evaluateHookFoldNotice } = await importHost("hook-fold");
  const model = "gemini-2.5-pro";
  const settings = { activeModel: model, contextWindow: 80000, stageFold: false, appendOnlyReasoningGuard: "off" };
  const route = { model, contextWindow: settings.contextWindow, maxTokens: 4096 };
  const session = { surface: { contentGeneration: 0 } };
  const dsh = new PenroSessionController({ liveConfig: settings }, {}, {}).configure({ session, options: route });
  dsh.observe({ type: "assistant/message", seq: 1, data: {
    message: { content: [], source: { model } }, usage: { totalTokens: 450, outputTokens: 30 },
  } }, session);
  const issued = hydratePenroRuntime(settings, model, route.contextWindow, route.maxTokens);
  const toolCall = { id: "a", name: "read_file", args: { Path: "a.ts" } };
  const transcript = [
    { step_index: 0, type: "USER_INPUT", content: "inspect" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", total_tokens: 450, output_tokens: 30, tool_calls: [toolCall] },
    { step_index: 2, type: "VIEW_FILE", status: "DONE", content: "ok" },
  ];
  for (const name of [model, undefined]) {
    const sess = { conversationId: "receipt", penroStateJson: serializePenroRuntime(issued) };
    const replay = prepareHookReplay({
      settings, model: name, sess, transcriptPath: "unused", input: { stepIdx: 2, toolCall },
      resolved: { text: "ok", isError: false, transcript },
    });
    const notice = evaluateHookFoldNotice({ replay, settings, sess, model: name, outputResult: "ok" });
    const restored = JSON.parse(notice.penroStateJson);
    assert.equal(restored.usableWindow, dsh.policy.cfg.usableWindow);
    for (const key of ["steps", "latest", "latestFromUsage", "lastOutputTokens"]) assert.equal(restored[key], dsh[key]);
    const next = hydratePenroRuntime(settings, model, route.contextWindow, undefined, notice.penroStateJson);
    // Upstream v1.4.0 reserves zero for an omitted output cap.
    assert.equal(next.usableWindow, 80000);
  }
});

test("Hook-only provider switches discard the old Bridge endpoint before recording cache usage", async () => {
  const { prepareHookReplay } = await importHost("hook-fold");
  const settings = {
    activeModel: "custom-model", contextWindow: 80000, stageFold: false, appendOnlyReasoningGuard: "off",
    engineMode: "cloud", engine: "cloud", codeAssistUpstream: "http://127.0.0.1:11434",
  };
  const previous = hydratePenroRuntime(settings, settings.activeModel, 80000, 4096, undefined,
    "wire", { provider: "ollama", codeAssist: true });
  previous.state.provider = "ollama";
  assert.equal(previous.regime, "local");
  const sess = { conversationId: "handoff", penroStateJson: serializePenroRuntime(previous) };
  const toolCall = { id: "a", name: "read_file", args: { Path: "a.ts" } };
  const transcript = [
    { step_index: 0, type: "USER_INPUT", content: "inspect" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 5000,
      cache_read_tokens: 1024, output_tokens: 30, tool_calls: [toolCall] },
    { step_index: 2, type: "VIEW_FILE", status: "DONE", content: "ok" },
  ];
  prepareHookReplay({
    settings, model: settings.activeModel, sess, transcriptPath: "unused",
    input: { stepIdx: 2, toolCall, _meta: { provider: "remote" } },
    resolved: { text: "ok", isError: false, transcript },
  });
  const saved = hydratePenroRuntime(settings, undefined, undefined, undefined, sess.penroStateJson);
  assert.equal(saved.state.provider, "remote");
  assert.equal(saved.regime, "unlisted_cloud");
  assert.equal(saved.observedRequests, 1);
  assert.equal(saved.observedCacheRead, 1024);
  assert.equal(saved.observedCache, true);
  assert.equal(saved.maxTokens, 0);
});

test("a local outbound endpoint preserves KV even when the cloud planner is selected", async t => {
  const { cfg, store } = await fixture(t, {
    SPINE_MODE: "classic", SPINE_ENGINE: "cloud", SPINE_CODE_ASSIST_UPSTREAM: "http://127.0.0.1:11434",
    SPINE_CONTEXT_WINDOW: "1000000", SPINE_MIN_TOKENS: "1000", SPINE_KEEP_ROUNDS: "1", SPINE_KEEP_ROUND_TOKENS: "1000",
  });
  const result = applyGeminiLocalCuts({
    conversation_id: "cloud-planner", request: { contents: history },
  }, cfg, store, "/v1internal:generateContent");
  assert.equal(result.skipReason, "preserve-kv");
  assert.equal(result.newCuts, 0);
});

test("paused provider usage follows DSH through restore", () => {
  for (const flags of [{ frozen: true }, { enabled: false }]) {
    const settings = { activeModel: "gemini-2.5-pro", contextWindow: 80000, ...flags };
    const runtime = hydratePenroRuntime(settings);
    const session = { surface: { contentGeneration: 0 } };
    const dsh = new PenroSessionController({}, flags, {}).configure({ session, options: settings });
    dsh.observe({ type: "assistant/message", data: { message: { content: [] }, usage: { inputTokens: 800, outputTokens: 40 } } }, session);
    observeProviderUsage(runtime, 800, 40);
    const restored = hydratePenroRuntime(settings, undefined, undefined, undefined, serializePenroRuntime(runtime));
    for (const key of ["steps", "latest", "latestFromUsage", "lastOutputTokens"]) assert.equal(restored[key], dsh[key]);
  }
});

test("policy configuration and online feedback survive process boundaries for every preset", async t => {
  const { cfg } = await fixture(t);
  for (const preset of ["latest", "paper-v1", "experimental"]) {
    const settings = { ...cfg, preset, activeWorkHysteresis: 3.25, foldConservatism: "light" };
    const route = { model: "gemini-2.5-pro", contextWindow: cfg.contextWindow, maxTokens: 4000 };
    const dsh = new PenroSessionController({ liveConfig: settings }, { preset }, {});
    dsh.configure({ session: {}, options: route });
    const runtime = hydratePenroRuntime(settings, route.model, route.contextWindow, route.maxTokens);
    for (let i = 0; i < (preset === "experimental" ? 256 : 270); i++) {
      const trial = preset === "experimental" ? runtime.policy.registerOffload() : 0;
      runtime.pending.set("ingress:id-" + i, trial);
    }
    const restored = hydratePenroRuntime(settings, undefined, undefined, undefined, serializePenroRuntime(runtime));
    assert.deepEqual(restored.tier, dsh.tier);
    assert.deepEqual(restored.policy.cfg, dsh.policy.cfg);
    assert.deepEqual(restored.policy.settings, dsh.policy.settings);
    assert.deepEqual(restored.pending, runtime.pending);
    assert.deepEqual(restored.policy.est, runtime.policy.est);
  }
});

test("an earlier delivery never charges the same assistant step twice, while an edited branch proceeds", async t => {
  const { send, state, runtime } = await fixture(t);
  const read = id => pair(id, "view_file", { Path: "src/file.ts" }, "ok");
  const first = [user("Inspect"), ...read("a")];
  const full = [...first, ...read("b")];
  send(first);
  send(full);
  const step = state().stepCountEst;
  const tau = runtime().policy.est.tau;
  send(first);
  send(full);
  assert.equal(state().stepCountEst, step);
  assert.equal(runtime().steps, 2);
  assert.equal(runtime().policy.est.tau, tau);
  send([...first, ...read("c")]);
  assert.equal(runtime().steps, 3);
});

test("a mixed tool response completes its read before the next task clears the turn", async t => {
  const { send, runtime } = await fixture(t);
  const read = id => pair(id, "view_file", { Path: "src/file.ts" }, "ok");
  const [call, receipt] = read("b");
  const first = [user("Inspect"), ...read("a"), call];
  send(first);
  const tau = runtime().policy.est.tau;
  receipt.parts.push({ text: "start another task" });
  send([...first, receipt]);
  assert.notEqual(runtime().policy.est.tau, tau);
  assert.deepEqual([...runtime().lastRead], []);
  assert.deepEqual(runtime().pendingReadSteps, []);
  assert.equal(runtime().observedUserFps.length, 2);
});

test("partial, reordered and split parallel receipts cannot rewind the Bridge or rebill a Hook planner", async t => {
  const { send, runtime, state, id, cfg, store } = await fixture(t);
  const read = key => pair(key, "view_file", { Path: "src/file.ts" }, "ok");
  const [a, ra] = read("a"), [b, rb] = read("b"), [c, rc] = read("c");
  const calls = { role: "model", parts: [...a.parts, ...b.parts] };
  const responses = { role: "user", parts: [...ra.parts, ...rb.parts] };
  const start = [user("inspect"), calls];
  const full = [...start, responses, c, rc];
  const planner = (step_index, message) => ({
    type: "PLANNER_RESPONSE", step_index, status: "DONE", input_tokens: 900, cache_read_tokens: 100,
    output_tokens: 20, tool_calls: message.parts.map(p => p.functionCall),
  });
  const receipt = (step_index, toolCallId) => ({ type: "VIEW_FILE", step_index, toolCallId, status: "DONE", content: "ok" });
  const transcriptPath = join(cfg.shadowDir, "parallel.jsonl");
  writeFileSync(transcriptPath, [
    { type: "USER_INPUT", step_index: 0, content: "inspect" },
    planner(1, calls), receipt(2, "a"), receipt(3, "b"), planner(4, c), receipt(5, "c"),
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const hook = (stepIdx, message) => {
    const cli = fileURLToPath(new URL("../dist/agy-live-compact.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [cli, "hook", "post-tool-use"], {
      env: { ...process.env, SPINE_SHADOW_DIR: cfg.shadowDir, SPINE_MODE: "penro", SPINE_CONTEXT_WINDOW: "30000" },
      input: JSON.stringify({ conversationId: id, transcriptPath, stepIdx, toolCall: message.parts[0].functionCall, result: "ok" }),
      encoding: "utf8", windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
  };
  hook(5, c);
  send(full);
  const first = runtime();
  const count = state().stepCountEst;
  for (const tail of [[ra], [ra, rb], [{ role: "user", parts: [...rb.parts, ...ra.parts] }]]) {
    send([...start, ...tail]);
    send(full);
    assert.equal(state().stepCountEst, count);
  }
  store.releaseGatewayLease(id, state().gatewayActiveUntil);
  hook(2, a);
  hook(5, c);
  assert.equal(runtime().steps, 2);
  assert.equal(runtime().policy.est.tau, first.policy.est.tau);
  assert.equal(runtime().state.promptTokens, 2000);
  assert.equal(runtime().state.cacheReads, 200);
  send([...start, responses, ...read("replacement")]);
  assert.equal(runtime().steps, 3);
});

test("splitting a mixed user or model receipt preserves its task and assistant identity", async t => {
  const { send, runtime, state } = await fixture(t);
  const [a, ra] = pair("a", "read", { path: "a.ts" }, "ok");
  const [b, rb] = pair("b", "read", { path: "b.ts" }, "ok");
  const [c, rc] = pair("c", "read", { path: "c.ts" }, "ok");
  const first = user("go"), second = user("next");
  const mixed = [
    first, a, { role: "user", parts: [...ra.parts, ...second.parts] },
    b, { role: "model", parts: [...rb.parts, ...c.parts] }, rc,
  ];
  send(mixed);
  const count = state().stepCountEst;
  assert.deepEqual([...runtime().lastRead], [["b.ts", 2], ["c.ts", 3]]);
  send([first, a, ra, second, b, rb, c, rc]);
  send(mixed);
  assert.equal(runtime().steps, 3);
  assert.equal(runtime().observedUserFps.length, 2);
  assert.equal(state().stepCountEst, count);
});

test("a corrected failure learns the paired read exactly once, without counting another assistant", async t => {
  const { send, runtime } = await fixture(t);
  const [call, result] = pair("a", "read", { path: ".penro/history.txt" }, "ok");
  const failed = structuredClone(result);
  failed.parts[0].functionResponse.response.isError = true;
  const other = structuredClone(result);
  other.parts[0].functionResponse.id = "other";
  const prefix = [user("go"), call];
  send([...prefix, failed]);
  send([...prefix, other]);
  assert.equal(runtime().policy.est.archiveMisses, 0);
  for (const response of [result, result, failed, result]) {
    send([...prefix, response]);
    assert.equal(runtime().policy.est.archiveMisses, 1);
    assert.equal(runtime().steps, 1);
  }
  const [sibling, ok] = pair("b", "read", { path: ".penro/catalog/page.md" }, "ok");
  const group = { role: "model", parts: [...call.parts, ...sibling.parts] };
  const more = [...prefix, result, group];
  send([...more, ok, failed]);
  assert.equal(runtime().policy.est.archiveMisses, 2);
  send([...more, ok, result]);
  assert.equal(runtime().policy.est.archiveMisses, 2);
});

test("JSON key order preserves the fold decision and every authorized range", async t => {
  const { send, state, runtime, call } = await fixture(t);
  assert.ok(send(history).stageFoldNoticeAttached);
  const before = runtime();
  const reordered = structuredClone(history);
  const { id, name, args } = reordered[1].parts[0].functionCall;
  reordered[1].parts[0].functionCall = { args, name, id };
  const receipt = reordered[2].parts[0].functionResponse;
  reordered[2].parts[0].functionResponse = { response: receipt.response, id, name };
  assert.ok(send(reordered).stageFoldNoticeAttached);
  const after = runtime();
  assert.equal(after.policy.est.stageCalls, before.policy.est.stageCalls);
  assert.equal(after.policy.rentDone, before.policy.rentDone);
  assert.deepEqual(after.grant.spans, before.grant.spans);
  const first = JSON.parse(state().surfaceGroupsJson).find(group => group.tool);
  const result = await call("fold", { changes: [{ start_id: first.id, text: "Verified." }] });
  assert.equal(result.isError, undefined, result.text);
});

test("a delayed prefix cannot spend a grant, and its full history reuses the original decision", async t => {
  const { send, runtime, store, state } = await fixture(t);
  const first = send(history);
  assert.ok(first.stageFoldNoticeAttached);
  const initial = runtime();
  const calls = initial.policy.est.stageCalls;
  observeProviderUsage(initial, initial.meteredRequest.estimated - 100, 20);
  store.upsertSessionState({ ...state(), penroStateJson: serializePenroRuntime(initial) });
  for (const delivery of [history, first.payload.contents]) {
    const replay = send(delivery);
    assert.deepEqual(replay.payload, first.payload);
    assert.equal(runtime().policy.est.stageCalls, calls);
    assert.deepEqual(runtime().grant, initial.grant);
  }
  assert.equal(send(history.slice(0, 3)).stageFoldNoticeAttached, false);
  assert.equal(runtime().grant, null);
  assert.equal(send(history).stageFoldNoticeAttached, true);
  assert.equal(runtime().policy.est.stageCalls, calls);
  assert.deepEqual(runtime().grant, initial.grant);
  send([user("A different task"), ...history.slice(1)]);
  assert.equal(runtime().deferredGrant, undefined);
});

test("a paused turn cannot reactivate an earlier grant after a delayed prefix", async t => {
  const { send, runtime, state, call } = await fixture(t);
  assert.ok(send(history).stageFoldNoticeAttached);
  const calls = runtime().policy.est.stageCalls;
  send(history.slice(0, 3));
  assert.ok(runtime().deferredGrant);
  for (let i = 0; i < 2; i++) assert.ok((await call("fold", { changes: [] })).isError);
  const paused = JSON.parse(state().penroStateJson);
  assert.equal(paused.foldRejections.foldPausedForTurn, true);
  assert.equal(paused.deferredGrant, undefined);
  assert.equal(send(history).stageFoldNoticeAttached, false);
  assert.equal(runtime().grant, null);
  assert.equal(runtime().policy.est.stageCalls, calls);
});

function parallelHistory() {
  const run = id => pair(id, "run_command", { CommandLine: "echo " + id }, ("worker " + id + " log line\n").repeat(1300));
  const [a, ra] = run("a"), [b, rb] = run("b");
  const start = [user("inspect"), { role: "model", parts: [...a.parts, ...b.parts] }];
  const end = [...run("c"), ...run("d"), model("done"), user("continue")];
  const joined = [...start, { role: "user", parts: [...ra.parts, ...rb.parts] }, ...end];
  return { joined, split: [...start, ra, rb, ...end] };
}

test("parallel receipt envelopes preserve event IDs, authorized spans and the exact subsequent fold target", async t => {
  const { send, runtime, call, state } = await fixture(t, { SPINE_INGRESS_OFFLOAD: "0" });
  const { joined, split } = parallelHistory();
  assert.ok(send(joined).stageFoldNoticeAttached);
  const original = runtime();
  const target = JSON.parse(state().surfaceGroupsJson).find(g => g.messages[0]?.calls?.[0]?.id === "c").id;
  assert.equal(target, "r000005");
  assert.ok(original.grant.allowed.includes(target));
  for (const messages of [split, joined, split]) {
    assert.ok(send(messages).stageFoldNoticeAttached);
    assert.deepEqual(runtime().grant, original.grant);
    assert.equal(runtime().policy.est.stageCalls, original.policy.est.stageCalls);
  }
  const changes = [{ start_id: target, text: "Completed C." }];
  const fold = await call("fold", { changes });
  assert.equal(fold.isError, undefined, fold.text);
  const bound = send([...split, ...pair("outer", toolName, { action: "fold", changes }, fold.text)]);
  assert.equal(bound.stageFoldsBound, 1);
  const ids = bound.payload.contents.flatMap(row => row.parts.flatMap(part =>
    part.functionCall ? [part.functionCall.id] : []));
  assert.deepEqual(ids, ["a", "b", "d", "outer"]);
});

test("a parallel grant stays bound to ordered results, attachments, arguments and the issuing user", async t => {
  const { send, runtime } = await fixture(t, { SPINE_INGRESS_OFFLOAD: "0", SPINE_CONTEXT_WINDOW: "25500" });
  const { joined } = parallelHistory();
  send(joined);
  for (const edit of [
    rows => rows[2].parts.reverse(),
    rows => { rows[2].parts[1].functionResponse.response.attachment = { mimeType: "text/plain", data: "QQ==" }; },
    rows => { rows[1].parts[1].functionCall.args.CommandLine = "echo changed"; },
    rows => { rows[2].parts[0].functionResponse.response.output += "edited"; },
  ]) {
    const before = runtime();
    const rows = structuredClone(joined);
    edit(rows);
    send(rows);
    assert.equal(runtime().policy.est.stageCalls, before.policy.est.stageCalls + 1);
    assert.notDeepEqual(runtime().grant?.spans, before.grant.spans);
    send(joined);
  }
  const userFp = runtime().grant.userFp;
  send([...joined.slice(0, -1), user("another task")]);
  assert.notEqual(runtime().grant?.userFp, userFp);
});

test("frozen recall follows current tool positions without archiving additional originals", async t => {
  const { cfg, send, store, id, call } = await fixture(t, { SPINE_MODE: "fusion", SPINE_INGRESS_OFFLOAD: "0" });
  const first = [user("request"), ...pair("repeat", "view_file", { Path: "a.ts" }, "old")];
  send(first);
  const more = [...first, ...pair("repeat", "view_file", { Path: "b.ts" }, "fresh"), user("review")];
  for (const options of [{ frozen: true }, { enabled: false }]) {
    send(more, { ...cfg, ...options });
    assert.match((await call("read", { target: "repeat" })).text, /repeat#S3.*repeat#S5/);
    assert.match((await call("read", { target: "repeat#S5" })).text, /fresh/);
    assert.equal(store.listRawToolResults(id, "repeat").length, 1);
  }
});

test("a delayed parallel group learns reuse at its original step after the newer result arrives", async t => {
  const { send, runtime } = await fixture(t);
  const [read, receipt] = pair("a", "view_file", { Path: "src/file.ts" }, "ok");
  const [bad, failure] = pair("b", "view_file", { Path: "missing.ts" }, "");
  failure.parts[0].functionResponse.response = { value: { kind: "foreground", exitCode: 1 } };
  const batch = { role: "model", parts: [...read.parts, ...bad.parts] };
  const transcript = [user("Inspect"), batch, receipt, ...pair("c", "view_file", { Path: "src/file.ts" }, "ok")];
  send(transcript);
  assert.deepEqual([...runtime().lastRead], [["src/file.ts", 2]]);
  transcript.push(failure);
  send(transcript);
  assert.deepEqual([...runtime().lastRead], [["src/file.ts", 1]]);
  assert.deepEqual(runtime().pendingReadSteps, []);
  const tau = runtime().policy.est.tau;
  send(transcript);
  assert.equal(runtime().policy.est.tau, tau);
  assert.equal(runtime().steps, 2);
});

test("a completed run_code keeps nested read evidence until its sibling settles", async t => {
  const { observeAssistantSteps } = await importHost("../economics/penro-estimators");
  const { cfg } = await fixture(t);
  const runtime = hydratePenroRuntime(cfg);
  const [outer, result] = pair("outer", "run_code", {}, "ok");
  const [sibling, receipt] = pair("second", "read", { path: "other.ts" }, "ok");
  const transcript = [{ role: "model", parts: [...outer.parts, ...sibling.parts] }, result];
  const event = (subCallId, path, isError = false) => ({
    type: "tool/ptc-dispatch",
    data: { rootCallId: "outer", subCallId, name: "read", arguments: { path, encoding: "unused" }, isError },
  });
  const replay = () => observeAssistantSteps(runtime, transcript, ["one", "two"], cfg.shadowDir, undefined, undefined,
    [event("a", "nested.ts"), event("b", "missing.ts", true)]);
  replay();
  assert.deepEqual([...runtime.lastRead], []);
  const json = serializePenroRuntime(runtime);
  assert.doesNotMatch(json, /unused|missing\.ts/);
  replay();
  assert.equal(serializePenroRuntime(runtime), json);
  const restored = hydratePenroRuntime(cfg, undefined, undefined, undefined, json);
  observeAssistantSteps(restored, [...transcript, receipt], ["one", "two", "three"], cfg.shadowDir);
  assert.deepEqual([...restored.lastRead], [["nested.ts", 1], ["other.ts", 1]]);
});

test("Hook archives start aging at the issuing Bridge assistant step, without recreating a settled trial", async () => {
  const { deferBridgeToolObservation, observeAssistantSteps } = await importHost("../economics/penro-estimators");
  const cfg = { preset: "latest", activeModel: "gemini-2.5-pro" };
  const transcript = [user("inspect")];
  let runtime = hydratePenroRuntime(cfg);
  const reload = () => { runtime = hydratePenroRuntime(cfg, undefined, undefined, undefined, serializePenroRuntime(runtime)); };
  const send = index => {
    observeAssistantSteps(runtime, transcript, transcript.map((_, i) => String(i)), tmpdir(), index, m => m === transcript[0]);
    reload();
  };
  send(0);
  for (const id of ["first", "second", "settled"]) {
    runtime.pending.set("ingress:" + id, runtime.steps);
    deferBridgeToolObservation(runtime, id, [], true);
  }
  runtime.pending.delete("ingress:settled");
  reload();
  transcript.push(...pair("first", "read", {}, "ok"), ...pair("second", "read", {}, "ok"),
    ...pair("settled", "read", {}, "ok"));
  send();
  send();
  assert.deepEqual([...runtime.pending], [["ingress:first", 1], ["ingress:second", 2]]);
  const horizon = Math.round(runtime.policy.getReuseTau());
  while (transcript.filter(row => row.role === "model").length < horizon) transcript.push(model("wait"));
  send();
  assert.equal(runtime.pending.size, 2);
  transcript.push(model("next"));
  send();
  assert.deepEqual([...runtime.pending], [["ingress:second", 2]]);
  const beforeBatch = runtime.steps;
  runtime.pending.set("ingress:batch", beforeBatch);
  deferBridgeToolObservation(runtime, "batch", [], true);
  transcript.push(...Array.from({ length: horizon }, () => model("wait")), ...pair("batch", "read", {}, "ok"));
  send();
  assert.deepEqual([...runtime.pending], [["ingress:batch", beforeBatch + horizon + 1]]);

  const experimental = hydratePenroRuntime({ ...cfg, preset: "experimental" });
  experimental.pending.set("ingress:first", 42);
  deferBridgeToolObservation(experimental, "first", [], true);
  observeAssistantSteps(experimental, transcript.slice(1, 3), ["first", "reply"], tmpdir());
  assert.equal(experimental.pending.get("ingress:first"), 42);
});

test("a live Bridge lease binds PostToolUse offloads and nested reads to the same wire event", async t => {
  const { send, runtime, id, cfg } = await fixture(t, { SPINE_CONTEXT_WINDOW: "200000" });
  const contents = [user("inspect")];
  send(contents);
  const toolCall = { id: "outer", name: "run_code", args: {} };
  const input = {
    conversationId: id, stepIdx: 2, toolCall, result: "source line\n".repeat(23000),
    ptcDispatches: [{ name: "read_file", subCallId: "ok", arguments: { Path: "src/file.ts" } }],
  };
  const cli = fileURLToPath(new URL("../dist/agy-live-compact.mjs", import.meta.url));
  const hook = () => {
    const result = spawnSync(process.execPath, [cli, "hook", "post-tool-use"], {
      env: { ...process.env, SPINE_SHADOW_DIR: cfg.shadowDir, SPINE_MODE: "penro", SPINE_CONTEXT_WINDOW: "200000" },
      input: JSON.stringify(input), encoding: "utf8", windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const preview = hook().overwriteResult;
  assert.match(preview, /shadow:ingress:outer/);
  assert.equal(runtime().steps, 0);
  contents.push(...pair("outer", "run_code", {}, preview));
  send(contents);
  hook();
  send(contents);
  assert.equal(runtime().steps, 1);
  assert.equal(runtime().pending.get("ingress:outer"), 1);
  assert.deepEqual([...runtime().lastRead], [["src/file.ts", 1]]);
});

test("Bridge consumes scoped Hook nested reads once, regardless of which side gets the receipt first", async () => {
  const { deferBridgeToolObservation, observeAssistantSteps } = await importHost("../economics/penro-estimators");
  const cfg = { preset: "latest", activeModel: "gemini-2.5-pro" };
  const read = (subCallId, path, rootCallId = "outer", isError = false) => ({
    type: "tool/ptc-dispatch",
    data: { name: "read", rootCallId, subCallId, arguments: { path, encoding: "private" }, isError },
  });
  const evidence = [read("a", "first.ts"), read("b", "failed.ts", "outer", true), read("c", "foreign.ts", "foreign")];
  for (const order of ["hook", "assistant", "receipt", "failure", "interrupted"]) {
    const rows = [user("inspect")];
    let runtime = hydratePenroRuntime(cfg);
    const reload = () => {
      const json = serializePenroRuntime(runtime);
      assert.doesNotMatch(json, /private|failed\.ts|foreign\.ts/);
      runtime = hydratePenroRuntime(cfg, undefined, undefined, undefined, json);
    };
    const send = index => {
      observeAssistantSteps(runtime, rows, rows.map((_, i) => String(i)), tmpdir(), index, m => !!m.parts[0].text);
      reload();
    };
    const hook = () => {
      deferBridgeToolObservation(runtime, "outer", evidence, false, tmpdir(), 2);
      reload();
    };
    send(0);
    const [call, reply] = pair("outer", "run_code", {}, "ok");
    if (order === "failure") reply.parts[0].functionResponse.response.isError = true;
    if (order !== "assistant" && order !== "receipt") hook();
    if (order === "interrupted") {
      rows.push(user("again"));
      send(1);
    }
    rows.push(call);
    send();
    if (order === "assistant") hook();
    assert.deepEqual([...runtime.lastRead], []);
    rows.push(reply);
    send();
    if (order === "receipt") hook();
    if (order !== "interrupted") hook();
    send();
    const expected = ["failure", "interrupted"].includes(order) ? [] : [["first.ts", 1]];
    assert.deepEqual([...runtime.lastRead], expected, order);
    rows.push(...pair("outer", "run_code", {}, "ok"));
    send();
    assert.deepEqual([...runtime.lastRead], expected, order + " reused ID");
  }
});

test("nested Hook receipts survive a Bridge handoff and cannot follow a reused ID into another turn", async () => {
  const { deferBridgeToolObservation, observeAssistantSteps } = await importHost("../economics/penro-estimators");
  const cfg = { preset: "latest", activeModel: "gemini-2.5-pro" };
  const rows = [user("first"), ...pair("outer", "run_code", {}, "ok")];
  const evidence = [{
    type: "tool/ptc-dispatch",
    data: { name: "read", rootCallId: "outer", subCallId: "a", arguments: { path: ".penro/history.txt" } },
  }];
  let runtime = hydratePenroRuntime(cfg);
  const send = (userIndex, dispatches, stepIdx) => {
    observeAssistantSteps(runtime, rows, rows.map((_, i) => String(i)), tmpdir(), userIndex,
      message => !!message.parts[0].text, dispatches, undefined, stepIdx);
    runtime = hydratePenroRuntime(cfg, undefined, undefined, undefined, serializePenroRuntime(runtime));
  };
  send(0, evidence, 2);
  assert.equal(runtime.state.archiveMissCount, 1);
  send();
  const hook = step => deferBridgeToolObservation(runtime, "outer", evidence, false, tmpdir(), step);
  hook(2);
  assert.equal(runtime.state.archiveMissCount, 1);
  rows.push(user("next"));
  send(3);
  hook(2);
  rows.push(...pair("outer", "run_code", {}, "ok"));
  send();
  assert.equal(runtime.state.archiveMissCount, 1);
  hook(5);
  hook(5);
  assert.equal(runtime.state.archiveMissCount, 2);
  rows.push(...pair("outer", "run_code", {}, "ok"));
  send();
  send(undefined, evidence, 7);
  send(undefined, evidence, 7);
  assert.equal(runtime.state.archiveMissCount, 3);
});

test("a genuine user boundary drops earlier reads and retires late results on first replay", async t => {
  const { send, runtime } = await fixture(t);
  const [late, receipt] = pair("late", "view_file", { Path: "late.ts" }, "ok");
  const transcript = [
    user("First"), ...pair("again", "view_file", { Path: "old.ts" }, "ok"), late,
    user("Second"), receipt, ...pair("again", "view_file", { Path: "new.ts" }, "ok"),
  ];
  send(transcript);
  assert.deepEqual([...runtime().lastRead], [["new.ts", 3]]);
  assert.deepEqual(runtime().pendingReadSteps, []);
  send([...transcript, user("<EPHEMERAL_MESSAGE>clock</EPHEMERAL_MESSAGE>")]);
  assert.deepEqual([...runtime().lastRead], [["new.ts", 3]]);
  send([user("<EPHEMERAL_MESSAGE>clock</EPHEMERAL_MESSAGE>"), ...transcript]);
  assert.deepEqual([...runtime().lastRead], [["new.ts", 3]]);
  assert.equal(runtime().steps, 3);
});

test("unfreezing never replays tool reads from the paused interval", async t => {
  const { cfg, send, runtime } = await fixture(t);
  const transcript = [user("Start"), ...pair("before", "view_file", { Path: "before.ts" }, "ok")];
  send(transcript);
  transcript.push(...pair("during", "view_file", { Path: "during.ts" }, "ok"));
  send(transcript, { ...cfg, frozen: true });
  transcript.push(...pair("after", "view_file", { Path: "after.ts" }, "ok"));
  send(transcript);
  assert.equal(runtime().steps, 2);
  assert.deepEqual([...runtime().lastRead], [["after.ts", 2]]);
});

test("identical call IDs and model payloads belong to the prompt in a replacement transcript", async t => {
  const { send, runtime } = await fixture(t);
  const [read, result] = pair("same", "view_file", { absolutePath: "src/with spaces.ts" }, "ok");
  const failure = structuredClone(result);
  failure.parts[0].functionResponse.response = { isError: true };
  send([user("First"), read, failure]);
  assert.deepEqual([...runtime().lastRead], []);
  const next = [user("Second"), read, result];
  send(next);
  send(next);
  assert.equal(runtime().steps, 2);
  assert.deepEqual([...runtime().lastRead], [["src/with spaces.ts", 2]]);
});

test("policy pressure latches follow window and pricing changes while cache evidence stays with its route", async t => {
  const { cfg: baseCfg } = await fixture(t, { SPINE_HEADROOM_TOKENS: "0" });
  const cfg = { ...baseCfg, auto: false };
  const first = hydratePenroRuntime(cfg, "gemini-2.5-pro", 1_000_000, 8192);
  first.observedCache = true;
  first.policy.lastUrgentHeadroom = 800;
  first.policy.lastCliffHeadroom = 1200;
  const json = serializePenroRuntime(first);
  const same = hydratePenroRuntime(cfg, "gemini-2.5-pro", 1_000_000, 8192, json);
  assert.equal(same.policy.lastUrgentHeadroom, 800);
  assert.equal(same.policy.lastCliffHeadroom, 1200);
  const newLimit = hydratePenroRuntime(cfg, "gemini-2.5-pro", 1_000_000, 16384, json);
  assert.equal(newLimit.policy.lastUrgentHeadroom, undefined);
  assert.equal(newLimit.policy.lastCliffHeadroom, 1200);
  const switched = hydratePenroRuntime(cfg, "gemini-4-flash", 1_000_000, 8192, json);
  assert.equal(switched.policy.lastCliffHeadroom, undefined);
  assert.equal(switched.policy.lastUrgentHeadroom, 800);
  assert.equal(switched.observedCache, false);
  const returned = hydratePenroRuntime(cfg, first.model, 1_000_000, 8192, serializePenroRuntime(switched));
  assert.equal(returned.observedCache, true);
  const legacy = JSON.parse(json);
  delete legacy.observedCacheRoutes;
  const endpoint = { provider: "antigravity", codeAssist: true };
  const oldReceipt = hydratePenroRuntime(cfg, undefined, undefined, undefined, JSON.stringify(legacy));
  assert.equal(oldReceipt.observedCache, true);
  const newWire = hydratePenroRuntime(cfg, first.model, 1_000_000, 8192, JSON.stringify(legacy), "wire", endpoint);
  assert.equal(newWire.observedCache, false);
  newWire.observedCache = true;
  const saved = serializePenroRuntime(newWire);
  assert.equal(saved.includes(cfg.codeAssistUpstream), false);
  assert.equal(hydratePenroRuntime(cfg, undefined, undefined, undefined, saved).observedCache, true);
  const other = hydratePenroRuntime(cfg, first.model, 1_000_000, 8192, saved, "wire", { ...endpoint, provider: "other" });
  assert.equal(other.observedCache, false);
  const local = { ...cfg, engineMode: "cloud", codeAssistUpstream: "http://127.0.0.1:11434" };
  const redirected = hydratePenroRuntime(local, first.model, 1_000_000, 8192, saved, "wire", endpoint);
  assert.equal(redirected.observedCache, false);
  assert.equal(redirected.regime, "local");
  assert.equal(hydratePenroRuntime(cfg, first.model, 1_000_000, 8192, serializePenroRuntime(redirected), "wire", endpoint).observedCache, true);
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

test("native compaction retains the step number of a pending suffix read", async t => {
  const { send, runtime } = await fixture(t);
  const [read, result] = pair("a", "view_file", { Path: "keep.ts" }, "ok");
  const tail = [user("Inspect"), read];
  send([user("Start"), model("Prepared"), ...tail]);
  assert.equal(runtime().steps, 2);
  const retained = [user("# Resuming from a compaction\nDone."), ...tail];
  send(retained);
  send([...retained, result]);
  assert.equal(runtime().steps, 2);
  assert.deepEqual([...runtime().lastRead], [["keep.ts", 2]]);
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
      const silent = action === "find" && original.decision.urgent;
      assert.equal(outcome.stageFoldNoticeAttached, n === 1 && !silent, "attempt " + n);
      if (n === 1) {
        assert.equal(runtime().grant.retry, true);
        assert.deepEqual(runtime().grant.spans, original.spans);
      } else assert.equal(runtime().grant, null);
    }
  });
}
