import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { importHost } from "./import-host.mjs";

const { BridgeApp } = await importHost("../surfaces/bridge-app");
const { layerDefaults, loadSettings } = await importHost("../config/settings");

function panel(t, config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-v14-panel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }));
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, JSON.stringify(config));
  const env = {
    SPINE_SHADOW_DIR: dir, GEMINI_HOME: path.join(dir, "profile"),
    SPINE_PENRO_USABLE_WINDOW: "48000", SPINE_BILLING_MODE: "local",
  };
  const app = new BridgeApp(loadSettings(env), { extensions: {
    "io.modelcontextprotocol/ui": {}, "com.google.antigravity/ui": { entrypoints: ["aux_pane"] },
  } });
  const uri = app.tools.find(tool => tool.name === "session_panel")._meta.ui.resourceUri;
  const html = app.resources("resources/read", uri).result.contents[0].text;
  const viewId = html.match(/const viewId = "([^"]+)";/)[1];
  const preferences = (revision, changes) => app.call("session_control", {
    viewId, action: "preferences", revision, changes,
  });
  return { html, preferences, runtime: () => loadSettings(env) };
}

test("panel distinguishes explicit automatic billing and host window from inherited overrides", async t => {
  const { preferences, runtime } = panel(t, {
    advanced: { controls: { billingMode: "flat" }, archive: { penroUsableWindow: "64000" } },
  });
  const initial = (await preferences()).structuredContent;
  assert.deepEqual(initial.values, { billingMode: "flat", penroUsableWindow: 64000 });
  for (const changes of [
    { billingMode: "subscription" }, { penroUsableWindow: "4096" },
    { billingMode: "metered", penroUsableWindow: 4095 }, { penroUsableWindow: 4096.5 },
  ]) {
    assert.equal((await preferences(initial.revision, changes)).isError, true);
  }
  const metered = (await preferences(initial.revision, { billingMode: "metered", penroUsableWindow: 4096 })).structuredContent;
  assert.equal(runtime().billingMode, "metered");
  assert.equal(runtime().penroUsableWindow, 4096);
  const automatic = (await preferences(metered.revision, { billingMode: "auto", penroUsableWindow: 0 })).structuredContent;
  assert.deepEqual(automatic.values, { billingMode: "auto", penroUsableWindow: 0 });
  assert.equal(runtime().billingMode, "auto");
  assert.equal(runtime().penroUsableWindow, 0);
  const cleared = await preferences(automatic.revision, { billingMode: null, penroUsableWindow: null });
  assert.deepEqual(cleared.structuredContent.values, {});
  assert.equal(runtime().billingMode, "local");
  assert.equal(runtime().penroUsableWindow, 48000);
});

test("panel resets explicit cut thresholds and legacy prefix controls to automatic defaults", async t => {
  const { html, preferences, runtime } = panel(t, {
    minTokens: "20000", stopCutCeiling: "650000", compactPrefix: true,
  });
  const defaults = JSON.parse(html.match(/const defaults = (.+);/)[1]);
  assert.equal(defaults.minTokens, null);
  assert.equal(defaults.bigGate, null);
  const initial = (await preferences()).structuredContent;
  assert.deepEqual(initial.values, { minTokens: 20000, bigGate: 650000, firstStepPrefix: true });
  const cleared = await preferences(initial.revision, { minTokens: null, bigGate: null, firstStepPrefix: null });
  assert.deepEqual(cleared.structuredContent.values, {});
  const settings = runtime();
  assert.equal(settings.minTokensExplicit, false);
  assert.equal(settings.bigGateExplicit, false);
  assert.equal(settings.firstStepPrefix, false);
  assert.equal(layerDefaults("classic", { SPINE_COMPACT_PREFIX: "1" }).firstStepPrefix, true);
});
