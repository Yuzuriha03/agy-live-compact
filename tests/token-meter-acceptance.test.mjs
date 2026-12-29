import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyGeminiLocalCuts,
  evaluateIngressOffload,
  extractGeminiUsageMetadata,
  hydratePenroRuntime,
  loadSettings,
  observeProviderUsage,
  openSpineStore,
  serializePenroRuntime,
} from "../dist/agy-live-compact.mjs";

const ROUTE = "/v1internal:streamGenerateContent";

const user = (text) => ({ role: "user", parts: [{ text }] });
const assistantText = (text) => ({ role: "model", parts: [{ text }] });

function mixedSurfaceConversation() {
  return [
    user("请分析这段代码并找出 bug。" + "详细背景。".repeat(50)),
    {
      role: "model",
      parts: [
        { thought: true, text: "让我仔细思考一下这个问题，应该先检查边界条件和异常分支。".repeat(40) },
        { text: "我来看看。" },
        { functionCall: { id: "c1", name: "read_file", args: { Path: "src/a.ts" } } },
        { functionCall: { id: "c2", name: "read_file", args: { Path: "src/b.ts" } } },
      ],
    },
    {
      role: "user",
      parts: [
        { functionResponse: { id: "c1", name: "read_file", response: { output: "export const a = 1;\n".repeat(200) } } },
        { functionResponse: { id: "c2", name: "read_file", response: { output: "export const b = 2;\n".repeat(200) } } },
      ],
    },
  ];
}

function anchorBaseConversation() {
  return [
    user("Inspect module alpha and preserve all constraints. " + "detail ".repeat(40)),
    { role: "model", parts: [{ functionCall: { id: "call-1", name: "read_file", args: { Path: "src/alpha.ts" } } }] },
    {
      role: "user",
      parts: [{
        functionResponse: {
          id: "call-1",
          name: "read_file",
          response: { output: "const alpha = 1;\n".repeat(60) },
        },
      }],
    },
    assistantText("Alpha module reviewed; constraints preserved."),
    user("Continue with the compatibility check."),
  ];
}

function maintenanceConversation() {
  const contents = [user("task")];
  for (let n = 1; n <= 4; n++) {
    const tool = { name: "run_command", id: "call_" + n };
    contents.push(
      { role: "model", parts: [{ functionCall: { ...tool, args: { command: "run " + n } } }] },
      { role: "user", parts: [{ functionResponse: {
        ...tool, response: { output: ("worker " + n + " log line\n").repeat(1700) },
      } }] },
    );
  }
  return contents;
}

const midTurnSettings = { localCut: true, midTurnCut: true, keepRounds: 1, minTokens: 1000, midTurnMinTokens: 1 };

async function createFixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-token-meter-"));
  const settings = loadSettings({
    SPINE_SHADOW_DIR: root,
    SPINE_AUTO_BRIDGE: "0",
    SPINE_MODE: "penro",
  });
  Object.assign(
    settings,
    {
      mode: "penro",
      standDown: false,
      localCut: false,
      ingressOffload: false,
      stageFold: false,
      midTurnCut: false,
      minTokens: 100_000_000,
      stopCutCeiling: 1_000_000_000,
      cooldownMs: 0,
      contextWindow: 1_000_000,
      activeModel: "gemini-2.5-pro",
    },
    overrides
  );
  const store = await openSpineStore(root);
  let clock = 1_700_000_000_000;
  let sequence = 0;

  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  });

  const payloadFor = (contents, options = {}) => ({
    model: options.model ?? "gemini-2.5-pro",
    session_id: options.sessionId ?? `meter-session-${sequence}`,
    ...(options.topExtra ?? {}),
    request: {
      contents,
      ...(options.requestExtra ?? {}),
    },
  });

  const send = (contents, options = {}) => {
    clock += 1_000;
    const opts = { sessionId: `meter-session-${++sequence}`, ...options };
    return applyGeminiLocalCuts(payloadFor(contents, opts), settings, store, opts.route ?? ROUTE, clock);
  };

  // Public stand-down entry point isolates the pure planner surface estimate.
  const heuristic = (contents) =>
    applyGeminiLocalCuts(
      payloadFor(contents, { sessionId: "pure-price-probe" }),
      { ...settings, standDown: true },
      store,
      ROUTE,
      clock
    ).beforeTokens;

  const sessionState = (outcome) => store.getSessionState(outcome.conversationKey, settings.mode);
  const runtime = (outcome) => {
    const state = sessionState(outcome);
    return hydratePenroRuntime(
      settings,
      undefined,
      settings.contextWindow,
      undefined,
      state.penroStateJson
    );
  };

  // Mirror the public bridge observation path: a request has already gone
  // through applyGeminiLocalCuts, then its response usage updates that session.
  const observeUsage = (outcome, promptTokens, outputTokens) => {
    const state = sessionState(outcome);
    const penro = runtime(outcome);
    observeProviderUsage(penro, promptTokens, outputTokens);
    state.penroStateJson = serializePenroRuntime(penro, outcome.activeModel);
    if (promptTokens > 0) state.totalTokensEst = Math.round(promptTokens);
    store.upsertSessionState(state);
  };

  return { root, settings, store, send, heuristic, sessionState, runtime, observeUsage };
}

