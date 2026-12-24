import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { plannerSource } from "../scripts/planner.mjs";

const root = path.resolve(import.meta.dirname, "..");
const upstream = path.join(root, "src/upstream");
const sha256Hex = text => createHash("sha256").update(text, "utf8").digest("hex");

const replaceOnce = (source, before, after) => {
  assert.equal(source.split(before).length, 2, `missing build anchor: ${before}`);
  return source.replace(before, () => after);
};

// Bundle current TypeScript sources in memory with the same host bindings as
// scripts/build.mjs, without writing or depending on dist.
const compiled = await build({
  absWorkingDir: root,
  stdin: {
    contents: [
      'export * from "./src/economics/penro-ingress.ts";',
      'export { applyBridgeIngress } from "./src/host/bridge-ingress.ts";',
      'export { applyGeminiLocalCuts } from "./src/cutter/gemini-planner.ts";',
      'export { hydratePenroRuntime } from "./src/economics/penro-estimators.ts";',
      'export { openSpineStore } from "./src/storage/shadow-db.ts";',
      'export { loadSettings } from "./src/config/settings.ts";',
    ].join("\n"),
    resolveDir: root,
    loader: "ts",
  },
  bundle: true,
  target: "node22",
  platform: "node",
  format: "esm",
  write: false,
  logLevel: "silent",
  plugins: [{
    name: "test-antigravity-host",
    setup(builder) {
      builder.onResolve({ filter: /^dsh:planner$/ }, () => ({ path: "index.js", namespace: "dsh" }));
      builder.onLoad({ filter: /.*/, namespace: "dsh" }, () => ({
        contents: plannerSource(fs.readFileSync(path.join(upstream, "index.js"), "utf8")),
        resolveDir: upstream,
      }));
      builder.onResolve({ filter: /^\.\/(penro-vault|shadow)\.js$/ }, ({ importer }) => {
        if (importer === path.join(upstream, "penro-ingress.js")) {
          return { path: path.join(root, "src/host/ingress-vault.ts") };
        }
        return undefined;
      });
      builder.onLoad({ filter: /[\\/]upstream[\\/]penro-ingress\.js$/ }, () => {
        let source = fs.readFileSync(path.join(upstream, "penro-ingress.js"), "utf8");
        source = replaceOnce(source, "const large = text.length", "engine.thresholdTokens = threshold;\n  const large = text.length");
        source = replaceOnce(source, "call live_compact_context {", "call mcp_agy-live-compact_spine_context {");
        return { contents: source, resolveDir: upstream };
      });
    },
  }],
});

const app = await import(
  "data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].contents).toString("base64")
);

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fork-preview-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function settingsFor(dir) {
  return app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro", SPINE_AUTO_BRIDGE: "0" });
}

function toolRequest(conversationId, callId, rawText, stepIdx, settings, extra = {}) {
  return {
    callId,
    toolName: "read_file",
    toolArgs: { Path: "notes.md" },
    rawText,
    explicitIsError: false,
    settings,
    sessionState: { conversationId, totalTokensEst: 0, penroStateJson: "", archiveCount: 0 },
    ...extra,
  };
}

test("Hook and Bridge persist previewSha256 and resultFrom while keeping legacy fields", async t => {
  const dir = fixture(t);
  const settings = settingsFor(dir);
  const store = await app.openSpineStore(dir);
  const rawText = "hook and bridge archive line\n".repeat(12000);
  try {
    const hookInput = toolRequest("conv_hook_meta", "call_hook_meta", rawText, 7, settings);
    const hookDecision = app.evaluateIngressOffload(hookInput);
    assert.equal(hookDecision.shouldArchive, true);
    // Same metadata shape hook-handler.ts passes.
    assert.equal(app.commitIngress(store, hookInput, hookDecision, { stepIdx: 7 }), true);
    const hookBlob = store.getScopedBlob("ingress:call_hook_meta", "conv_hook_meta", false);
    const hookMeta = JSON.parse(hookBlob.metaJson);
    assert.equal(hookMeta.stepIdx, 7);
    assert.equal(hookMeta.resultFrom, 7);
    assert.equal(hookMeta.previewSha256, sha256Hex(hookDecision.previewCard));
    assert.equal(hookMeta.preview, hookDecision.previewCard);

    const call = { name: "read_file", id: "call_bridge_meta", args: { Path: "notes.md" } };
    const contents = [
      { role: "user", parts: [{ text: "Read it." }] },
      { role: "model", parts: [{ functionCall: call }] },
      { role: "user", parts: [{ functionResponse: { ...call, response: { output: rawText } } }] },
    ];
    const out = app.applyGeminiLocalCuts(
      { conversation_id: "conv_bridge_meta", request: { contents: structuredClone(contents) } },
      settings,
      store,
    ).payload.request.contents;
    const preview = out[2].parts[0].functionResponse.response.output;
    assert.ok(preview.includes("[shadow:ingress:call_bridge_meta]"));
    const bridgeMeta = JSON.parse(store.getScopedBlob("ingress:call_bridge_meta", "conv_bridge_meta", false).metaJson);
    assert.equal(bridgeMeta.source, "bridge");
    assert.equal(bridgeMeta.resultFrom, 2);
    assert.equal(bridgeMeta.previewSha256, sha256Hex(preview));
    assert.equal(bridgeMeta.preview, preview);
  } finally {
    store.close();
  }
});

