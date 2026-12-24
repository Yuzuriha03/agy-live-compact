import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { plannerSource } from "../scripts/planner.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const upstream = path.join(repoRoot, "src/upstream");
const sources = new Map(
  Object.keys(JSON.parse(fs.readFileSync(path.join(upstream, "source.json"), "utf8")).files)
    .map(file => [file, fs.readFileSync(path.join(upstream, file), "utf8")]),
);
const replaceOnce = (source, before, after) => {
  assert.equal(source.split(before).length, 2, `missing build anchor: ${before}`);
  return source.replace(before, () => after);
};

const hostBindingsPlugin = {
  name: "test-antigravity-host",
  setup(builder) {
    builder.onResolve({ filter: /^dsh:planner$/ }, () => ({ path: "index.js", namespace: "dsh" }));
    builder.onLoad({ filter: /.*/, namespace: "dsh" }, () => ({
      contents: plannerSource(sources.get("index.js")),
      resolveDir: upstream,
    }));
    builder.onResolve({ filter: /^\.\/(penro-vault|shadow)\.js$/ }, ({ importer }) => {
      if (importer === path.join(upstream, "penro-fold.js")) {
        return { path: path.join(repoRoot, "src/host/fold-vault.ts") };
      }
      if (importer === path.join(upstream, "penro-ingress.js")) {
        return { path: path.join(repoRoot, "src/host/ingress-vault.ts") };
      }
    });
    builder.onLoad({ filter: /[\\/]upstream[\\/]penro-ingress\.js$/ }, () => {
      let source = sources.get("penro-ingress.js");
      source = replaceOnce(source, "const large = text.length", "engine.thresholdTokens = threshold;\n  const large = text.length");
      source = replaceOnce(source, "call live_compact_context {", "call mcp_agy-live-compact_spine_context {");
      return { contents: source, resolveDir: upstream };
    });
    builder.onLoad({ filter: /[\\/]upstream[\\/]penro-vault\.js$/ }, () => ({
      contents: replaceOnce(sources.get("penro-vault.js"), "lookup(session, key, resultSeq).split", "session.text.split"),
      resolveDir: upstream,
    }));
    builder.onLoad({ filter: /[\\/]upstream[\\/]penro-economics\.js$/ }, () => {
      let source = sources.get("penro-economics.js");
      source = replaceOnce(source, "pending.root !== shadowDirectory()", "pending.root !== session.shadowDir");
      source = replaceOnce(source, "const root = shadowDirectory();", "const root = session.shadowDir;");
      return { contents: source, resolveDir: upstream };
    });
  },
};

async function buildSource(entry) {
  const result = await build({
    entryPoints: [path.resolve(repoRoot, entry)],
    bundle: true,
    target: "node22",
    platform: "node",
    format: "esm",
    write: false,
    plugins: [hostBindingsPlugin],
  });
  return result.outputFiles[0].text;
}

const storeCode = await buildSource("src/storage/shadow-db.ts");
const { openSpineStore } = await import(
  "data:text/javascript;base64," + Buffer.from(storeCode).toString("base64")
);
const bindingCode = await buildSource("src/host/mcp-binding.ts");
const { resolveMcpBinding } = await import(
  "data:text/javascript;base64," + Buffer.from(bindingCode).toString("base64")
);

async function buildHookRunner(dir) {
  const result = await build({
    stdin: {
      contents: [
        `import { runHookCommand } from ${JSON.stringify(path.join(repoRoot, "src/surfaces/hook-handler.ts"))};`,
        "await runHookCommand(process.argv[2]);",
      ].join("\n"),
      resolveDir: repoRoot,
      loader: "ts",
    },
    bundle: true,
    target: "node22",
    platform: "node",
    format: "esm",
    write: false,
    plugins: [
      hostBindingsPlugin,
      {
        name: "fork-lineage-test-stub",
        setup(b) {
          b.onResolve({ filter: /fork-lineage\.js$/ }, () => ({
            path: "fork-lineage-stub",
            namespace: "fork-hook-test",
          }));
          b.onLoad({ filter: /.*/, namespace: "fork-hook-test" }, () => ({
            contents: [
              'import fs from "node:fs";',
              "export function observeForkLineage(input, store, settings, event) {",
              '  if (typeof store?.getSessionState !== "function") throw new Error("missing store");',
              '  const logPath = process.env.FORK_HOOK_TEST_LOG;',
              "  if (logPath) fs.appendFileSync(logPath, JSON.stringify({ event, input, mode: settings.mode, standDown: settings.standDown }) + '\\n');",
              "}",
            ].join("\n"),
            resolveDir: dir,
          }));
        },
      },
    ],
  });
  const runnerPath = path.join(dir, "hook-runner.mjs");
  fs.writeFileSync(runnerPath, result.outputFiles[0].text, "utf8");
  return runnerPath;
}

