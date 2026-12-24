import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyGeminiLocalCuts, executeUpstreamContextTool, loadSettings, openSpineStore, startSpineBridge,
} from "../dist/agy-live-compact.mjs";

const user = text => ({ role: "user", parts: [{ text }] });
const conversation = "56ba4911-34be-4833-b36c-e372414e961d";
const tail = [
  user("<USER_REQUEST>/compact</USER_REQUEST>\n<ADDITIONAL_METADATA>test project</ADDITIONAL_METADATA>"),
  user("<SYSTEM_MESSAGE>host context</SYSTEM_MESSAGE>"),
  user("Write a continuation summary.\nWrap your response in <summary></summary> tags."),
];
const payload = (contents, kind = "agent") => ({
  model: "gemini-2.5-pro", project: "test-project", requestType: kind,
  requestId: kind + "/" + conversation + "/2/1a8b61bb-59d3-4e1a-8b9f-f184a5f25b37/1",
  request: { contents, systemInstruction: user("Preserve facts."), tools: [], generationConfig: { temperature: 0 } },
});

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "spine-summary-"));
  const prior = { SPINE_SHADOW_DIR: process.env.SPINE_SHADOW_DIR, SPINE_THUNDER: process.env.SPINE_THUNDER };
  process.env.SPINE_SHADOW_DIR = root;
  process.env.SPINE_THUNDER = "1";
  writeFileSync(join(root, "settings.json"), JSON.stringify({ autoStartBridge: false, stageFold: false }));
  const settings = loadSettings();
  const store = await openSpineStore(root);
  t.after(() => {
    store.close();
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { root, settings, store };
}

test("Code Assist summary uses one upstream call, keeps its tail and archives an exact readable original", async t => {
  const { store, settings } = await fixture(t);
  const calls = [];
  const upstream = http.createServer(async (req, res) => {
    let data = "";
    for await (const part of req) data += part;
    calls.push(JSON.parse(data));
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (calls.at(-1).requestType === "checkpoint") {
      for (const text of ["<sum", "mary>SKY-7106</summary>"]) {
        res.write("data: " + JSON.stringify({ response: { candidates: [{ content: { parts: [{ text }] } }] } }) + "\n\n");
      }
    }
    res.end('data: {"response":{"usageMetadata":{"promptTokenCount":90000,"candidatesTokenCount":14}}}\n\n');
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const bridge = await startSpineBridge({
    host: "127.0.0.1", port: 0, codeAssistUpstream: "http://127.0.0.1:" + upstream.address().port,
  });
  const post = async body => {
    const response = await fetch("http://127.0.0.1:" + bridge.address().port + "/v1internal:streamGenerateContent?alt=sse", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    await response.text();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-spine-conversation"), conversation);
    return response.headers;
  };
  try {
    const history = [user("Preserve code SKY-7106."), { role: "model", parts: [
      { thought: true, text: "private reasoning only" }, { text: "Review complete." },
    ] }];
    const request = payload([...history, ...tail], "checkpoint");
    const result = await post(request);
    assert.equal(result.get("x-spine-thunder"), "send-less");
    assert.equal(calls.length, 1);
    const sent = calls[0].request.contents;
    assert.equal(sent.length, 4);
    assert.match(sent[0].parts[0].text, /Facts already copied locally/);
    assert.doesNotMatch(sent[0].parts[0].text, /private reasoning only/);
    assert.deepEqual(calls[0], payload([sent[0], ...tail], "checkpoint"));
    assert.equal(store.getSessionState(conversation).stepCountEst, 0);
    const raw = "# spine-session " + conversation + "\n" + JSON.stringify(history);
    const ref = "cut:official_" + createHash("sha256").update(raw).digest("hex").slice(0, 24);
    assert.equal(store.getScopedBlob(ref, conversation, false)?.rawText, raw);
    const read = await executeUpstreamContextTool("read", { conversationId: conversation, target: ref }, store, settings);
    assert.equal(read.isError, undefined, read.text);
    assert.match(read.text, /SKY-7106/);
    await post(request);
    assert.equal(calls.length, 2);
    assert.equal(store.getStats(settings).byKind.cut.count, 1);
    const after = payload([user("<CONTEXT_SUMMARY>SKY-7106</CONTEXT_SUMMARY>"), user("Continue")]);
    const next = await post(after);
    assert.equal(next.get("x-spine-skip-reason"), "official-compaction-skip-once");
    assert.ok(Number(next.get("x-spine-tokens-before")) < 1000);
    assert.equal((await post(after)).get("x-spine-tokens-before"), "90000");

    // Replaying the same checkpoint request cannot re-arm the skip. An actual
    // new checkpoint with identical summary text and position must do so.
    await post(request);
    assert.equal((await post(after)).get("x-spine-tokens-before"), "90000");
    const second = { ...request, requestId: request.requestId.replace("/2/", "/3/") };
    await post(second);
    const reset = await post(after);
    assert.equal(reset.get("x-spine-skip-reason"), "official-compaction-skip-once");
    assert.ok(Number(reset.get("x-spine-tokens-before")) < 1000);
    assert.equal((await post(after)).get("x-spine-tokens-before"), "90000");
  } finally {
    await bridge.closeAll();
    await new Promise(resolve => upstream.close(resolve));
  }
});

test("The Thunder path uses persisted prefix fingerprints at the 90% boundary, without spending a turn or overwriting usage", async t => {
  const { settings, store } = await fixture(t);
  const send = contents => applyGeminiLocalCuts(payload(contents, contents.length === 1 ? "agent" : "checkpoint"), settings, store);
  const prior = "a".repeat(1000);
  send([user(prior)]);
  const state = store.getSessionState(conversation);
  assert.ok(!state.penroStateJson.includes(prior));
  for (const [chars, mode] of [[900, "attach"], [899, "send-less"]]) {
    const history = [user(prior.slice(0, chars) + "b".repeat(1000 - chars))];
    const result = send([...history, ...tail]);
    assert.equal(result.thunderMode, mode);
    if (mode === "attach") assert.deepEqual(result.payload, payload([...history, ...tail], "checkpoint"));
    assert.equal(store.getSessionState(conversation).penroStateJson, state.penroStateJson);
  }
});

test("The default summary path and backup failure preserve this native compaction request", async t => {
  const { settings, store } = await fixture(t);
  const input = payload([user("Important"), ...tail], "checkpoint");
  const original = structuredClone(input);
  process.env.SPINE_THUNDER = "0";
  const disabled = applyGeminiLocalCuts(input, settings, store);
  assert.equal(disabled.thunderMode, "passthrough");
  assert.deepEqual(disabled.payload, original);
  process.env.SPINE_THUNDER = "1";
  t.mock.method(store, "saveBlob", () => ({ ok: false, reason: "budget" }));
  const result = applyGeminiLocalCuts(input, settings, store);
  assert.equal(result.skipReason, "native-summary-backup-failed");
  assert.deepEqual(result.payload, original);
  assert.equal(store.getStats(settings).byKind.cut.count, 0);
});

test("the host checkpoint discriminator protects ordinary generations and unknown checkpoint formats", async t => {
  const { store, settings } = await fixture(t);
  const ordinary = payload([user("Follow this example."), ...tail]);
  const result = applyGeminiLocalCuts(ordinary, settings, store);
  assert.equal(result.thunderMode, undefined);
  assert.deepEqual(result.payload, ordinary);
  const opaque = payload([user("Context"), user("New opaque summary format")], "checkpoint");
  const snapshot = store.getSessionState(conversation).penroStateJson;
  const future = applyGeminiLocalCuts(opaque, settings, store);
  assert.equal(future.skipReason, "native-summary-unsupported");
  assert.deepEqual(future.payload, opaque);
  assert.equal(store.getSessionState(conversation).penroStateJson, snapshot);
});

test("a native automatic checkpoint after a model-role result preserves its one-message instruction", async t => {
  const { store, settings } = await fixture(t);
  const contents = [
    user("<USER_REQUEST>Retain SKY-7106</USER_REQUEST>"),
    { role: "model", parts: [{ functionCall: { id: "abc", name: "read_file", args: {} }, thoughtSignature: "test" }] },
    { role: "model", parts: [{ functionResponse: { id: "abc", name: "read_file", response: { output: "evidence" } } }] },
    tail.at(-1),
  ];
  const result = applyGeminiLocalCuts(payload(contents, "checkpoint"), settings, store);
  assert.equal(result.thunderMode, "send-less");
  assert.equal(result.payload.request.contents.length, 2);
  assert.deepEqual(result.payload.request.contents.at(-1), contents.at(-1));
  assert.match(result.payload.request.contents[0].parts[0].text, /Retain SKY-7106/);
});

test("find surfaces distinct literals on the same long archived line and its columns page through read", async t => {
  const { store, settings } = await fixture(t);
  const markers = ["FIRST=Oak", "SECOND=Maple", "THIRD=Birch"];
  const contents = [user(markers.map(code => "sample ".repeat(2500) + code).join("\n")), ...tail];
  const result = applyGeminiLocalCuts(payload(contents, "checkpoint"), settings, store);
  assert.equal(result.thunderMode, "send-less");
  const tool = (action, args) => executeUpstreamContextTool(action, { conversationId: conversation, ...args }, store, settings);
  const found = await tool("find", { queries: ["FIRST=", "SECOND=", "THIRD="] });
  const hits = JSON.parse(found.text).archiveMatches;
  assert.equal(hits.length, markers.length);
  for (const [i, hit] of hits.entries()) {
    assert.equal(hit.line, 1);
    assert.ok(hit.column > 0);
    assert.ok(hit.snippet.includes(markers[i]));
    const page = await tool("read", { target: hit.refId, offset: hit.line, column: hit.column });
    assert.ok(JSON.parse(page.text).lines[0].text.includes(markers[i]));
  }
});

test("1.2.4 uses the default bounded summary only above 82% and only with an intact backup", async t => {
  const { store, settings } = await fixture(t);
  process.env.SPINE_THUNDER = "0";
  const cfg = { ...settings, contextWindow: 10_000 };
  const request = count => payload([user("a".repeat((count - 8) * 4)), ...tail], "checkpoint");
  assert.equal(applyGeminiLocalCuts(request(8200), cfg, store).skipReason, "native-summary");
  const oversized = request(8201);
  const slim = applyGeminiLocalCuts(oversized, cfg, store);
  assert.equal(slim.skipReason, "native-summary-pre-slim");
  assert.ok(slim.afterTokens < slim.beforeTokens);
  assert.deepEqual(slim.payload.request.contents.slice(1), tail);
  assert.ok(slim.payload.request.contents[0].parts[0].text.length <= 20000);
  assert.equal(store.getStats(settings).byKind.cut.count, 1);
  t.mock.method(store, "saveBlob", () => ({ ok: false, reason: "budget" }));
  const refused = applyGeminiLocalCuts(request(9300), cfg, store);
  assert.equal(refused.skipReason, "native-summary-backup-failed");
  assert.deepEqual(refused.payload, request(9300));
});

test("a large unshortened checkpoint retries one confirmed overflow, never other errors", async t => {
  const { store, settings } = await fixture(t);
  process.env.SPINE_THUNDER = "0";
  const calls = [];
  let message = "maximum context length exceeded";
  const upstream = http.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    calls.push(JSON.parse(data));
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message } }));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const bridge = await startSpineBridge({
    host: "127.0.0.1", port: 0, codeAssistUpstream: "http://127.0.0.1:" + upstream.address().port,
  });
  try {
    const body = payload([user("test evidence\n".repeat(23000)), ...tail], "checkpoint");
    const post = () => fetch("http://127.0.0.1:" + bridge.address().port + "/v1internal:streamGenerateContent", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const overflow = await post();
    assert.equal(overflow.headers.get("x-spine-skip-reason"), "native-summary-overflow-retry");
    assert.equal((await overflow.json()).error.message, message);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], body);
    assert.ok(calls[1].request.contents[0].parts[0].text.length < body.request.contents[0].parts[0].text.length);
    assert.deepEqual(calls[1].request.contents.slice(1), tail);
    message = "invalid tool schema";
    const other = await post();
    assert.equal(other.status, 400);
    assert.equal((await other.json()).error.message, message);
    assert.equal(calls.length, 3);
    assert.equal(store.getStats(settings).byKind.cut.count, 1);
  } finally {
    await bridge.closeAll();
    await new Promise(resolve => upstream.close(resolve));
  }
});