function assertUnchangedSurface(outcome, expectedContents) {
  assert.equal(outcome.newCuts, 0);
  assert.equal(outcome.replayedCuts, 0);
  assert.deepEqual(outcome.payload.request.contents, expectedContents);
}

test("411,072-char edge-CJK middle-ASCII text uses full official pricing without sampling", async (t) => {
  const fx = await createFixture(t);
  const text = "汉".repeat(65_536) + "abcdefgh".repeat(35_000) + "汉".repeat(65_536);
  assert.equal(text.length, 411_072);
  assert.equal(Math.ceil(text.length / 4) + 8, 102_776);

  assert.equal(fx.heuristic([user(text)]), 102_776);
  const outcome = fx.send([user(text)]);
  assert.equal(outcome.beforeTokens, 102_776);
  assert.equal(outcome.afterTokens, 102_776);

  // The standalone ingress estimator must use the same non-sampled formula.
  const ingressSettings = { ...fx.settings, ingressOffload: true, ingressMinTokens: 0 };
  const runtime = hydratePenroRuntime(
    ingressSettings,
    "gemini-3-pro",
    ingressSettings.contextWindow
  );
  const decision = evaluateIngressOffload({
    callId: "hetero_411072",
    toolName: "run_command",
    rawText: text,
    explicitIsError: false,
    settings: ingressSettings,
    sessionState: { conversationId: "meter-hetero", totalTokensEst: 50_000, penroStateJson: "" },
    runtime: { ...runtime, latest: 50_000 },
  });
  assert.equal(decision.rawTokens, 102_776);
});

test("English and 700-character Chinese user messages match official estimateMessage", async (t) => {
  const fx = await createFixture(t);
  const english = "The quick brown fox jumps over the lazy dog ".repeat(20).trim();
  const chinese = "这是一段用于测试上下文压缩阈值的中文文本，包含一些技术术语和标点符号。".repeat(20);
  assert.equal(chinese.length, 700);
  assert.equal(fx.heuristic([user(english)]), 228);
  assert.equal(fx.send([user(english)]).beforeTokens, 228);
  assert.equal(fx.heuristic([user(chinese)]), 183);
  assert.equal(fx.send([user(chinese)]).beforeTokens, 183);
});

test("mixed thought, text and parallel tool nodes cost [75, 334, 1008, 1008] and sum to 2,425", async (t) => {
  const fx = await createFixture(t);
  const contents = mixedSurfaceConversation();
  const [firstResponse, secondResponse] = contents[2].parts;
  const nodePrices = [
    fx.heuristic([contents[0]]),
    fx.heuristic([contents[1]]),
    fx.heuristic([{ role: "user", parts: [firstResponse] }]),
    fx.heuristic([{ role: "user", parts: [secondResponse] }]),
  ];
  assert.deepEqual(nodePrices, [75, 334, 1008, 1008]);
  assert.equal(nodePrices.reduce((a, b) => a + b, 0), 2_425);

  const outcome = fx.send(contents);
  assert.equal(outcome.beforeTokens, 2_425);
  assert.equal(outcome.afterTokens, 2_425);
  assert.equal(fx.sessionState(outcome).totalTokensEst, 2_425);
  assertUnchangedSurface(outcome, contents);
});

