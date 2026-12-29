import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { importHost } from "./import-host.mjs";
import {
  applyGeminiLocalCuts, applySessionControl, effectiveSessionSettings, executeUpstreamContextTool,
  hydratePenroRuntime, loadSettings, openSpineStore, serializePenroRuntime, sessionStatus, startSpineBridge,
} from "../dist/agy-live-compact.mjs";

const bundle = fileURLToPath(new URL("../dist/agy-live-compact.mjs", import.meta.url));

test("first-step cache receipts stay separate across direct, inherited and nested subagents and compaction", async t => {
  const { dir, env, id, store, settings } = await fixture(t);
  const config = { ...settings, firstStepPrefix: true };
  const old = process.env.SPINE_SHADOW_DIR;
  process.env.SPINE_SHADOW_DIR = dir;
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ firstStepPrefix: true, stageFold: false }));
  const sent = [];
  const usage = [[100, 50], [900, 810], [300, 30], [200, 100], [800, 80], [600, 420], [500, 250]];
  const target = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    sent.push(JSON.parse(body));
    const [promptTokenCount, cachedContentTokenCount] = usage.shift();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ usageMetadata: { promptTokenCount, cachedContentTokenCount, candidatesTokenCount: 2 } }));
  });
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  const bridge = await startSpineBridge({ port: 0, codeAssistUpstream: "http://127.0.0.1:" + target.address().port });
  const hook = (child, parent, seeded = false) => execFileSync(process.execPath, ["--no-warnings", bundle, "hook", "session-start"], {
    env, windowsHide: true, input: JSON.stringify({
      conversationId: child, parentConversationId: parent, origin: "subagent", subagentName: child, isSeeded: seeded,
    }),
  });
  const user = text => ({ role: "user", parts: [{ text }] });
  const send = async (conversation_id, contents = [user("Inspect"), user("<SYSTEM_MESSAGE>Shared rules</SYSTEM_MESSAGE>")]) => {
    const result = await fetch("http://127.0.0.1:" + bridge.address().port + "/v1internal:generateContent", {
      method: "POST", body: JSON.stringify({ conversation_id, model: "gemini-2.5-pro", contents }),
    });
    await result.text();
    assert.equal(result.status, 200);
  };
  try {
    await send(id);
    assert.match(sent[0].contents[0].parts[0].text, /Shared rules/);
    hook("first", id);
    hook("second", id);
    hook("seeded", id, true);
    hook("nested", "first");
    hook("first", id);
    await send("first");
    await send("second");
    await send("nested");
    const status = details => applySessionControl(store, config, id, "status", undefined, { dock: true, details });
    const collapsed = await status(false);
    assert.equal(collapsed.firstStepPrefix.cacheReadTokens, 50);
    assert.equal(collapsed.childCount, 3);
    assert.equal(collapsed.children, undefined);
    const expanded = await status(true);
    assert.deepEqual(expanded.children.map(row => [row.name, row.state, row.cacheReadTokens]), [
      ["first", "observed", 810], ["second", "observed", 30], ["seeded", "inherited", undefined],
    ]);
    assert.equal(expanded.measuredPromptTokens, 100);
    await send(id, [user("<CONTEXT_SUMMARY>replaced</CONTEXT_SUMMARY>"), user("resume")]);
    await send(id, [user("<CONTEXT_SUMMARY>replaced</CONTEXT_SUMMARY>"), user("resume"), { role: "model", parts: [{ text: "ok" }] }]);
    const after = await status(false);
    assert.equal(after.afterCompact.cacheReadTokens, 80);
    assert.equal(after.afterCompact.measuredPromptTokens, 800);
    assert.equal(after.firstStepPrefix.cacheReadTokens, 50);
    assert.equal(after.nativeCompactions, 1);
    assert.equal(after.prefixOptimization.state, "resume");
    await send("seeded");
    assert.equal(sent.at(-1).contents[0].parts[0].text, "Inspect");
    assert.deepEqual(sessionStatus(store, config, "seeded").firstStepPrefix, { state: "inherited" });
  } finally {
    bridge.closeAllConnections();
    await new Promise(resolve => bridge.close(resolve));
    target.close();
    if (old === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = old;
  }
});

