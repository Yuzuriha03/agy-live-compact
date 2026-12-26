import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { engineSource } from "../scripts/engine.mjs";
import { plannerSource } from "../scripts/planner.mjs";
import { buildHost } from "../scripts/build.mjs";
import { hostModule } from "../scripts/host-modules.mjs";

const source = readFileSync(new URL("../src/upstream/index.js", import.meta.url), "utf8");
const engine = engineSource(source);

test("the HTTP host uses the pinned maintenance and summary methods verbatim", () => {
  const planner = plannerSource(source);
  assert.ok(planner.includes(engine.declaration("selectNewestChunk").body.getText()));
  assert.ok(planner.includes(engine.declaration("orderFirstStep").getText()));
  for (const name of [
    "tryMidTurnCut", "finishTurn", "avoidsGuardedPressure",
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
