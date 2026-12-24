import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const bundle = process.env.AGY_TEST_BUNDLE
  ? path.resolve(process.env.AGY_TEST_BUNDLE)
  : path.resolve("dist/agy-live-compact.mjs");
const app = await import(pathToFileURL(bundle).href);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ingress-audit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }));
  return dir;
}

function hook(dir, payload) {
  const run = spawnSync(process.execPath, [bundle, "hook", "post-tool-use"], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, SPINE_SHADOW_DIR: dir, SPINE_AUTO_BRIDGE: "0" },
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim() || "{}");
}

function transcript(dir, rows, fullRows) {
  const main = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(main, rows.map(row => JSON.stringify(row)).join("\n") + "\n", "utf8");
  if (fullRows) {
    fs.writeFileSync(
      path.join(dir, "transcript_full.jsonl"),
      fullRows.map(row => JSON.stringify(row)).join("\n") + "\n",
      "utf8",
    );
  }
  return main;
}

test("vault protection uses settings.shadowDir even outside DSH path conventions", async (t) => {
  const dir = tempDir(t);
  const prior = process.env.SPINE_SHADOW_DIR;
  // Deliberately unrelated to ~/.dsh/compaction-spine/shadow or spine-shadow.
  process.env.SPINE_SHADOW_DIR = dir;
  t.after(() => {
    if (prior === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = prior;
  });
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir });
  const sessionState = {
    conversationId: "conv_vault",
    totalTokensEst: 0,
    penroStateJson: "",
  };
  const huge = "x".repeat(60000);
  for (const toolArgs of [
    { Path: path.join(dir, "spine.db") },
    { AbsolutePath: path.join(dir, "settings.json") },
    { Cwd: dir, CommandLine: "dir" },
  ]) {
    const name = "CommandLine" in toolArgs ? "run_command" : "read_file";
    const decision = app.evaluateIngressOffload({
      callId: "call_vault_" + name,
      toolName: name,
      toolArgs,
      rawText: huge,
      explicitIsError: false,
      settings,
      sessionState,
    });
    assert.equal(decision.shouldArchive, false, JSON.stringify(toolArgs));
    assert.equal(decision.reason, "excluded-tool-or-vault");
  }
});

test("foreground result.value exitCode participates in upstream shellExitMarker", async (t) => {
  const dir = tempDir(t);
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir });
  const sessionState = { conversationId: "conv_exit", totalTokensEst: 0, penroStateJson: "" };
  const base = {
    callId: "call_foreground",
    toolName: "run_command",
    toolArgs: { CommandLine: "npm test" },
    rawText: "ordinary output line\n".repeat(4000),
    explicitIsError: false,
    settings,
    sessionState,
  };
  const withoutValue = app.evaluateIngressOffload(base);
  const withValue = app.evaluateIngressOffload({
    ...base,
    callId: "call_foreground_value",
    resultValue: { kind: "foreground", exitCode: 7 },
  });
  assert.equal(withoutValue.shouldArchive, true);
  assert.ok(!withoutValue.previewCard.includes("[exit code:"));
  assert.equal(withValue.shouldArchive, true);
  assert.ok(withValue.previewCard.endsWith("\n[exit code: 7]"), withValue.previewCard.slice(-120));
});