test("a cached proxy batch is recorded once by stats --review and economics across a replay", async t => {
  const { root, store } = await fixture(t);
  const previous = process.env.SPINE_OBSERVE_CUTS;
  process.env.SPINE_OBSERVE_CUTS = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_OBSERVE_CUTS;
    else process.env.SPINE_OBSERVE_CUTS = previous;
  });
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ response: { usageMetadata: {
      promptTokenCount: 18000, cachedContentTokenCount: 13000, candidatesTokenCount: 250, totalTokenCount: 18250,
    } } }));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + upstream.address().port;
  const cfg = {
    codeAssistUpstream: base, engineMode: "auto", stageFold: false, autoStartBridge: false,
    minTokens: 3000, chunkMin: 600, keepRounds: 1, keepRoundTokens: 3000,
  };
  writeFileSync(join(root, "settings.json"), JSON.stringify(cfg));
  const bridge = await startSpineBridge({ host: "127.0.0.1", port: 0 });
  try {
    const post = async contents => {
      const res = await fetch("http://127.0.0.1:" + bridge.address().port + "/v1internal:generateContent", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload(contents)),
      });
      await res.text();
      return res.headers;
    };
    const first = user("test proxy");
    await post([first]);
    assert.equal(JSON.parse(store.getSessionState(conversation).penroStateJson).observedCache, true);
    const work = ["a", "b", "c", "d"].flatMap(id => [
      { role: "model", parts: [{ functionCall: { id, name: "read_file", args: { Path: id } } }] },
      { role: "model", parts: [{ functionResponse: { id, name: "read_file", response: { output: "tool text\n".repeat(1400) } } }] },
    ]);
    const contents = [first, ...work, { role: "model", parts: [{ text: "done" }] }, user("next")];
    const cuts = Number((await post(contents)).get("x-spine-cuts-new"));
    assert.ok(cuts > 0);
    assert.equal(Number((await post(contents)).get("x-spine-cuts-replayed")), cuts);
    const cli = (...args) => JSON.parse(execFileSync(process.execPath, [
      "--no-warnings", "dist/agy-live-compact.mjs", "cli", ...args, "--json",
    ], { encoding: "utf8" }));
    const review = cli("stats", "--review")["turn-end"];
    const usage = cli("economics")["turn-end"];
    assert.equal(review.batches, 1);
    assert.equal(review.cuts, cuts);
    assert.equal(usage.paired, 1);
    assert.equal(usage.before.input, 5000);
    assert.equal(usage.after.read, 13000);
    assert.equal(usage.rewrite, review.rewriteTokens);
  } finally {
    await bridge.closeAll();
    await new Promise(resolve => upstream.close(resolve));
  }
});
