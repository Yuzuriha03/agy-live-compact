import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { openSpineStore } from "../dist/agy-live-compact.mjs";
import {
  PRUNE_MARKER,
  prunedTextContradictsOriginal,
  verifyRawText,
} from "../src/upstream/raw.js";

const bundleUrl = new URL("../dist/agy-live-compact.mjs", import.meta.url).href;
const liveChildren = new Set();

test.after(() => {
  for (const child of liveChildren) {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
  liveChildren.clear();
});

function makeTempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agy-persist-${label}-`));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return dir;
}

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForFile(filePath, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for marker: ${path.basename(filePath)}`);
}

function spawnWorker(code, args = []) {
  const child = spawn(
    process.execPath,
    ["--no-warnings", "--input-type=module", "-e", code, bundleUrl, ...args],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
  );
  liveChildren.add(child);
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      liveChildren.delete(child);
      resolve({ code, signal, stderr });
    });
  });
  return { child, exited };
}

async function killAndReap(child, exited) {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
  }
  const result = await Promise.race([
    exited,
    sleep(10_000).then(() => { throw new Error("Timed out reaping killed child"); }),
  ]);
  return result;
}

function makeCut(cutId, conversationKey, extraCard = "") {
  return {
    cutId,
    conversationKey,
    startMsgFp: `${cutId}-start`,
    endMsgFp: `${cutId}-end`,
    cutSpanHash: sha256(cutId).slice(0, 16),
    cardText: `cut card ${cutId}\n[shadow:cut:${cutId}]${extraCard}`,
    pointerOnly: false,
    savedTokens: 321,
    rewriteTokens: 27,
    triggerType: "turn-end",
    stepEndSeq: 17,
    createdAt: Date.now(),
  };
}

function makeFold(foldId, conversationId, marker) {
  return {
    foldId,
    conversationId,
    stageTitle: `stage-${marker}`,
    summary: `summary-${marker}`,
    directoryXml: `<fold id="${foldId}"/>`,
    userSectionsJson: JSON.stringify({ marker }),
    plansJson: JSON.stringify([{ target: "fold:test", marker }]),
    bound: false,
    createdAt: Date.now(),
  };
}

test("normal reopen preserves exact bytes, checksums, metadata, cuts, folds, session state and aliases", async (t) => {
  const dir = makeTempDir(t, "reopen");
  const sessionId = "session-reopen";
  const text = `HEAD-${"中😀"}\r\n${"body-0123456789\n".repeat(700)}\r\nTAIL`;
  const digest = sha256(text);
  const expectedBytes = Buffer.byteLength(text, "utf8");

  const first = await openSpineStore(dir, 5_000_000);
  try {
    assert.equal(first.backend.startsWith("node:sqlite"), true);
    const cut = makeCut("cut_reopen", sessionId, "\n[shadow:raw:reopen_raw]");
    const saved = first.saveCutWithBlobs(cut, [
      { refId: "cut:cut_reopen", conversationId: sessionId, kind: "cut", toolName: "bash", rawText: text, meta: { target: "cut:cut_reopen", sha256: digest, bytes: expectedBytes, sid: sessionId, tag: "reopen-cut" } },
      { refId: "raw:reopen_raw", conversationId: sessionId, kind: "cut", toolName: "bash", rawText: text, meta: { rawToolResult: true, cutId: "cut_reopen", target: "raw:reopen_raw", sha256: digest, bytes: expectedBytes, sid: sessionId } },
    ]);
    assert.equal(saved.ok, true, saved.reason);

    const state = first.getSessionState(sessionId);
    state.penroStateJson = JSON.stringify({ revision: 1, digest });
    state.stepCountEst = 42;
    state.recallCount = 7;
    first.upsertSessionState(state);
    first.bindSessionAlias("alias-reopen", sessionId);
  } finally {
    first.close();
  }

  const second = await openSpineStore(dir, 5_000_000);
  try {
    assert.equal(second.resolveCanonicalSessionId("alias-reopen"), sessionId);
    const cutBlob = second.getScopedBlob("cut:cut_reopen", sessionId, false);
    assert.equal(cutBlob.rawText, text);
    assert.equal(cutBlob.byteLen, expectedBytes);
    assert.equal(cutBlob.sha256, digest);
    const meta = JSON.parse(cutBlob.metaJson);
    assert.equal(meta.tag, "reopen-cut");
    assert.equal(meta.sid, sessionId);
    assert.equal(second.getScopedBlob("reopen_raw", sessionId, false)?.refId, "raw:reopen_raw");
    assert.equal(second.getScopedBlob("reopen_raw", sessionId, false).rawText, text);

    const cuts = second.listCuts(sessionId);
    assert.equal(cuts.length, 1);
    assert.equal(cuts[0].cutId, "cut_reopen");
    assert.equal(cuts[0].cardText, makeCut("cut_reopen", sessionId, "\n[shadow:raw:reopen_raw]").cardText);

    const prev = second.getSessionState(sessionId);
    assert.equal(prev.stepCountEst, 42);
    assert.equal(prev.recallCount, 7);
    assert.deepEqual(JSON.parse(prev.penroStateJson), { revision: 1, digest });
    const next = { ...prev, penroStateJson: JSON.stringify({ revision: 2, digest }), stepCountEst: 99 };
    const fold = makeFold("fold_reopen_pending", sessionId, "after-reopen");
    const foldRef = "fold:33333333-3333-4333-8333-333333333333";
    second.commitFold(next, prev.penroStateJson, [
      { refId: foldRef, conversationId: sessionId, kind: "fold", toolName: "live_compact_context", rawText: `fold-body-${digest}` },
    ], fold);
    assert.equal(second.getSessionState(sessionId).stepCountEst, 99);
    assert.equal(second.getPendingStageFold(fold.foldId)?.summary, fold.summary);
  } finally {
    second.close();
  }

  const third = await openSpineStore(dir, 5_000_000);
  try {
    assert.equal(third.getSessionState(sessionId).stepCountEst, 99);
    assert.equal(third.getPendingStageFold("fold_reopen_pending")?.stageTitle, "stage-after-reopen");
    assert.equal(third.getScopedBlob("fold:33333333-3333-4333-8333-333333333333", sessionId, false)?.rawText, `fold-body-${digest}`);
    assert.equal(third.readSlice({ ref: "ingress:missing", conversationId: sessionId }).found, false);
  } finally {
    third.close();
  }
});

