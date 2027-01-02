import assert from "node:assert/strict";
import { buildHost } from "../scripts/build.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hydratePenroRuntime } from "../dist/agy-live-compact.mjs";
import { resolveBillingRegime, resolvePriceRates, resolvePricingCliff } from "../src/upstream/penro-rates.js";

// Bundle each entry separately with a unique trailer so every test module
// gets fresh process-wide state (the shadow circuit breaker is process-wide
// in production). This mirrors tests/import-host.mjs.
let bundleNonce = 0;
async function importBundled(entry) {
  const result = await buildHost({
    entryPoints: [path.resolve(import.meta.dirname, "../src", entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  const source = result.outputFiles[0].text + "\n/* v13-settings bundle " + (++bundleNonce) + " */\n";
  return import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
}

const settings = await importBundled("config/settings.ts");
const jsonl = await importBundled("storage/jsonl-logs.ts");
const {
  loadSettings,
  resolveStandDown,
  shadowFuseDiagnosticForError,
  ensureSecureSpineDir,
  isShadowSecurityTripped,
  ADVANCED_GROUPS,
} = settings;
const { logSpineShadowFuseJsonl } = jsonl;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-v13-settings-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }));
  return dir;
}

function writeSettings(dir, value) {
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(value) + "\n", "utf8");
}

