import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildHost } from "../scripts/build.mjs";
import { openSpineStore } from "../dist/agy-live-compact.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

// Exercise FileSpineStore through the public openSpineStore fallback without
// depending on whether the current Node runtime ships node:sqlite.
const jsonModule = await (async () => {
  const bundled = await buildHost({
    absWorkingDir: rootDir,
    stdin: {
      contents: 'export { openSpineStore } from "./src/storage/shadow-db.ts";',
      resolveDir: rootDir,
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node22",
    plugins: [{
      name: "disable-node-sqlite-for-fallback-test",
      setup(builder) {
        builder.onLoad({ filter: /sqlite-compat\.ts$/ }, (args) => {
          const source = fs.readFileSync(args.path, "utf8");
          const needle = "sqlite = await import(modName);";
          if (!source.includes(needle)) throw new Error("sqlite import anchor changed");
          return {
            contents: source.replace(
              needle,
              'throw Object.assign(new Error("sqlite disabled in test"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });',
            ),
            loader: "ts",
          };
        });
      },
    }],
  });
  const code = bundled.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
})();

const backends = [
  { name: "sqlite", open: (dir, maxBytes) => openSpineStore(dir, maxBytes) },
  { name: "json", open: (dir, maxBytes) => jsonModule.openSpineStore(dir, maxBytes) },
];

function withTempDir(t, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fork-storage-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return fn(dir);
}

function saveBlob(store, conversationId, refId, rawText, extraMeta = {}) {
  const result = store.saveBlob({
    refId,
    conversationId,
    kind: refId.startsWith("cut:") ? "cut" : refId.startsWith("fold:") ? "fold" : "ingress",
    toolName: "read_file",
    rawText,
    meta: { preview: `PREVIEW:${refId}`, ...extraMeta },
  });
  assert.equal(result.ok, true, result.reason);
  return store.getScopedBlob(refId, conversationId, false);
}

function grantFor(blob, ownerId, step) {
  return {
    ownerId,
    refId: blob.refId,
    sha256: sha256(blob.rawText),
    metaSha256: sha256(blob.metaJson),
    step,
  };
}

test("json: a crashed writer's lock can be reclaimed without losing previously committed data", async t => {
  await withTempDir(t, async dir => {
    const store = await jsonModule.openSpineStore(dir, 2_000_000);
    try {
      const text = "saved before writer exit";
      saveBlob(store, "parent", "ingress:archived", text);
      const exited = spawnSync(process.execPath, ["--version"], { windowsHide: true });
      assert.equal(exited.status, 0);
      const lock = store.dbPath + ".lock";
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, `owner-${exited.pid}-${randomUUID()}`), "");

      const session = store.touchGatewayLease("next", 60_000);
      assert.equal(store.getSessionState("next").gatewayActiveUntil, session.gatewayActiveUntil);
      assert.equal(store.getScopedBlob("ingress:archived", "parent", false)?.rawText, text);
      assert.equal(fs.readdirSync(dir).some(name => name.includes(".lock")), false);
    } finally {
      store.close();
    }
  });
});

