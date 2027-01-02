import ts from "typescript";
import { engineSource, synchronousMethod, unique, variable } from "./engine.mjs";

// Private engine methods are selected as whole AST nodes. Keep the shared
// state (reservations, cache evidence, symbols) in one generated ESM module.
const exports = [
  "reserveStep", "makeSpineCheckpoint", "CHECKPOINT_PREAMBLE", "MARK",
  "classifyUserEvent", "genuineFoldUser", "orderFirstStep", "firstStepKind", "visibleTodoUpdates", "protectedTodoIndex", "midTurnSkipReason",
  "turnEndGainFloor", "roomToDefer", "routePressureLimit", "localCutPolicy", "projectedDrain", "lowGainBatch",
  "CUT_SKIPPED", "TODO_SPLIT", "URGENT_TOKENS", "MAX_TAIL", "MID_TURN_MIN_GAIN",
  "MID_TURN_WINDOW", "MID_TURN_STEP_GAP", "MID_TURN_MAX_CUTS", "MID_TURN_REWRITE_LIMIT",
  "MID_TURN_PREFIX_FLOOR", "MID_TURN_REPEAT_GAIN",
];
const preExported = ["resolveDshPressureLimit", "effectiveCutSettings"];
const summaries = ["estimateOfficialSummaryInput", "preSlimOfficialInput", "officialSummaryOverflow"];

function statementsBefore(block, first, end) {
  const statements = block.statements;
  const start = statements.findIndex(variable(first));
  const stop = statements.findIndex(variable(end));
  if (start < 0 || stop <= start) throw Error("Unexpected DSH statement range: " + first + " to " + end);
  return statements.slice(start, stop);
}

// AGY sends the summary over HTTP. Request preparation and the error
// response run at different times, so expose the two original gates.
function summaryGates(method) {
  const input = unique(method, variable("officialInput"), "official summary input");
  const selection = input.declarationList.declarations[0].initializer;
  const overflow = unique(method, node => ts.isCallExpression(node) &&
    node.expression.getText() === "this.officialSummaryOverflow", "native overflow check");
  const refusal = ts.findAncestor(overflow, ts.isIfStatement)?.expression;
  if (!ts.isConditionalExpression(selection) || !refusal || !ts.isBinaryExpression(refusal) ||
      refusal.operatorToken.kind !== ts.SyntaxKind.BarBarToken || refusal.right !== overflow.parent) {
    throw Error("Unexpected DSH summary boundary");
  }
  return { preSlim: selection.condition, skipRetry: refusal.left };
}

function thunderInput(method) {
  const slim = unique(method, node => variable("slim")(node) &&
    node.declarationList.declarations[0].initializer?.expression?.getText() === "buildSendLess", "Thunder input");
  return [...statementsBefore(slim.parent, "trunk", "slim"), slim];
}

// The native pre-step hook intentionally returns silently. Expose the same
// predicates for the synchronous host's public skip reasons, after admission.
function admissionChecks(prestep, finish) {
  const budget = statementsBefore(prestep.body, "budget", "admission");
  const checks = budget.filter(ts.isIfStatement).map(node => node.expression);
  const [interval, spent, preserve, defer, growth, surface] = checks;
  if (checks.length !== 6 || !ts.isBinaryExpression(surface)) throw Error("Unexpected DSH pre-step admission");
  const threshold = unique(finish, node => ts.isPropertyAssignment(node) && node.name.getText() === "reason" &&
    ts.isConditionalExpression(node.initializer) && node.initializer.getText().includes("below-min-tokens"),
  "maintenance token threshold");
  const branch = ts.findAncestor(threshold, ts.isIfStatement);
  if (!branch) throw Error("Unexpected DSH maintenance threshold branch");
  const gates = ["pressure", "preserve", "deferL2"].map(name =>
    unique(branch.parent, variable(name), "maintenance " + name));
  const keep = unique(surface, node => ts.isBinaryExpression(node) &&
    ts.isPropertyAccessExpression(node.right) && node.right.name.text === "keepRoundTokens", "retained token floor");
  return {
    interval, spent, preserve, defer, growth, keep, balance: surface.right,
    charge: budget.filter(node => variable("charges")(node) || variable("spent")(node)),
    gates, threshold: branch.expression, reason: threshold.initializer,
  };
}