for (const engineMode of ["local", "cloud"]) {
  test(engineMode + " mid-turn pricing retains the system prefix while charging tool schemas once", async t => {
    const fx = await createFixture(t, { ...midTurnSettings, engineMode, billingMode: "metered" });
    const contents = maintenanceConversation();
    const systemInstruction = { parts: [{ text: "Z".repeat(84_000) }] };
    const tools = [{ functionDeclarations: [{ name: "run_command", description: "Run a command" }] }];
    const systemTokens = 21_004;
    const schemaTokens = Math.ceil(JSON.stringify(tools).length / 4) + 4;
    const outcome = fx.send(contents, { requestExtra: { systemInstruction, tools } });
    assert.equal(outcome.beforeTokens, fx.heuristic(contents) + systemTokens + schemaTokens);
    assert.equal(outcome.newCuts, 1, outcome.skipReason);
    const state = fx.sessionState(outcome);
    assert.equal(state.rollingRewriteTokens, outcome.afterTokens - systemTokens - fx.heuristic([contents[0]]));
    assert.deepEqual(outcome.payload.request.systemInstruction, systemInstruction);
    assert.deepEqual(outcome.payload.request.tools, tools);
    assert.equal(JSON.parse(state.surfaceGroupsJson)[0].id, "u000001");
    assert.deepEqual(outcome.payload.request.contents.slice(-2), contents.slice(-2));
  });
}

test("the upstream pre-step timeout cancels both synchronous and Bridge maintenance", async t => {
  const fx = await createFixture(t, { ...midTurnSettings, engineMode: "local", billingMode: "metered" });
  const timeout = AbortSignal.timeout;
  const timer = t.mock.method(AbortSignal, "timeout", ms =>
    ms === 3000 ? AbortSignal.abort(new Error("expired pre-step")) : timeout(ms));
  const contents = maintenanceConversation();
  for (const mode of [undefined, "bridge"]) {
    const payload = {
      session_id: mode ?? "sync", model: "gemini-2.5-pro",
      request: { contents, systemInstruction: { parts: [{ text: "Z".repeat(84_000) }] } },
    };
    const outcome = await applyGeminiLocalCuts(payload, fx.settings, fx.store, ROUTE, Date.now(), undefined, undefined, mode);
    assert.equal(outcome.skipReason, "maintenance-aborted");
    assert.equal(outcome.newCuts, 0);
    assert.deepEqual(outcome.payload, payload);
    assert.equal(fx.store.listCuts(outcome.conversationKey).length, 0);
    assert.equal(fx.sessionState(outcome).rollingRewriteTokens, 0);
  }
  assert.equal(timer.mock.calls.filter(call => call.arguments[0] === 3000).length, 2);
});

test("a thought-only model message prices as one official reasoning message", async (t) => {
  const fx = await createFixture(t);
  const thoughtOnly = { role: "model", parts: [{ thought: true, text: "想".repeat(4_000) }] };
  assert.equal(fx.heuristic([thoughtOnly]), 1_008);
  const outcome = fx.send([thoughtOnly]);
  assert.equal(outcome.beforeTokens, 1_008);
  assert.equal(outcome.afterTokens, 1_008);
  assert.equal(fx.sessionState(outcome).totalTokensEst, 1_008);
});

test("two user text blocks pay block overhead per block plus one role overhead", async (t) => {
  const fx = await createFixture(t);
  const first = "ab".repeat(21) + "x";
  const second = "界".repeat(19) + "123";
  const expected = (Math.ceil(first.length / 4) + 4) + (Math.ceil(second.length / 4) + 4) + 4;
  assert.equal(expected, 29);
  const outcome = fx.send([{ role: "user", parts: [{ text: first }, { text: second }] }]);
  assert.equal(outcome.beforeTokens, expected);
  assert.equal(outcome.afterTokens, expected);
  assert.equal(fx.sessionState(outcome).totalTokensEst, expected);
});

