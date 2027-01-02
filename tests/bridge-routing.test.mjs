import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import tls from "node:tls";
import { buildHost } from "../scripts/build.mjs";
import { openSpineStore, startSpineBridge } from "../dist/agy-live-compact.mjs";

const sources = await buildHost({
  stdin: {
    contents: [
      'export * from "./src/bridge/proxy.ts";',
      'export * from "./src/bridge/macos-proxy.ts";',
      'export * from "./src/bridge/ide-settings.ts";',
      'export * from "./src/bridge/tunnel.ts";',
    ].join("\n"),
    resolveDir: process.cwd(),
  },
  bundle: true, write: false, platform: "node", format: "esm",
});
const api = await import("data:text/javascript;base64," + Buffer.from(sources.outputFiles[0].contents).toString("base64"));

async function listen(t, server) {
  const sockets = new Set();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return server.address().port;
}

async function fixture(t, config) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spine-route-"));
  const original = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(https?|all|no)_proxy$|^SPINE_UPSTREAM_PROXY$/i.test(key)) delete process.env[key];
  }
  process.env.SPINE_SHADOW_DIR = home;
  const settings = path.join(home, "settings.json");
  const change = next => fs.writeFileSync(settings, JSON.stringify({ ...config, ...next }));
  change({});
  let bridge;
  t.after(async () => {
    await bridge?.closeAll();
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  bridge = await startSpineBridge({ port: 0 });
  const base = "http://127.0.0.1:" + bridge.address().port;
  const post = () => fetch(base + "/v1internal:loadCodeAssist?alt=json", {
    method: "POST",
    body: "synthetic",
    headers: { "proxy-authorization": "never-forward-inbound", "x-catalog": "example" },
    signal: AbortSignal.timeout(8000),
  });
  return { home, change, settings, post, base };
}

test("Bridge attributes cache counters to the nested provider and closes failed cut samples before retry", async t => {
  const usage = {
    promptTokenCount: 1000, cacheReadTokens: 600, cacheWriteTokens: 200,
    candidatesTokenCount: 10, totalTokenCount: 1010,
  };
  const data = "data: " + JSON.stringify({ response: { usageMetadata: usage } }) + "\n\n";
  let reply;
  const port = await listen(t, http.createServer((req, res) => {
    req.resume();
    if (reply.hold) {
      reply.hold(res);
      return;
    }
    res.writeHead(reply.status, { "content-type": "text/event-stream" });
    res.end(reply.body);
  }));
  const { home, base } = await fixture(t, { codeAssistUpstream: "http://127.0.0.1:" + port, stageFold: false });
  process.env.SPINE_OBSERVE_CUTS = "1";
  const store = await openSpineStore(home);
  const send = async (body, status = 200, hold) => {
    reply = { body, status, hold };
    const result = await fetch(base + "/v1internal:streamGenerateContent", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        session_id: "nested-meter-test",
        request: { provider: "custom", model: "gemini-2.5-pro", contents: [{ role: "user", parts: [{ text: "hello" }] }] },
      }),
    });
    assert.equal(result.status, status);
    assert.equal(await result.text(), body);
    const key = result.headers.get("x-spine-conversation");
    assert.ok(key);
    return store.getSessionState(key);
  };
  try {
    for (const [body, status] of [
      [data, 429],
      [data + 'data: {"interrupted":true}\n\n', 200],
      [data + 'event: error\ndata: {"code":500}\n\n', 200],
      ['data: {"response":{}}\n\n', 200],
    ]) {
      const session = await send(data);
      const state = JSON.parse(session.penroStateJson);
      assert.deepEqual(state.cutUsage.lastCutUsage, {
        provider: "custom", model: "gemini-2.5-pro", tokens: { input: 200, read: 600, write: 200, output: 10 },
      });
      state.cutUsage.pendingCutUsage = {
        root: home, generation: state.wireFingerprint,
        batch: { v: 1, trigger: "turn-end", cuts: 1, saved: 40, rewrite: 10 },
      };
      session.penroStateJson = JSON.stringify(state);
      store.upsertSessionState(session);
      const failed = JSON.parse((await send(body, status)).penroStateJson);
      assert.equal(failed.cutUsage?.pendingCutUsage, undefined);
      assert.equal(failed.cutUsage?.lastCutUsage, undefined);
      assert.equal(failed.state.promptTokens, state.state.promptTokens);
    }
    const retry = JSON.parse((await send(data)).penroStateJson);
    assert.equal(retry.state.cacheReads, 3000);
    assert.equal(retry.state.promptTokens, 5000);
    const prompt = { promptTokenCount: 1100, cachedContentTokenCount: 0 };
    const missing = JSON.parse((await send(JSON.stringify({ usageMetadata: prompt }))).penroStateJson);
    assert.equal(missing.latest, 1100);
    assert.equal(missing.cutUsage.lastCutUsage, undefined);
    const zero = JSON.parse((await send(JSON.stringify({
      usageMetadata: { ...prompt, candidatesTokenCount: 0 },
    }))).penroStateJson);
    assert.deepEqual(zero.cutUsage.lastCutUsage.tokens, { input: 1100, read: 0, write: 0, output: 0 });
    assert.equal(zero.state.cacheReads, 3000);
    assert.equal(zero.state.promptTokens, 7200);

    // An older response with the same wire fingerprint must not replace a retry's anchor.
    const held = Promise.withResolvers();
    const older = send(data, 200, held.resolve);
    const upstream = await Promise.race([held.promise, older]);
    try {
      await send(JSON.stringify({ usageMetadata: { ...prompt, promptTokenCount: 1300, candidatesTokenCount: 0 } }));
    } finally {
      upstream.end(data);
    }
    assert.equal(JSON.parse((await older).penroStateJson).latest, 1300);
  } finally {
    store.close();
  }
});

