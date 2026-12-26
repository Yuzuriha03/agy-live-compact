import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { buildHost } from "../scripts/build.mjs";

const root = path.resolve(import.meta.dirname, "..");

async function importPlanner() {
  const result = await buildHost({
    absWorkingDir: root,
    entryPoints: ["src/cutter/gemini-planner.ts"],
    bundle: true,
    target: "node22",
    platform: "node",
    format: "esm",
    write: false,
  });
  return import("data:text/javascript;base64," +
    Buffer.from(result.outputFiles[0].contents).toString("base64"));
}

const { applyGeminiLocalCuts } = await importPlanner();
const settings = { standDown: false };
const contents = [
  { role: "user", parts: [{ text: "<USER_REQUEST>synthetic fork prompt</USER_REQUEST>" }] },
];

function deniedStore() {
  const calls = [];
  return {
    calls,
    store: new Proxy({}, {
      get(_target, property) {
        return (...args) => {
          calls.push([String(property), ...args]);
          throw new Error("unexpected store access: " + String(property));
        };
      },
    }),
  };
}

test("fork payloads without a verified child id pass through without touching the store", () => {
  const parent = "11111111-2222-4333-8444-555555555555";
  const payloads = [
    { model: "gemini-2.5-pro", parentConversationId: parent, contents },
    { model: "gemini-2.5-pro", parent_conversation_id: parent, contents },
    { model: "gemini-2.5-pro", fork: true, contents },
    { model: "gemini-2.5-pro", request: { parentConversationId: parent, contents } },
    { model: "gemini-2.5-pro", request: { is_fork: true, contents } },
  ];

  for (const payload of payloads) {
    const before = JSON.stringify(payload);
    const { store, calls } = deniedStore();
    const outcome = applyGeminiLocalCuts(payload, settings, store);
    assert.equal(outcome.payload, payload);
    assert.equal(outcome.conversationKey, "session-empty");
    assert.equal(outcome.skipReason, "session-empty");
    assert.equal(outcome.replayedCuts, 0);
    assert.equal(outcome.newCuts, 0);
    assert.equal(outcome.beforeTokens, outcome.afterTokens);
    assert.deepEqual(calls, []);
    assert.equal(JSON.stringify(payload), before);
  }
});

test("conflicting or aliased child ids fail closed before lease, alias, or state writes", () => {
  const parent = "11111111-2222-4333-8444-555555555555";
  for (const payload of [
    { model: "gemini-2.5-pro", parentConversationId: parent, conversation_id: parent, contents },
    { model: "gemini-2.5-pro", parentConversationId: parent, conversation_id: "child-alias", contents },
  ]) {
    const calls = [];
    const store = {
      resolveCanonicalSessionId(id) {
        calls.push(["resolve", id]);
        return id === "child-alias" ? parent : id;
      },
      bindSessionAlias(...args) { calls.push(["bind", ...args]); },
      touchGatewayLease(...args) { calls.push(["lease", ...args]); },
    };
    const outcome = applyGeminiLocalCuts(payload, settings, store);
    assert.equal(outcome.payload, payload);
    assert.equal(outcome.conversationKey, "session-empty");
    assert.equal(outcome.skipReason, "session-empty");
    assert.ok(calls.every(([kind]) => kind === "resolve"));
  }
});

test("a distinct explicit child id still reaches child-only lease handling", () => {
  const parent = "11111111-2222-4333-8444-555555555555";
  const payload = {
    model: "gemini-2.5-pro", parentConversationId: parent, conversation_id: "child-own", contents,
  };
  const store = {
    resolveCanonicalSessionId: id => id,
    touchGatewayLease(id) { throw new Error("sentinel child lease: " + id); },
  };
  assert.throws(() => applyGeminiLocalCuts(payload, settings, store),
    /sentinel child lease: child-own/);
});

test("empty fork contents also return session-empty without touching the store", () => {
  const { store, calls } = deniedStore();
  const payload = {
    model: "gemini-2.5-pro", fork: true, contents: [],
  };
  const outcome = applyGeminiLocalCuts(payload, settings, store);
  assert.equal(outcome.payload, payload);
  assert.equal(outcome.conversationKey, "session-empty");
  assert.deepEqual(calls, []);
});
