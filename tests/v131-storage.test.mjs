import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { shadowFileBody } from "../src/upstream/shadow.js";
import {
  applyGeminiLocalCuts, createSqliteSpineStoreWithDriver, executeUpstreamContextTool, loadSettings, openSpineStore,
} from "../dist/agy-live-compact.mjs";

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

test("SQLite backfills pre-FTS and partially indexed archives once and retries failed upgrades", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fts-upgrade-"));
  const file = path.join(dir, "spine.db");
  const settings = loadSettings({ SPINE_SHADOW_DIR: dir });
  const conversationId = "upgrade";
  let db;
  const open = (fts, fail = false) => {
    db = new DatabaseSync(file);
    if (fail) {
      const exec = db.exec.bind(db);
      db.exec = sql => {
        if (sql.includes("shadow_fts_trigram") && sql.includes("'rebuild'")) throw Error("interrupted backfill");
        return exec(sql);
      };
    }
    return createSqliteSpineStoreWithDriver(dir, file, db, fts);
  };
  let store = open(false);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  const write = name => assert.ok(store.saveBlob({
    conversationId, refId: "ingress:" + name, kind: "ingress", toolName: "read_file", rawText: "ABC " + name,
  }).ok);
  const find = async () => {
    const result = await executeUpstreamContextTool("find", { conversationId, queries: ["ABC"] }, store, settings);
    assert.deepEqual(JSON.parse(result.text).archiveMatches.map(hit => hit.refId).sort(), ["ingress:newer", "ingress:older"]);
  };
  write("older");
  store.close();
  store = open(true, true);
  assert.equal(store.backend, "node:sqlite+instr");
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name LIKE 'shadow_fts_%'").get(), undefined);
  store.close();
  store = open(true);
  assert.equal(store.backend, "node:sqlite+dual-fts5");
  write("newer");
  await find();

  // Reproduce an old v322 installation that created both external tables
  // but indexed only subsequent inserts. Its base rows are still intact.
  db.exec("DROP TABLE shadow_fts_migrations");
  for (const table of ["shadow_fts_stem", "shadow_fts_trigram"]) {
    db.exec(`INSERT INTO ${table}(${table}, rowid, raw_text)
      SELECT 'delete', rowid, raw_text FROM shadow_blobs WHERE ref_id = 'ingress:older'`);
  }
  store.close();
  store = open(true);
  await find();
  for (const table of ["shadow_fts_stem", "shadow_fts_trigram"]) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table} MATCH 'ABC'`).get().n, 2);
  }
  store.close();
  store = open(true, true);
  assert.equal(store.backend, "node:sqlite+dual-fts5");
  await find();
});

for (const backend of ["json", "sqlite"]) {
  test(`${backend}: find budgets only literal body hits and read reuses their source columns`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-literal-match-"));
    const hooks = backend === "json" ? disableSqlite() : undefined;
    const settings = loadSettings({ SPINE_SHADOW_DIR: dir });
    const conversationId = "header-only-7931";
    const store = await openSpineStore(dir);
    try {
      const cut = (id, body) => ({
        conversationId, refId: "cut:" + id, kind: "cut", toolName: "shell", rawText: shadowFileBody(conversationId, body),
      });
      const rows = [
        cut("one", "ax running abc def\n" + "İ".repeat(500) + "longmatch"),
        cut("two", "xxaxzx\n  space  \n" + "needle\n".repeat(21)),
        cut("quoted", "# spine-session quoted-at-start\r\n# spine-session " + "q".repeat(550) + "quoted-at-end"),
        { conversationId, refId: "ingress:example", kind: "ingress", toolName: "read_file",
          rawText: "# spine-session quoted-inline" },
        ...Array.from({ length: 42 }, (_, i) => cut("noise" + i, "plain")),
        { conversationId, refId: "ingress:tool_id", kind: "ingress", toolName: "read_file", rawText: "space" },
        { ...cut("outside", "longmatch"), conversationId: "other" },
      ];
      assert.ok(store.saveBlobsAtomic(rows).ok);
      const call = async (action, args) => {
        const result = await executeUpstreamContextTool(action, { conversationId, ...args }, store, settings);
        assert.ok(!result.isError, result.text);
        return JSON.parse(result.text);
      };
      const find = (...queries) => call("find", { queries });
      assert.equal((await find(conversationId, "runs", "abc-def", " tool_id ")).archiveMatches, undefined);
      assert.equal((await find("tool_id")).archiveMatches[0].refId, "ingress:tool_id");
      assert.equal((await find("cut:one")).archiveMatches[0].snippet.startsWith("ax running"), true);
      assert.equal((await find("  space  ")).archiveMatches.length, 1);
      for (const [query, expected, line] of [
        ["quoted-at-start", "cut:quoted", 1], ["quoted-at-end", "cut:quoted", 2], ["quoted-inline", "ingress:example", 1],
      ]) {
        const hits = (await find(query)).archiveMatches;
        assert.equal(hits.length, 1);
        const [hit] = hits;
        assert.equal(hit.refId, expected);
        assert.equal(hit.line, line);
        assert.ok(hit.snippet.includes(query));
        assert.ok(!hit.snippet.includes("\0"));
        const read = await call("read", { target: expected, offset: line, column: hit.column, limit: 1 });
        assert.ok(read.lines[0].text.includes(query));
      }
      assert.deepEqual((await find("ax")).archiveMatches.map(hit => hit.refId).sort(), ["cut:one", "cut:two"]);
      const { archiveMatches } = await find(conversationId, "longmatch");
      assert.equal(archiveMatches.length, 1);
      const [hit] = archiveMatches;
      assert.equal(hit.line, 2);
      assert.equal(hit.column, 428);
      assert.ok(hit.snippet.includes("longmatch"));
      const page = await call("read", { target: hit.refId, offset: hit.line, column: hit.column });
      assert.ok(page.lines[0].text.includes("longmatch"));
      const many = await find("needle");
      assert.equal(many.archiveMatches.length, 20);
      assert.equal(many.truncated, true);
      assert.match(many.hint, /narrow queries/);
      if (backend === "sqlite" && store.backend.includes("dual-fts5")) {
        assert.ok((await find("running")).archiveMatches[0].rrfScore > 0.02);
      }
      const mismatched = JSON.stringify({ target: "ingress:wrong" });
      if (backend === "sqlite") {
        const db = new DatabaseSync(store.dbPath);
        try {
          db.prepare("UPDATE shadow_blobs SET meta_json = ? WHERE ref_id = ?").run(mismatched, "ingress:example");
        } finally {
          db.close();
        }
      } else {
        const state = JSON.parse(fs.readFileSync(store.dbPath, "utf8"));
        state.blobs[conversationId + "\0ingress:example"].metaJson = mismatched;
        fs.writeFileSync(store.dbPath, JSON.stringify(state));
      }
      assert.deepEqual(store.findMatches(["quoted-inline", "example"], conversationId), []);
    } finally {
      store.close();
      hooks?.deregister();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    }
  });

  test(`${backend}: an unbound correction blocks another atomic fold commit`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pending-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
    if (backend === "json") {
      const hooks = disableSqlite();
      t.after(() => hooks.deregister());
    }
    const store = await openSpineStore(dir);
    const other = await openSpineStore(dir);
    try {
      const session = store.getSessionState("test");
      const pending = {
        foldId: "pending", conversationId: "test", stageTitle: "correction:x000002", summary: "", directoryXml: "",
        userSectionsJson: "[]", plansJson: "[]", bound: false, createdAt: Date.now(),
      };
      const blob = { refId: "fold:later", conversationId: "test", kind: "fold", toolName: "fold", rawText: "later" };
      const commit = () => other.commitFold(session, session.penroStateJson, [blob], { ...pending, foldId: "later" });
      store.commitFold(session, session.penroStateJson, [], pending);
      assert.throws(commit, /Session busy/);
      assert.equal(store.getScopedBlob(blob.refId, "test", false), undefined);
      store.markStageFoldBound("pending");
      commit();
      assert.deepEqual(store.listUnboundStageFolds("test").map(row => row.foldId), ["later"]);
    } finally {
      other.close();
      store.close();
    }
  });

  test(`${backend}: Bridge sequences and Hook steps with the same number remain separate raw rows`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-raw-positions-"));
    const hooks = backend === "json" ? disableSqlite() : undefined;
    const store = await openSpineStore(dir);
    try {
      const callId = "call_x|Item";
      const base = "raw:" + callId;
      const row = { conversationId: "positions", toolName: "read_file", kind: "cut" };
      const meta = { rawToolResult: true, source: "bridge", resultSeq: 5, resultFrom: 4, resultOrdinal: 1 };
      const bridge = { ...row, refId: base + "#B5", rawText: "bridge", meta };
      const hook = { ...row, refId: base + "#S5", rawText: "hook", meta: { rawToolResult: true, stepIdx: 5 } };
      assert.ok(store.saveBlobsAtomic([hook, bridge]).ok);
      assert.deepEqual(store.listRawToolResults(row.conversationId, callId).map(r => r.rawText), ["bridge", "hook"]);
      assert.equal(store.readSlice({ conversationId: row.conversationId, ref: bridge.refId }).found, false);
      assert.equal(store.findMatches([bridge.refId], row.conversationId).some(hit => hit.rrfScore === 2), false);
      for (const suffix of ["#B0", "#B05", "#B-5", "#B9007199254740992", "#B5#S4", "#B6"]) {
        assert.equal(store.saveBlob({ ...bridge, refId: base + suffix }).reason, "invalid-raw-step");
      }
      for (const invalid of [
        { resultSeq: 4 }, { stepIdx: 5 }, { source: "hook" }, { rawToolResult: false },
        { resultOrdinal: -1 }, { resultOrdinal: 1.5 }, { resultFrom: -4 }, { resultFrom: undefined },
      ]) {
        assert.equal(store.saveBlob({ ...bridge, meta: { ...meta, ...invalid } }).reason, "invalid-raw-step");
      }
      assert.equal(store.saveBlob({ ...bridge, kind: "ingress" }).reason, "invalid-raw-step");
    } finally {
      store.close();
      hooks?.deregister();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    }
  });

  test(`${backend}: immutable retries preserve quota and cannot evict another row in the same batch`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-raw-retry-"));
    const hooks = backend === "json" ? disableSqlite() : undefined;
    let store = await openSpineStore(dir, 1000);
    try {
      assert.equal(store.backend === "fs-jsonl-fallback", backend === "json");
      const row = {
        conversationId: "old", refId: "raw:x", kind: "cut", toolName: "read_file",
        rawText: "a".repeat(450), meta: { rawToolResult: true, stepIdx: 2 },
      };
      const retry = { ...row, meta: { ...row.meta, extra: "b".repeat(1100) } };
      const first = store.saveBlob(row);
      assert.ok(first.ok, first.reason);
      const original = store.getScopedBlob(row.refId, row.conversationId, false);
      assert.deepEqual(store.saveBlob(retry), first);
      assert.equal(store.saveBlob({ ...retry, refId: "raw:new" }).reason, "blob-exceeds-shadow-max-bytes");
      assert.equal(store.saveBlob({ ...retry, rawText: "different" }).reason, "archive-ref-conflict");
      const second = { ...row, conversationId: "new" };
      assert.equal(store.saveBlobsAtomic([retry, second]).ok, false);
      assert.equal(store.getScopedBlob(second.refId, second.conversationId, false), undefined);
      assert.deepEqual(store.getScopedBlob(row.refId, row.conversationId, false), original);
      store.close();
      store = await openSpineStore(dir, 300);
      assert.deepEqual(store.saveBlob(retry), first);
      assert.deepEqual(store.getScopedBlob(row.refId, row.conversationId, false), original);
    } finally {
      store.close();
      hooks?.deregister();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    }
  });

  test(`${backend}: capture before cuts, enforce the quota and keep cited originals through rotation`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-early-raw-"));
    const hooks = backend === "json" ? disableSqlite() : undefined;
    const settings = loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_INGRESS_OFFLOAD: "0", SPINE_STAGE_FOLD: "0" });
    const id = "capture";
    const task = { role: "user", parts: [{ text: "check" }] };
    const result = (name, text) => [
      { role: "model", parts: [{ functionCall: { id: name, name: "read_file", args: { Path: name } } }] },
      { role: "user", parts: [{ functionResponse: { id: name, name: "read_file", response: { output: text } } }] },
    ];
    const send = (contents, changes = {}) => applyGeminiLocalCuts(
      { session_id: id, contents }, { ...settings, ...changes }, store);
    const read = target => executeUpstreamContextTool("read", { conversationId: id, target }, store, settings);
    let store = await openSpineStore(dir, 100_000);
    try {
      assert.equal(store.backend === "fs-jsonl-fallback", backend === "json");
      const text = "first\r\nsecond\r\n";
      const history = [task, ...result("early", text)];
      const first = send(history);
      assert.equal(first.newCuts, 0);
      assert.deepEqual(first.payload.contents, history);
      assert.equal(store.getScopedBlob("raw:early", id, false).rawText, text);
      const used = store.getStats(settings).totalBytesUsed;
      assert.ok(used > 0);
      assert.equal(store.getStats(settings).byKind.cut.count, 0);
      send(history);
      assert.equal(store.getStats(settings).totalBytesUsed, used);
      store.close();
      store = await openSpineStore(dir, 100_000);
      assert.equal(JSON.parse((await read("early#L2")).text).lines[0].text, "second\r");
      for (const flags of [{ frozen: true }, { enabled: false }, { localCut: false }]) {
        send([task, ...result("blocked", text)], flags);
        assert.equal(store.getScopedBlob("raw:blocked", id, false), undefined);
      }
      send([task, ...result("early", "new content")]);
      assert.equal((await read("early")).isError, true);
      assert.equal(store.getScopedBlob("raw:early", id, false).rawText, text);
      send([task, ...result("huge", "x".repeat(110000)), ...result("valid", "ok"),
        ...result("lost", "head\n[... tool result middle pruned ...]\ntail")], { midTurnCut: false });
      assert.equal(store.getScopedBlob("raw:huge", id, false), undefined);
      assert.equal(store.getScopedBlob("raw:lost", id, false), undefined);
      assert.equal(store.getScopedBlob("raw:valid", id, false).rawText, "ok");
      assert.ok(store.getStats(settings).totalBytesUsed <= 100_000);
      const previous = [task, ...[1, 2, 3, 4].flatMap(n => result("item_" + n, "line\n".repeat(1300)))];
      send(previous);
      assert.ok(store.getScopedBlob("raw:item_1", id, false));
      const cut = send([...previous, { role: "model", parts: [{ text: "done" }] }, task],
        { engineMode: "local", billingMode: "metered", minTokens: 1000, chunkMinTokens: 600 });
      assert.ok(cut.newCuts > 0, cut.skipReason);
      store.releaseGatewayLease(id, store.getSessionState(id).gatewayActiveUntil);
      const before = store.getStats(settings).totalBytesUsed;
      assert.equal(store.evictToBudget(before - used).ok, true);
      assert.equal(store.getScopedBlob("raw:early", id, false), undefined);
      assert.equal(store.evictToBudget(0).ok, false);
      assert.ok(store.getScopedBlob("raw:item_1", id, false));
      assert.equal(JSON.parse((await read("item_1#L1")).text).lines[0].text, "line");
    } finally {
      store.close();
      hooks?.deregister();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    }
  });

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
