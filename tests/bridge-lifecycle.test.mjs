import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const main = new URL("../dist/agy-live-compact.mjs", import.meta.url);

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function until(probe, label, ms = 12000) {
  const deadline = Date.now() + ms;
  do {
    const result = await probe();
    if (result) return result;
    await delay(70);
  } while (Date.now() < deadline);
  assert.fail(label);
}

// The login owner removes bridge.pid before exiting. Windows keeps its
// working directory locked until the process itself has finished.
async function waitForLoginExit(pid) {
  if (process.platform !== "win32") return;
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if (error.code === "ESRCH") return true;
      throw error;
    }
  }, "login owner still running after shutdown");
}

async function fixture(t, opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "AGY host "));
  const plugin = opts.directory ? path.join(base, "config", "plugins", opts.directory) : path.join(base, "plugin");
  const shadow = path.join(base, "data");
  const manifest = path.join(plugin, "plugin.json");
  const bundle = path.join(plugin, "dist", "agy-live-compact.mjs");
  const pid = path.join(shadow, "bridge.pid");
  fs.mkdirSync(shadow);
  fs.mkdirSync(path.dirname(bundle), { recursive: true });
  fs.copyFileSync(new URL("../plugin.json", import.meta.url), manifest);
  fs.copyFileSync(main, bundle);
  const probe = http.createServer();
  const port = opts.port ?? await listen(probe);
  if (probe.listening) await new Promise(resolve => probe.close(resolve));
  const env = {
    ...process.env, PLUGIN_ROOT: plugin, SPINE_SHADOW_DIR: shadow,
    SPINE_AUTO_BRIDGE: "0", SPINE_UPSTREAM_PROXY: "direct",
  };
  for (const key of ["CLOUD_CODE_URL", "GOOGLE_GEMINI_BASE_URL", "SPINE_SCOPED_BRIDGE",
    "SPINE_GATEWAY_PORT", "SPINE_CODE_ASSIST_UPSTREAM", "SPINE_UPSTREAM_BASE_URL"]) delete env[key];
  const config = {
    gatewayPort: port, autoStartBridge: false,
    codeAssistUpstream: opts.upstream ?? "http://127.0.0.1:1",
    keepRounds: 1, minTokens: 3000, chunkMin: 600, keepRoundTokens: 3000,
    stageFold: false,
  };
  fs.writeFileSync(path.join(shadow, "settings.json"), JSON.stringify(config));
  const url = "http://127.0.0.1:" + port;
  const clients = [];
  t.after(async () => {
    for (const client of clients) {
      if (client.child.exitCode === null && !client.child.signalCode) client.child.kill();
      await client.exited;
    }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  async function health() {
    if (!fs.existsSync(pid)) return;
    try {
      const owner = JSON.parse(fs.readFileSync(pid, "utf8"));
      const data = await (await fetch(url + "/healthz", { signal: AbortSignal.timeout(900) })).json();
      if (data.pid === owner.pid && data.instance === owner.instance) return data;
    } catch {}
  }
  async function start(overrides = {}) {
    const child = spawn(process.execPath, ["--no-warnings", bundle, "mcp"], {
      env: { ...env, ...overrides }, cwd: plugin, stdio: "pipe", windowsHide: true,
    });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    const exited = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    const replies = new Map();
    lines.on("line", line => {
      const json = JSON.parse(line);
      replies.set(json.id, json);
    });
    let seq = 0;
    const rpc = (method, params = {}) => {
      const id = ++seq;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return until(() => replies.get(id), "missing response to " + method);
    };
    const client = {
      child, exited, rpc,
      async close() {
        child.stdin.end();
        const [code] = await exited;
        assert.equal(code, 0);
        assert.equal(stderr, "");
      },
    };
    clients.push(client);
    const init = await rpc("initialize");
    assert.equal(init.result.serverInfo.name, "agy-live-compact");
    return client;
  }
  return { plugin, shadow, bundle, manifest, pid, env, url, start, health };
}

// Replace only the OS adapter in an isolated copy. No test can register a
// real login task or touch a real user's environment, even on Windows.
async function loginFixture(t, upstream) {
  const f = await fixture(t, { directory: "agy-live-compact", upstream });
  f.env.GEMINI_HOME = path.dirname(f.shadow);
  const task = path.join(f.shadow, "test-task");
  const route = path.join(f.shadow, "test-route");
  const source = fs.readFileSync(f.bundle, "utf8");
  const start = source.indexOf("async function windowsLogin(");
  const end = source.indexOf("// src/bridge/startup.ts", start);
  assert.ok(start >= 0 && end > start);
  const mock = `
    import testFs from "node:fs";
    import { spawn as testSpawn } from "node:child_process";
    async function windowsLogin(action, spec) {
      if (process.env.TEST_LOGIN_TRACE) testFs.appendFileSync(process.env.TEST_LOGIN_TRACE, action + "\\n");
      const task = ${JSON.stringify(task)};
      const route = ${JSON.stringify(route)};
      const local = "http://127.0.0.1:" + spec.port;
      const read = file => testFs.existsSync(file) && testFs.readFileSync(file, "utf8");
      if (action === "install" || action === "resume") {
        if (read(route) || read(task)) return "conflict";
        testFs.writeFileSync(task, spec.id);
        if (action === "resume") return "owned";
        testSpawn(spec.node, ["--no-warnings", spec.bundle, "bridge-login", spec.id, spec.dir],
          { cwd: spec.dir, stdio: "ignore", windowsHide: true, detached: true }).unref();
      } else if (action === "publish") {
        const info = JSON.parse(read(${JSON.stringify(f.pid)}));
        if (info.instance !== spec.id || info.port !== spec.port) throw Error("early publish");
        testFs.writeFileSync(route, local);
        if (process.env.TEST_FAIL_PUBLISH) throw Error("publication interrupted");
      } else if (action === "remove") {
        if (read(route) === local) testFs.unlinkSync(route);
        if (read(task) === spec.id) testFs.unlinkSync(task);
        return "absent";
      }
      return read(task) !== spec.id ? "absent" : read(route) === local ? "published" : "owned";
    }
  `;
  const app = (source.slice(0, start) + mock + source.slice(end))
    .replace("var loginPlatform = process.platform;", 'var loginPlatform = "win32";');
  assert.ok(!app.includes("AGY_LOGIN_ACTION: action"));
  fs.writeFileSync(f.bundle, app);
  return { ...f, task, route };
}

// Exercise the Linux registration files and real login supervisor. Redirect
// both the user manager and the login profile into the disposable fixture.
async function linuxFixture(t, manager) {
  const f = await fixture(t, { directory: "agy-live-compact" });
  const home = path.dirname(f.shadow);
  f.env.GEMINI_HOME = home;
  f.env.XDG_CONFIG_HOME = path.join(home, "xdg");
  f.env.XDG_RUNTIME_DIR = path.join(home, "runtime");
  const profile = path.join(home, ".profile");
  const controller = path.join(home, "systemctl");
  const systemd = manager === "systemd";
  const route = systemd ? path.join(f.env.XDG_CONFIG_HOME, "environment.d/80-agy-live-compact-bridge.conf") : profile;
  const task = path.join(f.env.XDG_CONFIG_HOME, systemd
    ? "systemd/user/agy-live-compact-bridge.service" : "autostart/agy-live-compact-bridge.desktop");
  const source = fs.readFileSync(f.bundle, "utf8");
  const redirects = source.match(/os\d*\.homedir\(\), "\.profile"/g);
  assert.equal(redirects?.length, 2);
  assert.ok(source.includes('var systemctl = "/usr/bin/systemctl"'));
  const isolated = source.replaceAll('"/usr/bin/systemctl"', JSON.stringify(controller))
    .replace(/os\d*\.homedir\(\), "\.profile"/g, () => JSON.stringify(home) + ', ".profile"');
  assert.ok(!isolated.includes("/usr/bin/systemctl"));
  fs.writeFileSync(f.bundle, isolated);
  const mock = [
    "#!/usr/bin/env node",
    "const fs = require('node:fs');",
    "const { spawn } = require('node:child_process');",
    "const path = require('node:path');",
    "const shadow = process.env.SPINE_SHADOW_DIR;",
    "const route = " + JSON.stringify(route) + ";",
    "if (!" + systemd + ") process.exit(1);",
    "if (process.argv.includes('show-environment') && fs.existsSync(route)) {",
    "  const url = fs.readFileSync(route, 'utf8').match(/http:\\/\\/127\\.0\\.0\\.1:\\d+/)[0];",
    "  console.log('CLOUD_CODE_URL=' + url);",
    "}",
    "if (process.argv.includes('start')) {",
    "  const name = fs.readdirSync(shadow).find(file => file.endsWith('.cjs'));",
    "  spawn(process.execPath, [path.join(shadow, name)], {cwd:shadow, stdio:'ignore', detached:true}).unref();",
    "}",
  ];
  fs.writeFileSync(controller, mock.join("\n"), { mode: 0o700 });
  return { ...f, route, task };
}

for (const manager of ["systemd", "xdg"]) {
  test("Linux " + manager + " owns only its login files and restores the active route on disable", {
    skip: process.platform !== "linux", timeout: 35000,
  }, async t => {
    const f = await linuxFixture(t, manager);
    const config = path.resolve(f.plugin, "../..", "config.json");
    const original = "# user settings\nexport EXAMPLE_VALUE=kept\n";
    if (manager === "xdg") fs.writeFileSync(f.route, original);
    const occupied = await f.start({ CLOUD_CODE_URL: "http://127.0.0.1:17777" });
    const blocked = await openSettings(occupied);
    const conflict = await blocked.call({ enabled: true, revision: (await blocked.read()).revision });
    assert.equal(conflict.result.structuredContent.messageKey, "bridgeConflict");
    assert.equal(fs.existsSync(f.task), false);
    await occupied.close();
    const client = await f.start();
    const panel = await openSettings(client);
    const first = await panel.read();
    assert.equal(first.enabled, false);
    const result = await panel.call({ enabled: true, revision: first.revision });
    assert.equal(result.result.structuredContent.enabled, true, JSON.stringify(result.result));
    const journal = JSON.parse(fs.readFileSync(path.join(f.shadow, "bridge-login.json"), "utf8"));
    assert.equal(journal.linux.manager, manager);
    assert.ok(fs.readFileSync(f.route, "utf8").includes("http://127.0.0.1:" + journal.port));
    const health = async () => {
      if (!fs.existsSync(f.pid)) return;
      try {
        const response = await fetch("http://127.0.0.1:" + journal.port + "/healthz", { signal: AbortSignal.timeout(900) });
        return await response.json();
      } catch {}
    };
    const owner = await until(health, "Linux listener missing");
    assert.equal(owner.owner, "startup");
    assert.equal(owner.instance, journal.id);
    assert.ok(fs.readFileSync(f.task, "utf8").includes(journal.id));
    if (manager === "systemd") assert.match(fs.readFileSync(f.task, "utf8"), /^ExecStart="\//m);
    if (manager === "xdg") {
      const check = await execute("/bin/sh", ["-c", '. "$1"; printenv CLOUD_CODE_URL', "login", f.route], {
        env: f.env,
      });
      assert.equal(check.stdout.trim(), "http://127.0.0.1:" + journal.port);
      fs.appendFileSync(f.route, "# unrelated edit\n");
    }
    await client.close();
    fs.writeFileSync(config, JSON.stringify({ plugins: { "agy-live-compact": { enabled: false } } }));
    await until(() => !fs.existsSync(f.task) && !fs.existsSync(f.pid), "Linux disable failed");
    if (manager === "xdg") assert.equal(fs.readFileSync(f.route, "utf8"), original + "# unrelated edit\n");
    else assert.equal(fs.existsSync(f.route), false);
    fs.unlinkSync(config);
    const next = await f.start();
    assert.equal((await until(health, "Linux resume failed")).instance, journal.id);
    await next.close();
    fs.unlinkSync(f.manifest);
    await until(() => !fs.existsSync(f.task) && !fs.existsSync(f.pid), "Linux uninstall failed");
    assert.equal(fs.readdirSync(f.shadow).some(name => name.endsWith(".cjs")), false);
    if (manager === "xdg") assert.equal(fs.readFileSync(f.route, "utf8"), original + "# unrelated edit\n");
    else assert.equal(fs.existsSync(f.route), false);
  });
}

// Keep launchd and its environment out of the regression suite. The fake
// manager parses the actual plist, starts its program with a clean environment
// and checks that publication follows the listener's identity receipt.
if (process.platform === "darwin") {
  test("macOS LaunchAgent survives login, preserves overrides and drains through a quick off/on", {
    timeout: 65000,
  }, async t => {
    const f = await fixture(t, { directory: "agy-live-compact" });
    const root = path.dirname(f.shadow);
    const home = path.join(root, "Mac & <测试>");
    f.env.GEMINI_HOME = root;
    f.env.TMPDIR = path.join(root, "long temp path ".repeat(7));
    fs.mkdirSync(f.env.TMPDIR);
    const task = path.join(home, "Library/LaunchAgents/com.agy.live-compact.bridge.plist");
    const route = path.join(root, "endpoint");
    const loaded = path.join(root, "loaded");
    const controller = path.join(root, "launchctl.cjs");
    const journal = path.join(f.shadow, "bridge-login.json");
    const read = file => fs.readFileSync(file, "utf8");
    const state = () => JSON.parse(read(journal));
    const source = read(f.bundle);
    const isolated = source.replaceAll('"/bin/launchctl"', () => JSON.stringify(controller))
      .replace(/home: os\d*\.homedir\(\), electron:/, () => "home: " + JSON.stringify(home) + ", electron:");
    assert.ok(isolated.includes(JSON.stringify(home)));
    assert.ok(isolated.includes(JSON.stringify(controller)));
    assert.ok(!isolated.includes("/bin/launchctl"));
    fs.writeFileSync(f.bundle, isolated);
    fs.writeFileSync(controller, [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const {execFileSync, spawn} = require('node:child_process');",
      "const {task, route, loaded, journal, pid} = " + JSON.stringify({ task, route, loaded, journal, pid: f.pid }) + ";",
      "const [action, key, value] = process.argv.slice(2);",
      "if (action === 'print') process.exit(fs.existsSync(loaded) ? 0 : 113);",
      "if (action === 'bootout') fs.rmSync(loaded, {force:true});",
      "if (action === 'getenv' && fs.existsSync(route)) process.stdout.write(fs.readFileSync(route));",
      "if (action === 'unsetenv') fs.rmSync(route, {force:true});",
      "if (action === 'setenv') {",
      "  const owner = JSON.parse(fs.readFileSync(pid));",
      "  if (owner.instance !== JSON.parse(fs.readFileSync(journal)).id || key !== 'CLOUD_CODE_URL' ||",
      "      value !== 'http://127.0.0.1:' + owner.port) process.exit(1);",
      "  fs.writeFileSync(route, value);",
      "}",
      "if (action === 'bootstrap' || action === 'kickstart') {",
      "  const plist = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert','json','-o','-',task]));",
      "  if (action === 'bootstrap' && (value !== task || key !== 'gui/' + process.getuid())) process.exit(1);",
      "  const [exe, ...args] = plist.ProgramArguments;",
      "  const env = {PATH:process.env.PATH, ...plist.EnvironmentVariables};",
      "  const child = spawn(exe, args, {cwd:'/', env, stdio:'ignore', detached:true});",
      "  fs.writeFileSync(loaded, String(child.pid));",
      "  child.unref();",
      "}",
    ].join("\n"), { mode: 0o700 });
    const config = path.join(root, "config/config.json");
    const client = await f.start();
    const panel = await openSettings(client);
    const change = async (enabled, revision) => (await panel.call({
      enabled, revision: revision ?? (await panel.read()).revision,
    })).result.structuredContent;
    assert.equal((await panel.read()).enabled, false);
    fs.writeFileSync(route, "external address");
    assert.equal((await change(true)).messageKey, "bridgeConflict");
    assert.equal(read(route), "external address");
    assert.equal(fs.existsSync(task), false);
    fs.unlinkSync(route);
    const start = await change(true);
    assert.ok(start.enabled, start.message);
    const job = state();
    assert.equal(job.macos.home, home);
    assert.equal(fs.statSync(task).mode & 0o777, 0o600);
    const url = "http://127.0.0.1:" + job.port;
    assert.equal(read(route), url);
    const owner = async () => (await fetch(url + "/healthz", { signal: AbortSignal.timeout(1500) })).json();
    assert.equal((await owner()).instance, job.id);
    const { stdout } = await execute(process.execPath, [f.bundle, "cli", "bridge", "status"], { env: f.env });
    assert.match(stdout, /macOS LaunchAgent/);
    const active = await f.start({ CLOUD_CODE_URL: url });
    const marker = path.join(f.shadow, "bridge-user-" + job.id + "-" + process.pid);
    t.after(() => fs.rmSync(marker, { force: true }));
    await until(() => fs.existsSync(marker), "missing language service marker");
    const off = await change(false);
    assert.equal(off.enabled, false);
    assert.equal(state().phase, "draining");
    assert.ok(!fs.existsSync(task) && !fs.existsSync(route));
    const peer = await openSettings(active);
    assert.equal((await peer.read()).enabled, false);
    const back = (await peer.call({ enabled: true, revision: off.revision })).result.structuredContent;
    assert.ok(back.enabled, back.message);
    assert.notEqual(start.revision, back.revision);
    assert.equal((await change(false, start.revision)).messageKey, "bridgeChanged");
    assert.equal(read(route), url);
    assert.equal((await owner()).instance, job.id);
    fs.unlinkSync(marker);
    await active.close();
    await client.close();
    fs.writeFileSync(config, JSON.stringify({ plugins: { "agy-live-compact": { enabled: false } } }));
    await until(() => state().phase === "paused" && ![task, loaded, f.pid, route].some(file => fs.existsSync(file)),
      "macOS disable leaked login state");
    fs.unlinkSync(config);
    const resumed = await f.start();
    const view = await openSettings(resumed);
    await until(() => state().phase === "on", "macOS restore failed");
    assert.equal(read(route), url);
    // Simulate a new GUI session with a fresh environment and the same plist.
    process.kill((await owner()).pid, "SIGKILL");
    fs.unlinkSync(route);
    await until(() => fs.existsSync(route) && read(route) === url, "login failed to publish the verified endpoint");
    // Wait for the owner's verification and profile lock release before
    // simulating a separate user edit of the published endpoint.
    assert.equal((await view.read()).enabled, true);
    fs.writeFileSync(route, "user changed endpoint");
    assert.equal((await view.read()).messageKey, "bridgeReverted");
    await until(() => ![loaded, f.pid, task].some(file => fs.existsSync(file)), "macOS did not release the job");
    assert.equal(read(route), "user changed endpoint");
    await resumed.close();
  });
}

async function openSettings(client) {
  const { rpc } = client;
  const capabilities = { extensions: {
    "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
    "com.google.antigravity/ui": { entrypoints: ["global"] },
  } };
  await rpc("initialize", { capabilities });
  const tools = (await rpc("tools/list")).result.tools;
  const open = tools.find(tool => tool.name === "session_panel");
  assert.equal(open.title, "Live Compact");
  assert.equal(tools.filter(tool => tool._meta?.ui?.resourceUri).length, 1);
  assert.equal((await rpc("resources/list")).result.resources.length, 1);
  assert.deepEqual(open._meta["com.google.antigravity/ui"].entrypoints.map(entry => entry.type), ["global"]);
  const toggle = tools.find(tool => tool.name === "bridge_switch");
  assert.deepEqual(toggle._meta.ui.visibility, ["app"]);
  const content = await rpc("resources/read", { uri: open._meta.ui.resourceUri });
  const html = content.result.contents[0].text;
  assert.equal(html.match(/role="switch"/g).length, 1);
  if (process.platform === "darwin") {
    const catalogs = JSON.parse(html.match(/const CATALOGS = (.+);/)[1]);
    for (const strings of Object.values(catalogs)) {
      assert.match(strings.bridgeIntro, /macOS/);
      assert.doesNotMatch(strings.bridgeIntro + strings.bridgeDenied + strings.bridgeReverted, /Windows|Linux/);
    }
  }
  if (process.platform === "linux") {
    const catalogs = JSON.parse(html.match(/const CATALOGS = (.+);/)[1]);
    for (const strings of Object.values(catalogs)) {
      assert.match(strings.bridgeIntro, /systemd/);
      assert.match(strings.bridgeIntro, /XDG/);
      assert.match(strings.bridgeRestart, /Linux/);
    }
  }
  assert.match(html, /id="advanced"/);
  assert.match(html, /id="session-list"/);
  assert.match(html, /id="freeze-toggle"/);
  const viewId = html.match(/const viewId = "([^"]+)";/)[1];
  const call = (args = {}, meta) => rpc("tools/call", {
    name: toggle.name, arguments: { viewId, ...args }, _meta: meta,
  });
  return { call, read: async () => (await call()).result.structuredContent };
}

test("Bridge settings require an App view and one explicit switch, with stale writes rejected", async t => {
  const f = await loginFixture(t);
  const client = await f.start();
  assert.deepEqual((await client.rpc("tools/list")).result.tools.map(tool => tool.name), ["context"]);
  assert.equal((await client.rpc("tools/call", { name: "bridge_switch" })).error.code, -32601);
  const { call, read } = await openSettings(client);
  const before = await read();
  assert.equal(before.enabled, false);
  const turnOn = { enabled: true, revision: before.revision };
  assert.equal((await call(turnOn, { conversationId: "not-a-view" })).error.code, -32601);
  assert.equal((await call({ ...turnOn, viewId: "unrelated" })).result.isError, true);
  assert.equal(fs.existsSync(f.task) || fs.existsSync(f.pid), false);
  const enabled = (await call(turnOn)).result.structuredContent;
  assert.equal(enabled.enabled, true, enabled.message);
  assert.equal((await call({ enabled: false, revision: before.revision })).result.structuredContent.enabled, true);
  const endpoint = fs.readFileSync(f.route, "utf8");
  const info = await (await fetch(endpoint + "/healthz")).json();
  assert.equal(info.owner, "startup");
  assert.equal(info.instance, enabled.revision);
  const snapshot = (await call({ activity: true })).result.structuredContent;
  assert.equal(snapshot.revision, enabled.revision);
  assert.deepEqual(snapshot.activity, {
    mode: info.mode,
    layers: { localCut: info.layers.localCut, ingressOffload: info.layers.ingressOffload, stageFold: info.layers.stageFold },
    received: 0, successful: 0, shortened: 0,
  });
  assert.equal((await call({ activity: true, enabled: false, revision: enabled.revision })).result.isError, true);
  fs.writeFileSync(f.route, "independent-endpoint");
  const off = (await call({ enabled: false, revision: enabled.revision })).result.structuredContent;
  assert.equal(off.enabled, false);
  assert.equal(fs.readFileSync(f.route, "utf8"), "independent-endpoint");
  await until(() => !fs.existsSync(f.task) && !fs.existsSync(f.pid), "switch left a listener");
  assert.equal((await call({ enabled: true, revision: off.revision })).result.structuredContent.enabled, false);
  assert.equal(fs.readFileSync(f.route, "utf8"), "independent-endpoint");
  await client.close();
  await waitForLoginExit(info.pid);
});

test("MCP startup leaves the sign-in task alone while the matching listener is slow", async t => {
  const f = await loginFixture(t);
  const setup = await f.start();
  const panel = await openSettings(setup);
  const result = await panel.call({ enabled: true, revision: (await panel.read()).revision });
  assert.equal(result.result.structuredContent.enabled, true);
  const endpoint = fs.readFileSync(f.route, "utf8");
  const owner = async () => (await fetch(endpoint + "/healthz")).json();
  const original = await owner();
  const trace = path.join(f.shadow, "task-calls");
  // Simulate a blocked /healthz on the installed MCP side, without changing
  // the supervisor, its recorded PID or the actual public socket.
  const slow = path.join(f.shadow, "slow-probe.mjs");
  fs.writeFileSync(slow, `
    import http from "node:http";
    import { EventEmitter } from "node:events";
    const get = http.get;
    http.get = (opts, callback) => {
      if (opts.path !== "/healthz") return get(opts, callback);
      const response = new EventEmitter();
      queueMicrotask(() => response.emit("error", Error("probe timed out")));
      return response;
    };
  `);
  for (const options of [{}, { NODE_OPTIONS: '--import="' + pathToFileURL(slow).href + '"' }]) {
    const client = await f.start({ CLOUD_CODE_URL: endpoint, TEST_LOGIN_TRACE: trace, ...options });
    await client.close();
    assert.equal(fs.existsSync(trace), false);
    assert.equal((await owner()).pid, original.pid);
  }
  fs.rmSync(path.join(f.shadow, "bridge-user-" + original.instance + "-" + process.pid), { force: true });
  await panel.call({ enabled: false, revision: result.result.structuredContent.revision });
  await setup.close();
  await until(() => !fs.existsSync(f.pid), "owned listener not released");
  await waitForLoginExit(original.pid);
});

test("a failed publish rolls back and removing the plugin without MCP retires the login owner", async t => {
  const f = await loginFixture(t);
  const first = await f.start({ TEST_FAIL_PUBLISH: "yes" });
  const view = await openSettings(first);
  const attempt = await view.call({ enabled: true, revision: (await view.read()).revision });
  assert.equal(attempt.result.structuredContent.enabled, false);
  assert.equal(fs.existsSync(f.task) || fs.existsSync(f.route), false);
  await until(() => !fs.existsSync(f.pid), "failed publish left a listener");
  await first.close();
  const second = await f.start();
  const { read, call } = await openSettings(second);
  const enabled = (await call({ enabled: true, revision: (await read()).revision })).result.structuredContent;
  assert.equal(enabled.enabled, true, enabled.message);
  await second.close();
  const endpoint = fs.readFileSync(f.route, "utf8");
  const original = await (await fetch(endpoint + "/healthz")).json();
  assert.equal(original.instance, enabled.revision);
  const result = await execute(process.execPath,
    ["--no-warnings", f.bundle, "bridge-login", enabled.revision, f.shadow],
    { cwd: f.shadow, env: f.env, timeout: 7000, windowsHide: true });
  assert.equal(result.stderr, "");
  assert.equal(fs.readFileSync(f.route, "utf8"), endpoint);
  assert.equal((await (await fetch(endpoint + "/healthz")).json()).pid, original.pid);
  fs.renameSync(f.plugin, f.plugin + ".removed");
  await until(() => ![f.route, f.task, f.pid].some(file => fs.existsSync(file)), "uninstall cleanup failed");
  await assert.rejects(fetch(endpoint + "/healthz"));
  await waitForLoginExit(original.pid);
});

test("AGY disable suspends an opted-in Bridge and re-enable restores the active service without a second switch", async t => {
  const f = await loginFixture(t);
  const config = path.resolve(f.plugin, "../..", "config.json");
  const policy = enabled => fs.writeFileSync(config, JSON.stringify({ plugins: { "agy-live-compact": { enabled } } }));
  const state = () => JSON.parse(fs.readFileSync(path.join(f.shadow, "bridge-login.json")));
  const client = await f.start();
  const panel = await openSettings(client);
  const change = await panel.call({ enabled: true, revision: (await panel.read()).revision });
  assert.equal(change.result.structuredContent.enabled, true);
  const endpoint = fs.readFileSync(f.route, "utf8");
  const identity = await (await fetch(endpoint + "/healthz")).json();
  await client.close();
  const env = { CLOUD_CODE_URL: endpoint };
  const active = await f.start(env);
  // The test process is the parent language service while MCP comes and goes.
  const marker = path.join(f.shadow, "bridge-user-" + identity.instance + "-" + process.pid);
  await until(() => fs.existsSync(marker), "MCP did not register the active client");
  t.after(() => fs.rmSync(marker, { force: true }));
  policy(false);
  await until(() => state().phase === "paused", "AGY disable did not suspend the route");
  await active.exited;
  assert.equal(fs.existsSync(f.task) || fs.existsSync(f.route), false);
  assert.equal((await (await fetch(endpoint + "/healthz")).json()).pid, identity.pid);
  policy(true);
  const resumed = await f.start(env);
  await until(() => state().phase === "on", "MCP did not resume the opted-in route");
  assert.equal(fs.readFileSync(f.route, "utf8"), endpoint);
  assert.equal(fs.readFileSync(f.task, "utf8"), identity.instance);
  assert.equal((await (await fetch(endpoint + "/healthz")).json()).pid, identity.pid);
  const settings = await openSettings(resumed);
  const off = await settings.call({ enabled: false, revision: (await settings.read()).revision });
  assert.equal(off.result.structuredContent.enabled, false);
  fs.rmSync(marker, { force: true });
  await resumed.close();
  await until(() => !fs.existsSync(f.pid), "client exit did not release the paused listener");
  await waitForLoginExit(identity.pid);
  policy(false);
  policy(true);
  const stillOff = await f.start();
  assert.equal((await (await openSettings(stillOff)).read()).enabled, false);
  assert.equal(fs.existsSync(f.task) || fs.existsSync(f.route), false);
  await stillOff.close();
});

test("a paused Bridge resumes after its owner exits but a new install cannot inherit consent", async t => {
  const f = await loginFixture(t);
  const config = path.resolve(f.plugin, "../..", "config.json");
  const disable = () => fs.writeFileSync(config, JSON.stringify({ plugins: { "agy-live-compact": { enabled: false } } }));
  const suspended = () => ![f.task, f.route, f.pid].some(file => fs.existsSync(file));
  const first = await f.start();
  const panel = await openSettings(first);
  assert.equal((await panel.call({ enabled: true, revision: (await panel.read()).revision })).result.structuredContent.enabled, true);
  await first.close();
  disable();
  await until(suspended, "idle listener not released");
  fs.unlinkSync(config);
  const next = await f.start();
  await until(() => fs.existsSync(f.route), "cold enable did not publish the route");
  assert.equal((await (await openSettings(next)).read()).enabled, true);
  await next.close();
  disable();
  await until(suspended, "second suspend left a route");
  fs.renameSync(f.plugin, f.plugin + ".old");
  fs.cpSync(f.plugin + ".old", f.plugin, { recursive: true });
  fs.unlinkSync(config);
  const fresh = await f.start();
  assert.equal((await (await openSettings(fresh)).read()).enabled, false);
  assert.equal(suspended(), true);
  await fresh.close();
});

// Exercise the packaged launcher, substituting only the installed AGY executable.
async function launchFixture(t, script) {
  const upstream = http.createServer((req, res) => res.end(req.url));
  t.after(() => upstream.close());
  const base = "http://127.0.0.1:" + await listen(upstream);
  const f = await fixture(t, { port: upstream.address().port });
  fs.writeFileSync(path.join(f.shadow, "settings.json"), JSON.stringify({ gatewayPort: upstream.address().port }));
  const source = fs.readFileSync(f.bundle, "utf8")
    .replace("const program = resolveAgyClient(client);", "const program = process.env.TEST_PROGRAM;")
    .replace("const args = endpoint ? agyClientArgs(client, argv, endpoint) : argv;",
      "const args = [process.env.TEST_CLIENT, client, ...(endpoint ? agyClientArgs(client, argv, endpoint) : argv)];");
  assert.ok(source.includes("const program = process.env.TEST_PROGRAM;"));
  assert.ok(source.includes("[process.env.TEST_CLIENT, client, ...(endpoint ? agyClientArgs(client, argv, endpoint) : argv)]"));
  fs.writeFileSync(f.bundle, source);
  const report = path.join(f.shadow, "observed.json");
  Object.assign(f.env, {
    TEST_PROGRAM: process.execPath,
    TEST_CLIENT: path.join(f.shadow, "client.mjs"), TEST_REPORT: report,
    CLOUD_CODE_URL: base + "/prior", GOOGLE_GEMINI_BASE_URL: base + "/standard",
    NO_PROXY: "internal.invalid",
  });
  if (process.versions.electron) {
    // The real client is a GUI executable. Check its environment before
    // explicitly re-entering Node mode to run the JavaScript stand-in.
    f.env.TEST_PROGRAM = path.join(f.shadow, "client");
    fs.writeFileSync(f.env.TEST_PROGRAM, [
      "#!/bin/sh",
      'test -z "$ELECTRON_RUN_AS_NODE" || exit 2',
      'ELECTRON_RUN_AS_NODE=1 exec "$TEST_HELPER" "$@"',
    ].join("\n"), { mode: 0o700 });
    f.env.TEST_HELPER = process.execPath;
  }
  fs.writeFileSync(f.env.TEST_CLIENT, `
    import fs from "node:fs";
    import { setTimeout as delay } from "node:timers/promises";
    const url = process.env.CLOUD_CODE_URL;
    const health = async () => (await fetch(url + "/healthz", { signal: AbortSignal.timeout(3500) })).json();
    const before = await health();
    const write = data => fs.writeFileSync(process.env.TEST_REPORT, JSON.stringify(data));
    ${script}
  `);
  const run = (...args) => execute(process.execPath, ["--no-warnings", f.bundle, ...args], {
    env: f.env, windowsHide: true, timeout: 20000,
  });
  const read = () => JSON.parse(fs.readFileSync(report, "utf8"));
  return { ...f, base, report, run, read };
}

test("AGY launch binds before the first request and keeps both inherited upstreams process-local", async t => {
  const f = await launchFixture(t, `
    const code = await (await fetch(url + "/v1internal:loadCodeAssist")).text();
    const api = await (await fetch(process.env.GOOGLE_GEMINI_BASE_URL + "/v1beta/models")).text();
    write({ url, code, api, before, args: process.argv.slice(2), exclude: process.env.NO_PROXY });
  `);
  const option = "--cloud_code_endpoint=";
  for (const [args, expected, prefix] of [
    [["launch", "cli", "--", "a b"], ["cli", "--no-server", "a b"], "/prior"],
    [["cli", "bridge", "run", "--", "--no-server", "a b"], ["cli", "--no-server", "a b"], "/prior"],
    [["launch", "app", "--", "--cloud-code-endpoint", f.base + "/app", "--", "--cloud_code_endpoint=literal"],
      ["app", option, "--", "--cloud_code_endpoint=literal"], "/app"],
    [["launch", "cli", "--", "acp", option + f.base + "/acp"], ["cli", "acp", option], "/acp"],
    [["launch", "ide", "--", "--new-window", "a b"], ["ide", "--new-window", "a b"], "/prior"],
  ]) {
    await f.run(...args);
    const r = f.read();
    assert.equal(r.before.owner, "client");
    assert.notEqual(r.url, f.base);
    assert.ok(Number(new URL(r.url).port) >= 49152);
    assert.equal(r.exclude, "internal.invalid," + new URL(r.url).host);
    assert.equal(r.code, prefix + "/v1internal:loadCodeAssist");
    assert.equal(r.api, "/standard/v1beta/models");
    assert.deepEqual(r.args, expected.map(v => v === option ? option + r.url : v));
    assert.equal(f.env.CLOUD_CODE_URL, f.base + "/prior");
    assert.deepEqual(fs.readdirSync(f.shadow).filter(n => n.startsWith("bridge")), []);
    await assert.rejects(fetch(r.url + "/healthz"));
    fs.unlinkSync(f.report);
  }
  await assert.rejects(f.run("launch", "app", "--", "--cloud_code_endpoint"), /Expected a Cloud Code endpoint/);
  assert.ok(!fs.existsSync(f.report));
});

test("AGY owns the entire lifecycle even with old setup, start and stop commands", async t => {
  const f = await fixture(t);
  for (const argv of [["setup", "--unattended"], ["bridge", "start"], ["bridge", "stop"]]) {
    const result = await execute(process.execPath, [f.bundle, "cli", ...argv, "--json"], {
      env: f.env, windowsHide: true,
    });
    assert.equal(JSON.parse(result.stdout).changed, false);
  }
  assert.deepEqual(fs.readdirSync(f.shadow), ["settings.json"]);
  const client = await f.start();
  const first = await until(f.health, "missing MCP listener");
  await execute(process.execPath, [f.bundle, "cli", "bridge", "stop"], { env: f.env, windowsHide: true });
  assert.equal((await f.health()).instance, first.instance);
  await client.close();
});

test("the AGY MCP takes the same client port only after the launcher dies", { timeout: 28000 }, async t => {
  const f = await launchFixture(t, `
    const scope = {};
    for (const key of ["CLOUD_CODE_URL", "GOOGLE_GEMINI_BASE_URL", "SPINE_SCOPED_BRIDGE",
      "SPINE_GATEWAY_PORT", "SPINE_CODE_ASSIST_UPSTREAM", "SPINE_UPSTREAM_BASE_URL"]) scope[key] = process.env[key];
    write({ scope, before });
    for (let i = 0; i < 180 && fs.existsSync(process.env.TEST_REPORT); i++) await delay(100);
  `);
  const launcher = spawn(process.execPath, [f.bundle, "launch", "ide"], {
    env: f.env, stdio: "ignore", windowsHide: true,
  });
  const exited = once(launcher, "exit");
  try {
    await until(() => fs.existsSync(f.report), "client never started");
    const { scope, before } = f.read();
    const host = await f.start(scope);
    const url = scope.CLOUD_CODE_URL;
    const current = async () => {
      try {
        return await (await fetch(url + "/healthz", { signal: AbortSignal.timeout(600) })).json();
      } catch {}
    };
    assert.equal((await current()).pid, launcher.pid);
    assert.ok(!fs.existsSync(f.pid));
    const begin = performance.now();
    launcher.kill("SIGKILL");
    await exited;
    const active = await until(async () => {
      const h = await current();
      return h?.pid === host.child.pid && h;
    }, "AGY MCP did not recover the dead launcher", 8500);
    t.diagnostic("AGY takeover in " + Math.round(performance.now() - begin) + " ms");
    assert.equal(active.instance, before.instance);
    assert.equal(await (await fetch(url + "/v1internal:loadCodeAssist")).text(), "/prior/v1internal:loadCodeAssist");
    fs.unlinkSync(f.report);
    await host.close();
    await assert.rejects(fetch(url + "/healthz"));
    assert.deepEqual(fs.readdirSync(f.shadow).filter(n => n.endsWith(".pid")), []);
  } finally {
    if (launcher.exitCode === null && !launcher.signalCode) launcher.kill();
    fs.rmSync(f.report, { force: true });
  }
});

test("MCP owns the listener for its entire stdio lifetime, even with old opt-out settings", async t => {
  const f = await fixture(t);
  const host = await f.start();
  const ready = await until(f.health, "listener missing");
  assert.equal(ready.pid, host.child.pid);
  assert.equal(ready.successfulGenerations, 0);
  const { stdout } = await execute(process.execPath, [f.bundle, "cli", "bridge", "status", "--json"], {
    env: f.env, windowsHide: true,
  });
  const { bridge } = JSON.parse(stdout);
  assert.equal(bridge.instance, ready.instance);
  assert.equal(bridge.workerStartedAt, JSON.parse(fs.readFileSync(f.pid, "utf8")).startedAt);
  assert.equal(bridge.receivedRequests, 0);
  assert.equal(bridge.receivedGenerations, 0);
  assert.equal((await fetch(f.url + "/__shutdown", {
    method: "POST", headers: { "x-spine-instance": ready.instance },
  })).status, 404);
  await (await fetch(f.url + "/stats")).json();
  const afterChecks = await f.health();
  assert.equal(afterChecks.instance, ready.instance);
  assert.equal(afterChecks.receivedRequests, 0);
  assert.equal((await host.rpc("tools/list")).result.tools[0].name, "context");
  await host.close();
  assert.ok(!fs.existsSync(f.pid));
  await assert.rejects(fetch(f.url + "/healthz"));
  assert.deepEqual(fs.readdirSync(f.shadow).filter(file => /launcher|startup|backup|paused|maintenance\.vbs|\.lock/.test(file)), []);
});

test("an unrelated proxy keeps its port and sees no traffic while MCP remains usable", async t => {
  const seen = [];
  const other = http.createServer((req, res) => {
    seen.push(req.url);
    res.end("other");
  });
  const f = await fixture(t, { port: await listen(other) });
  t.after(() => other.close());
  const client = await f.start();
  await delay(1800);
  assert.ok(!fs.existsSync(f.pid));
  assert.deepEqual((await client.rpc("ping")).result, {});
  assert.deepEqual(seen, []);
  assert.equal(await (await fetch(f.url)).text(), "other");
  await new Promise(resolve => other.close(resolve));
  const ready = await until(f.health, "failed to bind after release");
  assert.equal(ready.pid, client.child.pid);
  await client.close();
});

test("generation arrivals are visible before the body or upstream upload completes", async t => {
  const f = await fixture(t);
  const host = await f.start();
  await until(f.health, "listener missing");
  const req = http.request(f.url + "/v1internal:streamGenerateContent?alt=sse", { method: "POST" });
  req.on("error", () => {});
  t.after(() => req.destroy());
  req.write("{");
  await until(async () => (await f.health())?.activeRequests === 1, "request not received");
  const { stdout } = await execute(process.execPath, [f.bundle, "cli", "doctor", "--json"], {
    env: f.env, windowsHide: true,
  });
  const { bridge, checks } = JSON.parse(stdout);
  assert.equal(bridge.receivedRequests, 1);
  assert.equal(bridge.receivedGenerations, 1);
  assert.equal(bridge.generationRequests, 0);
  assert.equal(checks.find(check => check.check === "spine_bridge_generations").status, "WARN");
  req.destroy();
  await until(async () => (await f.health())?.activeRequests === 0, "aborted request not released");
  await host.close();
});

test("closing one of two hosts hands off to the other, without a separate daemon", async t => {
  const f = await fixture(t);
  const first = await f.start();
  const original = await until(f.health, "first listener missing");
  const second = await f.start();
  assert.equal((await f.health()).instance, original.instance);
  await first.close();
  const next = await until(async () => {
    const status = await f.health();
    return status?.pid === second.child.pid && status;
  }, "second host did not take ownership");
  assert.notEqual(next.instance, original.instance);
  await second.close();
  assert.equal(fs.existsSync(f.pid), false);
});

test("an in-place update is tolerated and uninstall releases a live MCP working directory", async t => {
  const f = await fixture(t);
  const client = await f.start();
  const before = await until(f.health, "not ready");
  const saved = f.manifest + ".updating";
  fs.renameSync(f.manifest, saved);
  await delay(550);
  fs.renameSync(saved, f.manifest);
  await delay(2100);
  assert.equal((await f.health()).instance, before.instance);
  fs.renameSync(f.plugin, f.plugin + ".uninstalled");
  await until(() => client.child.exitCode !== null, "host did not exit on uninstall");
  assert.equal((await client.exited)[0], 0);
  assert.equal(fs.existsSync(f.pid), false);
  await assert.rejects(fetch(f.url + "/healthz"));
});

const digest = source => createHash("sha256").update(source).digest("hex");

test("a same-version update waits for a stream, then switches the login worker on the same port", async t => {
  const end = Promise.withResolvers();
  let posts = 0;
  const upstream = http.createServer(async (req, res) => {
    if (req.method !== "POST") return res.end("still routed");
    posts++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: start\n\n");
    await end.promise;
    res.end("data: end\n\n");
  });
  const f = await loginFixture(t, "http://127.0.0.1:" + await listen(upstream));
  t.after(() => { end.resolve(); upstream.closeAllConnections(); upstream.close(); });
  const client = await f.start();
  const panel = await openSettings(client);
  const state = (await panel.call({ enabled: true, revision: (await panel.read()).revision })).result.structuredContent;
  const endpoint = fs.readFileSync(f.route, "utf8");
  const health = async () => (await fetch(endpoint + "/healthz", { headers: { connection: "close" } })).json();
  const first = await health();
  const bundle = fs.readFileSync(f.bundle, "utf8");
  const settings = fs.readFileSync(path.join(f.shadow, "settings.json"), "utf8");
  assert.equal(first.instance, state.revision);
  assert.equal(first.bundleDigest, digest(bundle));
  await client.close();
  const stream = await fetch(endpoint + "/v1internal:streamGenerateContent?alt=sse", { method: "POST", body: "{}" });
  const reader = stream.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "data: start\n\n");
  const upgrade = bundle + "\n// same plugin version, different build\n";
  fs.writeFileSync(f.bundle, upgrade);
  await delay(2400);
  assert.equal((await health()).workerStartedAt, first.workerStartedAt);
  end.resolve();
  let text = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += Buffer.from(chunk.value).toString();
  }
  assert.equal(text, "data: end\n\n");
  assert.equal(posts, 1);
  const after = await until(async () => {
    const h = await health();
    return h.bundleDigest === digest(upgrade) && h;
  }, "the login worker stayed on the old bundle", 15000);
  assert.equal(after.version, first.version);
  assert.equal(after.pid, first.pid);
  assert.equal(after.instance, first.instance);
  assert.notEqual(after.workerStartedAt, first.workerStartedAt);
  assert.equal(fs.readFileSync(f.route, "utf8"), endpoint);
  assert.equal(fs.readFileSync(path.join(f.shadow, "settings.json"), "utf8"), settings);
  assert.equal(await (await fetch(endpoint + "/v1internal:loadCodeAssist")).text(), "still routed");
  const next = await f.start();
  const view = await openSettings(next);
  await view.call({ enabled: false, revision: state.revision });
  await next.close();
  await until(() => !fs.existsSync(f.pid), "worker did not stop after upgrade");
  await waitForLoginExit(after.pid);
});