test("partial usage updates reconcile independent counters, final zeros and multiline SSE frames", () => {
  const first = { response: { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 } } };
  const last = { usageMetadata: { thoughtsTokenCount: 7, toolUsePromptTokenCount: 10 } };
  const stream = [
    "data: " + JSON.stringify(first),
    "",
    'data: {"usageMetadata":',
    'data: {"thoughtsTokenCount":7,"toolUsePromptTokenCount":10}}',
    "",
    'data: {"usageMetadata":{"totalTokenCount":137}}',
    "",
    "data: [DONE]",
  ].join("\r\n");
  assert.deepEqual(extractGeminiUsageMetadata(stream), { promptTokens: 110, outputTokens: 27 });
  const reset = { response: { usageMetadata: { candidatesTokenCount: 0, thoughtsTokenCount: 0 } } };
  assert.deepEqual(extractGeminiUsageMetadata(JSON.stringify([first, last, reset])), { promptTokens: 110, outputTokens: 0 });
  for (const end of [{ interrupted: true }, { response: { error: { code: 429 } } }]) {
    assert.equal(extractGeminiUsageMetadata(JSON.stringify([first, end])), null);
  }
  assert.equal(extractGeminiUsageMetadata(JSON.stringify({ usageMetadata: { promptTokenCount: 1.5 } })), null);
});

test("provider usage anchor survives an unchanged real request resend without counting output twice", async (t) => {
  const fx = await createFixture(t);
  const base = anchorBaseConversation();
  const estimated = fx.heuristic(base);
  assert.ok(estimated > 0 && estimated < 90_000);

  const first = fx.send(base, { sessionId: "usage-repeat" });
  assert.equal(first.beforeTokens, estimated);
  fx.observeUsage(first, 90_000, 500);

  const repeat = fx.send(base, { sessionId: "usage-repeat" });
  assertUnchangedSurface(repeat, base);
  assert.equal(repeat.beforeTokens, 90_000);
  assert.equal(fx.sessionState(repeat).totalTokensEst, 90_000);
  const penro = fx.runtime(repeat);
  assert.equal(penro.latest, 90_000);
  assert.equal(penro.latestFromUsage, true);
});

test("provider usage anchor applies official surface deltas after assistant and user appends", async (t) => {
  const reply = assistantText("Compatibility check passed. ".repeat(20));
  const followUp = user("Summarize the remaining migration risk in three concise bullets.");
  const base = anchorBaseConversation();

  await t.test("first appended assistant output replaces its estimated price", async (st) => {
    const fx = await createFixture(st);
    const first = fx.send(base, { sessionId: "usage-append-assistant" });
    fx.observeUsage(first, 90_000, 500);
    const appended = [...base, reply];
    const next = fx.send(appended, { sessionId: "usage-append-assistant" });
    assertUnchangedSurface(next, appended);
    assert.equal(next.beforeTokens, 90_000 + 500);
    assert.equal(fx.sessionState(next).totalTokensEst, 90_000 + 500);
  });

  await t.test("nodes after the first assistant add their heuristic surface delta", async (st) => {
    const fx = await createFixture(st);
    const first = fx.send(base, { sessionId: "usage-append-chain" });
    fx.observeUsage(first, 90_000, 500);
    const appended = [...base, reply, followUp];
    const expectedDelta = fx.heuristic([followUp]);
    const next = fx.send(appended, { sessionId: "usage-append-chain" });
    assertUnchangedSurface(next, appended);
    assert.equal(next.beforeTokens, 90_000 + 500 + expectedDelta);
    assert.equal(fx.sessionState(next).totalTokensEst, 90_000 + 500 + expectedDelta);
  });

  await t.test("a directly appended user node adds its heuristic price", async (st) => {
    const fx = await createFixture(st);
    const first = fx.send(base, { sessionId: "usage-append-user" });
    fx.observeUsage(first, 90_000, 500);
    const appended = [...base, followUp];
    const expectedDelta = fx.heuristic([followUp]);
    const next = fx.send(appended, { sessionId: "usage-append-user" });
    assertUnchangedSurface(next, appended);
    assert.equal(next.beforeTokens, 90_000 + expectedDelta);
    assert.equal(fx.sessionState(next).totalTokensEst, 90_000 + expectedDelta);
  });
});

test("a provider usage sample smaller than the estimated anchor falls back to full estimation", async (t) => {
  const fx = await createFixture(t);
  const base = anchorBaseConversation();
  const estimated = fx.heuristic(base);
  const first = fx.send(base, { sessionId: "usage-too-small" });
  assert.equal(first.beforeTokens, estimated);
  fx.observeUsage(first, 90_000, 500);
  const anchored = fx.send(base, { sessionId: "usage-too-small" });
  assert.equal(anchored.beforeTokens, 90_000, "precondition: this session must first use its valid anchor");

  // A newer response for that same real request reports an implausibly small
  // prompt usage. Its anchor is now active, but must not underprice H0.
  fx.observeUsage(anchored, 50, 10);

  const next = fx.send(base, { sessionId: "usage-too-small" });
  assert.equal(next.beforeTokens, estimated);
  assert.equal(fx.sessionState(next).totalTokensEst, estimated);
});

