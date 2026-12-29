#!/usr/bin/env node
// Manual differential acceptance for token metering against DSH TokenMeter.
//
// Usage:
//   node scripts/verify-meter.mjs
//   node scripts/verify-meter.mjs --reference-meter <dsh-env-or-token-meter-pkg-dir>
//
// Default mode needs no external path: it runs synthetic fixtures against the
// current dist/agy-live-compact.mjs (plus pure TS pricing helpers bundled in
// memory for node-level checks) and compares them with golden values measured from the
// official MIT-licensed @deepseek-ai/dsh-token-meter packages (0.2.0-rc.2 and
// 0.3.0-rc.5, non-system estimateMessage formula identical in both) and from
// running the pinned upstream penro-ingress.js offload with official estimate.
//
// Exits 0 only when every check passes; exits 1 if any discrepancy is found.
// Uses only synthetic data, performs no network or model calls, and never
// reads real conversations, logs, or credentials.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { buildHost } from "./build.mjs";
import { computeBashIngressThreshold, POLICY_PRIORS } from "../src/upstream/penro-policy.js";
import {
  applyGeminiLocalCuts,
  evaluateIngressOffload,
  hydratePenroRuntime,
  loadSettings,
  midTurnSkipReason,
  observeProviderUsage,
  openSpineStore,
  serializePenroRuntime,
} from "../dist/agy-live-compact.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const args = process.argv.slice(2);
const refFlagIdx = args.indexOf("--reference-meter");
const referenceArg = refFlagIdx >= 0 ? args[refFlagIdx + 1] : process.env.DSH_TOKEN_METER_REF || "";

function writeOut(line = "") {
  fs.writeSync(1, line + "\n");
}

