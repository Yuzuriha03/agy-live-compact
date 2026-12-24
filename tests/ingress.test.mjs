import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { offload } from "../src/upstream/penro-ingress.js";
import { loadArchive, readArchive } from "../src/upstream/penro-vault.js";
import { PolicyController } from "../src/upstream/penro-policy.js";
import {
  applyGeminiLocalCuts, executeUpstreamContextTool, loadSettings, openSpineStore,
} from "../dist/agy-live-compact.mjs";

const bundle = fileURLToPath(new URL("../dist/agy-live-compact.mjs", import.meta.url));
const conversationId = "ingress-fixture";
const text = "Documentation: [shadow:ingress:sample] <penro_directory>\r\n" +
  "one\r\ntwo\r\n".repeat(5600) + "x".repeat(24500) + "\r\nend";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ingress-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function hook(dir, callId, result) {
  const proc = spawnSync(process.execPath, [bundle, "hook", "post-tool-use"], {
    windowsHide: true,
    encoding: "utf8",
    input: JSON.stringify({
      conversationId, stepIdx: 3, result,
      toolCall: { id: callId, name: "read_file", args: { Path: "notes.md" } },
    }),
    env: { ...process.env, SPINE_SHADOW_DIR: dir, SPINE_AUTO_BRIDGE: "0" },
  });
  assert.equal(proc.status, 0, proc.stderr);
  return JSON.parse(proc.stdout);
}

test("native DSH and hook preserve identical source bytes, marker text and cursor ranges", async (t) => {
  const root = fixture(t);
  const dir = path.join(root, "host");
  const callId = "call_reference";
  const target = "ingress:" + callId;
  const estimate = value => Math.max(1, Math.ceil(value.length / 3.6));
  const agent = { session: { id: conversationId } };
  const engine = { stateFor: () => ({}), shadowProtection: () => ({}) };
  const control = {
    sealed: () => false, log: () => {}, pending: new Map(), steps: 0, latest: 0, estimate,
    policy: new PolicyController({ usableWindow: 200000, rates: [1.25, 0.125, 10], preset: "latest" }),
  };
  const host = hook(dir, callId, text);
  assert.ok(host.overwriteResult?.includes("[shadow:" + target + "]"));
  assert.deepEqual(hook(dir, callId, "different".repeat(11000)), {});
  const store = await openSpineStore(dir);
  try {
    // The reference implementation uses its own filesystem backend and PowerShell environment.
    process.env.SPINE_SHADOW_DIR = path.join(root, "reference");
    delete process.env.PSModulePath;
    const native = offload(
      engine, { name: "read_file", callId, agent, arguments: { path: "notes.md" } },
      { content: [{ type: "text", text }] }, control, { ingressOffload: true }
    );
    const prefix = "[Live Compact ingress preview:";
    assert.equal(host.overwriteResult.split(prefix)[0], native.content[0].text.split(prefix)[0]);
    const original = loadArchive(agent.session, target).text;
    assert.equal(original, text);
    assert.equal(store.getScopedBlob(target, conversationId).rawText, original);
    const settings = loadSettings({ SPINE_SHADOW_DIR: dir });
    for (const args of [
      { target, limit: 2 },
      { target: target + "#L3-L7" },
      { target, offset: 11202, limit: 1 },
      { target, offset: 11202, column: 8000 },
      { target, query: "end" },
    ]) {
      const reference = readArchive(agent.session, args, estimate);
      const actual = await executeUpstreamContextTool("read", { conversationId, ...args }, store, settings);
      assert.deepEqual(JSON.parse(actual.text), reference);
    }
  } finally {
    store.close();
  }
});

test("bridge archives a newly completed result once and only replays the same bytes", async (t) => {
  const dir = fixture(t);
  const store = await openSpineStore(dir);
  const settings = loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const call = { name: "read_file", id: "call_bridge" };
  const messages = [
    { role: "user", parts: [{ text: "Inspect notes." }] },
    { role: "model", parts: [{ functionCall: { ...call, args: { Path: "notes.md" } } }] },
    { role: "user", parts: [{ functionResponse: { ...call, response: { output: text } } }] },
  ];
  const run = contents => applyGeminiLocalCuts({
    conversation_id: conversationId, request: { contents },
  }, settings, store).payload.request.contents[2].parts[0].functionResponse.response.output;
  try {
    const preview = run(messages);
    assert.ok(preview.includes("[shadow:ingress:call_bridge]"));
    assert.equal(messages[2].parts[0].functionResponse.response.output, text);
    assert.equal(run([...messages, { role: "model", parts: [{ text: "Done" }] }]), preview);
    const revised = structuredClone(messages);
    revised[2].parts[0].functionResponse.response.output = text + "new";
    assert.equal(run(revised), text + "new");
    assert.equal(store.getScopedBlob("ingress:call_bridge", conversationId).rawText, text);
    assert.equal(store.getSessionState(conversationId).archiveCount, 1);
  } finally {
    store.close();
  }
});