test("bypass rules match boundaries, ports, subnets and Windows manual proxy destinations", () => {
  const target = new URL("https://a.example.test/v1");
  for (const pattern of ["example.test", ".example.test", "*.example.test:443", "a.example.test", "*"]) {
    assert.equal(api.bypassesProxy(target, pattern), true, pattern);
  }
  for (const pattern of ["example.test:80", "ample.test", "a.example", "<local>"]) {
    assert.equal(api.bypassesProxy(target, pattern), false, pattern);
  }
  assert.ok(api.bypassesProxy(new URL("http://intranet"), "<local>", true));
  assert.ok(api.bypassesProxy(new URL("http://10.10.1.7"), "10.10.0.0/16"));
  assert.ok(api.bypassesProxy(new URL("http://[2001:db8::1]"), "[2001:db8::1]:80"));
  const config = { enabled: true, server: "http=localhost:8123;https=127.0.0.1:8124" };
  assert.equal(api.selectWindowsProxy(config, target).proxy.origin, "http://127.0.0.1:8124");
  assert.equal(api.selectWindowsProxy({ ...config, bypass: "*.example.test;<local>" }, target).source, "bypass");
  assert.equal(api.selectWindowsProxy({ enabled: false }, target).source, "direct");
  assert.throws(() => api.selectWindowsProxy({ ...config, pac: true }, target));
  assert.throws(() => api.parseProxy("socks4://localhost:1090"));
});

test("IDE JSONC editing preserves comments, nested keys and proxy URLs", () => {
  const source = '\uFEFF{\r\n// personal settings\r\n"http.proxy":"http://localhost:7890",\r\n' +
    '"nested":{"jetski.cloudCodeUrl":"nested"}, /* keep */ "jetski.cloudCodeUrl":"https://example.test/old",\r\n}';
  const parsed = api.parseIdeSettings(source);
  const next = parsed.changeEndpoint("http://127.0.0.1:18900");
  assert.equal(next, source.replace("https://example.test/old", "http://127.0.0.1:18900"));
  assert.equal(api.parseIdeSettings(next).changeEndpoint(parsed.endpoint), source);
  const removed = api.parseIdeSettings(parsed.changeEndpoint(null));
  assert.equal(removed.endpoint, undefined);
  assert.equal(removed.settings.nested["jetski.cloudCodeUrl"], "nested");
  assert.equal(removed.settings["http.proxy"], "http://localhost:7890");
  assert.equal(api.parseIdeSettings(removed.changeEndpoint("http://localhost:1234")).endpoint, "http://localhost:1234");
});