test("failed candidates never replace a healthy MCP worker; an early crash rolls back the exact previous bytes", async t => {
  const f = await fixture(t);
  const initial = fs.readFileSync(f.bundle, "utf8");
  const client = await f.start();
  const first = await until(f.health, "initial worker missing");
  const snapshot = fs.readFileSync(f.pid, "utf8");
  fs.writeFileSync(f.bundle, initial);
  await delay(1400);
  assert.equal((await f.health()).workerStartedAt, first.workerStartedAt);
  fs.writeFileSync(f.bundle, "export const incomplete = ");
  await delay(1500);
  assert.equal(fs.readFileSync(f.pid, "utf8"), snapshot);
  assert.equal((await f.health()).bundleDigest, digest(initial));

  const observed = path.join(f.shadow, "bad-health");
  const invalid = initial.replace('service: "agy-live-compact-bridge",',
    'service: (testFs.writeFileSync(' + JSON.stringify(observed) + ', "bad"), "wrong"),') +
    '\nimport testFs from "node:fs";\n';
  fs.writeFileSync(f.bundle, invalid);
  await until(() => fs.existsSync(observed), "candidate was not health checked");
  assert.equal((await f.health()).workerStartedAt, first.workerStartedAt);
  assert.equal(fs.readFileSync(f.pid, "utf8"), snapshot);

  fs.writeFileSync(f.bundle, initial);
  const marker = injectWorkerFault(f, "process.exit(17);");
  const nextHash = digest(fs.readFileSync(f.bundle));
  await until(async () => (await f.health())?.bundleDigest === nextHash, "new worker did not take over");
  fs.writeFileSync(marker, "crash");
  const rollback = await until(async () => {
    const h = await f.health();
    return h?.bundleDigest === digest(initial) && h;
  }, "the previous build was not restored");
  assert.notEqual(rollback.workerStartedAt, first.workerStartedAt);
  assert.equal(digest(fs.readFileSync(f.bundle)), nextHash);
  const repaired = initial + "\n// repaired build\n";
  fs.writeFileSync(f.bundle, repaired);
  await until(async () => (await f.health())?.bundleDigest === digest(repaired), "a subsequent update was ignored");
  assert.deepEqual((await client.rpc("ping")).result, {});
  await client.close();
  assert.equal(fs.existsSync(f.pid), false);
});

