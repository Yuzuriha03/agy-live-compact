import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildHost } from "../scripts/build.mjs";

const root = path.resolve(import.meta.dirname, "..");
const compiled = await buildHost({
  absWorkingDir: root,
  stdin: {
    contents: [
      'export { observeForkLineage } from "./src/host/fork-lineage.ts";',
      'export { confirmOfficialBackup } from "./src/host/official-backup.ts";',
      'export { executeUpstreamContextTool } from "./src/surfaces/mcp-server.ts";',
      'export { applyGeminiLocalCuts } from "./src/cutter/gemini-planner.ts";',
      'export { openSpineStore } from "./src/storage/shadow-db.ts";',
      'export { loadSettings } from "./src/config/settings.ts";',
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

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

// Minimal canonical protobuf encoder matching AGY 1.6.3 wire layout.
function varint(value) {
  let v = BigInt(value);
  const out = [];
  while (v >= 128n) {
    out.push(Number((v & 127n) | 128n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function pbVarint(num, value) {
  return Buffer.concat([varint(num * 8), varint(value)]);
}

function pbBytes(num, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
  return Buffer.concat([varint(num * 8 + 2), varint(bytes.length), bytes]);
}

function concat(...buffers) {
  return Buffer.concat(buffers.filter(Boolean));
}

function parentReferenceBytes(parentTrajId, lastInheritedIdx, parentId) {
  return concat(
    pbBytes(1, parentTrajId),
    pbVarint(2, lastInheritedIdx),
    pbVarint(3, 4),
    pbVarint(4, 15),
    pbVarint(5, 2),
    pbBytes(6, parentId)
  );
}

function makeStep(idx, {
  trajId,
  cascadeId,
  type = 14,
  status = 3,
  callId,
  toolName = "read_file",
  text = "",
  createdAt,
}) {
  const toolMeta = callId
    ? pbBytes(4, concat(pbBytes(1, callId), pbBytes(2, toolName), pbBytes(3, "{\"Path\":\"notes.md\"}")))
    : Buffer.alloc(0);
  // metadata.field20: field1 trajectory_id, field2 position (default 0 omitted), field4 cascade_id.
  const provenance = pbBytes(20, concat(
    pbBytes(1, trajId),
    idx > 0 ? pbVarint(2, idx) : Buffer.alloc(0),
    pbBytes(4, cascadeId)
  ));
  const timestamp = createdAt && pbBytes(1, pbVarint(1, Math.floor(createdAt / 1000)));
  const metadata = concat(timestamp, toolMeta, provenance);

  // step_payload typed oneof field tag differs from step_type (14->19, 15->20, 132->140).
  const oneofTag = ({ 14: 19, 15: 20, 132: 140 })[type] ?? type + 5;
  const payload = concat(
    pbVarint(1, type),
    pbVarint(4, status),
    pbBytes(oneofTag, pbBytes(2, pbBytes(1, text)))
  );
  return { idx, step_type: type, status, metadata, step_payload: payload };
}

function transcriptFor(brain, id) {
  return path.join(brain, id, ".system_generated", "logs", "transcript_full.jsonl");
}

function writeChildTranscript(brain, id, rows) {
  const file = transcriptFor(brain, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n", "utf8");
  return file;
}

function writeConversationDb(file, { trajectoryId, cascadeId, trajectoryType = 4, source = 17, steps, refs = [] }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.unlinkSync(file);
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE trajectory_meta (
        trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER
      );
      CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL DEFAULT 0,
        metadata BLOB,
        step_payload BLOB
      );
    `);
    db.prepare("INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)")
      .run(trajectoryId, cascadeId, trajectoryType, source);
    const insertRef = db.prepare("INSERT INTO parent_references (idx, data) VALUES (?, ?)");
    for (const ref of refs) insertRef.run(ref.idx, ref.data);
    const insertStep = db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)");
    for (const step of steps) {
      insertStep.run(step.idx, step.step_type, step.status, step.metadata, step.step_payload);
    }
  } finally {
    db.close();
  }
}

function mutateDb(file, fn) {
  const db = new DatabaseSync(file);
  try {
    fn(db);
  } finally {
    db.close();
  }
}

function seedIngress(store, ownerId, callId, stepIdx, label) {
  const rawText = `RAW ${label}\n` + `${label} original tool body\n`.repeat(200);
  const preview = `preview ${label} toolCallId=${callId} [shadow:ingress:${callId}]`;
  const refId = `ingress:${callId}`;
  const saved = store.saveBlob({
    refId,
    conversationId: ownerId,
    kind: "ingress",
    toolName: "read_file",
    rawText,
    meta: { stepIdx, resultFrom: stepIdx, preview, previewSha256: sha256Hex(preview) },
  });
  assert.equal(saved.ok, true, saved.reason);
  const blob = store.getScopedBlob(refId, ownerId, false);
  return { refId, callId, ownerId, stepIdx, rawText, preview, sha256: blob.sha256, metaSha256: sha256Hex(blob.metaJson) };
}

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fork-lineage-"));
  const profile = path.join(dir, "antigravity-cli");
  const brain = path.join(profile, "brain");
  const conversations = path.join(profile, "conversations");
  fs.mkdirSync(conversations, { recursive: true });
  const settings = app.loadSettings({
    SPINE_SHADOW_DIR: path.join(dir, "spine-shadow"),
    SPINE_MODE: "penro",
    SPINE_AUTO_BRIDGE: "0",
  });
  const store = await app.openSpineStore(settings.shadowDir, settings.shadowMaxBytes);
  t.after(() => {
    try { store.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const A = randomUUID();
  const B = randomUUID();
  const aTraj = randomUUID();
  const bTraj = randomUUID();
  const first = seedIngress(store, A, "call_pre_first", 2, "alpha");
  const postParent = seedIngress(store, A, "call_post_parent", 4, "post-parent");

  const aShared = [
    makeStep(0, { trajId: aTraj, cascadeId: A, type: 14, text: "Inspect file" }),
    makeStep(1, { trajId: aTraj, cascadeId: A, type: 15, text: "planning" }),
    makeStep(2, { trajId: aTraj, cascadeId: A, type: 132, callId: first.callId, text: first.preview }),
    makeStep(3, { trajId: aTraj, cascadeId: A, type: 15, text: "done check" }),
  ];
  const aSteps = [
    ...aShared,
    makeStep(4, { trajId: aTraj, cascadeId: A, type: 132, callId: postParent.callId, text: postParent.preview }),
  ];
  const bLocal = [
    makeStep(4, { trajId: bTraj, cascadeId: B, type: 14, text: "child fork prompt" }),
    makeStep(5, { trajId: bTraj, cascadeId: B, type: 15, text: "child fork answer" }),
  ];

  writeConversationDb(path.join(conversations, A + ".db"), {
    trajectoryId: aTraj,
    cascadeId: A,
    steps: aSteps,
  });
  const childDbFile = path.join(conversations, B + ".db");
  writeConversationDb(childDbFile, {
    trajectoryId: bTraj,
    cascadeId: B,
    steps: [...structuredClone(aShared), ...bLocal],
    refs: [{ idx: 0, data: parentReferenceBytes(aTraj, 3, A) }],
  });

  // Real B transcript files only contain local post-fork rows (step_index 4, 5).
  const childTp = writeChildTranscript(brain, B, [
    { step_index: 4, type: "USER_INPUT", status: "DONE", content: "child fork prompt" },
    { step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", content: "child fork answer" },
  ]);

  return {
    dir, profile, brain, conversations, settings, store,
    A, B, aTraj, bTraj, aShared, bLocal, childDbFile, childTp,
    first, postParent,
    input: {
      conversationId: B,
      rootConversationId: B,
      modelName: "gemini-helium-medium",
      transcriptPath: childTp,
      initialNumSteps: 5,
      invocationNum: 0,
      hookEventName: "PreInvocation",
    },
  };
}

test("grants verified pre-fork ingress from real DB layout when B transcript only has local rows", async t => {
  const f = await fixture(t);
  // Hook carries no parentConversationId or fork flag in AGY 1.6.3 ACP session/fork.
  app.observeForkLineage(f.input, f.store, f.settings, "pre-invocation");

  const lineage = f.store.getForkLineage(f.B);
  assert.ok(lineage, "expected lineage saved");
  assert.equal(lineage.parentId, f.A);
  assert.equal(lineage.boundary, 4);
  assert.deepEqual(lineage.grants, [{
    ownerId: f.A,
    refId: f.first.refId,
    sha256: f.first.sha256,
    metaSha256: f.first.metaSha256,
    step: 2,
  }]);
  assert.equal(f.store.getInheritedBlob(f.B, f.first.refId)?.rawText, f.first.rawText);
  assert.equal(f.store.getInheritedBlob(f.B, f.postParent.refId), undefined);

  // Later Hooks and added local steps never rewrite first-write lineage.
  app.observeForkLineage(
    { ...f.input, hookEventName: "PostToolUse", stepIdx: 6 },
    f.store,
    f.settings,
    "post-tool-use"
  );
  assert.deepEqual(f.store.getForkLineage(f.B), lineage);
});

async function officialFixture(t) {
  const f = await fixture(t);
  const rawText = "# spine-session " + f.A + "\nORIGINAL task definition";
  const refId = "cut:official_" + sha256Hex(rawText).slice(0, 24);
  const saved = f.store.saveBlob({
    conversationId: f.A, refId, rawText, kind: "cut", toolName: "native-compaction",
    meta: { officialBackup: true },
  });
  assert.ok(saved.ok);
  const summary = "Completed work. Quoted [shadow:official:111-00000000]";
  app.confirmOfficialBackup(f.store, f.A, refId, summary);
  const target = f.store.updateCheckpoint(f.A, s => s.officialBackups[0].target);
  const body = "<summary>" + summary + "</summary>";
  const checkpoint = concat(pbVarint(1, 23), pbVarint(4, 3), pbBytes(30, pbBytes(5, body)));
  for (const file of [path.join(f.conversations, f.A + ".db"), f.childDbFile]) {
    mutateDb(file, db => db.prepare("UPDATE steps SET step_type=23, step_payload=? WHERE idx=3").run(checkpoint));
  }
  return { f, refId, target, body };
}

test("a fork can read only an official backup paired with its inherited completed checkpoint", async t => {
  const { f, refId, target, body } = await officialFixture(t);
  app.observeForkLineage(f.input, f.store, f.settings, "pre-invocation");
  const grant = f.store.getForkLineage(f.B).grants.find(row => row.refId === refId);
  assert.equal(grant.officialTarget, target);
  const read = key => app.executeUpstreamContextTool("read", { conversationId: f.B, target: key }, f.store, f.settings);
  assert.match((await read(target)).text, /ORIGINAL task definition/);
  assert.ok((await read(refId)).isError);
  const find = () => app.executeUpstreamContextTool("find", {
    conversationId: f.B, queries: ["ORIGINAL task definition"],
  }, f.store, f.settings);
  assert.deepEqual(JSON.parse((await find()).text).archiveMatches.map(row => row.refId), [target]);
  assert.ok((await read("official:111-00000000")).isError);
  const text = "# Resuming from a compaction\nmetadata\n" + body + "\nend";
  const result = app.applyGeminiLocalCuts({
    session_id: f.B, contents: [{ role: "user", parts: [{ text }] }, { role: "user", parts: [{ text: "go" }] }],
  }, f.settings, f.store);
  assert.ok(result.payload.contents[0].parts[0].text.includes("[shadow:" + target + "]"));
  assert.ok((await read("fold:index")).text.includes(target));
  f.store.updateCheckpoint(f.A, state => { state.officialBackups[0].responseSha256 = "0".repeat(64); });
  assert.ok((await read(target)).isError);
  assert.doesNotMatch((await find()).text, /ORIGINAL task definition/);
});

test("v1.3.2 forks backfill only verified official grants across an unopened parent", async t => {
  const { f, refId, target } = await officialFixture(t);
  const childId = randomUUID();
  const trajectoryId = randomUUID();
  const parentDb = new DatabaseSync(f.childDbFile, { readOnly: true });
  const inherited = parentDb.prepare("SELECT * FROM steps WHERE idx < 4 ORDER BY idx").all();
  parentDb.close();
  writeConversationDb(path.join(f.conversations, childId + ".db"), {
    trajectoryId, cascadeId: childId,
    steps: [...inherited, makeStep(4, { trajId: trajectoryId, cascadeId: childId, type: 14, text: "resume" })],
    refs: [{ idx: 0, data: parentReferenceBytes(f.bTraj, 3, f.B) }],
  });
  const transcriptPath = writeChildTranscript(f.brain, childId, [{ step_index: 4, type: "USER_INPUT", content: "resume" }]);
  const original = { parentId: f.A, boundary: 4, grants: [] };
  assert.ok(f.store.saveForkLineage(f.B, original));
  assert.ok(f.store.saveForkLineage(childId, { ...original, parentId: f.B }));
  app.observeForkLineage({ conversationId: childId, transcriptPath }, f.store, f.settings, "session-start");
  for (const id of [f.B, childId]) {
    const grants = f.store.getForkLineage(id).grants;
    assert.deepEqual(grants.map(row => [row.refId, row.officialTarget, row.ownerId]), [[refId, target, f.A]]);
  }
  const result = await app.executeUpstreamContextTool("read", { conversationId: childId, target }, f.store, f.settings);
  assert.match(result.text, /ORIGINAL task definition/);
  assert.equal(f.store.saveForkLineage(f.B, original), false);
});

test("a malformed inherited checkpoint cannot discard verified tool results", async t => {
  const f = await fixture(t);
  for (const file of [path.join(f.conversations, f.A + ".db"), f.childDbFile]) {
    mutateDb(file, db => db.prepare("UPDATE steps SET step_type=23, step_payload=? WHERE idx=3").run(Buffer.from([0xff])));
  }
  app.observeForkLineage(f.input, f.store, f.settings, "pre-invocation");
  assert.deepEqual(f.store.getForkLineage(f.B).grants.map(row => row.refId), [f.first.refId]);
});

test("packaged PreToolUse and MCP resolve a fork without injected parent flags or transport identity", async t => {
  const f = await fixture(t);
  const bundle = path.join(root, "dist", "agy-live-compact.mjs");
  const env = {
    ...process.env,
    SPINE_SHADOW_DIR: f.settings.shadowDir,
    SPINE_AUTO_BRIDGE: "0",
    SPINE_STAND_DOWN: "0",
    SPINE_MODE: "penro",
  };
  function run(command, payload) {
    const output = execFileSync(process.execPath, ["--no-warnings", bundle, ...command], {
      env,
      input: JSON.stringify(payload) + "\n",
      encoding: "utf8",
      windowsHide: true,
      timeout: 20_000,
    });
    return JSON.parse(output);
  }
  function bind(args) {
    const result = run(["hook", "pre-tool-use"], {
      ...f.input,
      hookEventName: "pre-tool-use",
      toolCall: {
        id: randomUUID(),
        name: "mcp_agy-live-compact_spine_context",
        args: { ...args, toolSummary: "Read context" },
      },
    });
    assert.deepEqual(result, {});
  }
  function call(args) {
    const rpc = run(["mcp"], {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "context", arguments: args },
    });
    assert.equal(rpc.error, undefined);
    return rpc.result;
  }

  const before = { action: "read", target: f.first.refId, limit: 1 };
  bind(before);
  assert.deepEqual(f.store.getForkLineage(f.B)?.grants.map(g => g.refId), [f.first.refId]);
  const page = call(before);
  assert.notEqual(page.isError, true);
  assert.equal(JSON.parse(page.content[0].text).lines[0].text, "RAW alpha");
  assert.equal(call(before).isError, true);

  const after = { action: "read", target: f.postParent.refId };
  bind(after);
  assert.equal(call(after).isError, true);
  const query = { action: "find", queries: ["RAW alpha", "RAW post-parent"] };
  bind(query);
  const found = call(query);
  assert.notEqual(found.isError, true);
  assert.deepEqual(JSON.parse(found.content[0].text).archiveMatches.map(hit => hit.refId), [f.first.refId]);
});

test("supports PascalCase event names and event/hookEventName consistency", async t => {
  const f = await fixture(t);
  const startInput = { ...f.input, hookEventName: "SessionStart" };
  app.observeForkLineage(startInput, f.store, f.settings, "SessionStart");
  assert.ok(f.store.getForkLineage(f.B));

  const f2 = await fixture(t);
  app.observeForkLineage({ ...f2.input, hookEventName: "SessionStart" }, f2.store, f2.settings, "pre-invocation");
  assert.equal(f2.store.getForkLineage(f2.B), undefined);
});

test("excludes subagent trajectory_type=22, unsupported or mixed source, and explicit subagent Hook flags", async t => {
  const sub = await fixture(t);
  mutateDb(sub.childDbFile, db => db.prepare("UPDATE trajectory_meta SET trajectory_type = 22").run());
  app.observeForkLineage(sub.input, sub.store, sub.settings, "pre-invocation");
  assert.equal(sub.store.getForkLineage(sub.B), undefined);

  const subSource = await fixture(t);
  mutateDb(subSource.childDbFile, db => db.prepare("UPDATE trajectory_meta SET source = 99").run());
  app.observeForkLineage(subSource.input, subSource.store, subSource.settings, "pre-invocation");
  assert.equal(subSource.store.getForkLineage(subSource.B), undefined);

  const mixedChildSource = await fixture(t);
  mutateDb(mixedChildSource.childDbFile, db => db.prepare("UPDATE trajectory_meta SET source = 1").run());
  app.observeForkLineage(mixedChildSource.input, mixedChildSource.store, mixedChildSource.settings, "pre-invocation");
  assert.equal(mixedChildSource.store.getForkLineage(mixedChildSource.B), undefined);

  const mixedParentSource = await fixture(t);
  mutateDb(path.join(mixedParentSource.conversations, mixedParentSource.A + ".db"), db => db.prepare("UPDATE trajectory_meta SET source = 1").run());
  app.observeForkLineage(mixedParentSource.input, mixedParentSource.store, mixedParentSource.settings, "pre-invocation");
  assert.equal(mixedParentSource.store.getForkLineage(mixedParentSource.B), undefined);

  const appSubagent = await fixture(t);
  for (const dbFile of [path.join(appSubagent.conversations, appSubagent.A + ".db"), appSubagent.childDbFile]) {
    mutateDb(dbFile, db => db.prepare("UPDATE trajectory_meta SET source = 1, trajectory_type = 22").run());
  }
  app.observeForkLineage(appSubagent.input, appSubagent.store, appSubagent.settings, "pre-invocation");
  assert.equal(appSubagent.store.getForkLineage(appSubagent.B), undefined);

  const parentSub = await fixture(t);
  mutateDb(path.join(parentSub.conversations, parentSub.A + ".db"), db => {
    db.prepare("UPDATE trajectory_meta SET trajectory_type = 22").run();
  });
  app.observeForkLineage(parentSub.input, parentSub.store, parentSub.settings, "pre-invocation");
  assert.equal(parentSub.store.getForkLineage(parentSub.B), undefined);

  for (const marker of [{ origin: "subagent" }, { isSubagent: true }, { _meta: { origin: "subagent" } }]) {
    const marked = await fixture(t);
    app.observeForkLineage({ ...marked.input, ...marker }, marked.store, marked.settings, "pre-invocation");
    assert.equal(marked.store.getForkLineage(marked.B), undefined);
  }
});

test("remote source 18 replays verified Bridge cuts before a fork, never edits or later parent cuts", async t => {
  const f = await fixture(t);
  const { A, B, store, aTraj, bTraj } = f;
  const cfg = app.loadSettings({
    SPINE_SHADOW_DIR: f.settings.shadowDir, SPINE_MODE: "classic", SPINE_BILLING_MODE: "metered", SPINE_ENGINE: "cloud",
    SPINE_MIN_TOKENS: "1000", SPINE_KEEP_ROUNDS: "1", SPINE_KEEP_ROUND_TOKENS: "2000",
  });
  const user = text => ({ role: "user", parts: [{ text }] });
  const model = text => ({ role: "model", parts: [{ text }] });
  const pair = id => [
    { role: "model", parts: [{ functionCall: { name: "run_command", id, args: { command: "echo " + id } } }] },
    { role: "user", parts: [{ functionResponse: {
      name: "run_command", id, response: { output: ("line for " + id + "\n").repeat(5000) },
    } }] },
  ];
  const prefix = [user("task"), ...["a","b","c","d","e"].flatMap(pair), model("done")];
  const send = (id, contents, settings = cfg, now = Date.now()) => app.applyGeminiLocalCuts(
    { conversation_id: id, request: { contents } }, settings, store, "/v1internal:streamGenerateContent", now,
  );
  const parent = send(A, [...prefix, user("continue")]);
  assert.ok(parent.newCuts > 0, parent.skipReason);
  const forkAt = Date.now() + 2000;
  const shared = prefix.map((m, i) => makeStep(i, {
    trajId: aTraj, cascadeId: A, type: m.role === "model" ? 15 : i ? 132 : 14,
    text: m.parts[0].text ?? "", createdAt: forkAt,
  }));
  writeConversationDb(path.join(f.conversations, A + ".db"), {
    trajectoryId: aTraj, cascadeId: A, source: 18, steps: shared,
  });
  writeConversationDb(f.childDbFile, {
    trajectoryId: bTraj, cascadeId: B, source: 18,
    steps: [...shared, makeStep(shared.length, { trajId: bTraj, cascadeId: B, type: 101 })],
    refs: [{ idx: 0, data: parentReferenceBytes(aTraj, shared.length - 1, A) }],
  });
  app.observeForkLineage(f.input, store, f.settings, "pre-invocation");
  assert.equal(store.getForkLineage(B).boundary, shared.length);
  const childSettings = { ...cfg, localCut: false };
  const changed = structuredClone(prefix);
  changed[2].parts[0].functionResponse.response.output = "edited";
  assert.equal(send(B, changed, childSettings).replayedCuts, 0);
  assert.equal(store.getForkLineage(B).grants.filter(g => g.refId.startsWith("cut:")).length, 0);
  const child = send(B, [...prefix, user("fork only")], childSettings);
  assert.equal(child.replayedCuts, parent.newCuts);
  assert.deepEqual(child.payload.request.contents.slice(0, -1), parent.payload.request.contents.slice(0, -1));
  assert.deepEqual(child.payload.request.contents.at(-1), user("fork only"));
  assert.equal(store.listCuts(B).length, 0);
  const target = "cut:" + store.listCuts(A)[0].cutId;
  assert.ok(store.getInheritedBlob(B, target));
  const page = await app.executeUpstreamContextTool("read", { conversationId: B, target }, store, cfg);
  assert.equal(page.isError, undefined, page.text);
  assert.match(page.text, /line for/);
  const later = [...prefix, user("continue"), ...["f","g","h","i"].flatMap(pair), model("done"), user("again")];
  const parentLater = send(A, later, cfg, forkAt + 3000);
  assert.ok(parentLater.newCuts > 0, parentLater.skipReason);
  const next = send(B, later, childSettings);
  assert.equal(next.replayedCuts, parent.newCuts);
  assert.deepEqual(next.payload.request.contents.slice(-10), later.slice(-10));
  assert.equal(store.getInheritedBlob(B, "cut:" + store.listCuts(A).at(-1).cutId), undefined);
});

test("a remote fork can replay a receipted stage fold on its first Bridge request before Hooks", async t => {
  const f = await fixture(t);
  const { A, B, aTraj, bTraj, store } = f;
  const prior = process.env.GEMINI_HOME;
  process.env.GEMINI_HOME = f.dir;
  t.after(() => {
    if (prior === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = prior;
  });
  const cfg = app.loadSettings({
    SPINE_SHADOW_DIR: f.settings.shadowDir, SPINE_MODE: "penro", SPINE_ENGINE: "cloud",
    SPINE_CONTEXT_WINDOW: "21000", SPINE_BILLING_MODE: "metered",
  });
  const user = text => ({ role: "user", parts: [{ text }] });
  const pair = (id, output, name = "read_file", args = { Path: id + ".txt" }) => [
    { role: "model", parts: [{ functionCall: { name, id, args } }] },
    { role: "model", parts: [{ functionResponse: { name, id, response: { output } } }] },
  ];
  const send = (id, contents) => app.applyGeminiLocalCuts(
    { conversation_id: id, request: { contents } }, cfg, store, "/v1internal:streamGenerateContent",
    Date.now(), () => {}, undefined, "bridge"
  );
  const phase = [user("task"), ...["t1", "t2", "t3"].flatMap(id => pair(id, "evidence\n".repeat(3600))),
    { role: "model", parts: [{ text: "reviewed" }] }, user("next")];
  assert.ok((await send(A, phase)).stageFoldNoticeAttached);
  const first = JSON.parse(store.getSessionState(A).surfaceGroupsJson).find(group => group.tool);
  const args = { action: "fold", changes: [{ start_id: first.id, text: "Evidence reviewed." }] };
  const folded = await app.executeUpstreamContextTool("fold", { ...args, conversationId: A }, store, cfg);
  assert.equal(folded.isError, undefined, folded.text);
  const rows = [...phase, ...pair("ack", folded.text, "mcp_lc-probe_spine_context", args)];
  assert.equal((await send(A, rows)).stageFoldsBound, 1);
  const shared = rows.map((m, i) => makeStep(i, {
    trajId: aTraj, cascadeId: A, type: m.parts[0].functionResponse ? 132 : m.role === "model" ? 15 : 14,
    createdAt: Date.now() + 2000,
  }));
  writeConversationDb(path.join(f.conversations, A + ".db"), {
    trajectoryId: aTraj, cascadeId: A, source: 18, steps: shared,
  });
  writeConversationDb(f.childDbFile, {
    trajectoryId: bTraj, cascadeId: B, source: 18,
    steps: [...shared, makeStep(shared.length, { trajId: bTraj, cascadeId: B, type: 101 })],
    refs: [{ idx: 0, data: parentReferenceBytes(aTraj, shared.length - 1, A) }],
  });
  const child = await send(B, [...rows, user("child task")]);
  assert.equal(child.replayedCuts, 1);
  assert.match(JSON.stringify(child.payload), /Evidence reviewed\./);
  const grant = store.getForkLineage(B).grants.find(g => g.refId.startsWith("fold:"));
  assert.ok(grant);
  const page = await app.executeUpstreamContextTool("read", { conversationId: B, target: grant.refId }, store, cfg);
  assert.equal(page.isError, undefined, page.text);
  assert.match(page.text, /evidence/);
  const edited = structuredClone(rows);
  edited.at(-1).parts[0].functionResponse.response.output = "cancelled";
  assert.equal((await send(B, edited)).replayedCuts, 0);
  assert.equal((await send(B, rows)).replayedCuts, 1);
});

test("native App source=1 fork with type=101 boundary marker grants only pre-fork archives", async t => {
  const f = await fixture(t);
  mutateDb(path.join(f.conversations, f.A + ".db"), db => db.prepare("UPDATE trajectory_meta SET source = 1").run());
  // App's "Fork in Current Folder" writes a type=101 marker as the first local
  // step at idx==boundary (provenance already switched to B), and its child
  // transcript_full.jsonl includes the inherited prefix rows.
  const appLocal = [
    makeStep(4, { trajId: f.bTraj, cascadeId: f.B, type: 101, status: 3, text: "Conversation Forked" }),
    makeStep(5, { trajId: f.bTraj, cascadeId: f.B, type: 14, text: "child fork prompt" }),
    makeStep(6, { trajId: f.bTraj, cascadeId: f.B, type: 15, text: "child fork answer" }),
  ];
  writeConversationDb(f.childDbFile, {
    trajectoryId: f.bTraj,
    cascadeId: f.B,
    source: 1,
    steps: [...structuredClone(f.aShared), ...appLocal],
    refs: [{ idx: 0, data: parentReferenceBytes(f.aTraj, 3, f.A) }],
  });
  const tp = writeChildTranscript(f.brain, f.B, [
    ...f.aShared.map(s => ({ step_index: s.idx, type: "USER_INPUT", status: "DONE", content: "inherited" })),
    { step_index: 4, type: "SYSTEM_MESSAGE", status: "DONE", content: "Conversation Forked" },
  ]);
  app.observeForkLineage(
    { ...f.input, transcriptPath: tp, initialNumSteps: 5 },
    f.store,
    f.settings,
    "pre-invocation"
  );

  const lineage = f.store.getForkLineage(f.B);
  assert.ok(lineage, "expected native App fork lineage");
  assert.equal(lineage.parentId, f.A);
  assert.equal(lineage.boundary, 4);
  assert.deepEqual(lineage.grants.map(g => [g.ownerId, g.refId, g.step]), [[f.A, f.first.refId, 2]]);
  assert.equal(f.store.getInheritedBlob(f.B, f.first.refId)?.rawText, f.first.rawText);
  assert.equal(f.store.getInheritedBlob(f.B, f.postParent.refId), undefined);
});

test("requires non-empty exact parent_references and aligned child/parent trajectory_meta", async t => {
  const noRef = await fixture(t);
  mutateDb(noRef.childDbFile, db => db.prepare("DELETE FROM parent_references").run());
  app.observeForkLineage(noRef.input, noRef.store, noRef.settings, "pre-invocation");
  assert.equal(noRef.store.getForkLineage(noRef.B), undefined);

  const badConstant = await fixture(t);
  mutateDb(badConstant.childDbFile, db => {
    const data = Buffer.from(db.prepare("SELECT data FROM parent_references WHERE idx=0").get().data);
    // Replace tag 0x18 0x04 (field 3 = 4) with field 3 = 5.
    const text = data.toString("hex");
    const idx = text.indexOf("1804");
    data[idx / 2 + 1] = 5;
    db.prepare("UPDATE parent_references SET data = ? WHERE idx=0").run(data);
  });
  app.observeForkLineage(badConstant.input, badConstant.store, badConstant.settings, "pre-invocation");
  assert.equal(badConstant.store.getForkLineage(badConstant.B), undefined);

  const extraRow = await fixture(t);
  mutateDb(extraRow.childDbFile, db => {
    db.prepare("INSERT INTO parent_references (idx, data) SELECT 1, data FROM parent_references WHERE idx=0").run();
  });
  app.observeForkLineage(extraRow.input, extraRow.store, extraRow.settings, "pre-invocation");
  assert.equal(extraRow.store.getForkLineage(extraRow.B), undefined);

  const badCascade = await fixture(t);
  mutateDb(badCascade.childDbFile, db => {
    db.prepare("UPDATE trajectory_meta SET cascade_id = ?").run(randomUUID());
  });
  app.observeForkLineage(badCascade.input, badCascade.store, badCascade.settings, "pre-invocation");
  assert.equal(badCascade.store.getForkLineage(badCascade.B), undefined);

  const rootIsParent = await fixture(t);
  app.observeForkLineage(
    { ...rootIsParent.input, rootConversationId: rootIsParent.A },
    rootIsParent.store,
    rootIsParent.settings,
    "pre-invocation"
  );
  assert.equal(rootIsParent.store.getForkLineage(rootIsParent.B), undefined);

  const conflictingParent = await fixture(t);
  const otherId = randomUUID();
  app.observeForkLineage(
    { ...conflictingParent.input, parentConversationId: otherId },
    conflictingParent.store,
    conflictingParent.settings,
    "pre-invocation"
  );
  assert.equal(conflictingParent.store.getForkLineage(conflictingParent.B), undefined);
});

test("enforces exact inherited byte prefix, field20 provenance switch, and boundary=field2+1", async t => {
  // Forged larger field2 cannot extend boundary into child-local steps.
  const tooLarge = await fixture(t);
  mutateDb(tooLarge.childDbFile, db => {
    db.prepare("UPDATE parent_references SET data = ? WHERE idx=0")
      .run(parentReferenceBytes(tooLarge.aTraj, 5, tooLarge.A));
  });
  app.observeForkLineage(tooLarge.input, tooLarge.store, tooLarge.settings, "pre-invocation");
  assert.equal(tooLarge.store.getForkLineage(tooLarge.B), undefined);

  // Shrunk field2 fails because row at claimed boundary still has ancestor provenance.
  const tooSmall = await fixture(t);
  mutateDb(tooSmall.childDbFile, db => {
    db.prepare("UPDATE parent_references SET data = ? WHERE idx=0")
      .run(parentReferenceBytes(tooSmall.aTraj, 2, tooSmall.A));
  });
  app.observeForkLineage(tooSmall.input, tooSmall.store, tooSmall.settings, "pre-invocation");
  assert.equal(tooSmall.store.getForkLineage(tooSmall.B), undefined);

  // Single-byte payload divergence inside 0..field2 refuses lineage.
  const tampered = await fixture(t);
  mutateDb(tampered.childDbFile, db => {
    const row = db.prepare("SELECT step_payload FROM steps WHERE idx=2").get();
    const next = Buffer.from(row.step_payload);
    next[next.length - 1] ^= 1;
    db.prepare("UPDATE steps SET step_payload = ? WHERE idx=2").run(next);
  });
  app.observeForkLineage(tampered.input, tampered.store, tampered.settings, "pre-invocation");
  assert.equal(tampered.store.getForkLineage(tampered.B), undefined);

  // Provenance ordinal mismatch (field20.2 != idx) refuses lineage.
  const wrongPos = await fixture(t);
  mutateDb(wrongPos.childDbFile, db => {
    // Replace the single varint position byte for idx 1 (0x10 0x01) in metadata.
    const meta = Buffer.from(db.prepare("SELECT metadata FROM steps WHERE idx=1").get().metadata);
    const hex = meta.toString("hex");
    const at = hex.lastIndexOf("1001");
    meta[at / 2 + 1] = 9;
    db.prepare("UPDATE steps SET metadata = ? WHERE idx=1").run(meta);
  });
  app.observeForkLineage(wrongPos.input, wrongPos.store, wrongPos.settings, "pre-invocation");
  assert.equal(wrongPos.store.getForkLineage(wrongPos.B), undefined);
});

test("rejects preview digest, position, and wrong-block mismatches and never trusts pointers or model args", async t => {
  const legacy = await fixture(t);
  // Legacy archive without previewSha256: overwrite meta_json of a second archive and place at shared step.
  const legacyRaw = "legacy raw text";
  const legacyPreview = "legacy preview [shadow:ingress:call_legacy]";
  legacy.store.saveBlob({
    refId: "ingress:call_legacy",
    conversationId: legacy.A,
    kind: "ingress",
    toolName: "read_file",
    rawText: legacyRaw,
    meta: { stepIdx: 1, resultFrom: 1, preview: legacyPreview },
  });
  const legacyStep = makeStep(1, {
    trajId: legacy.aTraj, cascadeId: legacy.A, type: 132, callId: "call_legacy", text: legacyPreview,
  });
  // Give B its own planner at 1? No, keep prefix byte-identical by replacing both A and B idx=1.
  mutateDb(path.join(legacy.conversations, legacy.A + ".db"), db => {
    db.prepare("UPDATE steps SET step_type=132, metadata=?, step_payload=? WHERE idx=1")
      .run(legacyStep.metadata, legacyStep.step_payload);
  });
  mutateDb(legacy.childDbFile, db => {
    db.prepare("UPDATE steps SET step_type=132, metadata=?, step_payload=? WHERE idx=1")
      .run(legacyStep.metadata, legacyStep.step_payload);
  });
  app.observeForkLineage(legacy.input, legacy.store, legacy.settings, "pre-invocation");
  assert.ok(legacy.store.getForkLineage(legacy.B));
  assert.equal(legacy.store.getInheritedBlob(legacy.B, "ingress:call_legacy"), undefined);
  assert.ok(legacy.store.getInheritedBlob(legacy.B, legacy.first.refId));

  const badMetaHash = await fixture(t);
  // previewSha256 syntactically valid but does not hash preview.
  badMetaHash.store.saveBlob({
    refId: "ingress:call_bad_hash",
    conversationId: badMetaHash.A,
    kind: "ingress",
    toolName: "read_file",
    rawText: "raw body",
    meta: { stepIdx: 1, resultFrom: 1, preview: "p", previewSha256: "0".repeat(64) },
  });
  for (const file of [path.join(badMetaHash.conversations, badMetaHash.A + ".db"), badMetaHash.childDbFile]) {
    mutateDb(file, db => {
      const s = makeStep(1, { trajId: badMetaHash.aTraj, cascadeId: badMetaHash.A, type: 132, callId: "call_bad_hash", text: "p" });
      db.prepare("UPDATE steps SET step_type=132, metadata=?, step_payload=? WHERE idx=1").run(s.metadata, s.step_payload);
    });
  }
  app.observeForkLineage(badMetaHash.input, badMetaHash.store, badMetaHash.settings, "pre-invocation");
  assert.equal(badMetaHash.store.getInheritedBlob(badMetaHash.B, "ingress:call_bad_hash"), undefined);

  // Model tool args and quoted pointers never create lineage without DB fork evidence.
  const argsOnly = await fixture(t);
  mutateDb(argsOnly.childDbFile, db => db.prepare("DELETE FROM parent_references").run());
  app.observeForkLineage({
    ...argsOnly.input,
    toolCall: { id: "t1", name: "context", args: { conversationId: argsOnly.A, parentConversationId: argsOnly.A, fork: true } },
  }, argsOnly.store, argsOnly.settings, "pre-tool-use");
  assert.equal(argsOnly.store.getForkLineage(argsOnly.B), undefined);
});

test("rejects forged transcript paths, cross-session paths, missing DB, and standDown", async t => {
  const noChildId = await fixture(t);
  const withoutId = { ...noChildId.input };
  delete withoutId.conversationId;
  app.observeForkLineage(withoutId, noChildId.store, noChildId.settings, "pre-invocation");
  assert.equal(noChildId.store.getForkLineage(noChildId.B), undefined);

  const wrongPath = await fixture(t);
  const aTp = writeChildTranscript(wrongPath.brain, wrongPath.A, []);
  app.observeForkLineage(
    { ...wrongPath.input, transcriptPath: aTp },
    wrongPath.store,
    wrongPath.settings,
    "pre-invocation"
  );
  assert.equal(wrongPath.store.getForkLineage(wrongPath.B), undefined);

  const outsideProfile = await fixture(t);
  const fakeLogs = path.join(outsideProfile.dir, "other", "brain", outsideProfile.B, ".system_generated", "logs");
  fs.mkdirSync(fakeLogs, { recursive: true });
  const fakeTp = path.join(fakeLogs, "transcript_full.jsonl");
  fs.copyFileSync(outsideProfile.childTp, fakeTp);
  app.observeForkLineage(
    { ...outsideProfile.input, transcriptPath: fakeTp },
    outsideProfile.store,
    outsideProfile.settings,
    "pre-invocation"
  );
  assert.equal(outsideProfile.store.getForkLineage(outsideProfile.B), undefined);

  const missingDb = await fixture(t);
  fs.unlinkSync(missingDb.childDbFile);
  app.observeForkLineage(missingDb.input, missingDb.store, missingDb.settings, "pre-invocation");
  assert.equal(missingDb.store.getForkLineage(missingDb.B), undefined);

  const standDown = await fixture(t);
  app.observeForkLineage(standDown.input, standDown.store, { standDown: true }, "pre-invocation");
  assert.equal(standDown.store.getForkLineage(standDown.B), undefined);
});

test("fork raw grants require the exact shared tool result, unique ID and matching Hook step", async t => {
  const original = "exact raw\n第二行";
  const preview = "excerpt\n[shadow:ingress:raw_call]\n[Live Compact ingress preview: ...]";
  for (const [label, text, body, stepIdx, granted] of [
    ["Hook", original, original, 3, true],
    ["Bridge", original, original, undefined, true],
    ["wrong step", original, original, 2, false],
    ["different bytes", original, original + "\n", 3, false],
    ["pointer", "[shadow:raw:raw_call]", original, 3, false],
    ["preview", preview, preview, 3, false],
    ["duplicate", original, original, 3, false],
  ]) {
    const f = await fixture(t);
    const callId = label === "duplicate" ? f.first.callId : "raw_call";
    const refId = "raw:" + callId;
    assert.ok(f.store.saveBlob({
      conversationId: f.A, refId, kind: "cut", toolName: "read_file",
      rawText: body, meta: { rawToolResult: true, stepIdx },
    }).ok);
    const row = makeStep(3, { trajId: f.aTraj, cascadeId: f.A, type: 132, callId, text });
    for (const file of [path.join(f.conversations, f.A + ".db"), f.childDbFile]) {
      mutateDb(file, db => db.prepare("UPDATE steps SET step_type=132, metadata=?, step_payload=? WHERE idx=3")
        .run(row.metadata, row.step_payload));
    }
    app.observeForkLineage(f.input, f.store, f.settings, "pre-invocation");
    const grants = f.store.getForkLineage(f.B).grants;
    assert.equal(grants.some(g => g.refId === refId && g.step === 3), granted, label);
    assert.equal(f.store.getInheritedBlob(f.B, refId)?.rawText, granted ? body : undefined, label);
    if (label === "duplicate") assert.deepEqual(grants, []);
    else assert.ok(grants.some(g => g.refId === f.first.refId));
  }
});

test("Bridge-sourced ingress uses toolCallId, exact preview hash, and shared bytes without DB stepIdx equality", async t => {
  const f = await fixture(t);
  const bridgeRaw = "bridge original body\n".repeat(200);
  const bridgePreview = "bridge preview [shadow:ingress:call_bridge] token=xyz";
  const bridgeRef = "ingress:call_bridge";
  f.store.saveBlob({
    refId: bridgeRef,
    conversationId: f.A,
    kind: "ingress",
    toolName: "read_file",
    rawText: bridgeRaw,
    meta: { source: "bridge", resultFrom: 1, preview: bridgePreview, previewSha256: sha256Hex(bridgePreview) },
  });
  const bridgeStep = makeStep(3, {
    trajId: f.aTraj, cascadeId: f.A, type: 132, callId: "call_bridge", text: bridgePreview,
  });
  for (const file of [path.join(f.conversations, f.A + ".db"), f.childDbFile]) {
    mutateDb(file, db => {
      db.prepare("UPDATE steps SET step_type=132, metadata=?, step_payload=? WHERE idx=3")
        .run(bridgeStep.metadata, bridgeStep.step_payload);
    });
  }
  app.observeForkLineage(f.input, f.store, f.settings, "pre-invocation");
  const lineage = f.store.getForkLineage(f.B);
  assert.ok(lineage?.grants.some(g => g.refId === bridgeRef && g.step === 3));
  assert.equal(f.store.getInheritedBlob(f.B, bridgeRef)?.rawText, bridgeRaw);
});

test("an inherited result must have a unique call ID and quoted user text cannot establish a checkpoint", async t => {
  const f = await fixture(t);
  const quoted = "summary [shadow:fold:quoted]";
  const saved = f.store.saveBlob({
    refId: "fold:quoted",
    conversationId: f.A,
    kind: "fold",
    toolName: "live_compact_context:fold",
    rawText: "fold original",
    meta: { catalog: quoted },
  });
  assert.equal(saved.ok, true);
  const prompt = makeStep(0, { trajId: f.aTraj, cascadeId: f.A, type: 14, text: quoted });
  const duplicate = makeStep(3, {
    trajId: f.aTraj, cascadeId: f.A, type: 132, callId: f.first.callId, text: "another result",
  });
  for (const file of [path.join(f.conversations, f.A + ".db"), f.childDbFile]) {
    mutateDb(file, db => {
      const replace = db.prepare("UPDATE steps SET step_type=?, metadata=?, step_payload=? WHERE idx=?");
      for (const row of [prompt, duplicate]) replace.run(row.step_type, row.metadata, row.step_payload, row.idx);
    });
  }
  app.observeForkLineage(f.input, f.store, f.settings, "pre-invocation");
  assert.deepEqual(f.store.getForkLineage(f.B)?.grants, []);
});

test("6-step inherited prefix with post-fork parent continuation yields exact boundary and pre-fork grants", async t => {
  const f = await fixture(t);
  // Build A with 8 steps (0..5 shared, 6..7 post-fork) and B4 with local 6..7.
  const extraA = [
    ...f.aShared,
    makeStep(4, { trajId: f.aTraj, cascadeId: f.A, type: 14, text: "A turn 2 prompt" }),
    makeStep(5, { trajId: f.aTraj, cascadeId: f.A, type: 15, text: "A turn 2 reply" }),
  ];
  const aFull = [
    ...extraA,
    makeStep(6, { trajId: f.aTraj, cascadeId: f.A, type: 14, text: "AFTER-FORK-PARENT-ONLY" }),
    makeStep(7, { trajId: f.aTraj, cascadeId: f.A, type: 15, text: "parent after reply" }),
  ];
  const bLocal = [
    makeStep(6, { trajId: f.bTraj, cascadeId: f.B, type: 14, text: "B own prompt" }),
    makeStep(7, { trajId: f.bTraj, cascadeId: f.B, type: 15, text: "B own reply" }),
  ];
  writeConversationDb(path.join(f.conversations, f.A + ".db"), { trajectoryId: f.aTraj, cascadeId: f.A, steps: aFull });
  writeConversationDb(f.childDbFile, {
    trajectoryId: f.bTraj,
    cascadeId: f.B,
    steps: [...extraA, ...bLocal],
    refs: [{ idx: 0, data: parentReferenceBytes(f.aTraj, 5, f.A) }],
  });
  writeChildTranscript(f.brain, f.B, [
    { step_index: 6, type: "USER_INPUT", status: "DONE", content: "B own prompt" },
    { step_index: 7, type: "PLANNER_RESPONSE", status: "DONE", content: "B own reply" },
  ]);
  app.observeForkLineage(
    { ...f.input, initialNumSteps: 7, invocationNum: 0 },
    f.store,
    f.settings,
    "pre-invocation"
  );
  const lineage = f.store.getForkLineage(f.B);
  assert.ok(lineage);
  assert.equal(lineage.boundary, 6);
  assert.deepEqual(lineage.grants.map(g => [g.refId, g.step]), [[f.first.refId, 2]]);
});

test("cut/fold cards and grandchild pass-through preserve original owner and exact step", async t => {
  const f = await fixture(t);
  const cutId = "c_123456abcdef";
  const cutRef = `cut:${cutId}`;
  const cardText = `Spine checkpoint summary [shadow:cut:${cutId}] body`;
  const cutWrite = f.store.saveCutWithBlobs({
    cutId,
    conversationKey: f.A,
    startMsgFp: "a",
    endMsgFp: "b",
    cardText,
    pointerOnly: false,
    savedTokens: 50,
    rewriteTokens: 5,
    triggerType: "mid-turn",
    stepEndSeq: 3,
    createdAt: Date.now(),
  }, [{
    refId: cutRef,
    conversationId: f.A,
    kind: "cut",
    toolName: "read_file",
    rawText: "# spine-session " + f.A + "\ncut backup body",
    meta: { cutId },
  }]);
  assert.equal(cutWrite.ok, true, cutWrite.reason);

  // Put cut card in inherited row 3 (still byte-identical between A and B).
  const cutStep = makeStep(3, { trajId: f.aTraj, cascadeId: f.A, type: 15, text: cardText });
  for (const file of [path.join(f.conversations, f.A + ".db"), f.childDbFile]) {
    mutateDb(file, db => {
      db.prepare("UPDATE steps SET metadata=?, step_payload=? WHERE idx=3").run(cutStep.metadata, cutStep.step_payload);
    });
  }
  app.observeForkLineage(f.input, f.store, f.settings, "pre-invocation");
  const bLineage = f.store.getForkLineage(f.B);
  assert.ok(bLineage?.grants.some(g => g.refId === cutRef && g.ownerId === f.A && g.step === 3));

  // A parent-local copy with the same ID and preview cannot replace A's original step.
  const local = f.store.saveBlob({
    refId: f.first.refId,
    conversationId: f.B,
    kind: "ingress",
    toolName: "read_file",
    rawText: "local copy",
    meta: { source: "bridge", resultFrom: 1, preview: f.first.preview, previewSha256: sha256Hex(f.first.preview) },
  });
  assert.equal(local.ok, true);

  // G forks from B (grandchild); B's inherited A rows still carry A provenance,
  // which is neither B nor G, and G's first local row at idx=4 carries G IDs.
  const G = randomUUID();
  const gTraj = randomUUID();
  const bDb = new DatabaseSync(path.join(f.conversations, f.B + ".db"), { readOnly: true });
  const bInherited = bDb.prepare("SELECT * FROM steps WHERE idx < 4 ORDER BY idx").all();
  bDb.close();
  const gLocal = [
    makeStep(4, { trajId: gTraj, cascadeId: G, type: 14, text: "G prompt" }),
    makeStep(5, { trajId: gTraj, cascadeId: G, type: 15, text: "G reply" }),
  ];
  writeConversationDb(path.join(f.conversations, G + ".db"), {
    trajectoryId: gTraj,
    cascadeId: G,
    steps: [...bInherited, ...gLocal],
    refs: [{ idx: 0, data: parentReferenceBytes(f.bTraj, 3, f.B) }],
  });
  const gTp = writeChildTranscript(f.brain, G, [{ step_index: 4, type: "USER_INPUT", status: "DONE", content: "G prompt" }]);
  app.observeForkLineage({ conversationId: G, transcriptPath: gTp, hookEventName: "SessionStart" }, f.store, f.settings, "SessionStart");

  const gLineage = f.store.getForkLineage(G);
  assert.ok(gLineage);
  assert.equal(gLineage.parentId, f.B);
  assert.equal(gLineage.boundary, 4);
  assert.ok(gLineage.grants.some(g => g.refId === f.first.refId && g.ownerId === f.A && g.step === 2));
  assert.ok(gLineage.grants.some(g => g.refId === cutRef && g.ownerId === f.A && g.step === 3));
  assert.equal(f.store.getInheritedBlob(G, f.first.refId)?.rawText, f.first.rawText);
});
