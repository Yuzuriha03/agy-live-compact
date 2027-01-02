import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

// 1. Direct imports of vendored upstream modules (`src/upstream/*.js`) to run upstream's own test assertions!
import {
  POLICY_PRIORS,
  PolicyController,
  SessionEstimators,
  computeBashIngressThreshold,
  computeFixedCompactionCost,
  computeReworkCost,
  deletionBoundaryError,
  inventoryContext,
  resolveModelConservatism,
  resolvePriceRates,
  resolvePricingCliff,
  shouldOffloadMeasuredIngress,
  validateDeletionBoundary,
} from "../src/upstream/penro-policy.js";
import {
  buildCard,
  checkpointPointers,
  chooseKeptSpan,
  failureKeptLines,
  fitFailure,
  isToolFailure,
  keptToolRounds,
  latestToolRound,
  messageText,
  reservedCutEnd,
  resolveEngine,
  shadowSections,
  takeLocalCut,
  toolExcerpt,
} from "../src/upstream/plan.js";
import { engineConfig, hybridSettings } from "../src/upstream/settings.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const bundlePath = process.env.AGY_TEST_BUNDLE ? path.resolve(process.env.AGY_TEST_BUNDLE) : path.join(repoRoot, "dist", "agy-live-compact.mjs");
const packageVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;

let passed = 0;
async function runTest(name, fn) {
  await fn();
  passed++;
  console.log(`  ✓ [${passed}] ${name}`);
}

console.log(`=== agy-live-compact v${packageVersion} DSH Live Compact compatibility and integration tests ===`);

// ============================================================================
// PART A: VENDORED UPSTREAM MODULE INTEGRITY & UPSTREAM UNIT TESTS
// ============================================================================

await runTest("Vendored upstream core modules exist and are non-empty ESM sources", () => {
  const expectedFiles = [
    "penro-ids.js",
    "penro-presets.js",
    "penro-rates.js",
    "penro-estimators.js",
    "penro-policy.js",
    "plan.js",
    "cooldown.js",
    "settings.js",
    "thunder.js",
  ];
  for (const f of expectedFiles) {
    const full = path.join(repoRoot, "src", "upstream", f);
    assert.ok(fs.existsSync(full), `Missing vendored upstream module: ${f}`);
    assert.ok(fs.statSync(full).size > 200, `Unexpectedly small upstream module: ${f}`);
  }
});

await runTest("Upstream test/penro-policy.test.mjs: tariff priority, accounting, estimators, ski-rental & #116 boundary", () => {
  const rates = [2.5, 0.25, 15];
  const node = (id, kind, tokens) => ({ id, kind, tokens, complete: true });
  const history = [node("r1", "work", 80000), node("user", "user", 100), node("r2", "work", 1000)];

  assert.deepEqual(resolvePriceRates("deepseek/deepseek-v4.1-flash"), [0.15, 0.003, 0.6]);
  assert.deepEqual(resolvePriceRates("zai/glm-5.3-flash"), [0.15, 0.03, 0.5]);
  assert.deepEqual(resolvePriceRates("claude-opus-4-6-20260101"), [5, 0.5, 25]);
  assert.deepEqual(resolvePriceRates("hy4-flash", undefined, { input: 2, cacheRead: 1, output: 4 }), [2, 1, 4]);
  assert.deepEqual(resolvePriceRates("step-3.7-flash", rates, { input: 2, cacheRead: 1, output: 4 }), rates);
  assert.deepEqual(resolvePriceRates("any", [1, 0, 4]), [1, 0.05, 4]);
  assert.throws(() => resolvePriceRates("any", [1, 2, 4]));
  assert.equal(resolvePricingCliff("openai/gpt-5.4"), 272000);
  assert.equal(resolvePricingCliff("gemini-2.5-pro"), 200000);
  assert.equal(resolvePricingCliff("gpt-5.4-mini"), undefined);

  assert.equal(computeFixedCompactionCost(rates, 1, 10000, 100, 1000), 25000);
  assert.equal(computeReworkCost(rates, 1, 10000, 500), 39600);
  assert.equal(computeBashIngressThreshold(rates, 1, 0, 10, 650), 1300);
  const ok = (total, q = 0, latest = 0) =>
    shouldOffloadMeasuredIngress(rates, 1, latest, 10, total, 1000, q, POLICY_PRIORS.DEFAULT_READ_HARD_CAP, 990);
  assert.equal(ok(2159), false);
  assert.equal(ok(2160), true);
  assert.equal(ok(10000, 0.8, 2000000), false);
  assert.equal(ok(10000, 0.1, 100000), true);

  const e = new SessionEstimators("latest");
  assert.equal(e.getOffloadPrior(), 0.1);
  e.observeOffload(true);
  assert.equal(e.getOffloadPrior(), 2 / 11);
  e.observeReuse(20, true);
  assert.ok(e.getTau() > 10);
  assert.equal(e.getDoneMissRate(), 1);
  const pure = e.expectedFoldOut(2000);
  e.observeCompaction({
    kind: "fold",
    pool: "done",
    removedTokens: 8000,
    removedSummaryTokens: 2000,
    summaryTokens: 600,
  });
  assert.equal(e.expectedFoldOut(2000), pure);
  assert.ok(e.expectedFoldOut(2000, true) < pure);
  for (let i = 0; i < 300; i++) {
    e.observeReuse(9999);
    e.observeOffload(true);
  }
  assert.ok(e.getTau() <= 40 && e.getOffloadPrior() <= 0.85);
  assert.equal(e.getBrakingMargin(10000, POLICY_PRIORS.DEFAULT_READ_HARD_CAP), 3500);

  const p = new PolicyController({ usableWindow: 1000000, rates, cliff: 272000, preset: "latest" });
  const decision = p.decide(history, 271000);
  assert.equal(decision.mode, "cliff");
  assert.deepEqual(decision.candidateIds, ["r1"]);
  assert.equal(inventoryContext(history).activeTotalTokens, 1000);
  assert.equal(p.decide(history, 999999).mode, "urgent");
  assert.ok(!decision.authorizedIds.includes("user"));

  for (const model of ["hy4-flash", "glm-5.3-flash", "deepseek-v4.1-flash", "mini", "lite", "haiku", "nano", "small"]) {
    assert.deepEqual(resolveModelConservatism(model), { lambda: 2, activeWorkHysteresis: 2, fidelityContract: true });
  }
  assert.deepEqual(resolveModelConservatism("deepseek-v4-pro"), { lambda: 1, activeWorkHysteresis: 2, fidelityContract: false });
  assert.deepEqual(resolveModelConservatism("custom-model", "auto", "latest", undefined, { regime: "unlisted_cloud" }),
    { lambda: 2, activeWorkHysteresis: 2, fidelityContract: true });
  assert.deepEqual(resolveModelConservatism("custom-model", "auto", "latest", undefined, { regime: "unlisted_cloud", uncachedObserved: true }),
    { lambda: 3, activeWorkHysteresis: 2, fidelityContract: true });

  const env = { SPINE_INGRESS_MIN_TOKENS: "13500" };
  assert.equal(hybridSettings({}, env).ingressMinTokens, 13500);
  assert.equal(engineConfig({ ingressOffload: false, stageFold: false }).stageFold, undefined);

  const user = node("u", "user", 100);
  const cases = [
    ["done", "rentDone", [node("a", "work", 5500), user], 5060, 7],
    ["active", "rentActive", [user, ...Array.from({ length: 21 }, (_, i) => node("r" + i, "work", 2000))], 34960, 12],
    ["fold", "rentSummary", [node("x1", "summary", 6000), node("x2", "summary", 6000), user], 7500, 5],
  ];
  for (const [mode, key, nodes, rent, due] of cases) {
    const config = { usableWindow: 200000, rates: [1, 1, 1] };
    const latest = new PolicyController({ ...config, lambda: 2, preset: "latest" });
    // Even after rent accrues, 30k is below the 32k occupancy floor on this window.
    for (let step = 0; step < 30; step++) {
      assert.equal(latest.decide(nodes, 30000).shouldNotify, false);
    }
    assert.ok(latest[key] > 0);

    const pc = new PolicyController({ ...config, preset: "paper-v1" });
    for (let step = 1; step < due; step++) {
      assert.equal(pc.decide(nodes, 30000).shouldNotify, false);
      assert.equal(pc[key], step * rent);
    }
    const d = pc.decide(nodes, 30000);
    assert.equal(d.mode, mode);
    assert.equal(d.shouldNotify, true);
    assert.equal(pc[key], 0);
    assert.ok(validateDeletionBoundary(d, d.authorizedIds));
    assert.equal(validateDeletionBoundary(d, ["u"]), false);
  }

  const d116 = {
    authorizedSummaryIds: ["x9", "x3", "x6"],
    authorizedWorkIds: ["r5", "r7"],
    authorizedIds: ["x9", "x3", "x6", "r5", "r7"],
  };
  assert.match(deletionBoundaryError(d116, ["x9", "r5", "x6"]), /summary skips x3 after x9/);
  assert.match(deletionBoundaryError(d116, ["r6"]), /Protected/);
  assert.equal(validateDeletionBoundary(d116, ["x3", "r7", "x9", "r5"]), true);
});

