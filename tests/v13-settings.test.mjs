import assert from "node:assert/strict";
import { build } from "esbuild";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hydratePenroRuntime } from "../dist/agy-live-compact.mjs";
import { resolvePriceRates, resolvePricingCliff } from "../src/upstream/penro-rates.js";

// Bundle each entry separately with a unique trailer so every test module
// gets fresh process-wide state (the shadow circuit breaker is process-wide
// in production). This mirrors tests/import-host.mjs.
let bundleNonce = 0;
async function importBundled(entry) {
  const result = await build({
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
  assert.deepEqual(initial.values, { turnEndMinGain: 0 });
  assert.equal(initial.defaults.showStatusPill, true);
  await assert.rejects(sessionPreferences(dir, initial.revision, { showStatusPill: "false" }));
  const saved = await sessionPreferences(dir, initial.revision, { showStatusPill: false, turnEndMinGain: null });
  assert.deepEqual(saved.values, { showStatusPill: false });
  const settings = loadSettings(baseEnv(dir));
  assert.equal(settings.showStatusPill, false);
  assert.equal(settings.enabled, true);
  assert.equal(settings.turnEndMinGain, undefined);
  assert.deepEqual(settings.statelessResponsesRoutes, routes);
  await sessionPreferences(dir, saved.revision, { showStatusPill: null, turnEndMinGain: 0 });
  assert.equal(loadSettings(baseEnv(dir)).showStatusPill, true);
  assert.equal(loadSettings(baseEnv(dir)).turnEndMinGain, 0);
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
  assert.deepEqual([...ADVANCED_GROUPS.archive], ["ingressOffload", "ingressMinTokens", "stageFold", "penroPreset", "activeWorkHysteresis", "foldConservatism"]);
  assert.deepEqual([...ADVANCED_GROUPS.limits], ["chunkMin", "chunkMax", "turnEndMinGain", "keepRoundTokens", "bigGate", "cooldownMs"]);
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
