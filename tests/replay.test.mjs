import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as app from "../dist/agy-live-compact.mjs";

// Compare the public adapter to the pinned function and constants directly,
// without passing the reference through the adapter's planner build script.
const index = fs.readFileSync(new URL("../src/upstream/index.js", import.meta.url), "utf8");
const start = index.indexOf("const URGENT_TOKENS =");
const end = index.indexOf("function makeSpineCheckpoint(", start);
assert.ok(start >= 0 && end > start);
const guard = index.slice(start, end) + "\nexport { midTurnSkipReason, TODO_SPLIT };";
const { midTurnSkipReason, TODO_SPLIT } = await import("data:text/javascript;base64," + Buffer.from(guard).toString("base64"));

let passed = 0;
const failures = [];
async function test(name, fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-replay-test-"));
  try {
    await fn(tmp);
    passed += 1;
    console.log("  ✓ " + name);
  } catch (error) {
    failures.push(name + ": " + (error && error.stack ? error.stack : String(error)));
    console.error("  ✗ " + name);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  }
}

const msg = (role, text) => ({ role, parts: [{ text }] });
const mkRound = (i) => {
  const tool = { name: "execute_bash", id: "call_" + i };
  return [
    { role: "model", parts: [{ functionCall: { ...tool, args: { command: "check-" + i } } }] },
    {
      role: "user",
      parts: [{
        functionResponse: {
          ...tool,
          response: { output: "line " + i + "\n" + "ordinary log output line\n".repeat(1600) + "[exit code: 0]" },
        },
      }],
    },
  ];
};

function buildHistory() {
  return [
    msg("user", "Inspect logs"),
    ...[1, 2, 3, 4, 5].flatMap(mkRound),
    msg("model", "Done inspecting."),
    msg("user", "Next task"),
  ];
}

console.log("=== Replay & Atomic Cut Parity Tests ===");

await test("Full-span cutSpanHash replay: identical history replays byte-identically; mid-span user insertion or edit is never swallowed", async (tmp) => {
  const store = await app.openSpineStore(tmp);
  try {
    const cfg = app.loadSettings({ SPINE_SHADOW_DIR: tmp, SPINE_ENGINE: "local" });
    const orig = buildHistory();
    const first = app.applyGeminiLocalCuts({ conversation_id: "conv_hash", contents: orig }, cfg, store);
    assert.ok(first.newCuts >= 1, "first pass must commit at least one cut");
    const firstOutgoing = JSON.stringify(first.payload);

    const same = app.applyGeminiLocalCuts({ conversation_id: "conv_hash", contents: orig }, cfg, store);
    assert.ok(same.replayedCuts >= 1);
    assert.equal(JSON.stringify(same.payload), firstOutgoing, "unchanged history must replay identically");

    // Insert a user constraint strictly inside the previously cut span (keeping first & last message unchanged).
    const edited = structuredClone(orig);
    edited.splice(3, 0, msg("model", "intermediate note"), msg("user", "MUST_KEEP_USER_CONSTRAINT_7788"));
    const branch = app.applyGeminiLocalCuts({ conversation_id: "conv_hash", contents: edited }, cfg, store);
    assert.equal(branch.replayedCuts, 0, "modified span must not match prior cutSpanHash");
    assert.ok(JSON.stringify(branch.payload).includes("MUST_KEEP_USER_CONSTRAINT_7788"));

    // Modify an earlier tool output inside the span without touching edge fingerprints.
    const modifiedTool = structuredClone(orig);
    modifiedTool[2].parts[0].functionResponse.response.output = "CORRECTED_TOOL_OUTPUT_9911";
    const branch2 = app.applyGeminiLocalCuts({ conversation_id: "conv_hash", contents: modifiedTool }, cfg, store);
    assert.ok(JSON.stringify(branch2.payload).includes("CORRECTED_TOOL_OUTPUT_9911"));
  } finally {
    store.close();
  }
});

await test("Bare toolCallId recall is atomic with cut commit: insufficient raw capacity aborts entire cut without partial blobs", async (tmp) => {
  const store = await app.openSpineStore(tmp);
  const cfg = app.loadSettings({ SPINE_SHADOW_DIR: tmp, SPINE_ENGINE: "local" });
  const payload = { conversation_id: "conv_cap", contents: buildHistory() };
  let budget;
  try {
    const res = app.applyGeminiLocalCuts(payload, cfg, store);
    assert.equal(res.newCuts, 1);
    const cut = store.listCuts("conv_cap")[0];
    for (const target of ["call_1", "call_2", "cut:" + cut.cutId]) {
      const read = await app.executeUpstreamContextTool("read", { conversationId: "conv_cap", target, limit: 2 }, store, cfg);
      assert.equal(read.isError, undefined, target + " must be readable");
    }
    const database = new DatabaseSync(store.dbPath, { readOnly: true });
    try {
      budget = database.prepare("SELECT total_bytes FROM shadow_blobs WHERE ref_id = ?").get("cut:" + cut.cutId).total_bytes + 1;
      assert.ok(budget < store.getStats(cfg).totalBytesUsed);
    } finally {
      database.close();
    }
  } finally {
    store.close();
  }

  // The checkpoint fits. A second, mandatory per-tool backup does not.
  const tight = await app.openSpineStore(path.join(tmp, "tight"), budget);
  try {
    const actual = app.applyGeminiLocalCuts(payload, cfg, tight);
    assert.equal(actual.newCuts, 0);
    assert.equal(tight.listCuts("conv_cap").length, 0);
    assert.equal(tight.getStats(cfg).totalBlobs, 0);
    assert.deepEqual(actual.payload.contents, buildHistory());
  } finally {
    tight.close();
  }
});

