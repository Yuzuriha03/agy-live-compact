import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { offload } from "../src/upstream/penro-ingress.js";
import { loadArchive, readArchive } from "../src/upstream/penro-vault.js";
import { PolicyController } from "../src/upstream/penro-policy.js";
import { estimateContent, estimateMessage } from "../src/upstream/token-meter/estimate.js";
import {
  applyGeminiLocalCuts, evaluateIngressOffload, executeUpstreamContextTool, loadSettings, openSpineStore,
} from "../dist/agy-live-compact.mjs";

const bundle = fileURLToPath(new URL("../dist/agy-live-compact.mjs", import.meta.url));
const conversationId = "ingress-fixture";
const text = "Documentation: [shadow:ingress:sample] <penro_directory>\r\n" +
  "one\r\ntwo\r\n".repeat(5600) + "x".repeat(24500) + "\r\nend";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ingress-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function hook(dir, callId, result, extra = {}) {
  const proc = spawnSync(process.execPath, [bundle, "hook", "post-tool-use"], {
    windowsHide: true,
    encoding: "utf8",
    input: JSON.stringify({
      conversationId, stepIdx: 3, result,
      toolCall: { id: callId, name: "read_file", args: { Path: "notes.md" } },
      ...extra,
    }),
    env: { ...process.env, SPINE_SHADOW_DIR: dir, SPINE_AUTO_BRIDGE: "0" },
  });
  assert.equal(proc.status, 0, proc.stderr);
  return JSON.parse(proc.stdout);
}

test("native DSH and hook preserve identical source bytes, marker text and cursor ranges", async (t) => {
  const root = fixture(t);
  const dir = path.join(root, "host");
  const callId = "call_reference";
  const target = "ingress:" + callId;
  const estimate = (t) => estimateContent([{ type: "text", text: String(t ?? "") }]);
  const agent = { session: { id: conversationId } };
  const engine = { stateFor: () => ({}), shadowProtection: () => ({}) };
  const control = {
    sealed: () => false, log: () => {}, pending: new Map(), steps: 0, latest: 0, estimate,
    policy: new PolicyController({ usableWindow: 200000, rates: [1.25, 0.125, 10], preset: "latest" }),
  };
  const host = hook(dir, callId, text);
  assert.ok(host.overwriteResult?.includes("[shadow:" + target + "]"));
  assert.deepEqual(hook(dir, callId, "different".repeat(11000)), {});
  const store = await openSpineStore(dir);
  try {
    // The reference implementation uses its own filesystem backend and PowerShell environment.
    process.env.SPINE_SHADOW_DIR = path.join(root, "reference");
    delete process.env.PSModulePath;
    const native = offload(
      engine, { name: "read_file", callId, agent, arguments: { path: "notes.md" } },
      { content: [{ type: "text", text }] }, control, { ingressOffload: true }
    );
    const prefix = "[Live Compact ingress preview:";
    assert.equal(host.overwriteResult.split(prefix)[0], native.content[0].text.split(prefix)[0]);
    const original = loadArchive(agent.session, target).text;
    assert.equal(original, text);
    assert.equal(store.getScopedBlob(target, conversationId).rawText, original);
    const settings = loadSettings({ SPINE_SHADOW_DIR: dir });
    for (const args of [
      { target, limit: 2 },
      { target: target + "#L3-L7" },
      { target, offset: 11202, limit: 1 },
      { target, offset: 11202, column: 8000 },
      { target, query: "end" },
    ]) {
      const reference = readArchive(agent.session, args, estimate);
      const actual = await executeUpstreamContextTool("read", { conversationId, ...args }, store, settings);
      assert.deepEqual(JSON.parse(actual.text), reference);
    }
  } finally {
    store.close();
  }
});

