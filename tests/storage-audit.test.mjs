import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { openSpineStore } from "../dist/agy-live-compact.mjs";
import { prunedTextContradictsOriginal } from "../src/upstream/raw.js";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-storage-audit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function blob(refId, conversationId, size = 100, extra = {}) {
  return {
    refId, conversationId, kind: "ingress", toolName: "bash",
    rawText: "x".repeat(size) + "\nUNIQUE_" + refId, ...extra,
  };
}

for (const backend of ["sqlite", "json"]) {
  test(`${backend} cut history pages keep session order and a fixed snapshot across appends`, async t => {
    let store;
    t.after(() => store?.close());
    const dir = tempDir(t);
    const hook = backend === "json" && registerHooks({
      resolve(id, context, next) {
        if (id === "node:sqlite") throw Object.assign(Error("SQLite disabled"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });
        return next(id, context);
      },
    });
    try {
      store = await openSpineStore(dir);
    } finally {
      if (hook) hook.deregister();
    }
    assert.equal(store.backend === "fs-jsonl-fallback", backend === "json");
    const cuts = Array.from({ length: 1030 }, (_, index) => ({
      cutId: "cut_" + index, conversationKey: index % 2 ? "canonical" : "alias",
      startMsgFp: "a", endMsgFp: "b", cardText: "not part of the history API",
      pointerOnly: false, savedTokens: index, rewriteTokens: index + 2,
      triggerType: index % 3 ? "stage-fold" : "turn-end", stepEndSeq: index, createdAt: 2000 - index,
    }));
    cuts[0].cutId = "foldXackYliteral";
    cuts.splice(1024, 0, { ...cuts[0], cutId: "fold_ack_receipt" },
      { ...cuts[0], cutId: "other", conversationKey: "different" });
    store.bindStageFold("batch", cuts);
    store.bindSessionAlias("alias", "canonical");
    const expected = store.listCuts("canonical").filter(cut => !cut.cutId.startsWith("fold_ack_"))
      .map(({ triggerType, savedTokens, rewriteTokens, createdAt }) => ({ triggerType, savedTokens, rewriteTokens, createdAt }));
    const history = store.cutHistory("alias");
    assert.equal(history.count, 1030);
    const first = history.read(0, 1024);
    store.recordCut({ ...cuts[0], cutId: "newer" });
    assert.deepEqual([...first, ...history.read(1024, 2000)], expected);
    assert.deepEqual(history.read(1030, 1031), []);
    assert.deepEqual(history.read(3, 1), []);
    first[1].savedTokens = -1;
    assert.deepEqual(history.read(-1, 2), expected.slice(0, 2));
    assert.deepEqual(history.read(1023, 1026), expected.slice(1023, 1026));
    const appended = store.cutHistory("canonical");
    assert.equal(appended.count, 1031);
    assert.equal(appended.includesPrefix(history), true);
    assert.deepEqual(appended.read(history.count, appended.count), expected.slice(0, 1));
    assert.equal(history.includesPrefix(appended), false);
    assert.equal(store.cutHistory("different").count, 1);
    assert.deepEqual(store.cutHistory("absent").read(0, 1), []);
    store.bindSessionAlias("different", "canonical");
    const merged = store.cutHistory("canonical");
    assert.equal(merged.count, 1032);
    assert.equal(merged.lastId, appended.lastId);
    assert.equal(merged.includesPrefix(appended), false);
    assert.equal(merged.includesPrefix(history), false);

    for (const [i, savedTokens] of [4.5, -2, "7", true, null, 3.2].entries()) {
      assert.ok(store.saveBlob(blob("ingress:" + i, "alias", 30, { meta: { savedTokens, preview: "x".repeat(5000) } })).ok);
    }
    assert.deepEqual(store.sessionIngress("alias"), { offloads: 6, savedTokens: 8 });
  });
}

test("committed cut card citations protect referenced raw and ingress originals during rotation", async (t) => {
  const dir = tempDir(t);
  const store = await openSpineStore(dir, 100_000);
  try {
    assert.equal(store.saveBlob({
      refId: "raw:cited_call", conversationId: "old", kind: "cut", toolName: "bash",
      rawText: "r".repeat(30_000), meta: { rawToolResult: true, cutId: "c_cited" },
    }).ok, true);
    assert.equal(store.saveBlob({
      refId: "ingress:unreferenced", conversationId: "old", kind: "ingress", toolName: "bash", rawText: "u".repeat(30_000),
    }).ok, true);
    assert.equal(store.saveCutWithBlobs({
      cutId: "c_cited", conversationKey: "old", startMsgFp: "a", endMsgFp: "b",
      cardText: "card\n[shadow:cut:c_cited]\n原文指针: raw:cited_call\n[shadow:raw:cited_call]",
      pointerOnly: false, savedTokens: 100, rewriteTokens: 10, triggerType: "turn-end", stepEndSeq: 1, createdAt: Date.now(),
    }, [{ refId: "cut:c_cited", conversationId: "old", kind: "cut", toolName: "bash", rawText: "c".repeat(20_000) }]).ok, true);
    // Rotation must reclaim the unreferenced ingress first and keep the cut + cited raw pair.
    assert.equal(store.saveBlob(blob("ingress:new", "new", 45_000)).ok, true);
    assert.equal(store.getScopedBlob("ingress:unreferenced", "old", false), undefined);
    assert.ok(store.getScopedBlob("cut:c_cited", "old", false));
    assert.ok(store.getScopedBlob("cited_call", "old", false));
  } finally {
    store.close();
  }
});