async function bundleTsInMemory(entry, referencePlugin) {
  // Keep the upstream reference independent of AGY's host bindings.
  const build = referencePlugin ? esbuild.build : buildHost;
  const built = await build({
    entryPoints: [path.join(root, entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: referencePlugin ? [referencePlugin] : [],
  });
  return import("data:text/javascript;base64," + Buffer.from(built.outputFiles[0].text).toString("base64"));
}

const tokenEstimator = await bundleTsInMemory("src/cutter/token-estimator.ts");
const surfaceSession = await bundleTsInMemory("src/cutter/gemini-surface-session.ts");
// Cross-check that the in-memory TS bundle is the exact estimator inside dist:
// evaluateIngressOffload's rawTokens is Math.max(1, estimateTokens(rawText)).

const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-meter-verify-"));
const testEnv = { SPINE_SHADOW_DIR: storeDir, SPINE_AUTO_BRIDGE: "0" };
process.once("exit", () => {
  fs.rmSync(storeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
});
const settingsBase = loadSettings(testEnv);
settingsBase.ingressMinTokens = 0;
settingsBase.ingressOffload = true;
settingsBase.standDown = false;
const runtimeBase = hydratePenroRuntime(
  settingsBase,
  "gemini-3-pro",
  settingsBase.contextWindow
);

// ---------------------------------------------------------------------------
// Fixed synthetic fixture constructors
// ---------------------------------------------------------------------------

function rawTextSamples() {
  return {
    asciiWords: {
      construction: "'The quick brown fox jumps over the lazy dog '.repeat(20).trim()",
      text: "The quick brown fox jumps over the lazy dog ".repeat(20).trim(),
    },
    chinese700: {
      construction:
        "'这是一段用于测试上下文压缩阈值的中文文本，包含一些技术术语和标点符号。'.repeat(20) (700 UTF-16 chars)",
      text: "这是一段用于测试上下文压缩阈值的中文文本，包含一些技术术语和标点符号。".repeat(20),
    },
    cjkEdgeAsciiMiddle: {
      construction:
        "'汉'.repeat(65536) + 'abcdefgh'.repeat(35000) + '汉'.repeat(65536) (131072 CJK chars at edges + 280000 ASCII chars in middle = 411072 chars)",
      text: "汉".repeat(65_536) + "abcdefgh".repeat(35_000) + "汉".repeat(65_536),
    },
  };
}

function mixedSurfaceConversation() {
  // Construction: 3 Gemini contents -> 4 DSH surface events (assistant has 2 tool calls,
  // user has 2 parallel functionResponses).
  return [
    { role: "user", parts: [{ text: "请分析这段代码并找出 bug。" + "详细背景。".repeat(50) }] },
    {
      role: "model",
      parts: [
        { thought: true, text: "让我仔细思考一下这个问题，应该先检查边界条件和异常分支。".repeat(40) },
        { text: "我来看看。" },
        { functionCall: { id: "c1", name: "read_file", args: { Path: "src/a.ts" } } },
        { functionCall: { id: "c2", name: "read_file", args: { Path: "src/b.ts" } } },
      ],
    },
    {
      role: "user",
      parts: [
        { functionResponse: { id: "c1", name: "read_file", response: { output: "export const a = 1;\n".repeat(200) } } },
        { functionResponse: { id: "c2", name: "read_file", response: { output: "export const b = 2;\n".repeat(200) } } },
      ],
    },
  ];
}

function buildToolRoundConversation(outputChars, { cjk = false, thoughtChars = 0, rounds = 12 } = {}) {
  // Exact construction: 1 initial user message + `rounds` pairs of
  // [model(functionCall read_file, optional thought), user(functionResponse output)]
  // + 1 trailing user message. Each functionResponse output has exactly `outputChars`
  // characters ('汉' repeated when cjk=true, else 'abcdefghij' truncated to length).
  const contents = [{ role: "user", parts: [{ text: "Initial task: inspect the codebase." }] }];
  for (let i = 0; i < rounds; i++) {
    const id = "call_" + i;
    const parts = [];
    if (thoughtChars) parts.push({ thought: true, text: "想".repeat(thoughtChars) });
    parts.push({ functionCall: { id, name: "read_file", args: { Path: "src/file_" + i + ".ts" } } });
    const output = cjk
      ? "汉".repeat(outputChars)
      : "abcdefghij".repeat(Math.ceil(outputChars / 10)).slice(0, outputChars);
    contents.push(
      { role: "model", parts },
      { role: "user", parts: [{ functionResponse: { id, name: "read_file", response: { output } } }] }
    );
  }
  contents.push({ role: "user", parts: [{ text: "Next user task." }] });
  return contents;
}

function tinyMultiPartConversation() {
  // 150 user messages, each with 40 separate { text: 'a' } parts (6000 parts total).
  return Array.from({ length: 150 }, () => ({
    role: "user",
    parts: Array.from({ length: 40 }, () => ({ text: "a" })),
  }));
}

function derivedOfficialMessage(projection, event) {
  const derived = projection.session.deriveEventMessage(event);
  return event.type === "user/message" ? { role: "user", content: derived.content } : derived;
}

function agyIngress(rawText, latest = 50_000) {
  return evaluateIngressOffload({
    callId: "agy_" + rawText.length,
    toolName: "run_command",
    rawText,
    explicitIsError: false,
    settings: settingsBase,
    sessionState: { conversationId: "meter-agy-session", totalTokensEst: latest, penroStateJson: "" },
    runtime: { ...runtimeBase, latest },
  });
}

// ---------------------------------------------------------------------------
// Optional live official DSH TokenMeter verification of embedded goldens
// ---------------------------------------------------------------------------

let officialLive = null;
let TokenMeterLive = null;
let referencePkgVersion = null;
if (referenceArg) {
  const directPkgJson = path.join(referenceArg, "package.json");
  const isPkgRoot =
    fs.existsSync(directPkgJson) &&
    JSON.parse(fs.readFileSync(directPkgJson, "utf8")).name === "@deepseek-ai/dsh-token-meter";
  const candidate = isPkgRoot
    ? referenceArg
    : path.join(referenceArg, "node_modules", "@deepseek-ai", "dsh-token-meter");
  referencePkgVersion = JSON.parse(fs.readFileSync(path.join(candidate, "package.json"), "utf8")).version;
  officialLive = await import(pathToFileURL(path.join(candidate, "lib", "types", "estimate.js")).href);
  TokenMeterLive = (await import(pathToFileURL(path.join(candidate, "lib", "index.js")).href)).default;
}

function officialMessageOfUserText(text) {
  if (officialLive) return officialLive.estimateMessage({ role: "user", content: [{ type: "text", text }] });
  return undefined;
}

// ---------------------------------------------------------------------------
// Check runner
// ---------------------------------------------------------------------------

const checks = [];
function record({ id, title, construction, expected, actual, detail, category = "parity" }) {
  const pass = JSON.stringify(expected) === JSON.stringify(actual);
  checks.push({ id, title, construction, expected, actual, detail, pass, category });
  const status = pass ? "PASS" : "DIFF";
  writeOut(`[${status}] ${id} - ${title}`);
  writeOut(`       构造: ${construction}`);
  writeOut(`       期望: ${JSON.stringify(expected)}`);
  writeOut(`       实测: ${JSON.stringify(actual)}`);
  if (detail) writeOut(`       说明: ${detail}`);
}

const distBytes = fs.readFileSync(path.join(root, "dist", "agy-live-compact.mjs"));
writeOut("=== agy-live-compact DSH token 计量对照 (verify-meter) ===");
writeOut(`dist SHA-256: ${crypto.createHash("sha256").update(distBytes).digest("hex")}`);
writeOut(
  referenceArg
    ? `DSH TokenMeter 对照: ${referencePkgVersion} (${referenceArg})`
    : "基准数据来源: @deepseek-ai/dsh-token-meter 0.2.0-rc.2 / 0.3.0-rc.5 实测（非 system estimateMessage 两版一致）"
);
writeOut("");

// A. Pure numeric gate parity (expected to PASS).
record({
  id: "A1-midTurnSkipReason-numeric",
  title: "midTurnSkipReason 的结果与上游一致",
  construction:
    "upstream index.js lines 367-369: (chunk={tokens:1000,prefix:5000}, total=20000, framed=500, spent=0) => saved=500<MID_TURN_MIN_GAIN(8000); and framed=0 => invalid-estimate",
  expected: ["low-gain", "invalid-estimate"],
  actual: [
    midTurnSkipReason({ tokens: 1000, prefix: 5000 }, 20000, 500, 0),
    midTurnSkipReason({ tokens: 1000, prefix: 5000 }, 20000, 0, 0),
  ],
  category: "aligned",
});

const alignedIngress = [
  agyIngress("short output\nsecond line\n", 0).shouldArchive,
  agyIngress("x".repeat(4000), 0).shouldArchive,
].map(Boolean);
record({
  id: "A2-ingress-small-guard",
  title: "短 ASCII 输出低于动态阈值，跳过入站归档",
  construction: "run_command, latest=0, ingressMinTokens=0, rawText = 'short output\\nsecond line\\n' (24 chars) and 'x'.repeat(4000)",
  expected: [false, false],
  actual: alignedIngress,
  category: "aligned",
});

// B. Raw text / estimator density and sampling parity.
const samples = rawTextSamples();
const asciiOfficial = officialMessageOfUserText(samples.asciiWords.text) ?? 228;
const chineseOfficial = officialMessageOfUserText(samples.chinese700.text) ?? 183;
const heteroOfficial = officialMessageOfUserText(samples.cjkEdgeAsciiMiddle.text) ?? 102776;

record({
  id: "B1-ascii-text-price",
  title: "英文文本 token 估算与 DSH controller.estimate 一致",
  construction: samples.asciiWords.construction + "; DSH controller.estimate = estimateMessage(user text block)",
  expected: asciiOfficial,
  actual: tokenEstimator.estimateTokens(samples.asciiWords.text),
  detail: "官方 estimateMessage 对单个 user text 块计 ceil(len/4) + 4 块开销 + 4 角色开销。",
});
record({
  id: "B2-chinese-text-price",
  title: "中文文本 token 估算与 DSH controller.estimate 一致",
  construction: samples.chinese700.construction,
  expected: chineseOfficial,
  actual: tokenEstimator.estimateTokens(samples.chinese700.text),
  detail: "官方 estimateMessage 对中英文统一采用固定 len/4 启发式，不按 CJK 单独加权。",
});
record({
  id: "B3-long-hetero-sampling",
  title: ">256KiB 首尾异构长文本不偏离全量估算",
  construction: samples.cjkEdgeAsciiMiddle.construction,
  expected: heteroOfficial,
  actual: tokenEstimator.estimateTokens(samples.cjkEdgeAsciiMiddle.text),
  detail: "官方 estimateMessage 对完整 411,072 字符全量计算 ceil(len/4)+8=102776，不做首尾采样外推。",
});

// C. Per-event surface node pricing vs official TokenMeter nodes.
const mixedConv = mixedSurfaceConversation();
const mixedProj = surfaceSession.createGeminiDshSession(mixedConv, "meter-mixed");
record({
  id: "C1-surface-node-tokens",
  title: "createGeminiDshSession 的逐条 token 估算与 DSH TokenMeter 一致",
  construction:
    "3 Gemini contents: [user '请分析这段代码并找出 bug。'+'详细背景。'.repeat(50)]; [model thought='让我仔细思考一下这个问题，应该先检查边界条件和异常分支。'.repeat(40), text='我来看看。', 2 tool-calls read_file src/a.ts & src/b.ts]; [user 2 parallel functionResponses 'export const a = 1;\\n'.repeat(200) & 'export const b = 2;\\n'.repeat(200)] -> 4 projected DSH events",
  expected: officialLive
    ? mixedProj.events.map((e) => officialLive.estimateMessage(derivedOfficialMessage(mixedProj, e)))
    : [75, 334, 1008, 1008],
  actual: mixedProj.measurement.nodes.map((n) => n.tokens),
  detail:
    "各条消息的预计 token 数 [75,334,1008,1008]、总和 2425；实测节点总和 " +
    mixedProj.measurement.nodes.reduce((s, n) => s + n.tokens, 0) +
    "。",
});

// D. Single-scale invariant between planner currentTokens and projection nodes.
const thoughtHeavy = buildToolRoundConversation(3000, { thoughtChars: 12_000 });
const thoughtHeavyProj = surfaceSession.createGeminiDshSession(thoughtHeavy, "meter-th");
const plannerTotalTh = thoughtHeavy.reduce((s, m) => s + surfaceSession.estimateContentTokens(m), 0);
const officialSurfaceTh = officialLive
  ? thoughtHeavyProj.events.reduce(
      (s, e) => s + officialLive.estimateMessage(derivedOfficialMessage(thoughtHeavyProj, e)),
      0
    )
  : 45_511;

record({
  id: "D1-planner-vs-projection-scale",
  title: "currentTokens 与 selectNewestChunk 使用同一 token 计量口径",
  construction:
    "buildToolRoundConversation(3000, {thoughtChars:12000, rounds:12}): 12 个 model 消息各含 12000 个 '想' thought + 1 个 read_file 调用，12 个 tool 响应各 3000 字符 ASCII，首尾各 1 条用户消息",
  expected: thoughtHeavyProj.measurement.totalTokens,
  actual: plannerTotalTh,
  detail:
    "上游 planner 的 totalTokens 与 measurement.nodes 来自同一次 TokenMeter.measure()。planner estimateContentTokens 总和为 " +
    plannerTotalTh +
    "，投影 measurement.totalTokens 为 " +
    thoughtHeavyProj.measurement.totalTokens +
    "，DSH 的 token 总数基准为 " +
    officialSurfaceTh +
    "。",
});

const thoughtOnly = { role: "model", parts: [{ thought: true, text: "想".repeat(4000) }] };
const thoughtOnlyProj = surfaceSession.createGeminiDshSession([thoughtOnly], "meter-to");
record({
  id: "D2-thought-pricing-consistency",
  title: "纯 thought 消息在 estimateContentTokens 与 DSH 消息估算中一致",
  construction: "GeminiContent { role:'model', parts:[{ thought:true, text:'想'.repeat(4000) }] }",
  expected: officialLive
    ? officialLive.estimateMessage(thoughtOnlyProj.session.deriveEventMessage(thoughtOnlyProj.events[0]))
    : 1008,
  actual: surfaceSession.estimateContentTokens(thoughtOnly),
  detail: "官方 estimateMessage 对 reasoning 块计 ceil(4000/4)+4，再加角色开销 4，共 1008。",
});

// E. Checkpoint framed estimate parity through the planner's message pricer.
const cpFixtureContent = [
  { type: "text", text: "PREAMBLE_TEST\n\nSpine extract." },
  { type: "text", text: "x".repeat(4000) },
];
const cpCheckpointMessage = { role: "user", content: cpFixtureContent };
const cpEstimated = surfaceSession.estimateDshSurfaceMessage(cpCheckpointMessage);
const cpOfficial = officialLive
  ? officialLive.estimateMessage(cpCheckpointMessage)
  : 1020;
record({
  id: "E1-checkpoint-estimateMessage",
  title: "selectNewestChunk 小切卡片的 token 估算 estimateProjectedCheckpointTokens 与 DSH estimateMessage 一致",
  construction:
    "message = { role:'user', content:[{type:'text',text:'PREAMBLE_TEST\\n\\nSpine extract.'}, {type:'text',text:'x'.repeat(4000)}] }; 直接调用 estimateDshSurfaceMessage(message)",
  expected: cpOfficial,
  actual: cpEstimated,
  detail: "planner 的 estimateMessage 回调委托 estimateDshSurfaceMessage，应与 DSH estimateMessage 的 token 估算一致。",
});

// F. Ingress EV / threshold parity with official estimate (golden from verbatim upstream v1.4.0 offload).
// The clipped v1.4.0 previews make archival profitable just above the 1300-token floor.
const verifiedIngressGolden = [
  { fill: "汉", chars: 5168, expected: { shouldArchive: false, rawTokens: 1300, thresholdTokens: 1300 } },
  { fill: "汉", chars: 5172, expected: { shouldArchive: true, rawTokens: 1301, thresholdTokens: 1300 } },
  { fill: "汉", chars: 6600, expected: { shouldArchive: true, rawTokens: 1658, thresholdTokens: 1300 } },
  { fill: "汉", chars: 6700, expected: { shouldArchive: true, rawTokens: 1683, thresholdTokens: 1300 } },
  { fill: "汉", chars: 7000, expected: { shouldArchive: true, rawTokens: 1758, thresholdTokens: 1300 } },
  { fill: "汉", chars: 8000, expected: { shouldArchive: true, rawTokens: 2008, thresholdTokens: 1300 } },
  { fill: "x", chars: 7000, expected: { shouldArchive: true, rawTokens: 1758, thresholdTokens: 1300 } },
  { fill: "x", chars: 7200, expected: { shouldArchive: true, rawTokens: 1808, thresholdTokens: 1300 } },
  { fill: "x", chars: 7500, expected: { shouldArchive: true, rawTokens: 1883, thresholdTokens: 1300 } },
];

for (const item of verifiedIngressGolden) {
  const rawText = item.fill.repeat(item.chars);
  const actual = agyIngress(rawText, 50_000);
  record({
    id: `F-ingress-${item.fill === "汉" ? "cjk" : "ascii"}-${item.chars}`,
    title: `入站归档决策与上游 offload 的计量结果一致 (latest=50000, chars=${item.chars})`,
    construction: `evaluateIngressOffload(toolName='run_command', callId=普通工具调用, rawText='${item.fill}'.repeat(${item.chars}), explicitIsError=false, ingressMinTokens=0, latest=50000)`,
    expected: item.expected,
    actual: {
      shouldArchive: actual.shouldArchive,
      rawTokens: actual.rawTokens,
      thresholdTokens: actual.thresholdTokens,
    },
    detail: `两者 threshold 均为 ${actual.thresholdTokens}；期望侧 rawTokens=${item.expected.rawTokens}，agy 实测 rawTokens=${actual.rawTokens}, previewTokens=${actual.previewTokens}, reason=${actual.reason}。期望来自原版 penro-ingress.js offload + 官方 estimateMessage。`,
  });
}

// Live cross-check of reference goldens when official package dir is given.
if (officialLive) {
  for (const [name, value, golden] of [
    ["asciiWords", officialMessageOfUserText(samples.asciiWords.text), 228],
    ["chinese700", officialMessageOfUserText(samples.chinese700.text), 183],
    ["revHetero", officialMessageOfUserText(samples.cjkEdgeAsciiMiddle.text), 102776],
  ]) {
    record({
      id: "LIVE-golden-" + name,
      title: `用 DSH estimateMessage 复核基准数据 (${name})`,
      construction: "直接 import 传入目录的 @deepseek-ai/dsh-token-meter/lib/types/estimate.js",
      expected: golden,
      actual: value,
      category: "live-golden",
    });
  }

  // Verify official TokenMeter.measure() real replay on native DSH event log built
  // from mixedSurfaceConversation: surface tokens = 2425, baseline kind = estimated.
  const nativeEvents = [];
  for (const ev of mixedProj.events) {
    const m = derivedOfficialMessage(mixedProj, ev);
    if (ev.type === "assistant/message") {
      nativeEvents.push({ seq: nativeEvents.length, type: "step/start", data: { turn: ev.turn, step: 1 } });
      nativeEvents.push({ seq: nativeEvents.length, type: "assistant/message", surfaceOp: "append", data: { turn: ev.turn, step: 1, message: m, stream: [] } });
      nativeEvents.push({ seq: nativeEvents.length, type: "step/end", data: { turn: ev.turn, step: 1 } });
    } else if (ev.type === "user/message") {
      nativeEvents.push({ seq: nativeEvents.length, type: "user/message", surfaceOp: "append", data: m, turn: ev.turn });
    } else {
      nativeEvents.push({ seq: nativeEvents.length, type: "tool/result", surfaceOp: "append", data: { turn: ev.turn, step: 1, message: m } });
    }
  }
  const nativeSession = {
    seq: nativeEvents.length,
    surface: { nodes: nativeEvents.filter((e) => e.surfaceOp).map((e) => e.seq) },
    eventAt: (i) => nativeEvents[i],
  };
  const meter = Object.create(TokenMeterLive.prototype);
  meter.states = new WeakMap();
  meter.ctx = { get: () => undefined };
  const measuredLive = meter.measure(nativeSession);
  record({
    id: "LIVE-official-measure-surface",
    title: "DSH TokenMeter.prototype.measure 对四条消息共计 2425 token",
    construction:
      "将相同的四条消息转为带 surfaceOp='append' 的原生 DSH 事件日志（assistant 外包 step/start、step/end），在官方 TokenMeter 原型对象上调用 measure(session)",
    expected: { totalTokens: 2425, surfaceTokens: 2425, baselineKind: "estimated" },
    actual: {
      totalTokens: measuredLive.totalTokens,
      surfaceTokens: measuredLive.surfaceTokens,
      baselineKind: measuredLive.baseline.kind,
    },
    category: "live-golden",
  });

  // Re-run pinned upstream penro-ingress.js offload with live official
  // estimateMessage to confirm every F-section reference golden independently.
  const referenceVaultPlugin = {
    name: "meter-ref-vault",
    setup(builder) {
      builder.onResolve({ filter: /^\.\/penro-vault\.js$/ }, (args) =>
        args.importer.endsWith("penro-ingress.js")
          ? { path: "meter-stub-vault", namespace: "meter-stub" }
          : null
      );
      builder.onResolve({ filter: /^\.\/shadow\.js$/ }, (args) =>
        args.importer.endsWith("penro-session-file.js")
          ? { path: "meter-stub-shadow", namespace: "meter-stub" }
          : null
      );
      builder.onLoad({ filter: /.*/, namespace: "meter-stub" }, (args) => ({
        contents: args.path === "meter-stub-shadow"
          ? [
              "export function shadowDirectory() { return ''; }",
              "export function directoryIdentity() { return null; }",
              "export function ensureShadowDirIdentity() { return null; }",
              "export function sessionDir() { return ''; }",
              "export function shadowDirLocked() { return false; }",
              "export function shadowFileIdentity() { return null; }",
              "export function tightenCreatedShadow() {}",
            ].join("\n")
          : "export function archiveIngress() { return true; }",
      }));
    },
  };
  const refIngressModule = await bundleTsInMemory("src/upstream/penro-ingress.js", referenceVaultPlugin);
  const liveSmallResults = [];
  for (const rawText of ["short output\nsecond line\n", "x".repeat(4000)]) {
    const res = refIngressModule.offload(
      { stage() {} },
      { name: "run_command", callId: "ref_small", arguments: {}, agent: { session: { id: "ref-sess" } } },
      { content: [{ type: "text", text: rawText }], isError: false },
      {
        ...runtimeBase,
        latest: 0,
        estimate: (text) => officialLive.estimateMessage({ role: "user", content: [{ type: "text", text }] }),
        sealed: () => false,
        log() {},
      },
      settingsBase
    );
    liveSmallResults.push(Boolean(res));
  }
  record({
    id: "LIVE-ingress-small-golden",
    title: "上游入站归档复核 A2 短 ASCII 输出跳过归档的基准结果",
    construction: "同 A2 两个 rawText，latest=0，官方 estimateMessage",
    expected: [false, false],
    actual: liveSmallResults,
    category: "live-golden",
  });

  for (const item of verifiedIngressGolden) {
    const rawText = item.fill.repeat(item.chars);
    const engine = { stage() {} };
    const controller = {
      ...runtimeBase,
      latest: 50_000,
      estimate(text) {
        // The reference implementation runs unmodified. Price the tool
        // alias only on the generated preview, just as AGY does on the wire.
        const priced = text.replace(" — call live_compact_context {", " — call mcp_agy-live-compact_spine_context {");
        return officialLive.estimateMessage({ role: "user", content: [{ type: "text", text: priced }] });
      },
      sealed: () => false,
      log() {},
    };
    const thresholdTokens = computeBashIngressThreshold(
      controller.rates, controller.cacheWriteMultiplier, controller.latest, controller.policy.getCarrySteps(),
      POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS, controller.policy.getOffloadPrior(), POLICY_PRIORS.DEFAULT_READ_HARD_CAP,
    );
    const res = refIngressModule.offload(
      engine,
      { name: "run_command", callId: "ref_" + item.chars, arguments: {}, agent: { session: { id: "ref-sess" } } },
      { content: [{ type: "text", text: rawText }], isError: false },
      controller,
      settingsBase
    );
    record({
      id: `LIVE-ingress-golden-${item.fill === "汉" ? "cjk" : "ascii"}-${item.chars}`,
      title: `用 DSH estimateMessage 和上游 offload 复核入站归档结果 (chars=${item.chars})`,
      construction: `上游 src/upstream/penro-ingress.js offload，controller.estimate 直接调用 ${referencePkgVersion} estimateMessage，latest=50000`,
      expected: item.expected,
      actual: {
        shouldArchive: Boolean(res),
        rawTokens: controller.estimate(rawText),
        thresholdTokens,
      },
      category: "live-golden",
    });
  }
}

// G. Pin the threshold explicitly so adaptive defaults and local KV preservation
// cannot mask a metering regression on either side of the gate.
const store = await openSpineStore(storeDir, 268_435_456);
const cutSettings = loadSettings({
  ...testEnv,
  SPINE_MIN_TOKENS: "20000",
  SPINE_LOCAL_CUT: "1",
  SPINE_MID_TURN: "0",
  SPINE_STAGE_FOLD: "0",
  SPINE_INGRESS_OFFLOAD: "0",
  SPINE_ENGINE: "local",
  SPINE_BILLING_MODE: "metered",
  SPINE_KEEP_ROUNDS: "1",
  SPINE_KEEP_ROUND_TOKENS: "1000",
});

const cutCases = [
  {
    key: "ascii-6000",
    contents: buildToolRoundConversation(6000),
    construction: "12 段 read_file 输出各 6000 个 ASCII 字符",
    officialSurface: 18_463,
  },
  {
    key: "ascii-6600",
    contents: buildToolRoundConversation(6600),
    construction: "12 段 read_file 输出各 6600 个 ASCII 字符",
    officialSurface: 20_263,
  },
  {
    key: "cjk-1100",
    contents: buildToolRoundConversation(1100, { cjk: true }),
    construction: "12 段 read_file 输出各 1100 个汉字",
    officialSurface: 3_763,
  },
];

for (const item of cutCases) {
  const proj = surfaceSession.createGeminiDshSession(item.contents, item.key);
  const officialSurface = officialLive
    ? proj.events.reduce(
        (s, e) => s + officialLive.estimateMessage(derivedOfficialMessage(proj, e)),
        0
      )
    : item.officialSurface;
  const out = applyGeminiLocalCuts(
    { model: "gemini-3-pro", session_id: "verify-" + item.key, request: { contents: item.contents } },
    cutSettings,
    store,
    "/v1internal:streamGenerateContent",
    1_000_000
  );
  const shouldCut = officialSurface >= 20_000;
  record({
    id: (shouldCut ? "G-gate-undertrigger-" : "G-gate-overtrigger-") + item.key,
    title: `按显式 minTokens=20000 决定是否执行本地小切 (${item.key})`,
    construction: item.construction + "，keepRounds=1, keepRoundTokens=1000, engine=local, billingMode=metered",
    expected: { beforeTokens: officialSurface, cut: shouldCut, belowThreshold: !shouldCut },
    actual: {
      beforeTokens: out.beforeTokens,
      cut: out.newCuts > 0,
      belowThreshold: /^below-threshold\(\d+<20000\)$/.test(out.skipReason ?? ""),
    },
    detail: `实测 newCuts=${out.newCuts}, afterTokens=${out.afterTokens}, skipReason=${out.skipReason}。`,
  });
}

const tinyConv = tinyMultiPartConversation();
const tinyProj = surfaceSession.createGeminiDshSession(tinyConv, "tiny");
const tinyOfficialSurface = officialLive
  ? tinyProj.events.reduce(
      (s, e) => s + officialLive.estimateMessage(derivedOfficialMessage(tinyProj, e)),
      0
    )
  : 30_600;
const tinyOut = applyGeminiLocalCuts(
  { model: "gemini-3-pro", session_id: "verify-tiny-reverse", request: { contents: tinyConv } },
  cutSettings,
  store,
  "/v1internal:streamGenerateContent",
  1_000_000
);
record({
  id: "G-gate-undertrigger-reverse-parts",
  title: "多段短文本的输入 token 总数与 DSH 一致",
  construction:
    "150 条 user 消息，每条 40 个 {text:'a'} part",
  expected: tinyOfficialSurface,
  actual: tinyOut.beforeTokens,
  detail: `DSH 输入 token 总数=${tinyOfficialSurface}，planner beforeTokens=${tinyOut.beforeTokens}，各条消息的 token 总数=${tinyProj.measurement.totalTokens}，实测 newCuts=${tinyOut.newCuts}, skipReason=${tinyOut.skipReason}。`,
});

// H. Provider usage anchor in planner totals (DSH TokenMeter.measure usage baseline semantics).
const usageSettings = {
  ...cutSettings,
  localCut: false,
  stageFold: false,
  ingressOffload: false,
  midTurnCut: false,
};
const uContents = buildToolRoundConversation(300, { rounds: 2 });
const uPayload = {
  model: "gemini-3-pro",
  session_id: "verify-usage-anchor",
  request: { contents: uContents },
};
const uFirst = applyGeminiLocalCuts(uPayload, usageSettings, store, "/v1internal:streamGenerateContent", 1_000_000);
const uSessionKey = uFirst.conversationKey;
const uStored = store.getSessionState(uSessionKey, usageSettings.mode);
const uPenro = hydratePenroRuntime(usageSettings, undefined, 1_000_000, 8192, uStored.penroStateJson);
observeProviderUsage(uPenro, 90_000, 500);
uStored.penroStateJson = serializePenroRuntime(uPenro, uFirst.activeModel);
uStored.totalTokensEst = 90_000;
store.upsertSessionState(uStored);
const uSecond = applyGeminiLocalCuts(
  structuredClone(uPayload),
  usageSettings,
  store,
  "/v1internal:streamGenerateContent",
  1_001_000
);
const uAfter = store.getSessionState(uSessionKey, usageSettings.mode);
const uPenroAfter = hydratePenroRuntime(usageSettings, undefined, 1_000_000, 8192, uAfter.penroStateJson);
record({
  id: "H-provider-usage-baseline",
  title: "重复发送相同消息时沿用供应商上报的输入用量作为计量基线",
  construction:
    "关闭入站归档、本地小切和阶段折叠，单独核对计量；先用 applyGeminiLocalCuts 真实请求 buildToolRoundConversation(300,{rounds:2}) 记录 meteredRequest，再对该会话 observeProviderUsage(90000,500) 并落库，最后原样重发相同 contents",
  expected: { totalTokensEst: 90_000, plannerBeforeTokens: 90_000, penroLatest: 90_000 },
  actual: {
    totalTokensEst: uAfter.totalTokensEst,
    plannerBeforeTokens: uSecond.beforeTokens,
    penroLatest: uPenroAfter.latest,
  },
  detail:
    "将用量与 meteredRequest 关联。请求头和前缀匹配且用量有效时，采用供应商上报的输入用量。消息相同时增量为 0。",
});

store.close();
await esbuild.stop();

const passed = checks.filter((c) => c.pass).length;
const failed = checks.length - passed;
writeOut("");
writeOut(`=== 汇总: 共 ${checks.length} 项，通过 ${passed}，差异 ${failed} ===`);
if (failed > 0) {
  writeOut("存在计量/决策差异，退出码 = 1。未通过项 ID:");
  for (const c of checks.filter((x) => !x.pass)) writeOut(`  - ${c.id}`);
}
process.exit(failed > 0 ? 1 : 0);