for (const mode of ["cut", "fold"]) {
  test(`SIGKILL before commit rolls back the entire ${mode} transaction and recovers cleanly`, async (t) => {
    const dir = makeTempDir(t, `kill-before-${mode}`);
    const sessionId = `session-before-${mode}`;
    const baseline = await openSpineStore(dir, 20_000_000);
    try {
      assert.equal(baseline.saveBlob({
        refId: "ingress:baseline", conversationId: sessionId, kind: "ingress", toolName: "bash", rawText: "baseline-body",
      }).ok, true);
      const st = baseline.getSessionState(sessionId);
      st.penroStateJson = JSON.stringify({ revision: 1 });
      st.stepCountEst = 11;
      baseline.upsertSessionState(st);
    } finally {
      baseline.close();
    }

    const readyFile = path.join(dir, "child-ready");
    const goFile = path.join(dir, "go-write");
    const attemptingFile = path.join(dir, "child-attempting");
    const workerCode = `
      import fs from "node:fs";
      import path from "node:path";
      const { openSpineStore } = await import(process.argv[1]);
      const dir = process.argv[2], mode = process.argv[3], sid = process.argv[4];
      const s = await openSpineStore(dir, 20_000_000);
      fs.writeFileSync(path.join(dir, "child-ready"), String(process.pid));
      while (!fs.existsSync(path.join(dir, "go-write"))) await new Promise(r => setTimeout(r, 25));
      const blobs = Array.from({ length: 4 }, (_, i) => ({
        refId: (i === 0 ? "cut:" : "raw:") + mode + "_kill_" + i,
        conversationId: sid, kind: i === 0 ? "cut" : "cut", toolName: "bash",
        rawText: "B".repeat(120000) + "_" + i,
        meta: i === 0 ? {} : { rawToolResult: true, cutId: mode + "_cut" }
      }));
      fs.writeFileSync(path.join(dir, "child-attempting"), "1");
      if (mode === "cut") {
        const r = s.saveCutWithBlobs({
          cutId: "cut_kill_cut", conversationKey: sid, startMsgFp: "a", endMsgFp: "b",
          cardText: "[shadow:cut:cut_kill_cut]", pointerOnly: false, savedTokens: 50, rewriteTokens: 5,
          triggerType: "turn-end", stepEndSeq: 20, createdAt: Date.now()
        }, blobs);
        if (!r.ok) throw new Error(r.reason);
      } else {
        const st = s.getSessionState(sid);
        const prev = st.penroStateJson;
        st.penroStateJson = JSON.stringify({ revision: 2 });
        st.stepCountEst = 99;
        s.commitFold(st, prev, blobs, {
          foldId: "fold_kill_fold", conversationId: sid, stageTitle: "s", summary: "m",
          directoryXml: "<d/>", userSectionsJson: "{}", plansJson: "[]", bound: false, createdAt: Date.now()
        });
      }
      s.close();
      process.exit(0);
    `;

    const { child, exited } = spawnWorker(workerCode, [dir, mode, sessionId]);
    await waitForFile(readyFile);
    const lockDb = new DatabaseSync(path.join(dir, "spine.db"));
    lockDb.exec("PRAGMA busy_timeout = 10000");
    lockDb.exec("BEGIN IMMEDIATE");
    try {
      fs.writeFileSync(goFile, "go");
      await waitForFile(attemptingFile);
      await sleep(350);
      assert.equal(child.exitCode, null, "child should still be blocked inside BEGIN IMMEDIATE");
    } finally {
      const killed = await killAndReap(child, exited);
      assert.ok(killed.signal === "SIGKILL" || killed.code === null, JSON.stringify(killed));
      lockDb.exec("ROLLBACK");
      lockDb.close();
    }

    const reopened = await openSpineStore(dir, 20_000_000);
    try {
      assert.equal(reopened.getScopedBlob("ingress:baseline", sessionId, false)?.rawText, "baseline-body");
      for (let i = 0; i < 4; i++) {
        assert.equal(reopened.getScopedBlob(`${i === 0 ? "cut" : "raw"}:${mode}_kill_${i}`, sessionId, false), undefined);
      }
      const st = reopened.getSessionState(sessionId);
      assert.equal(st.stepCountEst, 11);
      assert.equal(st.penroStateJson, JSON.stringify({ revision: 1 }));
      if (mode === "cut") {
        assert.equal(reopened.listCuts(sessionId).length, 0);
      } else {
        assert.equal(reopened.getPendingStageFold("fold_kill_fold"), undefined);
      }
      // Prove the recovered database still accepts new writes after crash recovery.
      assert.equal(reopened.saveBlob({ refId: "ingress:post_crash", conversationId: sessionId, kind: "ingress", toolName: "bash", rawText: "after-crash" }).ok, true);
    } finally {
      reopened.close();
    }
  });
}

