import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  applyGeminiLocalCuts,
  executeUpstreamContextTool,
  hydratePenroRuntime,
  loadSettings,
  openSpineStore,
} from "../dist/agy-live-compact.mjs";
import { resolveModelConservatism } from "../src/upstream/penro-policy.js";
import { importHost } from "./import-host.mjs";

const { computeUpstreamUsableWindow } = await importHost("../economics/penro-estimators");
const { fingerprintContent } = await importHost("../cutter/gemini-planner");
const { buildSurfaceGroups, isHostSystemEnvelopeOnly, stripVolatileUserSettingsChange } = await importHost("../economics/penro-fold");
const { CATALOGS } = await importHost("../i18n/index");
const { firstStepCommit } = await importHost("first-step");
const { build } = await import("esbuild");
const { plannerSource } = await import("../scripts/planner.mjs");
const plannerBundle = await build({
  stdin: { contents: 'export { effectiveCutSettings, orderFirstStep } from "dsh:planner";', resolveDir: process.cwd(), loader: "js" },
  bundle: true,
  format: "esm",
  platform: "node",
  external: ["@deepseek-ai/*"],
  write: false,
  plugins: [{
    name: "dsh-planner-test",
    setup(b) {
      b.onResolve({ filter: /^dsh:planner$/ }, () => ({ path: "dsh:planner", namespace: "dsh" }));
      b.onLoad({ filter: /.*/, namespace: "dsh" }, () => ({
        contents: plannerSource(fs.readFileSync(path.resolve("src/upstream/index.js"), "utf8")),
        resolveDir: path.resolve("src/upstream"),
        loader: "js",
      }));
    },
  }],
});
const { effectiveCutSettings, orderFirstStep } = await import(
  "data:text/javascript;base64," + Buffer.from(plannerBundle.outputFiles[0].text).toString("base64")
);

const user = (text) => ({ role: "user", parts: [{ text }] });
const modelText = (text) => ({ role: "model", parts: [{ text }] });
const pair = (id, output) => [
  { role: "model", parts: [{ functionCall: { id, name: "run_command", args: { CommandLine: "echo " + id } } }] },
  { role: "user", parts: [{ functionResponse: { id, name: "run_command", response: { output } } }] },
];

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-v14-"));
  const closers = [];
  t.after(() => {
    for (const close of closers) {
      try { close(); } catch {}
    }
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  });
  return { dir, track: (close) => closers.push(close) };
}

test("v1.4.0 billingMode and local preserve-kv below pressureStart", async (t) => {
  const tmp = tempDir(t);
  const dir = tmp.dir;
  const store = await openSpineStore(dir);
  tmp.track(() => store.close());
  const contents = [
    user("start task"),
    ...[1, 2, 3, 4].flatMap((n) => pair("b" + n, ("output " + n + "\n").repeat(2000))),
    modelText("done"),
    user("next"),
  ];
  const localSettings = loadSettings({
    SPINE_SHADOW_DIR: dir,
    SPINE_ENGINE: "local",
    SPINE_BILLING_MODE: "auto",
    SPINE_MIN_TOKENS: "1000",
    SPINE_KEEP_ROUNDS: "1",
    SPINE_INGRESS_OFFLOAD: "0",
    SPINE_STAGE_FOLD: "0",
  });
  const local = applyGeminiLocalCuts({ conversation_id: "v14-local", contents }, localSettings, store);
  assert.equal(local.newCuts, 0);
  assert.equal(local.skipReason, "preserve-kv");

  const flatSettings = loadSettings({
    SPINE_SHADOW_DIR: dir,
    SPINE_ENGINE: "cloud",
    SPINE_BILLING_MODE: "flat",
    SPINE_MIN_TOKENS: "1000",
    SPINE_KEEP_ROUNDS: "1",
    SPINE_INGRESS_OFFLOAD: "0",
    SPINE_STAGE_FOLD: "0",
  });
  const flat = applyGeminiLocalCuts({ conversation_id: "v14-flat", contents }, flatSettings, store);
  assert.equal(flat.newCuts, 0);
  assert.equal(flat.skipReason, "preserve-kv");

  const meteredSettings = loadSettings({
    SPINE_SHADOW_DIR: dir,
    SPINE_ENGINE: "local",
    SPINE_BILLING_MODE: "metered",
    SPINE_MIN_TOKENS: "1000",
    SPINE_KEEP_ROUNDS: "1",
    SPINE_INGRESS_OFFLOAD: "0",
    SPINE_STAGE_FOLD: "0",
  });
  const metered = applyGeminiLocalCuts({ conversation_id: "v14-metered", contents }, meteredSettings, store);
  assert.ok(metered.newCuts >= 1, "metered billingMode must allow cuts below pressureStart");
});