test("Bridge offloads parallel tool responses split across consecutive user messages", async (t) => {
  const dir = tempDir(t);
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const store = await app.openSpineStore(dir);
  const call1 = { name: "view_file", id: "call_parallel_view", args: { AbsolutePath: "src/a.ts" } };
  const call2 = { name: "run_command", id: "call_parallel_cmd", args: { CommandLine: "pytest -q" } };
  const output1 = "source line\n".repeat(40000);
  const structuredFailure = { exitCode: 23, stdout: { text: "stdout tail\n".repeat(25000) }, stderr: { text: "stderr cause\n".repeat(25000) } };
  try {
    const contents = [
      { role: "user", parts: [{ text: "Inspect and test." }] },
      { role: "model", parts: [{ functionCall: call1 }, { functionCall: call2 }] },
      { role: "user", parts: [{ functionResponse: { ...call1, response: { output: output1 } } }] },
      { role: "user", parts: [{ functionResponse: { ...call2, response: structuredFailure } }] },
    ];
    const result = app.applyGeminiLocalCuts(
      { conversation_id: "conv_parallel", model: "gemini-2.5-pro", request: { contents } },
      settings,
      store,
    );
    const out = result.payload.request.contents;
    const preview1 = out[2].parts[0].functionResponse.response.output;
    const preview2 = out[3].parts[0].functionResponse.response.output;
    assert.match(preview1, /\[shadow:ingress:call_parallel_view\]/);
    assert.match(preview2, /\[shadow:ingress:call_parallel_cmd\]/);
    assert.ok(preview2.endsWith("\n[exit code: 23]"), preview2.slice(-100));
    assert.equal(contents[2].parts[0].functionResponse.response.output, output1, "input payload is not mutated");
    assert.equal(store.getScopedBlob("ingress:call_parallel_view", "conv_parallel").rawText, output1);
    assert.ok(store.getScopedBlob("ingress:call_parallel_cmd", "conv_parallel").rawText.includes("stderr cause"));
    const count = store.getSessionState("conv_parallel").archiveCount;
    assert.equal(count, 2);

    // Replaying the stateless request yields the very same previews and no additional archives.
    const replayContents = structuredClone(result.payload.request.contents);
    const replay = app.applyGeminiLocalCuts(
      { conversation_id: "conv_parallel", model: "gemini-2.5-pro", request: { contents: replayContents } },
      settings,
      store,
    );
    const replayed = replay.payload.request.contents;
    assert.equal(replayed[2].parts[0].functionResponse.response.output, preview1);
    assert.equal(replayed[3].parts[0].functionResponse.response.output, preview2);
    assert.equal(store.getSessionState("conv_parallel").archiveCount, 2);
  } finally {
    store.close();
  }
});

test("Bridge replays immutable preview when Antigravity tool alias differs, but not after arguments change", async (t) => {
  const dir = tempDir(t);
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const store = await app.openSpineStore(dir);
  const body = "file content line\n".repeat(20000);
  try {
    const archived = hook(dir, {
      conversationId: "conv_alias", stepIdx: 1,
      toolCall: { id: "call_alias", name: "read_file", args: { Path: "src/module.ts" } },
      result: body,
    });
    assert.match(archived.overwriteResult ?? "", /\[shadow:ingress:call_alias\]/);

    const run = (callArgs) => {
      const call = { name: "view_file", id: "call_alias", args: callArgs };
      const contents = [
        { role: "user", parts: [{ text: "Read it." }] },
        { role: "model", parts: [{ functionCall: call }] },
        { role: "user", parts: [{ functionResponse: { ...call, response: { output: body } } }] },
      ];
      return app.applyGeminiLocalCuts(
        { conversation_id: "conv_alias", model: "gemini-2.5-pro", request: { contents } },
        settings,
        store,
      ).payload.request.contents[2].parts[0].functionResponse.response.output;
    };
    const same = run({ AbsolutePath: "src/module.ts" });
    assert.ok(same.startsWith("file content line\n"));
    assert.match(same, /\[shadow:ingress:call_alias\]/);
    const changedArgs = run({ AbsolutePath: "src/other.ts" });
    assert.equal(changedArgs, body, "different path must not reuse another call's preview");
  } finally {
    store.close();
  }
});

