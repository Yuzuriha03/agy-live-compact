import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyGeminiLocalCuts, hydratePenroRuntime, loadSettings, observeProviderUsage, openSpineStore, serializePenroRuntime,
} from "../dist/agy-live-compact.mjs";
import { importHost } from "./import-host.mjs";
import { buildHost } from "../scripts/build.mjs";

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
  assert.equal(send(signed).skipReason, "append-only");
  assert.notEqual(send(signed, { api: "gemini" }).skipReason, "append-only");
  const replayState = {
    response: { kind: "pi-ai", api: "anthropic-messages", version: 2, ...route },
    blocks: [{ type: "reasoning", redacted: true }, { type: "text" }],
  };
  const replay = { role: "model", source: { ...source, replayState }, parts: [{ thought: true, text: "" }, { text: "ok" }] };
  assert.equal(send(replay, { api: "gemini" }).skipReason, "append-only");
  replayState.blocks.pop();
  assert.notEqual(send(replay, { api: "gemini" }).skipReason, "append-only");
});

test("a verified stateless Responses request permits one replacement until the next request", async t => {
  const { store, settings } = await fixture(t);
  const route = { provider: "bridge", model: "gpt-6.2" };
  const source = { kind: "model", ...route };
  const config = {
    ...settings, engineMode: "cloud", turnEndMinGain: 0, ingressOffload: false,
    chunkMaxTokens: 18000, keepRounds: 1, statelessResponsesRoutes: [route],
  };
  const round = id => {
    const [call, result] = pair(id, "long command log\n".repeat(2350));
    return [{ ...call, source }, result];
  };
  const rounds = Array.from({ length: 8 }, (_, i) => round("result" + i));
  const rows = [user("start"), ...rounds.flat(), { ...model("done"), source }, user("next")];
  const send = (api, contents, extra = {}) => applyGeminiLocalCuts({
    ...route, api, session_id: api, contents, ...extra,
  }, config, store, "", Date.now(), undefined, undefined, "bridge");
  assert.ok((await send("gemini", rows)).newCuts > 1);
  const first = await send("responses", rows);
  assert.equal(first.newCuts, 1);
  assert.ok(first.afterTokens < first.beforeTokens);
  assert.equal(JSON.parse(store.getSessionState("responses").penroStateJson).appendOnly, true);
  // Below pressure the previous turn is protected. Give the fresh request
  // an eligible tool batch in the active turn as well as the retained tail.
  const latest = round("latest");
  const next = [...rows, ...round("fresh"), ...latest, { ...model("done again"), source }, user("continue")];
  const protectedRequest = await send("responses", next, { previous_response_id: "previous" });
  assert.equal(protectedRequest.skipReason, "append-only");
  assert.equal(protectedRequest.replayedCuts, 0);
  const fresh = await send("responses", next);
  assert.equal(fresh.replayedCuts, 1);
  assert.equal(fresh.newCuts, 1);
  assert.deepEqual(fresh.payload.contents.slice(-4), next.slice(-4));
});

test("only protected reasoning blocks activate replay protection on Gemini", async t => {
  const { store, settings } = await fixture(t);
  const { requestGuard } = await importHost("route");
  const { appendOnlyReason } = await import("../src/upstream/penro-route.js");
  const check = part => requestGuard([{ role: "model", parts: [part] }], settings, "gemini-4-neon-xhigh");
  for (const part of [
    { type: "text", text: "ok", thoughtSignature: "opaque" },
    { type: "tool-call", functionCall: { name: "run", args: {} }, thoughtSignature: "opaque" },
    { type: "reasoning", text: "plain" },
    { type: "reasoning", encrypted_content: "opaque" },
    { type: "reasoning", encryptedContent: "opaque" },
    { type: "reasoning", thinkingSignature: "opaque" },
    { type: "thinking", signature: "opaque" },
    { type: "redacted_thinking" },
  ]) {
    const messages = [{ role: "assistant", content: [part] }];
    const expected = appendOnlyReason({}, { session: {} }, "auto", { messages });
    assert.equal(check(part), expected, part.type);
  }
  assert.equal(check({ thought: true, text: "ok", thoughtSignature: " " }), null);
  assert.equal(check({ thought: true, thoughtSignature: " ", signature: "opaque" }), "protected-replay");
  const send = (part, config = settings) => applyGeminiLocalCuts({
    session_id: "transition", model: "gemini-4-neon-xhigh", contents: [user("go"), { role: "model", parts: [part] }],
  }, config, store);
  const signed = { thought: true, text: "private text", thoughtSignature: "private signature" };
  send(signed);
  send(signed);
  send(signed, { ...settings, appendOnlyReasoningGuard: "on" });
  send({ text: "complete", thoughtSignature: "ordinary" });
  const log = readFileSync(join(settings.shadowDir, "spine-decisions.jsonl"), "utf8");
  const changes = log.trim().split("\n").map(JSON.parse).filter(row => row.phase === "append-only");
  assert.deepEqual(changes.map(row => [row.appendOnlyGuard, row.reason]),
    [[true, "protected-replay"], [true, "forced"], [false, "inactive"]]);
  assert.doesNotMatch(log, /private text|private signature|ordinary/);
});