await runTest("Upstream test/excerpt.mjs: buildCard hard-lines, dual stdout/stderr errors, reasoning separation & Chinese verb disambiguation", () => {
  const assistant = {
    role: "assistant",
    content: [
      { type: "reasoning", text: "用户要求：先看日志。正文简洁。我需要继续排查 dsh-live-compact。" },
      { type: "text", text: "明白，先看日志。" },
    ],
  };
  assert.equal(messageText(assistant), "明白，先看日志。");
  const shadow = shadowSections(assistant);
  assert.ok(shadow.includes("[assistant:reasoning]\n用户要求：先看日志。"));
  assert.ok(shadow.includes("[assistant]\n明白，先看日志。"));

  const userCard = buildCard("必须保留 ledger.txt", "", [{ role: "user", text: "必须保留 ledger.txt" }]);
  assert.ok(userCard.text.includes("[user] 必须保留 ledger.txt"));

  // Assistant unresolved decision vetoes card unless present in liveText; scientific noun "正选择信号" does NOT veto!
  const vetoedByDecision = buildCard("我们将采用方案 B 处理缓存", "", [{ role: "assistant", text: "我们将采用方案 B 处理缓存" }]);
  assert.equal(vetoedByDecision.ok, false);
  const coveredInLive = buildCard("我们将采用方案 B 处理缓存", "我们将采用方案 B 处理缓存", [
    { role: "assistant", text: "我们将采用方案 B 处理缓存" },
  ]);
  assert.equal(coveredInLive.ok, true);
  const scientificNoun = buildCard("未检测到正选择信号。", "", [{ role: "assistant", text: "未检测到正选择信号。" }]);
  assert.equal(scientificNoun.ok, true);

  const dualFailureText = JSON.stringify({
    exitCode: 23,
    stdout: { text: "STDOUT_CAUSE=missing setting\nstdout tail" },
    stderr: { text: "STDERR_CAUSE=wrapper failed\nROOT_CAUSE=missing key" },
  });
  const dualFailure = buildCard("", "", [{ role: "tool", text: dualFailureText, isError: false }]);
  assert.ok(dualFailure.text.includes("STDOUT_CAUSE=missing setting"));
  assert.ok(dualFailure.text.includes("STDERR_CAUSE=wrapper failed"));
  assert.ok(dualFailure.text.includes("ROOT_CAUSE=missing key"));
  assert.ok(dualFailure.text.includes("[exit code: 23]"));

  assert.equal(takeLocalCut(null).kind, "official");
  assert.equal(takeLocalCut({}).kind, "refuse");
  assert.equal(takeLocalCut({ card: { ok: true, text: "kept" } }).kind, "local");
  assert.equal(isToolFailure("printed\n[exit code: 1]", false), true);
  assert.equal(isToolFailure("notes mention [exit code: 1] in middle\nand more", false), false);
  assert.equal(fitFailure("abcdef", 3), "def");
  assert.equal(failureKeptLines("Error: EARLY_ROOT\n" + "Error: next\n".repeat(10) + "tail").some((l) => l.includes("EARLY_ROOT")), true);

  const four = [];
  for (let i = 0; i < 4; i++) four.push({ type: "assistant", toolCalls: 1 }, { type: "tool" });
  assert.equal(keptToolRounds(four, 3).length, 3);
  assert.deepEqual(latestToolRound(four), { start: 6, end: 7 });
  assert.deepEqual(
    chooseKeptSpan([{ start: 0, end: 1 }, { start: 2, end: 3 }], (f, t) => (t.end - f.start + 1) * 1000, 2500),
    { start: 2, end: 3 }
  );
  assert.equal(reservedCutEnd(1, 1), null);
  assert.equal(reservedCutEnd(4, 1), 3);
  assert.equal(toolExcerpt([{ role: "tool", text: "E".repeat(4000) + "\nValueError: tail\n[exit code: 1]" }]).text.length <= 2400, true);
  assert.equal(resolveEngine({ baseURL: "http://100.64.1.2:8000" }).engine, "local");
  assert.equal(resolveEngine({ baseURL: "https://daily-cloudcode-pa.googleapis.com" }).engine, "cloud");

  const ptrMsg = { toolCallId: "call_ex|fc_1", content: [{ type: "text", text: "[shadow:ingress:call_ex|fc_1] [shadow:ingress:other|fc_2]" }] };
  assert.equal(checkpointPointers("cut1", [ptrMsg]).text, "[shadow:cut:cut1]\n[shadow:ingress:call_ex|fc_1]");
});

// ============================================================================
// PART B: `agy plugin validate --strict .` MANIFEST & SCHEMA CONTRACT AUDIT
// ============================================================================

await runTest("Strict Antigravity plugin validator rules: plugin.json, rules frontmatter trigger, MCP prefix <= 34 & Go RE2 hooks", () => {
  const pluginJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "plugin.json"), "utf8"));
  assert.equal(pluginJson.name, "agy-live-compact");
  assert.equal(pluginJson.version, packageVersion);
  assert.equal(pluginJson.logo, "assets/logo.svg");
  assert.ok(fs.existsSync(path.join(repoRoot, "assets", "logo.svg")));
  assert.equal(fs.existsSync(path.join(repoRoot, ".antigravity-plugin")), false);

  const ruleText = fs.readFileSync(path.join(repoRoot, "rules", "live-compact-protocol.md"), "utf8");
  assert.match(ruleText, /^---\r?\ntrigger:\s*(?:always_on|model_decision|glob|manual)\r?\n/);

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(repoRoot, "mcp_config.json"), "utf8"));
  const serverKeys = Object.keys(mcpCfg.mcpServers || {});
  assert.deepEqual(serverKeys, ["spine"]);
  const prefix = `mcp_${pluginJson.name}_${serverKeys[0]}_`;
  assert.ok(prefix.length <= 34, `MCP prefix "${prefix}" (${prefix.length}) must leave >= 30 chars under 64-char cap`);
  assert.equal(`${prefix}context`, "mcp_agy-live-compact_spine_context");

  const hooksJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "hooks.json"), "utf8"));
  const hooksRaw = JSON.stringify(hooksJson);
  assert.ok(!hooksRaw.includes("(?!"), "hooks.json must remain 100% Go RE2 compatible (no lookaheads)");
  assert.ok(!hooksRaw.includes("--no-warnings="), "hooks.json must use --no-warnings without =ExperimentalWarning");
});

// ============================================================================
// PART C: END-TO-END HOOK + MCP (`read`/`find`/`fold`/`replace`) + BRIDGE
// ============================================================================

const tmpShadow = fs.mkdtempSync(path.join(os.tmpdir(), "agy-spine-test-"));
process.on("exit", () => { try { fs.rmSync(tmpShadow, { recursive: true, force: true }); } catch {} });
const childEnv = {
  ...process.env,
  SPINE_SHADOW_DIR: tmpShadow,
  SPINE_AUTO_BRIDGE: "0",
};

function invokeHook(eventName, payloadObj, extraEnv = {}) {
  const res = spawnSync(process.execPath, ["--no-warnings", bundlePath, "hook", eventName], {
    input: JSON.stringify(payloadObj),
    encoding: "utf8",
    env: { ...childEnv, ...extraEnv },
  });
  assert.equal(res.status, 0, `Hook ${eventName} exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout.trim() || "{}");
}

function invokeMcpRpc(requests, extraEnv = {}) {
  const inputLines = requests.map((r) => {
    if (r.method !== "tools/call" || !r.params) return JSON.stringify(r);
    const meta = { ...(r.params._meta ?? {}) };
    const conv = r.params.arguments?.conversationId;
    if (meta.conversationId === undefined && typeof conv === "string" && conv.trim()) {
      meta.conversationId = conv;
    }
    return JSON.stringify({ ...r, params: { ...r.params, _meta: meta } });
  }).join("\n") + "\n";
  const res = spawnSync(process.execPath, ["--no-warnings", bundlePath, "mcp"], {
    input: inputLines,
    encoding: "utf8",
    env: { ...childEnv, ...extraEnv },
  });
  assert.equal(res.status, 0, `MCP exited ${res.status}: ${res.stderr}`);
  const replies = res.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  // A rejected request may finish before an earlier async archive lookup.
  const byId = new Map(replies.map(reply => [reply.id, reply]));
  assert.equal(byId.size, requests.length);
  assert.equal(replies.length, requests.length);
  return requests.map(({ id }) => {
    assert.ok(byId.has(id), "Missing MCP response " + id);
    return byId.get(id);
  });
}

await runTest("L1 ingress archival (PostToolUse) and MCP recall: structured JSON/NDJSON, error excerpt, beta-binomial reread & strict session isolation", () => {
  const huge = "info ok\n".repeat(6300) + "Error: first diagnostic\n" + "tail stack\n".repeat(6500);

  // Ingress archival skips excluded tools and Shadow paths
  for (const excludedName of ["write_to_file", "edit_file", "todo_write", "mcp_agy-live-compact_spine_context"]) {
    const out = invokeHook("post-tool-use", {
      conversationId: "conv_alpha",
      toolName: excludedName,
      toolCall: { id: "call_omit", name: excludedName, args: {} },
      result: huge,
    });
    assert.equal(out.overwriteResult, undefined);
  }
  const vaultTouch = invokeHook("post-tool-use", {
    conversationId: "conv_alpha",
    toolName: "read_file",
    toolCall: { id: "call_vault", name: "read_file", args: { Path: path.join(tmpShadow, "spine.db") } },
    result: huge,
  });
  assert.equal(vaultTouch.overwriteResult, undefined);

  // Invalid archive IDs are skipped; compound Responses ID `call_example|fc_first` succeeds!
  const badIdOut = invokeHook("post-tool-use", {
    conversationId: "conv_alpha",
    toolName: "execute_bash",
    toolCall: { id: "../bad", name: "execute_bash", args: { command: "pwd" } },
    result: huge,
  });
  assert.equal(badIdOut.overwriteResult, undefined);

  const okOut = invokeHook("post-tool-use", {
    conversationId: "conv_alpha",
    toolName: "execute_bash",
    toolCall: { id: "call_example|fc_first", name: "execute_bash", args: { command: "pytest" } },
    result: huge,
    isError: true,
  });
  assert.ok(okOut.overwriteResult, "Expected ingress preview replacement");
  assert.match(okOut.overwriteResult, /\[first error @ line 6301\] Error: first diagnostic/);
  assert.match(okOut.overwriteResult, /\[shadow:ingress:call_example\|fc_first\]/);
  assert.match(okOut.overwriteResult, /mcp_agy-live-compact_spine_context \{"action":"read","target":"ingress:call_example\|fc_first"/);

  // JSON Object and NDJSON structured previews
  const jsonOut = invokeHook("post-tool-use", {
    conversationId: "conv_alpha",
    toolName: "execute_bash",
    toolCall: { id: "json_call", name: "execute_bash", args: { command: "curl" } },
    result: JSON.stringify({ alphaKey: huge, betaKey: 42 }),
  });
  assert.match(jsonOut.overwriteResult, /JSON object keys: alphaKey, betaKey/);

  const ndjsonOut = invokeHook("post-tool-use", {
    conversationId: "conv_alpha",
    toolName: "execute_bash",
    toolCall: { id: "ndjson_call", name: "execute_bash", args: { command: "cat log.ndjson" } },
    result: '{"foo":"widget","seq":1}\n'.repeat(6000),
  });
  assert.match(ndjsonOut.overwriteResult, /NDJSON \(6000 records\) keys: foo, seq/);

  // MCP tools/list + exact `action: "read"` with `target` (`#L6301-L6302`, `query`, path traversal rejection, cross-session rejection!)
  const responses = invokeMcpRpc([
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "context",
        arguments: {
          action: "read",
          target: "ingress:call_example|fc_first#L6301-L6302",
          conversationId: "conv_alpha",
        },
      },
    },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "context",
        arguments: {
          action: "read",
          target: "call_example|fc_first",
          query: "diagnostic",
          conversationId: "conv_alpha",
        },
      },
    },
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "context",
        _meta: { conversationId: "other_session" },
        arguments: {
          action: "read",
          target: "ingress:call_example|fc_first",
          conversationId: "other_session",
        },
      },
    },
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "context",
        arguments: {
          action: "read",
          target: "ingress:../etc/passwd",
          conversationId: "conv_alpha",
        },
      },
    },
  ]);

  const listedTool = responses[0].result.tools[0];
  assert.equal(listedTool.name, "context");
  assert.deepEqual(listedTool.inputSchema.properties.action.enum, ["read", "find", "fold", "replace", "checkpoint"]);
  assert.ok(listedTool.inputSchema.properties.target);
  assert.ok(listedTool.inputSchema.properties.changes);

  const page1 = JSON.parse(responses[1].result.content[0].text);
  assert.equal(page1.lines[0].line, 6301);
  assert.equal(page1.lines[0].text, "Error: first diagnostic");

  const page2 = JSON.parse(responses[2].result.content[0].text);
  assert.equal(page2.lines[0].line, 6301);

  // Cross-session read & path-traversal read MUST fail closed!
  assert.equal(responses[3].result.isError, true);
  assert.match(responses[3].result.content[0].text, /Unknown or unavailable session archive/);
  assert.equal(responses[4].result.isError, true);
});

