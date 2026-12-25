import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyGeminiLocalCuts, applySessionControl, effectiveSessionSettings, executeUpstreamContextTool,
  loadSettings, openSpineStore, sessionStatus, startSpineBridge,
} from "../dist/agy-live-compact.mjs";

const bundle = fileURLToPath(new URL("../dist/agy-live-compact.mjs", import.meta.url));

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

test("MCP Apps session controls require the owning view, validate drafts, and preserve unrelated settings", async t => {
  const { env, id, dir } = await fixture(t);
  const file = join(dir, "settings.json");
  writeFileSync(file, JSON.stringify({ custom: "keep", archive: { penroPreset: "paper-v1" } }));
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
    const viewId = html.match(/const viewId = "([^"]+)";/)[1];
    const call = async (args = {}, meta) => rpc("tools/call", {
      name: "session_control", arguments: { viewId, ...args }, _meta: meta,
    });
    const control = { action: "freeze", sessionId: id };
    assert.equal((await call({ ...control, viewId: "invalid" })).result.isError, true);
    assert.equal((await call(control, { conversationId: id })).error.code, -32601);
    assert.ok((await call()).result.structuredContent.sessions.some(row => row.sessionId === id));
    assert.equal((await call(control)).result.structuredContent.frozen, true);
    const action = "preferences";
    const initial = (await call({ action })).result.structuredContent;
    assert.deepEqual(initial.values, { penroPreset: "paper-v1" });
    const save = changes => call({ action, changes, revision: initial.revision });
    assert.equal((await save({ gatewayPort: 18000 })).result.isError, true);
    assert.equal((await save({ thresholdRatio: 1 })).result.isError, true);
    const saved = await save({ penroPreset: null, activeWorkHysteresis: 2.25, cooldownMs: 5000 });
    assert.deepEqual(saved.result.structuredContent.values, { activeWorkHysteresis: 2.25, cooldownMs: 5000 });
    assert.equal((await save({ cooldownMs: 0 })).result.isError, true);
    const final = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(final.custom, "keep");
    assert.equal(final.cooldownMs, 5000);
  } finally {
    child.stdin.end();
    await done;
  }
});

test("Bridge forwards a frozen body byte-for-byte; resumed traffic reports measured cache and savings", async t => {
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
    const body = JSON.stringify(request(id), null, 2);
    const send = async () => {
      const response = await fetch(endpoint, { method: "POST", body });
      assert.equal(response.status, 200);
      await response.text();
    };
    await applySessionControl(store, settings, id, "freeze");
    await send();
    assert.equal(bodies[0], body);
    await applySessionControl(store, settings, id, "unfreeze");
    await send();
    assert.match(bodies[1], /shadow:ingress:large/);
    assert.ok(bodies[1].length < body.length);
    const status = sessionStatus(store, settings, id);
    assert.equal(status.cacheHitRate, 0.25);
    assert.ok(status.savedTokens > 0);
    assert.equal(status.activeTokens, 2000);
    assert.ok(status.peakTokens > 2000);
  } finally {
    await bridge.closeAll();
    upstream.close();
    if (original === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = original;
  }
});