test("task-only usage survives a synchronous snapshot and dock poll without promoting a settings change", async t => {
  const { store, settings, id } = await fixture(t);
  const { recordStepUsage, firstStepCommit } = await importHost("first-step");
  const user = text => ({ role: "user", parts: [{ text }] });
  const rules = "<SYSTEM_MESSAGE>Shared rules</SYSTEM_MESSAGE>";
  const change = "<USER_SETTINGS_CHANGE>New model</USER_SETTINGS_CHANGE>";
  const commit = row => firstStepCommit([user("Inspect"), row], id, false, JSON.stringify);
  assert.equal(commit(user(rules)).hostCount, 1);
  assert.equal(commit(user(rules + "\n" + change)), null);
  assert.equal(commit({ role: "user", parts: [{ text: rules }, { text: change }] }), null);

  const incomplete = {};
  recordStepUsage(incomplete, { cacheReadTokens: 70 }, false);
  assert.equal(incomplete.firstStep.measuredPromptTokens, null);
  const config = { ...settings, firstStepPrefix: true };
  store.upsertSessionState({ ...store.getSessionState(id), stepCountEst: 1 });
  store.updateCheckpoint(id, state => {
    recordStepUsage(state, { inputTokens: 20, cacheReadTokens: 70, cacheWriteTokens: 10 }, false);
  });
  store.recordCut({
    cutId: "first", conversationKey: id, savedTokens: 50, rewriteTokens: 0, createdAt: 1, triggerType: "turn-end",
    startMsgFp: "start", endMsgFp: "end", cardText: "", pointerOnly: true, stepEndSeq: 0,
  });
  const sync = sessionStatus(store, config, id);
  const dock = await applySessionControl(store, config, id, "status", undefined, { dock: true });
  for (const status of [sync, dock]) {
    assert.deepEqual(status.firstStepPrefix, { state: "absent" });
    assert.deepEqual(status.prefixOptimization.firstUsage, { cacheReadTokens: 70, measuredPromptTokens: 100 });
  }
  const disabled = sessionStatus(store, { ...config, firstStepPrefix: false }, id);
  assert.equal(disabled.prefixOptimization, undefined);
  assert.equal(disabled.firstStepPrefix, undefined);
});

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "agy-session-"));
  const env = { ...process.env, GEMINI_HOME: join(dir, "home"), SPINE_SHADOW_DIR: dir };
  const settings = loadSettings(env);
  const store = await openSpineStore(dir);
  const id = "session.a";
  for (const name of [id, "sessiona"]) store.upsertSessionState(store.getSessionState(name));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return { dir, env, store, settings, id };
}

const request = (id, callId = "large") => ({
  conversation_id: id,
  contents: [
    { role: "user", parts: [{ text: "summarize" }] },
    { role: "model", parts: [{ functionCall: { id: callId, name: "read_file", args: { Path: "data" } } }] },
    { role: "user", parts: [{ functionResponse: {
      id: callId, name: "read_file", response: { output: "verbatim sample line\n".repeat(4500) },
    } }] },
  ],
});

test("only reapplying the current preset leaves a pending fold intact", async t => {
  const { id, settings, store } = await fixture(t);
  const command = (action, value) => applySessionControl(store, settings, id, action, value);
  await command("preset", "latest");
  for (const action of ["enable", "unfreeze", "freeze", "disable"]) {
    await command(action);
    store.savePendingStageFold({
      foldId: "command-" + action, conversationId: id, stageTitle: "", summary: "", directoryXml: "",
      userSectionsJson: "[]", plansJson: "[]", bound: false, createdAt: Date.now(),
    });
    await command("preset", "latest");
    assert.equal(store.listUnboundStageFolds(id).length, 1);
    await command(action);
    assert.equal(store.listUnboundStageFolds(id).length, 0, action);
  }
});

test("session freeze persists, isolates IDs, cancels pending changes and still permits recall", async t => {
  const { id, settings, store, dir } = await fixture(t);
  const first = applyGeminiLocalCuts(request(id), settings, store);
  assert.match(JSON.stringify(first.payload), /shadow:ingress:large/);
  store.savePendingStageFold({
    foldId: "paused-fold", conversationId: id, stageTitle: "", summary: "", directoryXml: "",
    userSectionsJson: "[]", plansJson: "[]", bound: false, createdAt: Date.now(),
  });
  const preset = await applySessionControl(store, settings, id, "preset", "experimental");
  assert.equal(preset.preset, "experimental");
  const frozen = await applySessionControl(store, settings, id, "freeze");
  assert.equal(frozen.frozen, true);
  assert.equal(frozen.offloads, 1);
  assert.equal(store.listUnboundStageFolds(id).length, 0);
  assert.equal(effectiveSessionSettings(settings, "sessiona").frozen, false);
  assert.equal(effectiveSessionSettings(settings, "sessiona").preset, "latest");
  const payload = request(id, "unchanged");
  const outcome = applyGeminiLocalCuts(payload, settings, store);
  assert.equal(outcome.skipReason, "frozen");
  assert.deepEqual(outcome.payload, request(id, "unchanged"));
  assert.equal(store.getScopedBlob("ingress:unchanged", id, false), undefined);
  const read = await executeUpstreamContextTool("read", { conversationId: id, target: "ingress:large#L1" }, store, settings);
  assert.equal(JSON.parse(read.text).lines[0].text, "verbatim sample line");
  const fold = await executeUpstreamContextTool("fold", { conversationId: id, changes: [] }, store, settings);
  assert.match(fold.text, /frozen/);
  const reopened = await openSpineStore(dir);
  try {
    const status = sessionStatus(reopened, settings, id);
    assert.equal(status.frozen, true);
    assert.equal(status.preset, "experimental");
    assert.equal((await applySessionControl(reopened, settings, id, "unfreeze")).frozen, false);
    assert.match(JSON.stringify(applyGeminiLocalCuts(payload, settings, reopened).payload), /shadow:ingress:unchanged/);
    await assert.rejects(applySessionControl(reopened, settings, "unknown", "freeze"), /Unknown/);
    await assert.rejects(applySessionControl(reopened, settings, id, "preset", "unknown"), /Unknown preset/);
  } finally { reopened.close(); }
});

