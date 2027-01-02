import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { estimateMessage } from "../src/upstream/token-meter/estimate.js";
import {
  applyGeminiLocalCuts, executeUpstreamContextTool, loadSettings, openSpineStore, sessionStatus, startSpineBridge,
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
  writeFileSync(join(root, "settings.json"), JSON.stringify({ autoStartBridge: false, stageFold: false, minTokens: 1, billingMode: "metered" }));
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

test("protected replay adjusts only an implicit pressure budget on the same model route", async t => {
  const { root, store } = await fixture(t);
  process.env.SPINE_THUNDER = "0";
  const history = [user("x".repeat(680000))];
  const prepare = options => {
    writeFileSync(join(root, "settings.json"), JSON.stringify({
      contextWindow: 200000, appendOnlyReasoningGuard: "on", stageFold: false, ...options,
    }));
    const settings = loadSettings();
    const original = payload(history);
    original.request.generationConfig.maxOutputTokens = 8192;
    applyGeminiLocalCuts(original, settings, store);
    return settings;
  };
  const send = (settings, input) => applyGeminiLocalCuts(input, settings, store).payload.request.generationConfig;
  const checkpoint = payload([...history, ...tail], "checkpoint");
  const settings = prepare({});
  assert.equal(send(settings, checkpoint).maxOutputTokens, 28771);
  assert.equal(checkpoint.request.generationConfig.maxOutputTokens, undefined);
  assert.equal(send(settings, { ...checkpoint, model: "other" }).maxOutputTokens, undefined);
  const explicit = structuredClone(checkpoint);
  explicit.request.generationConfig.maxOutputTokens = 30000;
  assert.equal(send(settings, explicit).maxOutputTokens, 30000);
  assert.equal(send(prepare({ headroomTokens: 65536 }), checkpoint).maxOutputTokens, undefined);
  const policy = { provider: "antigravity", model: checkpoint.model };
  assert.equal(send(prepare({ modelPolicies: [{ ...policy, maxTokens: 12000 }] }), checkpoint).maxOutputTokens, 12000);
  assert.equal(send(prepare({ minSummaryTokens: 30000 }), checkpoint).maxOutputTokens, 40000);
  assert.equal(send(prepare({ minSummaryTokens: 30000, modelPolicies: [{ ...policy, minSummaryTokens: 24000 }] }),
    checkpoint).maxOutputTokens, 32000);
  assert.equal(send(prepare({ modelPolicies: [{ ...policy, headroomTokens: 65536 }] }), checkpoint).maxOutputTokens, undefined);
});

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
    const summary = calls.at(-1).request.contents[0].parts[0].text;
    const target = summary.match(/\[shadow:(official:\d+-[a-f0-9]{8})\]/)?.[1];
    assert.ok(target, summary);
    assert.match(summary, /Call mcp_agy-live-compact_spine_context/);
    assert.match(summary, /Never invent or redefine missing codebooks/);
    assert.ok(summary.endsWith("</CONTEXT_SUMMARY>"));
    assert.equal(store.recentArchivePointers(conversation)[0].target, target);
    const tool = (action, args) => executeUpstreamContextTool(action, { conversationId: conversation, ...args }, store, settings);
    const page = await tool("read", { target, query: "SKY-7106" });
    assert.equal(page.isError, undefined, page.text);
    assert.deepEqual(JSON.parse(JSON.parse(page.text).lines[0].text), history);
    const index = await tool("read", { target: "fold:index" });
    assert.ok(index.text.includes(target), index.text);
    assert.equal(JSON.parse((await tool("find", { queries: ["SKY-7106"] })).text).archiveMatches[0].refId, target);
    assert.equal((await tool("read", { conversationId: "other", target })).isError, true);
    assert.equal((await post(after)).get("x-spine-tokens-before"), "90000");
    assert.equal(calls.at(-1).request.contents[0].parts[0].text, summary);
    assert.equal(store.updateCheckpoint(conversation, state => state.officialBackups.length), 1);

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

test("Gemini official references require a completed response and the matching summary", async t => {
  const { store, settings } = await fixture(t);
  process.env.SPINE_THUNDER = "0";
  const history = [user("T1 = pending approval")];
  const summary = "<summary>Retain T1</summary>";
  const key = "cut:official_" + createHash("sha256").update("# spine-session " + conversation + "\n" +
    JSON.stringify(history)).digest("hex").slice(0, 24);
  const messages = [];
  let finishReason = "MAX_TOKENS";
  const upstream = http.createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    messages.push(JSON.parse(raw).contents);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ candidates: [{ finishReason, content: { parts: [{ text: summary }] } }] }));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const bridge = await startSpineBridge({
    host: "127.0.0.1", port: 0, geminiApiUpstream: "http://127.0.0.1:" + upstream.address().port,
  });
  const send = async (contents, requestType) => {
    const url = "http://127.0.0.1:" + bridge.address().port + "/v1beta/models/gemini-2.5-pro:generateContent";
    const res = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: conversation, contents, requestType }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).candidates[0].content.parts[0].text, summary);
    return messages.at(-1)[0].parts[0].text;
  };
  const tool = (action, args) => executeUpstreamContextTool(action, { conversationId: conversation, ...args }, store, settings);
  const compact = () => send([...history, ...tail], "checkpoint");
  const resume = text => send([user("<CONTEXT_SUMMARY>" + text + "</CONTEXT_SUMMARY>"), user("continue")], "agent");
  try {
    await compact();
    assert.ok(store.getScopedBlob(key, conversation, false));
    assert.equal((await tool("read", { target: key })).isError, true);
    assert.deepEqual(store.recentArchivePointers(conversation), []);
    assert.doesNotMatch(await resume("Retain T1"), /shadow:official:/);
    finishReason = "STOP";
    await compact();
    assert.doesNotMatch(await resume("Retain T2"), /shadow:official:/);
    const target = (await resume("Retain T1")).match(/\[shadow:(official:\d+-[a-f0-9]{8})\]/)?.[1];
    assert.ok(target);
    assert.match((await tool("read", { target })).text, /pending approval/);
    assert.equal((await tool("checkpoint", { summary: "record original", archives: [target] })).isError, undefined);
    assert.equal(store.deleteBlob(key, conversation), true);
    assert.equal((await tool("read", { target })).isError, true);
    assert.doesNotMatch(await resume("Retain T1"), /shadow:official:/);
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
  assert.equal(store.getStats(settings).byKind.cut.count, 1);
  process.env.SPINE_THUNDER = "1";
  t.mock.method(store, "saveBlob", () => ({ ok: false, reason: "budget" }));
  const result = applyGeminiLocalCuts(input, settings, store);
  assert.equal(result.skipReason, "native-summary-backup-failed");
  assert.deepEqual(result.payload, original);
  assert.equal(store.getStats(settings).byKind.cut.count, 1);
});