function decisionRows(dir) {
  const file = path.join(dir, "spine-decisions.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
}

function baseEnv(dir) {
  // Isolate the profile so penro-loop detection never sees the real one.
  return { SPINE_SHADOW_DIR: dir, GEMINI_HOME: path.join(dir, "profile") };
}

test("Windows Shadow delegates the administrator alias check to DSH and keeps the guest fallback", () => {
  const identity = rid => `"machine\\user","S-1-5-21-111-222-333-${rid}"\r\n`;
  assert.equal(settings.canUseIcacls(identity(500)), true);
  assert.equal(settings.canUseIcacls(identity(501)), false);
  assert.equal(settings.canUseIcacls(identity(1001)), true);
  assert.equal(settings.canUseIcacls(""), false);
});

test("v13 defaults: preset latest, hysteresis 2, frozen false, no stand-down", (t) => {
  const dir = tempDir(t);
  const s = loadSettings(baseEnv(dir));
  assert.equal(s.preset, "latest");
  assert.equal(s.activeWorkHysteresis, 2);
  assert.equal(s.frozen, false);
  assert.equal(s.standDown, false);
  assert.equal(s.enabled, true);
  assert.equal(s.showStatusPill, true);
  assert.deepEqual(s.statelessResponsesRoutes, []);
  assert.equal(s.turnEndMinGain, undefined);
});

test("v1.4 cut thresholds honor only positive safe integer overrides, including the legacy ceiling", t => {
  const dir = tempDir(t);
  const env = baseEnv(dir);
  for (const value of [null, "", " ", false, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "42junk"]) {
    writeSettings(dir, { limits: { minTokens: value, bigGate: value } });
    const defaults = loadSettings({ ...env, SPINE_MIN_TOKENS: "", SPINE_STOP_CEILING: "10x" });
    assert.equal(defaults.minTokensExplicit, false);
    assert.equal(defaults.bigGateExplicit, false);
    const inherited = loadSettings({ ...env, SPINE_MIN_TOKENS: "15000", SPINE_STOP_CEILING: "40000" });
    assert.equal(inherited.minTokensExplicit, true);
    assert.equal(inherited.minTokens, 15000);
    assert.equal(inherited.bigGateExplicit, true);
    assert.equal(inherited.stopCutCeiling, 40000);
  }
  writeSettings(dir, { minTokens: "20000", bigGate: 650000 });
  const explicit = loadSettings({ ...env, SPINE_BIG_GATE: "50000", SPINE_STOP_CEILING: "40000" });
  assert.equal(explicit.minTokensExplicit, true);
  assert.equal(explicit.bigGateExplicit, true);
  assert.equal(explicit.stopCutCeiling, 650000);
});

test("v1.4 receipts keep the issuing reserve distinct from both pressure and the Penro cap", async t => {
  const { hydratePenroRuntime: hydrate, serializePenroRuntime: serialize } = await importBundled("economics/penro-estimators.ts");
  const settings = { ...loadSettings(baseEnv(tempDir(t))), contextWindow: 200000, headroomTokens: 10000,
    thresholdRatio: 0.9, penroUsableWindow: 60000 };
  const issued = hydrate(settings, "gemini-2.5-pro", 200000, 50000);
  assert.equal(issued.usableWindow, 60000);
  const uncapped = { ...settings, penroUsableWindow: 0 };
  const receipt = hydrate(uncapped, undefined, undefined, undefined, serialize(issued));
  assert.equal(receipt.maxTokens, 50000);
  assert.equal(receipt.usableWindow, 140000);
  const next = hydrate(uncapped, issued.model, undefined, undefined, serialize(issued));
  assert.equal(next.maxTokens, 0);
  assert.equal(next.usableWindow, 180000);
  const reopened = hydrate({ ...uncapped, auto: false }, undefined, undefined, undefined, serialize(next));
  assert.equal(reopened.maxTokens, 0);
  assert.equal(reopened.usableWindow, 200000);
  const legacy = JSON.parse(serialize(issued));
  delete legacy.regime;
  delete legacy.maxTokens;
  legacy.usableWindow = 150000;
  assert.equal(hydrate(uncapped, undefined, undefined, undefined, JSON.stringify(legacy)).maxTokens, 50000);
});

test("v1.4.1 explicit pricing distinguishes paid and free models behind one proxy", async () => {
  const { hydratePenroRuntime: hydrate } = await importBundled("economics/penro-estimators.ts");
  for (const baseURL of ["http://127.0.0.1:8080", "http://192.168.1.8:8080"]) {
    const route = { baseURL, model: "gemini-2.5-pro", billingMode: "auto" };
    const paid = { ...route, cost: { input: 2, cacheRead: 0.1, output: 6 } };
    assert.equal(resolveBillingRegime(route), "local");
    assert.equal(resolveBillingRegime(paid), "known_cloud");
    assert.equal(resolveBillingRegime({ ...route, cost: { input: 0, output: 0 } }), "local");
    assert.equal(resolveBillingRegime({ ...paid, provider: "ollama" }), "local");
    // Gemini has no explicit host price card. The catalog alone must not
    // cause the first request through either proxy to be metered.
    const cfg = { codeAssistUpstream: baseURL, engineMode: "cloud", billingMode: "auto" };
    const prepared = { provider: "antigravity", codeAssist: true };
    const first = hydrate(cfg, route.model, 200000, 4096, undefined, "wire", prepared);
    assert.equal(first.regime, "local");
  }
});

test("an unknown managed route preserves cloud billing and DeepSeek V4 aliases follow the family rate", t => {
  const settings = { ...loadSettings(baseEnv(tempDir(t))), codeAssistUpstream: "", engineMode: "auto" };
  const prepare = (model, provider = "hosted") => hydratePenroRuntime(
    settings, model, 200000, 4096, undefined, "wire", { provider, codeAssist: true },
  );
  assert.equal(prepare("unlisted").regime, "unlisted_cloud");
  assert.equal(prepare("unlisted", "ollama").regime, "local");
  for (const family of ["flash", "pro"]) {
    const model = "deepseek-v4-" + family;
    const runtime = prepare("platform/" + model + "-vision-exp");
    assert.equal(runtime.regime, "known_cloud");
    assert.deepEqual(runtime.rates, resolvePriceRates(model));
  }
  const proxy = { model: "unlisted", baseURL: "http://127.0.0.1:8080" };
  assert.equal(resolveBillingRegime({ ...proxy, cost: { input: 1, output: 5 } }), "unlisted_cloud");
  assert.equal(resolveBillingRegime({ ...proxy, cost: { input: 1, cacheRead: 0.1, output: 5 } }), "known_cloud");
});

test("v1.4.1 Bridge counts only measured cache misses towards the unlisted model streak", async t => {
  const { openGenerationPlanner } = await importBundled("bridge/generation.ts");
  const { openSpineStore } = await importBundled("storage/shadow-db.ts");
  const dir = tempDir(t);
  const cfg = loadSettings({ ...baseEnv(dir), SPINE_ENGINE: "cloud", SPINE_ACTIVE_WORK_HYSTERESIS: "3.5" });
  const planner = await openGenerationPlanner(cfg, "v14-cache");
  const store = await openSpineStore(dir);
  try {
    const reqUrl = "/v1internal:generateContent";
    const receipts = [
      [{ promptTokenCount: 8000, candidatesTokenCount: 108 }, 0],
      [{ promptTokenCount: 8000, totalTokenCount: 8108 }, 0],
      [{ candidatesTokenCount: 108, totalTokenCount: 8108 }, 0],
      [{ promptTokenCount: 8000, candidatesTokenCount: 108, totalTokenCount: 8108 }, 1],
      [{ promptTokenCount: 8000, cachedContentTokenCount: 0 }, 2],
      [{ promptTokenCount: 8000, cachedContentTokenCount: 0, candidatesTokenCount: 108, totalTokenCount: 8109 }, 2],
      [{ promptTokenCount: 8000, cachedContentTokenCount: 0 }, 3],
      [{ promptTokenCount: 8000, cachedContentTokenCount: 7000 }, 4],
    ];
    let id = 0;
    for (const [usageMetadata, counted] of receipts) {
      id++;
      const body = Buffer.from(JSON.stringify({
        conversation_id: "unlisted", model: "custom-model",
        request: { contents: [{ role: "user", parts: [{ text: "hello " + id }] }] },
      }));
      const plan = await planner.prepare({ id, settings: cfg, reqUrl, body });
      assert.equal(plan.observe, true);
      planner.finish(id, { body: Buffer.from(JSON.stringify({ usageMetadata })) });
      const conversation = plan.headers["x-spine-conversation"];
      if (id === 1) {
        const first = store.updateCheckpoint(conversation, state => state.firstStep);
        assert.equal(first.cacheReadTokens, null);
        assert.equal(first.measuredPromptTokens, null);
      }
      const raw = store.getSessionState(conversation).penroStateJson;
      const saved = JSON.parse(raw);
      assert.equal(saved.regime, "unlisted_cloud");
      assert.equal(saved.observedRequests, counted, JSON.stringify(usageMetadata));
      assert.equal(saved.observedCacheRead, usageMetadata.cachedContentTokenCount ?? 0);
      assert.equal(saved.consecutiveUncachedRequests, usageMetadata.cachedContentTokenCount ? 0 : counted);
      assert.equal(saved.uncachedObserved, counted === 3);
      assert.equal(saved.latest, 8000);
    }
  } finally {
    store.close();
    await planner.close();
  }
});

test("v1.3.1 turn-end guard distinguishes absent, explicit zero and positive thresholds", t => {
  const dir = tempDir(t);
  const env = baseEnv(dir);
  const inherited = { ...env, SPINE_TURN_END_MIN_GAIN: "9000" };
  for (const value of [null, "", " ", false, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    writeSettings(dir, { turnEndMinGain: value });
    assert.equal(loadSettings(env).turnEndMinGain, undefined);
    assert.equal(loadSettings(inherited).turnEndMinGain, 9000);
  }
  writeSettings(dir, { advanced: { limits: { turnEndMinGain: 0 } } });
  assert.equal(loadSettings(inherited).turnEndMinGain, 0);
  writeSettings(dir, { turnEndMinGain: "12000", limits: { turnEndMinGain: 0 } });
  assert.equal(loadSettings(inherited).turnEndMinGain, 12000);
  writeSettings(dir, {});
  assert.equal(loadSettings({ ...env, SPINE_TURN_END_MIN_GAIN: "0" }).turnEndMinGain, 0);
});

test("v1.3.1 stateless replay requires explicit provider and model pairs", t => {
  const dir = tempDir(t);
  const route = { provider: "MyProvider", model: "exact-model" };
  writeSettings(dir, { statelessResponsesRoutes: route });
  assert.deepEqual(loadSettings(baseEnv(dir)).statelessResponsesRoutes, []);
  writeSettings(dir, { statelessResponsesRoutes: [
    null, "MyProvider", { provider: route.provider }, { model: route.model },
    { ...route, model: " " }, { ...route, provider: 1 }, { ...route, extra: true },
  ] });
  assert.deepEqual(loadSettings(baseEnv(dir)).statelessResponsesRoutes, [route]);
});

test("v1.3.1 preferences can hide the status pill and restore automatic turn-end protection", async t => {
  const { sessionPreferences } = await importBundled("config/preferences.ts");
  const dir = tempDir(t);
  const routes = [{ provider: "Provider", model: "model" }];
  writeSettings(dir, { limits: { turnEndMinGain: "0" }, statelessResponsesRoutes: routes });
  const initial = await sessionPreferences(dir);
  assert.deepEqual(initial.values, { turnEndMinGain: 0, statelessResponsesRoutes: routes });
  assert.equal(initial.defaults.showStatusPill, true);
  await assert.rejects(sessionPreferences(dir, initial.revision, { showStatusPill: "false" }));
  const saved = await sessionPreferences(dir, initial.revision, { showStatusPill: false, turnEndMinGain: null });
  assert.deepEqual(saved.values, { showStatusPill: false, statelessResponsesRoutes: routes });
  const settings = loadSettings(baseEnv(dir));
  assert.equal(settings.showStatusPill, false);
  assert.equal(settings.enabled, true);
  assert.equal(settings.turnEndMinGain, undefined);
  assert.deepEqual(settings.statelessResponsesRoutes, routes);
  await sessionPreferences(dir, saved.revision, { showStatusPill: null, turnEndMinGain: 0 });
  assert.equal(loadSettings(baseEnv(dir)).showStatusPill, true);
  assert.equal(loadSettings(baseEnv(dir)).turnEndMinGain, 0);
});

test("v1.3.2 route rows validate as a single draft and preserve exact IDs across guard changes", async t => {
  const { sessionPreferences } = await importBundled("config/preferences.ts");
  const dir = tempDir(t);
  const env = baseEnv(dir);
  const key = "statelessResponsesRoutes";
  const pair = { provider: "Bridge-A", model: "org/project/gpt-6.3" };
  const padded = { provider: " Bridge-A ", model: " org/project/gpt-6.3 " };
  writeSettings(dir, { advanced: { controls: { [key]: [] } }, custom: "keep" });
  const initial = await sessionPreferences(dir);
  assert.deepEqual(initial.values[key], []);
  for (const bad of [
    {}, "[]", [null], [{}], [{ ...pair, extra: true }], [{ ...pair, model: " " }],
    [{ ...pair, provider: false }], [{ ...pair, model: "org/*" }], [{ ...pair, provider: "B?" }], [pair, padded],
  ]) {
    await assert.rejects(sessionPreferences(dir, initial.revision, { localCut: false, [key]: bad }));
    assert.deepEqual(await sessionPreferences(dir), initial);
  }
  const lower = { ...pair, provider: "bridge-a" };
  const saved = await sessionPreferences(dir, initial.revision, {
    [key]: [padded, lower], appendOnlyReasoningGuard: "on",
  });
  assert.deepEqual(saved.values[key], [pair, lower]);
  assert.equal(loadSettings(env).appendOnlyReasoningGuard, "on");
  const auto = await sessionPreferences(dir, saved.revision, { appendOnlyReasoningGuard: "auto" });
  assert.deepEqual(loadSettings(env)[key], [pair, lower]);
  await assert.rejects(sessionPreferences(dir, saved.revision, { [key]: null }), /changed/);
  const cleared = await sessionPreferences(dir, auto.revision, { [key]: null });
  assert.equal(Object.hasOwn(cleared.values, key), false);
  assert.deepEqual(loadSettings(env)[key], []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")).custom, "keep");
});

test("v1.3.2 malformed route settings can be reset without exposing unrelated data", async t => {
  const { sessionPreferences } = await importBundled("config/preferences.ts");
  const dir = tempDir(t);
  writeSettings(dir, { statelessResponsesRoutes: [{ provider: "p", model: "m", extra: "private" }] });
  const initial = await sessionPreferences(dir);
  assert.deepEqual(initial.values, { statelessResponsesRoutes: null });
  const reset = await sessionPreferences(dir, initial.revision, { statelessResponsesRoutes: null });
  assert.deepEqual(reset.values, {});
});

test("route, prefix and cut controls round-trip through the panel and the runtime", async t => {
  const { sessionPreferences } = await importBundled("config/preferences.ts");
  const dir = tempDir(t);
  const env = baseEnv(dir);
  writeSettings(dir, {
    engine: "local", advanced: { limits: { keepRounds: 4 }, controls: { firstStepPrefix: true } },
    cooldownMs: "250", foldConservatism: "2junk", auto: false,
    modelPolicies: [{ provider: "p", model: "m", thresholdRatio: 0.5 }, null],
  });
  const previous = await sessionPreferences(dir);
  assert.equal(previous.values.engineMode, "local");
  assert.equal(previous.values.keepRounds, 4);
  assert.equal(previous.values.firstStepPrefix, true);
  assert.equal(loadSettings(env).cooldownMs, 250);
  assert.equal(loadSettings(env).foldConservatism, "auto");
  assert.equal(loadSettings(env).auto, false);
  assert.deepEqual(loadSettings(env).modelPolicies, [
    { provider: "p", model: "m", thresholdRatio: 0.5 },
  ]);
  for (const invalid of [{ keepRounds: 0 }, { minTokens: 0 }, { pointerTokens: -1 }, { engineMode: "off" },
    { appendOnlyReasoningGuard: true }, { firstStepPrefix: "on" }, { forceCurrentModel: true }, { compactionRetries: 2 },
    { summarizationProvider: "p", summarizationModel: "m" }]) {
    await assert.rejects(sessionPreferences(dir, previous.revision, invalid));
  }
  const changes = {
    engineMode: "cloud", appendOnlyReasoningGuard: "on", firstStepPrefix: false,
    minTokens: 12345, keepRounds: 2, pointerTokens: 9000,
  };
  const saved = await sessionPreferences(dir, previous.revision, changes);
  const active = loadSettings(env);
  for (const [name, value] of Object.entries(changes)) {
    assert.equal(saved.values[name], value);
    assert.equal(active[name], value);
  }
  const reset = Object.fromEntries(Object.keys(changes).map(name => [name, null]));
  await sessionPreferences(dir, saved.revision, reset);
  assert.equal(loadSettings(env).engineMode, "auto");
  assert.equal(loadSettings(env).keepRounds, 3);
  assert.equal(loadSettings(env).pointerTokens, 32000);
});

test("mode selection clears nested layer overrides and preferences reset legacy limits", async t => {
  const dir = tempDir(t);
  const env = baseEnv(dir);
  const { sessionPreferences } = await importBundled("config/preferences.ts");
  writeSettings(dir, {
    chunkMinTokens: 500, chunkMaxTokens: 8000, stopCutCeiling: 90000,
    limits: { localCut: false, keepRounds: 2 },
    advanced: { archive: { ingressOffload: true, stageFold: true, penroPreset: "paper-v1" } },
  });
  settings.saveModeSetting("classic", env);
  const active = loadSettings(env);
  assert.deepEqual([active.localCut, active.ingressOffload, active.stageFold], [true, false, false]);
  const draft = await sessionPreferences(dir);
  assert.deepEqual(draft.values, {
    chunkMin: 500, chunkMax: 8000, bigGate: 90000, keepRounds: 2, penroPreset: "paper-v1",
  });
  await sessionPreferences(dir, draft.revision, { chunkMin: null, chunkMax: null, bigGate: null });
  const reset = loadSettings({ ...env, SPINE_CHUNK_MIN: "600", SPINE_CHUNK_MAX: "10000", SPINE_BIG_GATE: "99000" });
  assert.deepEqual([reset.chunkMinTokens, reset.chunkMaxTokens, reset.stopCutCeiling], [600, 10000, 99000]);
});

test("Gemini policy uses the original DSH model key, independently of displayed savings", t => {
  const env = baseEnv(tempDir(t));
  for (const preset of ["latest", "paper-v1", "experimental"]) {
    const settings = loadSettings({ ...env, SPINE_PENRO_PRESET: preset });
    for (const model of ["gemini-2.5-pro", "gemini-3-pro", "gemini-3.1-pro-preview", "gemini-3-flash", "gemini-4-carbon-high"]) {
      const runtime = hydratePenroRuntime(settings, model);
      assert.deepEqual(runtime.rates, resolvePriceRates(model), model);
      assert.equal(runtime.policy.cfg.cliff, resolvePricingCliff(model), model);
    }
  }
});

test("v13 preset precedence: penroPreset settings key, preset alias, env fallbacks, vnext alias", (t) => {
  const dir = tempDir(t);
  writeSettings(dir, { penroPreset: "paper-v1" });
  assert.equal(loadSettings({ ...baseEnv(dir), SPINE_PENRO_PRESET: "experimental" }).preset, "paper-v1");
  writeSettings(dir, { preset: "experimental" });
  assert.equal(loadSettings(baseEnv(dir)).preset, "experimental");
  writeSettings(dir, { penroPreset: "vnext" });
  assert.equal(loadSettings(baseEnv(dir)).preset, "latest");
  writeSettings(dir, {});
  assert.equal(loadSettings({ ...baseEnv(dir), SPINE_PENRO_PRESET: "experimental", PENRO_PRESET: "paper-v1" }).preset, "experimental");
  assert.equal(loadSettings({ ...baseEnv(dir), PENRO_PRESET: "paper-v1" }).preset, "paper-v1");
  assert.equal(loadSettings({ ...baseEnv(dir), PENRO_PRESET: "bogus" }).preset, "latest");
});

test("v13 activeWorkHysteresis: positive finite only, default 2", (t) => {
  const dir = tempDir(t);
  writeSettings(dir, { activeWorkHysteresis: 1.25 });
  assert.equal(loadSettings({ ...baseEnv(dir), SPINE_ACTIVE_WORK_HYSTERESIS: "3.5" }).activeWorkHysteresis, 1.25);
  writeSettings(dir, {});
  assert.equal(loadSettings({ ...baseEnv(dir), SPINE_ACTIVE_WORK_HYSTERESIS: "3.5" }).activeWorkHysteresis, 3.5);
  for (const value of ["-1", "0", "Infinity", "NaN", "bogus"]) {
    assert.equal(loadSettings({ ...baseEnv(dir), SPINE_ACTIVE_WORK_HYSTERESIS: value }).activeWorkHysteresis, 2, value);
  }
  for (const [value, expected] of [["0", 2], ["NaN", 2], ["0.75", 0.75]]) {
    assert.equal(loadSettings({ ...baseEnv(dir), SPINE_ACTIVE_WORK_HYSTERESIS: value }).activeWorkHysteresis, expected);
  }
});

test("v13 frozen: boolean settings key / SPINE_FROZEN env, default false", (t) => {
  const dir = tempDir(t);
  writeSettings(dir, { frozen: true });
  assert.equal(loadSettings(baseEnv(dir)).frozen, true);
  writeSettings(dir, { frozen: false });
  assert.equal(loadSettings({ ...baseEnv(dir), SPINE_FROZEN: "1" }).frozen, false);
  writeSettings(dir, {});
  assert.equal(loadSettings({ ...baseEnv(dir), SPINE_FROZEN: "1" }).frozen, true);
});

test("v13 engineMode priority: explicit config beats SPINE_ENGINE beats SPINE_ENGINE_MODE", (t) => {
  const dir = tempDir(t);
  const envMode = { ...baseEnv(dir), SPINE_ENGINE_MODE: "CLOUD" };
  let s = loadSettings({ ...envMode, SPINE_CODE_ASSIST_UPSTREAM: "http://127.0.0.1:11434" });
  assert.equal(s.engine, "cloud");
  assert.equal(s.engineMode, "cloud");
  s = loadSettings({ ...envMode, SPINE_ENGINE: "local", SPINE_CODE_ASSIST_UPSTREAM: "https://example.invalid" });
  assert.equal(s.engine, "local");
  assert.equal(s.engineMode, "local");
  writeSettings(dir, { engineMode: "local" });
  s = loadSettings({ ...envMode, SPINE_CODE_ASSIST_UPSTREAM: "https://example.invalid" });
  assert.equal(s.engine, "local");
  assert.equal(s.engineMode, "local");
  writeSettings(dir, { engineMode: "auto" });
  s = loadSettings({ ...envMode, SPINE_CODE_ASSIST_UPSTREAM: "http://127.0.0.1:11434" });
  assert.equal(s.engineMode, "auto");
  assert.equal(s.engine, "local");
  writeSettings(dir, {});
  s = loadSettings({ ...baseEnv(dir), SPINE_CODE_ASSIST_UPSTREAM: "http://127.0.0.1:11434" });
  assert.equal(s.engine, "local");
  assert.equal(s.engineMode, "auto");
});

test("v13 advanced groups: nested archive/limits/summary fill absent flat keys, flat keys win", (t) => {
  const dir = tempDir(t);
  assert.deepEqual([...ADVANCED_GROUPS.archive], ["ingressOffload", "ingressMinTokens", "stageFold", "penroUsableWindow", "penroPreset", "activeWorkHysteresis", "foldConservatism"]);
  assert.deepEqual([...ADVANCED_GROUPS.controls], ["showStatusPill", "engineMode", "billingMode", "appendOnlyReasoningGuard", "statelessResponsesRoutes", "firstStepPrefix"]);
  assert.deepEqual([...ADVANCED_GROUPS.limits], ["localCut", "minTokens", "keepRounds", "pointerTokens", "chunkMin", "chunkMax", "turnEndMinGain", "keepRoundTokens", "bigGate", "cooldownMs"]);
  assert.deepEqual([...ADVANCED_GROUPS.summary], ["thresholdRatio", "headroomTokens", "retainTokens", "compactionRetries", "maxOverflowRetries", "forceCurrentModel"]);
  writeSettings(dir, {
    limits: { chunkMin: 7000, chunkMax: 9000, cooldownMs: 1234 },
    summary: { thresholdRatio: 0.5, headroomTokens: 1111, retainTokens: 2222, compactionRetries: 3, maxOverflowRetries: 4, forceCurrentModel: true },
    archive: { penroPreset: "paper-v1", activeWorkHysteresis: 2.5 },
  });
  let s = loadSettings(baseEnv(dir));
  assert.equal(s.chunkMinTokens, 7000);
  assert.equal(s.chunkMaxTokens, 9000);
  assert.equal(s.cooldownMs, 1234);
  assert.equal(s.thresholdRatio, 0.5);
  assert.equal(s.headroomTokens, 1111);
  assert.equal(s.retainTokens, 2222);
  assert.equal(s.preset, "paper-v1");
  assert.equal(s.activeWorkHysteresis, 2.5);
  assert.equal(s.compactionRetries, 3);
  assert.equal(s.maxOverflowRetries, 4);
  assert.equal(s.forceCurrentModel, true);
  writeSettings(dir, { advanced: { summary: { thresholdRatio: 0.25, headroomTokens: 3333 } }, thresholdRatio: 0.75, headroomTokens: 4444 });
  s = loadSettings(baseEnv(dir));
  assert.equal(s.thresholdRatio, 0.75);
  assert.equal(s.headroomTokens, 4444);
});

test("v13 summary validation: out-of-range thresholdRatio and negative tokens fall back", (t) => {
  const dir = tempDir(t);
  writeSettings(dir, { thresholdRatio: 2, headroomTokens: -5, retainTokens: -1, compactionRetries: -2 });
  const s = loadSettings({ ...baseEnv(dir), SPINE_THRESHOLD_RATIO: "0.4", SPINE_HEADROOM_TOKENS: "2222", SPINE_RETAIN_TOKENS: "3333" });
  assert.equal(s.thresholdRatio, 0.4);
  assert.equal(s.headroomTokens, 2222);
  assert.equal(s.retainTokens, 3333);
  assert.equal(s.compactionRetries, 0);
  assert.equal(s.maxOverflowRetries, 1);
});

test("v13 stand-down precedence: config, env, then installed penro-loop plugin", (t) => {
  const dir = tempDir(t);
  const env = baseEnv(dir);
  assert.deepEqual(resolveStandDown(undefined, env), { standDown: false, source: "none" });
  assert.deepEqual(resolveStandDown(true, env), { standDown: true, source: "config" });
  assert.deepEqual(resolveStandDown(false, { ...env, SPINE_STAND_DOWN: "1" }), { standDown: false, source: "config" });
  assert.deepEqual(resolveStandDown(undefined, { ...env, SPINE_STAND_DOWN: "1" }), { standDown: true, source: "env" });
  const pluginDir = path.join(env.GEMINI_HOME, "config", "plugins", "penro-loop");
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, "plugin.json"), JSON.stringify({ name: "penro-loop" }) + "\n", "utf8");
  assert.deepEqual(resolveStandDown(undefined, env), { standDown: true, source: "penro-loop-plugin" });
  assert.equal(loadSettings(env).standDown, true);
  assert.deepEqual(resolveStandDown(undefined, { ...env, SPINE_STAND_DOWN: "0" }), { standDown: false, source: "env" });
  const configFile = path.join(env.GEMINI_HOME, "config", "config.json");
  fs.writeFileSync(configFile, JSON.stringify({ plugins: { "penro-loop": { enabled: false } } }) + "\n", "utf8");
  assert.deepEqual(resolveStandDown(undefined, env), { standDown: false, source: "none" });
});

test("v13 shadow fuse diagnostic mapping follows upstream code/stage sanitization", () => {
  assert.deepEqual(shadowFuseDiagnosticForError(Object.assign(new Error("private"), { code: "EACCES", step: "whoami" })), { stage: "whoami", code: "EACCES" });
  assert.deepEqual(shadowFuseDiagnosticForError(Object.assign(new Error("wrapper"), { code: "ESHADOWACCESS", step: "dir", cause: Object.assign(new Error("inner"), { code: "EPERM" }) })), { stage: "dir-acl", code: "EPERM" });
  assert.deepEqual(shadowFuseDiagnosticForError(new Error("spine: Windows system root is not a drive path")), { stage: "system-root", code: "ESHADOWACCESS" });
  assert.deepEqual(shadowFuseDiagnosticForError(Object.assign(new Error("x"), { code: "ESECRET", step: "elsewhere" })), { stage: "dir-acl", code: "ESHADOWACCESS" });
});

test("v13 shadow fuse: first failure trips the circuit once and surfaces one warning when logging is impossible", (t) => {
  const dir = tempDir(t);
  const blocker = path.join(dir, "blocker");
  fs.writeFileSync(blocker, "file", "utf8");
  const target = path.join(blocker, "shadow");
  // The target's parent is a file, so neither securing nor appending the
  // diagnostic can succeed. Upstream falls back to one process warning;
  // later calls stay silent because the fuse is already tripped.
  const warnings = [];
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = (warning) => { warnings.push(String(warning)); };
  try {
    assert.equal(ensureSecureSpineDir(target), false);
    assert.equal(isShadowSecurityTripped(), true);
    assert.equal(ensureSecureSpineDir(target), false);
  } finally {
    process.emitWarning = originalEmitWarning;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^spine: shadow-fuse \(dir-acl, ESHADOWACCESS\) could not be logged$/);
  assert.ok(!warnings[0].includes("blocker"));
  assert.deepEqual(decisionRows(target), []);
});

test("v13 shadow fuse logger writes the upstream decision-row shape and sanitizes inputs", (t) => {
  const dir = tempDir(t);
  assert.equal(logSpineShadowFuseJsonl(dir, { stage: "whoami", code: "EACCES" }), true);
  assert.equal(logSpineShadowFuseJsonl(dir, { stage: "bogus", code: "ESECRET" }), true);
  const rows = decisionRows(dir).filter(row => row.phase === "shadow-fuse");
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(({ v, ts, ...row }) => row), [
    { phase: "shadow-fuse", stage: "whoami", code: "EACCES" },
    { phase: "shadow-fuse", stage: "dir-acl", code: "ESHADOWACCESS" },
  ]);
});