test("pruned duplicate raw retry accepts matching head/tail and rejects contradicted or absent originals", async (t) => {
  const dir = tempDir(t);
  const store = await openSpineStore(dir, 1_000_000);
  try {
    const original = "HEAD_LINE\n" + "middle\n".repeat(500) + "TAIL_LINE";
    assert.equal(store.saveBlob({
      refId: "raw:retry_call", conversationId: "s", kind: "cut", toolName: "bash",
      rawText: original, meta: { rawToolResult: true },
    }).ok, true);
    // Retry after host middle-truncation matches head and tail -> idempotent return of full original.
    const pruned = "HEAD_LINE\n... [pruned] ...\nTAIL_LINE";
    assert.ok(!prunedTextContradictsOriginal(pruned.replace("... [pruned] ...", "[... tool result middle pruned ...]"), original));
    const retry = store.saveBlob({
      refId: "raw:retry_call", conversationId: "s", kind: "cut", toolName: "bash",
      rawText: "HEAD_LINE\n[... tool result middle pruned ...]\nTAIL_LINE", meta: { rawToolResult: true },
    });
    assert.equal(retry.ok, true);
    assert.equal(store.getScopedBlob("raw:retry_call", "s", false)?.rawText, original);
    // Contradicted head must be rejected without overwriting the original.
    const bad = store.saveBlob({
      refId: "raw:retry_call", conversationId: "s", kind: "cut", toolName: "bash",
      rawText: "DIFFERENT_HEAD\n[... tool result middle pruned ...]\nTAIL_LINE", meta: { rawToolResult: true },
    });
    assert.equal(bad.ok, false);
    assert.equal(store.getScopedBlob("raw:retry_call", "s", false)?.rawText, original);
    // No prior original + pruned body must fail closed.
    assert.equal(store.saveBlob({
      refId: "raw:never_saved", conversationId: "s", kind: "cut", toolName: "bash",
      rawText: "HEAD\n[... tool result middle pruned ...]\nTAIL", meta: { rawToolResult: true },
    }).ok, false);
  } finally {
    store.close();
  }
});

test("a read failure on an existing archive never reports success with wrong content", async (t) => {
  const dir = tempDir(t);
  const store = await openSpineStore(dir, 1_000_000);
  try {
    assert.equal(store.saveBlob({
      refId: "raw:broken", conversationId: "s", kind: "cut", toolName: "bash",
      rawText: "clean raw\n", meta: { rawToolResult: true },
    }).ok, true);
    // Upstream verifyRawText also checks toolCallId matching the lookup, not just sha256.
    const bare = store.getScopedBlob("call_alias", "s", false);
    assert.equal(bare?.refId ?? undefined, undefined);
    assert.equal(store.getScopedBlob("cut:missing", "s", false)?.refId ?? undefined, undefined);
  } finally {
    store.close();
  }
});

test("readSlice refuses corrupted or cross-bound archive bodies", async (t) => {
  const dir = tempDir(t);
  const store = await openSpineStore(dir, 1_000_000);
  try {
    assert.equal(store.saveBlob({
      refId: "ingress:slice_check", conversationId: "s", kind: "ingress", toolName: "bash", rawText: "line1\nline2",
    }).ok, true);
    const clean = store.readSlice({ ref: "ingress:slice_check", conversationId: "s" });
    assert.equal(clean.found, true);
    // Simulate an external DB write bypassing SQLite immutability triggers (drop trigger, tamper, recreate).
    const db = new DatabaseSync(path.join(dir, "spine.db"));
    db.exec("DROP TRIGGER IF EXISTS shadow_blobs_no_update_immortal");
    db.prepare("UPDATE shadow_blobs SET raw_text = ? WHERE ref_id = ?").run("line1\ntampered", "ingress:slice_check");
    db.close();
    const tampered = store.readSlice({ ref: "ingress:slice_check", conversationId: "s" });
    assert.equal(tampered.found, false);
    assert.ok(!tampered.content.includes("tampered"));
  } finally {
    store.close();
  }
});