test("an oversized native backup is refused before storage or rotation even after lowering the live limit", async t => {
  const { settings, store } = await fixture(t);
  const earlier = applyGeminiLocalCuts(payload([user("Keep this evidence"), ...tail], "checkpoint"), settings, store);
  const save = t.mock.method(store, "saveBlob");
  const input = payload([user("原文".repeat(16000)), ...tail], "checkpoint");
  const live = { ...settings, shadowMaxBytes: 64_000, contextWindow: 8_000 };
  for (const mode of ["0", "1"]) {
    process.env.SPINE_THUNDER = mode;
    const result = applyGeminiLocalCuts(input, live, store);
    assert.equal(result.skipReason, "native-summary-backup-failed");
    assert.equal(result.officialBackupRef, undefined);
    assert.equal(result.payload, input);
  }
  assert.equal(save.mock.callCount(), 0);
  assert.match(store.getScopedBlob(earlier.officialBackupRef, conversation, false).rawText, /Keep this evidence/);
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
  const cfg = { ...settings, contextWindow: 10_000, thresholdRatio: 0.5 };
  const request = count => payload([user("a".repeat((count - 8) * 4)), ...tail], "checkpoint");
  assert.equal(applyGeminiLocalCuts(request(8200), cfg, store).skipReason, "native-summary");
  assert.equal(store.getStats(settings).byKind.cut.count, 1);
  const oversized = request(8201);
  const slim = applyGeminiLocalCuts(oversized, { ...cfg, thresholdRatio: 0.95 }, store);
  assert.equal(slim.skipReason, "native-summary-pre-slim");
  assert.equal("inputTokens" in slim.payload.request, false);
  assert.ok(slim.afterTokens < slim.beforeTokens);
  assert.deepEqual(slim.payload.request.contents.slice(1), tail);
  assert.ok(slim.payload.request.contents[0].parts[0].text.length <= 20000);
  assert.equal(store.getStats(settings).byKind.cut.count, 2);
  t.mock.method(store, "saveBlob", () => ({ ok: false, reason: "budget" }));
  const refused = applyGeminiLocalCuts(request(9300), cfg, store);
  assert.equal(refused.skipReason, "native-summary-backup-failed");
  assert.deepEqual(refused.payload, request(9300));
});