test("exact user commands and CLI share state, embedded quotations do not change it", async t => {
  const { env, id, store, settings } = await fixture(t);
  const hook = lastUserInput => JSON.parse(execFileSync(process.execPath,
    ["--no-warnings", bundle, "hook", "pre-invocation"], {
      input: JSON.stringify({ conversationId: id, hookEventName: "PreInvocation", lastUserInput }),
      encoding: "utf8", env, windowsHide: true,
    }));
  assert.deepEqual(hook("Show the syntax of /live-compact freeze"), {});
  assert.equal(sessionStatus(store, settings, id).frozen, false);
  assert.match(JSON.stringify(hook("/live-compact preset paper-v1")), /paper-v1/);
  const cli = (...command) => JSON.parse(execFileSync(process.execPath,
    ["--no-warnings", bundle, "cli", "session", id, ...command, "--json"], { encoding: "utf8", env, windowsHide: true }));
  assert.equal(cli("status").preset, "paper-v1");
  assert.equal(cli("freeze").frozen, true);
  assert.equal(cli("preset", "vnext").preset, "latest");
  assert.equal(sessionStatus(store, settings, id).frozen, true);
  hook("/live-compact unfreeze");
  assert.equal(sessionStatus(store, settings, id).frozen, false);
  assert.equal(cli("disable").enabled, false);
  const message = hook("/live-compact status").injectSteps[0].systemMessage.systemMessage;
  assert.match(message, /^Live Compact \{\n/);
  assert.equal(JSON.parse(message.slice("Live Compact ".length)).enabled, false);
  hook("/live-compact enable");
  assert.equal(cli("status").enabled, true);
});

test("legacy controls, session enablement, freeze and inherited presets are independent", async t => {
  const { dir, id, settings, store } = await fixture(t);
  const change = (action, value) => applySessionControl(store, settings, id, action, value);
  await change("freeze");
  const folder = join(dir, "sessiona");
  const file = join(folder, readdirSync(folder).find(name => name.startsWith("controls-")));
  writeFileSync(file, JSON.stringify({ frozen: true, preset: "paper-v1" }));
  assert.equal((await change("status")).enabled, true);
  assert.equal((await change("disable")).frozen, true);
  assert.equal((await change("unfreeze")).enabled, false);
  const disabled = await change("status");
  assert.equal(disabled.preset, "paper-v1");
  assert.equal(disabled.presetOverride, true);
  const payload = request(id, "disabled");
  assert.deepEqual(applyGeminiLocalCuts(payload, settings, store).payload, request(id, "disabled"));
  assert.equal(store.getScopedBlob("ingress:disabled", id, false), undefined);
  const inherited = await change("preset", "inherit");
  assert.equal(inherited.presetOverride, false);
  assert.equal(inherited.preset, settings.preset);
  assert.equal(inherited.enabled, false);
  const changed = { ...settings, preset: "experimental" };
  assert.equal(sessionStatus(store, changed, id).preset, "experimental");
  assert.equal(sessionStatus(store, settings, "sessiona").enabled, true);
  await change("freeze");
  assert.equal((await change("enable")).frozen, true);
  await assert.rejects(change("disable", "unexpected"), /Usage/);
  assert.equal((await change("status")).enabled, true);
});

test("reopening a session restores layer savings and measured usage without crossing session IDs", async t => {
  const { dir, id, settings, store } = await fixture(t);
  const session = store.getSessionState(id);
  const runtime = hydratePenroRuntime(settings, "gemini-4-neon", 123456);
  Object.assign(runtime.state, { peakTokens: 2900, cacheReads: 600, promptTokens: 2400, nativeCompactions: 2 });
  session.penroStateJson = serializePenroRuntime(runtime);
  session.totalTokensEst = 2400;
  store.upsertSessionState(session);
  for (const [conversationId, savedTokens] of [[id, 300], ["sessiona", 17]]) {
    assert.ok(store.saveBlob({
      conversationId, refId: "ingress:shared", kind: "ingress", toolName: "bash",
      rawText: "result", meta: { savedTokens },
    }).ok);
  }
  for (const [cutId, triggerType, savedTokens] of [
    ["cut_a", "turn-end", 50], ["fold_b", "stage-fold", 100], ["fold_ack_b", "stage-fold", 100],
  ]) {
    store.recordCut({
      cutId, conversationKey: id, savedTokens, rewriteTokens: 0, createdAt: 1, triggerType,
      startMsgFp: "start", endMsgFp: "end", cardText: "", pointerOnly: true, stepEndSeq: 0,
    });
  }
  const reopened = await openSpineStore(dir);
  try {
    const status = sessionStatus(reopened, { ...settings, contextWindow: 0 }, id);
    assert.deepEqual(status.savedByLayer, { offloads: 300, cuts: 50, folds: 100 });
    assert.equal(status.savedTokens, 450);
    assert.equal(status.folds, 1);
    assert.equal(status.window, 123456);
    assert.equal(status.activeTokens, 2400);
    assert.equal(status.peakTokens, 2900);
    assert.equal(status.cacheReadTokens, 600);
    assert.equal(status.measuredPromptTokens, 2400);
    assert.equal(status.cacheHitRate, 0.25);
    assert.equal(status.nativeCompactions, 2);
    const other = sessionStatus(reopened, settings, "sessiona");
    assert.deepEqual(other.savedByLayer, { offloads: 17, cuts: 0, folds: 0 });
    assert.equal(other.measuredPromptTokens, null);
    assert.equal(other.cacheReadTokens, null);
  } finally { reopened.close(); }
});

test("DSH restores ledger pages once and prices a split drain across subsequent appends", async t => {
  const { settings, store, id } = await fixture(t);
  const session = store.getSessionState(id);
  session.stepCountEst = 1;
  session.penroStateJson = serializePenroRuntime(hydratePenroRuntime(settings, "gemini-4-neon-high"));
  store.upsertSessionState(session);
  const record = (i, savedTokens = 10) => ({
    cutId: "cut_" + i, conversationKey: id, savedTokens, rewriteTokens: 250,
    createdAt: 1, triggerType: "turn-end", startMsgFp: "a", endMsgFp: "b",
    cardText: "checkpoint", pointerOnly: false, stepEndSeq: i,
  });
  store.bindStageFold("batch", Array.from({ length: 1025 }, (_, i) => record(i)));
  const pages = [];
  const source = store.cutHistory.bind(store);
  t.mock.method(store, "listCuts", () => { throw Error("status must not read card text"); });
  t.mock.method(store, "cutHistory", key => {
    const history = source(key);
    return { ...history, read(from, to) {
      pages.push([from, to]);
      return history.read(from, to);
    } };
  });
  const status = (dock = true) => applySessionControl(store, settings, id, "status", undefined, { dock });
  const first = await status();
  assert.equal(first.restoring, true);
  assert.equal(first.sessionId, id);
  assert.equal("savedTokens" in first, false);
  assert.deepEqual(pages, []);
  store.recordCut(record(1025, 500));
  store.upsertSessionState({ ...session, totalTokensEst: 321 });
  const [again, command] = await Promise.all([status(), status(false)]);
  assert.equal(again.restoring, true);
  assert.deepEqual(pages, [[0, 1024], [1024, 1025], [1025, 1026]]);
  assert.equal(command.cuts, 1026);
  assert.equal(command.activeTokens, 321);
  assert.equal(command.savedByLayer.cuts, 10750);
  assert.equal(command.sessionTotals, true);
  assert.equal((await status()).estimatedSavingsUsd, 10750 * 0.15 / 1e6);
  store.recordCut({ ...record(1026), cutId: "fold_ack_hidden" });
  const updated = await status();
  assert.equal(updated.cuts, 1026);
  assert.equal(updated.savedByLayer.cuts, 10750);
  assert.equal(sessionStatus(store, settings, id).estimatedSavingsUsd, updated.estimatedSavingsUsd);
  assert.deepEqual(pages, [[0, 1024], [1024, 1025], [1025, 1026]]);
});

test("incomplete ledger pages publish no partial totals and only an explicit command retries", async t => {
  const { settings, store, id } = await fixture(t);
  store.upsertSessionState({ ...store.getSessionState(id), stepCountEst: 1 });
  let broken = true;
  let reads = 0;
  t.mock.method(store, "cutHistory", () => ({
    count: 1025, lastId: 1025, includesPrefix: previous => previous.count === 1025,
    read(from, to) {
      reads++;
      if (broken && from === 1024) return [];
      return Array.from({ length: to - from }, () => ({
        triggerType: "stage-fold", savedTokens: 2, rewriteTokens: 0, createdAt: 1,
      }));
    },
  }));
  const status = dock => applySessionControl(store, settings, id, "status", undefined, { dock });
  const first = await status(false);
  assert.equal(first.sessionTotals, false);
  assert.equal(first.folds, 0);
  assert.equal(first.estimatedSavingsUsd, null);
  assert.equal((await status(true)).sessionTotals, false);
  assert.equal(reads, 2);
  broken = false;
  const restored = await status(false);
  assert.equal(restored.sessionTotals, true);
  assert.equal(restored.folds, 1025);
  assert.equal(restored.foldCallCount, 1);
  assert.equal((await status(true)).savedByLayer.folds, 2050);
  assert.equal(reads, 4);
});

test("a mixed AGY tool step only contributes successful reads after matching receipts", async t => {
  const { settings, id, store } = await fixture(t);
  const call = (name, ref, Path) => ({ functionCall: { name, id: ref, args: { Path } } });
  const reply = (name, ref, response) => ({ functionResponse: { name, id: ref, response } });
  const contents = [
    { role: "user", parts: [{ text: "inspect" }] },
    { role: "model", parts: [
      call("view_file", "ok", "dir/ok.txt"), call("view_file", "fail", "dir/missing.txt"),
      call("write_file", "write", "dir/edited.txt"),
    ] },
  ];
  const send = () => applyGeminiLocalCuts({ conversation_id: id, contents }, settings, store);
  const state = () => JSON.parse(store.getSessionState(id).penroStateJson);
  send();
  assert.deepEqual(state().lastRead, []);
  contents.push({ role: "model", parts: [
    reply("view_file", "ok", { output: "data" }), reply("view_file", "fail", { error: "missing" }),
    reply("write_file", "write", { output: "complete" }),
  ] });
  send();
  assert.deepEqual(state().lastRead, [["dir/ok.txt", 1]]);
  send();
  assert.equal(state().steps, 1);
  assert.equal(state().pendingReadSteps.length, 0);
});

test("history previews stay read-only until a verified Hook or Bridge takeover", async t => {
  const { settings, store, id, env } = await fixture(t);
  const panel = (action = "status", selected = id, config = settings) =>
    applySessionControl(store, config, selected, action, undefined, { dock: true });
  store.saveBlob({
    conversationId: id, refId: "ingress:old", kind: "ingress", toolName: "read",
    rawText: "history only", meta: { savedTokens: 40 },
  });
  const before = store.getSessionState(id);
  const unmanaged = { ...settings, standDown: true };
  assert.deepEqual(await panel("status", id, unmanaged), {
    sessionId: id, managed: false, showStatusPill: false, reason: "other-compaction-engine",
  });
  await assert.rejects(panel("enable", id, unmanaged), /yielded/);
  assert.deepEqual(await panel(), { sessionId: id, cold: true });
  await assert.rejects(panel("disable"), /not active/);
  await assert.rejects(panel("status", id, { ...settings, showStatusPill: false }), /Unknown/);
  assert.deepEqual(store.getSessionState(id), before);

  const counts = { requests: 4, evaluations: 3, notices: 2, submissions: 1, commits: 1 };
  const attach = attachment => store.updateCheckpoint(id, state => { state.l3 = { attachment, counts }; });
  attach("hook");
  const live = await panel();
  assert.equal(live.sessionTotals, true);
  assert.equal(live.savedTokens, 40);
  assert.equal("l3SinceAttach" in live, false);
  assert.deepEqual(sessionStatus(store, settings, id).l3SinceAttach, counts);
  assert.equal((await panel("freeze")).frozen, true);
  attach("detached");
  assert.deepEqual(await panel(), { sessionId: id, cold: true });
  const history = await applySessionControl(store, { ...settings, firstStepPrefix: true }, id,
    "status", undefined, { dock: true, details: true });
  assert.equal(history.prefixOptimization.state, "history");
  await assert.rejects(panel("unfreeze"), /not active/);
  assert.equal(effectiveSessionSettings(settings, id).frozen, true);
  const hook = event => execFileSync(process.execPath, ["--no-warnings", bundle, "hook", event], {
    env, input: JSON.stringify({ conversationId: id, lastUserInput: "resume" }), windowsHide: true,
  });
  hook("pre-invocation");
  assert.equal((await panel()).frozen, true);
  assert.equal(store.updateCheckpoint(id, state => state.l3.attachment), "hook");
  assert.deepEqual(sessionStatus(store, settings, id).l3SinceAttach,
    { requests: 0, evaluations: 0, notices: 0, submissions: 0, commits: 0 });
  attach("new-bridge");
  hook("session-start");
  assert.equal(store.updateCheckpoint(id, state => state.l3.attachment), "new-bridge");
  assert.deepEqual(sessionStatus(store, settings, id).l3SinceAttach, counts);
  assert.equal((await panel("unfreeze")).frozen, false);
  store.bindSessionAlias("stale", id);
  await assert.rejects(panel("disable", "stale"), /selection has changed/);
  assert.equal((await panel()).enabled, true);
});

test("MCP Apps session controls require the owning view, validate drafts, and preserve unrelated settings", async t => {
  const { env, id, dir, store } = await fixture(t);
  const file = join(dir, "settings.json");
  writeFileSync(file, JSON.stringify({ mode: "penro", custom: "keep", archive: { penroPreset: "paper-v1" } }));
  delete env.SPINE_LOCAL_CUT;
  const child = spawn(process.execPath, ["--no-warnings", bundle, "mcp"], {
    stdio: ["pipe", "pipe", "ignore"], env: { ...env, SPINE_GATEWAY_PORT: "64533" }, windowsHide: true,
  });
  const done = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let seq = 0;
  const rpc = async (method, params = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id: ++seq }) + "\n");
    const answer = JSON.parse((await lines.next()).value);
    assert.equal(answer.id, seq);
    return answer;
  };
  try {
    await rpc("initialize", { capabilities: { extensions: {
      "io.modelcontextprotocol/ui": {}, "com.google.antigravity/ui": { entrypoints: ["aux_pane", "global"] },
    } } });
    const tools = (await rpc("tools/list")).result.tools;
    const pane = tools.find(t => t.name === "session_panel");
    assert.equal(pane.title, "Live Compact");
    assert.equal(tools.filter(t => t._meta?.ui?.resourceUri).length, 1);
    assert.deepEqual(pane._meta["com.google.antigravity/ui"].entrypoints.map(e => e.type), ["global", "aux_pane"]);
    assert.equal((await rpc("resources/list")).result.resources.length, 1);
    assert.ok(!tools.some(t => t.name === "bridge_switch"));
    assert.deepEqual(pane._meta.ui.visibility, ["app"]);
    const html = (await rpc("resources/read", { uri: pane._meta.ui.resourceUri })).result.contents[0].text;
    assert.doesNotMatch(html, /role="switch"/);
    assert.match(html, /id="cfg-ui-locale"/);
    assert.equal(html.match(/id="stat-savings"/g)?.length, 1);
    const catalogs = JSON.parse(html.match(/const CATALOGS = (.+);/)[1]);
    const languages = JSON.parse(html.match(/const LOCALE_NATIVE_NAMES = (.+);/)[1]);
    assert.equal(Object.keys(languages).length, 30);
    assert.deepEqual(Object.keys(catalogs).sort(), Object.keys(languages).sort());
    const placeholders = text => (text.match(/\{\w+\}/g) ?? []).sort();
    for (const [locale, messages] of Object.entries(catalogs)) {
      for (const [key, source] of Object.entries(catalogs.en)) {
        assert.ok(messages[key]?.trim(), locale + "." + key);
        assert.deepEqual(placeholders(messages[key]), placeholders(source), locale + "." + key);
      }
    }
    const viewId = html.match(/const viewId = "([^"]+)";/)[1];
    const call = async (args = {}, meta) => rpc("tools/call", {
      name: "session_control", arguments: { viewId, ...args }, _meta: meta,
    });
    const control = { action: "freeze", sessionId: id };
    assert.equal((await call({ ...control, viewId: "invalid" })).result.isError, true);
    assert.equal((await call(control, { conversationId: id })).error.code, -32601);
    assert.equal((await call(control, { conversationId: "" })).error.code, -32601);
    assert.equal((await call(control, { "agy-live-compact": { conversationId: null } })).error.code, -32601);
    assert.ok((await call()).result.structuredContent.sessions.some(row => row.sessionId === id));
    store.saveBlob({
      conversationId: "sessiona", refId: "ingress:old", kind: "ingress", toolName: "read", rawText: "archive",
    });
    const preview = await call({ action: "status", sessionId: "sessiona" });
    assert.deepEqual(preview.result.structuredContent, { sessionId: "sessiona", cold: true });
    assert.equal((await call({ ...control, sessionId: "sessiona" })).result.isError, true);
    assert.equal((await call(control)).result.structuredContent.frozen, true);
    const disabled = (await call({ ...control, action: "disable" })).result.structuredContent;
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.frozen, true);
    const inherited = (await call({ ...control, action: "preset", preset: "inherit" })).result.structuredContent;
    assert.equal(inherited.presetOverride, false);
    assert.equal(inherited.enabled, false);
    assert.equal((await call({ ...control, action: "enable" })).result.structuredContent.enabled, true);
    const action = "preferences";
    const initial = (await call({ action })).result.structuredContent;
    assert.deepEqual(initial.values, { penroPreset: "paper-v1" });
    assert.equal(initial.defaults.localCut, false);
    const save = changes => call({ action, changes, revision: initial.revision });
    assert.equal((await save({ gatewayPort: 18000 })).result.isError, true);
    assert.equal((await save({ thresholdRatio: 1 })).result.isError, true);
    assert.equal((await save({ uiLocale: "invalid!" })).result.isError, true);
    assert.equal((await save({ localCut: "false" })).result.isError, true);
    const saved = (await save({ penroPreset: null, activeWorkHysteresis: 2.25, cooldownMs: 5000 })).result.structuredContent;
    assert.deepEqual(saved.values, { activeWorkHysteresis: 2.25, cooldownMs: 5000 });
    assert.equal((await save({ cooldownMs: 0 })).result.isError, true);
    const localized = await call({ action, revision: saved.revision, changes: { uiLocale: "es-419", localCut: true } });
    assert.equal(localized.result.structuredContent.values.uiLocale, "es-419");
    assert.equal(loadSettings(env).localCut, true);
    const reread = (await call({ action })).result.structuredContent;
    assert.equal(reread.values.uiLocale, "es-419");
    const auto = await call({ action, revision: reread.revision, changes: { uiLocale: "auto", localCut: null } });
    assert.deepEqual(auto.result.structuredContent.values, saved.values);
    assert.equal(loadSettings(env).localCut, false);
    const final = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(Object.hasOwn(final, "uiLocale"), false);
    assert.equal(final.custom, "keep");
    assert.equal(final.cooldownMs, 5000);
  } finally {
    child.stdin.end();
    await done;
  }
});

