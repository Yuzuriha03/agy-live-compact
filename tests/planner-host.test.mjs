import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { engineSource } from "../scripts/engine.mjs";
import { plannerSource } from "../scripts/planner.mjs";
import { buildHost } from "../scripts/build.mjs";
import { hostModule } from "../scripts/host-modules.mjs";
import { importHost } from "./import-host.mjs";

const source = readFileSync(new URL("../src/upstream/index.js", import.meta.url), "utf8");
const engine = engineSource(source);

test("the HTTP host uses the pinned maintenance and summary methods verbatim", () => {
  const planner = plannerSource(source);
  assert.ok(planner.includes(engine.declaration("selectNewestChunk").body.getText()));
  assert.ok(planner.includes(engine.declaration("orderFirstStep").getText()));
  for (const name of [
    "tryMidTurnCut", "finishTurn", "measureSession", "avoidsGuardedPressure",
    "estimateOfficialSummaryInput", "preSlimOfficialInput", "officialSummaryOverflow",
  ]) {
    assert.ok(planner.includes(engine.method(name).getText()), name);
  }
  assert.doesNotMatch(planner, /loadBase\(|loadCompaction\(|loadLlm\(|node:worker_threads|@deepseek-ai\//);
});

test("host bindings survive formatting changes and unrelated declarations after status", async () => {
  const read = name => readFileSync(new URL("../src/upstream/" + name, import.meta.url), "utf8");
  const client = hostModule("client.js", read("client.js").replace(/^[ \t]+/gm, ""));
  const settings = await import("data:text/javascript;base64," + Buffer.from(client).toString("base64"));
  assert.deepEqual(settings.parseSetting("keepRounds", "3"), { kind: "set", value: 3 });
  assert.equal(settings.parseSetting("keepRounds", "0"), undefined);
  assert.equal(settings.parseSetting("thresholdRatio", "1"), undefined);
  assert.equal(settings.parseSetting("thresholdRatio", "0.9").value, 0.9);
  const controls = hostModule("penro-controls.js", read("penro-controls.js") + "\nfunction futureControl() {}\n");
  assert.equal(controls.match(/function futureControl/g).length, 1);
  const ingress = hostModule("penro-ingress.js", read("penro-ingress.js"));
  assert.equal(ingress.match(/computeBashIngressThreshold\(/g).length, 1);
  assert.equal(ingress.match(/readIngress\(/g).length, 1);
});

test("summary and overflow eligibility come from the pinned DSH conditions", async () => {
  const { outputFiles } = await buildHost({
    stdin: { contents: "export { officialSummaryPlan } from 'dsh:planner';" },
    bundle: true, platform: "node", format: "esm", write: false,
  });
  const { officialSummaryPlan } = await import(
    "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
  );
  assert.deepEqual(officialSummaryPlan(64000, 100000), { preSlim: false, retryEligible: false });
  assert.deepEqual(officialSummaryPlan(64001, 100000), { preSlim: false, retryEligible: true });
  assert.deepEqual(officialSummaryPlan(82000, 100000), { preSlim: false, retryEligible: true });
  assert.deepEqual(officialSummaryPlan(82001, 100000), { preSlim: true, retryEligible: false });
});

test("the extracted closure tracks new dependencies but excludes unrelated declarations", () => {
  const body = engine.method("finishTurn").body;
  const offset = body.statements[0].getStart();
  const modified = source.slice(0, offset) + "observeTurn(agent);\n" + source.slice(offset) +
    "\nfunction observeTurn(agent) { return turnId(agent); }" +
    "\nfunction turnId(agent) { return agent.session.id; }" +
    "\nfunction unrelated(turnId) { return turnId; }";
  const planner = plannerSource(modified);
  assert.match(planner, /function observeTurn\(/);
  assert.match(planner, /function turnId\(/);
  assert.doesNotMatch(planner, /function unrelated\(/);
});

test("the synchronous compatibility entry refuses a new asynchronous host operation", () => {
  const offset = engine.method("tryMidTurnCut").body.statements[0].getStart();
  const modified = source.slice(0, offset) + "await this.newStorageOperation(\n  agent\n);\n" + source.slice(offset);
  assert.throws(() => plannerSource(modified), /Unbound asynchronous DSH operation: this.newStorageOperation/);
});

async function maintenanceHost(t) {
  const dir = mkdtempSync(join(tmpdir(), "agy-maintenance-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const { outputFiles } = await buildHost({
    stdin: {
      resolveDir: import.meta.dirname,
      contents: `
        export { runDshMaintenance } from "../src/host/dsh-maintenance.ts";
        export { loadSettings } from "../src/config/settings.ts";
        export { hydratePenroRuntime } from "../src/economics/penro-estimators.ts";
      `,
    },
    bundle: true, platform: "node", format: "esm", write: false,
  });
  const host = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  return { dir, ...host };
}

test("maintenance uses the prepared window, explicit overrides and the upstream L3 clock", async t => {
  const { dir, runDshMaintenance, loadSettings, hydratePenroRuntime } = await maintenanceHost(t);
  const config = { provider: "antigravity", model: "gemini-2.5-pro", contextWindow: 300000, maxTokens: 0 };
  const working = [
    { role: "user", parts: [{ text: "check" }] },
    { role: "model", parts: [{ functionCall: { name: "read", id: "r", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { name: "read", id: "r", response: { output: "row\n".repeat(1000) } } }] },
  ];
  async function run(id, tokens, { env, midTurn = false, clock, patch } = {}) {
    const settings = loadSettings({
      SPINE_SHADOW_DIR: dir, SPINE_PENRO_USABLE_WINDOW: "200000",
      SPINE_STAGE_FOLD: "0", SPINE_BILLING_MODE: "metered", ...env,
    });
    Object.assign(settings, patch);
    const penro = hydratePenroRuntime(settings, config.model, config.contextWindow, config.maxTokens);
    if (clock) penro.foldRejections = clock;
    const result = await runDshMaintenance({
      synchronous: !midTurn, working: midTurn ? working : [...working, { role: "model", parts: [{ text: "done" }] }],
      key: dir + id, sess: { conversationId: id, stepCountEst: 10, lastMidTurnAttemptStep: 0 },
      settings, penro, midTurn, nowMs: Date.now(), route: { engine: "cloud", source: "config" },
      header: { requestHeader: () => ({ config }), requestContext: () => config },
      guard: () => false, measure: () => tokens,
      select(options) { options.diagnostics.subReason = "selected"; return null; },
    });
    return result.reason;
  }
  assert.equal(await run("implicit", 25000), "below-threshold(25000<30000)");
  assert.equal(await run("explicit", 25000, { env: { SPINE_MIN_TOKENS: "20000" } }), "selected");
  assert.equal(await run("manual", 9000, { patch: { minTokens: 1000 } }), "selected");
  assert.equal(await run("mid", 40000, { midTurn: true }), "below-threshold(40000<48000)");
  assert.equal(await run("hybrid", 50000, { env: { SPINE_STAGE_FOLD: "1" }, midTurn: true }), "below-threshold(50000<60000)");
  assert.equal(await run("expired", 50000, { clock: { detachedSteps: 3, postL3Until: 3 } }), "selected");
  assert.equal(await run("active", 50000, { clock: { detachedSteps: 2, postL3Until: 3 } }), "stage-fold-cooldown");
  assert.equal(await run("foldable", 199000, { env: { SPINE_STAGE_FOLD: "1", SPINE_BILLING_MODE: "local" } }), "preserve-kv");
});

test("a second drain pass retains numeric tool results at their new surface positions", async t => {
  const { dir, runDshMaintenance, loadSettings, hydratePenroRuntime } = await maintenanceHost(t);
  const settings = loadSettings({
    SPINE_SHADOW_DIR: dir, SPINE_BILLING_MODE: "metered", SPINE_STAGE_FOLD: "0", SPINE_MIN_TOKENS: "1000",
  });
  const config = { provider: "antigravity", model: "gemini-2.5-pro", contextWindow: 300000, maxTokens: 0 };
  const penro = hydratePenroRuntime(settings, config.model, config.contextWindow, config.maxTokens);
  const pair = (id, output) => [
    { role: "model", parts: [{ functionCall: { name: "read", id, args: {} } }] },
    { role: "user", parts: [{ functionResponse: { name: "read", id, response: { output } } }] },
  ];
  const working = [
    { role: "user", parts: [{ text: "inspect" }] },
    ...pair("a", "details\n".repeat(5000)),
    ...pair("b", "[1,2,3]"),
    { role: "model", parts: [{ text: "done" }] },
  ];
  const positions = [];
  let tokens = 90000;
  const result = await runDshMaintenance({
    synchronous: false, working, key: dir, sess: { conversationId: "tables", stepCountEst: 5 },
    settings, penro, midTurn: false, nowMs: Date.now(), route: { engine: "cloud", source: "config" },
    header: { requestHeader: () => ({ config }), requestContext: () => config },
    guard: () => false, measure: () => tokens,
    select(options) {
      positions.push([...options.retainedTables]);
      if (positions.length > 1) return null;
      return {
        prefix: 1000, tokens: 10000, cutId: "table", toolMessages: [], reminders: [],
        card: { ok: true, text: "verified" },
      };
    },
    commit(chunk) {
      working.splice(1, 2, ...chunk.replacementMsgs);
      tokens -= chunk.saved;
      return { ok: true };
    },
  });
  assert.equal(result.count, 1);
  assert.deepEqual(positions, [[5], [4]]);
});

test("AGY session routing IDs are continuations on Responses adapters", async () => {
  const { requestGuard } = await importHost("route");
  const settings = { appendOnlyReasoningGuard: "off" };
  const check = api => requestGuard([], settings, "custom", { request: { adapter: { id: api }, conversationId: "c" } });
  assert.equal(check("gemini"), null);
  assert.equal(requestGuard([], settings, "gemini", { conversation_id: "c" }), null);
  assert.equal(requestGuard([], settings, "bridge/gpt-6.2", { conversation_id: "c" }), "continuation");
  assert.equal(requestGuard([], settings, "custom", {
    api: "gemini", request: { api: "responses", conversation_id: "c" },
  }), "continuation");
  for (const api of ["responses", "openai-responses", "magpie-responses", "azure-openai-responses", "openai-codex-responses"]) {
    assert.equal(check(api), "continuation", api);
  }
});

test("commit prices the final card before charging a successful replacement", async () => {
  const { outputFiles } = await buildHost({
    stdin: { contents: "export { localCardPricer, CUT_SKIPPED } from 'dsh:planner';" },
    bundle: true, platform: "node", format: "esm", write: false,
  });
  const { localCardPricer, CUT_SKIPPED } = await import(
    "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
  );
  const decisions = [];
  let cost = 9901;
  const host = {
    ctx: { tokenMeter: { estimateMessage: () => cost } },
    recordDecision: (_, entry) => decisions.push(entry.reason),
  };
  const run = midTurnBudget => localCardPricer(false).call(
    host, {}, {}, { cutId: "verified", tokens: 10000, prefix: 90000, card: { ok: true, text: "evidence" } },
    { totalTokens: 100000, drain: true, midTurnBudget }, { type: "text", text: "[shadow:cut:verified]" },
    true, reason => { decisions.push(reason); return CUT_SKIPPED; },
  );
  assert.equal(run(), CUT_SKIPPED);
  assert.deepEqual(decisions, ["rewrite-guard"]);
  cost = 9900;
  assert.equal(run().framedTokens, 9900);
  const budget = { spent: 0, step: 7, after: null, charges: [] };
  assert.equal(run(budget), CUT_SKIPPED);
  assert.equal(decisions.at(-1), "low-gain");
  cost = 1000;
  const quote = run(budget);
  assert.equal(quote.checkpointMessage.content.at(-1).text, "[shadow:cut:verified]");
  assert.deepEqual(budget.charges, []);
  quote.afterCommit();
  assert.equal(budget.after, 91000);
  assert.deepEqual(budget.charges, [{ step: 7, rewrite: 1000 }]);
});