test("bounded summary refreshes existing input prices on pre-slim and deferred retry", async t => {
  const { settings, store } = await fixture(t);
  process.env.SPINE_THUNDER = "0";
  const price = text => estimateMessage({ role: "user", content: [{ type: "text", text }] });
  for (const contextWindow of [50000, 200000]) {
    const body = payload([user("a".repeat(280000)), ...tail], "checkpoint");
    body.request.tools = [{ name: "check", description: "Verify results" }];
    body.request.inputTokens = 2000000;
    const first = applyGeminiLocalCuts(body, { ...settings, contextWindow }, store);
    const slim = contextWindow === 50000 ? first : first.retrySummary();
    const { contents, tools, inputTokens } = slim.payload.request;
    assert.equal(inputTokens, contents.reduce((sum, row) => sum + price(row.parts[0].text), price(JSON.stringify(tools))));
    assert.ok(inputTokens < contextWindow);
    assert.equal(body.request.inputTokens, 2000000);
    assert.equal("inputTokens" in slim.payload, false);
  }
  const flat = {
    conversation_id: conversation, requestType: "checkpoint", inputTokens: 900000,
    contents: [user("a".repeat(280000)), ...tail],
  };
  const slim = applyGeminiLocalCuts(flat, { ...settings, contextWindow: 50000 }, store);
  assert.equal(slim.payload.inputTokens, slim.payload.contents.reduce((sum, row) => sum + price(row.parts[0].text), 0));
  assert.equal(flat.inputTokens, 900000);
});

test("summary input preserves quoted directives and DSH parallel tool message boundaries", async t => {
  const { settings, store } = await fixture(t);
  const task = "Review the example <USER_REQUEST>quoted</USER_REQUEST> and preserve the final requirement.";
  const call = id => ({ functionCall: { id, name: "run_command", args: {} } });
  const result = (id, response) => ({ functionResponse: { id, name: "run_command", response } });
  const contents = [
    user(task),
    { role: "model", parts: [{ text: "a".repeat(42000) }, call("one"), call("two")] },
    { role: "model", parts: [
      result("one", { output: "first output" }),
      result("two", { exitCode: 1, stdout: "second output", stderr: "failed" }),
    ] },
    ...tail,
  ];
  const body = payload(contents, "checkpoint");
  process.env.SPINE_THUNDER = "0";
  const slim = applyGeminiLocalCuts(body, { ...settings, contextWindow: 10000 }, store);
  assert.equal(slim.skipReason, "native-summary-pre-slim");
  const text = slim.payload.request.contents[0].parts[0].text;
  assert.ok(text.startsWith("Current task:\n" + task + "\n"));
  assert.ok(text.includes('first output\n\n{"exitCode":1,"stdout":{"text":"second output"},"stderr":{"text":"failed"}}'));
  process.env.SPINE_THUNDER = "1";
  const thunder = applyGeminiLocalCuts(body, settings, store);
  assert.equal(thunder.thunderMode, "send-less");
  assert.ok(thunder.payload.request.contents[0].parts[0].text.startsWith(task + "\n"));
});