await runTest("Code Assist v1internal: L2 local cuts and L3 stage folding through Bridge and MCP", async () => {
  const { startSpineBridge, openSpineStore } = await import("../dist/agy-live-compact.mjs");

  // Spin up mock Google Code Assist `v1internal` upstream server
  let lastForwardedUrl = "";
  let lastForwardedHeaders = {};
  let lastForwardedPayload = null;

  const mockUpstream = http.createServer((req, res) => {
    lastForwardedUrl = req.url || "";
    lastForwardedHeaders = req.headers;
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      try {
        lastForwardedPayload = bodyStr ? JSON.parse(bodyStr) : null;
      } catch {
        lastForwardedPayload = bodyStr;
      }
      if (req.url?.includes("loadCodeAssist")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ cloudaicompanionProject: "proj-sub-123" }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]}}]}}\n\n');
    });
  });

  await new Promise((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = mockUpstream.address().port;

  process.env.SPINE_SHADOW_DIR = tmpShadow;
  process.env.SPINE_ENGINE = "cloud";
  // The loopback receiver simulates a metered Code Assist endpoint.
  process.env.SPINE_BILLING_MODE = "metered";
  process.env.SPINE_CONTEXT_WINDOW = "60000";

  const bridge = await startSpineBridge({
    port: 0,
    host: "127.0.0.1",
    codeAssistUpstream: `http://127.0.0.1:${upstreamPort}`,
    geminiApiUpstream: `http://127.0.0.1:${upstreamPort}`,
  });
  const bridgePort = bridge.address().port;

  const postBridge = (urlPath, bodyObj, headers = {}) =>
    new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(bodyObj), "utf8");
      const req = http.request(
        {
          host: "127.0.0.1",
          port: bridgePort,
          path: urlPath,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "accept-encoding": "gzip",
            authorization: "Bearer ya29.mock_google_sub_oauth",
            "content-length": data.length,
            ...headers,
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            })
          );
        }
      );
      req.on("error", reject);
      req.write(data);
      req.end();
    });

  try {
    // 1. Control-plane passthrough (`loadCodeAssist`) preserves `accept-encoding: gzip` & OAuth untouched
    const ctrl = await postBridge("/v1internal:loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } });
    assert.equal(ctrl.status, 200);
    assert.equal(lastForwardedUrl, "/v1internal:loadCodeAssist");
    assert.equal(lastForwardedHeaders["accept-encoding"], "gzip");
    assert.equal(lastForwardedHeaders["authorization"], "Bearer ya29.mock_google_sub_oauth");

    // 2. Build a > 50K token multi-round `v1internal:streamGenerateContent?alt=sse` conversation:
    //    6 completed tool rounds in Phase 1 + new User prompt -> triggers both `localCut` (turn-end drain via `plan.js`)
    //    AND Penro `<live_compact_notice>` when close to the 60K usable window!
    const mkToolRound = (idx, charCount) => [
      {
        role: "model",
        parts: [
          { thought: true, text: `Thinking about step ${idx}: 用户要求不要动原文件` },
          {
            functionCall: {
              id: `call_step_${idx}`,
              name: "execute_bash",
              args: { command: `npm run check-${idx} src/module_${idx}.ts` },
            },
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: `call_step_${idx}`,
              name: "execute_bash",
              response: {
                output: `BUILD_ARTIFACT_${idx} ` + `log line ${idx} ok\n`.repeat(Math.ceil(charCount / 16)) + "\n[exit code: 0]",
              },
            },
          },
        ],
      },
    ];

    const contentsTurn1 = [
      { role: "user", parts: [{ text: "必须保留 config.yaml，开始检查全部模块。" }] },
      ...mkToolRound(1, 46000),
      ...mkToolRound(2, 46000),
      ...mkToolRound(3, 46000),
      ...mkToolRound(4, 46000),
      ...mkToolRound(5, 46000),
      ...mkToolRound(6, 12000),
      { role: "model", parts: [{ text: "第一阶段检查完毕。" }] },
      { role: "user", parts: [{ text: "现在进入第二阶段重构。" }] },
    ];

    const resp1 = await postBridge("/v1internal:streamGenerateContent?alt=sse", {
      model: "gemini-2.5-pro",
      project: "proj-sub-123",
      conversation_id: "conv_bridge_e2e",
      request: {
        contents: contentsTurn1,
      },
    });

    assert.equal(resp1.status, 200);
    const cutsNew1 = Number(resp1.headers["x-spine-cuts-new"]);
    const before1 = Number(resp1.headers["x-spine-tokens-before"]);
    const after1 = Number(resp1.headers["x-spine-tokens-after"]);
    assert.ok(before1 > 50000, "Cold cloud history must reach the tested 50K surface");
    assert.ok(cutsNew1 >= 1, `Expected >= 1 localCut via plan.js, got ${cutsNew1} (skip=${resp1.headers["x-spine-skip-reason"]})`);
    assert.ok(after1 < before1, `Expected token reduction (${before1} -> ${after1})`);

    // Verify forwarded `request.contents` contains upstream `plan.js` `"Spine extract."` card & `[shadow:cut:...]` pointer,
    // and NEVER leaked `[thinking]` reasoning text into the card!
    const forwardedStr1 = JSON.stringify(lastForwardedPayload.request.contents);
    assert.match(forwardedStr1, /Spine extract\./);
    assert.match(forwardedStr1, /\[shadow:cut:c_[a-f0-9]+\]/);
    assert.ok(!forwardedStr1.includes("Thinking about step 1"), "Local cut cards must omit private reasoning");

    // Verify the cut backup in Shadow can be read via `mcp_agy-live-compact_spine_context` (`action: "read"`, `target: "cut:..."`)
    // AND DOES preserve `[assistant:reasoning]` in the verbatim Shadow archive!
    const cutMatch = forwardedStr1.match(/\[shadow:(cut:c_[a-f0-9]+)\]/);
    assert.ok(cutMatch, "Expected [shadow:cut:...] pointer in forwarded card");
    const cutReadRpc = invokeMcpRpc(
      [
        {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "context",
            arguments: {
              action: "read",
              target: cutMatch[1],
              query: "assistant:reasoning",
              conversationId: "conv_bridge_e2e",
            },
          },
        },
      ],
      { SPINE_CONTEXT_WINDOW: "60000" }
    );
    const cutPage = JSON.parse(cutReadRpc[0].result.content[0].text);
    assert.ok(cutPage.lines.length >= 1, "Expected [assistant:reasoning] preserved inside verbatim Shadow cut backup");

    // 3. Now test Penro Mode (`localCut=false, stageFold=true`) urgent `<live_compact_notice>` + `find` + `fold(changes)` + surface replacement!
    const penroContents = [
      { role: "user", parts: [{ text: "调研阶段：收集所有架构证据。" }] },
      ...mkToolRound(10, 48000),
      ...mkToolRound(11, 48000),
      { role: "model", parts: [{ text: "调研阶段完成。" }] },
      { role: "user", parts: [{ text: "开始撰写最终设计并折叠旧调研记录。" }] },
    ];

    fs.writeFileSync(
      path.join(tmpShadow, "settings.json"),
      JSON.stringify({ mode: "penro", contextWindow: 30000 }, null, 2),
      "utf8"
    );

    const respPenro1 = await postBridge("/v1internal:streamGenerateContent?alt=sse", {
      model: "gemini-2.5-flash",
      project: "proj-sub-123",
      conversation_id: "conv_penro_fold",
      request: {
        contents: penroContents,
      },
    });
    assert.equal(respPenro1.headers["x-spine-fold-notice"], "1", "Expected urgent Penro <live_compact_notice>");
    const tailText = JSON.stringify(lastForwardedPayload.request.contents.at(-1));
    assert.match(tailText, /<live_compact_notice>Completed ranges: (r\d+)\.\.(r\d+)/);
    // Light model (`gemini-2.5-flash`) must include Penro `fidelityContract`!
    assert.match(tailText, /Preserve the latest request and all binding constraints\./);

    const rangeMatch = tailText.match(/Completed ranges: (r\d+)\.\.(r\d+)/);
    const startGroupId = rangeMatch[1];
    const endGroupId = rangeMatch[2];

    // Test `action: "find"` on completed surface groups
    const findRpc = invokeMcpRpc(
      [
        {
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: {
            name: "context",
            arguments: {
              action: "find",
              queries: ["BUILD_ARTIFACT_10"],
              conversationId: "conv_penro_fold",
            },
          },
        },
      ],
      { SPINE_CONTEXT_WINDOW: "40000" }
    );
    const findResult = JSON.parse(findRpc[0].result.content[0].text);
    assert.ok(findResult.matches.some((m) => m.id === startGroupId));

    // Test `action: "fold"` with `changes: [{ start_id, end_id, text }]`
    const foldChanges = [{
      start_id: startGroupId,
      end_id: endGroupId,
      text: "调研阶段摘要：确认 module_10 与 module_11 检查均退出 0，保留全部接口约束。",
    }];
    const foldRpc = invokeMcpRpc(
      [
        {
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: {
            name: "context",
            arguments: {
              action: "fold",
              changes: foldChanges,
              conversationId: "conv_penro_fold",
            },
          },
        },
      ],
      { SPINE_CONTEXT_WINDOW: "40000" }
    );
    assert.equal(foldRpc[0].result.isError, undefined, `Fold failed: ${foldRpc[0].result.content[0].text}`);
    const foldedTargets = JSON.parse(foldRpc[0].result.content[0].text).folded;
    assert.equal(foldedTargets.length, 1);
    assert.match(foldedTargets[0], /^fold:[a-f0-9-]{36}$/);

    // Next turn on Bridge: model invoked `fold` ALONE -> Bridge binds the `fold:<uuid>` checkpoint
    // onto request.contents while retaining the solo fold call and response.
    const penroContentsAfterFoldCall = [
      ...penroContents,
      {
        role: "model",
        parts: [
          {
            functionCall: {
              id: "call_fold_solo",
              name: "mcp_agy-live-compact_spine_context",
              args: {
                action: "fold",
                changes: foldChanges,
              },
            },
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "call_fold_solo",
              name: "mcp_agy-live-compact_spine_context",
              response: { output: JSON.stringify({ folded: foldedTargets }) },
            },
          },
        ],
      },
    ];

    const respPenro2 = await postBridge("/v1internal:streamGenerateContent?alt=sse", {
      model: "gemini-2.5-flash",
      project: "proj-sub-123",
      conversation_id: "conv_penro_fold",
      request: {
        contents: penroContentsAfterFoldCall,
      },
    });
    assert.equal(respPenro2.headers["x-spine-stage-folds"], "1");
    assert.ok(
      Number(respPenro2.headers["x-spine-tokens-after"]) < Number(respPenro2.headers["x-spine-tokens-before"]) * 0.3,
      "Expected massive context token drop after binding Penro stage fold"
    );
    const foldedSurfaceStr = JSON.stringify(lastForwardedPayload.request.contents);
    assert.ok(foldedSurfaceStr.includes("<penro_directory>"));
    assert.ok(foldedSurfaceStr.includes(`[shadow:${foldedTargets[0]}]`));

    // Read `:catalog` and `#L1-L10` of the folded stage via MCP `action: "read"`
    const readFoldRpc = invokeMcpRpc([
      {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "context",
          arguments: {
            action: "read",
            target: `${foldedTargets[0]}:catalog`,
            conversationId: "conv_penro_fold",
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: {
          name: "context",
          arguments: {
            action: "read",
            target: `${foldedTargets[0]}#L1-L5`,
            conversationId: "conv_penro_fold",
          },
        },
      },
    ]);
    const catPage = JSON.parse(readFoldRpc[0].result.content[0].text);
    assert.ok(catPage.lines.some((l) => l.text.includes(`${foldedTargets[0]}#L1-`)));
    const slicePage = JSON.parse(readFoldRpc[1].result.content[0].text);
    assert.equal(slicePage.lines.length, 5);

    const storeCheck = await openSpineStore(tmpShadow);
    const stats = storeCheck.getStats({
      mode: "fusion",
      standDown: false,
      firstStepPrefix: false,
      localCut: true,
      ingressOffload: true,
      stageFold: true,
      midTurnCut: true,
      shadowMaxBytes: 268435456,
    });
    assert.equal(stats.version, packageVersion);
    assert.ok(stats.byKind.ingress.count >= 3);
    assert.ok(stats.byKind.cut.count >= 1);
    assert.ok(stats.byKind.fold.count >= 1);
    storeCheck.close();
  } finally {
    await bridge.closeAll();
    await new Promise((resolve) => mockUpstream.close(resolve));
    delete process.env.SPINE_CONTEXT_WINDOW;
    delete process.env.SPINE_ENGINE;
    delete process.env.SPINE_BILLING_MODE;
  }
});