for (const backend of backends) {
  test(`${backend.name}: raw grants retain one exact ancestor step and stay out of public pointers`, async t => {
    await withTempDir(t, async dir => {
      const store = await backend.open(dir, 1_000_000);
      try {
        const refId = "raw:call|item";
        assert.ok(store.saveBlob({
          conversationId: "grand", refId, kind: "cut", toolName: "read_file",
          rawText: "inherited body", meta: { rawToolResult: true, stepIdx: 2 },
        }).ok);
        const blob = store.getScopedBlob(refId, "grand", false);
        const grant = grantFor(blob, "grand", 2);
        const link = { parentId: "grand", boundary: 4, grants: [grant] };
        assert.deepEqual(store.recentArchivePointers("grand"), []);
        assert.equal(store.saveForkLineage("wrong", { ...link, grants: [{ ...grant, step: 1 }] }), false);
        assert.equal(store.saveForkLineage("parent", link), true);
        assert.equal(store.saveForkLineage("child", { ...link, parentId: "parent" }), true);
        assert.equal(store.getInheritedBlob("child", refId)?.rawText, blob.rawText);
        assert.equal(store.getInheritedBlob("child", "call|item"), undefined);
        const ingress = saveBlob(store, "grand", "ingress:call|item", "other body");
        assert.equal(store.saveForkLineage("ambiguous", {
          ...link, grants: [grant, grantFor(ingress, "grand", 3)],
        }), false);
        assert.ok(store.deleteBlob(refId, "grand"));
        assert.equal(store.getInheritedBlob("child", refId), undefined);
      } finally {
        store.close();
      }
    });
  });

  test(`${backend.name}: stale session snapshots and previous owners cannot alter a live Bridge lease`, async t => {
    await withTempDir(t, async dir => {
      const oldProcess = spawnSync(process.execPath, ["--version"], { windowsHide: true });
      assert.equal(oldProcess.status, 0);
      const live = { pid: process.pid, instance: "live" };
      const dead = { pid: oldProcess.pid, instance: "closed" };
      const store = await backend.open(dir, 2_000_000);
      try {
        const snapshot = store.getSessionState("active");
        const session = store.touchGatewayLease("active", 600_000, "fusion", live);
        store.upsertSessionState(snapshot);
        store.releaseGatewayLease("active", session.gatewayActiveUntil, dead.instance);
        assert.equal(store.getSessionState("active").gatewayActiveUntil, session.gatewayActiveUntil);
        store.touchGatewayLease("abrupt", 600_000, "fusion", dead);
        const legacy = store.touchGatewayLease("legacy", 600_000);
        const next = await backend.open(dir, 2_000_000);
        try {
          assert.equal(next.getSessionState("abrupt").gatewayActiveUntil, 0);
          assert.equal(next.getSessionState("legacy").gatewayActiveUntil, legacy.gatewayActiveUntil);
          assert.equal(next.getSessionState("active").gatewayActiveUntil, session.gatewayActiveUntil);
          next.releaseGatewayLease("active", session.gatewayActiveUntil, live.instance);
          store.upsertSessionState(session);
          assert.equal(next.getSessionState("active").gatewayActiveUntil, 0);
        } finally { next.close(); }
      } finally { store.close(); }
    });
  });

  test(`${backend.name}: lineage persistence is immutable, idempotent, independent of aliases and strict scope`, async (t) => {
    await withTempDir(t, async (dir) => {
      const store = await backend.open(dir, 2_000_000);
      try {
        assert.equal(store.hasSession("parent"), false);
        store.getSessionState("parent");
        assert.equal(store.hasSession("parent"), false, "default session state is not a persisted row");

        const parentBlob = saveBlob(store, "parent", "ingress:shared", "PARENT ORIGINAL\nline 2");
        const secondBlob = saveBlob(store, "parent", "cut:c_second", "PARENT CUT BODY");
        const childOwnBlob = saveBlob(store, "child", "ingress:shared", "CHILD DIFFERENT ORIGINAL");
        assert.equal(store.hasSession("parent"), true);
        assert.equal(store.hasSession("child"), true);

        const lineage = {
          parentId: "parent",
          boundary: 12,
          grants: [grantFor(parentBlob, "parent", 3), grantFor(secondBlob, "parent", 7)],
        };
        assert.equal(store.saveForkLineage("child", lineage), true);
        assert.equal(store.saveForkLineage("child", lineage), true, "identical retry is idempotent");
        assert.equal(store.saveForkLineage("child", {
          ...lineage,
          grants: [...lineage.grants].reverse(),
        }), true, "same grant set in different order is idempotent");

        // Alias binding never moves or merges parent/child archives for lineage.
        store.bindSessionAlias("hash-alias-for-child", "child");
        assert.equal(store.getForkLineage("child").parentId, "parent");
        assert.deepEqual(store.getForkLineage("hash-alias-for-child"), store.getForkLineage("child"));
        assert.equal(store.getScopedBlob("ingress:shared", "parent", false).rawText, parentBlob.rawText);
        assert.equal(store.getScopedBlob("ingress:shared", "child", false).rawText, childOwnBlob.rawText);

        const parentBefore = store.getSessionState("parent");
        const childBefore = store.getSessionState("child");
        for (let i = 0; i < 3; i++) {
          const inherited = store.getInheritedBlob("child", "ingress:shared");
          assert.equal(inherited.rawText, "PARENT ORIGINAL\nline 2");
          assert.equal(inherited.conversationId, "parent");
          assert.equal(inherited.sha256, grantFor(parentBlob, "parent", 3).sha256);
        }
        assert.equal(store.getSessionState("parent").recallCount, parentBefore.recallCount);
        assert.equal(store.getSessionState("child").recallCount, childBefore.recallCount);
        assert.equal(store.getScopedBlob("ingress:shared", "parent", false).rawText, parentBlob.rawText);

        // Returned lineage is a defensive copy.
        const copy = store.getForkLineage("child");
        copy.parentId = "mutated";
        copy.grants[0].sha256 = "0".repeat(64);
        assert.equal(store.getForkLineage("child").parentId, "parent");
        assert.equal(store.getInheritedBlob("child", "ingress:shared").rawText, parentBlob.rawText);

        // Never replace parent/boundary or grow or otherwise change grants after first save.
        assert.equal(store.saveForkLineage("child", { ...lineage, parentId: "other" }), false);
        assert.equal(store.saveForkLineage("child", { ...lineage, boundary: 13 }), false);
        assert.equal(store.saveForkLineage("child", {
          ...lineage,
          grants: [...lineage.grants, grantFor(childOwnBlob, "child", 8)],
        }), false);
        assert.equal(store.saveForkLineage("child", {
          ...lineage,
          grants: [lineage.grants[0]],
        }), false);
        assert.equal(store.saveForkLineage("child", {
          ...lineage,
          grants: [{ ...lineage.grants[0], step: 4 }, lineage.grants[1]],
        }), false);
        assert.deepEqual(store.getForkLineage("child"), lineage);
      } finally {
        store.close();
      }
    });
  });

  test(`${backend.name}: validates ids, boundaries, cycles and ancestor pass-through grants`, async (t) => {
    await withTempDir(t, async (dir) => {
      const store = await backend.open(dir, 2_000_000);
      try {
        const g1 = saveBlob(store, "grand", "ingress:g1", "GRAND ONE");
        const g2 = saveBlob(store, "grand", "ingress:g2", "GRAND TWO");
        const u1 = saveBlob(store, "unrelated", "ingress:u1", "UNRELATED");
        saveBlob(store, "parent", "ingress:p0", "PARENT PREFIX");

        const parentLink = { parentId: "grand", boundary: 5, grants: [grantFor(g1, "grand", 1)] };
        assert.equal(store.saveForkLineage("parent", parentLink), true);

        // Ancestor pass-through is allowed only for the exact grant already held by parent.
        const childAncestor = {
          parentId: "parent",
          boundary: 9,
          grants: [{ ...grantFor(g1, "grand", 1), step: 1 }],
        };
        assert.equal(store.saveForkLineage("childAncestor", childAncestor), true);
        assert.equal(store.getInheritedBlob("childAncestor", "ingress:g1").rawText, "GRAND ONE");

        assert.equal(store.saveForkLineage("childWrongAncestorStep", {
          parentId: "parent",
          boundary: 9,
          grants: [{ ...grantFor(g1, "grand", 1), step: 4 }],
        }), false, "ancestor pass-through cannot move the parent's grant to another valid step");
        assert.equal(store.getInheritedBlob("childWrongAncestorStep", "ingress:g1"), undefined);

        assert.equal(store.saveForkLineage("childUngranted", {
          parentId: "parent",
          boundary: 9,
          grants: [grantFor(g2, "grand", 4)],
        }), false, "ancestor blob not granted to direct parent cannot be claimed by child");
        assert.equal(store.saveForkLineage("childUnrelated", {
          parentId: "parent",
          boundary: 9,
          grants: [grantFor(u1, "unrelated", 2)],
        }), false, "non-ancestor owner is never authorized");
        assert.equal(store.getInheritedBlob("childUngranted", "ingress:g2"), undefined);
        assert.equal(store.getInheritedBlob("childUnrelated", "ingress:u1"), undefined);

        // Empty zero-boundary lineage is valid, self-parent and cycles are not.
        assert.equal(store.saveForkLineage("selfCycle", { parentId: "selfCycle", boundary: 0, grants: [] }), false);
        assert.equal(store.saveForkLineage("cycleA", { parentId: "cycleB", boundary: 1, grants: [] }), true);
        assert.equal(store.saveForkLineage("cycleB", { parentId: "cycleA", boundary: 1, grants: [] }), false);
        assert.equal(store.getForkLineage("cycleB"), undefined);
        assert.equal(store.saveForkLineage("chain1", { parentId: "chain2", boundary: 1, grants: [] }), true);
        assert.equal(store.saveForkLineage("chain2", { parentId: "chain3", boundary: 1, grants: [] }), true);
        assert.equal(store.saveForkLineage("chain3", { parentId: "chain1", boundary: 1, grants: [] }), false, "multi-hop parent cycle rejected");

        const badIds = ["", ".", "..", "../evil", "a/b", "a\\\\b", "a b", " leading", "trailing ", "a\0b", "__doctor__", "x".repeat(241)];
        for (const badId of badIds) {
          assert.equal(store.saveForkLineage(badId, { parentId: "parent", boundary: 1, grants: [] }), false, `childId ${JSON.stringify(badId)}`);
          assert.equal(store.saveForkLineage("freshChild", { parentId: badId, boundary: 1, grants: [] }), false, `parentId ${JSON.stringify(badId)}`);
          assert.equal(store.saveForkLineage("freshChild", {
            parentId: "parent",
            boundary: 2,
            grants: [{ ...grantFor(g1, badId, 1) }],
          }), false, `ownerId ${JSON.stringify(badId)}`);
          assert.equal(store.getForkLineage(badId), undefined);
          assert.equal(store.getInheritedBlob(badId, "ingress:g1"), undefined);
        }

        const validGrant = grantFor(g1, "grand", 1);
        const badBoundaries = [-1, 1.5, NaN, Infinity, "3"];
        for (const boundary of badBoundaries) {
          assert.equal(store.saveForkLineage("badB", { parentId: "parent", boundary, grants: [] }), false);
        }
        for (const step of [-1, 1.5, NaN, 5, 6]) {
          assert.equal(store.saveForkLineage("badStep", {
            parentId: "parent",
            boundary: 5,
            grants: [{ ...validGrant, step }],
          }), false, `step ${String(step)}`);
        }

        for (const badRef of ["g1", "raw:g1", "fold:index", "fold:abc:catalog", "ingress:bad id", "other:x"]) {
          assert.equal(store.saveForkLineage("badRefChild", {
            parentId: "parent",
            boundary: 5,
            grants: [{ ...validGrant, refId: badRef }],
          }), false, `refId ${badRef}`);
        }
        assert.equal(store.saveForkLineage("dupRef", {
          parentId: "parent",
          boundary: 5,
          grants: [grantFor(g1, "grand", 1), { ...grantFor(g1, "grand", 1), step: 2 }],
        }), false, "duplicate refId makes an inherited ref ambiguous");
        assert.equal(store.saveForkLineage("selfOwner", {
          parentId: "parent",
          boundary: 5,
          grants: [{ ...validGrant, ownerId: "selfOwner" }],
        }), false, "grant owner cannot be the child itself");
      } finally {
        store.close();
      }
    });
  });

  test(`${backend.name}: rejects stored pass-through step tampering even when still inside boundary`, async (t) => {
    await withTempDir(t, async (dir) => {
      const store = await backend.open(dir, 1_000_000);
      try {
        const gBlob = saveBlob(store, "gp", "ingress:pass_step", "PASS THROUGH BODY");
        assert.equal(store.saveForkLineage("mid", {
          parentId: "gp",
          boundary: 5,
          grants: [grantFor(gBlob, "gp", 2)],
        }), true);
        assert.equal(store.saveForkLineage("leaf", {
          parentId: "mid",
          boundary: 8,
          grants: [grantFor(gBlob, "gp", 2)],
        }), true);
        assert.ok(store.getInheritedBlob("leaf", gBlob.refId));

        const movedGrants = [{ ...grantFor(gBlob, "gp", 2), step: 3 }]; // 3 < 8, but != mid's grant step 2
        if (backend.name === "sqlite") {
          const raw = new DatabaseSync(store.dbPath);
          try {
            raw.exec("PRAGMA busy_timeout = 5000");
            raw.prepare("UPDATE session_fork_lineage SET grants_json = ? WHERE child_id = ?")
              .run(JSON.stringify(movedGrants), "leaf");
          } finally {
            raw.close();
          }
        } else {
          const file = path.join(dir, "spine-v3-fallback.json");
          const json = JSON.parse(fs.readFileSync(file, "utf8"));
          json.forkLineages.leaf.grants = movedGrants;
          fs.writeFileSync(file, JSON.stringify(json), "utf8");
        }
        assert.equal(store.getForkLineage("leaf"), undefined);
        assert.equal(store.getInheritedBlob("leaf", gBlob.refId), undefined);
      } finally {
        store.close();
      }
    });
  });

  test(`${backend.name}: fails closed when a stored parent or ancestor owner is later aliased away`, async (t) => {
    await withTempDir(t, async (dir) => {
      const store = await backend.open(dir, 1_000_000);
      try {
        const directBlob = saveBlob(store, "origParent", "ingress:alias_direct", "DIRECT OWNER BODY");
        assert.equal(store.saveForkLineage("directChild", {
          parentId: "origParent",
          boundary: 4,
          grants: [grantFor(directBlob, "origParent", 1)],
        }), true);
        assert.ok(store.getInheritedBlob("directChild", directBlob.refId));

        const gpBlob = saveBlob(store, "origGp", "ingress:alias_anc", "ANCESTOR OWNER BODY");
        assert.equal(store.saveForkLineage("midParent", {
          parentId: "origGp",
          boundary: 4,
          grants: [grantFor(gpBlob, "origGp", 2)],
        }), true);
        assert.equal(store.saveForkLineage("leafChild", {
          parentId: "midParent",
          boundary: 6,
          grants: [grantFor(gpBlob, "origGp", 2)],
        }), true);
        assert.ok(store.getInheritedBlob("leafChild", gpBlob.refId));

        // Later alias bindings move the underlying blobs and redirect canonical resolution.
        store.bindSessionAlias("origParent", "redirectedParent");
        store.bindSessionAlias("origGp", "redirectedGp");
        assert.equal(store.resolveCanonicalSessionId("origParent"), "redirectedParent");
        assert.equal(store.resolveCanonicalSessionId("origGp"), "redirectedGp");
        assert.ok(store.getScopedBlob(directBlob.refId, "redirectedParent", false), "blob itself moved via alias");
        assert.ok(store.getScopedBlob(gpBlob.refId, "redirectedGp", false), "ancestor blob itself moved via alias");

        assert.equal(store.getForkLineage("directChild"), undefined);
        assert.equal(store.getInheritedBlob("directChild", directBlob.refId), undefined);
        assert.equal(store.getForkLineage("leafChild"), undefined);
        assert.equal(store.getInheritedBlob("leafChild", gpBlob.refId), undefined);
        assert.equal(store.getInheritedBlob("midParent", gpBlob.refId), undefined);
      } finally {
        store.close();
      }
    });
  });

  test(`${backend.name}: enforces exact body/metaSha digests and never falls back after eviction or ref reuse`, async (t) => {
    await withTempDir(t, async (dir) => {
      const store = await backend.open(dir, 60_000);
      try {
        const blob = saveBlob(store, "owner", "ingress:rotate_me", "R".repeat(20_000) + "\nMIDDLE_MARKER");
        const wrongMetaSha = sha256(JSON.stringify({ ...JSON.parse(blob.metaJson), extra: 1 }));
        assert.notEqual(wrongMetaSha, sha256(blob.metaJson));
        assert.equal(store.saveForkLineage("badMetaChild", {
          parentId: "owner",
          boundary: 4,
          grants: [{ ...grantFor(blob, "owner", 2), metaSha256: wrongMetaSha }],
        }), false, "metaSha256 is sha256 of exact metaJson string");
        assert.equal(store.getForkLineage("badMetaChild"), undefined);

        const goodGrant = grantFor(blob, "owner", 2);
        assert.equal(store.saveForkLineage("evictChild", {
          parentId: "owner",
          boundary: 4,
          grants: [goodGrant],
        }), true);
        assert.ok(store.getInheritedBlob("evictChild", blob.refId));

        // Uncut idle owner blobs are reclaimable by global rotation.
        const evicted = store.evictToBudget(1);
        assert.equal(evicted.ok, true);
        assert.equal(store.getScopedBlob(blob.refId, "owner", false), undefined);
        assert.equal(store.getInheritedBlob("evictChild", blob.refId), undefined, "evicted inherited blob never falls back");
        assert.ok(store.getForkLineage("evictChild"), "lineage snapshot itself is immutable and still readable");

        // UNIQUE(conversation_id, ref_id) is free again after deletion, but old grant digest still blocks new body.
        const replacement = saveBlob(store, "owner", blob.refId, "REPLACEMENT AFTER ROTATION");
        assert.notEqual(replacement.sha256, goodGrant.sha256);
        assert.equal(store.getInheritedBlob("evictChild", blob.refId), undefined);
        assert.equal(store.getScopedBlob(blob.refId, "owner", false).rawText, replacement.rawText);

        // Direct meta_json tampering changes metaSha256 even if sha256 columns are unchanged.
        const tamperBlob = saveBlob(store, "owner", "ingress:tamper_meta", "TAMPER BASE");
        assert.equal(store.saveForkLineage("tamperChild", {
          parentId: "owner",
          boundary: 3,
          grants: [grantFor(tamperBlob, "owner", 1)],
        }), true);
        if (backend.name === "sqlite") {
          const raw = new DatabaseSync(store.dbPath);
          try {
            raw.exec("PRAGMA busy_timeout = 5000");
            raw.prepare("UPDATE shadow_blobs SET meta_json = ? WHERE conversation_id = ? AND ref_id = ?")
              .run('{"sid":"owner","tampered":true}', "owner", tamperBlob.refId);
          } finally {
            raw.close();
          }
        } else {
          const file = path.join(dir, "spine-v3-fallback.json");
          const json = JSON.parse(fs.readFileSync(file, "utf8"));
          const key = Object.keys(json.blobs).find(k => k.endsWith("\0" + tamperBlob.refId) && json.blobs[k].conversationId === "owner");
          json.blobs[key].metaJson = '{"sid":"owner","tampered":true}';
          fs.writeFileSync(file, JSON.stringify(json), "utf8");
        }
        assert.equal(store.getInheritedBlob("tamperChild", tamperBlob.refId), undefined);

        // Body verification is delegated to getScopedBlob/matchesArchiveRecord; prove it still catches body edits.
        const rawBodyBlob = saveBlob(store, "owner", "ingress:body_only_tamper", "A".repeat(64));
        assert.equal(store.saveForkLineage("bodyTamperChild", {
          parentId: "owner",
          boundary: 3,
          grants: [grantFor(rawBodyBlob, "owner", 1)],
        }), true);
        assert.ok(store.getInheritedBlob("bodyTamperChild", rawBodyBlob.refId));
        if (backend.name === "sqlite") {
          const raw = new DatabaseSync(store.dbPath);
          try {
            raw.exec("DROP TRIGGER shadow_blobs_no_update_immortal");
            raw.prepare("UPDATE shadow_blobs SET raw_text = ? WHERE conversation_id = ? AND ref_id = ?")
              .run("B".repeat(64), "owner", rawBodyBlob.refId);
          } finally {
            raw.close();
          }
        } else {
          const file = path.join(dir, "spine-v3-fallback.json");
          const json = JSON.parse(fs.readFileSync(file, "utf8"));
          const key = Object.keys(json.blobs).find(k => k.endsWith("\0" + rawBodyBlob.refId) && json.blobs[k].conversationId === "owner");
          json.blobs[key].rawText = "B".repeat(64);
          fs.writeFileSync(file, JSON.stringify(json), "utf8");
        }
        assert.equal(store.getScopedBlob(rawBodyBlob.refId, "owner", false), undefined);
        assert.equal(store.getInheritedBlob("bodyTamperChild", rawBodyBlob.refId), undefined);

        // Tampered or corrupt lineage payloads fail closed.
        if (backend.name === "sqlite") {
          const raw = new DatabaseSync(store.dbPath);
          try {
            raw.prepare("UPDATE session_fork_lineage SET grants_json = ? WHERE child_id = ?").run("{broken", "tamperChild");
          } finally {
            raw.close();
          }
        } else {
          const file = path.join(dir, "spine-v3-fallback.json");
          const json = JSON.parse(fs.readFileSync(file, "utf8"));
          json.forkLineages.tamperChild.boundary = 0; // grant.step (1) is now outside the boundary
          fs.writeFileSync(file, JSON.stringify(json), "utf8");
        }
        assert.equal(store.getForkLineage("tamperChild"), undefined);
        assert.equal(store.getInheritedBlob("tamperChild", tamperBlob.refId), undefined);
      } finally {
        store.close();
      }
    });
  });
}

