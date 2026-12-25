/** Self-contained MCP Apps view. Keep the view identifier out of HTML markup. */
export function sessionPanel(viewId: string): string {
  const encodedId = JSON.stringify(viewId).replace(/</g, "\\u003c");
  return String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Live Compact 会话控制</title>
<style>
  :root {
    color-scheme: light dark;
    font: 13px/1.45 "Inter", "Segoe UI", "Microsoft YaHei UI", sans-serif;
    --surface: light-dark(#ffffff, #1b2021);
    --card: light-dark(#f5f8f7, #232a2b);
    --hover: light-dark(#eaf1ef, #2d3637);
    --ink: light-dark(#1f2a28, #edf4f2);
    --muted: light-dark(#586865, #b3c2bf);
    --line: light-dark(#d7e1de, #394547);
    --accent: light-dark(#08745e, #62d6b4);
    --accent-bg: light-dark(#e3f3ed, #173c32);
    --warn: light-dark(#8a5200, #f3be5c);
    --warn-bg: light-dark(#fff2d6, #3d2e13);
    --error: light-dark(#b32f26, #ffaaa3);
  }
  :root[data-theme="light"] { color-scheme: light; }
  :root[data-theme="dark"] { color-scheme: dark; }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --surface: #1b2021; --card: #232a2b; --hover: #2d3637;
      --ink: #edf4f2; --muted: #b3c2bf; --line: #394547;
      --accent: #62d6b4; --accent-bg: #173c32; --warn: #f3be5c; --warn-bg: #3d2e13;
      --error: #ffaaa3;
    }
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; background: var(--surface); color: var(--ink); }
  main { max-width: 42rem; margin: 0 auto; padding: clamp(8px, 2.5vw, 14px); }
  button, input, select { font: inherit; color: inherit; }
  button { border-radius: 8px; cursor: pointer; touch-action: manipulation; }
  button:disabled, input:disabled, select:disabled { cursor: default; opacity: .55; }
  button:focus-visible, input:focus-visible, select:focus-visible, summary:focus-visible {
    outline: 2px solid var(--accent); outline-offset: 2px;
  }
  .capsule {
    display: flex; align-items: center; gap: 8px; width: 100%; min-height: 36px;
    padding: 6px 11px; text-align: left; background: var(--card);
    border: 1px solid var(--line); border-radius: 999px;
    white-space: nowrap; font-variant-numeric: tabular-nums;
  }
  .capsule:hover { background: var(--hover); }
  .capsule[data-frozen="true"] .capsule-text { color: var(--warn); }
  .dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
  .dot[data-state="active"] { background: var(--accent); }
  .dot[data-state="frozen"] { background: var(--warn); }
  .dot[data-state="error"] { background: var(--error); }
  .capsule-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .chevron { color: var(--muted); font-size: 12px; transition: transform .15s ease; }
  [aria-expanded="false"] .chevron { transform: rotate(-90deg); }
  .panel { margin-top: 10px; padding: 12px; background: var(--surface); border: 1px solid var(--line); border-radius: 12px; }
  .row-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  h1 { margin: 0; font-size: 13px; font-weight: 600; }
  .hint { margin: 4px 0 8px; color: var(--muted); font-size: 12px; }
  .quiet { min-height: 30px; padding: 3px 9px; font-size: 12px; background: transparent; border: 1px solid var(--line); color: var(--muted); }
  .quiet:hover:not(:disabled) { background: var(--hover); color: var(--ink); }
  details { border: 1px solid var(--line); border-radius: 10px; }
  summary { display: flex; align-items: center; gap: 8px; padding: 9px 11px; cursor: pointer; font-weight: 600; list-style: none; }
  summary > .summary-note { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  summary::-webkit-details-marker { display: none; }
  summary::before { content: ""; flex: none; width: 7px; height: 7px; border: solid var(--muted); border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); margin-right: 2px; }
  details[open] > summary { border-bottom: 1px solid var(--line); }
  details[open] > summary::before { transform: rotate(45deg); margin-top: -4px; }
  .summary-note { margin-left: auto; color: var(--muted); font-size: 11px; font-weight: 400; }
  #advanced-body { padding: 10px 11px; }
  .adv-group + .adv-group { margin-top: 10px; }
  .adv-group > summary { padding: 7px 9px; background: var(--card); font-size: 12px; font-weight: 600; }
  .adv-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 12px; padding: 10px 2px 2px; }
  .field { min-width: 0; }
  .field-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 3px; }
  .field label { font-size: 12px; font-weight: 500; }
  .reset-field { padding: 0; border: 0; background: none; color: var(--accent); font-size: 11px; text-decoration: underline; }
  .field input[type="number"], .field input[type="text"], .field select {
    width: 100%; min-height: 31px; padding: 4px 8px; background: var(--card); border: 1px solid var(--line); border-radius: 7px;
  }
  .field select option { background: var(--card); color: var(--ink); }
  .field [aria-invalid="true"] { border-color: var(--error) !important; }
  .field-hint { margin: 3px 0 0; color: var(--muted); font-size: 11px; }
  .field-hint[data-invalid="true"] { color: var(--error); }
  .adv-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
  .adv-status { margin-left: auto; color: var(--muted); font-size: 12px; }
  .adv-status[data-dirty="true"] { color: var(--warn); }
  .session-list { list-style: none; margin: 0; padding: 3px; max-height: 176px; overflow-y: auto; background: var(--card); border: 1px solid var(--line); border-radius: 9px; }
  .session-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; min-height: 34px; padding: 5px 8px; text-align: left; background: transparent; border: 1px solid transparent; }
  .session-item:hover { background: var(--hover); }
  .session-item[aria-pressed="true"] { background: var(--accent-bg); border-color: var(--accent); }
  .session-id { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: "Cascadia Mono", Consolas, monospace; font-size: 12px; }
  .session-date { flex: none; color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
  .empty { margin: 0; padding: 12px 10px; color: var(--muted); font-size: 12px; }
  #detail { margin-top: 12px; padding-top: 11px; border-top: 1px solid var(--line); }
  .target-bar { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
  .eyebrow { display: block; color: var(--muted); font-size: 11px; }
  .target-id { display: block; margin-top: 1px; font-size: 12px; font-family: "Cascadia Mono", Consolas, monospace; overflow-wrap: anywhere; }
  .badge { flex: none; padding: 2px 8px; border-radius: 999px; font-size: 11px; background: var(--accent-bg); color: var(--accent); }
  .badge[data-frozen="true"] { background: var(--warn-bg); color: var(--warn); }
  .controls-row { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; margin-top: 10px; }
  .action-button { min-height: 34px; padding: 5px 12px; font-weight: 600; background: var(--accent); color: var(--surface); border: 1px solid var(--accent); }
  .secondary-button { background: transparent; color: var(--ink); border-color: var(--line); }
  .secondary-button:hover:not(:disabled) { background: var(--hover); }
  .preset-button { min-height: 32px; padding: 4px 10px; font-size: 12px; background: transparent; border: 1px solid var(--line); }
  .preset-button[aria-pressed="true"] { background: var(--accent-bg); border-color: var(--accent); color: var(--accent); font-weight: 600; }
  .current-preset { margin-left: auto; color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
  .stats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; margin: 11px 0 0; }
  .stats > div { min-width: 0; padding: 6px 9px; background: var(--card); border: 1px solid var(--line); border-radius: 8px; }
  .stats dt { color: var(--muted); font-size: 11px; }
  .stats dd { margin: 1px 0 0; font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  .feedback { margin: 9px 0 0; min-height: 1.45em; color: var(--accent); font-size: 12px; overflow-wrap: anywhere; }
  .error { margin: 8px 0 0; color: var(--error); font-size: 12px; overflow-wrap: anywhere; }
  @media (min-width: 480px) { .stats { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
  @media (max-width: 480px) { .adv-fields { grid-template-columns: minmax(0, 1fr); } .current-preset { flex-basis: 100%; margin-left: 0; } .adv-status { margin-left: 0; flex-basis: 100%; } }
  @media (prefers-reduced-motion: reduce) { .chevron { transition: none; } }
</style>
</head>
<body>
<main>
  <button id="capsule" class="capsule" type="button" aria-expanded="true" aria-controls="panel">
    <span id="status-dot" class="dot" aria-hidden="true"></span>
    <span id="capsule-text" class="capsule-text">Live Compact · 正在连接…</span>
    <span class="chevron" aria-hidden="true">▾</span>
  </button>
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
    <div class="row-head" style="margin-top:12px">
      <h1>最近会话</h1>
      <button id="refresh-sessions" class="quiet" type="button">刷新列表</button>
    </div>
    <p class="hint">选择会话，查看用量或调整该会话的压缩策略。</p>
    <ul id="session-list" class="session-list" aria-label="最近会话列表"></ul>
    <p id="sessions-empty" class="empty">正在读取最近会话…</p>
    <section id="detail" aria-label="目标会话状态" hidden>
      <div class="target-bar">
        <div><span class="eyebrow">当前目标会话 ID</span><code id="target-id" class="target-id"></code></div>
        <span id="state-badge" class="badge">读取中</span>
      </div>
      <div class="controls-row">
        <button id="freeze-toggle" class="action-button" type="button" disabled>暂停压缩</button>
        <button id="refresh-status" class="quiet" type="button" disabled>刷新状态</button>
      </div>
      <div class="controls-row" role="group" aria-label="压缩策略">
        <span class="hint" style="margin:0">压缩策略</span>
        <button class="preset-button" type="button" data-preset="latest" title="latest" aria-pressed="false" disabled>自动调节</button>
        <button class="preset-button" type="button" data-preset="paper-v1" title="paper-v1" aria-pressed="false" disabled>论文基准</button>
        <button class="preset-button" type="button" data-preset="experimental" title="experimental" aria-pressed="false" disabled>实验功能</button>
        <span id="current-preset" class="current-preset"></span>
      </div>
      <dl class="stats">
        <div><dt>当前用量</dt><dd id="stat-active">—</dd></div>
        <div><dt>峰值</dt><dd id="stat-peak">—</dd></div>
        <div><dt>预计节省（token）</dt><dd id="stat-saved">—</dd></div>
        <div><dt>缓存命中率</dt><dd id="stat-cache">—</dd></div>
        <div><dt>入站归档</dt><dd id="stat-offloads">—</dd></div>
        <div><dt>本地小切</dt><dd id="stat-cuts">—</dd></div>
        <div><dt>阶段折叠</dt><dd id="stat-folds">—</dd></div>
        <div><dt>原生压缩</dt><dd id="stat-native">—</dd></div>
        <div><dt title="τ / offload_q">复用间隔（步） / 预计回读概率</dt><dd id="stat-policy">—</dd></div>
        <div><dt>上下文窗口</dt><dd id="stat-window">—</dd></div>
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
function theme(context) {
  if (context?.theme === "light" || context?.theme === "dark") document.documentElement.dataset.theme = context.theme;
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
    capsuleText.textContent = connected ? "Live Compact · 请选择目标会话" + (sessions.length ? "（" + sessions.length + " 个最近会话）" : "") : "Live Compact · 正在连接…";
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
  currentPresetEl.textContent = usable ? "当前：" + policyName(statusData.preset) : "";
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
  if (!connected || document.hidden || !panelOpen) return;
  if (selectedId) void fetchStatus();
  if (advancedEl.open && !prefSaving && Object.keys(draft).length === 0) void loadPreferences(true);
});
document.addEventListener("visibilitychange", () => {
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
  connected = true; report("请选择要控制的会话。"); renderAll();
  void loadSessions(false);
  void loadPreferences();
}
initialize().catch(() => { report(""); showError("无法连接 AGY，请重新打开面板。"); renderAll(); });
</script>
</body>
</html>`;
}