await test("Reused raw:<toolCallId> with different content is immutable and blocks conflicting localCut atomically", async (tmp) => {
  const store = await app.openSpineStore(tmp);
  try {
    const cfg = app.loadSettings({ SPINE_SHADOW_DIR: tmp, SPINE_ENGINE: "local" });
    const orig = buildHistory();
    // Pre-save an archive under raw:call_1 with DIFFERENT original text.
    const pre = store.saveBlob({ refId: "raw:call_1", conversationId: "conv_immutable", kind: "cut", toolName: "execute_bash", rawText: "PRIOR_IMMUTABLE_RAW_TEXT", isError: false, meta: {} });
    assert.equal(pre.ok, true);
    const out = app.applyGeminiLocalCuts({ conversation_id: "conv_immutable", contents: orig }, cfg, store);
    // Cut covering call_1 must be refused, preserving the original text in context and prior blob intact.
    assert.equal(out.newCuts, 0);
    const after = store.getScopedBlob("raw:call_1", "conv_immutable");
    assert.equal(after.rawText, "PRIOR_IMMUTABLE_RAW_TEXT");
    assert.ok(JSON.stringify(out.payload).includes("line 1"));
  } finally {
    store.close();
  }
});

await test("Bridge HTTP v1internal wire-level regression: user instruction inserted mid-span reaches simulated upstream after prior localCut", async (tmp) => {
  process.env.SPINE_SHADOW_DIR = tmp;
  let received = null;
  const upstream = http.createServer(async (req, res) => {
    const parts = [];
    for await (const p of req) parts.push(p);
    received = JSON.parse(Buffer.concat(parts).toString("utf8"));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"response":{"candidates":[]}}\n\n');
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upUrl = "http://127.0.0.1:" + upstream.address().port;
  const bridge = await app.startSpineBridge({ port: 0, host: "127.0.0.1", codeAssistUpstream: upUrl, geminiApiUpstream: upUrl });
  const post = async (payload) => {
    const res = await fetch("http://127.0.0.1:" + bridge.address().port + "/v1internal:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    await res.text();
    assert.equal(res.status, 200);
    return res.headers;
  };
  try {
    for (const engine of ["local", "cloud"]) {
      process.env.SPINE_ENGINE = engine;
      const conv = "wire_" + engine;
      const orig = buildHistory();
      const first = await post({ conversation_id: conv, model: "gemini-2.5-pro", request: { contents: orig } });
      assert.ok(Number(first.get("x-spine-cuts-new")) > 0);
      const edited = structuredClone(orig);
      edited.splice(3, 0, msg("model", "note"), msg("user", "WIRE_MID_USER_" + engine));
      const headers = await post({ conversation_id: conv, model: "gemini-2.5-pro", request: { contents: edited } });
      assert.ok(JSON.stringify(received.request.contents).includes("WIRE_MID_USER_" + engine), engine + " upstream must receive mid-span user message");
      assert.equal(headers.get("x-spine-cuts-replayed"), "0");
    }
  } finally {
    delete process.env.SPINE_ENGINE;
    await bridge.closeAll();
    await new Promise((r) => upstream.close(r));
  }
});

await test("13,440 upstream midTurnSkipReason decisions including TODO_SPLIT", () => {
  let checked = 0;
  for (const prefix of [0, 15999, 16000, 16001, 32000, 48000, 80000]) {
    for (const saved of [7999, 8000, 8001, 19999, 20000, 20001, 32000, 64000]) {
      for (const framed of [1, 500, 2000, 3999]) {
        for (const suffix of [0, 500, 4000, 8000, 16000, 24000]) {
          for (const spent of [0, 1, 16000, 80000, 96000]) {
            for (const todoSplit of [true, false]) {
              const total = prefix + saved + framed + suffix;
              const chunk = { tokens: saved + framed, prefix };
              const expected = midTurnSkipReason({ ...chunk, [TODO_SPLIT]: todoSplit }, total, framed, spent);
              assert.equal(app.midTurnSkipReason({ ...chunk, todoSplit }, total, framed, spent), expected);
              checked++;
            }
          }
        }
      }
    }
  }
  assert.equal(checked, 13440);
});

console.log(passed + " replay tests passed, " + failures.length + " failed.");
if (failures.length) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