test("an installed plugin tracks disable after a partial manifest at startup", async t => {
  const f = await fixture(t, { directory: "agy-live-compact" });
  const manifest = fs.readFileSync(f.manifest);
  fs.writeFileSync(f.manifest, "{");
  const host = await f.start();
  await until(f.health, "listener missing");
  fs.writeFileSync(f.manifest, manifest);
  const config = path.resolve(f.plugin, "..", "..", "config.json");
  fs.writeFileSync(config, JSON.stringify({ plugins: { "agy-live-compact": { enabled: false } } }));
  await until(() => host.child.exitCode !== null, "late manifest was never observed");
  assert.equal((await host.exited)[0], 0);
  assert.ok(!fs.existsSync(f.pid));
});

test("AGY's plugin switch releases an installed Bridge even if stdio stays open", async t => {
  const f = await fixture(t, { directory: "agy-live-compact" });
  const config = path.resolve(f.plugin, "..", "..", "config.json");
  const host = await f.start();
  const first = await until(f.health, "listener missing");
  fs.writeFileSync(config, "{");
  await delay(700);
  assert.equal((await f.health()).instance, first.instance);
  fs.writeFileSync(config, JSON.stringify({ plugins: { other: { enabled: false } } }));
  await delay(700);
  assert.equal((await f.health()).instance, first.instance);
  const disabled = JSON.stringify({ plugins: { "agy-live-compact": { enabled: false } } });
  fs.writeFileSync(config, disabled);
  await until(() => host.child.exitCode !== null, "AGY disable did not stop the Bridge");
  assert.equal((await host.exited)[0], 0);
  assert.equal(fs.readFileSync(config, "utf8"), disabled);
  assert.ok(!fs.existsSync(f.pid));
  await assert.rejects(fetch(f.url + "/healthz"));
  fs.writeFileSync(config, JSON.stringify({ plugins: { "agy-live-compact": { enabled: true } } }));
  const next = await f.start();
  assert.notEqual((await until(f.health, "re-enable did not start Bridge")).instance, first.instance);
  await next.close();
});