function systemRoute(t) {
  const original = { ...process.env };
  for (const key of Object.keys(original)) {
    if (/^(https?|no|all)_proxy$/i.test(key)) delete process.env[key];
  }
  const readers = [];
  const resolver = new api.ProxyResolver(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null,
      kill() { this.killed = true; },
    });
    readers.push(child);
    return child;
  });
  t.after(() => {
    resolver.close();
    delete process.env.HTTPS_PROXY;
    delete process.env.NO_PROXY;
    Object.assign(process.env, original);
  });
  const settings = {
    upstreamProxy: "auto", noProxy: "local.invalid", proxyRefreshIntervalMs: 2000,
    codeAssistUpstream: "https://inventory.invalid", geminiApiUpstream: "https://models.invalid",
  };
  const select = (host = "inventory.invalid") => resolver.select(new URL("https://" + host), settings, 18765);
  const publish = value => readers.at(-1).stdout.write(JSON.stringify(value) + "\n");
  return { resolver, readers, settings, select, publish };
}

test("macOS auto shares scutil reads and respects protocol, exceptions, refresh and proxy precedence", async t => {
  const { settings } = systemRoute(t);
  let reads = 0;
  let config = [
    "<dictionary> {",
    "  ExceptionsList : <array> {",
    "    0 : *.example.test",
    "    1 : 10.0.0.0/8",
    "  }",
    "  ExcludeSimpleHostnames : 1",
    "  HTTPEnable : 1", "  HTTPPort : 8123", "  HTTPProxy : 127.0.0.1",
    "  HTTPSEnable : 1", "  HTTPSPort : 8124", "  HTTPSProxy : ::1",
    "  SOCKSEnable : 1", "  SOCKSPort : 1080", "  SOCKSProxy : proxy.test",
    "  __SCOPED__ : <dictionary> {",
    "    en0 : <dictionary> {", "      HTTPSPort : 9876", "    }", "  }", "}",
  ].join("\n");
  const reader = new api.MacProxyReader(async () => { reads++; return config; });
  const resolver = new api.ProxyResolver(null, reader);
  const select = (url = "https://model.invalid") => resolver.select(new URL(url), settings, 18765);
  assert.equal((await select("http://127.0.0.1:8080")).source, "bypass");
  assert.equal(reads, 0);
  const [http, https] = await Promise.all([select("http://model.invalid"), select()]);
  assert.equal(http.proxy.origin, "http://127.0.0.1:8123");
  assert.equal(https.source, "macos");
  assert.equal(https.proxy.origin, "http://[::1]:8124");
  for (const host of ["files.example.test", "10.2.1.9", "intranet"]) {
    assert.equal((await select("https://" + host)).source, "bypass");
  }
  assert.equal(reads, 1);
  settings.proxyRefreshIntervalMs = 0;
  config = config.replace("HTTPSEnable : 1", "HTTPSEnable : 0");
  assert.equal((await select()).proxy.href, "socks5h://proxy.test:1080");
  config = config.replace("HTTPSEnable : 0", "ProxyAutoConfigEnable : 1");
  await assert.rejects(select(), /PAC/);
  config = "unavailable";
  await assert.rejects(select(), { code: "MACOS_PROXY_UNAVAILABLE" });
  process.env.HTTPS_PROXY = "http://localhost:9001";
  assert.equal((await select()).source, "environment");
  delete process.env.HTTPS_PROXY;
  config = "<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 18765\n  HTTPSProxy : localhost\n}";
  await assert.rejects(select(), /points back/);
  config = "<dictionary> {\n}";
  assert.equal((await select()).source, "direct");
  assert.throws(() => api.parseMacProxy("<dictionary> {\n  HTTPEnable : 1\n}"), /Invalid/);
});

