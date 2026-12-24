import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openSpineStore } from "../dist/agy-live-compact.mjs";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-storage-race-"));
try {
  const bundle = new URL("../dist/agy-live-compact.mjs", import.meta.url).href;
  const runOne = (text) => new Promise((resolve, reject) => {
    const code = `
      const { openSpineStore } = await import(process.argv[1]);
      const store = await openSpineStore(process.argv[2]);
      const result = store.saveBlob({
        refId: "ingress:race", conversationId: "conv", kind: "ingress",
        toolName: "bash", rawText: process.argv[3]
      });
      store.close();
      process.exitCode = result.ok ? 0 : result.reason === "archive-ref-conflict" ? 3 : 1;
    `;
    const p = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", code, bundle, dir, text], { windowsHide: true });
    let err = "";
    p.stderr.on("data", d => err += d);
    p.on("close", c => c === 0 || c === 3 ? resolve(c) : reject(new Error("code " + c + " " + err)));
  });
  const codes = await Promise.all([runOne("AAA"), runOne("BBB")]);
  assert.deepEqual([...codes].sort(), [0, 3], "one writer wins, loser gets conflict");
  const store = await openSpineStore(dir);
  try {
    const stored = store.getScopedBlob("ingress:race", "conv").rawText;
    assert.ok(stored === "AAA" || stored === "BBB");

    // Direct SQL corruption bypass test for raw verification on read
    store.saveBlob({ refId: "raw:corrupt_check", conversationId: "conv", kind: "cut", toolName: "bash", rawText: "clean raw body", meta: { rawToolResult: true } });
    assert.equal(store.getScopedBlob("raw:corrupt_check", "conv").rawText, "clean raw body");
    const db = new DatabaseSync(path.join(dir, "spine.db"));
    assert.throws(() => db.prepare("UPDATE shadow_blobs SET raw_text = 'corrupted' WHERE ref_id = 'raw:corrupt_check'").run(), /immutable/);
    db.close();
  } finally {
    store.close();
  }
  console.log("CONCURRENT RACE & IMMUTABILITY TEST PASSED", codes);
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