test("legacy savings price one cached reuse and charge overlapping rewrites only once", async t => {
  const { store, settings, id } = await fixture(t);
  const session = store.getSessionState(id);
  const quote = model => {
    session.penroStateJson = serializePenroRuntime(hydratePenroRuntime(settings, model));
    store.upsertSessionState(session);
    return sessionStatus(store, settings, id).estimatedSavingsUsd;
  };
  assert.equal(quote("unknown-model"), null);
  assert.equal(quote("gemini-4-neon-high"), 0);
  const record = (cutId, savedTokens, rewriteTokens, createdAt, triggerType = "turn-end") =>
    store.recordCut({
      cutId, conversationKey: id, savedTokens, rewriteTokens, createdAt, triggerType,
      startMsgFp: "start", endMsgFp: "end", cardText: "", pointerOnly: true, stepEndSeq: 0,
    });
  record("one", 80_000, 23_000, 1);
  record("two", 20_000, 1_000, 1);
  record("fold_ack_ignored", 1_000_000, 0, 2, "stage-fold");
  // The first suffix shrinks by the second cut. Reopening status cannot add savings again.
  const expected = (100_000 * 0.15 - 3_000 * (3 - 0.15)) / 1e6;
  assert.equal(quote("models/gemini-4-neon-xhigh"), expected);
  assert.equal(quote("MODEL_PLACEHOLDER_M535"), expected);
  assert.equal(quote("Gemini 3.8 Flash (Low)"), (100_000 * 0.03 - 3_000 * (0.3 - 0.03)) / 1e6);
  record("fold_a", 5_000, 2_000, 3, "stage-fold");
  assert.equal(sessionStatus(store, settings, id).foldCallCount, 1);
  record("fold_b", 5_000, 12_000, 3, "stage-fold");
  assert.equal(sessionStatus(store, settings, id).foldCallCount, 1);
  assert.ok(quote("gemini-4-neon") < 0);
  assert.equal(quote("unknown-model"), null);
});