// Bind the original final-price block as a unit. Storage is transactional
// in AGY, so the budget charge is released only after a successful write.
function localPricing(method, summarize) {
  const pointers = unique(method, variable("pointers"), "local checkpoint pointers");
  const price = statementsBefore(pointers.parent, "pointers", "deterministic");
  const charge = unique(method, node => ts.isIfStatement(node) && node.expression.getText() === "budget" &&
    ts.isBlock(node.thenStatement) && node.thenStatement.statements.some(statement =>
      ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression) &&
      statement.expression.expression.getText() === "budget.charges.push"), "mid-turn charge");
  const block = unique(summarize, variable("block"), "local summary block");
  const summary = block.parent.statements;
  const start = summary.indexOf(block);
  if (start < 1 || !variable("text")(summary[start - 1]) || !ts.isReturnStatement(summary[start + 1])) {
    throw Error("Unexpected DSH local summary");
  }
  const decision = unique(summarize, variable("decision"), "local card decision");
  const refuse = unique(summarize, node => ts.isIfStatement(node) && ts.isBinaryExpression(node.expression) &&
    node.expression.left.getText() === "decision.kind" && node.expression.right.text === "refuse", "local card refusal");
  const source = unique(method, variable("source"), "checkpoint source");
  return { price, charge, source, summary: [decision, refuse, ...summary.slice(start - 1, start + 2)] };
}

// AGY writes archives through its store. The original admission check runs
// just before that write with the cost of the fully framed Gemini card.
function commitVeto(method) {
  const { statements } = method.body;
  const using = unique(method, variable("usingFallbackFollowing"), "rewrite bound");
  const raw = unique(method, variable("rawFollowing"), "rewrite plan");
  const guard = statements[statements.indexOf(raw) + 1];
  if (!guard || !ts.isIfStatement(guard) || guard.expression.getText() !== "rawFollowing" ||
      !ts.isBlock(guard.thenStatement)) throw Error("Unexpected DSH commit guard");
  const body = guard.thenStatement.statements;
  const price = unique(guard, variable("framed"), "final card price");
  const decision = body.slice(body.indexOf(price) + 1);
  if (!decision.length || !variable("saved")(decision[0])) throw Error("Unexpected DSH commit price");
  return { using, raw, quote: body.slice(0, body.indexOf(price) + 1), decision };
}

// AGY has already verified the saved official backup. Reuse the tagging
// portion of summarize(), including the upstream filename and duplicate checks.
function summaryTag(method) {
  const assigned = unique(method, node => ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    node.left.getText() === "officialTarget", "official archive target");
  const tag = ts.findAncestor(assigned, node => ts.isIfStatement(node) &&
    node.expression.getText().includes("match"));
  if (!tag) throw Error("Unexpected DSH official summary guard");
  const match = unique(tag.parent, variable("match"), "official filename");
  return [match, tag];
}

