import assert from "node:assert/strict";
import test from "node:test";
import { importHost } from "./import-host.mjs";

const { inheritedMatches } = await importHost("fork-search");
const { withSearchRecord, listPluginShadows, readFileSync } = await importHost("shadow-search");

function blob(refId, conversationId, rawText, extra = {}) {
  return {
    refId,
    rootConversationId: conversationId,
    conversationId,
    kind: "ingress",
    toolName: "synthetic_tool",
    filePath: "",
    sha256: "pinned-sha",
    byteLen: Buffer.byteLength(rawText, "utf8"),
    tokenEst: 10,
    isError: false,
    metaJson: "{\"pinned\":true}",
    rawText,
    createdAt: 1,
    ...extra,
  };
}

function grant(ownerId, refId, step = 1) {
  return { ownerId, refId, sha256: "pinned-sha", metaSha256: "pinned-meta", step };
}

function fakeStore({
  lineage, blobs = new Map(), localBlobs = new Map(), missing = new Set(), throwing = new Set(),
} = {}) {
  const calls = { lineage: [], inherited: [], scoped: [], forbidden: [] };
  return {
    calls,
    store: {
      getForkLineage(childId) {
        calls.lineage.push(childId);
        return lineage;
      },
      getInheritedBlob(childId, refId) {
        calls.inherited.push([childId, refId]);
        if (throwing.has(refId)) throw new Error("corrupt or revoked grant");
        if (missing.has(refId)) return undefined;
        return blobs.get(refId);
      },
      getScopedBlob(refId, conversationId, countRecall = true) {
        calls.scoped.push([refId, conversationId, countRecall]);
        return localBlobs.get(refId);
      },
      findMatches() {
        calls.forbidden.push("findMatches");
        throw new Error("full-session search must not be used");
      },
    },
  };
}

test("the shadow search reader exposes only its active record and restores nested scopes", () => {
  const a = blob("ingress:one", "one", "first");
  const b = blob("ingress:two", "two", "second");
  const directory = withSearchRecord(a, a.rawText, dir => {
    assert.deepEqual(listPluginShadows(dir), [{ path: a.refId, sessionKey: a.conversationId, size: a.byteLen }]);
    assert.deepEqual(listPluginShadows("other"), []);
    assert.throws(() => readFileSync(b.refId, "utf8"), /unavailable/);
    assert.throws(() => withSearchRecord(b, b.rawText, inner => {
      assert.equal(listPluginShadows(inner)[0].path, b.refId);
      assert.equal(readFileSync(b.refId, "utf8"), "second");
      assert.throws(() => readFileSync(a.refId, "utf8"), /unavailable/);
      throw Error("cancelled");
    }), /cancelled/);
    assert.equal(readFileSync(a.refId, "utf8"), "first");
    return dir;
  });
  assert.deepEqual(listPluginShadows(directory), []);
  assert.throws(() => readFileSync(a.refId, "utf8"), /unavailable/);
});

test("inheritedMatches merges exact literal hits after local results within cap", () => {
  const parentBlob = blob("raw:shared", "parent", "first line\nNeedle at column\nNEEDLE again");
  const otherBlob = blob("ingress:other", "grandparent", "unrelated\nneedle here");
  const local = [{
    refId: "ingress:local", kind: "ingress", toolName: "local_tool", query: "needle",
    line: 1, rrfScore: 0.5, snippet: "local needle", byteLen: 12, tokenEst: 3,
  }];
  const fx = fakeStore({
    lineage: {
      parentId: "parent", boundary: 10,
      grants: [grant("parent", parentBlob.refId), grant("grandparent", otherBlob.refId), grant("parent", parentBlob.refId)],
    },
    blobs: new Map([[parentBlob.refId, parentBlob], [otherBlob.refId, otherBlob]]),
  });

  const hits = inheritedMatches(fx.store, "child", ["  NeEdLe  ", "needle", "   ", ""], local, 3);
  assert.equal(hits.length, 3);
  assert.equal(hits[0], local[0]);
  assert.deepEqual(hits.slice(1).map(h => [h.refId, h.line, h.query]), [
    ["raw:shared", 2, "needle"],
    ["raw:shared", 3, "needle"],
  ]);
  assert.ok(hits.slice(1).every(h => h.rrfScore > 0));
  assert.deepEqual(fx.calls.scoped, [["raw:shared", "child", false]]);
  assert.deepEqual(fx.calls.inherited, [["child", "raw:shared"]]);
  assert.deepEqual(fx.calls.forbidden, []);
});

test("inherited search preserves literal spaces and maps lowercase expansion to original columns", () => {
  const text = "space\n" + "İ".repeat(500) + "  space  ";
  const item = blob("ingress:f", "parent", text);
  const { store } = fakeStore({
    lineage: { parentId: "parent", boundary: 2, grants: [grant("parent", item.refId)] },
    blobs: new Map([[item.refId, item]]),
  });
  const hits = inheritedMatches(store, "child", ["  SPACE  "], []);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 2);
  assert.equal(hits[0].column, 428);
  assert.ok(hits[0].snippet.endsWith("  space  "));
});