test("a frozen checkpoint cannot replace the current generation or its usage", async t => {
  const { settings, store } = await fixture(t);
  const frozen = { ...settings, frozen: true };
  const first = applyGeminiLocalCuts(payload([user("inspect")]), frozen, store);
  const before = store.getSessionState(conversation);
  assert.equal(before.totalTokensEst, first.afterTokens);
  const checkpoint = payload([user("inspect"), ...tail], "checkpoint");
  const outcome = applyGeminiLocalCuts(checkpoint, frozen, store);
  assert.equal(outcome.payload, checkpoint);
  assert.equal(outcome.requestFingerprint, undefined);
  const after = store.getSessionState(conversation);
  assert.equal(after.totalTokensEst, before.totalTokensEst);
  assert.equal(after.penroStateJson, before.penroStateJson);
  assert.equal(store.recentArchivePointers(conversation).length, 0);
});

test("a deferred overflow retry requires the original verified backup to still exist", async t => {
  const { settings, store } = await fixture(t);
  process.env.SPINE_THUNDER = "0";
  const body = payload([user("a".repeat(280000)), ...tail], "checkpoint");
  const outcome = applyGeminiLocalCuts(body, { ...settings, contextWindow: 200000 }, store);
  assert.equal(typeof outcome.retrySummary, "function");
  const ref = store.recentArchivePointers(conversation).find(item => item.target.startsWith("cut:official_"));
  assert.equal(store.deleteBlob(ref.target, conversation), true);
  const retry = outcome.retrySummary();
  assert.equal(retry.skipReason, "native-summary-backup-failed");
  assert.equal(retry.payload, body);
  assert.equal(retry.afterTokens, outcome.beforeTokens);
});

test("official backups restore only verified, uniquely paired tool excerpts in the same session", async t => {
  const { settings, store } = await fixture(t);
  process.env.SPINE_THUNDER = "0";
  const original = "head\noriginal only\ntail";
  const excerpt = "head\n[... tool result middle pruned ...]\ntail";
  const pair = (id, output, name = "read_file", args = {}) => [
    { role: "model", parts: [{ functionCall: { id, name, args } }] },
    { role: "model", parts: [{ functionResponse: { id, name, response: { output } } }] },
  ];
  const ids = ["same", "dup", "wrong", "tool", "quoted", "wrong-tail", "bare", "missing-call"];
  const command = (id, output, line) => pair(id, output, "run_command", { CommandLine: line });
  const first = [
    user("inspect"), ...ids.flatMap(id => pair(id, original)),
    ...command("changed", original, "run1"), ...command("by-name", original, "run1"),
  ];
  applyGeminiLocalCuts(payload(first), { ...settings, localCut: true, ingressOffload: false }, store);
  assert.equal(store.getScopedBlob("raw:same", conversation, false).rawText, original);
  assert.ok(store.saveBlob({ conversationId: "other", refId: "raw:foreign", toolName: "read_file",
    rawText: original, kind: "cut", meta: { rawToolResult: true } }).ok);
  assert.ok(store.saveBlob({ conversationId: conversation, refId: "raw:legacy", toolName: "read_file",
    rawText: original, kind: "cut", meta: { rawToolResult: true } }).ok);
  const legacy = await executeUpstreamContextTool("read", { conversationId: conversation, target: "legacy" }, store, settings);
  assert.match(legacy.text, /original only/);
  const byName = command("by-name", excerpt, "run1");
  delete byName[1].parts[0].functionResponse.id;
  const history = [
    user(excerpt), ...pair("same", excerpt), ...pair("dup", excerpt), ...pair("dup", excerpt),
    ...pair("wrong", "bad " + excerpt), ...pair("tool", excerpt, "run_command"),
    ...pair("quoted", excerpt.replace("\n[", " [")), ...pair("foreign", excerpt),
    ...pair("wrong-tail", excerpt + " changed"), ...pair("bare", excerpt.split("\n")[1]),
    pair("missing-call", excerpt)[1], ...pair("legacy", excerpt),
    ...command("changed", excerpt, "run999"), ...byName,
  ];
  const body = payload([...history, ...tail], "checkpoint");
  const before = structuredClone(body);
  const outcome = applyGeminiLocalCuts(body, settings, store);
  assert.deepEqual(outcome.payload, before);
  const ref = store.recentArchivePointers(conversation).find(item => item.target.startsWith("cut:official_"));
  const backup = store.getScopedBlob(ref.target, conversation, false).rawText;
  const restored = JSON.parse(backup.slice(backup.indexOf("\n") + 1));
  const expected = structuredClone(history);
  expected[2].parts[0].functionResponse.response.output = original;
  expected.at(-1).parts[0].functionResponse.response.output = original;
  assert.deepEqual(restored, expected);
});