test("bridge archives a newly completed result once and only replays the same bytes", async (t) => {
  const dir = fixture(t);
  const store = await openSpineStore(dir);
  const settings = loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const call = { name: "read_file", id: "call_bridge" };
  const messages = [
    { role: "user", parts: [{ text: "Inspect notes." }] },
    { role: "model", parts: [{ functionCall: { ...call, args: { Path: "notes.md" } } }] },
    { role: "user", parts: [{ functionResponse: { ...call, response: { output: text } } }] },
  ];
  const run = contents => applyGeminiLocalCuts({
    conversation_id: conversationId, request: { contents },
  }, settings, store).payload.request.contents[2].parts[0].functionResponse.response.output;
  try {
    const preview = run(messages);
    assert.ok(preview.includes("[shadow:ingress:call_bridge]"));
    assert.equal(messages[2].parts[0].functionResponse.response.output, text);
    assert.equal(run([...messages, { role: "model", parts: [{ text: "Done" }] }]), preview);
    const revised = structuredClone(messages);
    revised[2].parts[0].functionResponse.response.output = text + "new";
    assert.equal(run(revised), text + "new");
    assert.equal(store.getScopedBlob("ingress:call_bridge", conversationId).rawText, text);
    assert.equal(store.getSessionState(conversationId).archiveCount, 1);
  } finally {
    store.close();
  }
});

function tablePair(id, output, meta) {
  const call = { name: "read_file", id };
  return [
    { role: "model", parts: [{ functionCall: { ...call, args: { Path: "notes.md" } } }] },
    { role: "user", parts: [{ functionResponse: { ...call, response: { output }, meta } }] },
  ];
}

function bridgeTable(contents, settings, store) {
  const request = { contents: [{ role: "user", parts: [{ text: "Inspect notes." }] }, ...contents] };
  const result = applyGeminiLocalCuts({ conversation_id: conversationId, request }, settings, store);
  return result.payload.request.contents.at(-1).parts[0].functionResponse.response.output;
}

function tableRows() {
  return Array.from({ length: 1000 }, (_, id) =>
    `{"id":${id},"quantity":9007199254740993,"price":1.00e-090}`);
}

test("an irreducible numeric result stays inline when it fits and carries a gap warning under pressure", t => {
  const settings = loadSettings({ SPINE_SHADOW_DIR: fixture(t), SPINE_MODE: "penro", SPINE_CONTEXT_WINDOW: "200000" });
  const rawText = JSON.stringify(Array.from({ length: 1500 }, (_, id) => ({ id, price: id * id, amount: 12345678 })));
  const evaluate = totalTokensEst => evaluateIngressOffload({
    settings, callId: "full", toolName: "read_file", rawText, explicitIsError: false,
    sessionState: { conversationId, totalTokensEst, penroStateJson: "" },
  });
  assert.equal(evaluate(0).shouldArchive, false);
  const pressured = evaluate(180000);
  assert.equal(pressured.shouldArchive, true);
  assert.match(pressured.previewCard, /incomplete numeric data: read this original/);
  assert.doesNotMatch(pressured.previewCard, /Complete JSON rows/);
});

async function verifyTable(store, settings, id, raw, preview) {
  const target = "ingress:" + id;
  const blob = store.getScopedBlob(target, conversationId, false);
  assert.equal(blob.rawText, raw);
  const meta = JSON.parse(blob.metaJson);
  assert.equal(meta.preview, preview);
  assert.equal(meta.previewTokens, estimateMessage({ role: "tool", content: [{ type: "text", text: preview }] }));
  assert.equal(meta.savedTokens, meta.rawTokens - meta.previewTokens);
  assert.ok(preview.includes("(" + meta.savedTokens + " saved)"));
  assert.match(preview, / — call mcp_agy-live-compact_spine_context /);
  assert.match(preview, /Complete JSON rows/);
  assert.ok(preview.includes('"quantity":9007199254740993,"price":1.00e-090'));

  const lines = [];
  let offset = 1, column = 0;
  while (offset) {
    const response = await executeUpstreamContextTool("read", { conversationId, target, offset, column }, store, settings);
    assert.ok(!response.isError, response.text);
    const page = JSON.parse(response.text);
    for (const row of page.lines) lines[row.line - 1] = (lines[row.line - 1] ?? "") + row.text;
    assert.ok(!page.nextOffset || page.nextOffset > offset || page.nextColumn > column);
    offset = page.nextOffset;
    column = page.nextColumn ?? 0;
  }
  assert.equal(lines.join("\n"), raw);
}

