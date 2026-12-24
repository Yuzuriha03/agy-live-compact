import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  executeUpstreamContextTool,
  loadSettings,
  openSpineStore,
} from "../dist/agy-live-compact.mjs";

const bundlePath = path.resolve(import.meta.dirname, "../dist/agy-live-compact.mjs");
const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

function safeClose(store) {
  try {
    store?.close();
  } catch {}
}

function seedIngress(store, ownerId, callId, step, marker) {
  const refId = `ingress:${callId}`;
  const lines = Array.from(
    { length: 60 },
    (_, index) => `synthetic line ${index + 1} for ${callId} ${"x".repeat(24)}`
  );
  lines[16] = `${marker} exact archived line 17`;
  const rawText = lines.join("\n") + "\n";
  const saved = store.saveBlob({
    refId,
    conversationId: ownerId,
    kind: "ingress",
    toolName: "read_file",
    rawText,
    meta: { stepIdx: step, sid: ownerId, marker },
  });
  assert.equal(saved.ok, true, saved.reason);
  assert.ok(store.getScopedBlob(refId, ownerId, false));
  return { refId, callId, ownerId, step, marker };
}

function grantOf(store, entry, overrides = {}) {
  const blob = store.getScopedBlob(entry.refId, entry.ownerId, false);
  assert.ok(blob, `expected seeded archive ${entry.refId}`);
  return {
    ownerId: entry.ownerId,
    refId: blob.refId,
    sha256: blob.sha256,
    metaSha256: sha256Hex(blob.metaJson),
    step: entry.step,
    ...overrides,
  };
}

function trySaveLineage(store, childId, lineage) {
  try {
    return { threw: false, value: store.saveForkLineage(childId, lineage) };
  } catch (error) {
    return { threw: true, error: String(error?.message ?? error) };
  }
}

async function readAs(store, settings, conversationId, entry) {
  return executeUpstreamContextTool(
    "read",
    { action: "read", conversationId, target: entry.refId, query: entry.marker },
    store,
    settings
  );
}

async function findAs(store, settings, conversationId, query) {
  return executeUpstreamContextTool(
    "find",
    { action: "find", conversationId, queries: [query] },
    store,
    settings
  );
}

function findArchiveRefs(result) {
  try {
    const parsed = JSON.parse(result.text);
    return Array.isArray(parsed.archiveMatches) ? parsed.archiveMatches : [];
  } catch {
    return [];
  }
}

function hasArchiveMatch(result, entry) {
  return findArchiveRefs(result).some(
    (item) => item?.refId === entry.refId || item?.refId === entry.callId
  );
}

async function assertReadable(store, settings, conversationId, entry, label) {
  const result = await readAs(store, settings, conversationId, entry);
  assert.equal(result.isError ?? false, false, `${label} read: ${result.text}`);
  assert.ok(result.text.includes(entry.marker), `${label} read missing exact marker`);

  const found = await findAs(store, settings, conversationId, entry.marker);
  assert.equal(found.isError ?? false, false, `${label} find: ${found.text}`);
  assert.ok(hasArchiveMatch(found, entry), `${label} find missing ${entry.refId}: ${found.text}`);
}

async function assertDenied(store, settings, conversationId, entry, label) {
  const read = await readAs(store, settings, conversationId, entry);
  assert.equal(read.isError, true, `${label} read unexpectedly succeeded: ${read.text}`);
  assert.ok(!read.text.includes(entry.marker), `${label} read leaked marker`);

  const found = await findAs(store, settings, conversationId, entry.marker);
  assert.equal(hasArchiveMatch(found, entry), false, `${label} find exposed ${entry.refId}`);
  assert.ok(!found.text.includes(entry.marker), `${label} find leaked marker`);
}

