import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const { PLUGIN_ROOT: root, SPINE_SHADOW_DIR: shadow, XDG_CONFIG_HOME: config } = process.env;
const mode = process.argv[2];
const read = () => JSON.parse(fs.readFileSync(shadow + "/bridge-login.json", "utf8"));
const registrations = [
  "systemd/user/agy-live-compact-bridge.service",
  "systemd/user/default.target.wants/agy-live-compact-bridge.service",
  "environment.d/80-agy-live-compact-bridge.conf",
  "autostart/agy-live-compact-bridge.desktop",
];
const leftovers = () => [
  ...registrations.filter(f => fs.lstatSync(config + "/" + f, { throwIfNoEntry: false })),
  ...fs.readdirSync(shadow).filter(name => name.endsWith(".cjs") || name === "bridge.pid"),
];
if (mode === "off" || mode === "paused") {
  for (let i = 0; i < 100 && (read().phase !== mode || leftovers().length); i++) await delay(120);
  console.log("Cleanup", read().phase, leftovers());
  assert.equal(read().phase, mode);
  assert.deepEqual(leftovers(), []);
  process.exit(0);
}
const bundle = root + "/dist/agy-live-compact.mjs";
assert.ok(fs.readFileSync(bundle).equals(fs.readFileSync("/opt/repo/dist/agy-live-compact.mjs")));
const child = spawn(process.execPath, ["--no-warnings", bundle, "mcp"], { cwd: root, stdio: ["pipe", "pipe", "inherit"] });
const closed = once(child, "close");
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
let id = 0;
async function rpc(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id: ++id }) + "\n");
  const response = JSON.parse((await lines.next()).value);
  assert.equal(response.id, id);
  assert.ok(!response.error, JSON.stringify(response.error));
  return response.result;
}
const timer = setTimeout(() => child.kill(), 30000);
try {
  await rpc("initialize", { capabilities: { extensions: {
    "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
    "com.google.antigravity/ui": { entrypoints: ["global"] },
  } } });
  const tools = (await rpc("tools/list", {})).tools;
  assert.ok(tools.some(t => t.name === "bridge_switch"));
  const resource = await rpc("resources/read", { uri: "ui://live-compact/sessions.html" });
  const html = resource.contents[0].text;
  assert.equal(html.match(/role="switch"/g).length, 1);
  const viewId = html.match(/const viewId = "([^"]+)";/)[1];
  async function toggle(args) {
    const res = await rpc("tools/call", { name: "bridge_switch", arguments: { viewId, ...args } });
    assert.ok(res.structuredContent, JSON.stringify(res.content));
    return res.structuredContent;
  }
  let state = await toggle();
  if (mode === "enable") {
    assert.equal(state.enabled, false);
    state = await toggle({ enabled: true, revision: state.revision });
    fs.writeFileSync("activation", state.revision);
  } else {
    for (let i = 0; i < 60 && !state.enabled; i++) {
      await delay(150);
      state = await toggle();
    }
    assert.equal(state.revision, fs.readFileSync("activation", "utf8"));
  }
  console.log("Bridge", mode, state.enabled, state.messageKey);
  assert.equal(state.enabled, true);
  const journal = read();
  assert.equal(journal.linux.manager, process.env.EXPECTED_LOGIN);
  const live = await (await fetch("http://127.0.0.1:" + journal.port + "/healthz")).json();
  assert.equal(live.instance, state.revision);
  assert.equal(live.owner, "startup");
  console.log("Manager", journal.linux.manager, "bundle", live.bundleDigest);
} finally {
  child.stdin.end();
  const [code] = await closed;
  clearTimeout(timer);
  assert.equal(code, 0);
}
