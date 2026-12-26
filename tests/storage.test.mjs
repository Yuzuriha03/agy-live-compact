import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openSpineStore } from "../dist/agy-live-compact.mjs";

let passed = 0;
async function test(name, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-storage-v4-"));
  try {
    await fn(dir);
    passed++;
    console.log("  PASS", name);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

await test("verbatim CRLF roundtrip, identical retry idempotence, conflicting write rejected", async (dir) => {
  const store = await openSpineStore(dir, 2_000_000);
  try {
    assert.equal(store.backend, "node:sqlite+dual-fts5");
    const text = "line 1\r\nline 2\rline 3\n中文\r\n";
    const first = store.saveBlob({ refId: "ingress:crlf1", conversationId: "s1", kind: "ingress", toolName: "bash", rawText: text, meta: { savedTokens: 12 } });
    assert.equal(first.ok, true, first.reason);
    assert.equal(store.getScopedBlob("ingress:crlf1", "s1").rawText, text);

    const retry = store.saveBlob({ refId: "ingress:crlf1", conversationId: "s1", kind: "ingress", toolName: "bash", rawText: text, meta: { savedTokens: 999 } });
    assert.equal(retry.ok, true, retry.reason);
    const meta = JSON.parse(store.getScopedBlob("ingress:crlf1", "s1").metaJson);
    assert.equal(meta.savedTokens, 12);

    const conflict = store.saveBlob({ refId: "ingress:crlf1", conversationId: "s1", kind: "ingress", toolName: "bash", rawText: "SECOND\n", meta: { savedTokens: 5 } });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.reason, "archive-ref-conflict");
    assert.equal(store.getScopedBlob("ingress:crlf1", "s1").rawText, text);

    const other = store.saveBlob({ refId: "ingress:crlf1", conversationId: "s2", kind: "ingress", toolName: "bash", rawText: "SECOND\n" });
    assert.equal(other.ok, true, other.reason);
    assert.equal(store.getScopedBlob("ingress:crlf1", "s2").rawText, "SECOND\n");
    assert.equal(store.getScopedBlob("ingress:crlf1", "s1").rawText, text);
  } finally {
    store.close();
  }
});

await test("NUL and unpaired surrogate rejected cleanly", async (dir) => {
  const store = await openSpineStore(dir, 1_000_000);
  try {
    assert.equal(store.saveBlob({ refId: "ingress:nul", conversationId: "s", kind: "ingress", toolName: "bash", rawText: "a\u0000b" }).ok, false);
    assert.equal(store.saveBlob({ refId: "ingress:lone", conversationId: "s", kind: "ingress", toolName: "bash", rawText: "\ud800abc" }).ok, false);
    assert.equal(store.saveBlob({ refId: "ingress:emoji", conversationId: "s", kind: "ingress", toolName: "bash", rawText: "😀 ok\r\n" }).ok, true);
    assert.equal(store.getScopedBlob("ingress:emoji", "s").rawText, "😀 ok\r\n");
  } finally {
    store.close();
  }
});

await test("saveBlobsAtomic rolls back both inserted rows and LRU evictions on late conflict", async (dir) => {
  const store = await openSpineStore(dir, 120_000);
  try {
    assert.equal(store.saveBlob({ refId: "ingress:oldA", conversationId: "old", kind: "ingress", toolName: "bash", rawText: "A".repeat(45_000) }).ok, true);
    assert.equal(store.saveBlob({ refId: "ingress:oldB", conversationId: "old", kind: "ingress", toolName: "bash", rawText: "B".repeat(45_000) }).ok, true);
    assert.equal(store.saveBlob({ refId: "ingress:anchor", conversationId: "cur", kind: "ingress", toolName: "bash", rawText: "anchor-existing".repeat(200) }).ok, true);

    const res = store.saveBlobsAtomic([
      { refId: "ingress:fresh", conversationId: "cur", kind: "ingress", toolName: "bash", rawText: "F".repeat(60_000) },
      { refId: "ingress:anchor", conversationId: "cur", kind: "ingress", toolName: "bash", rawText: "DIFFERENT_CONTENT" },
    ]);
    assert.equal(res.ok, false);
    assert.equal(res.reason, "archive-ref-conflict");
    assert.equal(store.getScopedBlob("ingress:fresh", "cur"), undefined);
    assert.equal(store.getScopedBlob("ingress:oldA", "old").rawText.length, 45_000);
    assert.equal(store.getScopedBlob("ingress:oldB", "old").rawText.length, 45_000);
    assert.ok(store.getScopedBlob("ingress:anchor", "cur").rawText.startsWith("anchor-existing"));
  } finally {
    store.close();
  }
});

await test("saveCutWithBlobs atomic: ledger and raw/cut blobs commit or roll back together", async (dir) => {
  const store = await openSpineStore(dir, 1_000_000);
  try {
    const baseCut = { cutId: "c_tx1", conversationKey: "s_cut", startMsgFp: "fp1", endMsgFp: "fp2", cutSpanHash: "spanhash1", cardText: "card [shadow:cut:c_tx1]", pointerOnly: false, savedTokens: 100, rewriteTokens: 20, triggerType: "turn-end", stepEndSeq: 5, createdAt: Date.now() };
    const okRes = store.saveCutWithBlobs(baseCut, [
      { refId: "cut:c_tx1", conversationId: "s_cut", kind: "cut", toolName: "bash", rawText: "whole cut text" },
      { refId: "raw:call_a", conversationId: "s_cut", kind: "cut", toolName: "bash", rawText: "raw call a", meta: { rawToolResult: true } },
    ]);
    assert.equal(okRes.ok, true, okRes.reason);
    assert.equal(store.listCuts("s_cut").length, 1);
    assert.equal(store.listCuts("s_cut")[0].cutSpanHash, "spanhash1");
    assert.equal(store.getScopedBlob("call_a", "s_cut").rawText, "raw call a");

    const badRes = store.saveCutWithBlobs({ ...baseCut, cutId: "c_tx2" }, [
      { refId: "cut:c_tx2", conversationId: "s_cut", kind: "cut", toolName: "bash", rawText: "second cut" },
      { refId: "raw:call_a", conversationId: "s_cut", kind: "cut", toolName: "bash", rawText: "different raw", meta: { rawToolResult: true } },
    ]);
    assert.equal(badRes.ok, false);
    assert.equal(store.listCuts("s_cut").length, 1);
    assert.equal(store.getScopedBlob("cut:c_tx2", "s_cut"), undefined);
    assert.equal(store.getScopedBlob("call_a", "s_cut").rawText, "raw call a");

    assert.equal(store.saveBlob({ refId: "raw:call_pruned", conversationId: "s_cut", kind: "cut", toolName: "bash", rawText: "head\n[... tool result middle pruned ...]\ntail" }).ok, false);
  } finally {
    store.close();
  }
});

await test("v321 database migration preserves all existing blobs", async (dir) => {
  const store1 = await openSpineStore(dir, 10_000_000);
  try {
    assert.equal(store1.saveBlob({ refId: "ingress:keepme", conversationId: "keep_conv", kind: "ingress", toolName: "bash", rawText: "kept across upgrade" }).ok, true);
  } finally {
    store1.close();
  }
  const dbPath = path.join(dir, "spine.db");
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec("PRAGMA user_version = 321");
  rawDb.close();

  const store2 = await openSpineStore(dir, 10_000_000);
  try {
    assert.equal(store2.getScopedBlob("ingress:keepme", "keep_conv").rawText, "kept across upgrade");
    store2.saveBlob({ refId: "ingress:after_upgrade", conversationId: "keep_conv", kind: "ingress", toolName: "bash", rawText: "after" });
    assert.equal(store2.getScopedBlob("ingress:after_upgrade", "keep_conv").rawText, "after");
    const checkDb = new DatabaseSync(dbPath);
    assert.equal(Number(checkDb.prepare("PRAGMA user_version").get().user_version), 322);
    checkDb.close();
  } finally {
    store2.close();
  }
});

console.log("ALL " + passed + " STORAGE REGRESSION TESTS PASSED");