test("Hook pairs the requested tool across interleaved host messages and ignores non-tool rows", async (t) => {
  const dir = tempDir(t);
  const bigA = "RUN_A_OUTPUT\n" + "a-line\n".repeat(30000);
  const bigB = "READ_B_OUTPUT\n" + "b-line\n".repeat(30000);
  const tp = transcript(dir, [
    { step_index: 0, type: "USER_INPUT", status: "DONE", content: "Do both" },
    {
      step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "",
      tool_calls: [
        { id: "call_A", name: "run_command", args: { CommandLine: "make" } },
        { id: "call_B", name: "view_file", args: { Path: "src/b.ts" } },
      ],
    },
    { step_index: 2, type: "SYSTEM_MESSAGE", status: "DONE", content: "host context" },
    { step_index: 3, type: "RUN_COMMAND", status: "DONE", content: bigA },
    { step_index: 4, type: "VIEW_FILE", status: "DONE", content: bigB },
    { step_index: 5, type: "CONVERSATION_HISTORY", status: "DONE", content: "META_NOT_TOOL" },
  ]);
  const env = { ...process.env, SPINE_SHADOW_DIR: dir, SPINE_AUTO_BRIDGE: "0" };
  const hookOut = (payload) => {
    const r = spawnSync(process.execPath, [bundle, "hook", "post-tool-use"], {
      input: JSON.stringify(payload), encoding: "utf8", windowsHide: true, env,
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim() || "{}");
  };
  const a = hookOut({
    conversationId: "conv_tools", transcriptPath: tp, stepIdx: 3,
    toolCall: { id: "call_A", name: "run_command", args: { CommandLine: "make" } },
  });
  assert.match(a.overwriteResult ?? "", /\[shadow:ingress:call_A\]/);
  assert.match(a.overwriteResult ?? "", /RUN_A_OUTPUT/);
  const b = hookOut({
    conversationId: "conv_tools", transcriptPath: tp, stepIdx: 4,
    toolCall: { id: "call_B", name: "view_file", args: { Path: "src/b.ts" } },
  });
  assert.match(b.overwriteResult ?? "", /\[shadow:ingress:call_B\]/);
  assert.match(b.overwriteResult ?? "", /READ_B_OUTPUT/);
  const nonTool = hookOut({
    conversationId: "conv_tools", transcriptPath: tp, stepIdx: 5,
    toolCall: { id: "call_C", name: "run_command", args: { CommandLine: "make" } },
  });
  assert.deepEqual(nonTool, {}, "CONVERSATION_HISTORY is not a tool result");
  const wrongName = hookOut({
    conversationId: "conv_tools", transcriptPath: tp, stepIdx: 4,
    toolCall: { id: "call_C", name: "run_command", args: { CommandLine: "other" } },
  });
  assert.deepEqual(wrongName, {}, "mismatched tool name must fail open");
});

test("Hook fails closed on duplicate truncated full rows and archives ERROR_MESSAGE tools", async (t) => {
  const dir = tempDir(t);
  const env = { ...process.env, SPINE_SHADOW_DIR: dir, SPINE_AUTO_BRIDGE: "0" };
  const dupMain = transcript(
    path.join(dir),
    [
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ id: "dup_call", name: "run_command", args: { CommandLine: "make" } }] },
      { step_index: 2, type: "RUN_COMMAND", status: "DONE", content: "short... [truncated]", truncated_fields: ["content"] },
    ],
    [
      { step_index: 2, type: "RUN_COMMAND", status: "DONE", content: "FIRST_FULL\n" + "x\n".repeat(40000) },
      { step_index: 2, type: "RUN_COMMAND", status: "DONE", content: "SECOND_FULL\n" + "y\n".repeat(40000) },
    ],
  );
  const r1 = spawnSync(process.execPath, [bundle, "hook", "post-tool-use"], {
    input: JSON.stringify({
      conversationId: "conv_dup", transcriptPath: dupMain, stepIdx: 2,
      toolCall: { id: "dup_call", name: "run_command", args: { CommandLine: "make" } },
    }),
    encoding: "utf8", windowsHide: true, env,
  });
  assert.deepEqual(JSON.parse(r1.stdout), {});

  const dir2 = path.join(dir, "error");
  fs.mkdirSync(dir2);
  const errorText = "Traceback (most recent call last):\n" + "error detail line\n".repeat(20000);
  const errorTranscript = transcript(dir2, [
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ id: "fail_call", name: "run_command", args: { CommandLine: "npm test" } }] },
    { step_index: 2, type: "ERROR_MESSAGE", status: "ERROR", error: errorText },
  ]);
  const r2 = spawnSync(process.execPath, [bundle, "hook", "post-tool-use"], {
    input: JSON.stringify({
      conversationId: "conv_err", transcriptPath: errorTranscript, stepIdx: 2, error: "exit status 1",
      toolCall: { id: "fail_call", name: "run_command", args: { CommandLine: "npm test" } },
    }),
    encoding: "utf8", windowsHide: true, env: { ...env, SPINE_SHADOW_DIR: dir2 },
  });
  const out = JSON.parse(r2.stdout);
  assert.match(out.overwriteResult ?? "", /\[shadow:ingress:fail_call\]/);
  assert.match(out.overwriteResult ?? "", /Traceback/);
});