test("AGY uses the installation directory to disable a Marketplace plugin", async t => {
  const directory = "-1880191";
  const f = await fixture(t, { directory });
  const config = path.resolve(f.plugin, "..", "..", "config.json");
  fs.writeFileSync(config, JSON.stringify({ plugins: { "agy-live-compact": { enabled: false } } }));
  const host = await f.start();
  await until(f.health, "installation was disabled by a different plugin");
  fs.writeFileSync(config, JSON.stringify({ plugins: { [directory]: { enabled: false } } }));
  await until(() => host.child.exitCode !== null, "directory-specific switch ignored");
  assert.equal((await host.exited)[0], 0);
  assert.ok(!fs.existsSync(f.pid));
});

test("MCP shutdown drains the accepted stream and removes only its own listener", async t => {
  const end = Promise.withResolvers();
  const upstream = http.createServer(async (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: first\n\n");
    await end.promise;
    res.end("data: final\n\n");
  });
  const f = await fixture(t, { upstream: "http://127.0.0.1:" + await listen(upstream) });
  t.after(() => { end.resolve(); upstream.closeAllConnections(); upstream.close(); });
  const host = await f.start();
  await until(f.health, "listener missing");
  const stream = await fetch(f.url + "/v1internal:streamGenerateContent?alt=sse", { method: "POST", body: "{}" });
  const reader = stream.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "data: first\n\n");
  const closed = host.close();
  await until(async () => !(await f.health()), "listener is still accepting new requests");
  assert.equal(host.child.exitCode, null);
  end.resolve();
  let rest = "";
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    rest += Buffer.from(part.value).toString();
  }
  assert.equal(rest, "data: final\n\n");
  await closed;
  assert.ok(!fs.existsSync(f.pid));
});