test("request savings freeze the opening balance and bound a fold charge by measured cache misses", async t => {
  const { RequestSavings } = await importHost("../economics/request-savings");
  const { store, settings, id, dir } = await fixture(t);
  const session = store.getSessionState(id);
  session.penroStateJson = serializePenroRuntime(hydratePenroRuntime(settings, "gemini-3.1-pro-high"));
  store.upsertSessionState(session);
  store.recordCut({
    cutId: "legacy", conversationKey: id, savedTokens: 7000, rewriteTokens: 2300, createdAt: 1,
    triggerType: "turn-end", startMsgFp: "a", endMsgFp: "b", cardText: "", pointerOnly: true, stepEndSeq: 0,
  });
  const quote = () => sessionStatus(store, settings, id).estimatedSavingsUsd;
  const opening = quote();
  const closeTo = expected => assert.ok(Math.abs(quote() - expected) < 1e-12, quote() + " vs " + expected);
  const apply = (name, model, cacheRead, promptTokens = 171088, previousPrompt = 230005) => {
    const bill = new RequestSavings(store, 100);
    bill.begin(session, model);
    bill.previousPrompt = previousPrompt;
    bill.cut({ cutId: name, createdAt: 100, triggerType: "stage-fold", savedTokens: 37540, rewriteTokens: 70010 });
    bill.measure(208628, 171088, false);
    bill.settle({ promptTokens, cacheRead });
  };
  const neon = "gemini-4-neon-xhigh";
  apply("first", neon, 62486);
  let expected = opening + (37540 * 0.15 - 70010 * 2.85) / 1e6;
  closeTo(expected);
  for (let i = 1; i < 36; i++) apply("first", neon, 169039);
  expected += 35 * 37540 * 0.15 / 1e6;
  closeTo(expected);
  assert.ok(quote() > opening);
  // Of 5,100 non-read tokens only 100 fit in the old, retained prompt.
  apply("second", neon, 165988, 171088, 203628);
  expected += (37540 * 0.15 - 100 * 2.85) / 1e6;
  closeTo(expected);
  apply("third", neon, 171088);
  expected += 37540 * 0.15 / 1e6;
  apply("third", "gemini-3.1-pro-high", 0);
  expected += 37540 * 0.2 / 1e6;
  apply("unknown", neon, undefined);
  apply("invalid", neon, 200000);
  closeTo(expected);
  const reopened = await openSpineStore(dir);
  try {
    assert.equal(sessionStatus(reopened, settings, id).estimatedSavingsUsd, quote());
    assert.equal(sessionStatus(reopened, settings, "sessiona").estimatedSavingsUsd, 0);
  } finally { reopened.close(); }
});