test("checkpoint restoration disambiguates Hook steps and identical ingress/raw bodies", async t => {
  const { settings, store } = await fixture(t);
  process.env.SPINE_THUNDER = "0";
  const id = "reuse";
  const history = output => [
    user("inspect"),
    { role: "model", parts: [{ functionCall: { id, name: "read_file", args: { Path: "a" } } }] },
    { role: "model", parts: [{ functionResponse: { id, name: "read_file", response: { output } } }] },
  ];
  const original = "head\n" + "example line of evidence\n".repeat(3000) + "tail";
  const first = applyGeminiLocalCuts(payload(history(original)), {
    ...settings, engineMode: "cloud", ingressOffload: true, stageFold: false,
  }, store);
  const preview = first.payload.request.contents[2].parts[0].functionResponse.response.output;
  assert.match(preview, /shadow:ingress:reuse/);
  const seed = history("other");
  seed[1].parts[0].functionCall.id = seed[2].parts[0].functionResponse.id = "seed";
  applyGeminiLocalCuts(payload(seed), { ...settings, localCut: true, ingressOffload: false }, store);
  const { rawCallBinding } = JSON.parse(store.getScopedBlob("raw:seed", conversation, false).metaJson);
  assert.ok(rawCallBinding);
  const add = (stepIdx, rawText, isError = false) => {
    assert.ok(store.saveBlob({
      refId: "raw:reuse" + (stepIdx === 2 ? "" : "#S" + stepIdx), conversationId: conversation,
      kind: "cut", toolName: "read_file", isError, rawText,
      meta: { rawToolResult: true, rawCallBinding, stepIdx },
    }).ok);
  };
  let task = 0;
  const archived = output => {
    const contents = history(output);
    contents[0] = user("checkpoint " + ++task);
    const request = payload([...contents, ...tail], "checkpoint");
    const outcome = applyGeminiLocalCuts(request, settings, store);
    assert.equal(outcome.payload.request.contents[2].parts[0].functionResponse.response.output, output);
    const ref = store.recentArchivePointers(conversation).find(item => item.target.startsWith("cut:official_"));
    const backup = store.getScopedBlob(ref.target, conversation, false).rawText;
    return JSON.parse(backup.slice(backup.indexOf("\n") + 1))[2].parts[0].functionResponse.response.output;
  };
  const excerpt = "head\n[... tool result middle pruned ...]\ntail";
  add(2, original);
  add(5, "head\nerror\ntail", true);
  assert.equal(archived(excerpt), original);
  add(9, "head\ndifferent\ntail");
  assert.equal(archived(excerpt), excerpt);
  assert.equal(archived(excerpt.replace("head", "head\ndiff")), "head\ndifferent\ntail");
  assert.equal(archived(preview), original);
  assert.equal(archived("changed " + preview), "changed " + preview);
});