function injectWorkerFault(f, fault) {
  const source = fs.readFileSync(f.bundle, "utf8");
  const hook = "const pulse = setInterval(";
  assert.equal(source.split(hook).length, 2);
  const marker = path.join(f.shadow, "crash-once");
  const inject = `const faultFile = ${JSON.stringify(marker)};
    const crashTimer = setInterval(() => {
      if (testFs.existsSync(faultFile)) {
        testFs.unlinkSync(faultFile);
        ${fault}
      }
    }, 60);
    crashTimer.unref();
    `;
  fs.writeFileSync(f.bundle, source.replace(hook, inject + hook) + '\nimport testFs from "node:fs";\n');
  return marker;
}

test("idle health follows settings file replacement before any model traffic", async t => {
  const f = await fixture(t);
  const host = await f.start();
  const ready = await until(f.health, "listener missing");
  const file = path.join(f.shadow, "settings.json");
  const settings = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(ready.layers.stageFold, false);
  fs.writeFileSync(file + ".tmp", JSON.stringify({ ...settings, stageFold: true }));
  fs.renameSync(file + ".tmp", file);
  const updated = await until(async () => {
    const health = await f.health();
    return health?.layers.stageFold && health;
  }, "idle status did not follow settings");
  assert.equal(updated.receivedRequests, 0);
  assert.equal(updated.workerStartedAt, ready.workerStartedAt);
  await host.close();
});