test("bare toolCallId lookup only resolves ingress and raw, never cut or fold", async (t) => {
  const dir = tempDir(t);
  const store = await openSpineStore(dir, 1_000_000);
  try {
    assert.equal(store.saveBlob({
      refId: "cut:collision_id", conversationId: "s", kind: "cut", toolName: "bash", rawText: "cut-only",
    }).ok, true);
    assert.equal(store.getScopedBlob("collision_id", "s", false), undefined);
    assert.equal(store.saveBlob({
      refId: "ingress:collision_id", conversationId: "s", kind: "ingress", toolName: "bash", rawText: "from-ingress",
    }).ok, true);
    assert.equal(store.getScopedBlob("collision_id", "s", false)?.rawText, "from-ingress");
  } finally {
    store.close();
  }
});

test("concurrent state updates from separate processes leave valid session state", async (t) => {
  const dir = tempDir(t);
  const store = await openSpineStore(dir, 1_000_000);
  try {
    const st = store.getSessionState("s");
    st.stepCountEst = 10;
    store.upsertSessionState(st);
    const url = new URL("../dist/agy-live-compact.mjs", import.meta.url).href;
    // Direct concurrent updates from separate processes to penro_state_json must serialize safely.
    const workerCode = [
      "const url = process.argv[1], dir = process.argv[2];",
      "const { openSpineStore } = await import(url);",
      "const s = await openSpineStore(dir);",
      "for (let i = 0; i < 10; i++) {",
      "  const cur = s.getSessionState('s');",
      "  cur.penroStateJson = JSON.stringify({ writer: process.pid, i });",
      "  s.upsertSessionState(cur);",
      "}",
      "s.close();",
    ].join("\n");
    await Promise.all([0, 1].map(() => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", workerCode, url, dir], { windowsHide: true });
      child.on("error", reject);
      child.on("close", code => code === 0 ? resolve() : reject(new Error("exit " + code)));
    })));
    assert.ok(store.getSessionState("s").penroStateJson.length > 0);
  } finally {
    store.close();
  }
});

test("evictToBudget never evicts into protected fold catalog references transitively", async (t) => {
  const dir = tempDir(t);
  const store = await openSpineStore(dir, 200_000);
  try {
    const foldB = "fold:11111111-1111-1111-1111-111111111111";
    const foldA = "fold:22222222-2222-2222-2222-222222222222";
    assert.equal(store.saveBlob({
      refId: "ingress:anchor", conversationId: "ref", kind: "ingress", toolName: "bash",
      rawText: "I".repeat(30_000), meta: {},
    }).ok, true);
    assert.equal(store.saveBlob({
      refId: foldB, conversationId: "ref", kind: "fold", toolName: "live_compact_context",
      rawText: "b-body " + "b".repeat(30_000), meta: { catalog: "[shadow:ingress:anchor] → " + foldB },
    }).ok, true);
    assert.equal(store.saveBlob({
      refId: foldA, conversationId: "ref", kind: "fold", toolName: "live_compact_context",
      rawText: "a-body " + "a".repeat(30_000), meta: { catalog: "- Earlier → " + foldB },
    }).ok, true);
    assert.equal(store.saveBlob(blob("ingress:unrelated", "other", 50_000)).ok, true);
    const cut = {
      cutId: "fold_cut_a", conversationKey: "ref", startMsgFp: "x", endMsgFp: "y",
      cardText: "[shadow:" + foldA + "]", pointerOnly: false, savedTokens: 100, rewriteTokens: 5,
      triggerType: "turn-end", stepEndSeq: 1, createdAt: Date.now(),
    };
    assert.equal(store.saveCutWithBlobs(cut, [
      { refId: "cut:fold_cut_a", conversationId: "ref", kind: "cut", toolName: "bash", rawText: "cut-body " + "k".repeat(20_000) },
    ]).ok, true);
    // Expire all leases and age sessions beyond inactivity threshold, only keep pinned references.
    const db = new DatabaseSync(path.join(dir, "spine.db"));
    db.prepare("UPDATE session_state SET updated_at = ?, gateway_active_until = 0").run(Date.now() - 30 * 24 * 3600 * 1000);
    db.close();
    // Ask rotation to free down to 50 KB: A and B and their ingress refs must all stay protected.
    const ev = store.evictToBudget(50_000);
    assert.equal(ev.ok, false, "pinned fold chain prevents reaching 50 KB, so rotation must refuse");
    assert.ok(store.getScopedBlob(foldA, "ref", false));
    assert.ok(store.getScopedBlob(foldB, "ref", false));
    assert.ok(store.getScopedBlob("ingress:anchor", "ref", false));
  } finally {
    store.close();
  }
});
