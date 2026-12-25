/** Self-contained MCP Apps view. Keep the view identifier out of HTML markup. */
export function bridgePanel(viewId: string): string {
  const encodedId = JSON.stringify(viewId).replace(/</g, "\\u003c");
  return String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Live Compact</title>
<style>
  :root {
    color-scheme: light dark;
    font: 15px/1.6 "Inter", "Segoe UI", "Microsoft YaHei UI", sans-serif;
    --surface: #fff;
    --ink: #202827;
    --muted: #536360;
    --line: #dce4e2;
    --accent: #08745e;
    --track: #788583;
    --error: #b32f26;
  }
  :root[data-theme="light"] { color-scheme: light; }
  :root[data-theme="dark"] { color-scheme: dark; }
  @supports (color: light-dark(white, black)) {
    :root {
      --surface: light-dark(#fff, #1c2122);
      --ink: light-dark(#202827, #eff5f4);
      --muted: light-dark(#536360, #b1bfbd);
      --line: light-dark(#dce4e2, #394344);
      --accent: light-dark(#08745e, #58d1ac);
      --track: light-dark(#788583, #697676);
      --error: light-dark(#b32f26, #ffaaa3);
    }
  }
  body { margin: 0; background: var(--surface); color: var(--ink); }
  main { max-width: 34rem; margin: 0 auto; padding: clamp(16px, 6vw, 44px); }
  h1 { margin: 0 0 1rem; font-size: 1.42rem; font-weight: 600; }
  .setting {
    display: flex; align-items: center; justify-content: space-between;
    gap: 12px; border-top: 1px solid var(--line); padding: 16px 0 6px;
  }
  #label { font-size: 1.08rem; font-weight: 600; }
  button {
    display: grid; place-items: center; padding: 0; flex: none; width: 50px;
    height: 44px; border: none; background: transparent; cursor: pointer;
    border-radius: 10px; touch-action: manipulation;
  }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  button[aria-disabled="true"] { opacity: .58; cursor: default; }
  .track { width: 46px; height: 26px; background: var(--track); border-radius: 20px; }
  .track::before {
    content: ""; display: block; width: 20px; height: 20px; margin: 3px;
    border-radius: 50%; background: white; box-shadow: 0 1px 3px #0003;
  }
  button[aria-checked="true"] .track { background: var(--accent); }
  button[aria-checked="true"] .track::before { transform: translateX(20px); background: var(--surface); }
  @media (prefers-reduced-motion: no-preference) {
    .track::before { transition: transform .15s ease; }
  }
  @media (forced-colors: active) {
    .track { outline: 1px solid ButtonText; }
    .track::before { outline: 2px solid ButtonText; }
  }
  p { margin: 0; font-size: .93rem; color: var(--muted); overflow-wrap: anywhere; }
  #feedback { margin-top: 12px; color: var(--accent); }
  #feedback[data-error="true"] { color: var(--error); }
</style>
</head>
<body>
<main>
  <h1>Live Compact</h1>
  <div class="setting">
    <span id="label">Bridge</span>
    <button type="button" role="switch" aria-labelledby="label" aria-describedby="intro"
            aria-checked="false" aria-disabled="true"><span class="track"></span></button>
  </div>
  <p id="intro">开启后，Bridge 会在登录 Windows 时自动启动，在本机压缩 AGY 的模型请求。仅为当前用户添加登录任务和模型地址，关闭或卸载时自动恢复。</p>
  <p id="feedback" role="status" aria-live="polite">正在读取状态…</p>
</main>
<script>
"use strict";
const viewId = ${encodedId};
const toggle = document.querySelector("button");
const intro = document.getElementById("intro");
const feedback = document.getElementById("feedback");
const requests = new Map();
let origin = "*";
let sequence = 0;
let connected = false;
let reading = false;
let saving = false;
let generation = 0;
let refreshPending = false;
let state;

function report(text, error = false) {
  feedback.dataset.error = String(error);
  feedback.textContent = text;
}

function send(message) {
  window.parent.postMessage({ jsonrpc: "2.0", ...message }, origin);
}

function request(method, params) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      requests.delete(id);
      reject(new Error("timeout"));
    }, 35000);
    requests.set(id, { resolve, reject, timer });
    send({ id, method, params });
  });
}

function theme(context) {
  if (context?.theme === "light" || context?.theme === "dark") {
    document.documentElement.dataset.theme = context.theme;
  }
}

function render(result, changed = false) {
  const next = result?.structuredContent;
  if (typeof next?.enabled !== "boolean" || typeof next.revision !== "string") return false;
  state = next;
  toggle.setAttribute("aria-checked", String(state.enabled));
  toggle.setAttribute("aria-disabled", String(saving));
  intro.hidden = state.enabled;
  const message = typeof state.message === "string" ? state.message.trim() : "";
  const success = changed ? (state.enabled ? "已开启 Bridge" : "已关闭 Bridge") : "";
  report(message || (result.isError ? "更改未生效，请确认当前状态。" : success), !!result.isError);
  return true;
}

window.addEventListener("message", event => {
  if (event.source !== window.parent || window.parent === window) return;
  if (origin !== "*" && event.origin !== origin) return;
  const data = event.data;
  if (!data || data.jsonrpc !== "2.0") return;
  if (!data.method) {
    const pending = requests.get(data.id);
    if (!pending) return;
    requests.delete(data.id);
    clearTimeout(pending.timer);
    if (event.origin && event.origin !== "null") origin = event.origin;
    if (data.error) pending.reject(new Error("rpc"));
    else pending.resolve(data.result);
    return;
  }
  if (data.method === "ping" && data.id != null) {
    send({ id: data.id, result: {} });
  } else if (data.method === "ui/notifications/host-context-changed") {
    theme(data.params);
  } else if (data.method === "ui/notifications/tool-result" && connected) {
    // A late opening result must not overwrite a more recent switch reply.
    if (!state) render(data.params);
    else if (!saving && data.params?.structuredContent?.revision !== state.revision) refresh();
  }
});

async function syncState(change) {
  // Focusing the frame can start a read immediately before the user's click.
  // Let the click supersede that read; the server still checks the revision.
  const current = ++generation;
  saving = !!change;
  reading = !saving;
  toggle.setAttribute("aria-disabled", String(saving || !state));
  if (change) report("正在保存…");
  try {
    const result = await request("tools/call", {
      name: "bridge_switch",
      arguments: change ? { viewId, ...change } : { viewId }
    });
    if (current !== generation) return;
    if (!render(result, !!change)) throw new Error("invalid state");
  } catch {
    if (current !== generation) return;
    if (change) {
      state = undefined;
      report("尚未确认更改，正在重新读取状态…", true);
      refreshPending = true;
    } else {
      report("暂时无法读取状态，请重新打开面板。", true);
    }
  } finally {
    if (current === generation) {
      saving = reading = false;
      toggle.setAttribute("aria-disabled", String(!state));
      if (refreshPending) {
        refreshPending = false;
        refresh();
      }
    }
  }
}

function refresh() {
  if (!connected || document.hidden) return;
  if (saving) refreshPending = true;
  else if (!reading) void syncState();
}

toggle.addEventListener("click", event => {
  if (!event.isTrusted || !connected || saving || !state || document.hidden) return;
  void syncState({ enabled: !state.enabled, revision: state.revision });
});
window.addEventListener("focus", refresh);
document.addEventListener("visibilitychange", refresh);

async function initialize() {
  const result = await request("ui/initialize", {
    protocolVersion: "2026-01-26",
    appInfo: { name: "Live Compact", version: "1.3.0" },
    appCapabilities: {}
  });
  theme(result.hostContext);
  send({ method: "ui/notifications/initialized", params: {} });
  if (!result.hostCapabilities?.serverTools) {
    report("当前视图无法访问 Bridge 设置。", true);
    return;
  }
  connected = true;
  refresh();
}
initialize().catch(() => report("无法连接 AGY，请重新打开面板。", true));
</script>
</body>
</html>`;
}