test("sessions with the same toolCallId keep independent originals (upstream session.id isolation)", async (t) => {
  const dir = tempDir(t);
  const rawA = "session A output\\n".repeat(5000);
  const rawB = "session B output\\n".repeat(5000);
  const a = hook(dir, {
    conversationId: "conv_A", stepIdx: 1,
    toolCall: { id: "call_1", name: "read_file", args: { Path: "a" } },
    result: rawA,
  });
  assert.match(a.overwriteResult ?? "", /\[shadow:ingress:call_1\]/);
  const b = hook(dir, {
    conversationId: "conv_B", stepIdx: 1,
    toolCall: { id: "call_1", name: "read_file", args: { Path: "b" } },
    result: rawB,
  });
  assert.match(b.overwriteResult ?? "", /\[shadow:ingress:call_1\]/);
  const store = await app.openSpineStore(dir);
  try {
    assert.equal(store.getScopedBlob("ingress:call_1", "conv_A").rawText, rawA);
    assert.equal(store.getScopedBlob("ingress:call_1", "conv_B").rawText, rawB);
  } finally {
    store.close();
  }
});

test("Bridge keeps committed previews in middle history and does not re-offload old uncommitted turns", async (t) => {
  const dir = tempDir(t);
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const store = await app.openSpineStore(dir);
  const body = "middle turn evidence\n".repeat(20000);
  try {
    const call = { name: "read_file", id: "call_middle" };
    const contents = [
      { role: "user", parts: [{ text: "First task" }] },
      { role: "model", parts: [{ functionCall: { ...call, args: { Path: "mid.md" } } }] },
      { role: "user", parts: [{ functionResponse: { ...call, response: { output: body } } }] },
      { role: "model", parts: [{ text: "Middle answer" }] },
      { role: "user", parts: [{ text: "Next task" }] },
    ];
    // Not the active tail -> do not suddenly offload a completed middle turn.
    const unchanged = app.applyGeminiLocalCuts(
      { conversation_id: "conv_mid", request: { contents: structuredClone(contents) } },
      settings,
      store,
    );
    assert.equal(unchanged.newCuts, 0);
    assert.equal(unchanged.payload.request.contents[2].parts[0].functionResponse.response.output, body);
    assert.equal(store.getScopedBlob("ingress:call_middle", "conv_mid"), undefined);

    // Hook offloads that tool while the result was still eligible upstream.
    hook(dir, {
      conversationId: "conv_mid", stepIdx: 2,
      toolCall: { id: "call_middle", name: "read_file", args: { Path: "mid.md" } },
      result: body,
    });
    const preview = store.getScopedBlob("ingress:call_middle", "conv_mid") &&
      JSON.parse(store.getScopedBlob("ingress:call_middle", "conv_mid").metaJson).preview;
    const advanced = app.applyGeminiLocalCuts(
      { conversation_id: "conv_mid", request: { contents: structuredClone(contents) } },
      settings,
      store,
    );
    assert.equal(advanced.payload.request.contents[2].parts[0].functionResponse.response.output, preview);
  } finally {
    store.close();
  }
});

test("Bridge fails open when a stored ingress ID is reused for different bytes", async (t) => {
  const dir = tempDir(t);
  const settings = app.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const store = await app.openSpineStore(dir);
  const original = "bridge original\n".repeat(10000);
  const replacement = "bridge replacement with a different tail\n".repeat(10000);
  try {
    const call = { name: "read_file", id: "call_same_id" };
    const messages = [
      { role: "user", parts: [{ text: "Read it." }] },
      { role: "model", parts: [{ functionCall: { ...call, args: { Path: "notes.md" } } }] },
      { role: "user", parts: [{ functionResponse: { ...call, response: { output: original } } }] },
    ];
    const first = app.applyGeminiLocalCuts(
      { conversation_id: "conv_reused_id", request: { contents: structuredClone(messages) } },
      settings,
      store,
    ).payload.request.contents[2].parts[0].functionResponse.response.output;
    assert.match(first, /\[shadow:ingress:call_same_id\]/);
    assert.equal(store.getScopedBlob("ingress:call_same_id", "conv_reused_id").rawText, original);

    const edited = structuredClone(messages);
    edited[2].parts[0].functionResponse.response.output = replacement;
    const second = app.applyGeminiLocalCuts(
      { conversation_id: "conv_reused_id", request: { contents: edited } },
      settings,
      store,
    ).payload.request.contents[2].parts[0].functionResponse.response.output;
    assert.equal(second, replacement, "different bytes must not be replaced by the first immutable preview");
    assert.equal(store.getScopedBlob("ingress:call_same_id", "conv_reused_id").rawText, original);
    assert.equal(store.getSessionState("conv_reused_id").archiveCount, 1);
  } finally {
    store.close();
  }
});
