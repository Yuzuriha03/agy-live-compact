import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openSpineStore } from "../dist/agy-live-compact.mjs";
import { importHost } from "./import-host.mjs";

const { resolveAndBindConversationKey } = await importHost("conversation");
const { isHostSystemEnvelopeOnly, normalizeContentForFingerprint, stripVolatileUserSettingsChange } =
  await importHost("../economics/penro-fold");
const { prepareThunder } = await importHost("thunder");

const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");
const user = text => ({ role: "user", parts: [{ text }] });
const settingsBlock = value => "<USER_SETTINGS_CHANGE>" + value + "</USER_SETTINGS_CHANGE>";
const toolResult = (id, output, role = "model") => ({
  role,
  parts: [{ functionResponse: { id, name: "read_file", response: { output } } }],
});

function expectedLegacyHashKey(project, first) {
  const prefix = project ? project + ":" : "";
  const fp = sha256(JSON.stringify({ role: first.role, parts: first.parts })).slice(0, 24);
  return "conv-" + sha256(prefix + fp).slice(0, 16);
}

function agentRequestId(hookUuid, seq, requestUuid) {
  return "agent/" + hookUuid + "/" + seq + "/" + requestUuid + "/" + (seq + 1);
}

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "agy-conv-identity-"));
  let store = await openSpineStore(dir);
  t.after(() => {
    try { store.close(); } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const reopen = async () => {
    try { store.close(); } catch {}
    store = await openSpineStore(dir);
    return store;
  };
  return { dir, store: () => store, reopen };
}

function seedIngress(store, ownerId, callId) {
  const refId = "ingress:" + callId;
  const saved = store.saveBlob({
    refId,
    conversationId: ownerId,
    kind: "ingress",
    toolName: "read_file",
    rawText: "archived raw body for " + callId + "\n".repeat(40),
  });
  assert.equal(saved.ok, true, saved.reason);
  assert.ok(store.getScopedBlob(refId, ownerId, false));
}

const HOOK_UUID_A = "11111111-2222-4333-8444-555555555555";
const HOOK_UUID_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const REQ_UUID_1 = "99999999-8888-4777-8666-555555555550";
const REQ_UUID_2 = "99999999-8888-4777-8666-555555555551";
const NON_HOOK_SESSION_UUID = "77777777-6666-4555-8444-333333333333";

test("settings suffixes preserve multipart quotes, real edits, signatures and tool results", () => {
  const quoted = settingsBlock("example");
  const suffix = settingsBlock("host");
  const metadata = "<ADDITIONAL_METADATA>clock</ADDITIONAL_METADATA>";
  const original = {
    role: "user",
    parts: [{ text: "<USER_REQUEST>Explain" }, { text: quoted }, { text: "</USER_REQUEST>", thoughtSignature: "sig" }],
  };
  const appended = {
    role: "user",
    parts: [...original.parts, { text: "\r\n" + suffix.slice(0, 15) }, { text: suffix.slice(15) + "\n" + suffix }],
  };
  const before = structuredClone(appended);
  assert.deepEqual(normalizeContentForFingerprint(appended), original);
  assert.deepEqual(appended, before);
  assert.equal(normalizeContentForFingerprint(original), original);
  assert.equal(stripVolatileUserSettingsChange("Explain " + quoted), "Explain " + quoted);
  const edited = quoted + "\nkeep this edit\n" + suffix;
  assert.equal(stripVolatileUserSettingsChange(edited), quoted + "\nkeep this edit");
  assert.equal(isHostSystemEnvelopeOnly(user(edited)), false);
  assert.equal(isHostSystemEnvelopeOnly(user(suffix + "\n" + metadata)), true);
  const receipt = toolResult("keep", suffix, "user");
  assert.equal(normalizeContentForFingerprint(receipt), receipt);
  const thought = { role: "user", parts: [{ text: suffix, thought: true }] };
  assert.equal(normalizeContentForFingerprint(thought), thought);
  assert.equal(isHostSystemEnvelopeOnly(thought), false);
});

test("standalone settings cannot bind a shared empty alias or mask the first request", async t => {
  const { store } = await fixture(t);
  const s = store();
  const host = user(settingsBlock("model"));
  assert.equal(resolveAndBindConversationKey({}, [host], s), "session-empty");
  for (const id of [HOOK_UUID_A, HOOK_UUID_B]) {
    const task = user("<USER_REQUEST>task " + id + "</USER_REQUEST>");
    assert.equal(resolveAndBindConversationKey({ conversation_id: id }, [host, task], s), id);
    assert.equal(resolveAndBindConversationKey({}, [host, task], s), id);
    assert.equal(resolveAndBindConversationKey({}, [task], s), id);
  }
  for (const row of [host, user("")]) {
    const key = expectedLegacyHashKey(undefined, row);
    assert.equal(s.resolveCanonicalSessionId(key), key);
  }
});

test("raw and normalized aliases survive reopen without moving an older hash's private archive", async t => {
  const f = await fixture(t);
  let s = f.store();
  const task = "<USER_REQUEST>check aliases</USER_REQUEST>";
  const first = user(task + "\n" + settingsBlock("first"));
  const older = user(task + "\n" + settingsBlock("older"));
  const oldKey = expectedLegacyHashKey(undefined, older);
  seedIngress(s, oldKey, "legacy-only");
  assert.equal(resolveAndBindConversationKey({ conversation_id: HOOK_UUID_A }, [first], s), HOOK_UUID_A);
  s = await f.reopen();
  for (const row of [first, user(task)]) {
    assert.equal(s.resolveCanonicalSessionId(expectedLegacyHashKey(undefined, row)), HOOK_UUID_A);
  }
  assert.equal(resolveAndBindConversationKey({}, [older], s), oldKey);
  assert.equal(resolveAndBindConversationKey({ conversation_id: HOOK_UUID_B }, [older], s), HOOK_UUID_B);
  assert.equal(s.resolveCanonicalSessionId(oldKey), oldKey);
  assert.equal(resolveAndBindConversationKey({}, [user(task)], s), HOOK_UUID_A);
  assert.ok(s.getScopedBlob("ingress:legacy-only", oldKey, false));
  assert.ok(!s.getScopedBlob("ingress:legacy-only", HOOK_UUID_B, false));
});

test("Thunder keeps quoted examples and the exact compaction tail across host settings changes", () => {
  const quote = settingsBlock("quoted");
  const change = settingsBlock("changed");
  const task = "Explain " + quote;
  const tail = [
    user("<USER_REQUEST>Compact</USER_REQUEST>\n" + change + "\n<ADDITIONAL_METADATA>cli</ADDITIONAL_METADATA>"),
    user("<SYSTEM_MESSAGE>summary rules</SYSTEM_MESSAGE>"),
    user("Write a continuation summary.\nWrap your response in <summary></summary> tags."),
  ];
  const multipart = {
    role: "user",
    parts: [{ text: "<USER_REQUEST>Explain " }, { text: quote }, { text: "</USER_REQUEST>\n" + change.slice(0, 12) },
      { text: change.slice(12) }],
  };
  for (const prompt of [user(task + "\n" + change), user("<USER_REQUEST>" + task + "</USER_REQUEST>\n" + change), multipart]) {
    const payload = { contents: [prompt, user(change), ...tail] };
    const before = structuredClone(payload);
    const result = prepareThunder(payload, { enabled: true });
    assert.equal(result.kind, "send-less");
    assert.equal(result.taskLine, task);
    assert.deepEqual(result.payload.contents.slice(1), tail);
    assert.deepEqual(payload, before);
  }
});

test("explicit conversation_id and session_id take precedence with strict validation", async t => {
  const { store: getStore } = await fixture(t);
  const store = getStore();
  const contents = [user("<USER_REQUEST>task</USER_REQUEST>")];
  const hookReq = agentRequestId(HOOK_UUID_A, 1, REQ_UUID_1);

  const explicit = resolveAndBindConversationKey({
    conversation_id: "explicit-conv",
    session_id: "explicit-session",
    requestId: hookReq,
    requestType: "agent",
  }, contents, store);
  assert.equal(explicit, "explicit-conv");

  const sessionOnly = resolveAndBindConversationKey({
    session_id: "explicit-session",
    requestId: hookReq,
    requestType: "agent",
  }, contents, store);
  assert.equal(sessionOnly, "explicit-session");

  for (const bad of ["", "   ", "bad id with spaces", "../escape", "a/b", "x".repeat(250), "__doctor__", "session-empty", "default-session", 123, null]) {
    const resolved = resolveAndBindConversationKey({
      conversation_id: bad,
      requestId: hookReq,
      requestType: "agent",
    }, contents, store);
    assert.equal(resolved, HOOK_UUID_A, "rejected explicit candidate should fall through to Hook UUID");
  }

  store.bindSessionAlias("old-explicit-alias", "canonical-explicit");
  assert.equal(
    resolveAndBindConversationKey({ conversation_id: "old-explicit-alias" }, contents, store),
    "canonical-explicit"
  );
});

test("two conversations sharing a client sessionId never acquire each other's archives", async t => {
  const { store } = await fixture(t);
  const s = store();
  for (const sessionId of ["client-session-label", NON_HOOK_SESSION_UUID]) {
    const first = user("<USER_REQUEST>investigate " + sessionId + "</USER_REQUEST>");
    const request = { sessionId, contents: [first] };
    const fallback = resolveAndBindConversationKey({ request }, [first], s);
    assert.equal(fallback, expectedLegacyHashKey(undefined, first));
    for (const hook of [HOOK_UUID_A, HOOK_UUID_B]) {
      const envelope = { request, requestId: agentRequestId(hook, 1, REQ_UUID_1), requestType: "agent" };
      assert.equal(resolveAndBindConversationKey(envelope, [first], s), hook);
    }
    assert.equal(s.resolveCanonicalSessionId(sessionId), sessionId);
  }
});

test("Code Assist requestId keeps the Hook UUID across /compact first-message rewrite", async t => {
  const { store } = await fixture(t);
  const s = store();
  const firstContents = [
    user("<USER_REQUEST>Remember SKY-7106</USER_REQUEST>"),
    user("<SYSTEM_MESSAGE>rules</SYSTEM_MESSAGE>"),
  ];
  const preCompact = resolveAndBindConversationKey({
    requestType: "agent",
    requestId: agentRequestId(HOOK_UUID_A, 10, REQ_UUID_1),
    project: "demo-project",
    request: { sessionId: NON_HOOK_SESSION_UUID, contents: firstContents },
  }, firstContents, s);
  assert.equal(preCompact, HOOK_UUID_A);

  // Simulate Hook state persisted under the real Hook conversation ID.
  const hookState = s.getSessionState(HOOK_UUID_A);
  hookState.archiveCount = 4;
  hookState.penroStateJson = '{"steps":3}';
  s.upsertSessionState(hookState);

  const postCompactContents = [
    user("<CONTEXT_SUMMARY>summary of earlier turns</CONTEXT_SUMMARY>"),
    user("<USER_REQUEST>what was the code?</USER_REQUEST>"),
  ];
  const postCompact = resolveAndBindConversationKey({
    requestType: "agent",
    requestId: agentRequestId(HOOK_UUID_A, 42, REQ_UUID_2),
    project: "demo-project",
    request: { sessionId: "another-non-hook-session-id", contents: postCompactContents },
  }, postCompactContents, s);
  assert.equal(postCompact, preCompact);
  assert.equal(s.getSessionState(postCompact).archiveCount, 4);
  assert.equal(s.getSessionState(postCompact).penroStateJson, '{"steps":3}');

  const preHash = expectedLegacyHashKey("demo-project", firstContents[0]);
  const postHash = expectedLegacyHashKey("demo-project", postCompactContents[0]);
  assert.equal(s.resolveCanonicalSessionId(preHash), HOOK_UUID_A);
  assert.equal(s.resolveCanonicalSessionId(postHash), HOOK_UUID_A);

  assert.equal(
    resolveAndBindConversationKey({
      requestType: "agent",
      requestId: agentRequestId(HOOK_UUID_A.toUpperCase(), 43, REQ_UUID_1),
    }, postCompactContents, s),
    HOOK_UUID_A
  );
});

test("non-agent requestId shapes require store-verified leading UUID and never scan trailing UUIDs", async t => {
  const { store } = await fixture(t);
  const s = store();
  const first = user("<USER_REQUEST>stable first</USER_REQUEST>");
  const contents = [first];
  const expectedHash = expectedLegacyHashKey(undefined, first);

  // Known Hook session established via prior Hook/Bridge activity.
  const st = s.getSessionState(HOOK_UUID_A);
  st.archiveCount = 1;
  s.upsertSessionState(st);

  // /compact-like shape: non-agent requestType, leading Hook UUID, second UUID later in path.
  const compactReq = "compact/" + HOOK_UUID_A + "/3/" + REQ_UUID_2 + "/4";
  assert.equal(
    resolveAndBindConversationKey({ requestId: compactReq, requestType: "compact" }, contents, s),
    HOOK_UUID_A
  );

  // Bare leading Hook UUID followed by numeric segment, even without requestType.
  assert.equal(
    resolveAndBindConversationKey({ requestId: HOOK_UUID_A + "/9" }, contents, s),
    HOOK_UUID_A
  );

  // Leading unknown UUID (e.g. per-request UUID placed first) is NOT trusted without store proof.
  const unknownFirst = user("<USER_REQUEST>distinct unknown uuid prompt</USER_REQUEST>");
  const unknownContents = [unknownFirst];
  const unknownHash = expectedLegacyHashKey(undefined, unknownFirst);
  assert.equal(
    resolveAndBindConversationKey({
      requestId: "compact/" + REQ_UUID_1 + "/" + HOOK_UUID_A + "/2",
      requestType: "compact",
    }, unknownContents, s),
    unknownHash
  );
  assert.equal(s.resolveCanonicalSessionId(unknownHash), unknownHash);

  // Opaque text with embedded known UUID (not at a leading slash-delimited position) is rejected.
  const opaqueFirst = user("<USER_REQUEST>unrelated prompt for opaque requestIds</USER_REQUEST>");
  const opaqueContents = [opaqueFirst];
  const opaqueHash = expectedLegacyHashKey(undefined, opaqueFirst);
  for (const requestId of [
    "prefix-" + HOOK_UUID_A,
    "see note " + HOOK_UUID_A + " and " + REQ_UUID_1,
    "agent/" + HOOK_UUID_A + "/x/" + REQ_UUID_1 + "/2",
    "agent/" + HOOK_UUID_A + "/1/" + REQ_UUID_1 + "/2/extra",
  ]) {
    assert.equal(
      resolveAndBindConversationKey({ requestId, requestType: "agent" }, opaqueContents, s),
      opaqueHash,
      "must not extract embedded UUID from " + requestId
    );
  }
});

test("independent conversations sharing the same first prompt never merge", async t => {
  const { store } = await fixture(t);
  const s = store();
  const sharedFirst = user("<USER_REQUEST>please review this repo</USER_REQUEST>");
  const aContents = [sharedFirst, user("follow-up from A")];
  const bContents = [sharedFirst, user("follow-up from B")];

  const keyA = resolveAndBindConversationKey({}, aContents, s);
  assert.match(keyA, /^conv-[0-9a-f]{16}$/);
  const stA = s.getSessionState(keyA);
  stA.archiveCount = 2;
  s.upsertSessionState(stA);

  const keyB = resolveAndBindConversationKey({ conversation_id: "session-B-id" }, bContents, s);
  assert.equal(keyB, "session-B-id");
  assert.notEqual(keyB, keyA);
  assert.equal(s.resolveCanonicalSessionId(keyA), keyA);

  const keyC = resolveAndBindConversationKey({ conversation_id: "session-C-id" }, bContents, s);
  assert.equal(keyC, "session-C-id");
  assert.notEqual(keyB, keyC);
});

test("store-verified tool-result ingress pointers survive compaction and ignore user-quoted pointers", async t => {
  const { store } = await fixture(t);
  const s = store();
  seedIngress(s, HOOK_UUID_A, "call_owner_a");
  seedIngress(s, HOOK_UUID_B, "call_owner_b");

  const historyWithPointer = [
    user("<CONTEXT_SUMMARY>rewritten summary</CONTEXT_SUMMARY>"),
    toolResult("call_owner_a", "preview card [shadow:ingress:call_owner_a] read more"),
  ];
  assert.equal(resolveAndBindConversationKey({}, historyWithPointer, s), HOOK_UUID_A);

  // Verified archive pointer also outranks an unrelated request.sessionId UUID.
  const pointerOverSessionId = resolveAndBindConversationKey({
    request: { sessionId: NON_HOOK_SESSION_UUID },
  }, historyWithPointer, s);
  assert.equal(pointerOverSessionId, HOOK_UUID_A);

  const quotedByUser = [
    user("Here is a pointer from my notes: [shadow:ingress:call_owner_b]"),
    toolResult("call_local_unarchived", "plain output without archive"),
  ];
  assert.notEqual(resolveAndBindConversationKey({}, quotedByUser, s), HOOK_UUID_B);

  const inToolArgs = [
    user("start"),
    { role: "model", parts: [{ functionCall: { id: "fc1", name: "echo", args: { text: "[shadow:ingress:call_owner_b]" } } }] },
  ];
  assert.notEqual(resolveAndBindConversationKey({}, inToolArgs, s), HOOK_UUID_B);
});

test("cross-session pointer conflicts and ambiguous bare refs fall back conservatively", async t => {
  const { store } = await fixture(t);
  const s = store();
  seedIngress(s, HOOK_UUID_A, "call_shared_id");
  seedIngress(s, HOOK_UUID_B, "call_shared_id");
  seedIngress(s, HOOK_UUID_A, "call_only_a");
  seedIngress(s, HOOK_UUID_B, "call_only_b");

  const conflictContents = [
    user("compacted first"),
    toolResult("a", "[shadow:ingress:call_only_a]"),
    toolResult("b", "[shadow:ingress:call_only_b]"),
  ];
  assert.equal(
    resolveAndBindConversationKey({}, conflictContents, s),
    expectedLegacyHashKey(undefined, conflictContents[0])
  );

  const ambiguousContents = [
    user("another compacted first"),
    toolResult("c", "[shadow:ingress:call_shared_id]"),
  ];
  assert.equal(
    resolveAndBindConversationKey({}, ambiguousContents, s),
    expectedLegacyHashKey(undefined, ambiguousContents[0])
  );

  const forgedHint = [
    user("summary"),
    toolResult("d", "[shadow:ingress:call_only_b@conv:" + HOOK_UUID_A + "]"),
  ];
  assert.equal(resolveAndBindConversationKey({}, forgedHint, s), HOOK_UUID_B);
});

test("legacy ingress session marker requires archive ownership verification", async t => {
  const { store } = await fixture(t);
  const s = store();
  seedIngress(s, HOOK_UUID_A, "call_legacy_real");

  const validLegacy = [
    user("post compact"),
    toolResult("call_legacy_real", "[live-compact-ingress] ref=ingress:call_legacy_real session=" + HOOK_UUID_A),
  ];
  assert.equal(resolveAndBindConversationKey({}, validLegacy, s), HOOK_UUID_A);

  const forgedLegacy = [
    user("another post compact"),
    toolResult("call_legacy_real", "[live-compact-ingress] ref=ingress:call_legacy_real session=spoofed-session-id"),
  ];
  assert.equal(
    resolveAndBindConversationKey({}, forgedLegacy, s),
    expectedLegacyHashKey(undefined, forgedLegacy[0])
  );
});

test("v321 conv-hash aliases and session state persist across store reopen", async t => {
  const f = await fixture(t);
  const first = user("<USER_REQUEST>original v321 prompt</USER_REQUEST>");
  const oldHash = expectedLegacyHashKey("proj-x", first);
  let s = f.store();
  s.upsertSessionState({ ...s.getSessionState(HOOK_UUID_A), archiveCount: 7 });
  s.bindSessionAlias(oldHash, HOOK_UUID_A);
  s.close();
  s = await f.reopen();

  const resolved = resolveAndBindConversationKey({ project: "proj-x" }, [first], s);
  assert.equal(resolved, HOOK_UUID_A);
  assert.equal(s.getSessionState(resolved).archiveCount, 7);

  const secondFirst = user("<USER_REQUEST>second session prompt</USER_REQUEST>");
  const secondHash = expectedLegacyHashKey(undefined, secondFirst);
  const secondCanonical = resolveAndBindConversationKey({
    conversation_id: HOOK_UUID_B,
  }, [secondFirst], s);
  assert.equal(secondCanonical, HOOK_UUID_B);
  s.close();
  s = await f.reopen();
  assert.equal(s.resolveCanonicalSessionId(secondHash), HOOK_UUID_B);
});

test("empty contents and absent identity remain deterministic without touching store state", async t => {
  const { store } = await fixture(t);
  const s = store();
  assert.equal(resolveAndBindConversationKey({}, [], s), "session-empty");
  assert.equal(resolveAndBindConversationKey({ conversation_id: "explicit-only" }, [], s), "explicit-only");
  assert.equal(
    resolveAndBindConversationKey({ requestId: agentRequestId(HOOK_UUID_A, 1, REQ_UUID_1), requestType: "agent" }, [], s),
    HOOK_UUID_A
  );
});

test("existing canonical aliases are not rewritten, and alias chains resolve to a fixed point", async t => {
  const { store } = await fixture(t);
  const s = store();
  const contents = [user("<USER_REQUEST>chain test</USER_REQUEST>")];
  const hashKey = expectedLegacyHashKey(undefined, contents[0]);

  // Pre-existing alias from hashKey directly to canonical: resolver must return without rewriting.
  s.bindSessionAlias(hashKey, HOOK_UUID_A);
  const originalBind = s.bindSessionAlias.bind(s);
  let writes = 0;
  s.bindSessionAlias = (...args) => { writes++; return originalBind(...args); };
  assert.equal(resolveAndBindConversationKey({}, contents, s), HOOK_UUID_A);
  assert.equal(resolveAndBindConversationKey({}, contents, s), HOOK_UUID_A);
  assert.equal(writes, 0);

  // Multi-hop alias chain via conversation_id resolves to the final canonical ID.
  s.bindSessionAlias("hop-a", "hop-b");
  s.bindSessionAlias("hop-b", HOOK_UUID_B);
  assert.equal(
    resolveAndBindConversationKey({ conversation_id: "hop-a" }, contents, s),
    HOOK_UUID_B
  );
});

test("fork lineage never falls back to parent identity, parent hash alias, or parent pointers", async t => {
  const { store } = await fixture(t);
  const s = store();
  seedIngress(s, HOOK_UUID_A, "call_parent_fork");
  const first = user("<USER_REQUEST>shared parent first prompt</USER_REQUEST>");
  const forkContents = [
    first,
    toolResult("call_parent_fork", "preview [shadow:ingress:call_parent_fork]"),
  ];
  const parentHash = expectedLegacyHashKey(undefined, first);

  assert.equal(
    resolveAndBindConversationKey({ conversation_id: HOOK_UUID_A }, [first], s),
    HOOK_UUID_A
  );
  assert.equal(s.resolveCanonicalSessionId(parentHash), HOOK_UUID_A);

  for (const parentField of [
    { parentConversationId: HOOK_UUID_A },
    { parent_conversation_id: HOOK_UUID_A },
    { request: { parentConversationId: HOOK_UUID_A } },
  ]) {
    // Inherited parent pointer, parent-bound hash, and hook UUID must not become child identity.
    assert.equal(
      resolveAndBindConversationKey({ ...parentField }, forkContents, s),
      "session-empty"
    );
    assert.equal(
      resolveAndBindConversationKey({
        ...parentField,
        requestId: agentRequestId(HOOK_UUID_B, 1, REQ_UUID_1),
        requestType: "agent",
      }, forkContents, s),
      "session-empty"
    );
  }

  for (const marker of [{ fork: true }, { isFork: true }, { is_fork: true }]) {
    assert.equal(resolveAndBindConversationKey(marker, forkContents, s), "session-empty");
  }
  assert.equal(s.resolveCanonicalSessionId(parentHash), HOOK_UUID_A);

  // Explicit child ID distinct from parent resolves to child without rebinding parent hash.
  assert.equal(
    resolveAndBindConversationKey({
      parentConversationId: HOOK_UUID_A,
      conversation_id: HOOK_UUID_B,
    }, forkContents, s),
    HOOK_UUID_B
  );
  assert.equal(s.resolveCanonicalSessionId(parentHash), HOOK_UUID_A);
  assert.equal(s.resolveCanonicalSessionId(HOOK_UUID_B), HOOK_UUID_B);

  // Explicit child ID equal to parent (or aliased to parent) conflicts and returns session-empty.
  s.bindSessionAlias("child-alias-to-parent", HOOK_UUID_A);
  for (const conflictingChild of [
    { conversation_id: HOOK_UUID_A },
    { session_id: HOOK_UUID_A },
    { conversation_id: "child-alias-to-parent" },
  ]) {
    assert.equal(
      resolveAndBindConversationKey({
        ...conflictingChild,
        parentConversationId: HOOK_UUID_A,
      }, forkContents, s),
      "session-empty"
    );
  }
  assert.equal(s.resolveCanonicalSessionId(parentHash), HOOK_UUID_A);
  assert.equal(s.resolveCanonicalSessionId(HOOK_UUID_A), HOOK_UUID_A);

  // Without parent/fork metadata, the same inherited pointer history keeps legacy ownership lookup.
  assert.equal(resolveAndBindConversationKey({}, forkContents, s), HOOK_UUID_A);
});