async function buildFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fork-acceptance-"));
  const token = randomUUID().replace(/-/g, "").slice(0, 12);
  const id = (name) => `fork-${name}-${token}`;
  const ids = {
    A: id("A"),
    B: id("B"),
    S: id("S"),
    G: id("G"),
    X: id("X"),
    P2: id("P2"),
  };
  const marker = (name) => `MK${name}${token.toUpperCase()}`;

  let store = await openSpineStore(dir);
  t.after(() => {
    safeClose(store);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  const settings = () => loadSettings({
    SPINE_SHADOW_DIR: dir,
    SPINE_MODE: "penro",
    SPINE_AUTO_BRIDGE: "0",
  });

  const archives = {
    aBefore0: seedIngress(store, ids.A, `abefore0${token}`, 0, marker("ABEFORE0")),
    aBefore1: seedIngress(store, ids.A, `abefore1${token}`, 1, marker("ABEFORE1")),
    aAfter: seedIngress(store, ids.A, `aafter${token}`, 2, marker("AAFTER")),
    aLater: seedIngress(store, ids.A, `alater${token}`, 7, marker("ALATER")),
    bPreG: seedIngress(store, ids.B, `bpre${token}`, 0, marker("BPREG")),
    bOwn: seedIngress(store, ids.B, `bown${token}`, 1, marker("BOWN")),
    bAfterG: seedIngress(store, ids.B, `bafter${token}`, 2, marker("BAFTERG")),
    sOwn: seedIngress(store, ids.S, `sown${token}`, 0, marker("SOWN")),
    p2Before: seedIngress(store, ids.P2, `p2before${token}`, 0, marker("P2BEFORE")),
  };

  const aGrants = [
    grantOf(store, archives.aBefore0),
    grantOf(store, archives.aBefore1),
  ];
  store.saveForkLineage(ids.B, { parentId: ids.A, boundary: 2, grants: aGrants });
  store.saveForkLineage(ids.S, { parentId: ids.A, boundary: 2, grants: aGrants });

  // First write wins: a later valid lineage for B must not replace or widen the original.
  store.saveForkLineage(ids.B, {
    parentId: ids.P2,
    boundary: 1,
    grants: [grantOf(store, archives.p2Before)],
  });

  // Grandchild inherits from B: prefer explicit transitive grants; if the store
  // only accepts parent-owned grants, resolve A's archives through the B lineage.
  const mixedGrants = [
    grantOf(store, archives.bPreG),
    grantOf(store, archives.bOwn),
    grantOf(store, archives.aBefore0),
  ];
  const mixedAttempt = trySaveLineage(store, ids.G, {
    parentId: ids.B,
    boundary: 2,
    grants: mixedGrants,
  });
  if (mixedAttempt.threw || mixedAttempt.value === false || mixedAttempt.value?.ok === false) {
    store.saveForkLineage(ids.G, {
      parentId: ids.B,
      boundary: 2,
      grants: [grantOf(store, archives.bPreG), grantOf(store, archives.bOwn)],
    });
  }

  const invalidChildren = {
    stepAtBoundary: id("bad-step-eq"),
    negativeStep: id("bad-step-neg"),
    forgedSha: id("bad-sha"),
    forgedMetaSha: id("bad-meta-sha"),
    foreignOwnerRef: id("bad-foreign"),
  };

  trySaveLineage(store, invalidChildren.stepAtBoundary, {
    parentId: ids.A,
    boundary: 2,
    grants: [grantOf(store, archives.aAfter, { step: 2 })],
  });
  trySaveLineage(store, invalidChildren.negativeStep, {
    parentId: ids.A,
    boundary: 2,
    grants: [grantOf(store, archives.aBefore0, { step: -1 })],
  });
  trySaveLineage(store, invalidChildren.forgedSha, {
    parentId: ids.A,
    boundary: 2,
    grants: [grantOf(store, archives.aBefore0, { sha256: "0".repeat(64) })],
  });
  trySaveLineage(store, invalidChildren.forgedMetaSha, {
    parentId: ids.A,
    boundary: 2,
    grants: [grantOf(store, archives.aBefore0, { metaSha256: sha256Hex("tampered meta") })],
  });
  // S has no lineage from B and must not smuggle B's private archive into S's lineage.
  trySaveLineage(store, invalidChildren.foreignOwnerRef, {
    parentId: ids.A,
    boundary: 2,
    grants: [grantOf(store, archives.bOwn, { step: 0 })],
  });

  const reopen = async () => {
    safeClose(store);
    store = await openSpineStore(dir);
    return store;
  };

  return {
    dir,
    ids,
    archives,
    invalidChildren,
    getStore: () => store,
    closeStore: () => safeClose(store),
    reopen,
    settings,
  };
}

async function assertCoreMatrix(fixture, label) {
  const { ids, archives, invalidChildren } = fixture;
  const store = fixture.getStore();
  const settings = fixture.settings();

  // Parent before fork is readable/searchable by child; parent after fork is not.
  await assertReadable(store, settings, ids.B, archives.aBefore0, `${label} B parent-before-0`);
  await assertReadable(store, settings, ids.B, archives.aBefore1, `${label} B parent-before-1`);
  await assertDenied(store, settings, ids.B, archives.aAfter, `${label} B parent-after`);
  await assertDenied(store, settings, ids.B, archives.aLater, `${label} B parent-later`);

  // Child's own archive belongs to child only.
  await assertReadable(store, settings, ids.B, archives.bOwn, `${label} B own`);
  await assertDenied(store, settings, ids.A, archives.bOwn, `${label} A cannot read B own`);
  await assertDenied(store, settings, ids.A, archives.bPreG, `${label} A cannot read B pre-G`);

  // First-write lineage was not replaced by P2 lineage.
  await assertDenied(store, settings, ids.B, archives.p2Before, `${label} B second lineage ignored`);

  // Siblings share parent-before grants, never each other's own archives.
  await assertReadable(store, settings, ids.S, archives.aBefore0, `${label} S parent-before`);
  await assertReadable(store, settings, ids.S, archives.sOwn, `${label} S own`);
  await assertDenied(store, settings, ids.S, archives.bOwn, `${label} S cannot read B own`);
  await assertDenied(store, settings, ids.S, archives.bPreG, `${label} S cannot read B pre-G`);
  await assertDenied(store, settings, ids.B, archives.sOwn, `${label} B cannot read S own`);

  // Grandchild reads A's pre-fork archive and B's pre-G archives, never post-fork ones.
  await assertReadable(store, settings, ids.G, archives.aBefore0, `${label} G grandparent-before`);
  await assertReadable(store, settings, ids.G, archives.bPreG, `${label} G parent-pre-G`);
  await assertReadable(store, settings, ids.G, archives.bOwn, `${label} G parent-own-pre-G`);
  await assertDenied(store, settings, ids.G, archives.aAfter, `${label} G grandparent-after`);
  await assertDenied(store, settings, ids.G, archives.bAfterG, `${label} G parent-after-G`);
  await assertReadable(store, settings, ids.B, archives.bAfterG, `${label} B own post-G still readable by B`);

  // Unrelated conversation has no inherited access.
  await assertDenied(store, settings, ids.X, archives.aBefore0, `${label} X stranger`);
  await assertDenied(store, settings, ids.X, archives.bOwn, `${label} X stranger B`);

  // Invalid or unauthorized grants fail closed without corrupting originals.
  await assertDenied(store, settings, invalidChildren.stepAtBoundary, archives.aAfter, `${label} step==boundary`);
  await assertDenied(store, settings, invalidChildren.negativeStep, archives.aBefore0, `${label} negative step`);
  await assertDenied(store, settings, invalidChildren.forgedSha, archives.aBefore0, `${label} forged sha256`);
  await assertDenied(store, settings, invalidChildren.forgedMetaSha, archives.aBefore0, `${label} forged metaSha256`);
  await assertDenied(store, settings, invalidChildren.foreignOwnerRef, archives.bOwn, `${label} foreign owner grant`);
  await assertReadable(store, settings, ids.A, archives.aBefore0, `${label} A original intact`);
}

test("fork lineage inheritance and isolation hold through read/find and store reopen", async (t) => {
  const fixture = await buildFixture(t);
  await assertCoreMatrix(fixture, "initial");
  await fixture.reopen();
  await assertCoreMatrix(fixture, "reopen");
});

test("MCP stdio uses _meta.conversationId as host identity and model conversationId cannot override it", async (t) => {
  const fixture = await buildFixture(t);
  fixture.closeStore();

  const child = spawn(process.execPath, ["--no-warnings", bundlePath, "mcp"], {
    env: {
      ...process.env,
      SPINE_SHADOW_DIR: fixture.dir,
      SPINE_MODE: "penro",
      SPINE_AUTO_BRIDGE: "0",
    },
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let stderr = "";
  const pending = new Map();
  let nextId = 1;

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id);
        waiter(message);
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });

  const closeChild = () => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 5000);
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    child.stdin.end();
  });

  t.after(async () => {
    await closeChild();
  });

  const request = (method, params, hasId = true) => {
    if (!hasId) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
      return Promise.resolve(null);
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout for ${method}; stderr=${stderr.slice(-600)}`));
      }, 20_000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };

  const callTool = async (hostConversationId, args) => {
    const params = {
      name: "context",
      arguments: args,
      ...(hostConversationId !== undefined ? { _meta: { conversationId: hostConversationId } } : {}),
    };
    const response = await request("tools/call", params);
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    const result = response.result ?? {};
    return {
      isError: Boolean(result.isError),
      text: result.content?.[0]?.text ?? "",
    };
  };

  try {
    await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "fork-acceptance", version: "1" },
    });
    await request("notifications/initialized", {}, false);

    const { ids, archives } = fixture;

    // Host identity alone grants B its inherited and own archives over MCP.
    const hostReadBefore = await callTool(ids.B, {
      action: "read",
      target: archives.aBefore0.refId,
      query: archives.aBefore0.marker,
    });
    assert.equal(hostReadBefore.isError, false, hostReadBefore.text);
    assert.ok(hostReadBefore.text.includes(archives.aBefore0.marker));

    const hostFindBefore = await callTool(ids.B, {
      action: "find",
      queries: [archives.aBefore0.marker],
    });
    assert.equal(hostFindBefore.isError, false, hostFindBefore.text);
    assert.ok(hasArchiveMatch(hostFindBefore, archives.aBefore0), hostFindBefore.text);

    // Model claims conversationId=A (the true owner of aAfter) to read post-fork data.
    const spoofReadAfter = await callTool(ids.B, {
      action: "read",
      conversationId: ids.A,
      target: archives.aAfter.refId,
      query: archives.aAfter.marker,
    });
    assert.equal(spoofReadAfter.isError, true, spoofReadAfter.text);
    assert.ok(!spoofReadAfter.text.includes(archives.aAfter.marker));

    // If the model argument overrode host B, spoofing conversationId=A would lose
    // access to B's private archive. Host B must still win.
    const spoofReadOwn = await callTool(ids.B, {
      action: "read",
      conversationId: ids.A,
      target: archives.bOwn.refId,
      query: archives.bOwn.marker,
    });
    assert.equal(spoofReadOwn.isError, false, spoofReadOwn.text);
    assert.ok(spoofReadOwn.text.includes(archives.bOwn.marker));

    // Reverse direction: host A cannot claim B's identity via model arguments.
    const reverseSpoofOwn = await callTool(ids.A, {
      action: "read",
      conversationId: ids.B,
      target: archives.bOwn.refId,
      query: archives.bOwn.marker,
    });
    assert.equal(reverseSpoofOwn.isError, true, reverseSpoofOwn.text);
    assert.ok(!reverseSpoofOwn.text.includes(archives.bOwn.marker));

    // Find obeys host B scope for both inherited and denied archives despite spoofing.
    const spoofFindAfter = await callTool(ids.B, {
      action: "find",
      queries: [archives.aAfter.marker],
      conversationId: ids.A,
    });
    assert.equal(hasArchiveMatch(spoofFindAfter, archives.aAfter), false, spoofFindAfter.text);
    assert.ok(!spoofFindAfter.text.includes(archives.aAfter.marker));

    const spoofFindOwn = await callTool(ids.B, {
      action: "find",
      queries: [archives.bOwn.marker],
      conversationId: ids.X,
    });
    assert.equal(spoofFindOwn.isError, false, spoofFindOwn.text);
    assert.ok(hasArchiveMatch(spoofFindOwn, archives.bOwn), spoofFindOwn.text);

    // Grandchild boundary and sibling isolation also hold over real MCP stdio.
    const hostGReadGrandparent = await callTool(ids.G, {
      action: "read",
      target: archives.aBefore0.refId,
      query: archives.aBefore0.marker,
    });
    assert.equal(hostGReadGrandparent.isError, false, hostGReadGrandparent.text);
    assert.ok(hostGReadGrandparent.text.includes(archives.aBefore0.marker));

    const hostGDeniedAfter = await callTool(ids.G, {
      action: "read",
      conversationId: ids.A,
      target: archives.aAfter.refId,
    });
    assert.equal(hostGDeniedAfter.isError, true, hostGDeniedAfter.text);

    const hostSDeniedSibling = await callTool(ids.S, {
      action: "read",
      conversationId: ids.B,
      target: archives.bOwn.refId,
    });
    assert.equal(hostSDeniedSibling.isError, true, hostSDeniedSibling.text);
  } finally {
    await closeChild();
  }
});
