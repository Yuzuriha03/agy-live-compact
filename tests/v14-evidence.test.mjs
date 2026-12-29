import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyGeminiLocalCuts, executeUpstreamContextTool, loadSettings, openSpineStore,
} from "../dist/agy-live-compact.mjs";

const user = text => ({ role: "user", parts: [{ text }] });
const model = text => ({ role: "model", parts: [{ text }] });
function pair(id, output, name = "read_file", args = { Path: id + ".txt" }) {
  return [
    { role: "model", parts: [{ functionCall: { name, id, args } }] },
    { role: "model", parts: [{ functionResponse: { name, id, response: { output } } }] },
  ];
}

async function fixture(t, source, fold = false) {
  const dir = mkdtempSync(join(tmpdir(), "agy-evidence-"));
  const store = await openSpineStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const id = "evidence-test";
  const settings = loadSettings({
    SPINE_SHADOW_DIR: dir, SPINE_ENGINE: "cloud", SPINE_BILLING_MODE: "metered",
    SPINE_KEEP_ROUNDS: "1", SPINE_KEEP_ROUND_TOKENS: "3000", SPINE_MIN_TOKENS: "3000",
    SPINE_CHUNK_MIN: "600", SPINE_MID_TURN: "0", SPINE_CONTEXT_WINDOW: "21000",
    ...(fold ? { SPINE_MODE: "penro" } : { SPINE_STAGE_FOLD: "0" }),
  });
  const send = contents => applyGeminiLocalCuts(
    { conversation_id: id, request: { contents } }, settings, store, "/v1internal:streamGenerateContent",
  );
  const read = async (target, options = {}, overrides = {}) => {
    const result = await executeUpstreamContextTool("read", { target, conversationId: id, ...options },
      store, { ...settings, ...overrides });
    assert.equal(result.isError, undefined, result.text);
    return JSON.parse(result.text);
  };
  // Two staggered parallel results. Only the first arrives at ingress.
  const [first, result] = pair("original", source);
  const [second, other] = pair("other", "unrelated task material\n".repeat(fold ? 3000 : 1100));
  const start = [user("task 1"), { role: "model", parts: [...first.parts, ...second.parts] }, result];
  const preview = send(start).payload.request.contents[2].parts[0].functionResponse.response.output;
  assert.match(preview, /\[shadow:ingress:original\]/);
  const phase = [...start, other,
    ...(fold ? ["b", "c"].flatMap(k => pair(k, "overview\n".repeat(3700))) : []),
    ...pair("recent", "done"), model("reviewed"), user("continue")];
  return { id, store, settings, send, read, phase, preview };
}

const table = JSON.stringify(Array.from({ length: 2300 }, (_, i) => ({ row: i, id: "group" + i, n: 1 })));

test("a local replacement links exact historical rows only on its first page and verified replay", async t => {
  const { send, phase, read, store, id } = await fixture(t, table);
  const cut = send(phase);
  assert.equal(cut.newCuts, 1, cut.skipReason);
  const target = "cut:" + store.listCuts(id)[0].cutId;
  const { evidence } = await read(target, { limit: 1 });
  assert.equal(evidence.target, "ingress:original");
  assert.equal(evidence.seq, 3);
  assert.equal(evidence.historical, true);
  assert.match(evidence.rows, /\[0\.\.2299\] \{"row":\{\{i\}\},"id":"group\{\{i\}\}","n":1\}/);
  assert.equal((await read(target, { offset: 2, limit: 1 })).evidence, undefined);
  assert.equal((await read(target, { limit: 1 }, { frozen: true })).evidence, undefined);
  assert.equal((await read(target, { limit: 1 }, { enabled: false })).evidence, undefined);
  assert.equal((await read(target, { limit: 1 }, { preset: "paper-v1" })).evidence, undefined);
  assert.equal(send(phase).replayedCuts, 1);
  assert.deepEqual((await read(target, { limit: 1 })).evidence, evidence);

  const card = cut.payload.request.contents[1];
  send([user("different history"), card, user("continue")]);
  assert.equal((await read(target, { limit: 1 })).evidence, undefined);
});

test("a quoted ingress preview from a different call cannot create an evidence binding", async t => {
  const { send, phase, preview, read, store, id } = await fixture(t, table);
  phase[1].parts[0].functionCall.args.Path = "different.txt";
  phase[2].parts[0].functionResponse.response.output = preview;
  const cut = send(phase);
  assert.equal(cut.newCuts, 1, cut.skipReason);
  const target = "cut:" + store.listCuts(id)[0].cutId;
  assert.equal((await read(target, { limit: 1 })).evidence, undefined);
});

test("only a bound fold supplies a unique literal excerpt from its own ingress archive", async t => {
  const line = "This answer contains HIDDENKEY42 detail";
  const source = "alpha alpha alpha line\n".repeat(2900) + line + "\n" + "beta beta beta line\n".repeat(1000);
  const { send, phase, store, id, read, settings } = await fixture(t, source, true);
  assert.equal(send(phase).stageFoldNoticeAttached, true);
  const group = JSON.parse(store.getSessionState(id).surfaceGroupsJson).find(g => g.tool);
  const args = { action: "fold", changes: [{ start_id: group.id, text: "Archive review." }] };
  const fold = await executeUpstreamContextTool("fold", { ...args, conversationId: id }, store, settings);
  assert.equal(fold.isError, undefined, fold.text);
  const [target] = JSON.parse(fold.text).folded;
  const options = { query: "HIDDENKEY42" };
  assert.equal((await read(target, options)).evidence, undefined);
  const bound = [...phase, ...pair("f1", fold.text, "mcp_lc-probe_spine_context", args)];
  assert.equal(send(bound).stageFoldsBound, 1);
  const page = await read(target, options);
  assert.deepEqual(page.lines, []);
  assert.deepEqual(page.evidence, {
    target: "ingress:original", seq: 3, historical: true, line: 2901, column: 0, matchColumn: 21, text: line,
  });
  assert.equal((await read(target, { query: "alpha" })).evidence, undefined);
  assert.equal(send(bound).replayedCuts, 1);
  assert.deepEqual((await read(target, options)).evidence, page.evidence);

  const scoped = store.getScopedBlob.bind(store);
  for (const change of [
    () => undefined,
    blob => ({ ...blob, conversationId: "other" }),
    blob => ({ ...blob, rawText: blob.rawText.replace("detail", "edited") }),
    blob => ({ ...blob, metaJson: JSON.stringify({ ...JSON.parse(blob.metaJson), resultFrom: 100 }) }),
  ]) {
    store.getScopedBlob = (key, ...rest) => key === "ingress:original"
      ? change(scoped(key, ...rest)) : scoped(key, ...rest);
    assert.equal((await read(target, options)).evidence, undefined);
  }
  store.getScopedBlob = scoped;
  store.updateCheckpoint(id, state => { state.parentAgent = { id: "parent", createdAt: Date.now() }; });
  assert.equal((await read(target, options)).evidence, undefined);
});