test("SIGKILL immediately after atomic APIs return preserves cut blobs, fold blobs, ledger, pending fold and session state together", async (t) => {
  const dir = makeTempDir(t, "kill-after");
  const sessionId = "session-after-commit";
  const seed = await openSpineStore(dir, 20_000_000);
  try {
    const st = seed.getSessionState(sessionId);
    st.penroStateJson = JSON.stringify({ revision: 1 });
    st.stepCountEst = 10;
    seed.upsertSessionState(st);
  } finally {
    seed.close();
  }

  const committedFile = path.join(dir, "committed-marker");
  const foldUuid = "44444444-4444-4444-8444-444444444444";
  const workerCode = `
    import fs from "node:fs";
    import path from "node:path";
    const { openSpineStore } = await import(process.argv[1]);
    const dir = process.argv[2], sid = process.argv[3];
    const s = await openSpineStore(dir, 20_000_000);
    const rawText = "RAW_" + "r".repeat(80000);
    const cutRes = s.saveCutWithBlobs({
      cutId: "cut_after_kill", conversationKey: sid, startMsgFp: "s1", endMsgFp: "e1",
      cardText: "[shadow:cut:cut_after_kill] [shadow:raw:after_call]", pointerOnly: false,
      savedTokens: 777, rewriteTokens: 31, triggerType: "turn-end", stepEndSeq: 33, createdAt: 1700000000123
    }, [
      { refId: "cut:cut_after_kill", conversationId: sid, kind: "cut", toolName: "bash", rawText: "CUT_" + "c".repeat(80000) },
      { refId: "raw:after_call", conversationId: sid, kind: "cut", toolName: "bash", rawText, meta: { rawToolResult: true, cutId: "cut_after_kill" } }
    ]);
    if (!cutRes.ok) throw new Error(cutRes.reason);
    const st = s.getSessionState(sid);
    const expected = st.penroStateJson;
    st.penroStateJson = JSON.stringify({ revision: 2, committed: true });
    st.stepCountEst = 88;
    st.recallCount = 9;
    s.commitFold(st, expected, [
      { refId: "fold:${foldUuid}", conversationId: sid, kind: "fold", toolName: "live_compact_context", rawText: "FOLD_" + "f".repeat(90000) }
    ], {
      foldId: "fold_after_kill_pending", conversationId: sid, stageTitle: "stage-after", summary: "summary-after",
      directoryXml: "<directory/>", userSectionsJson: JSON.stringify({ ok: true }), plansJson: JSON.stringify([{ ok: true }]), bound: false, createdAt: 1700000000456
    });
    fs.writeFileSync(path.join(dir, "committed-marker"), JSON.stringify({ pid: process.pid }));
    setInterval(() => {}, 1000);
  `;

  const { child, exited } = spawnWorker(workerCode, [dir, sessionId]);
  await Promise.race([
    waitForFile(committedFile),
    exited.then((result) => {
      if (!fs.existsSync(committedFile)) {
        throw new Error(`Worker exited before commit marker: ${JSON.stringify(result)}`);
      }
    }),
  ]);
  const killed = await killAndReap(child, exited);
  assert.equal(killed.signal, "SIGKILL");

  const reopened = await openSpineStore(dir, 20_000_000);
  try {
    assert.equal(reopened.listCuts(sessionId).length, 1);
    assert.equal(reopened.listCuts(sessionId)[0].cutId, "cut_after_kill");
    assert.equal(reopened.listCuts(sessionId)[0].savedTokens, 777);
    assert.equal(reopened.getScopedBlob("cut:cut_after_kill", sessionId, false)?.rawText.length, 80004);
    assert.equal(reopened.getScopedBlob("raw:after_call", sessionId, false)?.rawText.length, 80004);
    assert.equal(reopened.getScopedBlob(`fold:${foldUuid}`, sessionId, false)?.rawText.length, 90005);
    const pending = reopened.getPendingStageFold("fold_after_kill_pending");
    assert.equal(pending?.summary, "summary-after");
    assert.equal(pending?.plansJson, '[{"ok":true}]');
    assert.equal(pending?.bound, false);
    const st = reopened.getSessionState(sessionId);
    assert.equal(st.penroStateJson, JSON.stringify({ revision: 2, committed: true }));
    assert.equal(st.stepCountEst, 88);
    assert.equal(st.recallCount, 9);
  } finally {
    reopened.close();
  }
});

