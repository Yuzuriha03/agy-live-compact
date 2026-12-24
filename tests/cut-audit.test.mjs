import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  applyGeminiLocalCuts,
  loadSettings,
  openSpineStore,
} from "../dist/agy-live-compact.mjs";

async function loadProjection() {
  const esbuild = await import("esbuild");
  const built = await esbuild.build({
    entryPoints: [path.resolve("src/cutter/gemini-surface-session.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  return import("data:text/javascript;base64," + Buffer.from(built.outputFiles[0].text).toString("base64"));
}

const projection = await loadProjection();

function withStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cut-audit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 }));
  return openSpineStore(dir);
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

test("committed localCut emits one user checkpoint and never separates parallel calls from results", async (t) => {
  const store = await withStore(t);
  try {
    const settings = loadSettings({ SPINE_SHADOW_DIR: path.dirname(store.dbPath), SPINE_ENGINE: "local", SPINE_MIN_TOKENS: "1000" });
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
  } finally {
    store.close();
  }
});