test("a stalled planner cannot disconnect a stream, block discovery or replay an upload", { timeout: 35000 }, async t => {
  const received = [];
  const finishStream = Promise.withResolvers();
  const upstream = http.createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    received.push(body);
    if (req.url.includes("streamGenerateContent")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      await finishStream.promise;
      res.end("data: last\n\n");
    } else {
      res.end("{}");
    }
  });
  const f = await fixture(t, { upstream: "http://127.0.0.1:" + await listen(upstream) });
  t.after(() => { finishStream.resolve(); upstream.closeAllConnections(); upstream.close(); });
  const source = fs.readFileSync(f.bundle, "utf8");
  const hook = "async prepare(input) {";
  assert.equal(source.split(hook).length, 2);
  const marker = path.join(f.shadow, "blocked");
  const fault = `
    if (Buffer.from(input.body).toString() === '{"stall":true}') {
      testFs.writeFileSync(${JSON.stringify(marker)}, "once");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
  `;
  fs.writeFileSync(f.bundle, source.replace(hook, hook + fault) + '\nimport testFs from "node:fs";\n');
  const host = await f.start();
  const ready = await until(f.health, "listener missing");
  const post = (path, body, timeout = 15000) => fetch(f.url + "/v1internal:" + path, {
    method: "POST", body, signal: AbortSignal.timeout(timeout),
  });
  const stream = await post("streamGenerateContent", "{}");
  const stalled = post("generateContent", '{"stall":true}');
  await until(() => fs.existsSync(marker), "planner never reached the stall");
  assert.equal((await f.health())?.activeRequests, 2);
  assert.equal(await (await post("fetchAvailableModels", "discovery", 2000)).text(), "{}");
  assert.equal(await (await stalled).text(), "{}");
  finishStream.resolve();
  assert.equal(await stream.text(), "data: first\n\ndata: last\n\n");
  assert.deepEqual(received, ["{}", "discovery", '{"stall":true}']);
  const recovered = await post("generateContent", '{"model":"gemini-2.5-pro","contents":[]}');
  assert.ok(recovered.headers.has("x-spine-conversation"));
  await recovered.text();
  const health = await f.health();
  assert.equal(health.workerStartedAt, ready.workerStartedAt);
  assert.equal(health.instance, ready.instance);
  assert.equal(health.generationRequests, 3);
  assert.equal((await fetch(f.url + "/stats")).status, 200);
  await host.close();
});