// ============================================================================
// PART D: 10 UPSTREAM EDGE-CASE & ADVERSARIAL REGRESSION TESTS
// ============================================================================

const {
  applyGeminiLocalCuts,
  evaluateIngressOffload,
  executeUpstreamContextTool,
  extractGeminiUsageMetadata,
  hydratePenroRuntime,
  loadSettings,
  midTurnSkipReason,
  createSqliteSpineStoreWithDriver,
  openSpineStore: openStoreDirect,
} = await import("../dist/agy-live-compact.mjs");

await runTest("Edge 7: Upstream midTurnSkipReason exact thresholds (low-gain, rewrite-cost, rewrite-budget, cache-prefix, repeat-gain, todo-rewrite-margin)", () => {
  // saved = 10000 - 3000 = 7000 < 8000 -> low-gain
  assert.equal(midTurnSkipReason({ tokens: 10000, prefix: 30000 }, 55000, 3000, 0), "low-gain");
  // saved = 12000 - 2000 = 10000, rewrite = 55000 - 10000 - 30000 = 15000 > 10000 -> rewrite-cost
  assert.equal(midTurnSkipReason({ tokens: 12000, prefix: 30000 }, 55000, 2000, 0), "rewrite-cost");
  // spent = 90000 + rewrite 8000 > 96000 -> rewrite-budget
  assert.equal(midTurnSkipReason({ tokens: 20000, prefix: 28000 }, 54000, 2000, 90000), "rewrite-budget");
  // total = 55000 (< 64000), prefix = 12000 (< 16000) -> cache-prefix
  assert.equal(midTurnSkipReason({ tokens: 35000, prefix: 12000 }, 55000, 2000, 0), "cache-prefix");
  // spent > 0, total = 70000 (< 80000), saved = 15000 (< 20000) -> repeat-gain
  assert.equal(midTurnSkipReason({ tokens: 17000, prefix: 45000 }, 70000, 2000, 10000), "repeat-gain");
  // todoSplit: total = 58000 (< 64000), saved = 12000, rewrite = 10000, framed = 3000 -> saved - rewrite (2000) < framed (3000) -> todo-rewrite-margin
  assert.equal(midTurnSkipReason({ tokens: 15000, prefix: 36000, todoSplit: true }, 58000, 3000, 0), "todo-rewrite-margin");
  // Clean pass
  assert.equal(midTurnSkipReason({ tokens: 22000, prefix: 30000 }, 58000, 2000, 0), null);
});