function interruptedHistory() {
  const work = [1, 2, 3, 4, 5].flatMap(n => {
    const tool = { name: "run_command", id: "work" + n };
    return [
      { role: "model", parts: [{ functionCall: { ...tool, args: { command: "cat report" + n } } }] },
      { role: "user", parts: [{ functionResponse: { ...tool, response: { output: ("test data " + n + "\n").repeat(6200) } } }] },
    ];
  });
  return [user("preserve constraints"), ...work, { role: "model", interrupted: true, parts: [{ text: "partial" }] }, user("finish")];
}

test("interrupted over-window histories retain their task, newest tool and verified recall across resends", async t => {
  const { store, settings } = await fixture(t);
  const cfg = { ...settings, contextWindow: 64000, keepRounds: 1, ingressOffload: false };
  const original = interruptedHistory();
  for (const flags of [{ frozen: true }, { localCut: false }, { appendOnlyReasoningGuard: "on" }]) {
    const unchanged = applyGeminiLocalCuts(payload(original), { ...cfg, ...flags }, store);
    assert.deepEqual(unchanged.payload.request.contents, original);
  }
  assert.equal(store.listCuts(conversation).length, 0);
  const first = applyGeminiLocalCuts(payload(original), cfg, store);
  assert.ok(first.beforeTokens > cfg.contextWindow);
  assert.ok(first.afterTokens < cfg.contextWindow);
  assert.equal(first.newCuts, 1);
  assert.deepEqual(first.payload.request.contents[0], original[0]);
  assert.deepEqual(first.payload.request.contents.slice(-4), original.slice(-4));
  const cut = store.listCuts(conversation)[0];
  const page = await executeUpstreamContextTool("read", {
    conversationId: conversation, target: "cut:" + cut.cutId,
  }, store, cfg);
  assert.equal(page.isError, undefined, page.text);
  assert.match(page.text, /test data 1/);
  const again = applyGeminiLocalCuts(payload(original), cfg, store);
  assert.equal(again.replayedCuts, 1);
  assert.equal(again.newCuts, 0);
  assert.deepEqual(again.payload, first.payload);
});

test("an ordinary generation can recover once on explicit overflow, never on cancellation, quota or transport loss", async t => {
  const { store } = await fixture(t);
  const uploads = [];
  let outcome = "reset";
  let started;
  const pending = new Promise(resolve => { started = resolve; });
  const upstream = http.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    uploads.push(JSON.parse(data));
    if (outcome === "reset") return req.socket.destroy();
    if (outcome === "wait") return started();
    const status = outcome === "quota" ? 429 : outcome === "ok" ? 200 : 400;
    const message = "The input token count (98000) exceeds the maximum number of tokens allowed (64000).";
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(status === 200 ? { usageMetadata: { promptTokenCount: 59000 } } : {
      error: { status: outcome === "cancel" ? "CANCELLED" : "INVALID_ARGUMENT", message },
    }));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const bridge = await startSpineBridge({
    host: "127.0.0.1", port: 0, codeAssistUpstream: "http://127.0.0.1:" + upstream.address().port,
  });
  try {
    const original = payload(interruptedHistory());
    const post = signal => fetch("http://127.0.0.1:" + bridge.address().port + "/v1internal:streamGenerateContent", {
      method: "POST", body: JSON.stringify(original), signal,
    });
    for (const [failure, status] of [["reset", 502], ["quota", 429], ["cancel", 400]]) {
      outcome = failure;
      const n = uploads.length;
      const res = await post();
      assert.equal(res.status, status);
      await res.text();
      assert.equal(uploads.length, n + 1);
    }
    outcome = "wait";
    const stop = new AbortController();
    const interrupted = post(stop.signal);
    await pending;
    stop.abort();
    await assert.rejects(interrupted, { name: "AbortError" });
    assert.equal(store.listCuts(conversation).length, 0);
    outcome = "overflow";
    const count = uploads.length;
    const rejected = await post();
    await rejected.text();
    assert.equal(uploads.length, count + 2);
    assert.equal(rejected.headers.get("x-spine-skip-reason"), "context-overflow-retry");
    assert.ok(JSON.stringify(uploads.at(-1)).length < JSON.stringify(uploads.at(-2)).length);
    assert.deepEqual(uploads.at(-1).request.contents.slice(-4), original.request.contents.slice(-4));
    outcome = "ok";
    const next = await post();
    await next.text();
    assert.equal(next.status, 200);
    assert.equal(next.headers.get("x-spine-cuts-replayed"), "1");
    assert.deepEqual(uploads.at(-1), uploads.at(-2));
    assert.equal(uploads.length, count + 3);
  } finally {
    await bridge.closeAll();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
});