test("canReplayStoredPreview verifies previewSha256 when present and accepts legacy records", async t => {
  const dir = fixture(t);
  const settings = settingsFor(dir);
  const store = await app.openSpineStore(dir);
  const rawText = "verified preview body\n".repeat(12000);
  try {
    const input = toolRequest("conv_hash_check", "call_hash_check", rawText, 4, settings);
    const decision = app.evaluateIngressOffload(input);
    assert.ok(app.commitIngress(store, input, decision, { stepIdx: 4 }));
    const blob = store.getScopedBlob("ingress:call_hash_check", "conv_hash_check", false);
    const bindingInput = { ...input, resultFrom: 4 };
    assert.equal(app.canReplayStoredPreview(blob, store, bindingInput), decision.previewCard);

    const tamperedPreview = { ...blob, metaJson: JSON.stringify({ ...JSON.parse(blob.metaJson), preview: "forged preview" }) };
    assert.equal(app.canReplayStoredPreview(tamperedPreview, store, bindingInput), undefined);

    const tamperedHash = { ...blob, metaJson: JSON.stringify({ ...JSON.parse(blob.metaJson), previewSha256: "0".repeat(64) }) };
    assert.equal(app.canReplayStoredPreview(tamperedHash, store, bindingInput), undefined);

    // Records written before previewSha256 existed still replay via previewBinding + rawText.
    const legacyMeta = JSON.parse(blob.metaJson);
    delete legacyMeta.previewSha256;
    delete legacyMeta.resultFrom;
    const legacyBlob = { ...blob, metaJson: JSON.stringify(legacyMeta) };
    assert.equal(app.canReplayStoredPreview(legacyBlob, store, input), decision.previewCard);
  } finally {
    store.close();
  }
});

test("Hook resultFrom stepIdx and Bridge content index stay compatible across coordinates", async t => {
  const dir = fixture(t);
  const settings = settingsFor(dir);
  const store = await app.openSpineStore(dir);
  const rawText = "cross surface replay\n".repeat(12000);
  try {
    const hookInput = toolRequest("conv_cross", "call_cross", rawText, 1, settings);
    const decision = app.evaluateIngressOffload(hookInput);
    assert.ok(app.commitIngress(store, hookInput, decision, { stepIdx: 1 }));

    const call = { name: "view_file", id: "call_cross", args: { AbsolutePath: "notes.md" } };
    const contents = [
      { role: "user", parts: [{ text: "Read it." }] },
      { role: "model", parts: [{ functionCall: call }] },
      { role: "user", parts: [{ functionResponse: { ...call, response: { output: rawText } } }] },
    ];
    const out = app.applyGeminiLocalCuts(
      { conversation_id: "conv_cross", request: { contents: structuredClone(contents) } },
      settings,
      store,
    ).payload.request.contents;
    assert.equal(out[2].parts[0].functionResponse.response.output, decision.previewCard);
  } finally {
    store.close();
  }
});

test("repeated toolCallId with identical bytes only replays its own archived result", async t => {
  const dir = fixture(t);
  const settings = settingsFor(dir);
  const store = await app.openSpineStore(dir);
  const rawText = "identical repeated output\n".repeat(12000);
  const call = { name: "read_file", id: "call_repeated", args: { Path: "notes.md" } };
  const responseMsg = () => ({ role: "user", parts: [{ functionResponse: { ...call, response: { output: rawText } } }] });
  try {
    const sess = store.getSessionState("conv_repeat", settings.mode);
    const runtime = app.hydratePenroRuntime(settings, undefined, settings.contextWindow);
    const first = [
      { role: "user", parts: [{ text: "First read" }] },
      { role: "model", parts: [{ functionCall: call }] },
      responseMsg(),
    ];
    app.applyBridgeIngress(first, sess, settings, store, runtime);
    const preview = first[2].parts[0].functionResponse.response.output;
    assert.ok(preview.includes("[shadow:ingress:call_repeated]"));

    // Second request contains the archived result at index 2 and a second,
    // byte-identical result with the same toolCallId at index 4.
    const later = [
      first[0],
      first[1],
      responseMsg(),
      { role: "model", parts: [{ functionCall: call }] },
      responseMsg(),
    ];
    app.applyBridgeIngress(later, store.getSessionState("conv_repeat", settings.mode), settings, store, runtime);
    assert.equal(later[2].parts[0].functionResponse.response.output, preview);
    assert.equal(later[4].parts[0].functionResponse.response.output, rawText, "second occurrence must stay inline");

    // A Hook commit for a later step reusing the same toolCallId must not claim the old preview.
    const hookSecond = toolRequest("conv_repeat", "call_repeated", rawText, 9, settings);
    const hookDecision = app.evaluateIngressOffload(hookSecond);
    assert.equal(hookDecision.shouldArchive, true);
    assert.equal(app.commitIngress(store, hookSecond, hookDecision, { stepIdx: 9 }), false);
  } finally {
    store.close();
  }
});