test("Bridge settles only completed uploads, including parallel SSE replies with the same prompt", async t => {
  const { store, settings, id, dir } = await fixture(t);
  const previous = process.env.SPINE_SHADOW_DIR;
  process.env.SPINE_SHADOW_DIR = dir;
  const pending = Promise.withResolvers();
  const sent = [];
  const usage = 'data: {"usageMetadata":{"promptTokenCount":4000,"cachedContentTokenCount":3000}}\n\n';
  const upstream = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    sent.push(text);
    if (sent.length === 1) return res.writeHead(429).end(usage);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (sent.length === 2) return res.end(usage + 'event: error\ndata: {"code":500}\n\n');
    if (sent.length === 3) return res.end('data: {"response":{}}\n\n');
    if (sent.length === 4) return pending.resolve(res);
    res.end(usage + usage);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const bridge = await startSpineBridge({ port: 0, geminiApiUpstream: "http://127.0.0.1:" + upstream.address().port });
  try {
    const post = async (model = "gemini-4-neon-xhigh") => {
      const endpoint = "http://127.0.0.1:" + bridge.address().port + "/v1beta/models/" + model + ":streamGenerateContent";
      const response = await fetch(endpoint, { method: "POST", body: JSON.stringify(request(id)) });
      await response.text();
      return response.status;
    };
    const quote = () => sessionStatus(store, settings, id).estimatedSavingsUsd;
    assert.equal(await post(), 429);
    assert.equal(await post(), 200);
    assert.equal(await post(), 200);
    assert.equal(quote(), 0);
    const saved = sessionStatus(store, settings, id).savedByLayer.offloads;
    assert.ok(saved > 0);
    const older = post();
    const delayed = await Promise.race([pending.promise, older]);
    try {
      assert.equal(await post(), 200);
      assert.equal(quote(), saved * 3 / 1e6);
    } finally {
      delayed.end(usage);
    }
    assert.equal(await older, 200);
    const both = saved * 3 / 1e6 + saved * 0.15 / 1e6;
    assert.equal(quote(), both);
    assert.equal(await post("gemini-3.1-pro-high"), 200);
    assert.equal(quote(), both + saved * 0.2 / 1e6);
    assert.equal(new Set(sent).size, 1);
    assert.match(sent[0], /shadow:ingress:large/);
  } finally {
    await bridge.closeAll();
    await new Promise(resolve => upstream.close(resolve));
    if (previous === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = previous;
  }
});

test("Bridge replays committed previews during a pause and forwards unmodified requests byte-for-byte", async t => {
  const { settings, id, store, dir } = await fixture(t);
  const original = process.env.SPINE_SHADOW_DIR;
  process.env.SPINE_SHADOW_DIR = dir;
  const bodies = [];
  const upstream = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    bodies.push(Buffer.concat(parts).toString());
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ usageMetadata: { promptTokenCount: 2000, cachedContentTokenCount: 500, candidatesTokenCount: 8 } }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const bridge = await startSpineBridge({ port: 0, codeAssistUpstream: "http://127.0.0.1:" + upstream.address().port });
  try {
    const endpoint = "http://127.0.0.1:" + bridge.address().port + "/v1internal:generateContent";
    const body = JSON.stringify({ ...request(id), model: "gemini-3.1-pro-high" }, null, 2);
    const send = async (data = body) => {
      const response = await fetch(endpoint, { method: "POST", body: data });
      assert.equal(response.status, 200);
      await response.text();
    };
    await applySessionControl(store, settings, id, "freeze");
    await send();
    assert.equal(bodies[0], body);
    const frozen = sessionStatus(store, settings, id);
    assert.equal(frozen.activeTokens, 2000);
    assert.equal(frozen.measuredPromptTokens, 2000);
    assert.equal(frozen.cacheReadTokens, 500);
    assert.ok(frozen.peakTokens > 2000);
    const paused = JSON.parse(store.getSessionState(id).penroStateJson);
    assert.equal(paused.steps, 0);
    assert.equal(paused.observedCache, true);
    assert.equal(paused.latestFromUsage, false);
    assert.equal(paused.usageAnchor, undefined);
    assert.equal(paused.grant, null);
    await applySessionControl(store, settings, id, "disable");
    await applySessionControl(store, settings, id, "unfreeze");
    await send();
    assert.equal(bodies[1], body);
    const disabled = sessionStatus(store, settings, id);
    assert.equal(disabled.offloads, 0);
    assert.equal(disabled.measuredPromptTokens, 4000);
    assert.equal(disabled.cacheReadTokens, 1000);
    await applySessionControl(store, settings, id, "enable");
    await send();
    assert.match(bodies[2], /shadow:ingress:large/);
    assert.ok(bodies[2].length < body.length);
    const status = sessionStatus(store, settings, id);
    assert.equal(status.cacheHitRate, 0.25);
    assert.ok(status.savedTokens > 0);
    assert.equal(status.estimatedSavingsUsd, status.savedTokens * 2 / 1e6);
    assert.equal(status.activeTokens, 2000);
    assert.ok(status.peakTokens > 2000);
    await applySessionControl(store, settings, id, "freeze");
    await send();
    assert.equal(bodies[3], bodies[2]);
    const reuse = status.savedTokens * 0.2 / 1e6;
    assert.equal(sessionStatus(store, settings, id).estimatedSavingsUsd, status.estimatedSavingsUsd + reuse);
    await applySessionControl(store, settings, id, "disable");
    await applySessionControl(store, settings, id, "unfreeze");
    const extended = JSON.parse(body);
    const added = request(id, "second").contents.slice(1);
    extended.contents.push(...added);
    await send(JSON.stringify(extended));
    const received = JSON.parse(bodies[4]).contents;
    assert.deepEqual(received.slice(0, -2), JSON.parse(bodies[2]).contents);
    assert.deepEqual(received.slice(-2), added);
    assert.equal(store.getScopedBlob("ingress:second", id, false), undefined);
    const edited = body.replace("verbatim sample line", "updated sample line");
    await send(edited);
    assert.equal(bodies[5], edited);
    assert.equal(sessionStatus(store, settings, id).offloads, 1);
    const expected = status.estimatedSavingsUsd + reuse + reuse;
    assert.equal(sessionStatus(store, settings, id).estimatedSavingsUsd, expected);
    await applySessionControl(store, settings, id, "enable");
    const replay = applyGeminiLocalCuts(extended, { ...settings, ingressOffload: false }, store);
    assert.deepEqual(replay.payload.contents, received);
  } finally {
    await bridge.closeAll();
    upstream.close();
    if (original === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = original;
  }
});
