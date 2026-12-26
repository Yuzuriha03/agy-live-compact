import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openSpineStore } from "../dist/agy-live-compact.mjs";

function disableSqlite() {
  return registerHooks({
    resolve(id, context, next) {
      if (id === "node:sqlite") {
        throw Object.assign(new Error("SQLite disabled for test"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });
      }
      return next(id, context);
    },
  });
}

for (const backend of ["json", "sqlite"]) {
  test(`${backend}: exact prune markers, rotated ingress history, replay and alias merge`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-history-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
    if (backend === "json") {
      const hooks = disableSqlite();
      t.after(() => hooks.deregister());
    }
    let store = await openSpineStore(dir);
    try {
      assert.equal(store.backend === "fs-jsonl-fallback", backend === "json");
      const raw = { conversationId: "s", refId: "raw:quoted", kind: "cut", toolName: "bash" };
      const marker = "[... tool result middle pruned ...]";
      const quoted = `const marker = "${marker}";\n ${marker}\n${marker} `;
      assert.equal(store.saveBlob({ ...raw, rawText: quoted }).ok, true);
      assert.equal(store.getScopedBlob(raw.refId, "s", false).rawText, quoted);
      for (const rawText of [marker, `head\n${marker}\ntail`, `head\r\n${marker}\r\ntail`]) {
        const result = store.saveBlob({ ...raw, refId: "raw:missing", rawText });
        assert.equal(result.reason, "archive-already-pruned");
      }

      function save(conversationId, refId, savedTokens) {
        const result = store.saveBlob({
          conversationId, refId, kind: "ingress", toolName: "bash",
          rawText: "original", meta: { savedTokens },
        });
        assert.equal(result.ok, true, result.reason);
      }
      save("s", "ingress:a", 10);
      save("s", "ingress:a", 999);
      save("alias", "ingress:a", 10);
      save("alias", "ingress:b", 20);
      assert.deepEqual(store.sessionIngress("s"), { offloads: 1, savedTokens: 10 });
      assert.equal(store.evictToBudget(0).ok, true);
      store.close();
      store = await openSpineStore(dir);
      assert.equal(store.getScopedBlob("ingress:a", "s", false), undefined);
      assert.deepEqual(store.sessionIngress("s"), { offloads: 1, savedTokens: 10 });
      store.bindSessionAlias("alias", "s");
      save("s", "ingress:a", 999);
      save("s", "ingress:c", 30);
      assert.deepEqual(store.sessionIngress("alias"), { offloads: 3, savedTokens: 60 });
      assert.equal(store.evictToBudget(0).ok, true);
      assert.deepEqual(store.sessionIngress("s"), { offloads: 3, savedTokens: 60 });
    } finally {
      store.close();
    }
  });
}