function fixture(t, extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fork-hooks-"));
  const shadowDir = path.join(root, "shadow");
  fs.mkdirSync(shadowDir, { recursive: true });
  const logPath = path.join(root, "lineage.jsonl");
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const env = {
    ...process.env,
    GEMINI_HOME: root,
    SPINE_SHADOW_DIR: shadowDir,
    SPINE_AUTO_BRIDGE: "0",
    SPINE_MODE: "penro",
    SPINE_STAND_DOWN: "0",
    FORK_HOOK_TEST_LOG: logPath,
    ...extraEnv,
  };
  const run = (event, payload) => {
    const res = spawnSync(process.execPath, [env.RUNNER_PATH, event], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env,
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(res.status, 0, `hook ${event} failed: ${res.stderr}`);
    return JSON.parse(res.stdout.trim() || "{}");
  };
  const readObservations = () => fs.existsSync(logPath)
    ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
    : [];
  const readSession = async (id) => {
    const store = await openSpineStore(shadowDir);
    try {
      const sess = store.getSessionState(id, "penro");
      return { stepCountEst: sess.stepCountEst, transcriptByteCursor: sess.transcriptByteCursor };
    } finally {
      store.close();
    }
  };
  return { root, shadowDir, env, run, readObservations, readSession, initRunner: async () => {
    env.RUNNER_PATH = await buildHookRunner(root);
  } };
}

test("hooks.json PreToolUse matcher only targets this plugin context tool and MCP wrappers", () => {
  const hooksJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "hooks.json"), "utf8"));
  const entries = hooksJson["agy-live-compact"].PreToolUse;
  assert.ok(Array.isArray(entries) && entries.length === 1);
  assert.ok(Array.isArray(entries[0].hooks) && entries[0].hooks.length === 1);
  assert.equal(entries[0].hooks[0].command, "node --no-warnings ./dist/agy-live-compact.mjs hook pre-tool-use");
  const matcher = entries[0].matcher;
  assert.doesNotThrow(() => new RegExp(matcher));
  assert.ok(!/\(\?[=!<]/.test(matcher));
  const re = new RegExp(matcher);
  assert.equal(re.test("mcp_agy-live-compact_spine_context"), true);
  assert.equal(re.test("call_mcp_tool"), true);
  assert.equal(re.test("read_file"), false);
  assert.equal(re.test("mcp_other_spine_context"), false);
  assert.equal(re.test("mcp_agy-live-compact_spine_search"), false);
  assert.equal(re.test("call_mcp_tool_extra"), false);
});

test("pre-tool-use records direct and wrapper bindings, observes lineage, and never counts steps", async t => {
  const fx = fixture(t);
  await fx.initRunner();
  const tp = path.join(fx.root, "transcript.jsonl");
  fs.writeFileSync(tp, [
    JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "hello" }),
    JSON.stringify({ step_index: 1, type: "GENERIC", status: "DONE", content: "line\n".repeat(2000) }),
  ].join("\n") + "\n");

  const directArgs = { action: "read", target: "ingress:hook_direct" };
  const out1 = fx.run("pre-tool-use", {
    conversationId: "conv_fork_hook_a",
    parentConversationId: "conv_fork_parent",
    rootConversationId: "conv_fork_parent",
    hookEventName: "PreToolUse",
    transcriptPath: tp,
    stepIdx: 1,
    toolCall: { id: "pre_call_1", name: "mcp_agy-live-compact_spine_context", args: directArgs },
  });
  assert.deepEqual(out1, {});
  assert.equal(resolveMcpBinding(fx.shadowDir, directArgs, { callId: "pre_call_1" }), "conv_fork_hook_a");

  const wrapArgs = { action: "find", queries: ["needle"] };
  const out2 = fx.run("pre-tool-use", {
    conversationId: "conv_fork_hook_b",
    hookEventName: "PreToolUse",
    toolCall: {
      id: "pre_wrap_1",
      name: "call_mcp_tool",
      args: { serverName: "spine", toolName: "context", arguments: wrapArgs },
    },
  });
  assert.deepEqual(out2, {});
  assert.equal(resolveMcpBinding(fx.shadowDir, wrapArgs, { callId: "pre_wrap_1" }), "conv_fork_hook_b");

  // Non-context wrapper still returns {} and creates no binding.
  assert.deepEqual(fx.run("pre-tool-use", {
    conversationId: "conv_fork_hook_a",
    toolCall: { id: "pre_other", name: "call_mcp_tool", args: { serverName: "other", toolName: "context", arguments: directArgs } },
  }), {});
  assert.equal(resolveMcpBinding(fx.shadowDir, directArgs, {}), undefined);

  assert.deepEqual(await fx.readSession("conv_fork_hook_a"), { stepCountEst: 0, transcriptByteCursor: 0 });
  const observations = fx.readObservations();
  assert.equal(observations.length, 3);
  assert.ok(observations.every(entry => entry.event === "pre-tool-use" && entry.mode === "penro"));
  assert.equal(observations[0].input.parentConversationId, "conv_fork_parent");
  assert.equal(observations[0].input.rootConversationId, "conv_fork_parent");
});