test("auto uses one live Windows proxy snapshot, respects overrides and closes an unused reader", async t => {
  const { readers, settings, resolver, select, publish } = systemRoute(t);
  assert.equal((await select("localhost")).source, "bypass");
  assert.equal((await select("local.invalid")).source, "bypass");
  assert.equal(readers.length, 0);
  resolver.configure(settings);
  assert.equal(readers.length, 1);
  const windows = { enabled: true, server: "localhost:8080", bypass: "skip.invalid", pac: false };
  publish(windows);
  assert.equal((await select()).proxy.port, "8080");
  assert.equal((await select("skip.invalid")).source, "bypass");
  resolver.configure(settings);
  publish({ ...windows, server: "localhost:8181" });
  assert.equal((await select()).proxy.port, "8181");
  publish({ ...windows, enabled: false });
  assert.equal((await select()).source, "direct");
  assert.equal(readers.length, 1);
  process.env.HTTPS_PROXY = "socks5h://127.0.0.1:11080";
  process.env.NO_PROXY = ".example.net";
  resolver.configure(settings);
  assert.equal(readers[0].killed, true);
  assert.equal((await select()).proxy.protocol, "socks5h:");
  assert.equal((await select("a.example.net")).source, "bypass");
  assert.equal(readers.length, 1);
});

test("Windows discovery waits for one sample, rejects broken data and recovers without a direct fallback", async t => {
  const { readers, resolver, settings, select, publish } = systemRoute(t);
  resolver.configure(settings);
  const requests = [select(), select()];
  assert.equal(readers.length, 1);
  publish(null);
  for (const request of requests) await assert.rejects(request, { code: "WINDOWS_PROXY_UNAVAILABLE" });
  const proxy = { enabled: true, server: "localhost:8181", bypass: "", pac: false };
  publish(proxy);
  assert.equal((await select()).proxy.port, "8181");
  publish({ ...proxy, pac: true });
  await assert.rejects(select(), /PAC/);
  readers[0].emit("exit", 1);
  const recovering = select();
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(readers.length, 2);
  publish(proxy);
  assert.equal((await recovering).proxy.port, "8181");
  settings.upstreamProxy = "direct";
  resolver.configure(settings);
  assert.ok(readers.every(reader => reader.killed));
  assert.equal((await select()).source, "direct");
});

test("CONNECT denial and a broken reverse proxy fail closed with no fallback POST", async t => {
  const connects = [];
  const proxy = http.createServer();
  proxy.on("connect", (request, socket) => {
    connects.push(request.url);
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
  });
  const port = await listen(t, proxy);
  const run = await fixture(t, { upstreamProxy: "http://127.0.0.1:" + port });
  const failed = await run.post();
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).code, "EPROXYAUTH");
  assert.deepEqual(connects, ["daily-cloudcode-pa.googleapis.com:443"]);
  let posts = 0;
  const broken = await listen(t, http.createServer((req, res) => {
    req.resume();
    req.once("end", () => {
      posts++;
      res.destroy();
    });
  }));
  run.change({ codeAssistUpstream: "http://127.0.0.1:" + broken });
  assert.equal((await run.post()).status, 502);
  assert.equal(posts, 1);
  assert.equal(connects.length, 1);
});

test("a SOCKS5 peer closing during the handshake fails the request without sending a model body", async t => {
  const greetings = [];
  const socks = net.createServer(socket => socket.once("data", data => {
    greetings.push(data.toString("hex"));
    socket.end(Buffer.from([5]));
  }));
  const port = await listen(t, socks);
  const run = await fixture(t, {
    codeAssistUpstream: "https://example.invalid",
    upstreamProxy: "socks5h://127.0.0.1:" + port,
  });
  assert.equal((await run.post()).status, 502);
  assert.deepEqual(greetings, ["050100"]);
});

