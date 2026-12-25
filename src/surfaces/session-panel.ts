/** Self-contained MCP Apps view. Keep the view identifier out of HTML markup. */
export function sessionPanel(viewId: string, hasBridge: boolean): string {
  const encodedId = JSON.stringify(viewId).replace(/</g, "\\u003c");
  const bridge = hasBridge ? `
    <div class="bridge">
      <button type="button" id="bridge-switch" role="switch" aria-checked="false"
              aria-labelledby="bridge-label" aria-describedby="bridge-intro bridge-feedback" disabled>
        <span class="bridge-track" aria-hidden="true"></span>
        <span id="bridge-label">Bridge 请求压缩</span>
        <span id="bridge-state" aria-hidden="true"></span>
      </button>
      <p id="bridge-intro" hidden>开启后，Bridge 会在本机压缩模型请求。插件会为当前 Windows 用户添加登录任务并设置模型地址，关闭或卸载后自动恢复。</p>
      <p id="bridge-feedback" role="status" aria-live="polite">正在读取 Bridge 状态…</p>
    </div>` : "";
  return String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Live Compact</title>
<style id="host-fonts"></style>
<style>
  :root {
    color-scheme: light dark;
    --surface: var(--color-background-primary, light-dark(#fff, #101114));
    --field: var(--color-background-secondary, light-dark(#f8f9fb, #15171b));
    --track: var(--color-background-tertiary, light-dark(#eef0f4, #1e2027));
    --ink: var(--color-text-primary, light-dark(#17191d, #e8ebf0));
    --muted: var(--color-text-secondary, light-dark(#5e6572, #98a0ae));
    --subtle: var(--color-text-tertiary, light-dark(#717887, #858e9e));
    --control-line: var(--color-border-primary, light-dark(#e2e5ec, #262932));
    --line: color-mix(in srgb, var(--control-line) 45%, transparent);
    --hover: color-mix(in srgb, var(--ink) 5%, transparent);
    --selected: color-mix(in srgb, var(--ink) 8.5%, transparent);
    --accent: #3b82f6;
    --focus: var(--color-ring-primary, var(--color-text-info, light-dark(#2563eb, #60a5fa)));
    --success: var(--color-text-success, light-dark(#15803d, #4ade80));
    --warn: var(--color-text-warning, light-dark(#965b06, #fbbf24));
    --error: var(--color-text-danger, light-dark(#dc2626, #f87171));
    --radius: var(--border-radius-sm, 8px);
    --small-radius: var(--border-radius-xs, 6px);
    --small: var(--font-text-sm-size, 12.5px);
    --caption: var(--font-text-xs-size, 12px);
    --medium: var(--font-weight-medium, 500);
    --semibold: var(--font-weight-semibold, 600);
    --mono: var(--font-mono, ui-monospace, "Cascadia Mono", Consolas, monospace);
    --inset: 8px;
    --target: 26px;
    scrollbar-color: color-mix(in srgb, var(--muted) 28%, transparent) transparent;
    scrollbar-width: thin;
  }
  :root[data-theme="light"] { color-scheme: light; }
  :root[data-theme="dark"] { color-scheme: dark; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body {
    margin: 0; background-color: var(--surface); color: var(--ink);
    font-family: var(--font-sans, system-ui, "Segoe UI", "Microsoft YaHei UI", sans-serif);
    font-size: var(--font-text-md-size, 13.5px);
    line-height: var(--font-text-md-line-height, 1.55);
    font-weight: var(--font-weight-normal, 400);
    overflow-wrap: anywhere;
  }
  main { max-width: 888px; margin-inline: auto; padding: 20px 24px 40px; }
  h1, h2, p, dl, dd { margin: 0; }
  h1 { flex: none; font-size: var(--small); font-weight: var(--semibold); }
  h2 { font-size: var(--font-heading-sm-size, 18px); font-weight: var(--semibold); letter-spacing: -.02em; }
  button, input, select { font: inherit; line-height: 1.4; color: inherit; }
  button, summary {
    min-height: var(--target); padding: 0; border: 0; border-radius: var(--radius); background: transparent;
    cursor: pointer; touch-action: manipulation;
  }
  :disabled { cursor: default; opacity: .5; }
  :focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
  .quiet, .reset-field {
    padding: 4px 9px; color: var(--muted); font-size: var(--caption); font-weight: var(--medium);
  }
  .action-button {
    padding: 5px 13px; font-size: var(--caption); font-weight: var(--medium);
    color: white; background-color: var(--accent); border-radius: var(--border-radius-full, 999px);
  }
  .action-button:hover:enabled { filter: brightness(1.1); }
  .quiet:hover:enabled, .reset-field:hover:enabled, summary:hover, .capsule:hover,
  .session-item:hover, .preset-button:hover:enabled { background-color: var(--hover); color: var(--ink); }
  .row-head, .field-top, .target-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  }
  header {
    display: flex; align-items: center; gap: 10px; min-height: 42px; padding: 6px 14px;
    background-color: var(--surface); border-bottom: 1px solid var(--line);
  }
  .bridge {
    margin-bottom: 12px; padding: 12px 16px; border: 1px solid var(--control-line);
    border-radius: var(--border-radius-md, 12px); background-color: var(--field);
  }
  #bridge-switch {
    display: flex; align-items: center; gap: 10px; min-height: 36px; max-width: 100%;
    text-align: left; font-weight: var(--semibold); font-size: var(--font-text-lg-size, 16px);
  }
  .bridge-track {
    display: flex; flex: none; align-items: center; width: 40px; height: 22px; padding: 3px;
    border: 1px solid var(--control-line); border-radius: 22px; background-color: var(--track);
  }
  .bridge-track::before {
    content: ""; width: 14px; height: 14px; border-radius: 50%; background-color: var(--muted);
  }
  #bridge-state { flex: none; font-size: var(--caption); font-weight: var(--medium); color: var(--muted); }
  #bridge-switch:disabled #bridge-state { display: none; }
  #bridge-switch:hover:enabled .bridge-track { border-color: var(--focus); }
  #bridge-switch[aria-checked="true"] .bridge-track { background-color: var(--accent); border-color: var(--accent); }
  #bridge-switch[aria-checked="true"] .bridge-track::before { transform: translateX(18px); background-color: white; }
  #bridge-switch[aria-checked="true"] #bridge-state { color: var(--color-text-info, var(--accent)); }
  #bridge-intro, #bridge-feedback, .hint, .feedback, .empty, .adv-status {
    color: var(--muted); font-size: var(--small); line-height: var(--font-text-sm-line-height, 1.55);
  }
  #bridge-intro, #bridge-feedback:not(:empty) { margin: 4px 0 0 50px; }
  .feedback:not(:empty), .error { margin-top: 10px; }
  .error, #bridge-feedback[data-error="true"], .field-hint[data-invalid="true"] { color: var(--error); font-size: var(--small); }

  .capsule, summary {
    display: flex; align-items: center; gap: 8px; color: var(--muted);
    font-size: var(--small); text-align: left; list-style: none;
  }
  .capsule { min-width: 0; padding: 4px var(--inset); font-variant-numeric: tabular-nums; }
  .dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background-color: var(--muted); }
  .dot[data-state="active"] { background-color: var(--success); }
  .dot[data-state="frozen"] { background-color: var(--warn); }
  .dot[data-state="error"] { background-color: var(--error); }
  .capsule-text, .session-id, .summary-note {
    min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .capsule-text { flex: 1; }
  .capsule[data-frozen="true"] .capsule-text, .badge[data-frozen="true"], .adv-status[data-dirty="true"] { color: var(--warn); }
  .capsule::after, summary::after {
    content: ""; flex: none; width: 6px; height: 6px; margin: 0 4px 0 2px;
    border: solid var(--muted); border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg);
  }
  .capsule[aria-expanded="true"]::after, details[open] > summary::after { transform: translateY(-2px) rotate(45deg); }
  summary::-webkit-details-marker { display: none; }
  summary { padding: 9px var(--inset); margin-inline: calc(-1 * var(--inset)); font-weight: var(--medium); }
  .summary-note { margin-left: auto; color: var(--subtle); font-size: var(--caption); font-weight: normal; }
  #advanced, .adv-group { border-bottom: 1px solid var(--line); }
  #advanced-body { padding: 6px 0 14px 12px; }
  #advanced-groups { margin-top: 10px; border-top: 1px solid var(--line); }
  .adv-group > summary { color: var(--ink); }
  .adv-fields {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(min(220px, 100%), 1fr));
    gap: 14px 18px; padding-block: 8px 16px;
  }
  .field { min-width: 0; }
  .field-top { gap: 2px 8px; margin-bottom: 5px; }
  .field label { font-size: var(--small); font-weight: var(--medium); }
  .reset-field { font-size: var(--caption); padding: 3px 6px; margin-right: -6px; }
  .field input, .field select {
    width: 100%; min-height: 32px; padding: 6px 10px; font-size: var(--small);
    background-color: var(--field); border: 1px solid var(--control-line); border-radius: var(--radius);
  }
  .field input::placeholder { color: var(--muted); }
  .field select option { background-color: var(--field); color: var(--ink); }
  .field :is(input, select):hover { border-color: var(--subtle); }
  .field :is(input, select)[aria-invalid="true"] { border-color: var(--error); outline-color: var(--error); }
  .field-hint { margin-top: 4px; color: var(--muted); font-size: var(--caption); }
  .adv-actions, .controls-row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
  .adv-actions { margin-top: 16px; }
  .adv-status { margin-left: auto; }

  .row-head { margin: 20px -9px 10px 0; }
  #session-count { margin-left: 6px; font-size: var(--caption); color: var(--muted); font-weight: var(--medium); }
  .session-list {
    list-style: none; padding: 0; margin: 0 calc(-1 * var(--inset)); max-height: min(200px, 35dvh);
    overflow-y: auto; scrollbar-width: thin; overscroll-behavior-y: contain;
  }
  .session-item {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    width: 100%; padding: 7px var(--inset); text-align: left; color: var(--muted);
  }
  .session-item:focus-visible { outline-offset: -2px; }
  .session-item[aria-pressed="true"] { background-color: var(--selected); color: var(--ink); }
  .session-id, .target-id { font: var(--small)/1.5 var(--mono); }
  .session-date { flex: none; color: var(--subtle); font-size: var(--caption); font-variant-numeric: tabular-nums; }
  .empty { padding-block: 14px; }
  #detail { margin-top: 18px; padding-top: 18px; border-top: 1px solid var(--line); }
  .target-info { flex: 1 1 250px; min-width: 0; }
  .target-id { display: block; margin-top: 4px; }
  .eyebrow, .current-preset, .stats dt { color: var(--muted); font-size: var(--caption); }
  .badge { margin-left: 10px; font-size: var(--caption); color: var(--success); }
  .preset-row { gap: 10px; margin-block: 18px; }
  .presets {
    display: flex; flex-wrap: wrap; gap: 2px; padding: 2px;
    background-color: var(--field); border: 1px solid var(--line); border-radius: var(--small-radius);
  }
  .preset-button {
    flex: auto; padding: 4px 9px; border-radius: 5px;
    color: var(--muted); font-size: var(--caption); font-weight: var(--medium);
  }
  .presets .preset-button[aria-pressed="true"] {
    background-color: var(--selected); color: var(--ink); font-weight: var(--semibold);
  }
  .current-preset:empty { display: none; }
  .stats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 24px; margin-top: 10px; }
  .stats > div {
    display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between;
    gap: 4px 12px; padding-block: 10px; border-bottom: 1px solid var(--line);
  }
  .stats dd { font-size: var(--small); font-weight: var(--medium); font-variant-numeric: tabular-nums; }
  .totals { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
  .totals > div {
    flex-direction: column; align-items: stretch; padding: 12px 14px;
    background-color: var(--field); border: 1px solid var(--line); border-radius: var(--radius);
  }
  .totals dd { font-size: var(--font-heading-sm-size, 20px); line-height: 1.2; font-weight: var(--semibold); }
  @media (max-width: 640px) {
    main { padding: 16px 14px 32px; }
    .bridge { padding: 10px 12px; }
    #bridge-intro, #bridge-feedback:not(:empty) { margin-left: 0; }
    .totals { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (max-width: 540px) {
    .adv-status { flex-basis: 100%; }
    .presets { flex: 1 1 100%; }
    .preset-button { padding-inline: 6px; }
    .target-info { flex-basis: 100%; }
    .stats:not(.totals) { grid-template-columns: minmax(0, 1fr); }
    .capsule { flex: 1; }
    .capsule-text { white-space: normal; }
  }
  @media (max-width: 360px) {
    .session-item { flex-direction: column; align-items: stretch; gap: 2px; }
    .preset-button { padding-inline: 4px; }
    .totals > div { padding: 10px; }
    .totals dd { font-size: var(--font-text-lg-size, 16px); }
  }
  @media (pointer: coarse) {
    :root { --target: 40px; }
  }
  @media (prefers-reduced-motion: no-preference) {
    button, summary, .bridge-track { transition: background-color .14s ease, color .14s ease; }
    .bridge-track::before, summary::after, .capsule::after { transition: transform .14s ease; }
  }
  @media (forced-colors: active) {
    .bridge-track, .bridge-track::before, .action-button { outline: 1px solid ButtonText; }
    [aria-pressed="true"] { outline: 2px solid Highlight; outline-offset: -2px; }
  }
</style>
</head>
<body>
<header>
  <h1>Live Compact</h1>
  <button id="capsule" class="capsule" type="button" aria-expanded="true" aria-controls="panel">
    <span id="status-dot" class="dot" aria-hidden="true"></span>
    <span id="capsule-text" class="capsule-text">正在连接 AGY…</span>
  </button>
</header>
<main>${bridge}
  <section id="panel" class="panel" aria-label="Live Compact 会话控制面板">
    <details id="advanced" aria-label="高级设置">
      <summary><span>高级设置</span><span id="advanced-badge" class="summary-note">所有会话</span></summary>
      <div id="advanced-body">
        <p class="hint">只保存改动的项。留空或选择“恢复默认”可继承配置。</p>
        <div id="advanced-groups"></div>
        <div class="adv-actions">
          <button id="advanced-save" type="button" class="action-button" disabled>保存设置</button>
          <button id="advanced-discard" type="button" class="quiet" disabled>放弃修改</button>
          <button id="advanced-reload" type="button" class="quiet">刷新</button>
          <span id="advanced-status" class="adv-status" role="status" aria-live="polite">展开后读取…</span>
        </div>
        <p id="advanced-error" class="error" role="alert" hidden></p>
      </div>
    </details>
    <div class="row-head">
      <h2>最近会话<span id="session-count"></span></h2>
      <button id="refresh-sessions" class="quiet" type="button">刷新列表</button>
    </div>
    <ul id="session-list" class="session-list" aria-label="最近会话列表"></ul>
    <p id="sessions-empty" class="empty">正在读取最近会话…</p>
    <section id="detail" aria-label="目标会话状态" hidden>
      <div class="target-bar">
        <div class="target-info">
          <span class="eyebrow">当前会话 ID</span><span id="state-badge" class="badge">读取中</span>
          <code id="target-id" class="target-id"></code>
        </div>
        <div class="controls-row">
          <button id="freeze-toggle" class="action-button" type="button" disabled>暂停压缩</button>
          <button id="refresh-status" class="quiet" type="button" disabled>刷新状态</button>
        </div>
      </div>
      <div class="controls-row preset-row">
        <span class="hint" id="preset-label">压缩策略</span>
        <div class="presets" role="group" aria-labelledby="preset-label">
          <button class="preset-button" type="button" data-preset="latest" title="latest" aria-pressed="false" disabled>自动调节</button>
          <button class="preset-button" type="button" data-preset="paper-v1" title="paper-v1" aria-pressed="false" disabled>论文基准</button>
          <button class="preset-button" type="button" data-preset="experimental" title="experimental" aria-pressed="false" disabled>实验功能</button>
        </div>
        <span id="current-preset" class="current-preset"></span>
      </div>
      <dl class="stats totals">
        <div><dt>当前用量</dt><dd id="stat-active">—</dd></div>
        <div><dt>峰值</dt><dd id="stat-peak">—</dd></div>
        <div><dt>预计节省（token）</dt><dd id="stat-saved">—</dd></div>
        <div><dt>缓存命中率</dt><dd id="stat-cache">—</dd></div>
      </dl>
      <dl class="stats">
        <div><dt>上下文窗口</dt><dd id="stat-window">—</dd></div>
        <div><dt>入站归档</dt><dd id="stat-offloads">—</dd></div>
        <div><dt>本地小切</dt><dd id="stat-cuts">—</dd></div>
        <div><dt>阶段折叠</dt><dd id="stat-folds">—</dd></div>
        <div><dt>原生压缩</dt><dd id="stat-native">—</dd></div>
        <div><dt title="τ / offload_q">复用间隔（步） / 预计回读概率</dt><dd id="stat-policy">—</dd></div>
      </dl>
    </section>
    <p id="feedback" class="feedback" role="status" aria-live="polite"></p>
    <p id="error" class="error" role="alert" hidden></p>
  </section>
</main>
<script>
"use strict";
const viewId = ${encodedId};
const POLICY_LABELS = { latest: "自动调节", "paper-v1": "论文基准", experimental: "实验功能" };
const PRESETS = Object.keys(POLICY_LABELS);
function policyName(preset) {
  return PRESETS.includes(preset) ? POLICY_LABELS[preset] : preset;
}
const ADVANCED_GROUPS = [
  { id: "archive", title: "入站归档与阶段折叠", keys: [
    ["ingressOffload", "大结果入站归档", "bool", true, "独立控制大工具结果的入站归档"],
    ["ingressMinTokens", "工具结果归档附加下限", "int", 0, "默认 0，由 Penro 动态计算"],
    ["stageFold", "阶段折叠", "bool", true, "独立控制 Penro 阶段折叠"],
    ["penroPreset", "Penro 预设", "select", "latest", "默认 latest。会话预设优先于此设置。", PRESETS.map(preset => [preset, preset])],
    ["activeWorkHysteresis", "活跃工作触发倍率", "float", 2, "输入正数，默认 2。paper-v1 固定为 2。"],
    ["foldConservatism", "折叠保守程度", "conservatism", "auto", "选择自动、轻度、标准，或输入大于 0 的自定义倍率。"],
  ]},
  { id: "limits", title: "小切限制与冷却", keys: [
    ["chunkMin", "一刀最小 token", "int", 1000, "不小于 0，默认 1000"],
    ["chunkMax", "一刀最大 token", "int", 32000, "不小于 1，默认 32000"],
    ["turnEndMinGain", "轮末批次净减下限", "int", 0, "默认 0 关闭。本地和云端均在窗口有余量且预计重写量大于净减量时推迟。"],
    ["keepRoundTokens", "收尾停止线", "int", 32000, "不小于 0，默认 32000"],
    ["bigGate", "绝对停切线", "int", 650000, "不小于 1，默认 650000"],
    ["cooldownMs", "官方压缩后冷却 ms", "int", 0, "默认 0，仅跳过一次"],
  ]},
  { id: "summary", title: "大压缩与重试", keys: [
    ["thresholdRatio", "官方大压缩触发比例", "ratio", 0.82, "大于 0 且小于 1。AGY 决定原生压缩时机。此处用于判断摘要输入是否需要精简，默认 0.82"],
    ["headroomTokens", "官方大压缩预留", "int", 65536, "用于判断窗口余量"],
    ["retainTokens", "官方大压缩保留", "int", 8192, "按 token 限制，保留完整的近期对话轮次"],
    ["maxOverflowRetries", "上溢重试次数", "retry", 1, "AGY 生成请求超窗重试：关闭或重试 1 次", [["0","关闭"],["1","重试 1 次（默认）"]]],
  ]},
];
const SPECS = Object.fromEntries(ADVANCED_GROUPS.flatMap(group => group.keys.map(spec => [spec[0], spec])));
const $ = id => document.getElementById(id);
const bridgeToggle = $("bridge-switch");
const bridgeFeedback = $("bridge-feedback");
const capsule = $("capsule"), capsuleText = $("capsule-text"), statusDot = $("status-dot");
const sessionList = $("session-list"), sessionsEmpty = $("sessions-empty"), refreshSessionsButton = $("refresh-sessions");
const detail = $("detail"), targetIdEl = $("target-id"), stateBadge = $("state-badge");
const freezeButton = $("freeze-toggle"), refreshStatusButton = $("refresh-status"), currentPresetEl = $("current-preset");
const presetButtons = Array.from(document.querySelectorAll("[data-preset]"));
const feedback = $("feedback"), errorBox = $("error");
const statEls = Object.fromEntries(["active","peak","saved","cache","offloads","cuts","folds","native","policy","window"].map(k => [k, $("stat-" + k)]));
const advancedEl = $("advanced"), advancedGroupsEl = $("advanced-groups"), advancedStatusEl = $("advanced-status"), advancedErrorEl = $("advanced-error");
const advancedBadge = $("advanced-badge"), saveAdvancedButton = $("advanced-save"), discardAdvancedButton = $("advanced-discard"), reloadAdvancedButton = $("advanced-reload");
const integerFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 });
const dateFormat = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });

const requests = new Map(), sessionButtons = new Map(), fieldControls = new Map();
let origin = "*", sequence = 0, connected = false, panelOpen = true;
let sessions = [], sessionSignature = "", listGeneration = 0, listLoading = false;
let selectedId = "", targetEpoch = 0, statusGeneration = 0, readInFlight = null, writeInFlight = null, statusData = null, pollTicks = 0;
let prefRevision = "", prefValues = {}, draft = {}, prefLoaded = false, prefLoading = false, prefSaving = false, prefGeneration = 0, prefTimer = null;

function send(message) { window.parent.postMessage({ jsonrpc: "2.0", ...message }, origin); }
function request(method, params) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { requests.delete(id); reject(new Error("timeout")); }, 35000);
    requests.set(id, { resolve, reject, timer });
    send({ id, method, params });
  });
}
function callTool(args) { return request("tools/call", { name: "session_control", arguments: args }); }

// A focus refresh can race with a click. Only the last request can update the
// switch, and the host checks that the submitted revision still owns it.
let bridgeState, bridgeGeneration = 0, bridgeSaving = false;
async function syncBridge(change = false) {
  if (!bridgeToggle || !connected || bridgeSaving || document.hidden) return;
  if (change && !bridgeState) return;
  const generation = ++bridgeGeneration;
  const args = { viewId };
  if (change) {
    args.enabled = !bridgeState.enabled;
    args.revision = bridgeState.revision;
    bridgeSaving = true;
    bridgeToggle.disabled = true;
    bridgeFeedback.textContent = "正在保存…";
  }
  let retry = false;
  try {
    const result = await request("tools/call", { name: "bridge_switch", arguments: args });
    if (generation !== bridgeGeneration) return;
    const next = result?.structuredContent;
    if (typeof next?.enabled !== "boolean" || typeof next.revision !== "string") throw Error("Invalid switch state");
    bridgeState = next;
    const label = next.enabled ? "已开启" : "已关闭";
    bridgeToggle.setAttribute("aria-checked", String(next.enabled));
    $("bridge-state").textContent = label;
    $("bridge-intro").hidden = next.enabled;
    bridgeFeedback.dataset.error = String(!!result.isError);
    const message = next.message || "";
    bridgeFeedback.textContent = message.startsWith(label + "。") ? message.slice(label.length + 1) : message;
  } catch {
    if (generation !== bridgeGeneration) return;
    retry = change;
    bridgeState = undefined;
    bridgeFeedback.dataset.error = "true";
    bridgeFeedback.textContent = retry ? "正在重新确认 Bridge 状态…" : "暂时无法读取 Bridge 状态。";
  } finally {
    if (generation === bridgeGeneration) {
      bridgeSaving = false;
      bridgeToggle.disabled = !bridgeState;
      if (retry) void syncBridge();
    }
  }
}
bridgeToggle?.addEventListener("click", event => {
  if (event.isTrusted) void syncBridge(true);
});
function theme(context) {
  const root = document.documentElement;
  if (context?.theme === "light" || context?.theme === "dark") root.dataset.theme = context.theme;
  // Host context notifications can update just a subset of the theme.
  for (const [key, value] of Object.entries(context?.styles?.variables ?? {})) {
    if (typeof value === "string" && /^--(color|font|border-radius)-[a-z0-9-]+$/.test(key)) {
      root.style.setProperty(key, value);
    }
  }
  const fonts = context?.styles?.css?.fonts;
  if (typeof fonts === "string" && $("host-fonts").textContent !== fonts) $("host-fonts").textContent = fonts;
}
function finiteNumber(value) { return typeof value === "number" && Number.isFinite(value); }
function nonNegative(value) { return finiteNumber(value) && value >= 0; }
function formatCompact(value) {
  if (!nonNegative(value)) return "—";
  if (value < 1000) return String(Math.round(value));
  if (value < 1e6) return String(Number((value / 1000).toFixed(1))) + "K";
  return String(Number((value / 1e6).toFixed(1))) + "M";
}
function formatInteger(value) { return nonNegative(value) ? integerFormat.format(Math.round(value)) : "—"; }
function formatRatio(value) { return nonNegative(value) ? String(Number((value * 100).toFixed(1))) + "%" : "—"; }
function formatPolicy(value) { return finiteNumber(value) ? String(Number(value.toFixed(4))) : "—"; }
function shortId(id) { return id.length > 14 ? id.slice(0, 12) + "…" : id; }
function dateMillis(value) { return value > 0 && value < 1e11 ? value * 1000 : value; }
function formatDate(value) {
  const date = new Date(dateMillis(value));
  return Number.isFinite(date.getTime()) ? dateFormat.format(date) : String(value);
}
function toolErrorText(result) {
  const text = result?.content?.find?.(item => item?.type === "text" && item.text)?.text;
  return typeof text === "string" && text.trim() ? text.trim().slice(0, 300) : "";
}
function report(text) { feedback.textContent = text || ""; }
function showError(text) { errorBox.textContent = text || ""; errorBox.hidden = !text; }
function clearError() { showError(""); }
function prefError(text) { advancedErrorEl.textContent = text || ""; advancedErrorEl.hidden = !text; }

function buildAdvancedForm() {
  for (const group of ADVANCED_GROUPS) {
    const box = document.createElement("details"), summary = document.createElement("summary"), meta = document.createElement("span"), fields = document.createElement("div");
    box.className = "adv-group";
    box.dataset.group = group.id;
    meta.className = "summary-note";
    meta.dataset.groupMeta = group.id;
    summary.append(document.createTextNode(group.title), meta);
    fields.className = "adv-fields";
    for (const spec of group.keys) {
      const [name, label, kind, fallback, hint, options] = spec;
      const wrap = document.createElement("div"), top = document.createElement("div"), labelEl = document.createElement("label");
      const reset = document.createElement("button"), hintEl = document.createElement("p");
      wrap.className = "field";
      top.className = "field-top";
      labelEl.htmlFor = "pref-" + name;
      labelEl.textContent = label;
      reset.type = "button";
      reset.className = "reset-field";
      reset.textContent = "恢复默认";
      reset.dataset.resetField = name;
      reset.setAttribute("aria-label", label + "：恢复默认");
      hintEl.className = "field-hint";
      hintEl.id = "pref-hint-" + name;
      let control, custom;
      if (kind === "select" || kind === "retry" || kind === "bool" || kind === "conservatism") {
        control = document.createElement("select");
        const entries = kind === "bool" ? [["true", "开启"], ["false", "关闭"]]
          : kind === "conservatism" ? [["auto", "auto（自动）"], ["light", "light（轻度）"], ["standard", "standard（标准）"], ["custom", "自定义倍率"]]
          : options;
        for (const [value, text] of [["", "继承默认"], ...entries]) {
          const option = document.createElement("option");
          option.value = value; option.textContent = text;
          control.append(option);
        }
      } else {
        control = document.createElement("input");
        control.type = "number";
        control.step = kind === "ratio" || kind === "float" ? "any" : "1";
        if (kind !== "ratio" && kind !== "float" && kind !== "conservatism") control.min = name === "chunkMax" || name === "bigGate" ? "1" : "0";
        control.placeholder = "继承（默认 " + fallback + "）";
      }
      control.id = "pref-" + name;
      control.dataset.prefKey = name;
      control.setAttribute("aria-describedby", hintEl.id);
      const syncCustom = () => {
        if (!custom) return;
        custom.hidden = control.value !== "custom";
      };
      control.addEventListener(control.tagName === "SELECT" ? "change" : "input", () => {
        syncCustom();
        draft[name] = custom && control.value === "custom" ? "custom:" + custom.value : control.value;
        renderAdvanced();
        if (custom && control.value === "custom") custom.focus();
      });
      reset.addEventListener("click", event => {
        if (!event.isTrusted || prefSaving) return;
        draft[name] = "";
        syncField(name);
        renderAdvanced();
      });
      if (kind === "conservatism") {
        custom = document.createElement("input");
        custom.type = "number"; custom.min = "0"; custom.step = "any";
        custom.placeholder = "正数倍率"; custom.className = "custom-input";
        custom.style.marginTop = "4px";
        custom.setAttribute("aria-label", label + "自定义倍率");
        custom.addEventListener("input", () => {
          draft[name] = custom.value.trim() === "" ? "" : "custom:" + custom.value;
          renderAdvanced();
        });
        wrap.append(control, custom);
      } else {
        wrap.append(control);
      }
      top.append(labelEl, reset);
      hintEl.textContent = hint;
      wrap.prepend(top);
      wrap.append(hintEl);
      fields.append(wrap);
      fieldControls.set(name, { spec, control, custom, reset, hintEl, hint });
    }
    box.append(summary, fields);
    advancedGroupsEl.append(box);
  }
}

function parseField(name) {
  const spec = SPECS[name];
  const kind = spec[2], raw = draft[name];
  const hasSaved = Object.hasOwn(prefValues, name);
  const saved = hasSaved ? prefValues[name] : undefined;
  if (raw === undefined) return { value: saved, dirty: false };
  if (raw === "") return { value: null, dirty: hasSaved };
  let value;
  if (kind === "bool") value = raw === "true" ? true : raw === "false" ? false : undefined;
  else if (kind === "select") value = ["latest", "paper-v1", "experimental"].includes(raw) ? raw : undefined;
  else if (kind === "retry") value = raw === "0" || raw === "1" ? Number(raw) : undefined;
  else if (kind === "conservatism" && (raw === "auto" || raw === "light" || raw === "standard")) value = raw;
  else {
    const text = String(raw).replace(/^custom:/, "").trim();
    const num = Number(text);
    if (!text || !Number.isFinite(num)) value = undefined;
    else if (kind === "float" || kind === "conservatism") value = num > 0 ? num : undefined;
    else if (kind === "ratio") value = num > 0 && num < 1 ? num : undefined;
    else if (kind === "int") value = Number.isSafeInteger(num) && num >= (name === "chunkMax" || name === "bigGate" ? 1 : 0) ? num : undefined;
  }
  if (value === undefined) return { invalid: true, dirty: true };
  return { value, dirty: value !== saved };
}

function syncField(name) {
  const { spec, control, custom } = fieldControls.get(name);
  const kind = spec[2];
  const raw = draft[name];
  const saved = Object.hasOwn(prefValues, name) ? prefValues[name] : undefined;
  const shown = raw !== undefined ? String(raw)
    : saved !== undefined ? String(saved)
    : "";
  if (kind === "conservatism") {
    const clean = shown.replace(/^custom:/, "");
    const named = clean === "" || ["auto", "light", "standard"].includes(clean);
    control.value = named ? clean : "custom";
    custom.hidden = control.value !== "custom";
    custom.value = named ? "" : clean;
  } else {
    control.value = shown === "vnext" && kind === "select" ? "latest" : shown;
  }
}

function renderAdvanced() {
  const disabled = !connected || !prefLoaded || prefSaving;
  let dirtyCount = 0, invalidCount = 0;
  for (const group of ADVANCED_GROUPS) {
    let groupDirty = 0;
    for (const spec of group.keys) {
      if (parseField(spec[0]).dirty) groupDirty += 1;
    }
    const meta = advancedGroupsEl.querySelector('[data-group-meta="' + group.id + '"]');
    if (meta) meta.textContent = groupDirty ? groupDirty + " 项未保存" : "";
  }
  for (const [name, refs] of fieldControls) {
    const result = parseField(name);
    if (result.dirty) dirtyCount += 1;
    if (result.invalid) invalidCount += 1;
    const bad = !!result.invalid;
    refs.control.setAttribute("aria-invalid", String(bad));
    refs.control.disabled = disabled;
    refs.reset.disabled = disabled;
    if (refs.custom) refs.custom.disabled = disabled;
    refs.hintEl.dataset.invalid = String(bad);
    refs.hintEl.textContent = bad ? "输入无效：" + refs.hint : refs.hint;
  }
  if (!prefSaving) {
    for (const [name] of fieldControls) {
      if (document.activeElement !== fieldControls.get(name).control && document.activeElement !== fieldControls.get(name).custom) syncField(name);
    }
  }
  saveAdvancedButton.disabled = disabled || !dirtyCount || invalidCount > 0;
  discardAdvancedButton.disabled = !prefLoaded || prefSaving || dirtyCount === 0;
  reloadAdvancedButton.disabled = !connected || prefLoading || prefSaving;
  advancedStatusEl.dataset.dirty = String(dirtyCount > 0);
  advancedBadge.textContent = invalidCount ? "有无效项" : dirtyCount ? dirtyCount + " 项待保存" : "所有会话";
  if (prefSaving) advancedStatusEl.textContent = "保存中…";
  else if (prefLoading && !prefLoaded) advancedStatusEl.textContent = "读取中…";
  else if (invalidCount) advancedStatusEl.textContent = "请修正无效项";
  else if (dirtyCount) advancedStatusEl.textContent = dirtyCount + " 项未保存";
  else if (prefLoaded) advancedStatusEl.textContent = prefErrorText;
}
let prefErrorText = "";

function parsePrefs(result) {
  const data = result?.structuredContent;
  if (!data || typeof data.revision !== "string" || !data.values || typeof data.values !== "object" || Array.isArray(data.values)) return null;
  const values = {};
  for (const key of Object.keys(SPECS)) {
    const value = data.values[key];
    if (typeof value === "boolean" || typeof value === "string" || finiteNumber(value)) values[key] = value;
  }
  return { revision: data.revision, values };
}

async function loadPreferences(force = false) {
  if (!connected || prefSaving || (!force && prefLoading)) return;
  const gen = ++prefGeneration;
  prefErrorText = "";
  prefError("");
  prefLoading = true;
  renderAdvanced();
  try {
    const result = await callTool({ viewId, action: "preferences" });
    if (gen !== prefGeneration || !connected || prefSaving) return;
    const next = parsePrefs(result);
    if (result?.isError || !next) {
      prefError(toolErrorText(result) || "无法读取高级设置，请点击“刷新”重试。");
      return;
    }
    const changedExternally = prefLoaded && next.revision !== prefRevision;
    prefRevision = next.revision;
    prefValues = next.values;
    for (const name of Object.keys(draft)) {
      const parsed = parseField(name);
      if (!parsed.invalid && !parsed.dirty) delete draft[name];
    }
    for (const name of fieldControls.keys()) syncField(name);
    prefLoaded = true;
    if (changedExternally && Object.keys(draft).length) {
      prefError("配置已在外部更新，已保留你的未保存修改，请核对后再保存。");
    }
  } catch {
    if (gen === prefGeneration && !prefSaving) prefError("读取高级设置超时或失败，请点击“刷新”。");
  } finally {
    if (gen === prefGeneration) {
      prefLoading = false;
      renderAdvanced();
    }
  }
}

async function savePreferences() {
  if (!connected || !prefLoaded || prefSaving || prefLoading) return;
  const changes = {};
  for (const name of Object.keys(draft)) {
    const parsed = parseField(name);
    if (parsed.invalid) { prefError("请检查标红的无效设置项。"); renderAdvanced(); return; }
    if (parsed.dirty) changes[name] = parsed.value;
  }
  if (!Object.keys(changes).length) { draft = {}; renderAdvanced(); return; }
  prefSaving = true;
  prefError("");
  renderAdvanced();
  const gen = ++prefGeneration;
  try {
    const result = await callTool({ viewId, action: "preferences", revision: prefRevision, changes });
    if (gen !== prefGeneration || !connected) return;
    const next = parsePrefs(result);
    if (result?.isError || !next) {
      prefError(toolErrorText(result) || "保存失败（配置可能已变化），修改已保留。可点击“重新读取”后再保存。");
      return;
    }
    prefRevision = next.revision;
    prefValues = next.values;
    draft = {};
    for (const name of fieldControls.keys()) syncField(name);
    prefErrorText = "已保存全部改动。";
    prefError("");
  } catch {
    if (gen === prefGeneration) prefError("保存超时或失败，修改已保留，请重试。");
  } finally {
    if (gen === prefGeneration) {
      prefSaving = false;
      renderAdvanced();
    }
  }
}

function parseStatus(value, expectedId) {
  if (!value || typeof value !== "object" || value.sessionId !== expectedId) return null;
  if (typeof value.preset !== "string" || !value.preset || typeof value.frozen !== "boolean") return null;
  for (const key of ["activeTokens","peakTokens","savedTokens","offloads","cuts","folds","nativeCompactions","window"]) {
    if (!nonNegative(value[key])) return null;
  }
  if (value.cacheHitRate !== null && !nonNegative(value.cacheHitRate)) return null;
  return finiteNumber(value.tau) && finiteNumber(value.offload_q) ? value : null;
}

function renderSessionSelection() {
  for (const [id, button] of sessionButtons) button.setAttribute("aria-pressed", String(id === selectedId));
}
function renderSessionList() {
  refreshSessionsButton.disabled = !connected || listLoading;
  $("session-count").textContent = sessions.length ? String(sessions.length) : "";
  sessionsEmpty.hidden = sessions.length > 0;
  sessionsEmpty.textContent = listLoading ? "正在读取最近会话…" : connected ? "暂无最近会话。" : "等待连接 AGY…";
  const signature = sessions.map(item => item.sessionId + "\n" + item.updatedAt).join("\n");
  if (signature === sessionSignature) { renderSessionSelection(); return; }
  sessionSignature = signature;
  const focused = sessionButtons.size && sessionList.contains(document.activeElement) ? document.activeElement?.dataset?.sessionId : undefined;
  sessionButtons.clear();
  sessionList.textContent = "";
  for (const item of sessions) {
    const li = document.createElement("li"), button = document.createElement("button"), idSpan = document.createElement("span"), time = document.createElement("time");
    const label = formatDate(item.updatedAt);
    button.type = "button"; button.className = "session-item"; button.dataset.sessionId = item.sessionId;
    button.title = item.sessionId + " · " + label;
    button.setAttribute("aria-label", "选择会话 " + item.sessionId + "，更新于 " + label);
    button.setAttribute("aria-pressed", String(item.sessionId === selectedId));
    idSpan.className = "session-id"; idSpan.textContent = item.sessionId;
    time.className = "session-date"; time.textContent = label;
    const ms = dateMillis(item.updatedAt);
    if (Number.isFinite(new Date(ms).getTime())) time.dateTime = new Date(ms).toISOString();
    button.addEventListener("click", event => {
      if (event.isTrusted && connected) selectSession(item.sessionId);
    });
    button.append(idSpan, time);
    li.append(button); sessionList.append(li); sessionButtons.set(item.sessionId, button);
    if (item.sessionId === focused) button.focus();
  }
}

function renderStatus() {
  detail.hidden = !selectedId;
  capsule.dataset.frozen = String(!!statusData?.frozen && !!selectedId);
  if (!selectedId) {
    statusDot.dataset.state = errorBox.hidden ? "" : "error";
    capsuleText.textContent = connected ? "会话控制" : "正在连接 AGY…";
    if (connected && sessions.length) capsuleText.textContent = panelOpen
      ? "选择会话以查看用量或调整压缩策略"
      : "最近会话（" + sessions.length + "）";
    capsule.setAttribute("aria-label", capsuleText.textContent + "，" + (panelOpen ? "收起面板" : "展开面板"));
    return;
  }
  targetIdEl.textContent = selectedId; targetIdEl.title = selectedId;
  const busy = !!writeInFlight, usable = !!statusData && statusData.sessionId === selectedId;
  freezeButton.disabled = !connected || !usable || busy;
  refreshStatusButton.disabled = !connected || busy || !!readInFlight;
  freezeButton.textContent = usable ? (statusData.frozen ? "恢复压缩" : "暂停压缩") : "读取状态…";
  freezeButton.setAttribute("aria-label", (usable && statusData.frozen ? "恢复会话压缩 " : "暂停会话压缩 ") + selectedId);
  stateBadge.textContent = usable ? (statusData.frozen ? "已暂停" : "运行中") : "读取中";
  stateBadge.dataset.frozen = String(usable && statusData.frozen);
  for (const button of presetButtons) {
    button.disabled = !connected || !usable || busy;
    button.setAttribute("aria-pressed", String(usable && statusData.preset === button.dataset.preset));
  }
  currentPresetEl.textContent = usable && !PRESETS.includes(statusData.preset) ? "当前：" + policyName(statusData.preset) : "";
  statEls.active.textContent = usable ? formatInteger(statusData.activeTokens) : "—";
  statEls.peak.textContent = usable ? formatInteger(statusData.peakTokens) : "—";
  statEls.saved.textContent = usable ? formatInteger(statusData.savedTokens) : "—";
  statEls.cache.textContent = usable ? formatRatio(statusData.cacheHitRate) : "—";
  statEls.offloads.textContent = usable ? formatInteger(statusData.offloads) : "—";
  statEls.cuts.textContent = usable ? formatInteger(statusData.cuts) : "—";
  statEls.folds.textContent = usable ? formatInteger(statusData.folds) : "—";
  statEls.native.textContent = usable ? formatInteger(statusData.nativeCompactions) : "—";
  statEls.policy.textContent = usable ? formatPolicy(statusData.tau) + " / " + formatPolicy(statusData.offload_q) : "—";
  statEls.window.textContent = usable ? formatInteger(statusData.window) : "—";
  const summary = usable
    ? shortId(selectedId) + " · " + formatCompact(statusData.activeTokens) + "/" + formatCompact(statusData.peakTokens) + " · −" + formatCompact(statusData.savedTokens) + " · 缓存 " + formatRatio(statusData.cacheHitRate) + (statusData.frozen ? " · 已暂停" : "")
    : shortId(selectedId) + " · 正在读取状态…";
  statusDot.dataset.state = !errorBox.hidden ? "error" : usable ? (statusData.frozen ? "frozen" : "active") : "";
  capsuleText.textContent = summary;
  capsule.title = selectedId + (usable ? " · 压缩策略 " + policyName(statusData.preset) : "");
  capsule.setAttribute("aria-label", "Live Compact " + summary + "，" + (panelOpen ? "收起面板" : "展开面板"));
}
function renderAll() { renderSessionList(); renderStatus(); renderAdvanced(); }

function selectSession(sessionId) {
  if (typeof sessionId !== "string" || !sessionId || sessionId === selectedId) {
    clearError(); void fetchStatus(); return;
  }
  selectedId = sessionId;
  targetEpoch += 1; statusGeneration += 1;
  readInFlight = null; writeInFlight = null; statusData = null;
  clearError(); report("正在读取所选会话状态…");
  renderAll();
  void fetchStatus();
}

async function loadSessions(quiet = false) {
  if (!connected || (listLoading && quiet)) return;
  const gen = ++listGeneration;
  listLoading = true; renderSessionList();
  try {
    const result = await callTool({ viewId });
    if (gen !== listGeneration || !connected) return;
    if (result?.isError || !Array.isArray(result?.structuredContent?.sessions)) {
      if (!quiet) showError(toolErrorText(result) || "无法读取最近会话列表。");
      if (!sessions.length) report("");
      return;
    }
    sessions = result.structuredContent.sessions
      .filter(item => item && typeof item.sessionId === "string" && item.sessionId.length > 0 && nonNegative(item.updatedAt))
      .map(item => ({ sessionId: item.sessionId, updatedAt: item.updatedAt }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    if (!quiet) clearError();
    if (selectedId && !sessions.some(item => item.sessionId === selectedId) && !quiet) report("当前目标不在最近会话列表中，仍可查看其状态。");
  } catch {
    if (gen === listGeneration && !quiet) showError("无法读取最近会话，请点击“刷新列表”重试。");
  } finally {
    if (gen === listGeneration) { listLoading = false; renderAll(); }
  }
}

async function fetchStatus() {
  if (!connected || !selectedId || writeInFlight || readInFlight || document.hidden) return;
  const req = { id: selectedId, epoch: targetEpoch, gen: ++statusGeneration };
  readInFlight = req; renderStatus();
  try {
    const result = await callTool({ viewId, sessionId: req.id, action: "status" });
    if (readInFlight !== req || req.epoch !== targetEpoch || req.id !== selectedId || req.gen !== statusGeneration) return;
    const next = result?.isError ? null : parseStatus(result?.structuredContent, req.id);
    if (!next) {
      showError(toolErrorText(result) || "无法读取该会话的状态，请稍后重试。");
      renderStatus();
      return;
    }
    if (!statusData || statusData.frozen !== next.frozen || statusData.preset !== next.preset ||
        feedback.textContent === "正在刷新状态…") report("");
    statusData = next;
    clearError();
  } catch {
    if (readInFlight === req && req.epoch === targetEpoch && req.id === selectedId) showError("读取会话状态超时或失败，请点击“刷新状态”重试。");
  } finally {
    if (readInFlight === req) { readInFlight = null; renderStatus(); }
  }
}

async function sendAction(action, preset) {
  if (!connected || !selectedId || !statusData || writeInFlight || document.hidden) return;
  if (action === "preset" ? !PRESETS.includes(preset) : action !== "freeze" && action !== "unfreeze") return;
  const write = { sessionId: selectedId, epoch: targetEpoch, action, preset };
  writeInFlight = write; statusGeneration += 1; readInFlight = null;
  clearError(); report("正在提交更改…"); renderStatus();
  try {
    const args = { viewId, sessionId: write.sessionId, action };
    if (action === "preset") args.preset = preset;
    const result = await callTool(args);
    if (writeInFlight !== write || write.epoch !== targetEpoch || selectedId !== write.sessionId) return;
    const next = result?.isError ? null : parseStatus(result?.structuredContent, write.sessionId);
    if (!next) showError(toolErrorText(result) || "更改未完成，正在重新读取当前状态。");
    else {
      statusData = next; statusGeneration += 1;
      report(action === "preset" ? "已切换压缩策略为 " + policyName(next.preset) : next.frozen ? "已暂停该会话的压缩。" : "已恢复该会话的压缩。");
    }
  } catch {
    if (writeInFlight === write && write.epoch === targetEpoch && selectedId === write.sessionId) showError("未能确认更改结果，正在重新读取当前状态。");
  } finally {
    if (writeInFlight === write) { writeInFlight = null; renderStatus(); void fetchStatus(); }
  }
}

window.addEventListener("message", event => {
  if (event.source !== window.parent || window.parent === window) return;
  if (origin !== "*" && event.origin !== origin) return;
  const data = event.data;
  if (!data || data.jsonrpc !== "2.0") return;
  if (!data.method) {
    const pending = requests.get(data.id);
    if (!pending) return;
    requests.delete(data.id); clearTimeout(pending.timer);
    if (event.origin && event.origin !== "null") origin = event.origin;
    if (data.error) pending.reject(new Error("rpc")); else pending.resolve(data.result);
    return;
  }
  if (data.method === "ping" && data.id != null) send({ id: data.id, result: {} });
  else if (data.method === "ui/notifications/host-context-changed") theme(data.params);
  else if (data.method === "ui/notifications/tool-result" && connected) {
    void syncBridge();
    const next = parsePrefs(data.params);
    if (next && prefLoaded && !prefSaving && next.revision !== prefRevision && Object.keys(draft).length === 0) {
      clearTimeout(prefTimer);
      prefTimer = setTimeout(() => void loadPreferences(), 200);
    }
  }
});

capsule.addEventListener("click", event => {
  if (!event.isTrusted) return;
  panelOpen = !panelOpen;
  capsule.setAttribute("aria-expanded", String(panelOpen));
  $("panel").hidden = !panelOpen;
  renderStatus();
  if (panelOpen) {
    if (!sessions.length && !listLoading) void loadSessions(true);
    if (selectedId && !statusData) void fetchStatus();
  }
});
advancedEl.addEventListener("toggle", () => {
  if (advancedEl.open && !prefLoaded) void loadPreferences();
  renderAdvanced();
});
saveAdvancedButton.addEventListener("click", event => { if (event.isTrusted) void savePreferences(); });
discardAdvancedButton.addEventListener("click", event => {
  if (!event.isTrusted || prefSaving) return;
  draft = {}; prefError("");
  for (const name of fieldControls.keys()) syncField(name);
  renderAdvanced();
});
reloadAdvancedButton.addEventListener("click", event => {
  if (!event.isTrusted) return;
  void loadPreferences(true);
});
refreshSessionsButton.addEventListener("click", event => { if (event.isTrusted && connected) void loadSessions(false); });
refreshStatusButton.addEventListener("click", event => {
  if (event.isTrusted && connected && selectedId) { clearError(); report("正在刷新状态…"); void fetchStatus(); }
});
freezeButton.addEventListener("click", event => {
  if (event.isTrusted && connected && statusData && !writeInFlight && !document.hidden) void sendAction(statusData.frozen ? "unfreeze" : "freeze");
});
for (const button of presetButtons) {
  button.addEventListener("click", event => {
    if (!event.isTrusted || !connected || !statusData || writeInFlight || document.hidden) return;
    const preset = button.dataset.preset;
    if (statusData.preset !== preset) void sendAction("preset", preset);
  });
}
window.addEventListener("focus", () => {
  void syncBridge();
  if (!connected || document.hidden || !panelOpen) return;
  if (selectedId) void fetchStatus();
  if (advancedEl.open && !prefSaving && Object.keys(draft).length === 0) void loadPreferences(true);
});
document.addEventListener("visibilitychange", () => {
  void syncBridge();
  if (!connected || document.hidden || !panelOpen) return;
  if (selectedId) void fetchStatus();
  void loadSessions(true);
});
setInterval(() => {
  if (!connected || document.hidden || !panelOpen) return;
  pollTicks += 1;
  if (selectedId) void fetchStatus();
  if (pollTicks % 5 === 0) void loadSessions(true);
}, 4000);

buildAdvancedForm();
renderAdvanced();

async function initialize() {
  const result = await request("ui/initialize", {
    protocolVersion: "2026-01-26", appInfo: { name: "Live Compact", version: "1.3.0" }, appCapabilities: {},
  });
  theme(result.hostContext);
  send({ method: "ui/notifications/initialized", params: {} });
  if (!result.hostCapabilities?.serverTools) {
    report(""); showError("当前视图无法调用 Live Compact 会话控制工具。"); renderAll(); return;
  }
  connected = true;
  renderAll();
  void syncBridge();
  void loadSessions(false);
  void loadPreferences();
}
initialize().catch(() => { report(""); showError("无法连接 AGY，请重新打开面板。"); renderAll(); });
</script>
</body>
</html>`;
}
