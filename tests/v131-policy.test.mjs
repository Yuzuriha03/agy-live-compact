import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyGeminiLocalCuts, hydratePenroRuntime, loadSettings, observeProviderUsage, openSpineStore, serializePenroRuntime,
} from "../dist/agy-live-compact.mjs";
import { importHost } from "./import-host.mjs";

const user = text => ({ role: "user", parts: [{ text }] });
const model = text => ({ role: "model", parts: [{ text }] });
const pair = (id, output, name = "run_command") => [
  { role: "model", parts: [{ functionCall: { name, id, args: {} } }] },
  { role: "user", parts: [{ functionResponse: { name, id, response: { output } } }] },
];

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "agy-policy-131-"));
  const store = await openSpineStore(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const settings = loadSettings({
    SPINE_SHADOW_DIR: root, SPINE_AUTO_BRIDGE: "0", SPINE_STAGE_FOLD: "0",
    SPINE_KEEP_ROUNDS: "3", SPINE_KEEP_ROUND_TOKENS: "32000", SPINE_MIN_TOKENS: "3000",
    SPINE_CHUNK_MIN: "600", SPINE_CONTEXT_WINDOW: "1000000",
  });
  return { store, settings };
}

test("subscription bridge detection preserves explicit routes and Gemini policy rates", async t => {
  const { settings } = await fixture(t);
  const { resolveRequestEngine } = await importHost("route");
  const bridge = { ...settings, engineMode: "auto", codeAssistUpstream: "bridge://127.0.0.1" };
  assert.equal(resolveRequestEngine(bridge, true).engine, "cloud");
  assert.equal(resolveRequestEngine(bridge, true, "workbuddy-global").engine, "cloud");
  assert.equal(resolveRequestEngine(bridge, true, "custom").engine, "local");
  assert.equal(resolveRequestEngine(bridge, true, "custom", true).source, "observed-cache");
  assert.equal(resolveRequestEngine({ ...bridge, engineMode: "local" }, true, "custom", true).engine, "local");
  assert.equal(resolveRequestEngine({ ...bridge, codeAssistUpstream: "http://localhost" }, true).engine, "local");
  for (const id of ["gemini-helium", "gemini-pro-orchestrator-neon", "gemini-4-pro-preview", "gemini-4-flash-001"]) {
    const runtime = hydratePenroRuntime(settings, "bridge/" + id);
    assert.deepEqual(runtime.rates, id.includes("flash") ? [0.3, 0.03, 2.5] : [1.25, 0.125, 10]);
  }
});

test("only an exact, stateless Responses request with plain, attributed history may edit", async t => {
  const { store, settings } = await fixture(t);
  const route = { provider: "bridge", model: "gpt-6.2" };
  const config = { ...settings, statelessResponsesRoutes: [route] };
  const source = { kind: "model", ...route };
  const plain = { ...model("ok"), source };
  const send = (message, extra = {}) => applyGeminiLocalCuts({
    ...route, session_id: "responses", api: "responses", contents: [user("go"), message, user("again")], ...extra,
  }, config, store);
  assert.notEqual(send(plain).skipReason, "append-only");
  assert.equal(send(model("ok")).skipReason, "append-only");
  assert.equal(send(plain, { previous_response_id: "previous" }).skipReason, "append-only");
  assert.equal(send(plain, { conversation_id: "responses" }).skipReason, "append-only");
  assert.equal(send({ ...plain, opaque: true }).skipReason, "append-only");
  const signed = { ...pair("signed", "ok")[0], source };
  signed.parts[0].thoughtSignature = "opaque";
  assert.equal(send(signed, { api: "gemini" }).skipReason, "append-only");
  const replayState = {
    response: { kind: "pi-ai", api: "anthropic-messages", version: 2, ...route },
    blocks: [{ type: "reasoning", redacted: true }, { type: "text" }],
  };
  const replay = { role: "model", source: { ...source, replayState }, parts: [{ thought: true, text: "" }, { text: "ok" }] };
  assert.equal(send(replay, { api: "gemini" }).skipReason, "append-only");
  replayState.blocks.pop();
  assert.notEqual(send(replay, { api: "gemini" }).skipReason, "append-only");
});

