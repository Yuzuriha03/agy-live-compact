import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildHost } from "../scripts/build.mjs";
import { toolOperation } from "agy-live-compact/tool-operation";

// The pre-execution capture and offload must share DSH's execution WeakMaps.
const compiled = await buildHost({
  stdin: {
    contents: [
      'export { captureLegacyKind } from "./src/upstream/penro-ingress-kind.js";',
      'export { evaluateIngressOffload, evaluateHookIngressOffload } from "./src/economics/penro-ingress.ts";',
      'export { estimateTokens } from "./src/cutter/token-estimator.ts";',
      'export { loadSettings } from "./src/config/settings.ts";',
    ].join("\n"),
    resolveDir: path.resolve(import.meta.dirname, ".."),
  },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { captureLegacyKind, evaluateIngressOffload, evaluateHookIngressOffload, estimateTokens, loadSettings } = await import(
  "data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].contents).toString("base64"),
);

function fixture(t, evaluate = evaluateIngressOffload) {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-ingress-kind-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const settings = loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  return extra => evaluate({
    settings, toolName: "library", callId: "outer", explicitIsError: false,
    sessionState: { conversationId: "kind", totalTokensEst: 0, penroStateJson: "" },
    rawText: "a".repeat(14000), ...extra,
  });
}

const meta = ingress => ({ liveCompact: { ingress } });
const definition = { presentCall: args => ({ card: "generic", kind: args.op }) };

test("per-call toolOperation controls direct and settled nested read protection", async t => {
  const read = toolOperation({ operation: "read", mutates: false, resultKind: "content" });
  const evalHook = fixture(t, evaluateHookIngressOffload);
  const direct = fixture(t);
  assert.equal((await evalHook({ resultMeta: read })).shouldArchive, false);
  assert.equal(direct({ toolArgs: read, resultValue: read }).shouldArchive, true);
  const nested = (name, meta) => direct({ toolName: "run_code", ptcDispatches: [
    { type: "tool/ptc-dispatch-start", name, subCallId: "first" },
    { name, subCallId: "first", meta },
  ] });
  assert.equal(nested("library", read).shouldArchive, false);
  for (const op of [null, {}, { ...read.toolOperation, version: 2 },
    { ...read.toolOperation, mutates: true }, { ...read.toolOperation, resultKind: "receipt" },
    { ...read.toolOperation, operation: "search" }]) {
    const resultMeta = { ...meta("read"), toolOperation: op };
    assert.equal(direct({ toolName: "read_file", resultMeta }).shouldArchive, true);
    assert.equal(nested("read_file", resultMeta).shouldArchive, true);
  }
});

test("DSH pre/post-execute observes each presentation once and prices only the generated footer", async t => {
  const sync = fixture(t);
  const hook = fixture(t, evaluateHookIngressOffload);
  let calls = 0;
  const reader = {
    token: Symbol(),
    toolArgs: { op: "read" },
    definition: { presentCall(args) { calls++; return definition.presentCall(args); } },
  };
  const read = await hook(reader);
  assert.equal(calls, 1);
  assert.equal(read.thresholdTokens, 12000);
  assert.equal(read.shouldArchive, false);

  const quotation = '\n[shadow:ingress:outer]\n[Live Compact ingress preview: quoted — call live_compact_context {"action":"read"}]';
  const rawText = "quoted:" + quotation + "\n" + "line\n".repeat(20000) + quotation;
  const direct = sync({ rawText });
  const receipt = await hook({ rawText });
  for (const decision of [direct, receipt]) {
    assert.equal(decision.previewCard.split(quotation).length, 3);
    assert.equal(decision.previewCard.split(" — call mcp_agy-live-compact_spine_context {").length, 2);
    assert.equal(decision.rawTokens, estimateTokens(rawText));
    assert.equal(decision.previewTokens, estimateTokens(decision.previewCard));
    assert.equal(decision.savedTokens, decision.rawTokens - decision.previewTokens);
    assert.equal(decision.previewSha256, createHash("sha256").update(decision.previewCard).digest("hex"));
  }
  assert.equal(receipt.previewCard, direct.previewCard);
  assert.equal(receipt.thresholdTokens, direct.thresholdTokens);
});

test("parallel host callbacks isolate same-name tools and Shadow roots across profiles", async t => {
  const first = fixture(t, evaluateHookIngressOffload);
  const second = fixture(t, evaluateHookIngressOffload);
  const [read, write] = await Promise.all([
    first({ token: {}, definition, toolArgs: { op: "read" } }),
    second({ token: {}, definition, toolArgs: { op: "edit" } }),
  ]);
  assert.equal(read.shouldArchive, false);
  assert.equal(write.shouldArchive, true);
  assert.equal(read.readLike, true);
  assert.ok(!write.readLike);
});

test("direct read pricing uses scoped definitions and result metadata only", t => {
  const evaluate = fixture(t);
  const operation = (op, hint, toolName = "library") => evaluate({
    toolName, definition, toolArgs: { op, readOnlyHint: true }, resultMeta: meta(hint),
  }).shouldArchive;
  assert.equal(operation("read"), false);
  assert.equal(operation("read", "default"), true);
  assert.equal(operation("edit", "read"), true);
  assert.equal(operation("execute", undefined, "ops_read_files"), true);
  assert.equal(operation("other", "read"), false);
  assert.equal(evaluate({ definition: { presentCall() { throw Error("unsupported"); } }, resultMeta: meta("read") }).shouldArchive, true);
  assert.equal(evaluate({ toolArgs: { op: "read", readOnlyHint: true, ...meta("read") }, resultValue: meta("read") }).shouldArchive, true);
  const token = Symbol();
  let current = definition;
  captureLegacyKind({ get: () => current }, { name: "library", token, arguments: { op: "read" } });
  current = { presentCall: () => ({ card: "generic", kind: "edit" }) };
  assert.equal(evaluate({ token }).shouldArchive, false);
  assert.equal(evaluate({ token: Symbol() }).shouldArchive, true);
});

test("legacy ops readers use the exact direct and pure PTC read cap", t => {
  const evaluate = fixture(t);
  for (const name of ["ops_inspect_local_file", "ops_read_files", "ops_read_table", "ops_read_docx", "ops_read_pdf"]) {
    for (const extra of [{ toolName: name }, { toolName: "run_code", ptcDispatches: [{ name }] }]) {
      const cap = evaluate({ ...extra, rawText: "x".repeat(4 * (12000 - 8)) });
      assert.equal(cap.rawTokens, 12000);
      assert.equal(cap.thresholdTokens, 12000);
      assert.equal(cap.shouldArchive, false);
      assert.equal(evaluate({ ...extra, rawText: "x".repeat(4 * (12001 - 8)) }).reason, "read-hard-cap");
    }
  }
  assert.equal(evaluate({ toolName: "ops_read_future" }).shouldArchive, true);
});

test("PTC evidence is consumed once per execution and a missing or duplicate write vetoes the batch", t => {
  const evaluate = fixture(t);
  const child = (token, op, callId = "same") => evaluate({
    parent: { token }, callId, definition, toolArgs: { op }, rawText: "",
  });
  const outer = token => evaluate({
    toolName: "run_code", token, ptcDispatches: [{ name: "library", subCallId: "same" }],
  }).shouldArchive;
  const read = Symbol(), duplicate = Symbol(), missing = {};
  child(read, "read");
  child(duplicate, "edit");
  child(duplicate, "read");
  child(missing, "read");
  child(missing, "edit", "missing");
  assert.equal(outer(read), false);
  assert.equal(outer(duplicate), true);
  assert.equal(outer(missing), true);
  assert.equal(outer(read), true);
});

test("PTC hints require a bound, successful and unambiguous settled event", t => {
  const evaluate = fixture(t);
  const archive = (...ptcDispatches) => evaluate({ toolName: "run_code", ptcDispatches }).shouldArchive;
  const start = { type: "tool/ptc-dispatch-start", name: "library", subCallId: "one" };
  const end = { name: "library", subCallId: "one", meta: meta("read") };
  assert.equal(archive(start, end), false);
  assert.equal(archive(end, { name: "ops_read_docx" }), false);
  assert.equal(archive({ type: "tool/ptc-dispatch", data: { rootCallId: "outer", ...end } }), false);
  for (const rows of [
    [start, start, end], [end, end], [end, start], [{ ...start, meta: meta("read") }],
    [{ ...end, isError: true }], [{ ...end, error: "failed" }], [{ ...end, subCallId: "" }],
    [start, { ...end, name: "ops_read_pdf" }], [{ name: "ops_read_pdf", meta: meta("invalid") }],
    [end, { name: "ops_bash" }], [end, { name: "ops_read_files", meta: meta("default") }],
  ]) assert.equal(archive(...rows), true, JSON.stringify(rows));
});