test("standDown, blank conversationId and abnormal stop exit before writing files or bindings", async t => {
  const fx = fixture(t, { SPINE_STAND_DOWN: "1" });
  await fx.initRunner();
  for (const [cliEvent, input] of [
    ["session-start", { conversationId: "conv_sd", hookEventName: "SessionStart" }],
    ["pre-invocation", { conversationId: "conv_sd", hookEventName: "PreInvocation" }],
    ["pre-tool-use", {
      conversationId: "conv_sd",
      toolCall: { id: "c_sd", name: "mcp_agy-live-compact_spine_context", args: { action: "read", target: "ingress:sd" } },
    }],
    ["post-tool-use", { conversationId: "conv_sd", hookEventName: "PostToolUse" }],
    ["stop", { conversationId: "conv_sd", fullyIdle: true, hookEventName: "Stop" }],
  ]) {
    assert.deepEqual(fx.run(cliEvent, input), {});
  }
  assert.deepEqual(fs.readdirSync(fx.shadowDir), [], "standDown must not write store or binding files");
  assert.equal(fx.readObservations().length, 0);

  // Non-standDown early guards must also precede binding writes and store creation.
  fx.env.SPINE_STAND_DOWN = "0";
  for (const [cliEvent, input] of [
    ["pre-tool-use", { conversationId: "   ", toolCall: { id: "c_empty", name: "mcp_agy-live-compact_spine_context", args: { action: "read", target: "ingress:x" } } }],
    ["pre-tool-use", { toolCall: { id: "c_missing", name: "mcp_agy-live-compact_spine_context", args: { action: "read", target: "ingress:x" } } }],
    ["session-start", {}],
    ["stop", { conversationId: "conv_not_idle", fullyIdle: false }],
    ["stop", { conversationId: "conv_err", terminationReason: "error" }],
  ]) {
    assert.deepEqual(fx.run(cliEvent, input), {});
  }
  assert.deepEqual(fs.readdirSync(fx.shadowDir), [], "guarded events must return before openSpineStore");
  assert.equal(fx.readObservations().length, 0);
});

test("trusted Hook stages pass kebab-case event, original input and user mode", async t => {
  const fx = fixture(t);
  await fx.initRunner();
  const payload = { conversationId: "conv_ok", rootConversationId: "conv_root", initialNumSteps: 7 };
  for (const [cliEvent, hookEventName, extra] of [
    ["session-start", "SessionStart", {}],
    ["pre-invocation", "PreInvocation", {}],
    ["pre-tool-use", "PreToolUse", { toolCall: { id: "c_ok", name: "read_file", args: {} } }],
    ["post-tool-use", "PostToolUse", {}],
    ["stop", "Stop", { fullyIdle: true }],
  ]) {
    assert.deepEqual(fx.run(cliEvent, { ...payload, ...extra, hookEventName }), {});
  }

  const observations = fx.readObservations();
  assert.deepEqual(
    observations.map(entry => entry.event),
    ["session-start", "pre-invocation", "pre-tool-use", "post-tool-use", "stop"],
  );
  for (const entry of observations) {
    assert.equal(entry.standDown, false);
    assert.equal(entry.mode, "penro");
    assert.equal(entry.input.rootConversationId, "conv_root");
    assert.equal(entry.input.initialNumSteps, 7);
  }
});