test("the automatic 8x cache rewrite guard yields to explicit zero and pressure", async t => {
  const { store, settings } = await fixture(t);
  const contents = [
    user("prior context\n".repeat(11000)), ...pair("small", "abc def\n".repeat(900)),
    ...["a", "b", "c"].flatMap(k => pair(k, "abc def\n".repeat(5600))),
    model("completed"), user("next"),
  ];
  const run = (session_id, options, generationConfig = { maxOutputTokens: 8192 }) => applyGeminiLocalCuts({
    session_id, model: "gemini-helium", generationConfig, contents,
  }, { ...settings, engineMode: "cloud", ...options }, store);
  assert.equal(run("default-guard").skipReason, "turn-end-low-gain");
  assert.equal(store.listCuts("default-guard").length, 0);
  assert.equal(run("implicit-reserve", {}, {}).skipReason, "turn-end-low-gain");
  assert.equal(store.listCuts("implicit-reserve").length, 0);
  assert.ok(run("explicit-zero", { turnEndMinGain: 0 }).newCuts > 0);
  assert.equal(run("explicit-zero", { turnEndMinGain: 0 }).newCuts, 0);
  assert.ok(run("pressure", { contextWindow: 100000, headroomTokens: 8192 }).newCuts > 0);
  const log = readFileSync(join(settings.shadowDir, "spine-decisions.jsonl"), "utf8");
  const engines = log.trim().split("\n").map(JSON.parse).filter(row => row.phase === "engine");
  assert.deepEqual(engines.map(row => [row.conversationKey, row.maxRewriteRatio]),
    [["default-guard", 8], ["implicit-reserve", 8], ["explicit-zero", 0], ["pressure", 0]]);
});

test("#162 an unpriced residual tail bounds the rewrite without blocking an amortized batch", async t => {
  const { store, settings } = await fixture(t);
  const run = (session_id, prior, extra, tail, mode) => applyGeminiLocalCuts({
    session_id, model: "gemini-helium", provider: "antigravity", generationConfig: { maxOutputTokens: 8192 },
    contents: [
      user("prior context\n".repeat(prior)), ...pair("small", "ok\n".repeat(1500)),
      model("intermediate summary\n".repeat(extra)),
      ...["a", "b", "c"].flatMap(id => pair(id, "recent data\n".repeat(tail))),
      model("completed"), user("next"),
    ],
  }, { ...settings, engineMode: "cloud", ingressOffload: false }, store, "", Date.now(), undefined, undefined, mode);
  const deferred = await run("bounded", 11000, 400, 36000, "bridge");
  assert.equal(deferred.skipReason, "turn-end-low-gain");
  assert.equal(deferred.beforeTokens, deferred.afterTokens);
  assert.equal(store.listCuts("bounded").length, 0);
  const log = readFileSync(join(settings.shadowDir, "spine-decisions.jsonl"), "utf8");
  const skip = log.trim().split("\n").map(JSON.parse).find(row => row.reason === "turn-end-low-gain");
  assert.equal(skip.rewriteBound, true);
  assert.equal(skip.plannedCuts, null);
  assert.ok(skip.residualBound >= 1000);
  assert.ok(skip.estimatedRewrite > 8 * skip.estimatedSaved);
  assert.ok(run("amortized", 1000, 3000, 6500).newCuts > 0);
});