test("sqlite: v322 database gains fork table without version bump or data loss", async (t) => {
  await withTempDir(t, async (dir) => {
    let store = await openSpineStore(dir, 1_000_000);
    const parentBlob = saveBlob(store, "v322Parent", "ingress:v322", "V322 BODY");
    assert.equal(store.saveForkLineage("v322Child", {
      parentId: "v322Parent",
      boundary: 2,
      grants: [grantFor(parentBlob, "v322Parent", 0)],
    }), true);
    store.close();

    const raw = new DatabaseSync(path.join(dir, "spine.db"));
    try {
      assert.equal(Number(raw.prepare("PRAGMA user_version").get().user_version), 322);
      raw.exec("DROP TABLE session_fork_lineage");
    } finally {
      raw.close();
    }

    store = await openSpineStore(dir, 1_000_000);
    try {
      assert.equal(store.getScopedBlob("ingress:v322", "v322Parent", false).rawText, "V322 BODY");
      assert.equal(store.getForkLineage("v322Child"), undefined);
      assert.equal(store.saveForkLineage("v322Child", {
        parentId: "v322Parent",
        boundary: 2,
        grants: [grantFor(parentBlob, "v322Parent", 0)],
      }), true);
      assert.equal(store.getInheritedBlob("v322Child", "ingress:v322").rawText, "V322 BODY");
    } finally {
      store.close();
    }

    const verify = new DatabaseSync(path.join(dir, "spine.db"));
    try {
      assert.equal(Number(verify.prepare("PRAGMA user_version").get().user_version), 322);
    } finally {
      verify.close();
    }
  });
});

test("json: lineage save refuses to overwrite a corrupt state file with empty defaults", async (t) => {
  await withTempDir(t, async (dir) => {
    const store = await jsonModule.openSpineStore(dir, 1_000_000);
    assert.equal(store.backend, "fs-jsonl-fallback");
    saveBlob(store, "owner", "ingress:keep", "KEEP ME");
    const file = path.join(dir, "spine-v3-fallback.json");
    fs.writeFileSync(file, "{not-valid-json", "utf8");
    assert.equal(store.saveForkLineage("child", { parentId: "owner", boundary: 1, grants: [] }), false);
    assert.equal(fs.readFileSync(file, "utf8"), "{not-valid-json");
  });
});