test("a worker crash recovers inside the same MCP process", async t => {
  const f = await fixture(t);
  const marker = injectWorkerFault(f, "process.exit(17);");
  const host = await f.start();
  const ready = await until(f.health, "listener missing");
  fs.writeFileSync(marker, "once");
  const restarted = await until(async () => {
    const h = await f.health();
    return h && h.instance !== ready.instance && h;
  }, "worker failed to restart");
  assert.equal(restarted.pid, host.child.pid);
  assert.notEqual(restarted.workerStartedAt, ready.workerStartedAt);
  assert.deepEqual((await host.rpc("ping")).result, {});
  await host.close();
});

test("heartbeats cannot keep a worker alive indefinitely before it binds", { timeout: 26000 }, async t => {
  const f = await fixture(t);
  const marker = path.join(f.shadow, "startup-stalled");
  const source = fs.readFileSync(f.bundle, "utf8");
  const start = "const server = await startSpineBridge({";
  assert.equal(source.split(start).length, 2);
  const stall = `
    const marker = ${JSON.stringify(marker)};
    if (!testFs.existsSync(marker)) {
      testFs.writeFileSync(marker, "waiting");
      await new Promise(() => {});
    }
  `;
  fs.writeFileSync(f.bundle, source.replace(start, stall + start) + '\nimport testFs from "node:fs";\n');
  const host = await f.start();
  await until(() => fs.existsSync(marker), "first worker did not start");
  assert.deepEqual((await host.rpc("ping")).result, {});
  const ready = await until(f.health, "startup deadline did not replace the worker", 18000);
  assert.equal(ready.pid, host.child.pid);
  await host.close();
});