test("local same-ref hits skip the whole inherited archive and cap zero returns empty", () => {
  const inherited = blob("ingress:dup", "parent", "collision needle\nsecond needle");
  const local = [{
    refId: "ingress:dup", kind: "ingress", toolName: "child_tool", query: "needle",
    line: 1, rrfScore: 1, snippet: "child version", byteLen: 10, tokenEst: 2,
  }];
  const fx = fakeStore({
    lineage: { parentId: "parent", boundary: 5, grants: [grant("parent", inherited.refId)] },
    blobs: new Map([[inherited.refId, inherited]]),
  });

  const hits = inheritedMatches(fx.store, "child", ["needle"], local, 20);
  assert.deepEqual(hits.map(h => [h.line, h.snippet]), [[1, "child version"]]);
  assert.deepEqual(inheritedMatches(fx.store, "child", ["needle"], local, 0), []);
  assert.deepEqual(fx.calls.inherited, []);
});

test("a local archive with the same ref skips the parent even when local search had no hit", () => {
  const refId = "ingress:same-name";
  const localBlob = blob(refId, "child", "local body with no matching text");
  const parentBlob = blob(refId, "parent", "needle only in inherited parent");
  const fx = fakeStore({
    lineage: { parentId: "parent", boundary: 5, grants: [grant("parent", refId)] },
    blobs: new Map([[refId, parentBlob]]),
    localBlobs: new Map([[refId, localBlob]]),
  });

  const hits = inheritedMatches(fx.store, "child", ["needle"], []);
  assert.deepEqual(hits, []);
  assert.deepEqual(fx.calls.scoped, [[refId, "child", false]]);
  assert.deepEqual(fx.calls.inherited, []);
});

test("an early nonmatching grant does not consume cap or starve later targets", () => {
  const first = blob("ingress:first", "parent", "nothing relevant");
  const second = blob("ingress:second", "parent", "needle in later target");
  const fx = fakeStore({
    lineage: { parentId: "parent", boundary: 5, grants: [grant("parent", first.refId), grant("parent", second.refId)] },
    blobs: new Map([[first.refId, first], [second.refId, second]]),
  });

  const hits = inheritedMatches(fx.store, "child", ["needle"], [], 1);
  assert.deepEqual(hits.map(h => h.refId), [second.refId]);
  assert.deepEqual(fx.calls.inherited, [["child", first.refId], ["child", second.refId]]);
});

test("parent targets stream one at a time across queries until cap is reached", () => {
  const first = blob("ingress:stream-first", "parent", "second-query needle");
  const second = blob("ingress:stream-second", "parent", "second-query needle too");
  const fx = fakeStore({
    lineage: {
      parentId: "parent", boundary: 5,
      grants: [grant("parent", first.refId), grant("parent", second.refId)],
    },
    blobs: new Map([[first.refId, first], [second.refId, second]]),
  });

  const hits = inheritedMatches(fx.store, "child", ["absent-query", "second-query needle"], [], 1);
  assert.deepEqual(hits.map(h => h.refId), [first.refId]);
  assert.deepEqual(fx.calls.inherited, [["child", first.refId]]);
});

test("missing lineage, missing blobs, wrong owners, and lookup failures do not leak data", () => {
  const noLineage = fakeStore();
  const local = [{ refId: "local", line: 1 }];
  assert.deepEqual(inheritedMatches(noLineage.store, "child", ["secret"], local), local);
  assert.deepEqual(noLineage.calls.inherited, []);

  const good = blob("good", "owner-a", "needle good");
  const wrongOwner = blob("wrong-owner", "other-session", "needle secret");
  const wrongRef = blob("other-ref", "owner-b", "needle secret");
  const fx = fakeStore({
    lineage: {
      parentId: "owner-a", boundary: 4,
      grants: [
        grant("owner-a", good.refId),
        grant("owner-a", wrongOwner.refId),
        grant("owner-b", wrongRef.refId),
        grant("owner-c", "missing", 99),
      ],
    },
    blobs: new Map([[good.refId, good], [wrongOwner.refId, wrongOwner], [wrongRef.refId, wrongRef]]),
    missing: new Set(["missing"]),
    throwing: new Set(["other-ref"]),
  });

  const hits = inheritedMatches(fx.store, "child", ["needle"], []);
  assert.deepEqual(hits.map(h => h.refId), ["good"]);
  assert.deepEqual(fx.calls.forbidden, []);
  assert.deepEqual(fx.calls.inherited.map(([, refId]) => refId),
    ["good", "wrong-owner", "other-ref", "missing"]);
});