test("long rotation stays within budget, preserves cited/cut/fold transitive chains and rolls back failed admission", async (t) => {
  const dir = makeTempDir(t, "rotation");
  const maxBytes = 600_000;
  let store = await openSpineStore(dir, maxBytes);
  const pinnedConv = "pinned-session";
  const foldA = "fold:11111111-1111-4111-8111-111111111111";
  const foldB = "fold:22222222-2222-4222-8222-222222222222";

  try {
    const protectedBodies = new Map();
    const seedProtected = (refId, kind, body, meta = {}) => {
      assert.equal(store.saveBlob({ refId, conversationId: pinnedConv, kind, toolName: "bash", rawText: body, meta }).ok, true);
      protectedBodies.set(refId, body);
    };
    seedProtected("ingress:anchor", "ingress", "A".repeat(24_000) + "-anchor");
    seedProtected("ingress:cited_in", "ingress", "I".repeat(24_000) + "-cited-in");
    seedProtected("raw:cited_raw", "cut", "R".repeat(24_000) + "-cited-raw", { rawToolResult: true });
    seedProtected("raw:companion_raw", "cut", "P".repeat(24_000) + "-companion", { rawToolResult: true, cutId: "cut_pinned" });
    seedProtected(foldB, "fold", "B".repeat(24_000) + "-foldB", { catalog: `- [shadow:ingress:anchor] (${foldB})` });
    seedProtected(foldA, "fold", "F".repeat(24_000) + "-foldA", { catalog: `- [shadow:fold:${foldB.slice(5)}] -> ${foldB}` });

    const cutSaved = store.saveCutWithBlobs(makeCut(
      "cut_pinned",
      pinnedConv,
      `\n[shadow:raw:cited_raw]\n[shadow:ingress:cited_in]\n[shadow:fold:${foldA.slice(5)}]`
    ), [
      { refId: "cut:cut_pinned", conversationId: pinnedConv, kind: "cut", toolName: "bash", rawText: "C".repeat(24_000) + "-cut" },
    ]);
    assert.equal(cutSaved.ok, true, cutSaved.reason);
    protectedBodies.set("cut:cut_pinned", "C".repeat(24_000) + "-cut");

    // Seed old unprotected archives across multiple sessions, then rotate for 80 rounds.
    const oldIds = [];
    for (let s = 0; s < 3; s++) {
      for (let i = 0; i < 8; i++) {
        const refId = `ingress:old_${s}_${i}`;
        const conv = `old-session-${s}`;
        assert.equal(store.saveBlob({ refId, conversationId: conv, kind: "ingress", toolName: "bash", rawText: `OLD_${s}_${i}_` + "x".repeat(28_000) }).ok, true);
        oldIds.push({ refId, conv });
      }
    }

    let totalEvictedObserved = 0;
    let peakBytes = 0;
    const settings = { mode: "fusion", shadowMaxBytes: maxBytes };
    for (let round = 0; round < 80; round++) {
      const beforeStats = store.getStats(settings);
      const batch = [0, 1].map((j) => ({
        refId: `ingress:churn_${round}_${j}`,
        conversationId: `churn-session-${(round + j) % 4}`,
        kind: "ingress",
        toolName: "bash",
        rawText: `CHURN_${round}_${j}_` + String(round).padStart(4, "0").repeat(6_000),
      }));
      const res = store.saveBlobsAtomic(batch);
      assert.equal(res.ok, true, res.reason);
      const afterStats = store.getStats(settings);
      peakBytes = Math.max(peakBytes, afterStats.totalBytesUsed);
      assert.ok(afterStats.totalBytesUsed <= maxBytes, `round ${round} exceeded budget: ${afterStats.totalBytesUsed}`);
      if (afterStats.totalBytesUsed < beforeStats.totalBytesUsed + batch.reduce((n, b) => n + Buffer.byteLength(b.rawText), 0)) {
        totalEvictedObserved++;
      }
      if (round % 10 === 0) {
        // Reopen periodically during long rotation to exercise WAL durability.
        store.close();
        store = await openSpineStore(dir, maxBytes);
      }
    }

    for (const [refId, expectedBody] of protectedBodies) {
      const found = store.getScopedBlob(refId, pinnedConv, false);
      assert.ok(found, `protected archive missing: ${refId}`);
      assert.equal(found.rawText, expectedBody, `protected archive body changed: ${refId}`);
    }
    const survivingOld = oldIds.filter(({ refId, conv }) => store.getScopedBlob(refId, conv, false));
    assert.ok(survivingOld.length < oldIds.length, "expected unprotected old archives to rotate");
    assert.ok(totalEvictedObserved > 20, `expected sustained eviction, observed ${totalEvictedObserved} rounds`);

    // Argument-based protection must keep all archives for the protected conversation.
    for (let i = 0; i < 3; i++) {
      const refId = `ingress:arg_protected_${i}`;
      const body = `ARG_${i}_` + "g".repeat(20_000);
      assert.equal(store.saveBlob({ refId, conversationId: "arg-protected", kind: "ingress", toolName: "bash", rawText: body }).ok, true);
    }
    const preEvict = store.getStats(settings).totalBytesUsed;
    const argEv = store.evictToBudget(Math.max(0, preEvict - 80_000), "arg-protected");
    assert.equal(argEv.ok, true);
    assert.ok(argEv.remainingBytes <= preEvict - 80_000);
    for (let i = 0; i < 3; i++) {
      assert.ok(store.getScopedBlob(`ingress:arg_protected_${i}`, "arg-protected", false));
    }

    // Oversized target below protected bytes must refuse before deleting any row.
    const beforeFailedStats = store.getStats(settings).totalBytesUsed;
    const refused = store.evictToBudget(1_024);
    assert.equal(refused.ok, false);
    assert.equal(refused.evictedCount, 0);
    assert.equal(refused.remainingBytes, beforeFailedStats);
    assert.equal(store.getStats(settings).totalBytesUsed, beforeFailedStats);
    for (const [refId, expectedBody] of protectedBodies) {
      assert.equal(store.getScopedBlob(refId, pinnedConv, false)?.rawText, expectedBody);
    }

    const db = new DatabaseSync(path.join(dir, "spine.db"));
    const sqlSum = Number(db.prepare("SELECT COALESCE(SUM(total_bytes), 0) AS n FROM shadow_blobs").get().n);
    const cutCount = Number(db.prepare("SELECT COUNT(*) AS n FROM spine_cuts").get().n);
    db.close();
    const stats = store.getStats(settings);
    assert.equal(stats.totalBytesUsed, sqlSum);
    assert.equal(stats.cuts.totalCommitted, cutCount);
    assert.equal(cutCount, 1);

    console.log(JSON.stringify({
      metric: "rotation",
      rounds: 80,
      peakBytes,
      budgetBytes: maxBytes,
      finalBytes: stats.totalBytesUsed,
      survivingOldArchives: survivingOld.length,
      initialOldArchives: oldIds.length,
      protectedSurvivors: protectedBodies.size + 3,
    }));
  } finally {
    store.close();
  }
});