test("HTTP proxy selection rotates live pools without interrupting an SSE response", async t => {
  const seen = [];
  let ongoing;
  const forwarder = name => http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ name, url: req.url, auth: req.headers["proxy-authorization"], body });
    if (seen.length === 1) {
      ongoing = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: started\n\n");
    } else res.end(name);
  });
  const a = await listen(t, forwarder("a"));
  const b = await listen(t, forwarder("b"));
  const address = `http://demo:unit@127.0.0.1:${a}`;
  const run = await fixture(t, { codeAssistUpstream: "http://inventory.invalid/path", upstreamProxy: address });
  const stream = await run.post();
  run.change({ upstreamProxy: "http://127.0.0.1:" + b });
  assert.equal(await (await run.post()).text(), "b");
  ongoing.end("data: finished\n\n");
  assert.equal(await stream.text(), "data: started\n\ndata: finished\n\n");
  assert.deepEqual(seen.map(v => v.name), ["a", "b"]);
  assert.ok(seen.every(v => v.url === "http://inventory.invalid/path/v1internal:loadCodeAssist?alt=json" && v.body === "synthetic"));
  assert.equal(seen[0].auth, "Basic " + Buffer.from("demo:unit").toString("base64"));
  assert.equal(seen[1].auth, undefined);
  process.env.ALL_PROXY = "http://127.0.0.1:" + b;
  process.env.HTTP_PROXY = address;
  run.change({ upstreamProxy: "auto" });
  assert.equal(await (await run.post()).text(), "a");
  const health = await (await fetch(run.base + "/healthz")).text();
  assert.ok(!health.includes("demo") && !health.includes("unit"));
  delete process.env.HTTP_PROXY;
  assert.equal(await (await run.post()).text(), "b");
  run.change({ upstreamProxy: run.base });
  assert.equal((await run.post()).status, 502);
  fs.writeFileSync(run.settings, "{");
  assert.equal((await run.post()).status, 502);
  assert.equal(seen.length, 4);
});

test("loopback reverse proxies stay local, never receive proxy credentials and cannot point back at the Bridge", async t => {
  let received;
  const port = await listen(t, http.createServer((req, res) => {
    received = [req.url, req.headers["proxy-authorization"]];
    res.end("local");
  }));
  const run = await fixture(t, {
    codeAssistUpstream: "http://127.0.0.1:" + port + "/existing",
    upstreamProxy: "http://127.0.0.1:1",
  });
  assert.equal(await (await run.post()).text(), "local");
  assert.deepEqual(received, ["/existing/v1internal:loadCodeAssist?alt=json", undefined]);
  run.change({ codeAssistUpstream: run.base });
  assert.equal((await run.post()).status, 502);
  run.change({ codeAssistUpstream: "http://example.invalid", upstreamProxy: "unknown://demo:unit@127.0.0.1" });
  const error = await run.post();
  assert.equal(error.status, 502);
  assert.doesNotMatch(await error.text(), /unit|demo/);
});

function pipeTo(socket, port, head = Buffer.alloc(0)) {
  const upstream = net.connect(port, "127.0.0.1");
  socket.once("close", () => upstream.destroy());
  upstream.on("error", () => socket.destroy());
  if (head.length) upstream.write(head);
  socket.pipe(upstream).pipe(socket);
}

function socksRelay(connected) {
  return net.createServer(socket => {
    socket.once("data", () => {
      socket.write(Buffer.from([5, 0]));
      socket.once("data", () => {
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
        connected(socket);
      });
    });
  });
}

test("aborting during the inner TLS handshake closes SOCKS and CONNECT cleanly", { timeout: 5000 }, async t => {
  for (const scheme of ["socks5h", "http"]) {
    const controller = new AbortController();
    const waitForTLS = socket => socket.once("data", () => controller.abort());
    const server = scheme === "http" ? http.createServer() : socksRelay(waitForTLS);
    server.on("connect", (_req, socket) => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      waitForTLS(socket);
    });
    const port = await listen(t, server);
    const proxy = new URL(`${scheme}://127.0.0.1:${port}`);
    await assert.rejects(api.openTunnel(proxy, new URL("https://inventory.invalid"), controller.signal));
    assert.equal(controller.signal.aborted, true);
    await new Promise(resolve => setImmediate(resolve));
  }
});

