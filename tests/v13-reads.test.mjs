import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { buildHost } from "../scripts/build.mjs";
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

// Exercise the same scoped Shadow storage and DSH reader as the host.
const readBundle = await buildHost({
  stdin: {
    contents: `
      export {
        parseArchiveTargetSpec,
      } from ${JSON.stringify(path.join(rootDir, "src/host/read.ts"))};
      export { estimateTokens } from ${JSON.stringify(path.join(rootDir, "src/cutter/token-estimator.ts"))};
      export { openSpineStore } from ${JSON.stringify(path.join(rootDir, "src/storage/shadow-db.ts"))};
      export { readArchive as nativeRead, loadWorkerIngress } from ${JSON.stringify(path.join(rootDir, "src/upstream/penro-vault.js"))};
      export { default as hostFs } from "node:fs";
      export { captureToolResults, captureBridgeResults } from ${JSON.stringify(path.join(rootDir, "src/host/raw-results.ts"))};
      export { applyBridgeIngress } from ${JSON.stringify(path.join(rootDir, "src/host/bridge-ingress.ts"))};
      export { buildSurfaceGroups, rawFingerprintContent } from ${JSON.stringify(path.join(rootDir, "src/economics/penro-fold.ts"))};
      export { fingerprintContent } from ${JSON.stringify(path.join(rootDir, "src/cutter/gemini-planner.ts"))};
      export { readArchive, resolveRawReadTarget, runWithFoldVaultScope } from ${JSON.stringify(path.join(rootDir, "src/host/fold-vault.ts"))};
    `,
    resolveDir: rootDir,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const {
  applyBridgeIngress,
  buildSurfaceGroups,
  captureBridgeResults,
  captureToolResults,
  estimateTokens,
  fingerprintContent,
  hostFs,
  loadWorkerIngress,
  nativeRead,
  openSpineStore,
  parseArchiveTargetSpec,
  rawFingerprintContent,
  readArchive,
  resolveRawReadTarget,
  runWithFoldVaultScope,
} = await import("data:text/javascript;base64," + Buffer.from(readBundle.outputFiles[0].text).toString("base64"));

function makeTemp(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), label));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }));
  return dir;
}

async function vaultFixture(t, backend) {
  let store;
  t.after(() => store?.close());
  const hooks = backend === "json" && registerHooks({
    resolve(id, context, next) {
      if (id === "node:sqlite") throw Object.assign(Error("SQLite disabled"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });
      return next(id, context);
    },
  });
  try {
    store = await openSpineStore(makeTemp(t, "agy-v131-read-"));
  } finally {
    if (hooks) hooks.deregister();
  }
  const conversationId = "projected";
  const sources = [];
  const read = (target, extra = {}) => runWithFoldVaultScope({ store, conversationId }, () =>
    readArchive({ id: conversationId }, { target, ...extra }, undefined, undefined, source => sources.push(source))
  ).value;
  const save = (refId, rawText, meta = {}) => {
    const kind = refId.startsWith("raw:") ? "cut" : refId.split(":")[0];
    const saved = store.saveBlob({ refId, rawText, meta, kind, conversationId, toolName: "read_file" });
    assert.ok(saved.ok, saved.reason);
  };
  const project = messages => store.upsertSessionState({
    ...store.getSessionState(conversationId),
    surfaceGroupsJson: JSON.stringify([{ id: "r000001", kind: "work", messages }]),
  });
  return { read, save, project, sources, conversationId, store };
}

test("v132 native vault is scoped to one synchronous read and restores nested sessions", async t => {
  const { store, save, conversationId } = await vaultFixture(t);
  assert.equal(hostFs, fs);
  const target = "ingress:shared";
  const inner = "nested";
  save(target, "outer");
  assert.ok(store.saveBlob({ conversationId: inner, refId: target, kind: "ingress", toolName: "read_file", rawText: "inner" }).ok);
  const direct = id => nativeRead({ id }, { target }, estimateTokens).lines[0].text;
  const workerRead = (id, cap) => loadWorkerIngress(id, target, cap).text;
  const scoped = (id, observer) => runWithFoldVaultScope({ store, conversationId: id }, () =>
    readArchive({ id }, { target }, estimateTokens, undefined, observer)).value.lines[0].text;
  let deferred;
  assert.throws(() => direct(conversationId), /unavailable/);
  assert.equal(scoped(conversationId, () => {
    assert.equal(scoped(inner, () => assert.throws(() => direct(conversationId), /unavailable/)), "inner");
    assert.equal(direct(conversationId), "outer");
    assert.equal(workerRead(conversationId), "outer");
    assert.throws(() => workerRead(inner), /unavailable/);
    assert.throws(() => workerRead(conversationId, 1), /unavailable/);
    deferred = Promise.resolve().then(() => assert.throws(() => direct(conversationId), /unavailable/));
  }), "outer");
  assert.throws(() => direct(conversationId), /unavailable/);
  assert.throws(() => workerRead(conversationId), /unavailable/);
  await deferred;
});