await runTest("Edge 8: SPINE_STAND_DOWN=1 yields completely without cutting or attaching <live_compact_notice>", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-edge8-"));
  const store = await openStoreDirect(tmpDir);
  try {
    const cfg = { ...loadSettings({ SPINE_SHADOW_DIR: tmpDir, SPINE_STAND_DOWN: "1" }) };
    const payload = {
      model: "gemini-2.5-pro",
      request: {
        contents: [
          { role: "user", parts: [{ text: "Start work" }] },
          { role: "model", parts: [{ functionCall: { id: "c1", name: "execute_bash", args: { command: "ls" } } }] },
          { role: "user", parts: [{ functionResponse: { id: "c1", name: "execute_bash", response: { output: "x".repeat(250000) } } }] },
        ],
      },
    };
    const out = applyGeminiLocalCuts(payload, cfg, store, "/v1internal:streamGenerateContent");
    assert.equal(out.skipReason, "stand-down");
    assert.equal(out.newCuts, 0);
    assert.equal(out.stageFoldNoticeAttached, false);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

await runTest("Edge 9: Official compaction baseline on restored session vs skip-once on live new official checkpoint", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-edge9-"));
  const store = await openStoreDirect(tmpDir);
  try {
    const cfg = loadSettings({ SPINE_SHADOW_DIR: tmpDir, SPINE_ENGINE: "local", SPINE_BILLING_MODE: "metered", SPINE_MIN_TOKENS: "20000" });
    const round = (n) => [
      { role: "model", parts: [{ functionCall: { id: `r${n}`, name: "execute_bash", args: { command: "echo ok" } } }] },
      { role: "user", parts: [{ functionResponse: { id: `r${n}`, name: "execute_bash", response: { output: "line ok\n".repeat(4000) } } }] },
    ];
    // Restored session: official compaction followed by >= 2 user turns on first observed step -> establishes baseline WITHOUT skipping!
    const restoredPayload = {
      conversation_id: "conv_official_test",
      contents: [
        { role: "user", parts: [{ text: "# Resuming from a compaction\nEarlier summary." }] },
        { role: "model", parts: [{ text: "Understood." }] },
        { role: "user", parts: [{ text: "User turn A" }] },
        { role: "model", parts: [{ text: "Done A." }] },
        { role: "user", parts: [{ text: "User turn B" }] },
        ...round(1), ...round(2), ...round(3), ...round(4), ...round(5),
        { role: "model", parts: [{ text: "Finished B." }] },
        { role: "user", parts: [{ text: "User turn C" }] },
      ],
    };
    const res1 = applyGeminiLocalCuts(restoredPayload, cfg, store);
    assert.notEqual(res1.skipReason, "official-compaction-skip-once");
    assert.ok(res1.newCuts >= 1, "Restored historical official summary must establish baseline, not block cutting");

    // Live NEW official compaction arrives later -> MUST skip once (`official-compaction-skip-once`), then resume cutting next turn!
    const liveOfficialPayload = {
      conversation_id: "conv_official_test",
      contents: [
        { role: "user", parts: [{ text: "# Resuming from a compaction\nBrand new live compaction!" }] },
        ...round(6), ...round(7), ...round(8), ...round(9), ...round(10),
        { role: "model", parts: [{ text: "Done." }] },
        { role: "user", parts: [{ text: "Next prompt" }] },
      ],
    };
    const res2 = applyGeminiLocalCuts(liveOfficialPayload, cfg, store);
    assert.equal(res2.skipReason, "official-compaction-skip-once");
    assert.equal(res2.newCuts, 0);

    const res3 = applyGeminiLocalCuts(liveOfficialPayload, cfg, store);
    assert.ok(res3.newCuts >= 1, "Cutting must resume after skipping once for live official compaction");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

await runTest("Edge 10: Penro fold rejects parallel tool call ('Fold must be called alone'), Insufficient net saving, and non-contiguous ranges", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-edge10-"));
  const store = await openStoreDirect(tmpDir);
  try {
    const cfg = loadSettings({ SPINE_SHADOW_DIR: tmpDir, SPINE_MODE: "penro", SPINE_CONTEXT_WINDOW: "30000" });
    const round = (n, size = 35000) => [
      { role: "model", parts: [{ functionCall: { id: `f${n}`, name: "execute_bash", args: { command: `step-${n}` } } }] },
      { role: "user", parts: [{ functionResponse: { id: `f${n}`, name: "execute_bash", response: { output: `data-${n} `.repeat(Math.ceil(size / 8)) } } }] },
    ];
    const baseContents = [
      { role: "user", parts: [{ text: "Phase 1" }] },
      ...round(1),
      ...round(2),
      ...round(3),
      { role: "model", parts: [{ text: "Phase 1 complete." }] },
      { role: "user", parts: [{ text: "Phase 2" }] },
    ];
    const step1 = applyGeminiLocalCuts({ conversation_id: "conv_fold_guards", model: "gemini-2.5-pro", contents: baseContents }, cfg, store);
    assert.equal(step1.stageFoldNoticeAttached, true);

    const sess = store.getSessionState("conv_fold_guards");
    const groups = JSON.parse(sess.surfaceGroupsJson).filter((g) => g.kind === "work");
    assert.equal(groups.length, 4);

    // 1. Non-contiguous work groups (skipping groups[1]) -> rejected by upstream `deletionBoundaryError`!
    const nonContig = await executeUpstreamContextTool(
      "fold",
      {
        conversationId: "conv_fold_guards",
        changes: [
          { start_id: groups[0].id, text: "Summary A" },
          { start_id: groups[2].id, text: "Summary C" },
        ],
      },
      store,
      cfg
    );
    assert.equal(nonContig.isError, true);
    assert.match(nonContig.text, /Invalid non-contiguous fold boundary: work skips/);

    // 2. Insufficient net saving (summary as large as original) -> rejected!
    const hugeSummary = "bloated summary ".repeat(1900);
    const noSaving = await executeUpstreamContextTool(
      "fold",
      {
        conversationId: "conv_fold_guards",
        changes: [{ start_id: groups[0].id, end_id: groups[0].id, text: hugeSummary }],
      },
      store,
      cfg
    );
    assert.equal(noSaving.isError, true);
    assert.match(noSaving.text, /Insufficient net saving .*overhead \d+ tok.*keep summary text <= \d+ tok.*0 retries left/);

    // v1.2.4 closes the grant after two rejections, including across MCP requests.
    const paused = await executeUpstreamContextTool("replace", {
      conversationId: "conv_fold_guards",
      changes: [{ start_id: groups[0].id, end_id: groups[3].id, text: "Concise stage summary." }],
    }, store, cfg);
    assert.equal(paused.isError, true);
    assert.match(paused.text, /Stage fold paused/);
    assert.equal(store.listUnboundStageFolds("conv_fold_guards").length, 0);
    assert.equal(store.getStats(cfg).byKind.fold.count, 0);

    // A new turn clears the pause. Fresh work crosses the next pressure threshold.
    const resumed = [...baseContents, ...round(4, 23000), { role: "user", parts: [{ text: "Start phase 3." }] }];
    const fresh = applyGeminiLocalCuts({ conversation_id: "conv_fold_guards", model: "gemini-2.5-pro", contents: resumed }, cfg, store);
    assert.equal(fresh.stageFoldNoticeAttached, true);
    const validReplace = await executeUpstreamContextTool(
      "replace",
      {
        conversationId: "conv_fold_guards",
        changes: [{ start_id: groups[0].id, end_id: groups[3].id, text: "Concise stage summary." }],
      },
      store,
      cfg
    );
    assert.equal(validReplace.isError, undefined);
    const targets = JSON.parse(validReplace.text).folded;

    const parallelViolationContents = [
      ...resumed,
      {
        role: "model",
        parts: [
          { functionCall: { id: "c_fold", name: "mcp_agy-live-compact_spine_context", args: { action: "replace", changes: [] } } },
          { functionCall: { id: "c_other", name: "execute_bash", args: { command: "pwd" } } },
        ],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { id: "c_fold", name: "mcp_agy-live-compact_spine_context", response: { output: JSON.stringify({ folded: targets }) } } },
          { functionResponse: { id: "c_other", name: "execute_bash", response: { output: "/tmp" } } },
        ],
      },
    ];
    const step2 = applyGeminiLocalCuts(
      { conversation_id: "conv_fold_guards", model: "gemini-2.5-pro", contents: parallelViolationContents },
      cfg,
      store
    );
    assert.equal(step2.stageFoldsBound, 0, "Parallel fold tool call must NOT mutate surface (Fold must be called alone)");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

await runTest("Edge 11: Mid-turn open todo_write protection, SPINE_CARD_USAGE=1 snapshot line & SPINE_FIRST_STEP_PREFIX=1 v1.2.2 ordering", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-edge11-"));
  const store = await openStoreDirect(tmpDir);
  try {
    // 1. v1.2.2 `SPINE_FIRST_STEP_PREFIX=1` moves `<SYSTEM_MESSAGE>` host context before initial user task on step 1
    const cfgPrefix = loadSettings({ SPINE_SHADOW_DIR: tmpDir, SPINE_FIRST_STEP_PREFIX: "1", SPINE_CARD_USAGE: "1", SPINE_ENGINE: "local", SPINE_BILLING_MODE: "metered", SPINE_MIN_TOKENS: "20000" });
    const step1Out = applyGeminiLocalCuts(
      {
        conversation_id: "conv_prefix",
        contents: [
          { role: "user", parts: [{ text: "Implement feature X" }] },
          { role: "user", parts: [{ text: "<SYSTEM_MESSAGE>workspace rules</SYSTEM_MESSAGE>" }] },
        ],
      },
      cfgPrefix,
      store
    );
    assert.ok(step1Out.payload.contents[0].parts[0].text.startsWith("<SYSTEM_MESSAGE>"));
    assert.equal(step1Out.payload.contents[1].parts[0].text, "Implement feature X");

    // 2. `SPINE_CARD_USAGE=1` inserts static post-cut usage snapshot line into `Spine extract.` card
    const round = (n) => [
      { role: "model", parts: [{ functionCall: { id: `u${n}`, name: "execute_bash", args: { command: "npm test" } } }] },
      { role: "user", parts: [{ functionResponse: { id: `u${n}`, name: "execute_bash", response: { output: "ok line\n".repeat(4500) } } }] },
    ];
    const usageOut = applyGeminiLocalCuts(
      {
        conversation_id: "conv_usage",
        contents: [
          { role: "user", parts: [{ text: "Run checks" }] },
          ...round(1), ...round(2), ...round(3), ...round(4), ...round(5),
          { role: "model", parts: [{ text: "All checks green." }] },
          { role: "user", parts: [{ text: "Continue" }] },
        ],
      },
      cfgPrefix,
      store
    );
    assert.ok(usageOut.newCuts >= 1);
    const cardStr = JSON.stringify(usageOut.payload.contents);
    assert.match(cardStr, /上下文快照（本刀切后估算，非实时）：约 [\d,]+ \/ [\d,]+ tokens/);
    assert.equal(cardStr.match(/\[shadow:cut:/g)?.length, usageOut.newCuts);

    // 3. Mid-turn open `todo_write` list is NEVER cut out of active surface!
    const todoContents = [
      { role: "user", parts: [{ text: "Execute multi-step refactor" }] },
      ...round(10),
      ...round(11),
      {
        role: "model",
        parts: [
          {
            functionCall: {
              id: "todo_1",
              name: "todo_write",
              args: { todos: [{ id: "1", content: "Migrate DB", status: "in_progress" }] },
            },
          },
        ],
      },
      {
        role: "user",
        parts: [{ functionResponse: { id: "todo_1", name: "todo_write", response: { output: "Updated todos" } } }],
      },
      ...round(12),
      ...round(13),
      ...round(14),
      ...round(15),
    ];
    // Advance stepCountEst >= 4 so mid-turn step gap is satisfied
    const sessTodo = store.getSessionState("conv_todo");
    sessTodo.stepCountEst = 10;
    store.upsertSessionState(sessTodo);

    const todoOut = applyGeminiLocalCuts(
      { conversation_id: "conv_todo", contents: todoContents },
      cfgPrefix,
      store
    );
    const postTodoStr = JSON.stringify(todoOut.payload.contents);
    assert.ok(postTodoStr.includes("Migrate DB"), "Open todo_write item must survive mid-turn cutting intact");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});


await runTest("Edge 12: penro-ingress CRLF normalization, non-error shell exit marker, read_file [exit code: 1] & explicitIsError floor", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-edge12-"));
  const store = await openStoreDirect(tmpDir);
  try {
    const cfg = loadSettings({ SPINE_SHADOW_DIR: tmpDir });
    const sess = store.getSessionState("conv_ingress_edge", cfg.mode);
    const baseLog = Array.from({ length: 180 }, (_, i) => `step-${i}: checking subsystem output line ${"x".repeat(45)}`).join("\r\n");

    // 1. Windows CRLF bash output with non-zero `[exit code: -1]` and `explicitIsError=false`:
    //    must preserve `[exit code: -1]` ONCE at tail and never emit `\r\n[shadow:`!
    const crlfDec = evaluateIngressOffload({
      callId: "call_crlf_bash",
      toolName: "execute_bash",
      rawText: baseLog + "\r\n[exit code: -1]\r\n",
      explicitIsError: false,
      settings: cfg,
      sessionState: sess,
    });
    assert.equal(crlfDec.shouldArchive, true);
    assert.equal(crlfDec.isError, false);
    assert.ok(!crlfDec.previewCard.includes("\r\n[shadow:"), "Must not leave CR before [shadow:...]");
    assert.equal(crlfDec.previewCard.split("[exit code: -1]").length, 2, "Exit marker must appear once at the end");
    assert.ok(crlfDec.previewCard.endsWith("\n[exit code: -1]"));

    // 2. `read_file` reading a large JSON file containing `[exit code: 1]` (`explicitIsError=false`):
    //    must NOT be misclassified as `isError=true`, so structured JSON preview still runs!
    const largeJsonObj = JSON.stringify({
      items: Array.from({ length: 400 }, (_, i) => ({ id: i, note: "sample text [exit code: 1] " + "y".repeat(95) })),
    });
    const readDec = evaluateIngressOffload({
      callId: "call_json_read",
      toolName: "read_file",
      rawText: largeJsonObj,
      explicitIsError: false,
      settings: cfg,
      sessionState: sess,
    });
    assert.equal(readDec.shouldArchive, true);
    assert.equal(readDec.isError, false);
    // Upstream v1.4.0 penro-tables.js emits a lossless structured JSON row table preview for uniform arrays.
    assert.match(readDec.previewCard, /^Structured tool result\n/);
    assert.match(readDec.previewCard, /Envelope: \{"items":\{\{rows:0\}\}\}/);

    // 3. `explicitIsError=true` on `execute_bash` raises threshold to >= 8000 (`ERROR_INGRESS_FLOOR_TOKENS`)
    //    and suppresses `shellExitMarker` + `structured()`!
    const mediumErrBash = evaluateIngressOffload({
      callId: "call_err_medium",
      toolName: "execute_bash",
      rawText: "error line ".repeat(1200) + "\n[exit code: 2]",
      explicitIsError: true,
      settings: cfg,
      sessionState: sess,
    });
    assert.equal(mediumErrBash.isError, true);
    assert.ok(mediumErrBash.thresholdTokens >= 8000);
    assert.equal(mediumErrBash.shouldArchive, false);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

await runTest("Edge 13: Exact ingressSavedTokensEst summation in getStats (zero 0.85 heuristic drift)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-edge13-"));
  const store = await openStoreDirect(tmpDir);
  try {
    const cfg = loadSettings({ SPINE_SHADOW_DIR: tmpDir });
    const sess = store.getSessionState("conv_stats_exact", cfg.mode);
    const d1 = evaluateIngressOffload({
      callId: "call_s1",
      toolName: "execute_bash",
      rawText: "alpha log line\n".repeat(1600),
      explicitIsError: false,
      settings: cfg,
      sessionState: sess,
    });
    const d2 = evaluateIngressOffload({
      callId: "call_s2",
      toolName: "read_file",
      rawText: "beta file content line\n".repeat(2600),
      explicitIsError: false,
      settings: cfg,
      sessionState: sess,
    });
    assert.ok(d1.shouldArchive && d2.shouldArchive);
    store.saveBlob({
      refId: d1.refId,
      conversationId: "conv_stats_exact",
      kind: "ingress",
      toolName: "execute_bash",
      rawText: "alpha log line\n".repeat(1600),
      meta: { savedTokens: d1.savedTokens },
    });
    store.saveBlob({
      refId: d2.refId,
      conversationId: "conv_stats_exact",
      kind: "ingress",
      toolName: "read_file",
      rawText: "beta file content line\n".repeat(2600),
      meta: { savedTokens: d2.savedTokens },
    });
    const st = store.getStats(cfg);
    assert.equal(st.ingressSavedTokensEst, d1.savedTokens + d2.savedTokens);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

await runTest("Edge 14: Immediate fold grant consumption + multi-span atomic #114 rollback & retry consumption", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-edge14-"));
  // Two 38k-character tool outputs cross the fold threshold at DSH's 4 chars/token.
  const round = (n, size = 38000) => [
    { role: "model", parts: [{ functionCall: { id: `m${n}`, name: "execute_bash", args: { command: `job-${n}` } } }] },
    { role: "user", parts: [{ functionResponse: { id: `m${n}`, name: "execute_bash", response: { output: `payload-${n} `.repeat(Math.ceil(size / 10)) } } }] },
  ];
  const baseContents = [
    { role: "user", parts: [{ text: "Stage 1" }] },
    ...round(1),
    ...round(2),
    { role: "model", parts: [{ text: "Stage 1 done." }] },
    { role: "user", parts: [{ text: "Stage 2" }] },
  ];

  // Part A: Multi-span atomic rollback when archive #2 exceeds `shadowMaxBytes` (`45,000` bytes fits 1 archive ~39KB, not 2 ~78KB!)
  const tightCfg = loadSettings({
    SPINE_SHADOW_DIR: tmpDir,
    SPINE_MODE: "penro",
    SPINE_CONTEXT_WINDOW: "26000",
    SPINE_SHADOW_MAX_BYTES: "45000",
  });
  assert.equal(tightCfg.shadowMaxBytes, 45000);
  const tightStore = await openStoreDirect(tmpDir, tightCfg.shadowMaxBytes);
  try {
    const out1 = applyGeminiLocalCuts({ conversation_id: "conv_rollback", model: "gemini-2.5-pro", contents: baseContents }, tightCfg, tightStore);
    assert.equal(out1.stageFoldNoticeAttached, true);
    const groups = JSON.parse(tightStore.getSessionState("conv_rollback").surfaceGroupsJson).filter((g) => g.kind === "work");

    // Trigger a validation failure first to arm `grant.retryStepFp`, then verify failed archive write clears `retryStepFp` and rolls back archive #1!
    const badAttempt = await executeUpstreamContextTool("fold", { conversationId: "conv_rollback", changes: [] }, tightStore, tightCfg);
    assert.equal(badAttempt.isError, true);
    const penroAfterBad = hydratePenroRuntime(tightCfg, undefined, tightCfg.contextWindow, undefined, tightStore.getSessionState("conv_rollback").penroStateJson);
    assert.ok(penroAfterBad.grant?.retryStepFp, "Validation error must record retryStepFp");

    const overflowAttempt = await executeUpstreamContextTool(
      "fold",
      {
        conversationId: "conv_rollback",
        changes: [
          { start_id: groups[0].id, end_id: groups[0].id, text: "Span 1 summary" },
          { start_id: groups[1].id, end_id: groups[2].id, text: "Span 2 summary" },
        ],
      },
      tightStore,
      tightCfg
    );
    assert.equal(overflowAttempt.isError, true);
    assert.match(overflowAttempt.text, /Unknown or unavailable session archive/);
    assert.equal(tightStore.getStats(tightCfg).byKind.fold.count, 0, "Archive #1 must be rolled back on archive #2 failure");
    assert.equal(tightStore.listUnboundStageFolds("conv_rollback").length, 0);
    const penroAfterOverflow = hydratePenroRuntime(tightCfg, undefined, tightCfg.contextWindow, undefined, tightStore.getSessionState("conv_rollback").penroStateJson);
    assert.equal(penroAfterOverflow.grant?.retryStepFp, undefined, "Failed archive write must consume validation retryStepFp");
  } finally {
    tightStore.close();
  }

  // Part B: Immediate grant consumption after a successful fold
  const normalCfg = loadSettings({ SPINE_SHADOW_DIR: tmpDir, SPINE_MODE: "penro", SPINE_CONTEXT_WINDOW: "26000" });
  const normalStore = await openStoreDirect(tmpDir, normalCfg.shadowMaxBytes);
  try {
    const out2 = applyGeminiLocalCuts({ conversation_id: "conv_once", model: "gemini-2.5-pro", contents: baseContents }, normalCfg, normalStore);
    assert.equal(out2.stageFoldNoticeAttached, true);
    const groups2 = JSON.parse(normalStore.getSessionState("conv_once").surfaceGroupsJson).filter((g) => g.kind === "work");
    const okFold = await executeUpstreamContextTool(
      "fold",
      {
        conversationId: "conv_once",
        changes: [{ start_id: groups2[0].id, end_id: groups2[2].id, text: "Committed summary" }],
      },
      normalStore,
      normalCfg
    );
    assert.equal(okFold.isError, undefined);

    // Duplicate `fold` call without a new `<live_compact_notice>` MUST fail with `"No current fold notice"`!
    const dupFold = await executeUpstreamContextTool(
      "fold",
      {
        conversationId: "conv_once",
        changes: [{ start_id: groups2[0].id, end_id: groups2[2].id, text: "Duplicate summary" }],
      },
      normalStore,
      normalCfg
    );
    assert.equal(dupFold.isError, true);
    assert.match(dupFold.text, /^No current fold notice .*wait for a new <live_compact_notice>/);
  } finally {
    normalStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

await runTest("Edge 15: #114 4-mode Shadow Admission (body, metadata, live, fits) & per-conversation refId isolation", async () => {
  for (const mode of ["body", "metadata", "live", "fits"]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `agy-edge15-${mode}-`));
    const store = await openStoreDirect(tmpDir, 100_000);
    try {
      // Cross-session colliding `refId` ("ingress:call_1") must never overwrite another session!
      assert.equal(
        store.saveBlob({ refId: "ingress:call_1", conversationId: "previous", kind: "ingress", toolName: "bash", rawText: "a".repeat(76_000) }).ok,
        true
      );
      assert.equal(
        store.saveBlob({ refId: "ingress:call_1", conversationId: "current", kind: "ingress", toolName: "bash", rawText: "b".repeat(10_000) }).ok,
        true
      );
      assert.equal(store.getScopedBlob("ingress:call_1", "previous")?.rawText.length, 76_000);
      assert.equal(store.getScopedBlob("ingress:call_1", "current")?.rawText.length, 10_000);

      if (mode === "live") {
        store.touchGatewayLease("previous", 600_000);
      }

      const bytes = mode === "body" ? 95_000 : mode === "metadata" ? 89_750 : 80_000;
      const incoming = "c".repeat(bytes);
      const saved = store.saveBlob({
        refId: "ingress:next",
        conversationId: "current",
        kind: "ingress",
        toolName: "bash",
        rawText: incoming,
      });

      if (mode === "fits") {
        assert.equal(saved.ok, true, "Expected 'fits' (80KB with inactive previous session) to evict previous and succeed");
        assert.equal(store.getScopedBlob("ingress:next", "current")?.rawText, incoming);
        assert.equal(store.getScopedBlob("ingress:call_1", "previous"), undefined);
      } else {
        assert.equal(saved.ok, false, `Expected '${mode}' to reject admission`);
        assert.equal(
          store.getScopedBlob("ingress:call_1", "previous")?.rawText.length,
          76_000,
          `Failed '${mode}' admission must NOT evict existing archives`
        );
      }
      assert.equal(store.getScopedBlob("ingress:call_1", "current")?.rawText.length, 10_000);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

await runTest("Edge 16: Bare <toolCallId> recall after localCut & safe [shadow:cut:...] pointer finalization when text quotes old cut", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-edge16-"));
  const store = await openStoreDirect(tmpDir);
  try {
    const cfg = loadSettings({ SPINE_SHADOW_DIR: tmpDir, SPINE_ENGINE: "local", SPINE_BILLING_MODE: "metered", SPINE_MIN_TOKENS: "20000" });
    const mkRound = (idx, extraLine = "") => [
      { role: "model", parts: [{ functionCall: { id: `call_raw_cut_${idx}`, name: "execute_bash", args: { command: `check-${idx}` } } }] },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: `call_raw_cut_${idx}`,
              name: "execute_bash",
              response: {
                output: `${extraLine}\nUNIQUE_RAW_MARKER_${idx}\n` + "ordinary log output line\n".repeat(1600) + "[exit code: 0]",
              },
            },
          },
        ],
      },
    ];
    const contents = [
      { role: "user", parts: [{ text: "Inspect logs; note old reference [shadow:cut:c_oldquote999] in notes." }] },
      ...mkRound(1, "Quoted earlier pointer: [shadow:cut:c_oldquote999] must remain untouched"),
      ...mkRound(2),
      ...mkRound(3),
      ...mkRound(4),
      ...mkRound(5),
      { role: "model", parts: [{ text: "Done inspecting." }] },
      { role: "user", parts: [{ text: "Next task" }] },
    ];
    const out = applyGeminiLocalCuts({ conversation_id: "conv_bare_raw", contents }, cfg, store);
    assert.ok(out.newCuts >= 1);

    // 1. Bare `<toolCallId>` (`"call_raw_cut_1"`) recall works even though L1 ingress archival was NOT used!
    const recall = await executeUpstreamContextTool(
      "read",
      {
        conversationId: "conv_bare_raw",
        target: "call_raw_cut_1",
        query: "UNIQUE_RAW_MARKER_1",
      },
      store,
      cfg
    );
    assert.equal(recall.isError, undefined, `Bare toolCallId recall failed: ${recall.text}`);
    const page = JSON.parse(recall.text);
    assert.ok(page.lines.some((l) => l.text.includes("UNIQUE_RAW_MARKER_1")));

    // 2. The committed `[shadow:cut:c_<hash>]` pointer at the bottom of the card resolves in SQLite
    //    AND did not clobber `[shadow:cut:c_oldquote999]`!
    const cuts = store.listCuts("conv_bare_raw");
    assert.ok(cuts.length >= 1);
    assert.ok(cuts[0].cardText.endsWith(`[shadow:cut:${cuts[0].cutId}]`) || cuts[0].cardText.includes(`[shadow:cut:${cuts[0].cutId}]`));
    const cutRecall = await executeUpstreamContextTool(
      "read",
      {
        conversationId: "conv_bare_raw",
        target: `cut:${cuts[0].cutId}`,
        query: "c_oldquote999",
      },
      store,
      cfg
    );
    assert.equal(cutRecall.isError, undefined);
    assert.ok(JSON.parse(cutRecall.text).lines.length >= 1);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

await runTest("Edge 17: Live gzipped SSE usageMetadata tap in Bridge + resetStepBaseline + proportional compactionOutputTokens + rebasePenroSurface", async () => {
  const zlib = await import("node:zlib");
  const { startSpineBridge } = await import("../dist/agy-live-compact.mjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-edge17-"));

  // Direct unit check on `extractGeminiUsageMetadata`
  const parsedSse = extractGeminiUsageMetadata(
    'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]}}]}}\n\n' +
    'data: {"response":{"usageMetadata":{"promptTokenCount":29500,"candidatesTokenCount":410,"thoughtsTokenCount":190,"totalTokenCount":30100}}}\n\n'
  );
  assert.deepEqual(parsedSse, { promptTokens: 29500, outputTokens: 600 });

  let mockPromptTokens = 31000;
  let mockCandTokens = 700;
  let mockThoughtTokens = 300;
  const mockUpstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const ssePayload =
        'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]}}],"usageMetadata":' +
        JSON.stringify({
          promptTokenCount: mockPromptTokens,
          candidatesTokenCount: mockCandTokens,
          thoughtsTokenCount: mockThoughtTokens,
        }) +
        "}}\n\n";
      const gz = zlib.gzipSync(Buffer.from(ssePayload, "utf8"));
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "content-encoding": "gzip",
      });
      res.end(gz);
    });
  });
  await new Promise((r) => mockUpstream.listen(0, "127.0.0.1", r));
  const upPort = mockUpstream.address().port;

  process.env.SPINE_SHADOW_DIR = tmpDir;
  // Bridge and the MCP reader must see the same route when restoring a fold grant.
  fs.writeFileSync(path.join(tmpDir, "settings.json"), JSON.stringify({
    mode: "penro", contextWindow: 36000, codeAssistUpstream: `http://127.0.0.1:${upPort}`,
  }), "utf8");

  const bridge = await startSpineBridge({
    port: 0,
    host: "127.0.0.1",
  });
  const bPort = bridge.address().port;

  const post = (body) =>
    new Promise((resolve, reject) => {
      const buf = Buffer.from(JSON.stringify(body), "utf8");
      const req = http.request(
        {
          host: "127.0.0.1",
          port: bPort,
          path: "/v1internal:streamGenerateContent?alt=sse",
          method: "POST",
          headers: { "content-type": "application/json", "accept-encoding": "gzip", "content-length": buf.length },
        },
        (res) => {
          const out = [];
          res.on("data", (c) => out.push(c));
          res.on("end", () => resolve({ headers: res.headers, raw: Buffer.concat(out) }));
        }
      );
      req.on("error", reject);
      req.write(buf);
      req.end();
    });

  let checkStore;
  try {
    // Keep the 36k window under urgent pressure (25k >= 36k - 12k) with 4 chars per token.
    const mkWork = (n, chars = 50000) => [
      { role: "model", parts: [{ functionCall: { id: `u_call_${n}`, name: "execute_bash", args: { command: `cmd-${n}` } } }] },
      { role: "user", parts: [{ functionResponse: { id: `u_call_${n}`, name: "execute_bash", response: { output: "z".repeat(chars) } } }] },
    ];
    const req1Contents = [
      { role: "user", parts: [{ text: "Phase A" }] },
      ...mkWork(1),
      ...mkWork(2),
      { role: "model", parts: [{ text: "Phase A done." }] },
      { role: "user", parts: [{ text: "Phase B" }] },
    ];

    const r1 = await post({
      model: "gemini-2.5-pro",
      conversation_id: "conv_usage_tap",
      request: { contents: req1Contents },
    });
    assert.equal(r1.headers["x-spine-fold-notice"], "1");
    // Wait a tick for `upstreamRes.on("end")` side tap to commit to SQLite
    await new Promise((r) => setTimeout(r, 40));

    checkStore = await openStoreDirect(tmpDir);
    const cfg = loadSettings({ SPINE_SHADOW_DIR: tmpDir });
    const s1 = checkStore.getSessionState("conv_usage_tap");
    const p1 = hydratePenroRuntime(cfg, "gemini-2.5-pro", 36000, undefined, s1.penroStateJson);
    assert.equal(p1.latest, 31000, "Provider promptTokenCount must update penro.latest");
    assert.equal(p1.latestFromUsage, true);
    assert.equal(p1.lastOutputTokens, 1000, "candidatesTokenCount (700) + thoughtsTokenCount (300) must populate lastOutputTokens");
    assert.ok(p1.grant, "Usage side tap must preserve active fold grant for upcoming MCP fold call");

    const groups = JSON.parse(s1.surfaceGroupsJson).filter((g) => g.kind === "work");
    const beforeEwmaOut = p1.policy.est.getCompactOut();
    mockCandTokens = 2600;
    mockThoughtTokens = 400;
    // Update lastOutputTokens to 3000 to verify proportional `compactionOutputTokens` shifts `ewmaCompactOut` upward!
    p1.lastOutputTokens = 3000;
    s1.penroStateJson = (await import("../dist/agy-live-compact.mjs")).serializePenroRuntime(p1, "gemini-2.5-pro");
    checkStore.upsertSessionState(s1);

    const foldRes = await executeUpstreamContextTool(
      "fold",
      {
        conversationId: "conv_usage_tap",
        changes: [{ start_id: groups[0].id, end_id: groups[2].id, text: "Phase A concise fold." }],
      },
      checkStore,
      cfg
    );
    assert.equal(foldRes.isError, undefined);
    const folded = JSON.parse(foldRes.text).folded;
    const pAfterFold = hydratePenroRuntime(cfg, "gemini-2.5-pro", 36000, undefined, checkStore.getSessionState("conv_usage_tap").penroStateJson);
    assert.ok(pAfterFold.policy.est.getCompactOut() > beforeEwmaOut, "Proportional lastOutputTokens=3000 must raise ewmaCompactOut above 1000");
    // Next Bridge request binds the fold AND rebases `penro.latest` downward so no duplicate urgent notice fires!
    mockPromptTokens = 4200;
    mockCandTokens = 50;
    mockThoughtTokens = 0;
    const req2Contents = [
      ...req1Contents,
      { role: "model", parts: [{ functionCall: { id: "cf1", name: "mcp_agy-live-compact_spine_context", args: { action: "fold" } } }] },
      { role: "user", parts: [{ functionResponse: { id: "cf1", name: "mcp_agy-live-compact_spine_context", response: { output: JSON.stringify({ folded }) } } }] },
    ];
    const r2 = await post({
      model: "gemini-2.5-pro",
      conversation_id: "conv_usage_tap",
      request: { contents: req2Contents },
    });
    assert.equal(r2.headers["x-spine-stage-folds"], "1");
    assert.equal(r2.headers["x-spine-fold-notice"], "0", "Rebased penro.latest after stage fold must prevent phantom duplicate urgent notice");
  } finally {
    checkStore?.close();
    await bridge.closeAll();
    await new Promise((resolve) => mockUpstream.close(resolve));
    delete process.env.SPINE_SHADOW_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

await runTest("Edge 18: Deduplicated chronological observeAssistantStep, persistent multi-turn firstStepPrefix & mid-turn +8000 fresh-growth gate", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-edge18-"));
  const store = await openStoreDirect(tmpDir);
  try {
    const cfg = loadSettings({ SPINE_SHADOW_DIR: tmpDir, SPINE_FIRST_STEP_PREFIX: "1", SPINE_ENGINE: "cloud", SPINE_MIN_TOKENS: "20000" });

    // 1. Step 1 commits `[<SYSTEM_MESSAGE>, userTask]`, and Step 2 (stateless HTTP history from client) keeps `[<SYSTEM_MESSAGE>, userTask, ...]`!
    const step1 = applyGeminiLocalCuts(
      {
        conversation_id: "conv_dedup",
        contents: [
          { role: "user", parts: [{ text: "Build parser" }] },
          { role: "user", parts: [{ text: "<SYSTEM_MESSAGE>static rules</SYSTEM_MESSAGE>" }] },
        ],
      },
      cfg,
      store
    );
    assert.ok(step1.payload.contents[0].parts[0].text.startsWith("<SYSTEM_MESSAGE>"));

    const step2Contents = [
      { role: "user", parts: [{ text: "Build parser" }] },
      { role: "user", parts: [{ text: "<SYSTEM_MESSAGE>static rules</SYSTEM_MESSAGE>" }] },
      { role: "model", parts: [{ functionCall: { id: "d1", name: "read_file", args: { path: "src/a.ts" } } }] },
      { role: "user", parts: [{ functionResponse: { id: "d1", name: "read_file", response: { output: "const a = 1;" } } }] },
      { role: "model", parts: [{ functionCall: { id: "d2", name: "read_file", args: { path: "src/b.ts" } } }] },
      { role: "user", parts: [{ functionResponse: { id: "d2", name: "read_file", response: { output: "const b = 2;" } } }] },
    ];
    const step2 = applyGeminiLocalCuts({ conversation_id: "conv_dedup", contents: step2Contents }, cfg, store);
    assert.ok(
      step2.payload.contents[0].parts[0].text.startsWith("<SYSTEM_MESSAGE>"),
      "Committed firstStepPrefix must persist on step 2+ so KV cache prefix never flips back!"
    );
    assert.equal(step2.payload.contents[1].parts[0].text, "Build parser");

    const pAfter2 = hydratePenroRuntime(cfg, undefined, 0, undefined, store.getSessionState("conv_dedup").penroStateJson);
    assert.equal(pAfter2.steps, 2, "Both distinct model messages must be observed once in chronological order");

    // Re-sending identical `step2Contents` must NOT double-count already-observed model messages!
    applyGeminiLocalCuts({ conversation_id: "conv_dedup", contents: step2Contents }, cfg, store);
    const pAfterResend = hydratePenroRuntime(cfg, undefined, 0, undefined, store.getSessionState("conv_dedup").penroStateJson);
    assert.equal(pAfterResend.steps, 2, "Re-observed identical model turns must be deduplicated");

    // 2. Mid-turn `+8,000` fresh-growth gate (`mid-turn-awaiting-growth`):
    const bigRound = (n, chars = 36000) => [
      { role: "model", parts: [{ functionCall: { id: `mg_${n}`, name: "execute_bash", args: { command: `test-${n}` } } }] },
      { role: "user", parts: [{ functionResponse: { id: `mg_${n}`, name: "execute_bash", response: { output: `ok-${n} ` + "m".repeat(chars) } } }] },
    ];
    const mid1Contents = [
      { role: "user", parts: [{ text: "Long debugging session " + "p".repeat(175000) }] },
      ...bigRound(1, 45000),
      ...bigRound(2, 45000),
      ...bigRound(3, 12000),
      ...bigRound(4, 12000),
      ...bigRound(5, 12000),
    ];
    const sMid = store.getSessionState("conv_mid_growth");
    sMid.stepCountEst = 10;
    store.upsertSessionState(sMid);

    const midCut1 = applyGeminiLocalCuts({ conversation_id: "conv_mid_growth", contents: mid1Contents }, cfg, store);
    assert.equal(midCut1.newCuts, 1, `Expected initial mid-turn cut, got skip=${midCut1.skipReason}`);

    // Advance 4 steps so step spacing is satisfied, but add only ~1,000 tokens (< +8,000 `MID_TURN_MIN_GAIN`)!
    const sMid2 = store.getSessionState("conv_mid_growth");
    sMid2.stepCountEst += 4;
    store.upsertSessionState(sMid2);

    const tinyAddition = [...mid1Contents, ...bigRound(6, 800)];
    const midWait = applyGeminiLocalCuts({ conversation_id: "conv_mid_growth", contents: tinyAddition }, cfg, store);
    assert.equal(midWait.newCuts, 0);
    assert.equal(midWait.skipReason, "mid-turn-awaiting-growth");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

await runTest("Edge 19: Strict 'agy plugin validate --strict .' static compliance audit (manifest, rules trigger, MCP <=34-char prefix, Go RE2 hooks)", () => {
  const pluginJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "plugin.json"), "utf8"));
  assert.equal(pluginJson.$schema, "https://antigravity.google/schemas/v1/plugin.json");
  assert.match(pluginJson.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.equal(pluginJson.version, packageVersion);
  assert.ok(fs.existsSync(path.join(repoRoot, pluginJson.logo)));
  assert.equal(fs.existsSync(path.join(repoRoot, ".antigravity-plugin")), false);

  // Rules frontmatter `trigger` check
  for (const rf of fs.readdirSync(path.join(repoRoot, "rules")).filter((f) => f.endsWith(".md"))) {
    const content = fs.readFileSync(path.join(repoRoot, "rules", rf), "utf8");
    assert.match(content, /^---\n[\s\S]*?trigger:\s*(?:always_on|model_decision|glob|manual)\b[\s\S]*?\n---/);
  }

  // MCP server prefix length check (`mcp_<plugin>_<server>_` <= 34 chars so 30-char tools stay <= 64 chars)
  const mcpJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "mcp_config.json"), "utf8"));
  for (const srvName of Object.keys(mcpJson.mcpServers ?? {})) {
    const prefix = `mcp_${pluginJson.name}_${srvName}_`;
    assert.ok(prefix.length <= 34, `MCP prefix "${prefix}" (${prefix.length} chars) exceeds 34-char strict limit`);
  }

  // Hooks Go RE2 safety check (zero lookarounds `(?!`, `(?=`, `(?<=`, `(?<!` or backreferences) & clean `--no-warnings`
  const hooksJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "hooks.json"), "utf8"));
  const group = hooksJson["agy-live-compact"];
  assert.ok(group);
  for (const [evName, arr] of Object.entries(group)) {
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (typeof item.matcher === "string") {
        assert.ok(!/\(\?[=!<]/.test(item.matcher), `Non-RE2 lookaround in ${evName} matcher: ${item.matcher}`);
        assert.doesNotThrow(() => new RegExp(item.matcher));
      }
      const handlers = Array.isArray(item.hooks) ? item.hooks : [item];
      for (const h of handlers) {
        assert.ok(!String(h.command).includes("=ExperimentalWarning"));
      }
    }
  }
});


