import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { POLICY_PRIORS } from "../src/upstream/penro-estimators.js";
import { readable as renderReadableBody, recoverBody as recoverReadableBody } from "../src/upstream/penro-structure-view.js";
import {
  collectReadTargets,
  normalizeReadPath,
  readTargets,
} from "../src/upstream/penro-read-targets.js";

const rootDir = path.resolve(import.meta.dirname, "..");
const bundlePath = process.env.AGY_TEST_BUNDLE
  ? path.resolve(process.env.AGY_TEST_BUNDLE)
  : path.join(rootDir, "dist/agy-live-compact.mjs");
const app = await import(pathToFileURL(bundlePath).href);

// Unit-bundle src/host/read.ts with the same penro-vault lookup binding used by
// scripts/build.mjs so readUpstreamArchivePage can be tested directly.
const readBundle = await build({
  stdin: {
    contents: `
      export {
        parseArchiveTargetSpec,
        readUpstreamArchivePage,
      } from ${JSON.stringify(path.join(rootDir, "src/host/read.ts"))};
      export { estimateTokens } from ${JSON.stringify(path.join(rootDir, "src/cutter/token-estimator.ts"))};
    `,
    resolveDir: rootDir,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  plugins: [{
    name: "agy-test-vault-binding",
    setup(builder) {
      builder.onLoad({ filter: /[\\/]upstream[\\/]penro-vault\.js$/ }, (args) => {
        const source = fs.readFileSync(args.path, "utf8");
        const anchor = "lookup(session, key, resultSeq)";
        assert.ok(source.includes(anchor), "penro-vault lookup binding anchor must exist");
        return {
          contents: source.replace(anchor, "session"),
          resolveDir: path.dirname(args.path),
          loader: "js",
        };
      });
    },
  }],
});
const {
  estimateTokens,
  parseArchiveTargetSpec,
  readUpstreamArchivePage,
} = await import("data:text/javascript;base64," + Buffer.from(readBundle.outputFiles[0].text).toString("base64"));

function makeTemp(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), label));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }));
  return dir;
}

function exactTokens(tokens) {
  const approx = 4 * (tokens - estimateTokens("xxxx") + 1);
  for (let delta = 0; delta <= 256; delta++) {
    for (const n of delta === 0 ? [approx] : [approx - delta, approx + delta]) {
      if (n <= 0) continue;
      const text = "x".repeat(n);
      if (estimateTokens(text) === tokens) return text;
    }
  }
  throw new Error("Unable to build exact token text for " + tokens);
}

test("v13 read-targets separate shell programs, patterns, writes and Shadow paths", () => {
  assert.equal(normalizeReadPath(String.raw`C:\repo\docs\..\src\a.txt`), "C:/repo/src/a.txt");
  assert.deepEqual(readTargets("bash", { command: "grep -n '.penro/history.txt' docs.txt" }), []);
  assert.deepEqual(readTargets("bash", { command: "cat < .penro/history.txt" }), ["history.txt"]);
  assert.deepEqual(collectReadTargets("edit", { path: ".penro/history.txt" }), []);
  assert.deepEqual(collectReadTargets("search", { query: ".penro/history.txt", path: "docs.txt" }), ["docs.txt"]);
});