test("upstream raw verification and shadow pruning/idempotence rules agree on bytes, hashes and marker boundaries", async (t) => {
  const dir = makeTempDir(t, "upstream-raw");
  const store = await openSpineStore(dir, 5_000_000);
  try {
    const callId = "call_upstream_raw_1";
    const refId = `raw:${callId}`;
    const head = "L1-HEADER-中文\nL2-DETAIL\n";
    const tail = "\nL998-FOOTER\nL999-END";
    const original = head + "MIDDLE_LINE\n".repeat(2_000) + tail;
    const digest = sha256(original);
    const bytes = Buffer.byteLength(original, "utf8");
    assert.equal(store.saveBlob({
      refId, conversationId: "raw-s", kind: "cut", toolName: "bash", rawText: original,
      meta: { rawToolResult: true, target: refId, sha256: digest, bytes, sid: "raw-s" },
    }).ok, true);

    const stored = store.getScopedBlob(refId, "raw-s", false);
    const record = { ok: true, path: refId, sha256: stored.sha256, bytes: stored.byteLen, toolCallId: callId };
    assert.deepEqual(verifyRawText(record, stored.rawText), {
      ok: true, text: stored.rawText, toolCallId: callId, path: refId,
      sha256: stored.sha256, bytes: stored.byteLen, label: "",
    });
    assert.equal(verifyRawText(record, original + "x").ok, false);
    assert.equal(verifyRawText({ ...record, sha256: "0".repeat(64) }, original).ok, false);
    assert.equal(verifyRawText({ ...record, bytes: bytes + 1 }, original).ok, false);
    assert.equal(verifyRawText(record, original.includes(PRUNE_MARKER) ? original : `${head}${PRUNE_MARKER}${tail}`).ok, false);

    const pruned = `${head}${PRUNE_MARKER}${tail}`;
    const firstIdx = pruned.indexOf(PRUNE_MARKER);
    assert.equal(pruned.slice(0, firstIdx).replace(/\r?\n+$/, ""), head.replace(/\n$/, ""));
    assert.equal(pruned.slice(firstIdx + PRUNE_MARKER.length).replace(/^\r?\n+/, ""), tail.replace(/^\n/, ""));
    assert.equal(prunedTextContradictsOriginal(pruned, original), false);
    assert.equal(prunedTextContradictsOriginal(pruned, "WRONG" + original.slice(head.length)), true);

    // Retry with pruned duplicate returns original without altering digest/length; conflict rolls back atomically.
    assert.equal(store.saveBlob({ refId, conversationId: "raw-s", kind: "cut", toolName: "bash", rawText: pruned, meta: { rawToolResult: true } }).ok, true);
    const atomicConflict = store.saveBlobsAtomic([
      { refId: "ingress:would_be_new", conversationId: "raw-s", kind: "ingress", toolName: "bash", rawText: "new-body" },
      { refId, conversationId: "raw-s", kind: "cut", toolName: "bash", rawText: "CONTRADICTING_RAW_BODY", meta: { rawToolResult: true } },
    ]);
    assert.equal(atomicConflict.ok, false);
    assert.equal(store.getScopedBlob("ingress:would_be_new", "raw-s", false), undefined);
    assert.equal(store.getScopedBlob(refId, "raw-s", false)?.rawText, original);
    assert.equal(store.getScopedBlob(refId, "raw-s", false)?.sha256, digest);
    assert.equal(store.saveBlob({ refId: "raw:never_saved", conversationId: "raw-s", kind: "cut", toolName: "bash", rawText: pruned }).ok, false);
    assert.equal(store.saveBlob({ refId: "raw:quoted", conversationId: "raw-s", kind: "cut", toolName: "bash", rawText: `H${PRUNE_MARKER}T` }).ok, true);

    console.log(JSON.stringify({ metric: "upstream-raw", bytes, sha256: digest, verified: true, prunedMarkerIndex: firstIdx }));
  } finally {
    store.close();
  }
});