test("a large unshortened checkpoint retries one confirmed overflow, never other errors", async t => {
  const { store, settings } = await fixture(t);
  process.env.SPINE_THUNDER = "0";
  const calls = [];
  let error = { message: "maximum context length exceeded" };
  let status = 400;
  let contentType = "application/json";
  const upstream = http.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    calls.push(JSON.parse(data));
    res.writeHead(status, { "content-type": contentType });
    res.end(JSON.stringify({ error }));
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
    assert.deepEqual((await overflow.json()).error, error);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], body);
    assert.ok(calls[1].request.contents[0].parts[0].text.length < body.request.contents[0].parts[0].text.length);
    assert.deepEqual(calls[1].request.contents.slice(1), tail);
    error = { message: "invalid tool schema" };
    const other = await post();
    assert.equal(other.status, 400);
    assert.deepEqual((await other.json()).error, error);
    assert.equal(calls.length, 3);
    status = 500;
    error = { code: "CONTEXT_LENGTH_EXCEEDED" };
    const serverOverflow = await post();
    assert.equal(serverOverflow.headers.get("x-spine-skip-reason"), "native-summary-overflow-retry");
    assert.deepEqual((await serverOverflow.json()).error, error);
    assert.equal(calls.length, 5);
    assert.deepEqual(calls[3], body);
    assert.deepEqual(calls[4], calls[1]);
    for (const [type, failure] of [
      ["application/json", { message: "internal server error" }],
      ["application/json", { status: "CANCELLED", message: "maximum context length exceeded" }],
      ["text/event-stream; charset=utf-8", { code: "CONTEXT_LENGTH_EXCEEDED" }],
    ]) {
      contentType = type;
      error = failure;
      const prior = calls.length;
      const res = await post();
      assert.equal(res.status, 500);
      assert.deepEqual((await res.json()).error, error);
      assert.equal(calls.length, prior + 1);
    }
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
    codeAssistUpstream: base, engineMode: "auto", billingMode: "metered", stageFold: false, autoStartBridge: false,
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
    const cut = await post(contents);
    const cuts = Number(cut.get("x-spine-cuts-new"));
    assert.ok(cuts > 0);
    const quote = () => sessionStatus(store, loadSettings(), conversation).estimatedSavingsUsd;
    const firstAmount = quote();
    const replay = await post(contents);
    assert.equal(Number(replay.get("x-spine-cuts-replayed")), cuts);
    const saved = Number(replay.get("x-spine-tokens-before")) - Number(replay.get("x-spine-tokens-after"));
    assert.ok(saved > 0);
    assert.equal(quote(), firstAmount + saved * 0.125 / 1e6);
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