test("SOCKS5h authenticates, preserves the hostname and accepts split replies. SOCKS5 encodes IPv4 and IPv6", async t => {
  const seen = [];
  const destination = await listen(t, http.createServer((req, res) => {
    res.end(req.headers["proxy-authorization"] ?? "OK");
  }));
  const socks = net.createServer(socket => {
    socket.once("data", greeting => {
      seen.push(greeting.toString("hex"));
      socket.write(Buffer.from([5]));
      setImmediate(() => socket.write(Buffer.from([greeting[2]])));
      function connect() {
        socket.once("data", request => {
          seen.push(request.toString("hex"));
          socket.write(Buffer.from([5, 0, 0, 3, 1]));
          setImmediate(() => {
            socket.write(Buffer.from([120, 0, 80]));
            pipeTo(socket, destination);
          });
        });
      }
      if (greeting[2] === 2) {
        socket.once("data", auth => {
          seen.push(auth.toString("hex"));
          socket.write(Buffer.from([1, 0]));
          connect();
        });
      } else connect();
    });
  });
  const port = await listen(t, socks);
  const run = await fixture(t, {
    codeAssistUpstream: "http://inventory.invalid",
    upstreamProxy: `socks5h://a:b@127.0.0.1:${port}`,
  });
  assert.equal(await (await run.post()).text(), "OK");
  for (const host of ["192.0.2.3", "[2001:db8::1]"]) {
    run.change({ codeAssistUpstream: "http://" + host, upstreamProxy: `socks5://127.0.0.1:${port}` });
    assert.equal(await (await run.post()).text(), "OK");
  }
  assert.deepEqual(seen, [
    "050102", "0101610162", "0501000311" + Buffer.from("inventory.invalid").toString("hex") + "0050",
    "050100", "05010001c00002030050", "050100", "0501000420010db80000000000000000000000010050",
  ]);
});

function localTls(t) {
  const testCertificate = process.env.AGY_TEST_TLS_DIR;
  if (testCertificate) {
    const key = fs.readFileSync(path.join(testCertificate, "key.pem"));
    const cert = fs.readFileSync(path.join(testCertificate, "cert.pem"));
    return { key, cert };
  }
  const gitOpenSSL = "C:/Program Files/Git/usr/bin/openssl.exe";
  const openssl = fs.existsSync(gitOpenSSL) ? gitOpenSSL : "openssl";
  try { execFileSync(openssl, ["version"], { stdio: "ignore" }); }
  catch { return t.skip("Requires OpenSSL to create a temporary local certificate"); }
  if (!tls.setDefaultCACertificates) return t.skip("Requires Node with per-process trust-store support");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spine-tls-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  execFileSync(openssl, [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=inventory.invalid",
    "-addext", "subjectAltName=DNS:inventory.invalid,IP:127.0.0.1", "-keyout", "key.pem", "-out", "cert.pem",
  ], { cwd: tmp, stdio: "ignore" });
  const config = { key: fs.readFileSync(path.join(tmp, "key.pem")), cert: fs.readFileSync(path.join(tmp, "cert.pem")) };
  const previous = tls.getCACertificates();
  tls.setDefaultCACertificates([config.cert.toString()]);
  t.after(() => tls.setDefaultCACertificates(previous));
  return config;
}

