import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildHost } from "../scripts/build.mjs";

const root = path.resolve(import.meta.dirname, "..");
const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");

// Bundle current TypeScript sources in memory and use the same pager binding as
// scripts/build.mjs, without reading or writing dist.
const compiled = await buildHost({
  absWorkingDir: root,
  stdin: {
    contents: [
      'export * from "./src/host/fold-vault.ts";',
      'export { openSpineStore } from "./src/storage/shadow-db.ts";',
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
});

const app = await import(
  "data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].contents).toString("base64")
);

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fork-vault-"));
  const store = await app.openSpineStore(dir);
  const token = randomUUID().replace(/-/g, "").slice(0, 10);
  const parent = `parent_${token}`;
  const child = `child_${token}`;
  const grandchild = `grandchild_${token}`;
  t.after(() => {
    try { store.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return { store, parent, child, grandchild };
}

function saveArchive(store, ownerId, refId, kind, rawText, meta = {}) {
  const saved = store.saveBlob({
    refId,
    conversationId: ownerId,
    kind,
    toolName: kind === "ingress" ? "read_file" : "live_compact_context:fold",
    rawText,
    meta,
  });
  assert.equal(saved.ok, true, saved.reason);
  const blob = store.getScopedBlob(refId, ownerId, false);
  assert.ok(blob);
  return blob;
}

function grantOf(blob, step) {
  return {
    ownerId: blob.conversationId,
    refId: blob.refId,
    sha256: blob.sha256,
    metaSha256: sha256(blob.metaJson),
    step,
  };
}

function setSurface(store, conversationId, messagesOrGroups) {
  const groups = Array.isArray(messagesOrGroups) && messagesOrGroups[0]?.messages
    ? messagesOrGroups
    : [{ id: "r000001", kind: "work", title: "work", messages: messagesOrGroups }];
  store.upsertSessionState({
    ...store.getSessionState(conversationId),
    surfaceGroupsJson: JSON.stringify(groups),
  });
}

function readVault(store, conversationId, target, extra = {}) {
  return app.runWithFoldVaultScope({ store, conversationId }, () =>
    app.readArchive({ id: conversationId }, { target, ...extra })
  ).value;
}

test("explicit inherited ingress reads only exact grants and never falls back across scopes", async t => {
  const { store, parent, child } = await fixture(t);
  const rawText = "header\nPRE_BOUNDARY_EXACT_LINE\nfooter";
  const preview = "body\n[shadow:ingress:call_pre]\n[Live Compact ingress preview: 3 lines]";
  const preBlob = saveArchive(store, parent, "ingress:call_pre", "ingress", rawText, {
    stepIdx: 1,
    preview,
    previewSha256: sha256(preview),
  });
  saveArchive(store, parent, "ingress:call_post", "ingress", "POST_FORK_SECRET", { stepIdx: 20 });

  assert.equal(store.saveForkLineage(child, {
    parentId: parent,
    boundary: 10,
    grants: [grantOf(preBlob, 1)],
  }), true);

  const page = readVault(store, child, "ingress:call_pre", { query: "PRE_BOUNDARY" });
  assert.deepEqual(page.lines.map(row => row.text), ["PRE_BOUNDARY_EXACT_LINE"]);
  assert.equal(page.target, "ingress:call_pre");

  // Bare ID with a single matching visible preview resolves to the parent raw body.
  setSurface(store, child, [{ role: "tool", toolCallId: "call_pre", text: preview }]);
  assert.equal(readVault(store, child, "call_pre").lines.map(row => row.text).join("\n"), rawText);

  // Bare ID with no visible group and no local collision can use its unique verified grant.
  setSurface(store, child, []);
  assert.equal(readVault(store, child, "call_pre").lines.map(row => row.text).join("\n"), rawText);

  for (const target of ["ingress:call_post", "call_post"]) {
    assert.throws(() => readVault(store, child, target), /Unknown or unavailable session archive/);
  }
  assert.equal(readVault(store, parent, "ingress:call_pre").lines.length > 0, true);
  assert.throws(() => readVault(store, child + "_stranger", "ingress:call_pre"), /Unknown or unavailable session archive/);

  // A child-local tool result quoting a post-boundary preview cannot unlock its raw body.
  const postPreview = "x\n[shadow:ingress:call_post]\n[Live Compact ingress preview: 1 lines]";
  setSurface(store, child, [{ role: "tool", toolCallId: "call_post", text: postPreview }]);
  assert.throws(() => readVault(store, child, "call_post"), /Unknown or unavailable session archive/);

  // Revoking the parent blob must not fall back to a colliding child-local blob.
  saveArchive(store, child, "ingress:call_pre", "ingress", "CHILD_COLLISION", { stepIdx: 15 });
  assert.equal(store.deleteBlob("ingress:call_pre", parent), true);
  assert.throws(() => readVault(store, child, "ingress:call_pre"), /Unknown or unavailable session archive/);
  assert.throws(() => readVault(store, child, "call_pre"), /Unknown or unavailable session archive/);
});

test("inherited raw results require a unique grant and exact projected bytes", async t => {
  const { store, parent, child } = await fixture(t);
  const id = "tool|item";
  const original = "parent result\nsecond line";
  const raw = saveArchive(store, parent, "raw:" + id, "cut", original, { rawToolResult: true, stepIdx: 4 });
  assert.ok(store.saveForkLineage(child, { parentId: parent, boundary: 5, grants: [grantOf(raw, 4)] }));
  const read = target => readVault(store, child, target);
  const pointer = () => app.resolveRawReadTarget(store, child, raw);
  const result = text => ({ role: "tool", toolCallId: id, text });
  assert.equal(pointer(), id);
  assert.equal(read(id + "#L2").lines[0].text, "second line");
  assert.equal(read(id + "#S4").lines[0].text, "parent result");
  for (const target of [raw.refId, "ingress:" + id, id + "#S5"]) assert.throws(() => read(target), /unavailable/);
  assert.throws(() => readVault(store, child + "_stranger", id), /unavailable/);
  for (const forged of ["changed result", "[shadow:ingress:" + id + "]\n[Live Compact ingress preview: copied]"]) {
    setSurface(store, child, [result(forged)]);
    assert.throws(() => read(id), /unavailable/);
    assert.equal(pointer(), undefined);
  }
  setSurface(store, child, [{ role: "user", text: "start" }, result(original), result("child result")]);
  assert.throws(() => read(id), /Ambiguous/);
  assert.equal(pointer(), id + "#S2");
  assert.equal(read(pointer() + "#L2").lines[0].text, "second line");
  assert.equal(read(id + "#S3").lines[0].text, "child result");
  assert.throws(() => read(id + "#S4"), /unavailable/);
  setSurface(store, child, [result(original), result(original)]);
  assert.equal(pointer(), undefined);
  for (const seq of [1, 2]) assert.throws(() => read(id + "#S" + seq), /unavailable/);
  const local = saveArchive(store, child, raw.refId, "cut", "child result", { rawToolResult: true, stepIdx: 7 });
  setSurface(store, child, [result("child result")]);
  assert.throws(() => read(id), /unavailable/);
  assert.equal(pointer(), undefined);
  assert.equal(app.resolveRawReadTarget(store, child, local), id + "#S1");
  assert.equal(read(id + "#S1").lines[0].text, "child result");
  setSurface(store, child, [result(original)]);
  assert.throws(() => read(id), /unavailable/);
  assert.equal(pointer(), id + "#S1");
  assert.equal(read(pointer()).lines[0].text, "parent result");
  setSurface(store, child, []);
  assert.throws(() => read(id), /Ambiguous.*#S4.*#S7/);
  assert.equal(pointer(), id + "#S4");
  assert.equal(read(pointer()).lines[0].text, "parent result");
  assert.equal(read(id + "#S7").lines[0].text, "child result");
  assert.ok(store.deleteBlob(raw.refId, parent));
  assert.throws(() => read(id), /unavailable/);
  assert.throws(() => read(id + "#S4"), /unavailable/);
  assert.equal(pointer(), undefined);
});

test("repeated toolCallId uses current projection positions for #S and never substitutes previews", async t => {
  const { store, parent, child } = await fixture(t);
  const parentRaw = "PARENT_DUP_ORIGINAL_A\nPARENT_DUP_ORIGINAL_B";
  const preview = "[shadow:ingress:dup]\n[Live Compact ingress preview: archived]";
  const parentBlob = saveArchive(store, parent, "ingress:dup", "ingress", parentRaw, {
    stepIdx: 1,
    preview,
    previewSha256: sha256(preview),
  });
  assert.equal(store.saveForkLineage(child, {
    parentId: parent,
    boundary: 5,
    grants: [grantOf(parentBlob, 1)],
  }), true);

  const messages = [
    { role: "assistant", text: "two calls" },
    { role: "tool", toolCallId: "dup", text: preview },
    { role: "tool", toolCallId: "other", text: "other result" },
    { role: "user", text: "between" },
    { role: "tool", toolCallId: "dup", text: "CHILD_LOCAL_DUP" },
  ];
  setSurface(store, child, messages);

  assert.throws(() => readVault(store, child, "dup"), /dup#S2.*dup#S5/);
  assert.deepEqual(
    readVault(store, child, "dup#S2").lines.map(row => row.text),
    ["PARENT_DUP_ORIGINAL_A", "PARENT_DUP_ORIGINAL_B"],
  );
  assert.equal(readVault(store, child, "dup#S5").lines[0].text, "CHILD_LOCAL_DUP");
  assert.throws(() => readVault(store, child, "dup#S4"));
  assert.throws(() => readVault(store, child, "dup#S99"));
  assert.throws(() => readVault(store, child, "ingress:dup#S2"));

  // A child-local archive with byte-identical output has the identical preview;
  // neither #S position may guess the parent's original in that collision.
  const dualChild = child + "_dual";
  const dualParentBlob = saveArchive(store, parent, "ingress:dual", "ingress", "PARENT_DUAL_RAW", {
    stepIdx: 1, preview, previewSha256: sha256(preview),
  });
  assert.equal(store.saveForkLineage(dualChild, {
    parentId: parent, boundary: 10, grants: [grantOf(dualParentBlob, 1)],
  }), true);
  saveArchive(store, dualChild, "ingress:dual", "ingress", "CHILD_DUAL_RAW", {
    stepIdx: 20, preview, previewSha256: sha256(preview),
  });
  setSurface(store, dualChild, [
    { role: "tool", toolCallId: "dual", text: preview },
    { role: "tool", toolCallId: "dual", text: preview },
  ]);
  assert.throws(() => readVault(store, dualChild, "dual#S1"), /Ambiguous/);
  assert.throws(() => readVault(store, dualChild, "dual#S2"), /Ambiguous/);
  assert.throws(() => readVault(store, dualChild, "dual"), /Ambiguous/);
  assert.throws(() => readVault(store, dualChild, "ingress:dual"), /Ambiguous/);

  // Once the local archive has its own distinct preview, positions separate again.
  const localOnlyPreview = "[shadow:ingress:dual]\n[Live Compact ingress preview: child distinct]";
  store.deleteBlob("ingress:dual", dualChild);
  saveArchive(store, dualChild, "ingress:dual", "ingress", "CHILD_DUAL_RAW", {
    stepIdx: 20, preview: localOnlyPreview, previewSha256: sha256(localOnlyPreview),
  });
  setSurface(store, dualChild, [
    { role: "tool", toolCallId: "dual", text: preview },
    { role: "tool", toolCallId: "dual", text: localOnlyPreview },
  ]);
  assert.equal(readVault(store, dualChild, "dual#S1").lines[0].text, "PARENT_DUAL_RAW");
  assert.equal(readVault(store, dualChild, "dual#S2").lines[0].text, "CHILD_DUAL_RAW");

  // Legacy preview-only blobs and unbound preview cards must never pass as originals.
  const legacyPreview = "[shadow:ingress:legacy]\n[Live Compact ingress preview: only preview]";
  const legacyBlob = saveArchive(store, parent, "ingress:legacy", "ingress", legacyPreview, {
    preview: legacyPreview,
  });
  const unboundPreviewBlob = saveArchive(store, parent, "ingress:unbound", "ingress",
    "x\n[shadow:ingress:unbound]\n[Live Compact ingress preview: 1 lines]", {});

  const extraChild = child + "_preview";
  assert.equal(store.saveForkLineage(extraChild, {
    parentId: parent,
    boundary: 5,
    grants: [grantOf(legacyBlob, 1), grantOf(unboundPreviewBlob, 2)],
  }), true);
  for (const ref of ["legacy", "unbound"]) {
    assert.throws(() => readVault(store, extraChild, `ingress:${ref}`), /Unknown or unavailable session archive/);
    setSurface(store, extraChild, [{ role: "tool", toolCallId: ref, text: ref === "legacy" ? legacyPreview : "[shadow:ingress:unbound]\n[Live Compact ingress preview: x]" }]);
    assert.throws(() => readVault(store, extraChild, ref), /Unknown or unavailable session archive/);
  }
});

test("inherited fold, catalog and cut honor exact grants while loadArchive stays local", async t => {
  const { store, parent, child, grandchild } = await fixture(t);
  const foldId = randomUUID();
  const foldRef = `fold:${foldId}`;
  const foldRaw = "FULL_FOLD_BODY_LINE\nfold details";
  const foldCatalog = `- Catalog entry → ingress:inside\n- fold:${foldId}:catalog`;
  const foldBlob = saveArchive(store, parent, foldRef, "fold", foldRaw, { catalog: foldCatalog, stageTitle: "Stage" });

  const cutRef = "cut:cut_pre_1";
  const cutBlob = saveArchive(store, parent, cutRef, "cut",
    `# spine-session ${parent}\nCUT_LINE_ONE\nCUT_LINE_TWO`);
  saveArchive(store, parent, "cut:cut_post", "cut", `# spine-session ${parent}\nPOST_CUT_SECRET`);

  const noCatalogFold = saveArchive(store, parent, `fold:${randomUUID()}`, "fold", "body only", {});
  const badHeaderCut = saveArchive(store, parent, "cut:bad_header", "cut",
    "# spine-session wrong_owner\nBAD_HEADER_SECRET");

  const foldGrant = grantOf(foldBlob, 2);
  assert.equal(store.saveForkLineage(child, {
    parentId: parent,
    boundary: 8,
    grants: [foldGrant, grantOf(cutBlob, 3), grantOf(noCatalogFold, 4), grantOf(badHeaderCut, 5)],
  }), true);

  assert.deepEqual(readVault(store, child, foldRef).lines.map(r => r.text), foldRaw.split("\n"));
  assert.equal(readVault(store, child, `${foldRef}:catalog`).lines.map(row => row.text).join("\n"), foldCatalog);
  assert.deepEqual(readVault(store, child, cutRef).lines.map(r => r.text), ["CUT_LINE_ONE", "CUT_LINE_TWO"]);
  assert.throws(() => readVault(store, child, "cut:cut_post"), /Unknown or unavailable session archive/);
  assert.throws(() => readVault(store, child, `${noCatalogFold.refId}:catalog`), /Unknown or unavailable session archive/);
  assert.throws(() => readVault(store, child, "cut:bad_header"), /Unknown or unavailable session archive/);

  // Child fold commits call loadArchive(), which must never open parent originals.
  assert.throws(() => app.runWithFoldVaultScope({ store, conversationId: child }, () =>
    app.loadArchive({ id: child }, foldRef)
  ), /Unknown or unavailable session archive/);
  assert.throws(() => app.runWithFoldVaultScope({ store, conversationId: child }, () =>
    app.loadArchive(child, "ingress:call_pre")
  ), /Unknown or unavailable session archive/);

  // A grandchild must inherit the same prefix step as its direct parent.
  assert.equal(store.saveForkLineage(grandchild, {
    parentId: child,
    boundary: 4,
    grants: [{ ...foldGrant, step: 1 }],
  }), false);
  assert.equal(store.saveForkLineage(grandchild, {
    parentId: child,
    boundary: 4,
    grants: [foldGrant],
  }), true);
  assert.equal(readVault(store, grandchild, foldRef).lines[0].text, "FULL_FOLD_BODY_LINE");
  assert.throws(() => readVault(store, grandchild, cutRef), /Unknown or unavailable session archive/);
});

test("fold:index distinguishes missing or unreadable history from a projected empty list", async t => {
  const { store, child } = await fixture(t);
  const readIndex = () => readVault(store, child, "fold:index");
  assert.throws(readIndex, /Checkpoint index unavailable/);
  for (const surfaceGroupsJson of ["{", "null", "{}"]) {
    store.upsertSessionState({ ...store.getSessionState(child), surfaceGroupsJson });
    assert.throws(readIndex, /Checkpoint index unavailable/);
  }
  store.upsertSessionState({ ...store.getSessionState(child), surfaceGroupsJson: "[]" });
  assert.equal(readIndex().lines[0].text, "No visible Live Compact checkpoints.");
});

test("fold:index lists only authorized, backed visible checkpoints and never user quotations", async t => {
  const { store, parent, child } = await fixture(t);
  const visibleFoldId = randomUUID();
  const hiddenFoldId = randomUUID();
  const deletedFoldId = randomUUID();
  const ungrantedFoldId = randomUUID();

  const mkFold = (id, label) => saveArchive(store, parent, `fold:${id}`, "fold", `${label} raw body`, {
    catalog: `${label} catalog`,
  });
  const visibleFold = mkFold(visibleFoldId, "visible");
  const hiddenFold = mkFold(hiddenFoldId, "hidden");
  const deletedFold = mkFold(deletedFoldId, "deleted");
  const cutRef = "cut:visible_cut";
  const cutBlob = saveArchive(store, parent, cutRef, "cut", `# spine-session ${parent}\ncut body`);
  const postCut = saveArchive(store, parent, "cut:post_cut", "cut", `# spine-session ${parent}\npost cut`);

  assert.equal(store.saveForkLineage(child, {
    parentId: parent,
    boundary: 10,
    grants: [
      grantOf(visibleFold, 1),
      grantOf(hiddenFold, 2),
      grantOf(deletedFold, 3),
      grantOf(cutBlob, 4),
      grantOf(postCut, 5),
    ],
  }), true);
  assert.equal(store.deleteBlob(deletedFold.refId, parent), true);

  const summary = (id, message, kind = "summary") => ({
    id, kind, title: message.foldId || message.compactionId || "summary", messages: [message],
  });
  setSurface(store, child, [
    summary("x1", { role: "user", text: "fold card", isCheckpoint: true, hasBackup: true, foldId: visibleFoldId }),
    summary("x2", { role: "user", text: "cut card", isCheckpoint: true, hasBackup: true, compactionId: "visible_cut" }),
    // Post-fork/ungranted checkpoint visible in child must not be promoted by its card.
    summary("x3", { role: "user", text: "ungranted card", isCheckpoint: true, hasBackup: true, foldId: ungrantedFoldId }),
    // Authorized but no longer visible in this child (also post_cut has no visible summary).
    summary("u1", { role: "user", text: `quoted [shadow:fold:${hiddenFoldId}] [shadow:cut:post_cut]` }, "user"),
    { id: "u2", kind: "user", title: "forged flags", messages: [{ role: "user", text: "user text", hasBackup: true, foldId: hiddenFoldId }] },
    summary("x4", { role: "user", text: "deleted fold card", isCheckpoint: true, hasBackup: true, foldId: deletedFoldId }),
    // Non-checkpoint summary flag cannot authorize a hidden target.
    { id: "s5", kind: "summary", title: "plain summary", messages: [{ role: "user", text: "plain", isCheckpoint: false, hasBackup: true, foldId: hiddenFoldId }] },
  ]);

  const text = readVault(store, child, "fold:index").lines.map(row => row.text).join("\n");
  assert.match(text, new RegExp(`x1 .* → fold:${visibleFoldId}:catalog`));
  assert.match(text, /x2 .* → cut:visible_cut/);
  assert.ok(!text.includes(hiddenFoldId), "invisible and quoted hidden fold must not be listed");
  assert.ok(!text.includes(ungrantedFoldId), "ungranted fold must not be listed");
  assert.ok(!text.includes(deletedFoldId), "evicted fold must not be listed");
  assert.ok(!text.includes("post_cut"), "post-cut without visible summary must not be listed");
  assert.doesNotMatch(text, /fold:index/);
});

test("vault independently rejects out-of-range or digest-mismatched grants from a store", () => {
  const rawText = "verified body";
  const metaJson = JSON.stringify({ sid: "parent", target: "ingress:call" });
  const blob = {
    refId: "ingress:call",
    rootConversationId: "parent",
    conversationId: "parent",
    kind: "ingress",
    toolName: "read_file",
    filePath: "",
    sha256: sha256(rawText),
    byteLen: Buffer.byteLength(rawText),
    tokenEst: 4,
    isError: false,
    metaJson,
    rawText,
    createdAt: 1,
  };
  const baseGrant = { ownerId: "parent", refId: blob.refId, sha256: blob.sha256, metaSha256: sha256(metaJson), step: 1 };

  for (const mutate of [
    lineage => ({ ...lineage, grants: [{ ...baseGrant, step: 10 }] }),
    lineage => ({ ...lineage, grants: [{ ...baseGrant, sha256: "0".repeat(64) }] }),
    lineage => ({ ...lineage, grants: [{ ...baseGrant, ownerId: "other" }] }),
  ]) {
    const lineage = mutate({ parentId: "parent", boundary: 5, grants: [baseGrant] });
    const fakeStore = {
      getForkLineage: () => lineage,
      getInheritedBlob: () => blob,
      getScopedBlob: () => undefined,
      getSessionState: () => ({ surfaceGroupsJson: "[]" }),
      listCuts: () => [],
      resolveCanonicalSessionId: id => id,
    };
    assert.throws(() => app.runWithFoldVaultScope({ store: fakeStore, conversationId: "child" }, () =>
      app.readArchive({ id: "child" }, { target: "ingress:call" })
    ), /Unknown or unavailable session archive/);
  }

  const throwingStore = {
    getForkLineage: () => ({ parentId: "parent", boundary: 5, grants: [baseGrant] }),
    getInheritedBlob: () => { throw Error("corrupt archive"); },
    getScopedBlob: () => undefined,
    getSessionState: () => ({ surfaceGroupsJson: "[]" }),
    listCuts: () => [],
  };
  assert.throws(() => app.runWithFoldVaultScope({ store: throwingStore, conversationId: "child" }, () =>
    app.readArchive({ id: "child" }, { target: "ingress:call" })
  ), /Unknown or unavailable session archive/);

  // Storage rejects a bad metaSha256 (or evicted blob) by returning undefined.
  assert.throws(() => app.runWithFoldVaultScope({
    store: { ...throwingStore, getInheritedBlob: () => undefined },
    conversationId: "child",
  }, () => app.readArchive({ id: "child" }, { target: "ingress:call" })), /Unknown or unavailable session archive/);
});