test("AGY ingress uses upstream read-targets and settings.shadowDir for Shadow directory exclusion", async (t) => {
  const dir = await makeTemp(t, "agy-v13-vault-");
  const otherDir = path.join(dir, "unrelated-root");
  const priorEnv = process.env.SPINE_SHADOW_DIR;
  process.env.SPINE_SHADOW_DIR = otherDir;
  t.after(() => {
    if (priorEnv === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = priorEnv;
  });

  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const sessionState = { conversationId: "conv_v13_vault", totalTokensEst: 0, penroStateJson: "" };
  const huge = "x".repeat(210000);

  const vaultRead = app.evaluateIngressOffload({
    callId: "v13_vault_view",
    toolName: "view_file",
    toolArgs: { Path: path.join(dir, "spine.db") },
    rawText: huge,
    explicitIsError: false,
    settings,
    sessionState,
  });
  assert.equal(vaultRead.shouldArchive, false);
  assert.equal(vaultRead.reason, "excluded-tool-or-vault");

  const vaultShell = app.evaluateIngressOffload({
    callId: "v13_vault_shell",
    toolName: "run_command",
    toolArgs: { CommandLine: 'cat "' + path.join(dir, "spine.db") + '"' },
    rawText: huge,
    explicitIsError: false,
    settings,
    sessionState,
  });
  assert.equal(vaultShell.shouldArchive, false, "CommandLine operand touching settings.shadowDir must be excluded");

  const patternOnly = app.evaluateIngressOffload({
    callId: "v13_pattern_only",
    toolName: "run_command",
    toolArgs: { CommandLine: "grep -n '" + dir + "' docs.txt" },
    rawText: huge,
    explicitIsError: false,
    settings,
    sessionState,
  });
  assert.equal(patternOnly.shouldArchive, true, "a grep pattern naming the Shadow directory is not an archive read");
});

test("v13 pure PTC run_code reads keep the exact 12000-token floor", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-v13-ptc-"));
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const base = {
    toolName: "run_code",
    toolArgs: { code: "await tools.read({ path: 'docs.txt' })" },
    explicitIsError: false,
    settings,
    sessionState: { conversationId: "conv_ptc", totalTokensEst: 90000, penroStateJson: "" },
  };
  try {
    for (const inner of ["read", "read_file", "view", "fs_read", "view_file"]) {
      const atCap = app.evaluateIngressOffload({
        ...base,
        callId: "ptc_at_cap_" + inner,
        ptcDispatches: [{ type: "tool/ptc-dispatch", name: inner, arguments: { path: "docs.txt" } }],
        rawText: exactTokens(12000),
      });
      assert.equal(atCap.thresholdTokens, 12000, inner);
      assert.equal(atCap.shouldArchive, false, inner + " at 12000 stays inline");

      const aboveCap = app.evaluateIngressOffload({
        ...base,
        callId: "ptc_above_cap_" + inner,
        ptcDispatches: [{ type: "tool/ptc-dispatch", name: inner, arguments: { path: "docs.txt" } }],
        rawText: exactTokens(12001),
      });
      assert.equal(aboveCap.shouldArchive, true, inner + " above 12000 offloads");
      assert.equal(aboveCap.reason, "read-hard-cap");
      assert.match(aboveCap.previewCard, /\[shadow:ingress:ptc_above_cap_/);
    }

    for (const [label, dispatches] of [
      ["empty", []],
      ["mixed", [{ name: "read", arguments: { path: "a.txt" } }, { name: "write", arguments: { path: "b.txt" } }]],
      ["unknown", [{ name: "inspect", arguments: { path: "a.txt" } }]],
      ["unrelated", [{ name: "read", rootCallId: "other-call", arguments: { path: "a.txt" } }]],
    ]) {
      const decision = app.evaluateIngressOffload({
        ...base,
        callId: "ptc_normal_" + label,
        ptcDispatches: dispatches,
        rawText: exactTokens(12000),
      });
      assert.ok(decision.thresholdTokens < 12000, label + " must keep normal ingress pricing, got " + decision.thresholdTokens);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("v13 PTC run_code with a nested read from Shadow or frozen settings is not offloaded", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-v13-ptc-vault-"));
  try {
    const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
    const sessionState = { conversationId: "conv_ptc_vault", totalTokensEst: 0, penroStateJson: "" };
    const rawText = "x".repeat(210000);
    const vaultPtc = app.evaluateIngressOffload({
      callId: "ptc_vault_read",
      toolName: "run_code",
      toolArgs: {},
      ptcDispatches: [{ name: "read_file", arguments: { file_path: path.join(dir, "spine.db") } }],
      rawText,
      explicitIsError: false,
      settings,
      sessionState,
    });
    assert.equal(vaultPtc.shouldArchive, false);
    assert.equal(vaultPtc.reason, "excluded-tool-or-vault");

    const frozen = app.evaluateIngressOffload({
      callId: "frozen_read",
      toolName: "read_file",
      toolArgs: { path: "docs.txt" },
      rawText,
      explicitIsError: false,
      settings: { ...settings, frozen: true },
      sessionState,
    });
    assert.equal(frozen.shouldArchive, false);
    assert.equal(frozen.reason, "frozen");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("v13 structure view @@json-layout and @@continued recover exact JSON while paging stays verbatim", () => {
  const samples = [
    ' \n{ "n" : 1e+03, "n":-0, "nested" : [true, {"unicode":"中😀", "s":"a\\nb"}] }\t',
    JSON.stringify({ payload: "𠮷😀中".repeat(6000), list: [1, 2, 3] }),
    "prefix " + "😀\\\"\t".repeat(8000) + " suffix\nlast\n",
    "@@continued 1\n\"literal\"",
    '@@json-layout [[0,"bad"]]\n{"literal":true}',
    '@@literal-body "literal"',
  ];
  for (const raw of samples) {
    const view = renderReadableBody(raw, estimateTokens);
    assert.equal(recoverReadableBody(view), raw);
    assert.ok(view.split("\n").every(line => estimateTokens(line + "\n") <= 2048));
  }

  const toolView = renderReadableBody(
    [{ type: "tool-call", name: "read", arguments: '{"path":"a.json", "limit" : 2}' }],
    estimateTokens,
  );
  assert.match(toolView, /^tool: read\n@@json-layout /);
  assert.equal(
    recoverReadableBody(toolView.slice("tool: read\n".length)),
    '{"path":"a.json", "limit" : 2}',
  );

  // Raw recall must never rewrite stored bytes or shift line numbers, even
  // when lines start with structure-view markers.
  const rawArchive = samples.join("\n") + "\n" + "z".repeat(20000);
  const page1 = readUpstreamArchivePage(rawArchive, { target: "[shadow:ingress:exact#L1-L3]" });
  const rawLines = rawArchive.split("\n");
  assert.equal(page1.offset, 1);
  assert.deepEqual(page1.lines, [
    { line: 1, text: rawLines[0] },
    { line: 2, text: rawLines[1] },
  ]);
  // The third row is over the upstream page budget. Continue at its first
  // column on the next page and verify the entire multi-byte row byte for byte.
  assert.equal(page1.nextOffset, 3);
  let json = "", column = 0;
  do {
    const page = readUpstreamArchivePage(rawArchive, { target: "ingress:exact#L3", column });
    assert.equal(page.lines[0].line, 3);
    assert.ok(page.lines[0].text.isWellFormed());
    json += page.lines[0].text;
    if (page.nextColumn === undefined) break;
    assert.ok(page.nextColumn > column);
    column = page.nextColumn;
  } while (column < rawLines[2].length);
  assert.equal(json, rawLines[2]);

  // Follow nextColumn/nextOffset across a 20,000-char single line.
  const longIndex = rawLines.length - 1; // 0-based index of the last line
  const longLineNumber = longIndex + 1;
  let text = "";
  let args = { target: "ingress:exact#L" + longLineNumber, limit: 1 };
  for (let steps = 0; steps < 20; steps++) {
    const page = readUpstreamArchivePage(rawArchive, args);
    assert.equal(page.lines[0].line, longLineNumber);
    text += page.lines[0].text;
    if (page.nextColumn !== undefined) {
      args = { target: "ingress:exact", offset: longLineNumber, column: page.nextColumn, limit: 1 };
    } else break;
  }
  assert.equal(text, rawLines[longIndex]);

  assert.throws(() => parseArchiveTargetSpec("ingress:abc:catalog"));
  assert.throws(() => parseArchiveTargetSpec("fold:abc:extra:catalog"));
  assert.equal(parseArchiveTargetSpec("call-1|item-1#L2-L4").resultSeq, undefined);
});

test("archive miss reporting and MCP recall feedback follow upstream pending semantics", async (t) => {
  const dir = await makeTemp(t, "agy-v13-miss-");
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const conversationId = "conv_v13_miss";
  const store = await app.openSpineStore(dir);
  try {
    store.saveBlob({
      refId: "ingress:proof-1",
      conversationId,
      kind: "ingress",
      toolName: "read_file",
      rawText: "alpha\nbeta\ngamma",
      isError: false,
      meta: {},
    });
    store.saveBlob({
      refId: "fold:fold-proof-1",
      conversationId,
      kind: "fold",
      toolName: "live_compact_context",
      rawText: "fold evidence line",
      isError: false,
      meta: {},
    });
    const runtime = app.hydratePenroRuntime(settings, undefined, settings.contextWindow, undefined, "");
    runtime.pending.set("ingress:proof-1", 1);
    const sess = store.getSessionState(conversationId, settings.mode);
    sess.penroStateJson = app.serializePenroRuntime(runtime);
    store.upsertSessionState(sess);

    // Failed range read must neither consume the pending offload nor count a miss.
    const failed = await app.executeUpstreamContextTool(
      "read",
      { conversationId, target: "ingress:proof-1#L999" },
      store,
      settings,
    );
    assert.equal(failed.isError, true);
    let state = store.getSessionState(conversationId, settings.mode);
    let hydrated = app.hydratePenroRuntime(settings, undefined, settings.contextWindow, undefined, state.penroStateJson);
    assert.equal(hydrated.pending.has("ingress:proof-1"), true);

    const empty = await app.executeUpstreamContextTool(
      "read", { conversationId, target: "proof-1", query: "not present" }, store, settings,
    );
    assert.deepEqual(JSON.parse(empty.text).lines, []);
    assert.deepEqual(JSON.parse(store.getSessionState(conversationId).penroStateJson).pending, [["ingress:proof-1", 1]]);

    const ok = await app.executeUpstreamContextTool(
      "read",
      { conversationId, target: "ingress:proof-1#L1" },
      store,
      settings,
    );
    assert.ok(!ok.isError, ok.text);
    assert.equal(JSON.parse(ok.text).lines[0].text, "alpha");
    state = store.getSessionState(conversationId, settings.mode);
    hydrated = app.hydratePenroRuntime(settings, undefined, settings.contextWindow, undefined, state.penroStateJson);
    assert.equal(hydrated.pending.has("ingress:proof-1"), false);
    const alias = await app.executeUpstreamContextTool(
      "read", { conversationId, target: "proof-1#L2" }, store, settings,
    );
    assert.equal(JSON.parse(alias.text).lines[0].text, "beta");
    assert.equal(JSON.parse(store.getSessionState(conversationId).penroStateJson).est.archiveMisses, 0);

    // Non-ingress archive recall counts as an archive miss, and the helper
    // deduplicates per-turn misses on the experimental preset.
    const missStateBefore = store.getSessionState(conversationId, settings.mode);
    const missPenro = app.hydratePenroRuntime(settings, undefined, settings.contextWindow, undefined, missStateBefore.penroStateJson);
    const beforeCount = missPenro.state?.archiveMissCount ?? 0;
    const foldRead = await app.executeUpstreamContextTool(
      "read",
      { conversationId, target: "fold:fold-proof-1#L1" },
      store,
      settings,
    );
    assert.ok(!foldRead.isError, foldRead.text);
    const afterFold = store.getSessionState(conversationId, settings.mode);
    hydrated = app.hydratePenroRuntime(settings, undefined, settings.contextWindow, undefined, afterFold.penroStateJson);
    assert.equal(hydrated.state?.archiveMissCount ?? 0, beforeCount + 1);

    const expSettings = { ...settings, preset: "experimental" };
    for (let i = 0; i < 2; i++) {
      const page = await app.executeUpstreamContextTool("read",
        { conversationId, target: "fold:fold-proof-1#L1" }, store, expSettings);
      assert.ok(!page.isError, page.text);
    }
    const expRuntime = JSON.parse(store.getSessionState(conversationId).penroStateJson);
    assert.equal(expRuntime.est.archiveMisses, 1);
  } finally {
    store.close();
  }
});

test("latest persists one miss per archive per turn and ages it after quiet work", async t => {
  let store;
  t.after(() => store?.close());
  const dir = await makeTemp(t, "agy-v131-recall-");
  const settings = { ...app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" }), preset: "latest" };
  store = await app.openSpineStore(dir);
  const conversationId = "conv_v131_pages";
  const turn = text => app.applyGeminiLocalCuts({
    conversation_id: conversationId,
    contents: [{ role: "user", parts: [{ text }] }],
  }, settings, store);
  const session = () => store.getSessionState(conversationId);
  const state = () => JSON.parse(session().penroStateJson);
  const read = async (target, extra = {}) => {
    const page = await app.executeUpstreamContextTool("read", { conversationId, target, ...extra }, store, settings);
    assert.ok(!page.isError, page.text);
    const result = JSON.parse(page.text);
    assert.equal("source" in result, false);
    return result;
  };
  turn("first request");
  for (const refId of ["fold:a", "fold:b"]) {
    assert.ok(store.saveBlob({
      refId, conversationId, kind: "fold", toolName: "live_compact_context",
      rawText: "one\ntwo\nthree", isError: false, meta: { catalog: "index" },
    }).ok);
  }
  await read("fold:a:catalog#L1");
  assert.deepEqual((await read("fold:a", { query: "absent" })).lines, []);
  assert.equal(state().est.archiveMisses, 0);
  const page = await read("fold:a", { limit: 1 });
  const tau = state().est.tau;
  await read("fold:a", { offset: page.nextOffset, limit: 1 });
  await read("[shadow:fold:a#L3]");
  await read("fold:a", { query: "two" });
  assert.equal(state().est.tau, tau);
  assert.equal(state().est.archiveMisses, 1);
  assert.equal(session().recallCount, 6);
  await read("fold:b");
  assert.equal(state().est.archiveMisses, 2);
  turn("second request");
  assert.equal(state().est.archiveMisses, 2);
  await read("fold:a");
  assert.equal(state().est.archiveMisses, 3);
  turn("quiet request");
  const runtime = app.hydratePenroRuntime(settings, undefined, settings.contextWindow, undefined, session().penroStateJson);
  runtime.policy.decide([{ id: "u", kind: "user", tokens: 100, complete: true }], 30000);
  store.upsertSessionState({ ...session(), penroStateJson: app.serializePenroRuntime(runtime) });
  turn("after quiet work");
  assert.equal(state().est.archiveMisses, 3 * POLICY_PRIORS.ARCHIVE_FEEDBACK_DECAY);
  assert.equal(state().state.archiveMissCount, 3);
});