test("v1.4.0 penroUsableWindow cap and hostPressureLimit bound usableWindow", (t) => {
  const dir = tempDir(t).dir;
  const capped = loadSettings({
    SPINE_SHADOW_DIR: dir,
    SPINE_CONTEXT_WINDOW: "200000",
    SPINE_PENRO_USABLE_WINDOW: "50000",
  });
  const rt = hydratePenroRuntime(capped, "gemini-2.5-pro", 200000, 4096);
  assert.equal(rt.usableWindow, 50000);

  const nestedDir = tempDir(t).dir;
  fs.writeFileSync(path.join(nestedDir, "settings.json"), JSON.stringify({
    controls: { billingMode: "flat" },
    archive: { penroUsableWindow: 48000 },
  }));
  const nested = loadSettings({ SPINE_SHADOW_DIR: nestedDir });
  assert.equal(nested.billingMode, "flat");
  assert.equal(nested.penroUsableWindow, 48000);

  fs.writeFileSync(path.join(nestedDir, "settings.json"), JSON.stringify({
    billingMode: "metered",
    penroUsableWindow: 64000,
    controls: { billingMode: "flat" },
    archive: { penroUsableWindow: 48000 },
  }));
  const flatWins = loadSettings({ SPINE_SHADOW_DIR: nestedDir });
  assert.equal(flatWins.billingMode, "metered");
  assert.equal(flatWins.penroUsableWindow, 64000);

  const pressured = loadSettings({
    SPINE_SHADOW_DIR: dir,
    SPINE_CONTEXT_WINDOW: "80000",
  });
  assert.equal(computeUpstreamUsableWindow(80000, 4096, pressured), 14464);
  assert.equal(computeUpstreamUsableWindow(80000, undefined), 80000);
});

test("v1.4.0 effectiveCutSettings scales implicit minTokens and bigGate from usableWindow", () => {
  const implicit = effectiveCutSettings({ minTokens: 20000, bigGate: 650000, keepRoundTokens: 32000 }, 200000, 12000, false);
  assert.equal(implicit.minTokens, 30000);
  assert.equal(implicit.bigGate, 200000);

  const explicit = effectiveCutSettings({
    minTokens: 5000, bigGate: 400000, keepRoundTokens: 32000, minTokensExplicit: true, bigGateExplicit: true,
  }, 200000, 12000, false);
  assert.equal(explicit.minTokens, 5000);
  assert.equal(explicit.bigGate, 400000);
});

test("v1.4.0 resolveModelConservatism uses unlisted cloud cache observations", () => {
  assert.deepEqual(resolveModelConservatism("custom-cloud"), { lambda: 1, activeWorkHysteresis: 2, fidelityContract: false });
  assert.deepEqual(resolveModelConservatism("custom-cloud", "auto", "latest", undefined, { regime: "unlisted_cloud" }), {
    lambda: 2, activeWorkHysteresis: 2, fidelityContract: true,
  });
  assert.deepEqual(
    resolveModelConservatism("custom-cloud", "auto", "latest", undefined, { regime: "unlisted_cloud", uncachedObserved: true }),
    { lambda: 3, activeWorkHysteresis: 2, fidelityContract: true },
  );
});

test("v1.4.0 fold:index recovers official backup via officialIndexTarget({ summary })", async (t) => {
  const tmp = tempDir(t);
  const dir = tmp.dir;
  const store = await openSpineStore(dir);
  tmp.track(() => store.close());
  const settings = loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_MODE: "penro" });
  const conv = "official-idx-v14";
  const refId = "official:1733820344001-abcdef01";
  const rawText = "# spine-session " + conv + "\nCODEBOOK: ALPHA=42\n";
  const summaryText = "<CONTEXT_SUMMARY>Summary text.\n[shadow:" + refId + "]\n</CONTEXT_SUMMARY>";
  const { sha256Hex } = await importHost("../cutter/encoding");
  const saved = store.saveBlob({
    conversationId: conv,
    refId,
    kind: "cut",
    toolName: "native-compaction",
    rawText,
  });
  assert.ok(saved.ok, saved.reason);
  store.updateCheckpoint(conv, (state) => {
    state.officialBackups = [{ target: refId, sha256: saved.sha256, summarySha256: sha256Hex(summaryText) }];
  });
  const groups = buildSurfaceGroups([user(summaryText), user("continue")], () => "fp", () => 1);
  store.upsertSessionState({ ...store.getSessionState(conv), surfaceGroupsJson: JSON.stringify(groups) });
  const res = await executeUpstreamContextTool("read", { conversationId: conv, target: "fold:index" }, store, settings);
  assert.equal(res.isError, undefined, res.text);
  assert.match(JSON.parse(res.text).lines.map((l) => l.text).join("\n"), /Official compaction backup → official:1733820344001-abcdef01/);
});