await runTest("Edge 20: Real SQLite 3.40+ STRICT DDL + FTS5 (porter + trigram + bm25) + #114 Admission on SqliteSpineStore", async () => {
  // Drive `SqliteSpineStore` directly against Node's real SQLite C engine and node:sqlite transaction semantics.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-edge20-sqlite-"));
  const dbFile = path.join(tmpDir, "real-spine.db");
  const nativeDb = new DatabaseSync(dbFile, { timeout: 5000 });
  nativeDb.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  const realSqliteDriver = nativeDb;
  const sqlStore = createSqliteSpineStoreWithDriver(tmpDir, dbFile, realSqliteDriver, true, 100_000);
  try {
    assert.equal(sqlStore.backend, "node:sqlite+dual-fts5");

    // 1. Test FTS5 (`porter unicode61` + `trigram` CJK/code substring `bm25()`) & per-conversation `(conversation_id, ref_id)` uniqueness
    assert.equal(
      sqlStore.saveBlob({
        refId: "ingress:call_dup",
        conversationId: "sess_old",
        kind: "ingress",
        toolName: "execute_bash",
        rawText: "a".repeat(76_000),
        meta: { savedTokens: 15000 },
      }).ok,
      true
    );
    assert.equal(
      sqlStore.saveBlob({
        refId: "ingress:call_dup",
        conversationId: "sess_cur",
        kind: "ingress",
        toolName: "read_file",
        rawText: "error[E0308]: mismatched types in Rust pipeline\n航空导航流水线 CJK trigram search\n" + "b".repeat(9_900),
        meta: { savedTokens: 2200 },
      }).ok,
      true
    );

    const cjkHits = sqlStore.findMatches(["航空导航流水线", "error[E0308]"], "sess_cur");
    assert.equal(cjkHits.length, 2, "FTS5 trigram + stem must match both Line 1 Rust error[E0308] and Line 2 CJK");
    assert.ok(cjkHits.some((h) => h.rrfScore > 0.02), "Expected RRF fusion score > 0.02 from dual stem + trigram FTS5 hit");

    // 2. Test `#114` metadata-inclusive pre-check rejection on real SQLite (89,750 incoming + meta + ~10,100 protected > 100,000)
    const rejectedMeta = sqlStore.saveBlob({
      refId: "ingress:too_tight",
      conversationId: "sess_cur",
      kind: "ingress",
      toolName: "bash",
      rawText: "c".repeat(89_750),
    });
    assert.equal(rejectedMeta.ok, false);
    assert.equal(sqlStore.getScopedBlob("ingress:call_dup", "sess_old")?.rawText.length, 76_000, "SQLite #114 pre-check must not evict sess_old");

    // 3. Test `#114` successful eviction when incoming fits (78,000 + meta + ~10,100 <= 100,000)
    const acceptedFit = sqlStore.saveBlob({
      refId: "ingress:fits_ok",
      conversationId: "sess_cur",
      kind: "ingress",
      toolName: "bash",
      rawText: "d".repeat(78_000),
      meta: { savedTokens: 18000 },
    });
    assert.equal(acceptedFit.ok, true);
    assert.equal(sqlStore.getScopedBlob("ingress:call_dup", "sess_old"), undefined, "sess_old must be evicted cleanly");
    assert.equal(sqlStore.getScopedBlob("ingress:call_dup", "sess_cur")?.rawText.includes("航空导航流水线"), true);

    // 4. Test `deleteBlob`, `recordCut`, `savePendingStageFold`, and `getStats` exact `ingressSavedTokensEst` on SQLite
    sqlStore.recordCut({
      cutId: "c_sql_1",
      conversationKey: "sess_cur",
      startMsgFp: "fp1",
      endMsgFp: "fp2",
      cardText: "Spine extract.\n[shadow:cut:c_sql_1]",
      pointerOnly: false,
      savedTokens: 5400,
      rewriteTokens: 1200,
      triggerType: "turn-end",
      stepEndSeq: 4,
      createdAt: Date.now(),
    });
    const cfg = loadSettings({ SPINE_SHADOW_DIR: tmpDir, SPINE_SHADOW_MAX_BYTES: "100000" });
    const st = sqlStore.getStats(cfg);
    assert.equal(st.backend, "node:sqlite+dual-fts5");
    assert.equal(st.ingressSavedTokensEst, 2200 + 18000);
    assert.equal(st.cuts.savedTokens, 5400);
    assert.equal(sqlStore.deleteBlob("ingress:fits_ok", "sess_cur"), true);
    assert.equal(sqlStore.getScopedBlob("ingress:fits_ok", "sess_cur"), undefined);
  } finally {
    sqlStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

console.log(`\nALL ${passed} DSH LIVE COMPACT COMPATIBILITY AND INTEGRATION TESTS PASSED.`);