function generate(source) {
  const { declaration, method, dependencies, file } = engineSource(source);
  const methods = ["tryMidTurnCut", "finishTurn", "measureSession"].map(method);
  const checks = admissionChecks(...methods);
  const status = ["startMaintenanceStatus", "endMaintenanceStatus"].map(declaration);
  const pressure = method("avoidsGuardedPressure");
  const summary = summaries.map(method);
  const summarize = method("summarize");
  const gates = summaryGates(summarize);
  const tag = summaryTag(summarize);
  const thunder = thunderInput(summarize);
  const commit = method("commitSelectedSpan");
  const veto = commitVeto(commit);
  const pricing = localPricing(commit, summarize);
  const command = declaration("commandFromCall");
  const selector = declaration("selectNewestChunk");
  const cacheKeys = ["endpoint", "key"].map(name =>
    unique(declaration("observedCache"), variable(name), "cache route " + name));

  const exportToken = selector.modifiers?.find(node => node.kind === ts.SyntaxKind.ExportKeyword);
  if (!exportToken) throw Error("Missing DSH selector export");
  const select = source.slice(exportToken.end, selector.end).trimStart();

  const supplied = new Set([
    "freshShadowFile", "CompactionId", "createUserMessage", "toolPairingBalancedBefore",
    "toolPairingBalancedAfter", "commandFromCall", "selectNewestChunk", "observeBatch", "shadowDirectory", "windowPressure",
    ...status.map(node => node.name.text),
  ]);
  const module = dependencies([
    ...exports.map(declaration), ...preExported.map(declaration), ...methods, ...status, ...summary, command, selector, pressure, ...tag,
    gates.preSlim, gates.skipRetry,
    veto.using, veto.raw, ...veto.quote, ...veto.decision, ...thunder, ...pricing.price, pricing.charge, pricing.source, ...pricing.summary,
    // Preserve the upstream guarded HOME_DIR initialization used by diagnostics.
    unique(file, node => ts.isTryStatement(node) && node.parent === file &&
      node.tryBlock.statements.some(statement => ts.isExpressionStatement(statement) &&
        ts.isBinaryExpression(statement.expression) && statement.expression.left.getText() === "HOME_DIR"),
    "guarded home directory initializer"),
  ], supplied);
  const original = node => node.getText();

  // AGY supplies the full context window separately from maxOutputTokens.
  // Bind the DSH 0.4 RC pressure contract without loading a desktop peer.
  return `const windowPressure = true;
${module}

import {
  CompactionId, createUserMessage, toolPairingBalancedBefore, toolPairingBalancedAfter,
  freshShadowFile, bindCommandReader, bindSelector, bindCardUsage, tagAgyPointer,
} from "../host/dsh-planner.js";
export { createUserMessage, toolPairingBalancedBefore, toolPairingBalancedAfter };
const commandFromCall = bindCommandReader(${original(command)});
export const selectNewestChunk = bindSelector(process => ${select});
export { ${exports.join(", ")} };
export const { ${summaries.join(", ")} } = { ${summary.map(original).join(",\n")} };

export function officialSummaryPlan(estimatedInputTokens, windowLimit) {
  const slimmed = ${original(gates.preSlim)};
  return { preSlim: slimmed, retryEligible: !(${original(gates.skipRetry)}) };
}
export function summaryPressureBudget(engine, route, window, reserve) {
  const base = pressureFields(engine.config, route, window, reserve);
  const defaults = implicitPressureDefaults(engine, route);
  const config = effectivePressureConfig(engine, { session: {} }, defaults, base, window);
  return { ...pressureFields(config, route, window, reserve), adjusted: config !== engine.config };
}
export function buildThunderInput(messages, joined, taskLine) {
  const input = { messages };
  ${thunder.map(original).join("\n")}
  return slim;
}
export function tagOfficialSummary(officialResult, officialShadowFile) {
  const original = officialResult;
  let officialTarget = null;
  ${tag.map(original).join("\n")}
  return tagAgyPointer(original, officialResult);
}
function summarizeLocal(input, card, claimOk) {
  ${pricing.summary.map(original).join("\n")}
}
export const localCardPricer = bindCardUsage(process => function (state, session, chunk, options, localPointers, claimOk, skip) {
  const { card, cutId: compactionId } = chunk;
  ${original(pricing.source)}
  const veto = checkTurnEndCommit.call(this, state, chunk, options, () => {
    ${veto.quote.map(original).join("\n")}
    return framed;
  });
  if (veto === CUT_SKIPPED) return veto;
  const summarized = summarizeLocal({ liveCompact: { card } }, card, claimOk);
  ${pricing.price.map(original).join("\n")}
  return { checkpointMessage, framedTokens, afterCommit() { ${original(pricing.charge)} } };
});
export function checkTurnEndCommit(state, chunk, options, quote = () => chunk.framedTokens) {
  ${original(veto.using)}
  ${original(veto.raw)}
  if (rawFollowing) {
    const framed = quote();
    ${veto.decision.map(original).join("\n")}
  }
}
export function bindGuardedPressure(routePressureLimit) {
  return ({ ${original(pressure)} }).avoidsGuardedPressure;
}
export function tokenThresholdReason(measurement, settings, state, session, midTurn) {
  ${checks.gates.map(original).join("\n")}
  if (${original(checks.threshold)}) return ${original(checks.reason)};
}
export function explainMidTurn(session, tool, step, budget, settings, totalTokens, state = {}) {
  if (${original(checks.interval)}) return "mid-turn-step-interval";
  ${checks.charge.map(original).join("\n")}
  if (${original(checks.spent)}) return "rewrite-budget";
  if (${original(checks.preserve)}) return "preserve-kv";
  if (${original(checks.defer)}) return "stage-fold-cooldown";
  if (${original(checks.growth)}) return "mid-turn-awaiting-growth";
  if (!(${original(checks.keep)})) return "below-keep-round-tokens";
  if (tool.type !== "tool/result" || ${original(checks.balance)}) return "incomplete-tool-round";
  return "rewrite-budget";
}
const checkCooldown = inCooldown;
export function cacheRouteKey(provider, model, baseURL) {
  ${cacheKeys.map(original).join("\n")}
  const route = { provider, model, baseURL };
  return key(route, endpoint(route));
}
export function bindMaintenance(services, synchronous) {
  const { selectNewestChunk, observeBatch, shadowDirectory } = services;
  ${status.map(original).join("\n")}
  const inCooldown = (session, options) => checkCooldown(session, { ...options, now: services.nowMs });
  if (services.observedCacheRoutes?.size) {
    cacheObservations.set(services.session, { next: 0, routes: new Set(services.observedCacheRoutes) });
  }
  return synchronous ? { ${methods.map(synchronousMethod).join(",\n")} } : { ${methods.map(original).join(",\n")} };
}
`;
}

let cached;
export function plannerSource(source) {
  if (!cached || cached.source !== source) cached = { source, module: generate(source) };
  return cached.module;
}