test("v1.4.0 all 30 i18n locales include the 7 new keys", () => {
  const keys = [
    "billingMode", "billingModeHint", "billingMetered", "billingLocal", "billingFlat",
    "penroUsableWindow", "penroUsableWindowHint",
  ];
  const entries = Object.entries(CATALOGS);
  assert.equal(entries.length, 30);
  for (const [code, messages] of entries) {
    for (const key of keys) {
      assert.equal(typeof messages[key], "string", `${code} missing ${key}`);
      assert.ok(messages[key].trim().length > 0, `${code} empty ${key}`);
    }
  }
});

test("v1.4.0 orderFirstStep rechecks firstStepPrefix and the session that owns the step", () => {
  const session = {
    id: "first-step", header: { isSeeded: false }, inheritedEventCount: 0,
    surface: { nodes: [] }, requestHeader: () => undefined,
  };
  const engine = {
    liveConfig: { firstStepPrefix: false },
    sessionState: new Map([[session.id, {}]]),
    standDown: () => false,
  };
  const agent = { session, ctx: { compaction: engine } };
  const task = { role: "user", id: "task", source: { kind: "user" }, content: [{ type: "text", text: "Inspect" }] };
  const catalog = {
    role: "user", id: "skills", content: [{ type: "text", text: "Review" }],
    source: { kind: "skill-catalog", form: "catalog", entries: [{ name: "review", description: "Review code" }] },
  };
  const event = { agent, messages: [task] };
  const decision = { kind: "enter", messages: [task, catalog] };
  assert.equal(orderFirstStep(engine, event, decision, agent, session), decision);
  engine.liveConfig.firstStepPrefix = true;
  assert.deepEqual(orderFirstStep(engine, event, decision, agent, session).messages, [catalog, task]);
  assert.equal(orderFirstStep(engine, event, decision, agent, { ...session }), decision);

  const rows = [user("Inspect"), user("<SYSTEM_MESSAGE>Review code</SYSTEM_MESSAGE>")];
  assert.deepEqual(firstStepCommit(rows, session.id, false, fingerprintContent), {
    userFp: fingerprintContent(rows[0]), hostCount: 1, hostFps: [fingerprintContent(rows[1])],
  });
  assert.equal(firstStepCommit(rows, session.id, true, fingerprintContent), null);
});