test("v131 vault uses the caller's page estimator for long-line continuation", async t => {
  const { store, save, conversationId } = await vaultFixture(t);
  const text = "x".repeat(10000);
  save("ingress:long", text);
  const args = { target: "ingress:long#L1" };
  const page = runWithFoldVaultScope({ store, conversationId }, () =>
    readArchive({ id: conversationId }, args, serialized => serialized.length)
  ).value;
  assert.equal(page.nextOffset, 1);
  assert.equal(page.nextColumn, page.lines[0].text.length);
  assert.ok(JSON.stringify(page).length <= 3900);
});

test("v131 repeated IDs bind the original occurrence and page preview echoes as inline text", async t => {
  const { read, save, project, sources } = await vaultFixture(t);
  const preview = "excerpt\n[shadow:ingress:same]\n[Live Compact ingress preview: archived]";
  const previewSha256 = createHash("sha256").update(preview).digest("hex");
  save("ingress:same", "first\noriginal", { source: "bridge", resultFrom: 2, resultOrdinal: 0, preview, previewSha256 });
  const tool = (text, resultOrdinal) => ({ role: "tool", toolCallId: "same", text, resultOrdinal });
  const call = { role: "assistant", text: "call" };
  project([{ role: "user", text: "run" }, call, tool(preview, 0), call, tool("second\n第二行", 1), call, tool(preview, 2)]);
  assert.throws(() => read("same"), /same#S3, same#S5, same#S7/);
  for (const extra of [{ offset: 0 }, { limit: 0 }, { column: -1 }, { query: "a".repeat(513) }]) {
    assert.throws(() => read("same", extra), /Unknown or unavailable session archive/);
  }
  assert.throws(() => read("same#L0"), /Unknown or unavailable session archive/);
  assert.throws(() => read("same#L7-L2"), /same#S3, same#S5, same#S7/);
  assert.equal(read("same#S3#L2").lines[0].text, "original");
  assert.equal(read("same#S5#L2").lines[0].text, "第二行");
  assert.deepEqual(read("same#S7").lines.map(line => line.text), preview.split("\n"));
  assert.deepEqual(sources, ["ingress:same"]);
  project([tool(preview, 2)]);
  assert.throws(() => read("same#S1"), /unavailable/);
  assert.equal(read("ingress:same#L2").lines[0].text, "original");
});

test("v131 bare and sequenced reads verify visible raw bytes and share source feedback", async t => {
  const { read, save, project, sources } = await vaultFixture(t);
  save("ingress:changed", "prior", { preview: "old preview" });
  const show = text => project([{ role: "user", text: "run" }, { role: "tool", toolCallId: "changed", text }]);
  show("current\nnext");
  for (const target of ["changed", "changed#S2"]) assert.throws(() => read(target), /unavailable/);
  save("raw:changed", "current\nnext", { rawToolResult: true });
  assert.equal(read("changed#L1").lines[0].text, "current");
  assert.equal(read("changed#S2#L2").lines[0].text, "next");
  assert.deepEqual(read("changed", { query: "absent" }).lines, []);
  show("newer");
  for (const target of ["changed", "changed#S2"]) assert.throws(() => read(target), /unavailable/);
  assert.deepEqual(sources, ["raw:2", "raw:2"]);
  show("prior");
  assert.equal(read("changed").lines[0].text, "prior");
  project([]);
  assert.throws(() => read("changed"), /Ambiguous tool call ID.*ingress:changed/);
  assert.equal(read("ingress:changed").lines[0].text, "prior");
  assert.throws(() => read("changed#S2"), /unavailable/);
  save("raw:pruned", "hidden", { rawToolResult: true });
  assert.equal(read("pruned").lines[0].text, "hidden");
});

test("v131 unprojected Hook results use unique stored steps until a surface provides sequences", async t => {
  const { read, save, project, sources, store, conversationId } = await vaultFixture(t);
  save("raw:repeat", "first\nraw line", { rawToolResult: true, stepIdx: 0 });
  save("ingress:repeat", "second\ningress line", { stepIdx: 9, resultFrom: 9, preview: "preview" });
  const raw = store.getScopedBlob("raw:repeat", conversationId, false);
  assert.equal(resolveRawReadTarget(store, conversationId, raw), "repeat#S0");
  assert.throws(() => read("repeat"), /repeat#S0, repeat#S9/);
  assert.equal(read("repeat#S0#L2").lines[0].text, "raw line");
  assert.equal(read("repeat#S9#L2").lines[0].text, "ingress line");
  assert.deepEqual(sources, ["raw:0", "ingress:repeat"]);
  for (const target of ["repeat#S1", "raw:repeat#S0", "ingress:repeat#S9"]) {
    assert.throws(() => read(target), /unavailable/);
  }
  project(["first\nraw line", "preview"].map(text => ({ role: "tool", toolCallId: "repeat", text })));
  assert.equal(resolveRawReadTarget(store, conversationId, raw), "repeat#S1");
  assert.throws(() => read("repeat"), /repeat#S1, repeat#S2/);
  assert.throws(() => read("repeat#S9"), /unavailable/);
  assert.equal(read("repeat#S2").lines[0].text, "second");
  project([]);
  assert.equal(read("repeat#S9").lines[0].text, "second");
});

for (const backend of ["json", "sqlite"]) {
  test(`v132 ${backend} official backups require confirmed compaction and a matching session header`, async t => {
    const { read, store, conversationId, sources, save } = await vaultFixture(t, backend);
    const target = "official:1733820344001-abcdef01";
    const marker = "[shadow:" + target + "]";
    const summary = "<CONTEXT_SUMMARY>Type codes\n" + marker + "\n</CONTEXT_SUMMARY>";
    const header = "# spine-session " + conversationId + "\n";
    const content = "USER: Type codes:\nT1 = 明细加总不等于合计或小计\nT2 = 滚动结构不勾稽\n";
    const backup = rawText => store.saveBlob({
      refId: target, conversationId, rawText, kind: "cut", toolName: "native-compaction",
    });
    const saved = backup(header + content);
    assert.ok(saved.ok, saved.reason);
    const project = (...messages) => {
      const groups = buildSurfaceGroups(messages.map(text => ({ role: "user", parts: [{ text }] })), () => "fp", () => 1);
      store.upsertSessionState({ ...store.getSessionState(conversationId), surfaceGroupsJson: JSON.stringify(groups) });
      return groups;
    };
    const confirm = (sha256, refId) => store.updateCheckpoint(conversationId, state => {
      state.officialBackups = [{ target, refId, sha256, summarySha256: createHash("sha256").update(summary).digest("hex") }];
    });
    const index = () => read("fold:index").lines.map(line => line.text);
    // A user can type the exact same summary wrapper and marker before any receipt.
    project(marker, summary);
    assert.throws(() => read(target), /unavailable/);
    assert.deepEqual(index(), ["No visible Live Compact checkpoints."]);
    confirm("0".repeat(64));
    assert.throws(() => read(target), /unavailable/);
    confirm(saved.sha256);
    project(marker, summary.replace("Type codes", "altered"));
    assert.deepEqual(index(), ["No visible Live Compact checkpoints."]);
    const groups = project(summary, summary);
    assert.deepEqual(index(), [groups[0].id + " Official compaction backup → " + target]);
    const quote = "[shadow:official:111-00000000]";
    const quoted = summary.replace("Type codes", quote).replace(marker, marker + "\n[Live Compact official backup: saved]");
    const render = text => {
      store.updateCheckpoint(conversationId, state => {
        state.officialBackups[0].summarySha256 = createHash("sha256").update(text).digest("hex");
      });
      project(text);
      return index();
    };
    assert.ok(render(quoted)[0].endsWith("→ " + target));
    assert.deepEqual(render(summary.replace("Type codes", quote)), ["No visible Live Compact checkpoints."]);
    render(summary);
    assert.deepEqual(read(target, { query: "absent" }).lines, []);
    assert.deepEqual(sources, []);
    const hit = read(target, { query: "T1 =" });
    assert.deepEqual(hit.lines, [{ line: 2, text: "T1 = 明细加总不等于合计或小计" }]);
    assert.equal(hit.totalLines, 4);
    assert.equal(read(marker, { offset: 3, column: 5, limit: 1 }).lines[0].text, "滚动结构不勾稽");
    assert.deepEqual(sources, [target, target]);
    project("new task");
    assert.deepEqual(index(), ["No visible Live Compact checkpoints."]);
    assert.equal(read(target + "#L1").lines[0].text, "USER: Type codes:");
    for (const invalid of [target + "#S1", target + ":catalog", "official:123-ABCDEF01",
      "official:x-abcdef01", "official:1-abc", "official:../1-abcdef01"]) {
      assert.throws(() => parseArchiveTargetSpec(invalid), /unavailable/);
    }
    for (const id of ["other", "child"]) {
      assert.throws(() => runWithFoldVaultScope({ store, conversationId: id }, () =>
        readArchive({ id }, { target })), /unavailable/);
    }
    assert.ok(store.deleteBlob(target, conversationId));
    assert.throws(() => read(target), /unavailable/);
    const wrong = backup("# spine-session other\n" + content);
    assert.ok(wrong.ok, wrong.reason);
    confirm(wrong.sha256);
    project(summary);
    assert.throws(() => read(target), /unavailable/);
    assert.deepEqual(index(), ["No visible Live Compact checkpoints."]);
    const legacy = "cut:official_0123456789abcdef01234567";
    save(legacy, header + "legacy body");
    assert.equal(read(legacy + "#L1").lines[0].text, "legacy body");
    const refId = "cut:official_" + saved.sha256.slice(0, 24);
    const shared = { refId, conversationId, kind: "cut", rawText: header + content, meta: { officialBackup: true } };
    assert.ok(store.saveBlob({ ...shared, toolName: "read_file" }).ok);
    confirm(saved.sha256, refId);
    assert.throws(() => read(target), /unavailable/);
    assert.ok(store.deleteBlob(refId, conversationId));
    assert.ok(store.saveBlob({ ...shared, toolName: "native-compaction" }).ok);
    confirm(saved.sha256, legacy);
    assert.throws(() => read(target), /unavailable/);
    assert.throws(() => read(refId), /unavailable/);
    confirm(saved.sha256, refId);
    assert.deepEqual(read(target + "#L2").lines, hit.lines);
    assert.deepEqual(read(refId + "#L2").lines, hit.lines);
    assert.equal(sources.at(-1), target);
    assert.deepEqual(index(), [groups[0].id + " Official compaction backup → " + target]);
  });

  test(`v131 ${backend} Bridge reuses only an ordered, bound Hook result prefix`, async t => {
    const { read, project, store, conversationId } = await vaultFixture(t, backend);
    const settings = app.loadSettings({ SPINE_SHADOW_DIR: path.dirname(store.dbPath), SPINE_INGRESS_OFFLOAD: "0" });
    const session = store.getSessionState(conversationId);
    const pair = (id, output, name = output) => [
      { role: "model", parts: [{ functionCall: { id, name: "read_file", args: { Path: name } } }] },
      { role: "user", parts: [{ functionResponse: { id, name: "read_file", response: { output } } }] },
    ];
    for (const id of ["handoff", "changed", "reordered"]) {
      for (const [stepIdx, text] of [[3, "first"], [5, "second"]]) {
        assert.ok(captureToolResults(store, conversationId, [{
          id, name: "read_file", args: { Path: text }, stepIdx, text, isError: false,
        }]));
      }
      const history = [
        { role: "user", parts: [{ text: "run" }] },
        ...pair(id, id === "reordered" ? "second" : "first"),
        ...pair(id, "second", id === "changed" ? "other file" : "second"),
      ];
      for (const from of [3, 0]) {
        applyBridgeIngress(history, session, settings, store);
        assert.ok(captureBridgeResults(store, conversationId, history, from));
      }
      project([{ role: "user", text: "next" }]);
      const extra = store.getScopedBlob("raw:" + id + "#B5", conversationId, false);
      if (id === "handoff") {
        assert.equal(extra, undefined);
        assert.throws(() => read(id), /handoff#S3, handoff#S5$/);
        assert.equal(read(id + "#S3").lines[0].text, "first");
        assert.equal(read(id + "#S5").lines[0].text, "second");
      } else {
        assert.equal(extra.rawText, "second");
        assert.throws(() => read(id + "#S5"), /unavailable/);
      }
    }
  });

  test(`v131 ${backend} pressure preview and Hook original consume one position before another call`, async t => {
    const { read, store, conversationId } = await vaultFixture(t, backend);
    const settings = app.loadSettings({ SPINE_SHADOW_DIR: path.dirname(store.dbPath), SPINE_INGRESS_OFFLOAD: "0" });
    for (const id of ["linked", "wrong-step"]) {
      const call = { id, name: "run_code", args: { code: "search()" } };
      for (const [stepIdx, text] of [[1, "first"], [5, "second"]]) {
        assert.ok(captureToolResults(store, conversationId, [{ ...call, stepIdx, text, isError: false }]));
      }
      const first = store.getScopedBlob("raw:" + id, conversationId, false);
      const { rawCallBinding } = JSON.parse(first.metaJson);
      const preview = "excerpt\n[shadow:ingress:" + id + "]\n[Live Compact ingress preview: original]";
      assert.ok(store.saveBlob({
        conversationId, refId: "ingress:" + id, kind: "ingress", toolName: call.name, rawText: "first",
        meta: { source: "bridge", resultSeq: 3, resultFrom: 2, resultOrdinal: 0, reason: "append-only-pressure",
          hookStepIdx: id === "linked" ? 1 : 2, rawCallBinding, preview,
          previewSha256: createHash("sha256").update(preview).digest("hex") },
      }).ok);
      const pair = output => [
        { role: "model", parts: [{ functionCall: call }] },
        { role: "user", parts: [{ functionResponse: { id, name: call.name, response: { output } } }] },
      ];
      const history = [{ role: "user", parts: [{ text: "go" }] }, ...pair(preview), ...pair("second")];
      applyBridgeIngress(history, store.getSessionState(conversationId), settings, store);
      assert.ok(captureBridgeResults(store, conversationId, history, 3));
      if (id === "linked") {
        assert.equal(store.listRawToolResults(conversationId, id).length, 2);
        assert.equal(read(id + "#S5").lines[0].text, "second");
      } else {
        assert.ok(store.getScopedBlob("raw:" + id + "#B5", conversationId, false));
        assert.throws(() => read(id + "#S5"), /unavailable/);
      }
    }
  });

  test(`v131 ${backend} Bridge retains original #S coordinates for repeated results after projection changes`, async t => {
    const { read, project, store, conversationId } = await vaultFixture(t, backend);
    const settings = app.loadSettings({ SPINE_SHADOW_DIR: path.dirname(store.dbPath), SPINE_INGRESS_OFFLOAD: "0" });
    const session = store.getSessionState(conversationId);
    const call = id => ({ functionCall: { id, name: "read_file", args: { Path: id } } });
    const receipt = (id, output) => ({ functionResponse: { id, name: "read_file", response: { output } } });
    const history = [
      { role: "user", parts: [{ text: "<SYSTEM_MESSAGE>hidden</SYSTEM_MESSAGE>" }] },
      { role: "user", parts: [{ text: "inspect" }] },
      { role: "model", parts: [call("x")] },
      { role: "user", parts: [receipt("x", "first")] },
      { role: "model", parts: [call("x"), call("parallel")] },
      { role: "user", parts: [receipt("x", "second\nline two"), receipt("parallel", "another"), { text: "continue" }] },
      { role: "model", parts: [call("x")] },
      { role: "user", parts: [receipt("x", "first")] },
      { role: "user", parts: [receipt("x", "unpaired")] },
    ];
    for (const from of [0, 4]) {
      applyBridgeIngress(history, session, settings, store);
      assert.ok(captureBridgeResults(store, conversationId, history, from));
    }
    const groups = buildSurfaceGroups(history, () => "fp", () => 1);
    project(groups.flatMap(group => group.messages));
    assert.equal(read("x#S5#L2").lines[0].text, "line two");
    assert.equal(read("x#S9").lines[0].text, "first");
    const shifted = [{ role: "user", parts: [{ text: "prefix" }] }, ...history];
    applyBridgeIngress(shifted, session, settings, store);
    assert.ok(captureBridgeResults(store, conversationId, shifted, 0));
    project(buildSurfaceGroups(shifted, () => "fp", () => 1).flatMap(group => group.messages));
    assert.equal(read("x#S6#L2").lines[0].text, "line two");
    project([{ role: "user", text: "new request" }]);
    assert.throws(() => read("x"), /x#S3, x#S5, x#S9$/);
    assert.equal(read("x#S3").lines[0].text, "first");
    assert.equal(read("x#S5#L2").lines[0].text, "line two");
    assert.equal(read("x#S9").lines[0].text, "first");
    assert.throws(() => read("x#S10"), /unavailable/);
    assert.throws(() => read("raw:x#B5"), /unavailable/);
    const rows = store.listRawToolResults(conversationId, "x");
    assert.equal(rows.length, 3);
    assert.equal(resolveRawReadTarget(store, conversationId, rows.find(blob => blob.refId === "raw:x#B5")), "x#S5");
  });

  test(`v131 ${backend} Hook keeps repeated ingress bytes on distinct steps and deduplicates a bound handoff`, async t => {
    const { read, save, project, store, conversationId } = await vaultFixture(t, backend);
    const original = { id: "duplicate", name: "read_file", args: { Path: "a" }, text: "same\nresult", isError: false };
    const capture = fields => assert.ok(captureToolResults(store, conversationId, [{ ...original, ...fields }]));
    save("ingress:duplicate", original.text, { stepIdx: 1, resultFrom: 1, preview: "card" });
    capture({ stepIdx: 1 });
    assert.equal(store.listRawToolResults(conversationId, original.id).length, 0);
    for (const stepIdx of [2, 2, 3, 3]) capture({ stepIdx });
    assert.equal(store.listRawToolResults(conversationId, original.id).length, 2);
    assert.throws(() => read(original.id), /duplicate#S1, duplicate#S2, duplicate#S3/);
    for (const step of [1, 2, 3]) assert.equal(read("duplicate#S" + step + "#L2").lines[0].text, "result");

    const id = "handoff";
    capture({ id, resultFrom: 2, resultOrdinal: 0 });
    store.touchGatewayLease(conversationId, 60_000);
    project([{ role: "tool", text: original.text, toolCallId: id, resultOrdinal: 0 }]);
    capture({ id, stepIdx: 9 });
    assert.equal(store.listRawToolResults(conversationId, id).length, 1);
    capture({ id, stepIdx: 11, args: { Path: "b" } });
    assert.equal(store.listRawToolResults(conversationId, id).length, 2);
    project([]);
    capture({ id, stepIdx: 13 });
    assert.equal(read("handoff#S13").lines[0].text, "same");
  });

  test(`v131 ${backend} unprojected repeated Hook originals retain exact, scoped public selectors`, async t => {
    const { read, save, project, store, conversationId, sources } = await vaultFixture(t, backend);
    assert.equal(store.backend === "fs-jsonl-fallback", backend === "json");
    const id = "call_a|Item";
    const base = "raw:" + id;
    const meta = stepIdx => ({ rawToolResult: true, stepIdx });
    save(base, "first", meta(0));
    for (const step of [10, 6, 1, 11, 4, 5, 7, 9, 3]) save(base + "#S" + step, "next\nstep " + step, meta(step));
    save("raw:callXa|Item#S81", "wrong underscore", meta(81));
    save("raw:call_a|item#S82", "wrong case", meta(82));
    save("raw:call_a|Item2#S83", "wrong prefix", meta(83));
    const other = { conversationId: "other", kind: "cut", toolName: "read_file", rawText: "other conversation" };
    assert.ok(store.saveBlob({ ...other, refId: base + "#S84", meta: meta(84) }).ok);
    const records = store.listRawToolResults(conversationId, id);
    assert.equal(records.length, 10);
    assert.deepEqual(store.listRawToolResults(conversationId, id + "#S1"), []);
    const selectors = [3, 4, 5, 6, 7, 9, 10, 11].map(step => id + "#S" + step).join(", ");
    assert.throws(() => read(id), { message: "Ambiguous tool call ID; select a result by sequence: " + selectors });
    assert.equal(read(id + "#S0").lines[0].text, "first");
    assert.equal(read(id + "#S10#L2").lines[0].text, "step 10");
    assert.deepEqual(sources, ["raw:0", "raw:10"]);
    for (const target of [id + "#S84", id + "#S2", base + "#S10", "[shadow:" + base + "#S10]"]) {
      assert.throws(() => read(target), /unavailable/);
    }
    const second = records.find(blob => blob.refId === base + "#S10");
    assert.equal(resolveRawReadTarget(store, conversationId, second), id + "#S10");
    assert.equal(store.readSlice({ conversationId, ref: second.refId }).found, false);
    assert.equal(store.findMatches([second.refId], conversationId).some(hit => hit.rrfScore === 2), false);
    assert.ok(store.findMatches(["step 10"], conversationId).some(hit => hit.refId === second.refId));
    assert.equal(resolveRawReadTarget(store, conversationId, store.getScopedBlob(base, conversationId, false)), id + "#S0");
    project([{ role: "tool", toolCallId: id, text: second.rawText }]);
    assert.equal(read(id + "#S1#L2").lines[0].text, "step 10");
    assert.throws(() => read(id + "#S10"), /unavailable/);
    project([]);
    assert.ok(store.deleteBlob(base, conversationId));
    assert.equal(read(id + "#S10#L2").lines[0].text, "step 10");
    for (const suffix of ["#S-1", "#S01", "#S9007199254740992", "#S3#L2", "#S4"]) {
      assert.equal(store.saveBlob({ ...other, refId: base + suffix, meta: meta(3) }).ok, false);
    }
    assert.equal(store.saveForkLineage("child", {
      parentId: conversationId, boundary: 12, grants: [{ ownerId: conversationId, refId: second.refId,
        step: 10, sha256: second.sha256, metaSha256: createHash("sha256").update(second.metaJson).digest("hex") }],
    }), false);
    const tampered = JSON.stringify({ ...JSON.parse(second.metaJson), stepIdx: 6 });
    if (backend === "sqlite") {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(store.dbPath);
      try {
        db.prepare("UPDATE shadow_blobs SET meta_json = ? WHERE conversation_id = ? AND ref_id = ?")
          .run(tampered, conversationId, second.refId);
      } finally {
        db.close();
      }
    } else {
      const state = JSON.parse(fs.readFileSync(store.dbPath, "utf8"));
      state.blobs[conversationId + "\0" + second.refId].metaJson = tampered;
      fs.writeFileSync(store.dbPath, JSON.stringify(state));
    }
    assert.equal(store.getScopedBlob(second.refId, conversationId, false), undefined);
    assert.throws(() => read(id + "#S10"), /unavailable/);
    assert.equal(resolveRawReadTarget(store, conversationId, second), undefined);
  });
}

test("v131 raw and ingress coalesce only with matching bytes and coordinates", async t => {
  const { read, save, sources } = await vaultFixture(t);
  const bridge = { source: "bridge", resultFrom: 3, resultOrdinal: 0 };
  const pair = (id, raw, ingress, text = "same") => {
    save("raw:" + id, "same", { rawToolResult: true, ...raw });
    save("ingress:" + id, text, { preview: "preview", ...ingress });
  };
  pair("hook", { stepIdx: 0 }, { stepIdx: 0, resultFrom: 0 });
  pair("bridge", bridge, bridge);
  assert.equal(read("hook").lines[0].text, "same");
  assert.equal(read("hook#S0").lines[0].text, "same");
  assert.equal(read("bridge").lines[0].text, "same");
  assert.deepEqual(sources, ["ingress:hook", "ingress:hook", "ingress:bridge"]);
  pair("later", { stepIdx: 1 }, { stepIdx: 2 });
  pair("legacy", {}, {});
  pair("partial", { source: "bridge", resultFrom: 3 }, bridge);
  pair("ordinal", { ...bridge, resultOrdinal: 1 }, bridge);
  pair("position", { ...bridge, resultFrom: 4 }, bridge);
  pair("cross", { stepIdx: 3 }, bridge);
  pair("changed", bridge, bridge, "different");
  for (const id of ["later", "legacy", "partial", "ordinal", "position", "cross", "changed"]) {
    assert.throws(() => read(id), /Ambiguous tool call ID/);
  }
});

test("v131 unprojected selectors require unambiguous Hook metadata", async t => {
  const { read, save } = await vaultFixture(t);
  save("raw:legacy", "old", { rawToolResult: true });
  save("ingress:legacy", "new", { resultFrom: 4 });
  assert.throws(() => read("legacy"), /select a result by sequence: legacy#S4$/);
  assert.equal(read("legacy#S4").lines[0].text, "new");
  for (const [id, metadata] of [
    ["same", { stepIdx: 1, resultFrom: 1 }],
    ["conflict", { stepIdx: 2, resultFrom: 3 }],
    ["bridge", { source: "bridge", resultFrom: 2 }],
    ["invalid", { stepIdx: "2" }],
  ]) {
    save("raw:" + id, "first", { rawToolResult: true, stepIdx: 1 });
    save("ingress:" + id, "second", metadata);
    assert.throws(() => read(id), /Ambiguous tool call ID/);
    if (id === "same") assert.throws(() => read(id + "#S1"), /unavailable/);
    else assert.equal(read(id + "#S1").lines[0].text, "first");
    assert.throws(() => read(id + "#S2"), /unavailable/);
    assert.equal(read("ingress:" + id).lines[0].text, "second");
  }
});

test("v131 older Bridge previews use resultFrom and reject mismatched preview digests", async t => {
  const { read, save, project } = await vaultFixture(t);
  const tool = { role: "tool", toolCallId: "legacy", text: "preview" };
  save("ingress:legacy", "original", { source: "bridge", resultFrom: 1, preview: tool.text });
  project([tool, tool, tool]);
  assert.equal(read("legacy#S1").lines[0].text, tool.text);
  assert.equal(read("legacy#S2").lines[0].text, "original");
  assert.equal(read("legacy#S3").lines[0].text, tool.text);
  save("ingress:corrupt", "original", { preview: tool.text, previewSha256: "0".repeat(64) });
  project([{ ...tool, toolCallId: "corrupt" }]);
  assert.throws(() => read("corrupt"), /unavailable/);
});

test("v131 absent projections cannot substitute an inherited ingress for a local raw collision", async t => {
  const { read, save, project, store, conversationId } = await vaultFixture(t);
  const ownerId = "parent";
  const refId = "ingress:collision";
  assert.ok(store.saveBlob({
    refId, conversationId: ownerId, kind: "ingress", toolName: "read_file", rawText: "parent original",
  }).ok);
  const blob = store.getScopedBlob(refId, ownerId, false);
  const metaSha256 = createHash("sha256").update(blob.metaJson).digest("hex");
  assert.ok(store.saveForkLineage(conversationId, {
    parentId: ownerId, boundary: 2, grants: [{ refId, ownerId, sha256: blob.sha256, metaSha256, step: 1 }],
  }));
  save("raw:collision", "local body", { rawToolResult: true });
  project([]);
  assert.throws(() => read("collision"), /unavailable/);
  assert.equal(read(refId).lines[0].text, "parent original");
  project([{ role: "tool", text: "local body", toolCallId: "collision" }]);
  assert.equal(read("collision").lines[0].text, "local body");
});

test("v131 fold:index lists only readable targets and keeps titles on a single line", async t => {
  const { read, save, store, conversationId, sources } = await vaultFixture(t);
  save("fold:good", "body", { catalog: "entry" });
  save("fold:missing", "no catalog");
  save("cut:bad", "# spine-session stranger\nbody");
  const groups = ["good", "missing", "bad"].map((id, index) => {
    const text = "card " + id;
    store.recordCut({
      conversationKey: conversationId, cutId: id, cardText: text, startMsgFp: id, endMsgFp: id, cutSpanHash: id,
      triggerType: "stage-fold", pointerOnly: false, savedTokens: 1, rewriteTokens: 1, stepEndSeq: index, createdAt: 1,
    });
    const target = id === "bad" ? { compactionId: id } : { foldId: id };
    return {
      kind: "summary", id: "x" + index, title: "stage\n<>→ title",
      messages: [{ role: "user", text, isCheckpoint: true, hasBackup: true, ...target }],
    };
  });
  store.upsertSessionState({ ...store.getSessionState(conversationId), surfaceGroupsJson: JSON.stringify(groups) });
  assert.deepEqual(read("fold:index").lines, [{ line: 1, text: "x0 stage title → fold:good:catalog" }]);
  assert.deepEqual(read("fold:index#L1", { column: 3, query: "x0 stage title → fold:good" }).lines,
    [{ line: 1, text: "stage title → fold:good:catalog" }]);
  assert.equal(read("fold:good:catalog#L1").lines[0].text, "entry");
  assert.deepEqual(sources, []);
});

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

test("v13 structure view @@json-layout and @@continued recover exact JSON while paging stays verbatim", async t => {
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
  const { save, read } = await vaultFixture(t);
  save("ingress:exact", rawArchive);
  const page1 = read("[shadow:ingress:exact#L1-L3]");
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
    const page = read("ingress:exact#L3", { column });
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
    const page = read(args.target, args);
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

test("parallel MCP reads retain both upstream outcomes without consuming an unread source", async t => {
  const dir = await makeTemp(t, "agy-recall-siblings-");
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const conversationId = "sibling-reads";
  const store = await app.openSpineStore(dir);
  try {
    const runtime = app.hydratePenroRuntime(settings, undefined, settings.contextWindow);
    for (const refId of ["ingress:first", "ingress:second", "ingress:other"]) {
      assert.ok(store.saveBlob({ conversationId, refId, kind: "ingress", toolName: "read_file", rawText: refId }).ok);
      runtime.pending.set(refId, 1);
    }
    const initial = store.getSessionState(conversationId);
    initial.penroStateJson = app.serializePenroRuntime(runtime);
    store.upsertSessionState(initial);
    const read = target => app.executeUpstreamContextTool("read", { conversationId, target }, store, settings);
    const replies = await Promise.all([read("ingress:first"), read("second"), read("ingress:other#L99")]);
    assert.deepEqual(replies.map(reply => !!reply.isError), [false, false, true]);
    const current = store.getSessionState(conversationId);
    assert.equal(current.recallCount, 2);
    assert.deepEqual(JSON.parse(current.penroStateJson).pending, [["ingress:other", 1]]);
  } finally {
    store.close();
  }
});

for (const backend of ["sqlite", "json"]) {
  test(`v14 ${backend} read retries feedback after a hook update and rejects a changed projection`, async t => {
    const { store, conversationId, save } = await vaultFixture(t, backend);
    const settings = app.loadSettings({ SPINE_SHADOW_DIR: path.dirname(store.dbPath), SPINE_MODE: "penro" });
    const target = "fold:overlap";
    save(target, "archived body");
    const read = () => app.executeUpstreamContextTool("read", { conversationId, target }, store, settings);
    const session = () => store.getSessionState(conversationId);
    const getBlob = store.getScopedBlob.bind(store);
    // Simulate a hook committing while upstream awaits evidence, once per read.
    let update;
    store.getScopedBlob = (...args) => {
      const blob = getBlob(...args);
      if (update) {
        queueMicrotask(update);
        update = undefined;
      }
      return blob;
    };
    update = () => {
      const runtime = app.hydratePenroRuntime(settings, undefined, settings.contextWindow);
      runtime.pending.set("ingress:new", 1);
      store.upsertSessionState({ ...session(), archiveCount: 7, penroStateJson: app.serializePenroRuntime(runtime) });
    };
    const reply = await read();
    assert.equal(reply.isError, undefined, reply.text);
    const saved = session();
    const runtime = JSON.parse(saved.penroStateJson);
    assert.deepEqual(runtime.pending, [["ingress:new", 1]]);
    assert.equal(runtime.state.archiveMissCount, 1);
    assert.equal(saved.recallCount, 1);
    assert.equal(saved.archiveCount, 7);

    update = () => store.upsertSessionState({ ...session(), surfaceGroupsJson: "[]" });
    assert.match((await read()).text, /Session busy/);
    assert.equal(session().recallCount, 1);
    assert.equal(session().penroStateJson, saved.penroStateJson);
  });
}

test("v14 MCP preserves a legacy pending correction only on its original issuing surface", async t => {
  const { store } = await vaultFixture(t);
  const settings = {
    ...app.loadSettings({ SPINE_SHADOW_DIR: path.dirname(store.dbPath), SPINE_MODE: "penro" }),
    stageFold: true, preset: "experimental",
  };
  const user = text => ({ role: "user", parts: [{ text }] });
  const request = "<USER_REQUEST>inspect</USER_REQUEST>";
  const change = "<USER_SETTINGS_CHANGE>model switch</USER_SETTINGS_CHANGE>";
  for (const rows of [[user(request + "\n" + change)], [user(request), user(change)]]) {
    const conversationId = "pending-" + rows.length;
    const project = contents => store.upsertSessionState({
      ...store.getSessionState(conversationId),
      surfaceGroupsJson: JSON.stringify(buildSurfaceGroups(contents, fingerprintContent, () => 1)),
    });
    const submit = () => app.executeUpstreamContextTool("fold", { conversationId, changes: [] }, store, settings);
    store.touchGatewayLease(conversationId, 60_000);
    const original = buildSurfaceGroups(rows, rawFingerprintContent, () => 1);
    const fps = original.filter(group => group.genuineUser !== false).flatMap(group => group.eventFps ?? group.msgFps);
    const receiptSurfaceHash = "v2:" + createHash("sha256").update(fps.join(",")).digest("hex");
    const foldId = "legacy-" + rows.length;
    store.savePendingStageFold({
      foldId, conversationId, stageTitle: "correction:x000001", summary: "", directoryXml: "",
      userSectionsJson: "[]", plansJson: JSON.stringify([{ append: true, receiptSurfaceHash }]),
      bound: false, createdAt: Date.now(),
    });
    project(rows);
    assert.match((await submit()).text, /Session busy/);
    assert.equal(store.getPendingStageFold(foldId).bound, false);
    project([...rows, user("another task")]);
    await submit();
    assert.equal(store.getPendingStageFold(foldId).bound, true);
  }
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
  // Upstream v1.4.0 SessionEstimators.onUserTurn() decays archiveMisses only in experimental preset.
  assert.equal(state().est.archiveMisses, 3);
  assert.equal(state().state.archiveMissCount, 3);
  const expConv = "conv_v131_pages_exp";
  const expSettings = { ...settings, preset: "experimental" };
  const expTurn = text => app.applyGeminiLocalCuts({
    conversation_id: expConv,
    contents: [{ role: "user", parts: [{ text }] }],
  }, expSettings, store);
  expTurn("start experimental");
  for (const refId of ["fold:ea", "fold:eb"]) {
    assert.ok(store.saveBlob({
      refId, conversationId: expConv, kind: "fold", toolName: "live_compact_context",
      rawText: "one\ntwo\nthree", isError: false, meta: { catalog: "index" },
    }).ok);
  }
  await app.executeUpstreamContextTool("read", { conversationId: expConv, target: "fold:ea" }, store, expSettings);
  await app.executeUpstreamContextTool("read", { conversationId: expConv, target: "fold:eb" }, store, expSettings);
  expTurn("second experimental");
  await app.executeUpstreamContextTool("read", { conversationId: expConv, target: "fold:ea" }, store, expSettings);
  expTurn("quiet experimental");
  const expSess = store.getSessionState(expConv);
  const expBeforeDecay = JSON.parse(expSess.penroStateJson).est.archiveMisses;
  assert.ok(expBeforeDecay > 0);
  const expRt = app.hydratePenroRuntime(expSettings, undefined, expSettings.contextWindow, undefined, expSess.penroStateJson);
  expRt.policy.decide([{ id: "u", kind: "user", tokens: 100, complete: true }], 30000);
  store.upsertSessionState({ ...expSess, penroStateJson: app.serializePenroRuntime(expRt) });
  expTurn("after quiet experimental");
  assert.equal(JSON.parse(store.getSessionState(expConv).penroStateJson).est.archiveMisses, expBeforeDecay * POLICY_PRIORS.ARCHIVE_FEEDBACK_DECAY);
});