test("direct Code Assist fallback is limited to a failed handshake before any HTTP upload", { timeout: 18000 }, async t => {
  const config = localTls(t);
  if (!config) return;
  const primary = "daily-cloudcode-pa.googleapis.com";
  const secondary = "cloudcode-pa.googleapis.com";
  const calls = [];
  const posted = [];
  const cancelled = Promise.withResolvers();
  const cancel = new AbortController();
  const interrupted = await listen(t, net.createServer(socket => {
    socket.once("data", () => cancel.abort());
    socket.once("close", cancelled.resolve);
  }));
  const timeout = await listen(t, net.createServer(socket => socket.resume()));
  const reset = await listen(t, net.createServer(socket => socket.once("data", () => socket.destroy())));
  let primaryUploads = 0;
  const destination = await listen(t, https.createServer(config, async (req, res) => {
    let body = "";
    for await (const buf of req) body += buf;
    posted.push([req.headers.host, body]);
    if (req.headers.host === secondary) return res.end("delivered");
    primaryUploads++;
    if (primaryUploads === 1) return res.writeHead(429).end("quota");
    res.destroy();
  }));
  // Keep the real Agent, TLS handshake and request events on a local test network.
  const request = https.request;
  let primaryPort = interrupted;
  let servername = "inventory.invalid";
  t.mock.method(https, "request", (options, callback) => {
    calls.push(options.hostname);
    const isPrimary = options.hostname === primary;
    return request({
      ...options, hostname: "127.0.0.1", port: isPrimary ? primaryPort : destination,
      servername: isPrimary ? servername : "inventory.invalid",
    }, callback);
  });
  const run = await fixture(t, { upstreamProxy: "direct" });
  await assert.rejects(fetch(run.base + "/v1internal:generateContent", {
    method: "POST", body: "{}", signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(6000)]),
  }), { name: "AbortError" });
  await cancelled.promise;
  assert.deepEqual(calls.splice(0), [primary]);
  assert.deepEqual(posted, []);
  for (const port of [reset, timeout]) {
    primaryPort = port;
    assert.equal(await (await run.post()).text(), "delivered");
    assert.deepEqual(calls.splice(0), [primary, secondary]);
    assert.deepEqual(posted.splice(0), [[secondary, "synthetic"]]);
  }
  primaryPort = destination;
  servername = "wrong.invalid";
  assert.equal((await run.post()).status, 502);
  assert.deepEqual(calls.splice(0), [primary]);
  assert.deepEqual(posted, []);
  servername = "inventory.invalid";
  assert.equal((await run.post()).status, 429);
  assert.deepEqual(calls.splice(0), [primary]);
  assert.deepEqual(posted.splice(0), [[primary, "synthetic"]]);
  assert.equal((await run.post()).status, 502);
  assert.deepEqual(calls, [primary]);
  assert.deepEqual(posted, [[primary, "synthetic"]]);
});

test("HTTP and HTTPS CONNECT verify end-to-end TLS and keep proxy authentication outside the tunnel", async t => {
  const config = localTls(t);
  if (!config) return;
  const requests = [];
  const destination = await listen(t, https.createServer(config, (req, res) => {
    requests.push([req.socket.servername, req.headers["proxy-authorization"]]);
    res.end("trusted");
  }));
  const tunnels = [];
  const run = await fixture(t, { codeAssistUpstream: "https://inventory.invalid" });
  let lastProxy;
  for (const scheme of ["http", "https"]) {
    const server = scheme === "https" ? https.createServer(config) : http.createServer();
    server.on("connect", (req, socket, head) => {
      tunnels.push([scheme, req.url, req.headers["proxy-authorization"]]);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      pipeTo(socket, destination, head);
    });
    const port = await listen(t, server);
    lastProxy = `${scheme}://a:b@127.0.0.1:${port}`;
    run.change({ upstreamProxy: lastProxy });
    assert.equal(await (await run.post()).text(), "trusted");
  }
  assert.deepEqual(tunnels, [["http","inventory.invalid:443","Basic YTpi"],["https","inventory.invalid:443","Basic YTpi"]]);
  const socksPort = await listen(t, socksRelay(socket => pipeTo(socket, destination)));
  run.change({ upstreamProxy: "socks5h://127.0.0.1:" + socksPort });
  assert.equal(await (await run.post()).text(), "trusted");
  assert.deepEqual(requests, Array(3).fill(["inventory.invalid", undefined]));
  run.change({ codeAssistUpstream: "https://other.invalid", upstreamProxy: lastProxy });
  assert.equal((await run.post()).status, 502);
  assert.equal(tunnels.length, 3);
  assert.equal(requests.length, 3);
});