test("mid-session <USER_SETTINGS_CHANGE> on contents[0] preserves conv- alias and replays committed cuts", async (t) => {
  const tmp = tempDir(t);
  const dir = tmp.dir;
  const store = await openSpineStore(dir);
  tmp.track(() => store.close());
  const settings = loadSettings({
    SPINE_SHADOW_DIR: dir,
    SPINE_MODE: "classic",
    SPINE_BILLING_MODE: "metered",
    SPINE_MIN_TOKENS: "2000",
    SPINE_CHUNK_MIN: "600",
    SPINE_KEEP_ROUNDS: "1",
    SPINE_KEEP_ROUND_TOKENS: "3000",
  });
  const basePrompt = "<USER_REQUEST>\nSync upstream release\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-29T23:07:40+08:00.\n</ADDITIONAL_METADATA>";
  const work = [1, 2, 3, 4].flatMap((n) => pair("u" + n, ("payload line " + n + " word\n").repeat(3600)));
  const firstTurn = [user(basePrompt), ...work, modelText("done"), user("next")];
  const r1 = applyGeminiLocalCuts({ model: "gemini-2.5-pro", project: "p1", contents: firstTurn }, settings, store);
  assert.ok(r1.newCuts > 0, `expected initial cut, got ${r1.skipReason}`);
  const initialKey = r1.conversationKey;
  assert.match(initialKey, /^conv-/);

  // Simulate AGY appending and then mutating <USER_SETTINGS_CHANGE> on contents[0] after model toggles.
  const mutatedPromptA = basePrompt + "\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini Neon (High).\n</USER_SETTINGS_CHANGE>";
  const mutatedPromptB = basePrompt + "\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Gemini Neon (High) to Gemini Carbon (High).\n</USER_SETTINGS_CHANGE>";
  const r2 = applyGeminiLocalCuts(
    { model: "gemini-2.5-pro", project: "p1", contents: [user(mutatedPromptA), ...work, modelText("done"), user("next")] },
    settings,
    store,
  );
  assert.equal(r2.conversationKey, initialKey);
  assert.equal(r2.replayedCuts, r1.newCuts);
  assert.equal(r2.newCuts, 0);
  // Wire payload retains the host's <USER_SETTINGS_CHANGE> intact for the model.
  assert.match(r2.payload.contents[0].parts[0].text, /<USER_SETTINGS_CHANGE>/);

  const r3 = applyGeminiLocalCuts(
    { model: "gemini-2.5-pro", project: "p1", contents: [user(mutatedPromptB), ...work, modelText("done"), user("next")] },
    settings,
    store,
  );
  assert.equal(r3.conversationKey, initialKey);
  assert.equal(r3.replayedCuts, r1.newCuts);
  assert.equal(r3.newCuts, 0);

  // Quoted <USER_SETTINGS_CHANGE> inside <USER_REQUEST> must NEVER be stripped.
  const quotedA = "<USER_REQUEST>\nExplain <USER_SETTINGS_CHANGE>A</USER_SETTINGS_CHANGE>\n</USER_REQUEST>";
  const quotedB = "<USER_REQUEST>\nExplain <USER_SETTINGS_CHANGE>B</USER_SETTINGS_CHANGE>\n</USER_REQUEST>";
  assert.equal(stripVolatileUserSettingsChange(quotedA), quotedA);
  assert.notEqual(fingerprintContent(user(quotedA)), fingerprintContent(user(quotedB)));

  // Standalone <USER_SETTINGS_CHANGE> message is treated as a host envelope only.
  assert.equal(isHostSystemEnvelopeOnly(user("<USER_SETTINGS_CHANGE>\nModel changed.\n</USER_SETTINGS_CHANGE>")), true);

  // Backward compatibility: a cut committed before normalization (whose v3 hash
  // included a raw <USER_SETTINGS_CHANGE> suffix on contents[0]) still replays.
  const preTmp = tempDir(t);
  const preUpgradeDir = preTmp.dir;
  const preStore = await openSpineStore(preUpgradeDir);
  preTmp.track(() => preStore.close());
  const preSettings = { ...settings, shadowDir: preUpgradeDir };
  const rawContents = [user(mutatedPromptA), ...work, modelText("done"), user("next")];
  const created = applyGeminiLocalCuts({ conversation_id: "pre-upgrade-conv", model: "gemini-2.5-pro", contents: rawContents }, preSettings, preStore);
  assert.ok(created.newCuts > 0);
  const [cutRow] = preStore.listCuts("pre-upgrade-conv");
  assert.ok(cutRow?.cutSpanHash?.startsWith("v3:"));
  const [v, sIdx, eIdx, cnt] = cutRow.cutSpanHash.split(":");
  const { sha256Hex } = await importHost("../cutter/encoding");
  const { canonicalJsonValue } = await importHost("mcp-binding");
  const rawFp0 = sha256Hex(JSON.stringify({ role: "user", parts: canonicalJsonValue(rawContents[0].parts) })).slice(0, 24);
  const restFps = rawContents.slice(1, Number(cnt)).map(fingerprintContent);
  const legacyRawHash = [v, sIdx, eIdx, cnt, sha256Hex([Number(sIdx), Number(eIdx), rawFp0, ...restFps].join(","))].join(":");
  assert.notEqual(legacyRawHash, cutRow.cutSpanHash);
  preStore.recordCut({ ...cutRow, cutSpanHash: legacyRawHash });
  const replayedLegacy = applyGeminiLocalCuts({ conversation_id: "pre-upgrade-conv", model: "gemini-2.5-pro", contents: rawContents }, preSettings, preStore);
  assert.equal(replayedLegacy.replayedCuts, created.newCuts);
  assert.equal(replayedLegacy.newCuts, 0);
  // A legacy prefix is promoted only after an exact raw match. Cancelling
  // and resuming with a changed settings block must retain the same cuts.
  const resume = text => applyGeminiLocalCuts({
    conversation_id: "pre-upgrade-conv", model: "gemini-2.5-pro",
    contents: [user(text), ...rawContents.slice(1)],
  }, { ...preSettings, localCut: false }, preStore);
  assert.equal(resume(mutatedPromptB).replayedCuts, created.newCuts);
  assert.equal(resume(basePrompt).replayedCuts, created.newCuts);
  assert.equal(resume(mutatedPromptB.replace("Sync upstream", "Reject upstream")).replayedCuts, 0);
});