test("Hook and Bridge price the same complete JSON revision and MCP reads the independent original", async t => {
  const rows = tableRows();
  const original = "[" + rows.join(",") + "]";
  rows[500] = '{"id":500,"different":-0}';
  const updated = "[" + rows.join(",") + "]";
  const table = { version: 1, id: "report", revision: 1 };
  const initial = { liveCompact: { table } };
  const next = { liveCompact: { table: { ...table, revision: 2, base: { callId: "before", revision: 1 } } } };
  const dir = fixture(t);
  const transcriptPath = path.join(dir, "transcript.jsonl");
  const history = [{ step_index: 0, type: "USER_INPUT", content: "Inspect notes." }];
  function submit(id, result, resultMeta) {
    const toolCall = { name: "read_file", id, args: { Path: "notes.md" } };
    history.push({ step_index: history.length, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [toolCall] });
    const stepIdx = history.length;
    history.push({ step_index: stepIdx, type: "READ_FILE", status: "DONE", tool_call_id: id, content: result });
    fs.writeFileSync(transcriptPath, history.map(row => JSON.stringify(row)).join("\n") + "\n");
    return hook(dir, id, result, { transcriptPath, stepIdx, resultMeta }).overwriteResult;
  }
  submit("before", original, initial);
  const preview = submit("after", updated, next);
  assert.match(preview, /^Table delta report@2 from report@1/);
  assert.ok(preview.includes('start 500, delete 1, insert [{"id":500,"different":-0}]'));
  assert.match(preview, /Different keys \[500\]/);
  assert.match(preview, /\[501\.\.999\]/);
  const bridge = fixture(t);
  const settings = loadSettings({ SPINE_SHADOW_DIR: bridge, SPINE_MODE: "penro" });
  const store = await openSpineStore(bridge);
  try {
    const prior = tablePair("before", original, initial);
    const card = bridgeTable(prior, settings, store);
    const current = tablePair("after", updated, next);
    assert.equal(bridgeTable([...prior, ...current], settings, store), preview);
    await verifyTable(store, settings, "after", updated, preview);
    const disputed = tablePair("before", card + "!", initial);
    const fallback = bridgeTable([...disputed, ...tablePair("unverified", updated, next)], settings, store);
    assert.match(fallback, /^Table report@2: predecessor unverified/);
  } finally {
    store.close();
  }
});

test("NDJSON comparisons require matching calls and a committed archive before replacement", async t => {
  const dir = fixture(t);
  const store = await openSpineStore(dir);
  const settings = loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const rows = tableRows();
  const prior = tablePair("old", rows.join("\r\n"));
  rows[678] = '{"id":678,"quantity":-0,"price":1.00e-090}';
  const updated = rows.join("\r\n");
  try {
    bridgeTable(prior, settings, store);
    const preview = bridgeTable([...prior, ...tablePair("new", updated)], settings, store);
    assert.match(preview, /^Current rows vs previous observation/);
    assert.match(preview, /NDJSON \(1000 records\)/);
    assert.ok(preview.includes('[678] ' + rows[678]));
    await verifyTable(store, settings, "new", updated, preview);

    const other = tablePair("other", updated);
    other[0].parts[0].functionCall.args.Path = "other.md";
    assert.doesNotMatch(bridgeTable([...prior, ...other], settings, store), /previous observation/);
    const archives = store.getSessionState(conversationId).archiveCount;
    const save = store.saveBlob.bind(store);
    let rejected = 0;
    store.saveBlob = input => {
      if (input.kind !== "ingress") return save(input);
      rejected++;
      return { ok: false, reason: "quota" };
    };
    assert.equal(bridgeTable([...prior, ...tablePair("denied", updated)], settings, store), updated);
    assert.equal(rejected, 1);
    assert.equal(store.getScopedBlob("ingress:denied", conversationId), undefined);
    assert.equal(store.getSessionState(conversationId).archiveCount, archives);
  } finally {
    store.close();
  }
});