test("the automatic 8x cache rewrite guard yields to explicit zero and pressure", async t => {
  const { store, settings } = await fixture(t);
  const contents = [
    user("prior context\n".repeat(11000)), ...pair("small", "abc def\n".repeat(900)),
    ...["a", "b", "c"].flatMap(k => pair(k, "abc def\n".repeat(5600))),
    model("completed"), user("next"),
  ];
  const run = (session_id, options) => applyGeminiLocalCuts({
    session_id, model: "gemini-helium", generationConfig: { maxOutputTokens: 8192 }, contents,
  }, { ...settings, engineMode: "cloud", ...options }, store);
  assert.equal(run("default-guard").skipReason, "turn-end-low-gain");
  assert.equal(store.listCuts("default-guard").length, 0);
  assert.ok(run("explicit-zero", { turnEndMinGain: 0 }).newCuts > 0);
  assert.ok(run("pressure", { contextWindow: 90000 }).newCuts > 0);
});

test("quoted prune markers keep the raw archive while a host-pruned result can still be cut", async t => {
  const { store, settings } = await fixture(t);
  const marker = "[... tool result middle pruned ...]";
  const run = (session_id, line) => {
    const output = "sample\n".repeat(950) + line + "\r\nend";
    const contents = [
      user("task"), ...pair("first", output),
      ...["a", "b", "c"].flatMap(id => pair(id, "sample\n".repeat(1300))),
      model("done"), user("continue"),
    ];
    const result = applyGeminiLocalCuts({ session_id, contents }, {
      ...settings, engineMode: "cloud", keepRounds: 1, keepRoundTokens: 3000, turnEndMinGain: 0,
    }, store);
    assert.ok(result.newCuts > 0, result.skipReason);
    return { raw: store.getScopedBlob("raw:first", session_id, false), cards: JSON.stringify(result.payload) };
  };
  const quoted = run("quoted", "const marker = '" + marker + "'");
  assert.ok(quoted.raw.rawText.includes(marker));
  assert.doesNotMatch(quoted.cards, /无完整备份/);
  const pruned = run("pruned", marker);
  assert.ok(!pruned.raw);
  assert.match(pruned.cards, /无完整备份 \[first\]/);
});

test("append-only ingress uses provider usage once and archives only if the preview avoids pressure", async t => {
  const { store, settings } = await fixture(t);
  const config = { ...settings, appendOnlyReasoningGuard: "on", thresholdRatio: 0.8, headroomTokens: 65536 };
  const output = "build ready ok\n".repeat(1200);
  const run = (session_id, prompt) => {
    const payload = { session_id, model: "gemini-helium", generationConfig: { maxOutputTokens: 8192 }, contents: [user("go")] };
    applyGeminiLocalCuts(payload, config, store);
    const state = store.getSessionState(session_id);
    const runtime = hydratePenroRuntime(config, payload.model, config.contextWindow, 8192, state.penroStateJson);
    observeProviderUsage(runtime, prompt, 100);
    state.penroStateJson = serializePenroRuntime(runtime);
    store.upsertSessionState(state);
    const contents = [...payload.contents, ...pair("search", output, "grep_search")];
    const result = applyGeminiLocalCuts({ ...payload, contents }, config, store);
    assert.equal(result.skipReason, "append-only");
    assert.deepEqual(result.payload.contents.slice(0, -1), contents.slice(0, -1));
    return store.getScopedBlob("ingress:search", session_id, false);
  };
  assert.equal(JSON.parse(run("crossing", 797000).metaJson).reason, "append-only-pressure");
  assert.ok(!run("both-fit", 780000));
  assert.ok(!run("neither-fits", 799900));
});
