import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildSendLess, decideThunder, sharedPrefixLength } from "../src/upstream/thunder.js";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const upstreamDir = join(rootDir, "src", "upstream");
const manifest = JSON.parse(readFileSync(join(upstreamDir, "source.json"), "utf8"));

function gitBlobSha1(text) {
  const bytes = Buffer.from(text);
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

test("Upstream Thunder path matches the pinned v1.3.0 source manifest", () => {
  assert.equal(manifest.version, "1.3.0");
  assert.equal(manifest.revision, "7d8e09b1b94831970fd31526c86d8ad23a591e73");
  assert.equal(
    gitBlobSha1(readFileSync(join(upstreamDir, "thunder.js"), "utf8")),
    manifest.files["thunder.js"],
  );
  assert.equal(
    gitBlobSha1(readFileSync(join(upstreamDir, "index.js"), "utf8")),
    manifest.files["index.js"],
  );
});

test("sharedPrefixLength handles empty inputs and 64-character chunk boundaries", () => {
  assert.equal(sharedPrefixLength("", "abc"), 0);
  assert.equal(sharedPrefixLength("abc", ""), 0);
  assert.equal(sharedPrefixLength("", ""), 0);
  assert.equal(sharedPrefixLength("short", "shorter"), 5);
  assert.equal(sharedPrefixLength("abcdef", "abc"), 3);
  assert.equal(sharedPrefixLength("abcdef", "xbcdef"), 0);
  assert.equal(sharedPrefixLength("完全一致", "完全一致"), 4);

  for (const length of [63, 64, 65, 127, 128, 129, 300]) {
    const prefix = "p".repeat(length);
    assert.equal(sharedPrefixLength(`${prefix}A`, `${prefix}B`), length);
    assert.equal(sharedPrefixLength(`${prefix}A`, `${prefix}A`), length + 1);
  }
});

test("decideThunder applies 90% prefix threshold and 27B token cap boundaries", () => {
  assert.equal(decideThunder({ previous: "", next: "anything" }), "send-less");
  assert.equal(decideThunder({ previous: "anything", next: "" }), "send-less");

  const previous = "a".repeat(100);
  assert.equal(decideThunder({ previous, next: `${"a".repeat(90)}bbbbbbbbbb` }), "attach");
  assert.equal(decideThunder({ previous, next: `${"a".repeat(89)}bbbbbbbbbbb` }), "send-less");
  assert.equal(decideThunder({ previous: "a".repeat(1000), next: `${"a".repeat(899)}b` }), "send-less");
  assert.equal(decideThunder({ previous: "a".repeat(1000), next: `${"a".repeat(900)}b` }), "attach");

  // Only exact modelKind "27b" is subject to attachMaxTokens (default 80,000).
  assert.equal(decideThunder({ previous, next: previous, modelKind: "flash", prefixTokens: 500000 }), "attach");
  assert.equal(decideThunder({ previous, next: previous, modelKind: "other", prefixTokens: 500000 }), "attach");
  assert.equal(decideThunder({ previous, next: previous, modelKind: "27b", prefixTokens: 80000 }), "attach");
  assert.equal(decideThunder({ previous, next: previous, modelKind: "27b", prefixTokens: 80001 }), "send-less");
  assert.equal(decideThunder({ previous, next: previous, modelKind: "27b", prefixTokens: undefined }), "attach");
  assert.equal(
    decideThunder({ previous, next: previous, modelKind: "27b", prefixTokens: 1001, attachMaxTokens: 1000 }),
    "send-less",
  );
  assert.equal(
    decideThunder({ previous, next: previous, modelKind: "27b", prefixTokens: 1000, attachMaxTokens: 1000 }),
    "attach",
  );
});

test("buildSendLess formats facts and truncates prose on code point boundaries", () => {
  const basic = buildSendLess({
    taskLine: "Fix the failing test",
    uncovered: "new context",
    facts: [
      { role: "tool", line: "exit code 1" },
      { line: "missing role" },
      { role: "assistant", line: "" },
      "plain fact",
      "",
      null,
      undefined,
      false,
      0,
    ],
  });
  assert.equal(basic, [
    "Fix the failing test",
    "Facts already copied locally:",
    "- [tool] exit code 1",
    "- [unknown] missing role",
    "- [unknown] plain fact",
    "Uncovered prose to summarize:",
    "new context",
  ].join("\n"));

  assert.equal(buildSendLess({}), [
    "Continue the current task.",
    "Facts already copied locally:",
    "- (none)",
    "Uncovered prose to summarize:",
    "(none)",
  ].join("\n"));

  // Budget is floor(proseTokens) * 12 units: ASCII char = 3, CJK char = 8, surrogate pair = 6.
  const asciiTrimmed = buildSendLess({ uncovered: "abcdefghij", facts: [], proseTokens: 1 });
  assert.ok(asciiTrimmed.endsWith("Uncovered prose to summarize:\nabcd"));

  const cjkTrimmed = buildSendLess({ uncovered: "一二三四五", facts: [], proseTokens: 2 });
  assert.ok(cjkTrimmed.endsWith("Uncovered prose to summarize:\n一二三"));

  const emoji = "😀😀😀😀😀"; // 5 emoji * 6 units = 30; budget 24 fits 4 emoji.
  const emojiTrimmed = buildSendLess({ uncovered: emoji, facts: [], proseTokens: 2 });
  const proseLine = emojiTrimmed.split("\n").at(-1);
  assert.equal(proseLine, "😀😀😀😀");
  assert.equal(proseLine.isWellFormed(), true);

  assert.ok(buildSendLess({ uncovered: "abcd", facts: [], proseTokens: 0.9 }).endsWith("\n(none)"));
  assert.ok(buildSendLess({ uncovered: "abcd", facts: [], proseTokens: 0 }).endsWith("\n(none)"));

  const defaultCap = buildSendLess({ uncovered: "x".repeat(130000), facts: [] });
  assert.equal(defaultCap.split("\n").at(-1).length, 128000);
});

// Set SPINE_UPSTREAM_REF_DIR to a separately installed DSH v1.3.0 checkout.
function findEngineReference() {
  const candidate = process.env.SPINE_UPSTREAM_REF_DIR;
  if (!candidate) return;
  const reference = resolve(candidate);
  for (const file of ["index.js", "thunder.js", "plan.js"]) {
    assert.equal(gitBlobSha1(readFileSync(join(reference, file), "utf8")), manifest.files[file]);
  }
  assert.ok(existsSync(join(reference, "test/helpers/runtime.mjs")));
  return reference;
}

test("upstream DSH Live Compact uses one model read for each Thunder path (attach or send-less)", async (t) => {
  const reference = findEngineReference();
  if (!reference) {
    t.skip("Pinned DSH v1.3.0 engine checkout with node_modules is unavailable; pure-function checks still ran.");
    return;
  }

  const tempDir = mkdtempSync(join(tmpdir(), "thunder-accept-"));

  const runnerPath = join(tempDir, "runner.mjs");
  try {
  const runnerSource = `
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const ref = ${JSON.stringify(reference)};
const load = (rel) => import(pathToFileURL(join(ref, rel)).href);
const { runtime, fixture } = await load("test/helpers/runtime.mjs");
const { messageText } = await load("plan.js");
const { decideThunder } = await load("thunder.js");
const { loadBase } = await load("adapter.js");
const { BasicCompactionEngine } = await loadBase();

const results = {};

function makeHarness(env = {}) {
  const state = { calls: [], officialInputs: [], reply: "Summary of completed task." };
  const t = { _after: null, after(fn) { this._after = fn; } };
  const h = runtime(t, {
    modelTransport: (options) => ({
      async *[Symbol.asyncIterator]() {
        state.calls.push(options.messages.map((m) => ({ role: m.role, text: messageText(m) })));
        if (state.reply !== null) {
          yield { type: "text-delta", index: 0, text: state.reply };
        }
        yield { type: "finish", reason: { kind: "stop" } };
      },
    }),
  });
  // runtime() clears SPINE_* variables on creation, so apply scenario env afterwards.
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  return { state, h, cleanup: () => t._after() };
}

function makeAgentAndInput(f) {
  const agent = { ...f.agent(), options: { provider: "fixture", model: "mock-model" } };
  const messages = f.session.deriveMessages();
  return { agent, input: { messages, tools: [] } };
}

function makeEngine(h, state) {
  const { engine } = h.engine({ summarizationProvider: "fixture", summarizationModel: "mock-model" });
  const original = engine.summarizeOfficial.bind(engine);
  engine.summarizeOfficial = async (input, ...rest) => {
    state.officialInputs.push(input.messages.length);
    return original(input, ...rest);
  };
  return engine;
}

const signal = () => new AbortController().signal;

// 1. Default off (SPINE_THUNDER unset): even with a matching prefix, official input is unchanged.
{
  delete process.env.SPINE_THUNDER;
  delete process.env.SPINE_THUNDER_MODEL;
  const { state, h, cleanup } = makeHarness();
  try {
    const f = h.use(fixture());
    const engine = makeEngine(h, state);
    const { agent, input } = makeAgentAndInput(f);
    engine.stateFor(agent).lastPrefix = input.messages.map(messageText).join("\\n\\n");
    engine.stateFor(agent).lastPrefixTokens = 10;
    const result = await engine.summarize(input, agent, signal());
    assert.equal(state.calls.length, 1);
    assert.equal(state.calls[0].length, input.messages.length + 1); // original messages + host compaction instruction
    for (let i = 0; i < input.messages.length; i++) {
      assert.equal(state.calls[0][i].text, messageText(input.messages[i]));
    }
    assert.equal(result.provider, "fixture");
    results.thunderOffPassesOriginal = true;
  } finally { await cleanup(); }
}

// 2. SPINE_THUNDER=1 with empty lastPrefix (first compaction): single model read, slim payload only.
{
  const { state, h, cleanup } = makeHarness({ SPINE_THUNDER: "1", SPINE_THUNDER_MODEL: undefined });
  try {
    const f = h.use(fixture());
    const engine = makeEngine(h, state);
    const { agent, input } = makeAgentAndInput(f);
    const result = await engine.summarize(input, agent, signal());
    const diag = () => JSON.stringify({ officialInputs: state.officialInputs, callLens: state.calls.map((c) => c.length), firstTwo: state.calls[0]?.slice(0, 2) });
    assert.equal(state.calls.length, 1, "send-less must issue exactly one model read: " + diag());
    // slim user message + host compaction instruction only; full history is not attached first.
    assert.equal(state.calls[0].length, 2, diag());
    assert.equal(state.calls[0][0].role, "user");
    const slim = state.calls[0][0].text;
    assert.ok(slim.includes("Facts already copied locally:"));
    assert.ok(slim.includes("Uncovered prose to summarize:"));
    assert.ok(slim.startsWith("读取日志并继续当前任务。"));
    assert.equal(result.summary[0].text, "Summary of completed task.");
    assert.equal(f.summaries().length, 0, "summarize() itself does not commit host compaction events");
    results.firstStepSendLess = { modelReads: state.calls.length, sentMessages: state.calls[0].length };
  } finally { await cleanup(); }
}

// 3. Tail append keeps previous-prefix ratio = 1 -> attach; rewritten history head -> send-less.
{
  const { state, h, cleanup } = makeHarness({ SPINE_THUNDER: "1", SPINE_THUNDER_MODEL: undefined });
  try {
    const f = h.use(fixture());
    const { engine } = h.engine({ summarizationProvider: "fixture", summarizationModel: "mock-model" });
    const { agent, input } = makeAgentAndInput(f);
    const joined = input.messages.map(messageText).join("\\n\\n");
    const st = engine.stateFor(agent);
    st.lastPrefix = joined;
    st.lastPrefixTokens = 1000;
    await engine.summarize(input, agent, signal());
    assert.equal(state.calls.length, 1);
    assert.equal(state.calls[0].length, input.messages.length + 1);

    state.calls.length = 0;
    // Simulating pure tail growth: remembered prefix is unchanged at the start of next.
    st.lastPrefix = joined.slice(0, Math.floor(joined.length / 2));
    await engine.summarize(input, agent, signal());
    assert.equal(state.calls.length, 1);
    assert.equal(state.calls[0].length, input.messages.length + 1);

    state.calls.length = 0;
    // Simulating compaction/history rewrite: early prefix is replaced, so shared prefix drops.
    st.lastPrefix = joined;
    const rewritten = "COMPACTED_SUMMARY_HEAD " + joined.slice(Math.floor(joined.length / 2));
    const rewrittenMessages = [{ role: "user", content: [{ type: "text", text: rewritten }] }, ...input.messages.slice(1)];
    await engine.summarize({ ...input, messages: rewrittenMessages }, agent, signal());
    assert.equal(state.calls.length, 1);
    assert.equal(state.calls[0].length, 2);
    results.attachThenSendLess = true;
  } finally { await cleanup(); }
}

// 4. Model selection env: 27b honors 80k cap, flash ignores it.
{
  const { state, h, cleanup } = makeHarness({ SPINE_THUNDER: "1" });
  try {
    const f = h.use(fixture());
    const { engine } = h.engine({ summarizationProvider: "fixture", summarizationModel: "mock-model" });
    const { agent, input } = makeAgentAndInput(f);
    const st = engine.stateFor(agent);
    st.lastPrefix = input.messages.map(messageText).join("\\n\\n");

    process.env.SPINE_THUNDER_MODEL = "27b";
    st.lastPrefixTokens = 80000;
    await engine.summarize(input, agent, signal());
    assert.equal(state.calls.at(-1).length, input.messages.length + 1);

    st.lastPrefixTokens = 80001;
    await engine.summarize(input, agent, signal());
    assert.equal(state.calls.at(-1).length, 2);

    process.env.SPINE_THUNDER_MODEL = "flash";
    st.lastPrefixTokens = 80001;
    await engine.summarize(input, agent, signal());
    assert.equal(state.calls.at(-1).length, input.messages.length + 1);

    process.env.SPINE_THUNDER_MODEL = "unrecognized-model";
    st.lastPrefixTokens = 80001;
    await engine.summarize(input, agent, signal());
    assert.equal(state.calls.at(-1).length, input.messages.length + 1);
    results.modelKindThresholds = true;
  } finally { await cleanup(); }
}

// 5. Local approved card cut bypasses official summarization and the Thunder path.
{
  const { state, h, cleanup } = makeHarness({ SPINE_THUNDER: "1", SPINE_THUNDER_MODEL: undefined });
  try {
    const f = h.use(fixture());
    const { engine } = h.engine({ summarizationProvider: "fixture", summarizationModel: "mock-model" });
    const { agent, input } = makeAgentAndInput(f);
    const result = await engine.summarize({
      ...input,
      liveCompact: { card: { ok: true, text: "LOCAL_APPROVED_CARD", needsBackup: false } },
    }, agent, signal());
    assert.equal(result.provider, "local");
    assert.equal(result.model, "spine-extract");
    assert.equal(state.calls.length, 0, "local cut must not call model transport");
    results.localCutBypassesThunder = true;
  } finally { await cleanup(); }
}

// 6. Fail-closed guards: empty host summary and the DSH Live Compact guard for unusable summaries throw without committing.
{
  const { state, h, cleanup } = makeHarness({ SPINE_THUNDER: "1", SPINE_THUNDER_MODEL: undefined });
  try {
    const f = h.use(fixture());
    const { engine } = h.engine({ summarizationProvider: "fixture", summarizationModel: "mock-model" });
    const { agent, input } = makeAgentAndInput(f);

    state.reply = null; // model stream finishes with no text blocks
    await assert.rejects(engine.summarize(input, agent, signal()), /summarization produced no text summary content/);
    assert.equal(f.summaries().length, 0);

    // Patch BasicCompactionEngine.prototype.summarize in this child process to exercise the DSH Live Compact guard.
    const original = BasicCompactionEngine.prototype.summarize;
    BasicCompactionEngine.prototype.summarize = async () => ({ summary: [{ type: "text", text: "   " }] });
    try {
      await assert.rejects(engine.summarize(input, agent, signal()), /spine: official summarizer returned no usable summary/);
    } finally {
      BasicCompactionEngine.prototype.summarize = original;
    }
    assert.equal(f.summaries().length, 0);
    results.failClosed = true;
  } finally { await cleanup(); }
}

// 7. rememberPrefix upstream behavior: records only when SPINE_THUNDER=1, joins with single "\\n".
{
  const { state, h, cleanup } = makeHarness({ SPINE_THUNDER: "1", SPINE_THUNDER_MODEL: undefined });
  try {
    const f = h.use(fixture());
    const engine = makeEngine(h, state);
    const { agent, input } = makeAgentAndInput(f);
    engine.rememberPrefix(agent);
    const st = engine.stateFor(agent);
    const expectedSingleNewline = input.messages.map(messageText).join("\\n");
    assert.equal(st.lastPrefix, expectedSingleNewline);
    assert.equal(st.lastPrefixTokens, f.measure().totalTokens);

    process.env.SPINE_THUNDER = "0";
    engine.rememberPrefix(agent);
    assert.equal(st.lastPrefix, "");

    // Roundtrip: prefix remembered by maintenance, then consumed by summarize.
    process.env.SPINE_THUNDER = "1";
    engine.rememberPrefix(agent);
    const joined = input.messages.map(messageText).join("\\n\\n");
    const rememberedPrefix = st.lastPrefix;
    const expectedMode = decideThunder({
      previous: rememberedPrefix,
      next: joined,
      modelKind: "flash",
      prefixTokens: st.lastPrefixTokens,
    });
    await engine.summarize(input, agent, signal());
    assert.equal(state.calls.length, 1);
    assert.equal(
      state.calls[0].length,
      expectedMode === "attach" ? input.messages.length + 1 : 2,
    );
    results.rememberPrefixRoundtripMode = expectedMode;
    results.rememberPrefixSeparatorDiffers = rememberedPrefix !== joined;
    results.rememberPrefixSemantics = true;
  } finally { await cleanup(); }
}

delete process.env.SPINE_THUNDER;
delete process.env.SPINE_THUNDER_MODEL;
console.log(JSON.stringify(results));
`;
  writeFileSync(runnerPath, runnerSource, "utf8");

  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("SPINE_")),
  );
  const run = spawnSync(process.execPath, [runnerPath], {
    cwd: reference,
    env: cleanEnv,
    windowsHide: true,
    encoding: "utf8",
    timeout: 120000,
  });
  assert.equal(run.status, 0, `upstream engine runner failed:\n${run.stderr}\n${run.stdout}`);
  const outputLine = run.stdout.trim().split(/\r?\n/).at(-1);
  const results = JSON.parse(outputLine);
  assert.equal(results.thunderOffPassesOriginal, true);
  assert.deepEqual(results.firstStepSendLess, { modelReads: 1, sentMessages: 2 });
  assert.equal(results.attachThenSendLess, true);
  assert.equal(results.modelKindThresholds, true);
  assert.equal(results.localCutBypassesThunder, true);
  assert.equal(results.failClosed, true);
  assert.equal(results.rememberPrefixSemantics, true);
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
