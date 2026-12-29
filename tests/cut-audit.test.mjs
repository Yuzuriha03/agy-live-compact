import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildHost } from "../scripts/build.mjs";
import {
  applyGeminiLocalCuts,
  loadSettings,
  openSpineStore,
} from "../dist/agy-live-compact.mjs";

async function loadProjection() {
  const built = await buildHost({
    entryPoints: [path.resolve("src/cutter/gemini-surface-session.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  return import("data:text/javascript;base64," + Buffer.from(built.outputFiles[0].text).toString("base64"));
}

const projection = await loadProjection();

async function withStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cut-audit-"));
  const store = await openSpineStore(dir);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  });
  return store;
}

function toolRound(index, { name = "read_file", args, output } = {}) {
  const id = "call_" + index;
  const tool = { id, name };
  return [
    { role: "model", parts: [{ functionCall: { ...tool, args: args ?? { Path: "src/file_" + index + ".ts" } } }] },
    { role: "user", parts: [{ functionResponse: { ...tool, response: { output: output ?? "const value = " + index + "\n" + "line\n".repeat(1800) } } }] },
  ];
}

test("parallel function responses pair by ID rather than arrival order", () => {
  const contents = [
    { role: "user", parts: [{ text: "Read both files." }] },
    {
      role: "model",
      parts: [
        { functionCall: { id: "c_a", name: "read_file", args: { Path: "a.ts" } } },
        { functionCall: { id: "c_b", name: "read_file", args: { Path: "b.ts" } } },
      ],
    },
    {
      role: "user",
      parts: [
        { functionResponse: { id: "c_b", name: "read_file", response: { output: "B" } } },
        { functionResponse: { id: "c_a", name: "read_file", response: { output: "A" } } },
      ],
    },
  ];
  const paired = projection.pairToolResponses(contents);
  assert.equal(paired.responseCallByPart.get("2:0").id, "c_b");
  assert.equal(paired.responseCallByPart.get("2:1").id, "c_a");

  const view = projection.createGeminiDshSession(contents, "parallel");
  const results = view.events.filter((event) => event.type === "tool/result");
  assert.equal(results.length, 2);
  assert.deepEqual(results.map((event) => event.data.message.toolCallId), ["c_b", "c_a"]);
  // The underscore methods report *unbalanced*, mirroring the host pairing predicate.
  assert.equal(view.session._indexEventAfterUnbalanced(results[0].seq), true, "cannot cut inside a parallel tool batch");
  assert.equal(view.session._indexEventAfterUnbalanced(results[1].seq), false, "can cut once the batch closes");
  assert.equal(view.session._indexEventBeforeUnbalanced(results[1].seq), true, "cannot start a cut at the second result of a pair");
});

test("host system envelopes and plugin notices do not become genuine user boundaries", () => {
  const contents = [
    { role: "user", parts: [{ text: "<SYSTEM_MESSAGE>workspace rule</SYSTEM_MESSAGE>" }] },
    { role: "user", parts: [{ text: "Fix parser." }] },
    ...toolRound(1),
    { role: "user", parts: [{ text: "<live_compact_notice>Completed ranges: r000002</live_compact_notice>" }] },
    ...toolRound(2),
    ...toolRound(3),
  ];
  const view = projection.createGeminiDshSession(contents, "notices");
  // Call upstream classifier indirectly via selectNewestChunk: host system envelope
  // must be recognized by source metadata rather than cut as a user prompt.
  assert.equal(view.session.eventAt(1).type, "user/message");
  assert.equal(view.session.eventAt(1).data.source.kind, "runtime-context");
});

test("tool names and PascalCase arguments normalize for upstream long-read policy", () => {
  assert.equal(projection.canonicalToolName("read_file"), "read");
  assert.equal(projection.canonicalToolName("view_file"), "read");
  assert.equal(projection.canonicalToolName("run_command"), "bash");
  const args = projection.canonicalToolArgs({ Path: "src/a.ts", CommandLine: "npm test" });
  assert.equal(args.path, "src/a.ts");
  assert.equal(args.file_path, "src/a.ts");
  assert.equal(args.command, "npm test");
});

test("local urgent maintenance drains only completed recoverable history before the current task", async t => {
  const store = await withStore(t);
  const settings = loadSettings({
    SPINE_SHADOW_DIR: path.dirname(store.dbPath), SPINE_ENGINE: "local", SPINE_BILLING_MODE: "metered",
    SPINE_MIN_TOKENS: "20000", SPINE_KEEP_ROUNDS: "1",
    SPINE_INGRESS_OFFLOAD: "0", SPINE_STAGE_FOLD: "0",
  });
  const user = text => ({ role: "user", parts: [{ text }] });
  const answer = text => ({ role: "model", parts: [{ text }] });
  const earlier = [user("previous task"), ...[1, 2, 3, 4].flatMap(n => toolRound(n, {
    name: "run_command", output: ("worker " + n + " log line\n").repeat(3400),
  }))];
  const latest = [user("current task"), ...toolRound(5, { name: "run_command", output: "finished" }),
    answer("All done."), user("next task")];
  // The urgent line starts the drain, but both recent turns remain
  // protected until the separate window pressure line is reached.
  const recent = [...earlier, answer("Reviewed."), ...latest];
  const protectedTurns = applyGeminiLocalCuts({ session_id: "recent", contents: recent }, settings, store);
  assert.equal(protectedTurns.newCuts, 0);
  assert.equal(protectedTurns.skipReason, "tail-only");
  assert.deepEqual(protectedTurns.payload.contents, recent);
  const current = [user("review summary"), answer("Summary confirmed."), ...latest];
  const run = (session_id, history) => applyGeminiLocalCuts({ session_id, contents: [...history, ...current] }, settings, store);
  const completed = run("closed", [...earlier, answer("Reviewed.")]);
  assert.ok(completed.newCuts > 0, completed.skipReason);
  assert.deepEqual(completed.payload.contents.slice(-current.length), current);
  assert.ok(store.getScopedBlob("raw:call_1", "closed", false));
  assert.equal(run("interrupted", earlier).newCuts, 0);
  assert.equal(run("explicit-interruption", [...earlier, { ...answer("partial"), interrupted: true }]).newCuts, 0);
  const noResultId = structuredClone(earlier);
  for (const message of noResultId) {
    if (message.parts[0].functionResponse) delete message.parts[0].functionResponse.id;
  }
  assert.ok(run("paired-by-name", [...noResultId, answer("Reviewed.")]).newCuts > 0);
  assert.ok(store.getScopedBlob("raw:call_1", "paired-by-name", false));
  assert.equal(store.getScopedBlob("raw:run_command", "paired-by-name", false), undefined);
  const replay = run("closed", [...earlier, answer("Reviewed.")]);
  assert.equal(replay.replayedCuts, completed.newCuts);
  assert.deepEqual(replay.payload, completed.payload);
});

test("a trailing reminder cannot turn an incomplete parallel tool step into a turn-end cut", async t => {
  const store = await withStore(t);
  const settings = loadSettings({
    SPINE_SHADOW_DIR: path.dirname(store.dbPath), SPINE_ENGINE: "cloud", SPINE_MIN_TOKENS: "20000", SPINE_KEEP_ROUNDS: "1",
    SPINE_INGRESS_OFFLOAD: "0", SPINE_STAGE_FOLD: "0",
  });
  const [call, response] = toolRound(4);
  call.parts.push(toolRound(5)[0].parts[0]);
  const contents = [{ role: "user", parts: [{ text: "go" }] },
    ...[1, 2, 3].flatMap(i => toolRound(i, { output: "line\n".repeat(14500) })),
    call, response, { role: "user", parts: [{ text: "<SYSTEM_MESSAGE>clock</SYSTEM_MESSAGE>" }] }];
  const result = applyGeminiLocalCuts({ session_id: "incomplete", contents }, settings, store);
  assert.equal(result.skipReason, "incomplete-tool-round");
  assert.equal(result.newCuts, 0);
  assert.deepEqual(result.payload.contents, contents);
  const withNotice = [...contents, { role: "user", parts: [{ text: "<live_compact_notice>Fold</live_compact_notice>" }] }];
  const repeated = applyGeminiLocalCuts({ session_id: "incomplete", contents: withNotice }, settings, store);
  assert.equal(repeated.skipReason, "incomplete-tool-round");
  assert.deepEqual(repeated.payload.contents, withNotice);
});

test("identical anonymous tool rounds retain separate cuts and replay at their original positions", async t => {
  const store = await withStore(t);
  const settings = loadSettings({
    SPINE_SHADOW_DIR: path.dirname(store.dbPath), SPINE_ENGINE: "local", SPINE_BILLING_MODE: "metered", SPINE_KEEP_ROUNDS: "1",
    SPINE_MIN_TOKENS: "1000", SPINE_INGRESS_OFFLOAD: "0", SPINE_STAGE_FOLD: "0",
  });
  for (const count of [2800, 3700]) {
    const id = "anonymous-" + count;
    const pair = toolRound(1, { name: "run_command", output: "worker 1 log line\n".repeat(count) });
    delete pair[0].parts[0].functionCall.id;
    delete pair[1].parts[0].functionResponse.id;
    const contents = [
      { role: "user", parts: [{ text: "task" }] }, ...Array(4).fill(pair).flat(),
      { role: "model", parts: [{ text: "done" }] }, { role: "user", parts: [{ text: "next" }] },
    ];
    const run = () => applyGeminiLocalCuts({ session_id: id, contents }, settings, store);
    const initial = run();
    assert.ok(initial.newCuts > 0, initial.skipReason);
    assert.equal(store.listCuts(id).length, initial.newCuts);
    const replay = run();
    assert.equal(replay.replayedCuts, initial.newCuts);
    assert.equal(replay.afterTokens, initial.afterTokens);
    assert.deepEqual(replay.payload, initial.payload);
    const steps = () => JSON.parse(store.getSessionState(id).penroStateJson).steps;
    const initialSteps = steps();
    const projected = applyGeminiLocalCuts(initial.payload, settings, store);
    assert.equal(projected.replayedCuts, 0);
    assert.equal(projected.newCuts, 0);
    assert.deepEqual(projected.payload, initial.payload);
    assert.equal(steps(), initialSteps);
    assert.deepEqual(run().payload, initial.payload);
    assert.equal(steps(), initialSteps);
    const suffix = toolRound(8, { output: "latest" });
    const clock = { role: "user", parts: [{ text: "<EPHEMERAL_MESSAGE>clock</EPHEMERAL_MESSAGE>" }] };
    for (const prefix of [initial.payload.contents, contents]) {
      applyGeminiLocalCuts({ session_id: id, contents: [clock, ...prefix] }, settings, store);
      assert.equal(steps(), initialSteps);
    }
    for (const prefix of [initial.payload.contents, contents, initial.payload.contents]) {
      const extended = applyGeminiLocalCuts({ session_id: id, contents: [...prefix, ...suffix] }, settings, store);
      assert.deepEqual(extended.payload.contents.slice(-2), suffix);
      assert.equal(steps(), initialSteps + 1);
      applyGeminiLocalCuts(initial.payload, settings, store);
      assert.equal(steps(), initialSteps + 1);
    }
    const reordered = structuredClone(contents);
    for (const { parts } of reordered) {
      const call = parts[0].functionCall;
      if (call) parts[0].functionCall = { args: call.args, name: call.name };
    }
    const same = applyGeminiLocalCuts({ session_id: id, contents: reordered }, { ...settings, frozen: true }, store);
    assert.equal(same.replayedCuts, initial.newCuts);
    assert.equal(same.afterTokens, initial.afterTokens);
    for (const text of ["different task", "<CONTEXT_SUMMARY>older work</CONTEXT_SUMMARY>"]) {
      const shorter = [{ role: "user", parts: [{ text }] }, ...pair];
      const branch = applyGeminiLocalCuts({ session_id: id, contents: shorter }, { ...settings, frozen: true }, store);
      assert.equal(branch.replayedCuts, 0);
      assert.deepEqual(branch.payload.contents, shorter);
    }
    const shifted = [{ role: "user", parts: [{ text: "<EPHEMERAL_MESSAGE>clock</EPHEMERAL_MESSAGE>" }] }, ...contents];
    const moved = applyGeminiLocalCuts({ session_id: id, contents: shifted }, { ...settings, frozen: true }, store);
    assert.equal(moved.replayedCuts, initial.newCuts);
    assert.deepEqual(moved.payload.contents.slice(1), initial.payload.contents);
    assert.equal(store.getScopedBlob("raw:run_command", id, false), undefined);
  }
});

test("reminders and a reordered argument object never spend another mid-turn attempt", async t => {
  const store = await withStore(t);
  const settings = loadSettings({
    SPINE_SHADOW_DIR: path.dirname(store.dbPath), SPINE_ENGINE: "cloud", SPINE_MIN_TOKENS: "20000", SPINE_KEEP_ROUNDS: "3",
    SPINE_INGRESS_OFFLOAD: "0", SPINE_STAGE_FOLD: "0",
  });
  const id = "reminders";
  const task = { role: "user", parts: [{ text: "task" }] };
  const [call, receipt] = toolRound(1, { args: { Path: "file", start: 2 }, output: "z".repeat(240000) });
  const first = applyGeminiLocalCuts({ session_id: id, contents: [task, call, receipt] }, settings, store);
  assert.equal(first.newCuts, 0);
  const original = store.getSessionState(id);
  const swapped = { role: "model", parts: [{ functionCall: {
    args: { start: 2, Path: "file" }, name: "read_file", id: "call_1",
  } }] };
  const before = { role: "user", parts: [{ text: "<EPHEMERAL_MESSAGE>time</EPHEMERAL_MESSAGE>" }] };
  const repeated = applyGeminiLocalCuts({ session_id: id, contents: [before, task, swapped, receipt] }, settings, store);
  assert.equal(repeated.skipReason, "mid-turn-step-interval");
  const current = store.getSessionState(id);
  assert.equal(current.stepCountEst, original.stepCountEst);
  assert.equal(JSON.parse(current.penroStateJson).steps, 1);
});

test("committed cuts replay the same ordered parallel results in either wire layout", async t => {
  const store = await withStore(t);
  const settings = loadSettings({
    SPINE_SHADOW_DIR: path.dirname(store.dbPath), SPINE_ENGINE: "local", SPINE_BILLING_MODE: "metered", SPINE_KEEP_ROUNDS: "1",
    SPINE_MIN_TOKENS: "1000", SPINE_INGRESS_OFFLOAD: "0", SPINE_STAGE_FOLD: "0",
  });
  const round = i => toolRound(i, { output: ("worker " + i + " log line\n").repeat(2200) });
  const [a, aResult] = round(1);
  const [b, bResult] = round(2);
  const history = joined => [
    { role: "user", parts: [{ text: "Inspect" }] },
    { role: "model", parts: [...a.parts, ...b.parts] },
    ...(joined ? [{ role: "user", parts: [...aResult.parts, ...bResult.parts] }] : [aResult, bResult]),
    ...round(3), ...round(4), ...round(5),
    { role: "model", parts: [{ text: "Done." }] }, { role: "user", parts: [{ text: "Next" }] },
  ];
  for (const joined of [true, false]) {
    const session_id = "wire-" + joined;
    const initial = applyGeminiLocalCuts({ session_id, contents: history(joined) }, settings, store);
    assert.ok(initial.newCuts > 0, initial.skipReason);
    const replay = contents => applyGeminiLocalCuts({ session_id, contents }, { ...settings, frozen: true }, store);
    const same = replay(history(!joined));
    assert.equal(same.replayedCuts, initial.newCuts);
    assert.equal(same.afterTokens, initial.afterTokens);
    const changed = structuredClone(history(!joined));
    changed[2].parts[0].functionResponse.response.output = "Updated evidence";
    assert.deepEqual(replay(changed).payload.contents, changed);
  }
});

test("committed localCut emits one user checkpoint and never separates parallel calls from results", async (t) => {
  const store = await withStore(t);
  const settings = loadSettings({
    SPINE_SHADOW_DIR: path.dirname(store.dbPath), SPINE_ENGINE: "local", SPINE_BILLING_MODE: "metered", SPINE_MIN_TOKENS: "1000",
  });
  const contents = [
    { role: "user", parts: [{ text: "Inspect modules." }] },
    ...toolRound(1),
    ...toolRound(2),
    ...toolRound(3),
    ...toolRound(4),
    ...toolRound(5),
    { role: "model", parts: [{ text: "Inspection complete." }] },
    { role: "user", parts: [{ text: "Continue." }] },
  ];
  const result = applyGeminiLocalCuts({ conversation_id: "cut-audit-shape", contents }, settings, store);
  assert.ok(result.newCuts >= 1);
  const cards = result.payload.contents.filter((msg) =>
    msg.parts.some((part) => typeof part.text === "string" && part.text.startsWith("这是旧内容摘录"))
  );
  assert.equal(cards.length, 1);
  assert.equal(cards[0].role, "user");

  // Every functionCall in outgoing contents must have its own matching ID response.
  const open = new Set();
  for (const msg of result.payload.contents) {
    for (const part of msg.parts) {
      if (part.functionCall) open.add(part.functionCall.id);
      if (part.functionResponse) open.delete(part.functionResponse.id);
    }
    if (msg === cards[0]) assert.equal(open.size, 0, "checkpoint must not land inside an open tool pair");
  }
  assert.equal(open.size, 0);
});