async function plannerHelpers() {
  const { outputFiles } = await buildHost({
    stdin: { contents: "export { checkTurnEndCommit, CUT_SKIPPED, tagOfficialSummary } from 'dsh:planner';" },
    bundle: true, platform: "node", format: "esm", write: false,
  });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

test("#162 a fallback quote cannot count later cuts after the opening reaches the stop line", async () => {
  const { checkTurnEndCommit, CUT_SKIPPED } = await plannerHelpers();
  const chunk = { prefix: 0, tokens: 2000, framedTokens: 1000 };
  for (const [drain, keepRoundTokens, stop] of [[true, 98999, false], [true, 99000, true], [false, 10000, true]]) {
    const decisions = [];
    const engine = { recordDecision: (_, entry) => decisions.push(entry) };
    const turnEnd = {
      maxRewriteRatio: 8, minGain: 0, keepRoundTokens,
      fallbackFollowing: [{ kind: "cut", saved: 30000 }], residualBound: 30000,
    };
    const veto = checkTurnEndCommit.call(engine, {}, chunk, { drain, totalTokens: 100000, turnEnd });
    assert.equal(veto === CUT_SKIPPED, stop);
    if (!stop) assert.deepEqual(decisions, []);
    else {
      assert.equal(decisions[0].residualBound, 0);
      assert.equal(decisions[0].estimatedSaved, 1000);
    }
  }
});

test("official summary references are scoped to the saved backup and survive repeated tagging", async () => {
  const { tagOfficialSummary } = await plannerHelpers();
  const name = "official-123-aaaaaaaa.txt";
  for (const summary of [["original"], [{ type: "text", text: "original" }]]) {
    const original = { summary, extra: "retained" };
    const tagged = tagOfficialSummary(original, name);
    assert.equal(tagged.extra, original.extra);
    assert.equal(tagged.summary[0], summary[0]);
    assert.equal(tagged.summary.length, 2);
    const pointer = tagged.summary[1].text;
    assert.ok(pointer.includes("[shadow:official:123-aaaaaaaa]"));
    assert.ok(pointer.includes('mcp_agy-live-compact_spine_context {"action":"read","target":"official:123-aaaaaaaa"'));
    assert.equal(tagOfficialSummary(tagged, name), tagged);
    assert.equal(tagOfficialSummary(original, "other.txt"), original);
  }
  assert.deepEqual(tagOfficialSummary({ summary: [] }, name).summary, []);
});

test("a trailing prompt cannot invent a growth sample on a cold cloud session", async t => {
  const { store, settings } = await fixture(t);
  const work = [user("task"), ...["a", "b", "c", "d"].flatMap(id =>
    pair(id, ("worker " + id + " log line\n").repeat(2100))), model("done")];
  const config = { ...settings, engineMode: "cloud", keepRounds: 1, turnEndMinGain: 0 };
  const run = (session_id, contents) => applyGeminiLocalCuts({ session_id, contents }, config, store);
  const first = run("cold", work);
  assert.ok(first.beforeTokens > config.keepRoundTokens && first.beforeTokens < 48000);
  assert.equal(first.newCuts, 0);
  const next = [...work, user("next")];
  assert.equal(run("cold-followup", next).skipReason, first.skipReason);
  run("prompt-only", [work[0]]);
  assert.equal(run("prompt-only", next).newCuts, 0);
  const prior = [user("prior task"), model("prior answer")];
  run("observed", [...prior, work[0]]);
  assert.ok(run("observed", [...prior, ...next]).newCuts > 0);
});

test("quoted prune markers keep the raw archive while a host-pruned result can still be cut", async t => {
  const { store, settings } = await fixture(t);
  const marker = "[... tool result middle pruned ...]";
  const run = (session_id, line) => {
    const output = "sample\n".repeat(950) + line + "\r\nend";
    const contents = [
      user("prior task"), model("prior answer"), user("task"), ...pair("first", output),
      ...["a", "b", "c"].flatMap(id => pair(id, "sample\n".repeat(1300))),
      model("done"), user("continue"),
    ];
    const config = {
      ...settings, engineMode: "cloud", keepRounds: 1, keepRoundTokens: 3000, turnEndMinGain: 0,
    };
    applyGeminiLocalCuts({ session_id, contents: contents.slice(0, 3) }, config, store);
    const result = applyGeminiLocalCuts({ session_id, contents }, config, store);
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
  const run = (session_id, prompt, overrides = {}, prepared = {}) => {
    const payload = { session_id, model: "gemini-helium", generationConfig: { maxOutputTokens: 8192 }, contents: [user("go")] };
    const prior = { ...config, ...prepared };
    applyGeminiLocalCuts(payload, prior, store);
    const state = store.getSessionState(session_id);
    const runtime = hydratePenroRuntime(prior, payload.model, prior.contextWindow, 8192, state.penroStateJson);
    observeProviderUsage(runtime, prompt, 100);
    state.penroStateJson = serializePenroRuntime(runtime);
    store.upsertSessionState(state);
    const contents = [...payload.contents, ...pair("search", output, "grep_search")];
    const result = applyGeminiLocalCuts({ ...payload, contents }, { ...config, ...overrides }, store);
    assert.equal(result.skipReason, "append-only");
    assert.deepEqual(result.payload.contents.slice(0, -1), contents.slice(0, -1));
    return store.getScopedBlob("ingress:search", session_id, false);
  };
  assert.equal(JSON.parse(run("crossing", 797000).metaJson).reason, "append-only-pressure");
  assert.ok(!run("both-fit", 780000));
  assert.ok(!run("neither-fits", 799900));
  assert.ok(!run("disabled", 797000, { auto: false }));
  assert.ok(!run("stale-window", 797000, {}, { contextWindow: 2000000 }));
  assert.ok(!run("stale-guard", 797000, {}, { appendOnlyReasoningGuard: "off" }));
  const modelPolicies = [{ provider: "gemini", model: "gemini-helium", thresholdRatio: 0.7 }];
  assert.ok(!run("policy-lower", 797000, { modelPolicies }));
  const route = { provider: "gemini", model: "gemini-helium", thresholdRatio: 0.8 };
  const overridden = run("policy-cross", 797000, { thresholdRatio: 0.9, modelPolicies: [route] });
  assert.equal(JSON.parse(overridden.metaJson).reason, "append-only-pressure");
  assert.ok(!run("wrong-provider", 797000, { thresholdRatio: 0.9, modelPolicies: [{ ...route, provider: "other" }] }));
});

test("pressure admission requires the guarded request that issued the tool call", async t => {
  const { store, settings } = await fixture(t);
  const cfg = {
    ...settings, contextWindow: 350000, thresholdRatio: 0.8, headroomTokens: 1000,
    appendOnlyReasoningGuard: "on", localCut: false,
  };
  const current = { model: "gemini-helium", provider: "custom", generationConfig: { maxOutputTokens: 4096 } };
  const output = "build ready ok\n".repeat(370);
  const task = user("a".repeat(279000 * 4));
  const run = (session_id, priorSettings, priorRoute = {}) => {
    const initial = { session_id, ...current, contents: [task] };
    if (priorSettings) {
      const prepared = { ...cfg, ...priorSettings };
      applyGeminiLocalCuts({ ...initial, ...priorRoute }, prepared, store);
      const session = store.getSessionState(session_id);
      const runtime = hydratePenroRuntime(prepared, undefined, undefined, undefined, session.penroStateJson);
      observeProviderUsage(runtime, 279000, 100);
      store.upsertSessionState({ ...session, penroStateJson: serializePenroRuntime(runtime) });
    }
    const request = { ...initial, contents: [task, ...pair("search", output, "grep_search")] };
    const sent = applyGeminiLocalCuts(request, cfg, store);
    assert.equal(sent.skipReason, "append-only");
    assert.ok(sent.beforeTokens >= 280000);
    const repeat = applyGeminiLocalCuts(request, cfg, store);
    assert.deepEqual(repeat.payload, sent.payload);
    return store.getScopedBlob("ingress:search", session_id, false);
  };
  assert.equal(JSON.parse(run("same", {}).metaJson).reason, "append-only-pressure");
  // With no measured usage, upstream EV pricing admits this result at
  // 1,300 tokens. It requires the pressure exception at 279,000 prompt tokens.
  assert.equal(JSON.parse(run("first-projection").metaJson).reason, "penro-ev-positive");
  assert.ok(!run("window-change", { contextWindow: 700000 }));
  assert.ok(!run("guard-enabled-late", { appendOnlyReasoningGuard: "off" }));
  for (const [id, route] of [
    ["model-change", { model: "other" }],
    ["provider-change", { provider: "other" }],
    ["reserve-change", { generationConfig: { maxOutputTokens: 8192 } }],
    ["unknown-reserve", { generationConfig: {} }],
  ]) {
    assert.equal(JSON.parse(run(id, {}, route).metaJson).reason, "penro-ev-positive", id);
  }
});