test("history rollback and prefix edits invalidate the old usage baseline", async (t) => {
  const base = anchorBaseConversation();
  const cases = [
    { id: "rollback", name: "history rollback removes anchored nodes", build: () => base.slice(0, 3) },
    {
      id: "early-edit",
      name: "early interior message edit keeps message count",
      build: () => {
        const edited = structuredClone(base);
        edited[0] = user(edited[0].parts[0].text + "\n\nAdditional historical correction: preserve legacy flag.".repeat(8));
        return edited;
      },
    },
    {
      id: "middle-edit",
      name: "middle assistant content edit keeps message count",
      build: () => {
        const edited = structuredClone(base);
        edited[3] = assistantText("Revised historical conclusion.".repeat(25));
        return edited;
      },
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async (st) => {
      const fx = await createFixture(st);
      const sessionId = "usage-invalidated-" + item.id;
      const first = fx.send(base, { sessionId });
      fx.observeUsage(first, 90_000, 500);
      const anchored = fx.send(base, { sessionId });
      assert.equal(anchored.beforeTokens, 90_000, "precondition: valid anchor must be active before history changes");

      const changed = item.build();
      const fullEstimate = fx.heuristic(changed);
      assert.notEqual(fullEstimate, 90_000);
      const next = fx.send(changed, { sessionId });
      assertUnchangedSurface(next, changed);
      assert.equal(next.beforeTokens, fullEstimate);
      assert.equal(fx.sessionState(next).totalTokensEst, fullEstimate);
    });
  }
});

test("model and request-header changes invalidate the old usage baseline", async (t) => {
  const base = anchorBaseConversation();
  const cases = [
    { name: "model change", options: { model: "gemini-3-flash" } },
    { name: "nested provider change", options: { requestExtra: { provider: "custom" } } },
    { name: "HTTP provider change", options: { route: "/v1beta/models/gemini-2.5-pro:generateContent" } },
    {
      name: "systemInstruction change",
      pricesHeaderContent: true,
      options: { requestExtra: { systemInstruction: { parts: [{ text: "New host system instruction." }] } } },
    },
    {
      name: "tools header change",
      pricesHeaderContent: true,
      options: {
        requestExtra: {
          tools: [{ functionDeclarations: [{ name: "extra_lookup", description: "Lookup a record", parameters: { type: "OBJECT" } }] }],
        },
      },
    },
    {
      name: "generationConfig change",
      options: { requestExtra: { generationConfig: { temperature: 0.2, maxOutputTokens: 8_192 } } },
    },
    { name: "project header change", options: { topExtra: { project: "projects/another-project" } } },
  ];

  for (const [index, item] of cases.entries()) {
    await t.test(item.name, async (st) => {
      const fx = await createFixture(st);
      const sessionId = `usage-header-${index}`;
      const first = fx.send(base, { sessionId });
      fx.observeUsage(first, 90_000, 500);
      const anchored = fx.send(base, { sessionId });
      assert.equal(anchored.beforeTokens, 90_000, "precondition: valid anchor must be active before header changes");

      // Full unanchored measurement includes the header's system prompt and
      // tool schema prices, so measure it on a fresh session with this header.
      const unanchoredBase = fx.send(base, { sessionId: `${sessionId}-fresh-base` });
      const fresh = fx.send(base, { sessionId: `${sessionId}-fresh-header`, ...item.options });
      const fullEstimate = fresh.beforeTokens;
      if (item.pricesHeaderContent) {
        assert.notEqual(
          fullEstimate,
          unanchoredBase.beforeTokens,
          "systemInstruction/tools must contribute non-zero header tokens to full estimation"
        );
      }
      const next = fx.send(base, { sessionId, ...item.options });
      assertUnchangedSurface(next, base);
      assert.equal(next.beforeTokens, fullEstimate);
      assert.equal(fx.sessionState(next).totalTokensEst, fullEstimate);
    });
  }
});