test("a frozen worker is replaced on the same reserved client port in seconds", { timeout: 25000 }, async t => {
  const f = await launchFixture(t, `
    const marker = process.env.TEST_FAULT;
    fs.writeFileSync(marker, "once");
    for (let i = 0; i < 200 && fs.existsSync(marker); i++) await delay(20);
    if (fs.existsSync(marker)) throw Error("Fault was not activated");
    const start = Date.now();
    while (Date.now() - start < 11000) {
      try {
        const h = await health();
        const result = await fetch(url + "/v1internal:loadCodeAssist");
        write({ url, before, after: h, route: await result.text(), elapsed: Date.now() - start });
        break;
      } catch { await delay(80); }
    }
  `);
  f.env.TEST_FAULT = injectWorkerFault(f, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);");
  await f.run("launch", "cli");
  const result = f.read();
  assert.equal(result.before.pid, result.after.pid);
  assert.equal(result.before.instance, result.after.instance);
  assert.equal(result.route, "/prior/v1internal:loadCodeAssist");
  t.diagnostic("Unresponsive worker recovered in " + result.elapsed + " ms");
  assert.ok(result.elapsed < 10000);
  await assert.rejects(fetch(result.url + "/healthz"));
});

test("actual forwarded bodies, completed replies and shorter uploads have separate counts", async t => {
  const bodies = [];
  const upstream = http.createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    bodies.push(body);
    res.writeHead(bodies.length === 1 ? 503 : 200, { "content-type": "application/json" });
    res.end("{}");
  });
  const f = await fixture(t, { upstream: "http://127.0.0.1:" + await listen(upstream) });
  t.after(() => upstream.close());
  const host = await f.start({ SPINE_BILLING_MODE: "metered", SPINE_MIN_TOKENS: "2000" });
  await until(f.health, "listener missing");
  const user = text => ({ role: "user", parts: [{ text }] });
  const history = ["a", "b", "c", "d"].flatMap(id => [
    { role: "model", parts: [{ functionCall: { id, name: "read_file", args: { Path: id } } }] },
    { role: "model", parts: [{ functionResponse: { id, name: "read_file", response: { output: "tool text\n".repeat(1400) } } }] },
  ]);
  const post = async contents => {
    const payload = {
      model: "gemini-2.5-pro", project: "synthetic", requestType: "agent",
      requestId: "agent/56ba4911-34be-4833-b36c-e372414e961d/2/1a8b61bb-59d3-4e1a-8b9f-f184a5f25b37/1",
      request: { contents, tools: [] },
    };
    const body = JSON.stringify(payload);
    const res = await fetch(f.url + "/v1internal:generateContent", {
      method: "POST", body, headers: { "content-type": "application/json" },
    });
    await res.text();
    return { status: res.status, shorter: bodies.at(-1).length < body.length };
  };
  const first = user("begin");
  assert.equal((await post([first])).status, 503);
  assert.equal((await post([first])).status, 200);
  const result = await post([first, ...history, { role: "model", parts: [{ text: "done" }] }, user("next")]);
  assert.equal(result.shorter, true);
  const h = await f.health();
  assert.deepEqual([h.receivedRequests, h.receivedGenerations], [3, 3]);
  assert.deepEqual([h.generationRequests, h.successfulGenerations, h.shortenedGenerations], [3, 2, 1]);
  async function activeLeases() {
    const result = await execute(process.execPath, ["--no-warnings", f.bundle, "cli", "stats", "--json"], {
      env: f.env, windowsHide: true,
    });
    return JSON.parse(result.stdout).bridgeActiveSessions;
  }
  assert.equal(await activeLeases(), 1);
  await host.close();
  assert.equal(await activeLeases(), 0);

  const next = await f.start();
  await until(f.health, "second owner missing");
  assert.equal((await post([first])).status, 200);
  assert.equal(await activeLeases(), 1);
  next.child.kill("SIGKILL");
  await next.exited;
  assert.equal(await activeLeases(), 0, "after abrupt host exit, the next store open must release the lease");
  const last = await f.start();
  assert.equal((await until(f.health, "new host did not replace stale PID")).pid, last.child.pid);
  await last.close();
  assert.ok(!fs.existsSync(f.pid));
});
