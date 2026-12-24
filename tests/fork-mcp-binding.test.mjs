import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { plannerSource } from "../scripts/planner.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const upstreamDir = path.join(projectRoot, "src/upstream");
const plannerCode = plannerSource(fs.readFileSync(path.join(upstreamDir, "index.js"), "utf8"));
const testHostPlugin = {
  name: "test-host",
  setup(builder) {
    builder.onResolve({ filter: /^dsh:planner$/ }, () => ({ path: "index.js", namespace: "dsh" }));
    builder.onLoad({ filter: /.*/, namespace: "dsh" }, () => ({ contents: plannerCode, resolveDir: upstreamDir }));
    builder.onResolve({ filter: /^\.\/(penro-vault|shadow)\.js$/ }, ({ importer }) => {
      if (importer === path.join(upstreamDir, "penro-fold.js")) return { path: path.join(projectRoot, "src/host/fold-vault.ts") };
      if (importer === path.join(upstreamDir, "penro-ingress.js")) return { path: path.join(projectRoot, "src/host/ingress-vault.ts") };
    });
    builder.onLoad({ filter: /[\\/]upstream[\\/]penro-vault\.js$/ }, () => {
      const source = fs.readFileSync(path.join(upstreamDir, "penro-vault.js"), "utf8");
      return { contents: source.replace("lookup(session, key, resultSeq).split", "session.text.split"), resolveDir: upstreamDir };
    });
    builder.onLoad({ filter: /[\\/]upstream[\\/]penro-economics\.js$/ }, () => {
      let source = fs.readFileSync(path.join(upstreamDir, "penro-economics.js"), "utf8");
      source = source.replace("pending.root !== shadowDirectory()", "pending.root !== session.shadowDir").replace("const root = shadowDirectory();", "const root = session.shadowDir;");
      return { contents: source, resolveDir: upstreamDir };
    });
  },
};
const serverBundle = await build({
  stdin: {
    contents: [
      "export { executeUpstreamContextTool } from './src/surfaces/mcp-server.ts';",
      "export { loadSettings } from './src/config/settings.ts';",
      "export { openSpineStore } from './src/storage/shadow-db.ts';",
    ].join("\n"),
    resolveDir: projectRoot,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  plugins: [testHostPlugin],
});
const serverApi = await import(
  "data:text/javascript;base64," + Buffer.from(serverBundle.outputFiles[0].contents).toString("base64")
);

const mcpEntryBundle = await build({
  entryPoints: [path.join(projectRoot, "src/surfaces/mcp-server.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  plugins: [testHostPlugin],
});

const bundle = await build({
  entryPoints: [path.resolve(import.meta.dirname, "../src/host/mcp-binding.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const { recordMcpBinding, resolveMcpBinding } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

function tempDir(t, autoClean = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alc-mcp-binding-"));
  if (autoClean) t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function preTool(conversationId, id, name, args) {
  return { conversationId, toolCall: { id, name, args } };
}

test("records direct and call_mcp_tool wrappers with semantic fingerprint only", t => {
  const dir = tempDir(t);
  const secretTarget = "ingress:secret-call-987";

  recordMcpBinding(dir, preTool("conv_hook_A", "call_d1", "mcp_agy-live-compact_spine_context", {
    action: "read", target: secretTarget, conversationId: "forged_model_conv", toolSummary: "noise", extra: 123,
  }));
  const resolved = resolveMcpBinding(dir, {
    action: "READ", target: secretTarget, conversationId: "another_forged_conv", toolSummary: "other",
  }, {});
  assert.equal(resolved, "conv_hook_A");
  assert.equal(resolveMcpBinding(dir, { action: "read", target: secretTarget }, {}), undefined);

  recordMcpBinding(dir, preTool("conv_hook_B", "wrap_1", "call_mcp_tool", {
    serverName: "spine",
    toolName: "context",
    arguments: { action: "find", queries: ["alpha", "beta"], toolSummary: "wrapper noise" },
  }));
  assert.equal(resolveMcpBinding(dir, { action: "find", queries: ["alpha", "beta"], toolSummary: "other" }, {}), "conv_hook_B");

  // JSON-string arguments in wrapper are accepted too.
  recordMcpBinding(dir, preTool("conv_hook_C", "wrap_2", "CallMcpTool", {
    server_name: "spine",
    tool_name: "spine/context",
    arguments: JSON.stringify({ action: "read", target: "ingress:json_wrap" }),
  }));
  assert.equal(resolveMcpBinding(dir, { action: "read", target: "ingress:json_wrap" }, {}), "conv_hook_C");

  // Non-context tools and wrappers are never recorded.
  recordMcpBinding(dir, preTool("conv_hook_A", "other_1", "read_file", { AbsolutePath: "x.txt" }));
  recordMcpBinding(dir, preTool("conv_hook_A", "other_2", "call_mcp_tool", {
    serverName: "other-server", toolName: "context", arguments: { action: "read", target: "ingress:x" },
  }));
  recordMcpBinding(dir, preTool("bad/id", "other_3", "mcp_agy-live-compact_spine_context", {
    action: "read", target: "ingress:x",
  }));
  assert.equal(resolveMcpBinding(dir, { action: "read", target: "ingress:x" }, {}), undefined);
});

test("never writes raw arguments or callId to disk", t => {
  const dir = tempDir(t);
  recordMcpBinding(dir, preTool("conv_privacy", "raw-call-secret-id", "mcp_lc-probe_spine_context", {
    action: "read", target: "ingress:very-sensitive-pointer-body", query: "sensitive query text",
  }));
  const files = fs.readdirSync(path.join(dir, "mcp-bindings"));
  assert.equal(files.length, 1);
  const raw = fs.readFileSync(path.join(dir, "mcp-bindings", files[0]), "utf8");
  assert.ok(!raw.includes("very-sensitive-pointer-body"));
  assert.ok(!raw.includes("sensitive query text"));
  assert.ok(!raw.includes("raw-call-secret-id"));
  assert.ok(raw.includes("conv_privacy"));
});

test("cross-process consumption cannot be replayed", async t => {
  const dir = tempDir(t);
  const modulePath = path.join(dir, "mcp-binding.mjs");
  fs.writeFileSync(modulePath, bundle.outputFiles[0].text);
  const url = pathToFileURL(modulePath).href;
  const runChild = (script, ...args) => execFileSync(process.execPath, ["--input-type=module", "-e", script, ...args], {
    encoding: "utf8",
  }).trim();

  runChild(
    "const { recordMcpBinding } = await import(process.argv[1]);" +
    "recordMcpBinding(process.argv[2], { conversationId: 'conv_proc', toolCall: { id: 'proc-call', name: 'mcp_agy-live-compact_spine_context', args: { action: 'read', target: 'ingress:proc' } } });",
    url, dir,
  );
  const consumer = "const { resolveMcpBinding } = await import(process.argv[1]);" +
    "const v = resolveMcpBinding(process.argv[2], { action: 'read', target: 'ingress:proc' }, {});" +
    "process.stdout.write(v ?? 'NONE');";
  assert.equal(runChild(consumer, url, dir), "conv_proc");
  assert.equal(runChild(consumer, url, dir), "NONE");
});

test("transport _meta conversationId and callId cross-check bindings and reject conflicts", t => {
  const dir = tempDir(t);
  const args = { action: "read", target: "ingress:meta-test" };

  recordMcpBinding(dir, preTool("conv_M1", "meta-call-1", "mcp_agy-live-compact_spine_context", args));
  assert.equal(resolveMcpBinding(dir, args, { callId: "meta-call-1", conversationId: "conv_M1" }), "conv_M1");
  assert.equal(resolveMcpBinding(dir, args, { callId: "meta-call-1" }), undefined);

  recordMcpBinding(dir, preTool("conv_M1", "meta-call-2", "mcp_agy-live-compact_spine_context", args));
  assert.throws(() => resolveMcpBinding(dir, args, { callId: "meta-call-2", conversationId: "conv_other" }), /Conflicting/i);
  assert.throws(() => resolveMcpBinding(dir, { action: "read", target: "ingress:wrong" }, { callId: "meta-call-2" }), /do not match/i);
  // Unknown meta callId must not fall back to an unrelated pending call with a different callId.
  assert.equal(resolveMcpBinding(dir, args, { callId: "unknown-call" }), undefined);

  // Scoped plugin namespace in _meta is supported and filtered by conversationId.
  recordMcpBinding(dir, preTool("conv_M2", "meta-call-3", "mcp_agy-live-compact_spine_context", { action: "read", target: "ingress:scoped" }));
  assert.equal(
    resolveMcpBinding(dir, { action: "read", target: "ingress:scoped" }, { "agy-live-compact": { conversationId: "conv_M2" } }),
    "conv_M2",
  );
});

test("ambiguous fingerprint matches refuse instead of guessing latest session", t => {
  const dir = tempDir(t);
  const args = { action: "read", target: "fold:index" };
  recordMcpBinding(dir, preTool("conv_first", "amb-1", "mcp_agy-live-compact_spine_context", args));
  recordMcpBinding(dir, preTool("conv_second", "amb-2", "mcp_agy-live-compact_spine_context", args));

  assert.throws(() => resolveMcpBinding(dir, args, {}), /Ambiguous/i);
  assert.equal(resolveMcpBinding(dir, args, { conversationId: "conv_second" }), "conv_second");
  assert.equal(resolveMcpBinding(dir, args, {}), "conv_first");
  assert.equal(resolveMcpBinding(dir, args, {}), undefined);
  assert.equal(resolveMcpBinding(dir, {}, {}), undefined);
});

test("simultaneous parent and child calls with the same host call ID stay distinct", t => {
  const dir = tempDir(t);
  const args = { action: "find", queries: ["shared"] };
  const callId = "call_shared";
  for (const conversationId of ["parent", "child"]) {
    recordMcpBinding(dir, preTool(conversationId, callId, "mcp_agy-live-compact_spine_context", args));
  }
  assert.throws(() => resolveMcpBinding(dir, args, {}), /Ambiguous/);
  assert.throws(() => resolveMcpBinding(dir, args, { callId }), /Conflicting/);
  assert.equal(resolveMcpBinding(dir, args, { callId, conversationId: "child" }), "child");
  assert.equal(resolveMcpBinding(dir, args, { callId, conversationId: "parent" }), "parent");
  assert.equal(resolveMcpBinding(dir, args, {}), undefined);
});

test("expired and corrupt records are ignored and cleaned", t => {
  const dir = tempDir(t);
  const args = { action: "find", queries: ["ttl"] };
  recordMcpBinding(dir, preTool("conv_ttl", "ttl-call", "mcp_agy-live-compact_spine_context", args));
  const dirPath = path.join(dir, "mcp-bindings");
  const file = path.join(dirPath, fs.readdirSync(dirPath)[0]);
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  stored.expiresAt = Date.now() - 1;
  fs.writeFileSync(file, JSON.stringify(stored));
  fs.writeFileSync(path.join(dirPath, "corrupt.json"), "{not json");

  assert.equal(resolveMcpBinding(dir, args, {}), undefined);
  assert.deepEqual(fs.readdirSync(dirPath), []);
});

test("MCP transport identity ignores model conversationId and never guesses latest session", async t => {
  const dir = tempDir(t, false);
  const store = await serverApi.openSpineStore(dir);
  const settings = serverApi.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_AUTO_BRIDGE: "0" });
  t.after(() => {
    try { store.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  });

  store.saveBlob({ refId: "ingress:refA", conversationId: "sess_A", kind: "ingress", toolName: "read_file", rawText: "alpha-only-body\n" });
  store.saveBlob({ refId: "ingress:refB", conversationId: "sess_B", kind: "ingress", toolName: "read_file", rawText: "bravo-only-body\n" });
  const sessB = store.getSessionState("sess_B");
  sessB.updatedAt = Date.now() + 5000;
  store.upsertSessionState(sessB);

  const { executeUpstreamContextTool } = serverApi;
  // Direct trusted API still accepts explicit conversationId when no mcpMeta is passed.
  const direct = await executeUpstreamContextTool("read", { action: "read", conversationId: "sess_A", target: "ingress:refA" }, store, settings);
  assert.equal(direct.isError ?? false, false, direct.text);
  assert.match(direct.text, /alpha-only-body/);

  // stdio transport without host meta or binding must fail closed, even though only 2 sessions exist and model passed A.
  const unbound = await executeUpstreamContextTool("read", { action: "read", target: "ingress:refA", conversationId: "sess_A" }, store, settings, undefined, {});
  assert.equal(unbound.isError, true);
  assert.ok(!unbound.text.includes("alpha-only-body"));

  // Host _meta.conversationId wins over model args.conversationId.
  const hostB = await executeUpstreamContextTool("read", { action: "read", target: "ingress:refB", conversationId: "sess_A" }, store, settings, undefined, { conversationId: "sess_B" });
  assert.equal(hostB.isError ?? false, false, hostB.text);
  assert.match(hostB.text, /bravo-only-body/);

  // Nested plugin-scoped _meta conversationId is supported; invalid host ID fails closed.
  const scopedB = await executeUpstreamContextTool("read", { action: "read", target: "ingress:refB" }, store, settings, undefined, { "agy-live-compact": { conversationId: "sess_B" } });
  assert.equal(scopedB.isError ?? false, false, scopedB.text);
  const invalidMeta = await executeUpstreamContextTool("read", { action: "read", target: "ingress:refB" }, store, settings, undefined, { conversationId: "../sess_A" });
  assert.equal(invalidMeta.isError, true);

  // One-time Hook binding resolves stdio identity and is consumed after one use.
  recordMcpBinding(dir, preTool("sess_A", "mcp-bind-1", "mcp_agy-live-compact_spine_context", { action: "read", target: "ingress:refA" }));
  const viaBinding = await executeUpstreamContextTool("read", { action: "read", target: "ingress:refA" }, store, settings, undefined, {});
  assert.equal(viaBinding.isError ?? false, false, viaBinding.text);
  assert.match(viaBinding.text, /alpha-only-body/);
  const replay = await executeUpstreamContextTool("read", { action: "read", target: "ingress:refA" }, store, settings, undefined, {});
  assert.equal(replay.isError, true);

  // Even with host _meta.conversationId present, a matching Hook binding is consumed.
  recordMcpBinding(dir, preTool("sess_A", "mcp-bind-2", "mcp_agy-live-compact_spine_context", { action: "read", target: "ingress:refA" }));
  assert.equal(resolveMcpBinding(dir, { action: "read", target: "ingress:refA" }, { conversationId: "sess_A" }) !== undefined, true);
  recordMcpBinding(dir, preTool("sess_A", "mcp-bind-3", "mcp_agy-live-compact_spine_context", { action: "read", target: "ingress:refA" }));
  const withMetaAndBinding = await executeUpstreamContextTool("read", { action: "read", target: "ingress:refA" }, store, settings, undefined, { conversationId: "sess_A" });
  assert.equal(withMetaAndBinding.isError ?? false, false);
  assert.equal(resolveMcpBinding(dir, { action: "read", target: "ingress:refA" }, {}), undefined, "binding must have been consumed by host-meta call");

  // Two concurrent identical calls within the same host conversation consume one binding each.
  recordMcpBinding(dir, preTool("sess_A", undefined, "mcp_agy-live-compact_spine_context", { action: "read", target: "ingress:refA" }));
  recordMcpBinding(dir, preTool("sess_A", undefined, "mcp_agy-live-compact_spine_context", { action: "read", target: "ingress:refA" }));
  assert.equal(resolveMcpBinding(dir, { action: "read", target: "ingress:refA" }, { conversationId: "sess_A" }), "sess_A");
  assert.equal(resolveMcpBinding(dir, { action: "read", target: "ingress:refA" }, { conversationId: "sess_A" }), "sess_A");
  assert.equal(resolveMcpBinding(dir, { action: "read", target: "ingress:refA" }, { conversationId: "sess_A" }), undefined);
});

test("real stdio JSON-RPC enforces host/binding identity and rejects model override", async t => {
  const dir = tempDir(t, false);
  const entry = path.join(dir, "mcp-entry.mjs");
  fs.writeFileSync(entry, mcpEntryBundle.outputFiles[0].text + "\nrunMcpServer();\n");
  const seedStore = await serverApi.openSpineStore(dir);
  seedStore.saveBlob({ refId: "ingress:stdioA", conversationId: "sess_A", kind: "ingress", toolName: "read_file", rawText: "stdio-alpha-body\n" });
  seedStore.saveBlob({ refId: "ingress:stdioB", conversationId: "sess_B", kind: "ingress", toolName: "read_file", rawText: "stdio-bravo-body\n" });
  seedStore.close();

  const child = spawn(process.execPath, ["--no-warnings", entry], {
    env: { ...process.env, SPINE_SHADOW_DIR: dir, SPINE_AUTO_BRIDGE: "0" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let buffer = "";
  const pending = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolve = pending.get(msg.id);
      if (resolve) { pending.delete(msg.id); resolve(msg); }
    }
  });
  const request = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("stdio timeout")), 15_000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg.result); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
  });
  t.after(() => new Promise(resolve => {
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve(); }, 3000);
    child.once("close", () => { clearTimeout(timer); resolve(); });
    child.stdin.end();
  }));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  await request(1, "initialize", { protocolVersion: "2024-11-05" });
  const spoof = await request(2, "tools/call", { name: "context", arguments: { action: "read", target: "ingress:stdioA", conversationId: "sess_A" } });
  assert.equal(spoof.isError, true, JSON.stringify(spoof));

  recordMcpBinding(dir, preTool("sess_A", "stdio-call-1", "mcp_agy-live-compact_spine_context", { action: "read", target: "ingress:stdioA" }));
  const bound = await request(3, "tools/call", { name: "context", arguments: { action: "read", target: "ingress:stdioA" } });
  assert.equal(bound.isError, undefined, JSON.stringify(bound));
  assert.match(bound.content[0].text, /stdio-alpha-body/);

  const hostB = await request(4, "tools/call", { name: "context", arguments: { action: "read", target: "ingress:stdioB", conversationId: "sess_A" }, _meta: { conversationId: "sess_B" } });
  assert.equal(hostB.isError, undefined, JSON.stringify(hostB));
  assert.match(hostB.content[0].text, /stdio-bravo-body/);
});

test("find merges only granted pre-fork parent matches via inheritedMatches", async t => {
  const dir = tempDir(t, false);
  const store = await serverApi.openSpineStore(dir);
  const settings = serverApi.loadSettings({ SPINE_SHADOW_DIR: dir, SPINE_AUTO_BRIDGE: "0" });
  t.after(() => {
    try { store.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  });

  const beforeRef = "ingress:before-fork-call";
  const afterRef = "ingress:after-fork-call";
  store.saveBlob({ refId: beforeRef, conversationId: "parentP", kind: "ingress", toolName: "read_file", rawText: "line1\nMARK_BEFORE_FORK exact line\nline3\n", meta: { stepIdx: 1, sid: "parentP" } });
  store.saveBlob({ refId: afterRef, conversationId: "parentP", kind: "ingress", toolName: "read_file", rawText: "MARK_AFTER_FORK private\n", meta: { stepIdx: 6, sid: "parentP" } });
  const beforeBlob = store.getScopedBlob(beforeRef, "parentP", false);
  const sha256Hex = text => crypto.createHash("sha256").update(text).digest("hex");
  store.saveForkLineage("childC", {
    parentId: "parentP",
    boundary: 5,
    grants: [{ ownerId: "parentP", refId: beforeRef, sha256: beforeBlob.sha256, metaSha256: sha256Hex(beforeBlob.metaJson), step: 1 }],
  });

  const { executeUpstreamContextTool } = serverApi;
  const findBefore = await executeUpstreamContextTool("find", { action: "find", conversationId: "childC", queries: ["MARK_BEFORE_FORK"] }, store, settings);
  assert.equal(findBefore.isError ?? false, false, findBefore.text);
  const parsedBefore = JSON.parse(findBefore.text);
  assert.ok((parsedBefore.archiveMatches ?? []).some(hit => hit.refId === beforeRef), findBefore.text);

  const findAfter = await executeUpstreamContextTool("find", { action: "find", queries: ["MARK_AFTER_FORK"] }, store, settings, undefined, { conversationId: "childC" });
  assert.ok(!findAfter.text.includes("MARK_AFTER_FORK"), findAfter.text);
});
