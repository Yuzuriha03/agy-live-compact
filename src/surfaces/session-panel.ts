import { CATALOGS, LOCALE_NATIVE_NAMES } from "../i18n/index.js";
import { ENGINE_VERSION } from "../storage/shadow-db.js";
import { preferenceGroups } from "../config/preferences.js";
import { BOOLEAN_DEFAULTS, NUMBER_MIN, OPTIONS, SELECT_DEFAULTS, settingScript } from "../upstream/client.js";
import { DEFAULTS, ENGINE_DEFAULTS, HYBRID_DEFAULTS } from "../upstream/settings.js";

function scriptData(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/** Self-contained MCP Apps view. Keep the view identifier out of HTML markup. */
export function sessionPanel(viewId: string, hasBridge: boolean): string {
  const encodedId = scriptData(viewId);
  const bridge = hasBridge ? `
    <div class="bridge">
      <button type="button" id="bridge-switch" role="switch" aria-checked="false"
              aria-labelledby="bridge-label" aria-describedby="bridge-intro bridge-feedback bridge-mode bridge-activity" disabled>
        <span class="bridge-track" aria-hidden="true"></span>
        <span id="bridge-label" data-i18n="bridge"></span>
        <span id="bridge-state" aria-hidden="true"></span>
      </button>
      <p id="bridge-intro" data-i18n="bridgeIntro" hidden></p>
      <p id="bridge-feedback" role="status" aria-live="polite"></p>
      <p id="bridge-mode" class="hint"></p>
      <p id="bridge-activity" class="hint"></p>
    </div>` : "";
  return String.raw`<!doctype html>
<html lang="en">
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
  #bridge-state { flex: none; max-width: 35%; font-size: var(--caption); font-weight: var(--medium); color: var(--muted); }
  #bridge-switch:disabled #bridge-state { display: none; }
  #bridge-switch:hover:enabled .bridge-track { border-color: var(--focus); }
  #bridge-switch[aria-checked="true"] .bridge-track { background-color: var(--accent); border-color: var(--accent); }
  #bridge-switch[aria-checked="true"] .bridge-track::before { transform: translateX(18px); background-color: white; }
  #bridge-switch[aria-checked="true"] #bridge-state { color: var(--color-text-info, var(--accent)); }
  #bridge-intro, #bridge-feedback, .hint, .feedback, .empty, .adv-status {
    color: var(--muted); font-size: var(--small); line-height: var(--font-text-sm-line-height, 1.55);
  }
  .bridge p:not(:empty) { margin: 4px 0 0 50px; }
  #bridge-activity[data-shortened="true"] { color: var(--success); }
  .feedback:not(:empty), .error { margin-top: 10px; }
  .error, #bridge-feedback[data-error="true"], .field-hint[data-invalid="true"] { color: var(--error); font-size: var(--small); }

  .capsule, summary {
    display: flex; align-items: center; gap: 8px; color: var(--muted);
    font-size: var(--small); text-align: left; list-style: none;
  }
  .capsule { min-width: 0; padding: 4px var(--inset); font-variant-numeric: tabular-nums; }
  .dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background-color: var(--muted); }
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
  .language-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 20px; margin-bottom: 14px; }
  .language-row > div { flex: 1 1 240px; min-width: 0; }
  .language-row select { flex: 0 1 260px; min-width: 0; }
  .field-top { gap: 2px 8px; margin-bottom: 5px; }
  .field label { font-size: var(--small); font-weight: var(--medium); }
  .field select { text-overflow: ellipsis; }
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
  #fix-field, .summary-note[data-invalid="true"] { color: var(--error); }
  #routes { grid-column: 1 / -1; padding-inline: 12px; border-radius: var(--radius); background: var(--field); }
  #routes[open] { padding-bottom: 10px; }
  #routes-inactive, #disable-session { color: var(--warn); }
  .route-row {
    display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.3fr) auto;
    gap: 4px 10px; align-items: end; margin-block: 10px;
  }
  .route-row input { margin-top: 4px; font-family: var(--mono); background-color: var(--surface); }
  .route-row .error { margin: 0; grid-column: 1 / -1; }
  .route-remove { font-size: 18px; line-height: 1; min-height: 32px; }
  #routes-reset { margin-inline-start: auto; }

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
  .eyebrow, .stats dt { color: var(--muted); font-size: var(--caption); }
  .badge { margin-left: 10px; font-size: var(--caption); color: var(--muted); }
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
  #freeze-toggle::before { content: "Ⅱ"; margin-inline-end: 5px; font-weight: var(--semibold); }
  #freeze-toggle[data-frozen="true"]::before { content: "▶"; }
  #session-advanced { margin-block: 8px; }
  .disable-row { border-top: 1px solid var(--line); padding-top: 8px; margin-top: 10px; }
  .disable-row .hint { flex: 1 1 16em; }
  #session-preview { margin-top: 12px; }
  #step-cache dd { overflow-wrap: anywhere; }
  #agent-cache { margin-top: 12px; }
  #agent-cache .layers { margin-block: 4px; }
  #agent-samples { max-height: 180px; overflow: auto; }
  #agent-samples th { overflow-wrap: anywhere; }
  #freeze-confirmation { margin-top: 10px; padding: 12px; background: var(--field); border-radius: var(--radius); }
  #freeze-confirmation .controls-row { margin-top: 8px; }
  .layers { margin-top: 16px; width: 100%; border-collapse: collapse; font-size: var(--small); }
  .layers caption { text-align: start; font-weight: var(--semibold); }
  .layers th, .layers td { padding-block: 8px; text-align: end; border-bottom: 1px solid var(--line); }
  .layers th { color: var(--muted); font-size: var(--caption); font-weight: var(--medium); }
  .layers th:first-child { text-align: start; }
  .layers td { padding-inline-start: 8px; font-variant-numeric: tabular-nums; }
  .window-meter { flex-basis: 100%; line-height: 1; }
  #window-usage { width: 100%; height: 8px; accent-color: var(--accent); }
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
    .bridge p:not(:empty) { margin-left: 0; }
    .totals { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (max-width: 540px) {
    .route-row { grid-template-columns: minmax(0, 1fr) auto; }
    .route-row label { grid-column: 1; }
    .route-remove { grid-column: 2; grid-row: 1 / 3; align-self: center; }
    .adv-status { flex-basis: 100%; }
    .presets { flex: 1 1 100%; }
    .preset-button { padding-inline: 6px; }
    .target-info { flex-basis: 100%; }
    .stats:not(.totals) { grid-template-columns: minmax(0, 1fr); }
    .capsule { flex: 1; }
    .language-row select { flex-basis: 100%; }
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
    <span id="capsule-text" class="capsule-text"></span>
  </button>
</header>
<main>${bridge}
  <section id="panel" class="panel" data-i18n-aria-label="controls">
    <details id="advanced" data-i18n-aria-label="advanced">
      <summary><span data-i18n="advanced"></span><span id="advanced-badge" class="summary-note"></span></summary>
      <div id="advanced-body">
        <div class="field language-row">
          <div>
            <label for="cfg-ui-locale" data-i18n="language"></label>
            <p id="language-hint" class="field-hint" data-i18n="languageHint"></p>
          </div>
          <select id="cfg-ui-locale" name="uiLocale" aria-describedby="language-hint" disabled>
            <option value="auto" data-i18n="languageAuto"></option>
          </select>
        </div>
        <p class="hint" data-i18n="settingsHint"></p>
        <div id="advanced-groups">
          <details id="routes" class="field">
            <summary id="routes-title"><span data-i18n="statelessResponsesRoutes"></span><span id="routes-count" class="summary-note"></span></summary>
            <p class="field-hint" data-i18n="statelessResponsesRoutesHint"></p>
            <p class="field-hint" id="routes-inactive" role="status" hidden></p>
            <div id="route-rows"></div>
            <div class="controls-row">
              <button type="button" class="quiet" id="routes-add" data-i18n="addRoute" disabled></button>
              <span id="routes-match" class="field-hint" data-i18n="routesMatch"></span>
              <button type="button" class="reset-field" id="routes-reset" data-i18n="reset" disabled></button>
            </div>
          </details>
        </div>
        <div class="adv-actions">
          <button id="advanced-save" type="button" class="action-button" disabled data-i18n="save"></button>
          <button id="advanced-discard" type="button" class="quiet" disabled data-i18n="discard"></button>
          <button id="advanced-reload" type="button" class="quiet" data-i18n="refresh"></button>
          <button id="fix-field" type="button" class="quiet" hidden></button>
          <span id="advanced-status" class="adv-status" role="status" aria-live="polite"></span>
        </div>
        <p id="advanced-error" class="error" role="alert" hidden></p>
      </div>
    </details>
    <div class="row-head">
      <h2><span data-i18n="sessions"></span><span id="session-count"></span></h2>
      <button id="refresh-sessions" class="quiet" type="button" data-i18n="refreshList"></button>
    </div>
    <ul id="session-list" class="session-list" data-i18n-aria-label="sessions"></ul>
    <p id="sessions-empty" class="empty"></p>
    <section id="detail" data-i18n-aria-label="controls" hidden>
      <div class="target-bar">
        <div class="target-info">
          <span class="eyebrow" data-i18n="currentId"></span><span id="state-badge" class="badge"></span>
          <code id="target-id" class="target-id"></code>
        </div>
        <div class="controls-row">
          <button id="session-toggle" class="quiet" type="button" hidden disabled data-i18n="enableSession"></button>
          <button id="freeze-toggle" class="action-button" type="button" aria-controls="freeze-confirmation" aria-expanded="false" disabled></button>
          <button id="refresh-status" class="quiet" type="button" disabled data-i18n="refreshStatus"></button>
        </div>
      </div>
      <p id="session-preview" class="hint" role="status" hidden></p>
      <button id="read-history" type="button" class="quiet" data-i18n="refreshStatus" hidden></button>
      <div id="freeze-confirmation" role="group" aria-labelledby="freeze-prompt" hidden>
        <p id="freeze-prompt" data-i18n="freezePrompt"></p>
        <div class="controls-row">
          <button id="confirm-freeze" class="action-button" type="button" data-i18n="confirmFreeze"></button>
          <button id="cancel-freeze" class="quiet" type="button" data-i18n="cancel"></button>
        </div>
      </div>
      <div id="session-data" hidden>
      <details id="session-advanced">
        <summary id="session-settings"><span data-i18n="sessionAdvanced"></span><span id="current-preset" class="summary-note"></span></summary>
        <div class="controls-row preset-row">
          <span class="hint" id="preset-label" data-i18n="preset"></span>
          <div class="presets" role="group" aria-labelledby="preset-label">
            <button class="preset-button" type="button" data-preset="latest" data-i18n="policyLatest" aria-pressed="false" disabled></button>
            <button class="preset-button" type="button" data-preset="paper-v1" data-i18n="policyPaper" aria-pressed="false" disabled></button>
            <button class="preset-button" type="button" data-preset="experimental" data-i18n="policyExperimental" aria-pressed="false" disabled></button>
          </div>
          <button id="inherit-preset" type="button" class="quiet" hidden></button>
        </div>
        <p class="hint" id="policy-hint"></p>
        <div class="controls-row disable-row" id="disable-row" hidden>
          <button id="disable-session" class="quiet" type="button" disabled aria-describedby="disable-hint" data-i18n="disableSession"></button>
          <p id="disable-hint" class="hint" data-i18n="disableHint"></p>
        </div>
      </details>
      <dl class="stats totals">
        <div><dt data-i18n="active"></dt><dd id="stat-active">—</dd></div>
        <div><dt data-i18n="peak"></dt><dd id="stat-peak">—</dd></div>
        <div><dt data-i18n="savedTokens"></dt><dd id="stat-saved">—</dd></div>
        <div><dt data-i18n="cache"></dt><dd id="stat-cache">—</dd></div>
      </dl>
      <dl class="stats">
        <div><dt data-i18n="estimatedSavings"></dt><dd id="stat-savings">—</dd></div>
        <div><dt data-i18n="cacheSample"></dt><dd id="stat-sample">—</dd></div>
        <div><dt data-i18n="policyMetrics" title="τ / offload_q"></dt><dd id="stat-policy">—</dd></div>
        <div>
          <dt id="window-label" data-i18n="window"></dt><dd id="stat-window">—</dd>
          <dd class="window-meter"><progress id="window-usage" aria-labelledby="window-label" hidden></progress></dd>
        </div>
      </dl>
      <dl class="stats" id="step-cache" hidden>
        <div id="first-cache-row"><dt data-i18n="prefixCache"></dt><dd id="first-cache"></dd></div>
        <div id="compact-cache-row"><dt data-i18n="afterCompact"></dt><dd id="compact-cache"></dd></div>
      </dl>
      <details id="agent-cache" hidden>
        <summary><span data-i18n="childCache"></span><span class="summary-note" id="child-total"></span></summary>
        <div id="agent-samples">
          <table class="layers">
            <thead><tr><th data-i18n="childCache"></th><th data-i18n="prefixCache"></th></tr></thead>
            <tbody id="child-rows"></tbody>
          </table>
        </div>
        <button type="button" class="quiet" id="refresh-children" data-i18n="refreshList"></button>
      </details>
      <table class="layers">
        <caption id="stat-scope"></caption>
        <thead><tr>
          <th scope="col" data-i18n="layer"></th>
          <th scope="col" data-i18n="operationCount"></th>
          <th scope="col" data-i18n="savedTokens"></th>
        </tr></thead>
        <tbody>
          <tr><th scope="row">L1 <span data-i18n="offloads"></span></th><td id="stat-offloads">—</td><td id="saved-offloads">—</td></tr>
          <tr><th scope="row">L2 <span data-i18n="cuts"></span></th><td id="stat-cuts">—</td><td id="saved-cuts">—</td></tr>
          <tr><th scope="row">L3 <span data-i18n="folds"></span></th><td id="stat-folds">—</td><td id="saved-folds">—</td></tr>
          <tr><th scope="row" data-i18n="native"></th><td id="stat-native">—</td><td>—</td></tr>
        </tbody>
      </table>
      </div>
    </section>
    <p id="feedback" class="feedback" role="status" aria-live="polite"></p>
    <p id="error" class="error" role="alert" hidden></p>
  </section>
</main>
<script>
"use strict";
const viewId = ${encodedId};
${settingScript}
const ROUTES = "statelessResponsesRoutes";
const CATALOGS = ${scriptData(CATALOGS)};
const LOCALE_NATIVE_NAMES = ${scriptData(LOCALE_NATIVE_NAMES)};
const POLICY_LABELS = { latest: "policyLatest", "paper-v1": "policyPaper", experimental: "policyExperimental" };
const PRESETS = Object.keys(POLICY_LABELS);
function policyName(preset) {
  return PRESETS.includes(preset) ? t(POLICY_LABELS[preset]) : preset;
}
function modeName(mode) {
  if (mode === "fusion") return t("modeFusion");
  if (mode === "penro") return t("modePenro");
  if (mode === "classic") return t("modeClassic");
  return mode;
}
const defaults = ${scriptData({
  ...SELECT_DEFAULTS, ...DEFAULTS, ...ENGINE_DEFAULTS, ...HYBRID_DEFAULTS,
  // The runtime computes these thresholds when no override is set.
  minTokens: null, bigGate: null, turnEndMinGain: null,
})};
const options = ${scriptData(OPTIONS)};
const booleanDefaults = ${scriptData(BOOLEAN_DEFAULTS)};
const minimums = ${scriptData(NUMBER_MIN)};
const groups = ${scriptData(preferenceGroups)};
const ADVANCED_GROUPS = groups.map(({ id, keys }) => ({ id, keys: keys.map(fieldSpec) }));

function fieldSpec(name) {
  let kind = "int";
  if (name === ROUTES) kind = "routes";
  else if (name === "maxOverflowRetries") kind = "retry";
  else if (name === "foldConservatism") kind = "conservatism";
  else if (Object.hasOwn(booleanDefaults, name)) kind = "bool";
  else if (Object.hasOwn(options, name)) kind = "select";
  else if (!Object.hasOwn(minimums, name)) kind = "float";
  const hint = name === "appendOnlyReasoningGuard" ? "guardHint" : name + "Hint";
  return [name, name, kind, defaults[name], Object.hasOwn(CATALOGS.en, hint) ? hint : "atLeast"];
}

function choicesFor(name, kind) {
  if (kind === "retry") return [["0", "off"], ["1", "retryOnce"]];
  if (kind === "bool") return [["true", "on"], ["false", "off"]];
  const labels = name === "penroPreset" ? POLICY_LABELS
    : name === "billingMode" ? { auto: "auto", metered: "billingMetered", local: "billingLocal", flat: "billingFlat" }
    : { cloud: "engineCloud", local: "engineLocal" };
  const choices = options[name].map(value => [value, labels[value] ?? value]);
  if (kind === "conservatism") choices.push(["custom", "custom"]);
  return choices;
}
const $ = id => document.getElementById(id);
const bridgeToggle = $("bridge-switch");
const bridgeFeedback = $("bridge-feedback");
const bridgeMode = $("bridge-mode"), bridgeActivity = $("bridge-activity");
const capsule = $("capsule"), capsuleText = $("capsule-text"), statusDot = $("status-dot");
const sessionList = $("session-list"), sessionsEmpty = $("sessions-empty"), refreshSessionsButton = $("refresh-sessions");
const detail = $("detail"), targetIdEl = $("target-id"), stateBadge = $("state-badge");
const freezeButton = $("freeze-toggle"), refreshStatusButton = $("refresh-status"), currentPresetEl = $("current-preset");
const sessionToggle = $("session-toggle"), inheritPreset = $("inherit-preset");
const freezeConfirmation = $("freeze-confirmation"), cancelFreeze = $("cancel-freeze");
const windowUsage = $("window-usage");
const presetButtons = Array.from(document.querySelectorAll("[data-preset]"));
const feedback = $("feedback"), errorBox = $("error");
const statEls = Object.fromEntries(["active","peak","saved","savings","cache","sample","offloads","cuts","folds","native","policy","window","scope"].map(k => [k, $("stat-" + k)]));
const advancedEl = $("advanced"), advancedGroupsEl = $("advanced-groups"), advancedStatusEl = $("advanced-status"), advancedErrorEl = $("advanced-error");
const advancedBadge = $("advanced-badge"), saveAdvancedButton = $("advanced-save"), discardAdvancedButton = $("advanced-discard"), reloadAdvancedButton = $("advanced-reload");
const localeSelect = $("cfg-ui-locale");
const routes = $("routes"), routeRows = $("route-rows"), routeAdd = $("routes-add"), routeReset = $("routes-reset");
const fixField = $("fix-field"), disableSession = $("disable-session");
let currentLocale, hostLocale, numberFormat, compactFormat, percentFormat, dateFormat, usdFormat;
const notices = new Map();

const requests = new Map(), sessionButtons = new Map(), fieldControls = new Map();
let origin = "*", sequence = 0, connected = false, panelOpen = true;
let sessions = [], sessionSignature = "", listGeneration = 0, listLoading = false;
let selectedId = "", targetEpoch = 0, statusGeneration = 0, readInFlight = null, writeInFlight = null, statusData = null, pollTicks = 0;
let prefRevision = "", prefValues = {}, draft = {}, prefLoaded = false, prefLoading = false, prefSaving = false, prefGeneration = 0, prefTimer = null;
let layerDefaults = {};

const latinAmerica = new Set(["419", "ar", "bo", "cl", "co", "cr", "cu", "do", "ec", "gt", "hn", "mx", "ni", "pa", "pe", "pr", "py", "sv", "us", "uy", "ve"]);
function resolveLocale(raw) {
  if (typeof raw !== "string") return "en";
  const [language, ...region] = raw.trim().replace(/_/g, "-").toLowerCase().split("-").filter(Boolean);
  if (language === "zh") return region.some(code => ["hant", "tw", "hk", "mo"].includes(code)) ? "zh-TW" : "zh-CN";
  if (language === "es") return region.some(code => latinAmerica.has(code)) ? "es-419" : "es";
  if (language === "pt") return "pt-BR";
  if (language === "tl") return "fil";
  if (language === "in") return "id";
  return Object.hasOwn(LOCALE_NATIVE_NAMES, language) ? language : "en";
}

function t(key, params) {
  const text = CATALOGS[currentLocale]?.[key] ?? CATALOGS.en[key] ?? key;
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (match, name) => String(params[name] ?? match));
}

// Store message keys so changing language also updates in-flight notices.
function notice(node, key, params) {
  if (key) notices.set(node, { key, params });
  else notices.delete(node);
  node.textContent = key ? t(key, params) : "";
}

function applyStaticI18n() {
  for (const node of document.querySelectorAll("[data-i18n]")) node.textContent = t(node.getAttribute("data-i18n"));
  for (const node of document.querySelectorAll("[data-i18n-aria-label]")) {
    node.setAttribute("aria-label", t(node.getAttribute("data-i18n-aria-label")));
  }
  for (const [node, message] of notices) node.textContent = t(message.key, message.params);
  for (const { spec, control, reset, custom } of fieldControls.values()) {
    const [, label, , fallback] = spec;
    reset.setAttribute("aria-label", t("reset") + " · " + t(label));
    if (control.type === "number") control.placeholder = t("defaultValue", { value: fallback === null ? t("auto") : numberFormat.format(fallback) });
    if (custom) {
      custom.placeholder = t("positive");
      custom.setAttribute("aria-label", t(label) + " · " + t("custom"));
    }
  }
}

function applyEffectiveLocale() {
  const preference = draft.uiLocale ?? prefValues.uiLocale ?? "auto";
  localeSelect.value = preference;
  const source = preference === "auto" ? hostLocale || navigator.language || navigator.languages?.[0] : preference;
  const next = resolveLocale(source);
  if (next === currentLocale) return;
  currentLocale = next;
  document.documentElement.lang = next;
  numberFormat = new Intl.NumberFormat(next, { maximumFractionDigits: 4 });
  compactFormat = new Intl.NumberFormat(next, { notation: "compact", maximumFractionDigits: 1 });
  percentFormat = new Intl.NumberFormat(next, { style: "percent", maximumFractionDigits: 1 });
  usdFormat = new Intl.NumberFormat(next, { style: "currency", currency: "USD", maximumFractionDigits: 4 });
  dateFormat = new Intl.DateTimeFormat(next, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  applyStaticI18n();
  sessionSignature = "";
  renderActivity();
  renderAll();
}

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
let activity, activityPending = false;

function renderActivity() {
  if (!bridgeActivity) return;
  bridgeActivity.removeAttribute("data-shortened");
  bridgeMode.textContent = "";
  bridgeActivity.textContent = "";
  if (!bridgeState?.enabled || activity === undefined) return;
  if (!activity) {
    bridgeActivity.textContent = t("bridgeReadError");
    return;
  }
  const { mode, layers, received, successful, shortened } = activity;
  const labels = [];
  if (mode && !layers) labels.push(t("mode") + " " + modeName(mode));
  if (layers) {
    const effective = layers.ingressOffload && layers.stageFold ? (layers.localCut ? "fusion" : "penro")
      : layers.localCut && !layers.ingressOffload && !layers.stageFold ? "classic" : "";
    if (effective) labels.push(t("mode") + " " + modeName(effective));
    labels.push(t("offloads") + " " + t(layers.ingressOffload ? "on" : "off"));
    labels.push(t("cuts") + " " + t(layers.localCut ? "on" : "off"));
    labels.push(t("folds") + " " + t(layers.stageFold ? "on" : "off"));
  }
  bridgeMode.textContent = labels.join(" · ");
  if (![received, successful, shortened].every(nonNegative) || shortened > successful || successful > received) {
    bridgeActivity.textContent = t("bridgeReadError");
    return;
  }
  if (!received) {
    if (!bridgeState.messageKey) bridgeActivity.textContent = t("waiting");
    return;
  }
  bridgeActivity.dataset.shortened = String(shortened > 0);
  bridgeActivity.textContent = t("traffic", {
    received: formatInteger(received), successful: formatInteger(successful), shortened: formatInteger(shortened),
  });
}

async function refreshActivity() {
  if (!bridgeState?.enabled || bridgeSaving || activityPending || document.hidden) return;
  const revision = bridgeState.revision;
  activityPending = true;
  try {
    const result = await request("tools/call", { name: "bridge_switch", arguments: { viewId, activity: true } });
    if (revision !== bridgeState?.revision || bridgeSaving) return;
    const state = result?.structuredContent;
    if (state && (!state.enabled || state.revision !== revision)) {
      activity = undefined;
      void syncBridge();
    } else {
      activity = state?.activity ?? null;
    }
  } catch {
    if (revision === bridgeState?.revision) activity = null;
  } finally {
    activityPending = false;
    renderActivity();
  }
}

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
    notice(bridgeFeedback, "saving");
  }
  let retry = false;
  try {
    const result = await request("tools/call", { name: "bridge_switch", arguments: args });
    if (generation !== bridgeGeneration) return;
    const next = result?.structuredContent;
    if (typeof next?.enabled !== "boolean" || typeof next.revision !== "string") throw Error("Invalid switch state");
    if (bridgeState?.revision !== next.revision || !next.enabled) activity = undefined;
    bridgeState = next;
    bridgeToggle.setAttribute("aria-checked", String(next.enabled));
    notice($("bridge-state"), next.enabled ? "on" : "off");
    $("bridge-intro").hidden = next.enabled;
    bridgeFeedback.dataset.error = String(!!result.isError);
    notice(bridgeFeedback, next.messageKey === "off" ? "" : next.messageKey);
  } catch {
    if (generation !== bridgeGeneration) return;
    retry = change;
    bridgeState = undefined;
    activity = undefined;
    bridgeFeedback.dataset.error = "true";
    notice(bridgeFeedback, retry ? "bridgeRetry" : "bridgeReadError");
  } finally {
    if (generation === bridgeGeneration) {
      bridgeSaving = false;
      bridgeToggle.disabled = !bridgeState;
      renderActivity();
      void refreshActivity();
      if (retry) void syncBridge();
    }
  }
}
bridgeToggle?.addEventListener("click", event => {
  if (event.isTrusted) void syncBridge(true);
});
function applyHostContext(context) {
  if (typeof context?.locale === "string") {
    hostLocale = context.locale.trim();
    applyEffectiveLocale();
  }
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
function formatCompact(value) { return nonNegative(value) ? compactFormat.format(value) : "—"; }
function formatInteger(value) { return nonNegative(value) ? numberFormat.format(Math.round(value)) : "—"; }
function formatRatio(value) { return nonNegative(value) ? percentFormat.format(value) : "—"; }
function formatPolicy(value) { return finiteNumber(value) ? numberFormat.format(value) : "—"; }
function shortId(id) { return id.length > 14 ? id.slice(0, 12) + "…" : id; }
function dateMillis(value) { return value > 0 && value < 1e11 ? value * 1000 : value; }
function formatDate(value) {
  const date = new Date(dateMillis(value));
  return Number.isFinite(date.getTime()) ? dateFormat.format(date) : String(value);
}
function report(key, params) { notice(feedback, key, params); }
function showError(key) { notice(errorBox, key); errorBox.hidden = !key; }
function clearError() { showError(""); }
function prefError(key) { notice(advancedErrorEl, key); advancedErrorEl.hidden = !key; }

function buildAdvancedForm() {
  for (const [locale, name] of Object.entries(LOCALE_NATIVE_NAMES)) {
    const option = document.createElement("option");
    option.value = locale;
    option.lang = locale;
    option.textContent = name;
    localeSelect.append(option);
  }
  for (const group of ADVANCED_GROUPS) {
    const box = document.createElement("details"), summary = document.createElement("summary"), meta = document.createElement("span"), fields = document.createElement("div");
    box.className = "adv-group";
    box.dataset.group = group.id;
    meta.className = "summary-note";
    meta.dataset.groupMeta = group.id;
    const title = document.createElement("span");
    title.dataset.i18n = group.id;
    summary.append(title, meta);
    fields.className = "adv-fields";
    for (const spec of group.keys) {
      const [name, label, kind] = spec;
      if (name === ROUTES) {
        fields.append(routes);
        continue;
      }
      const wrap = document.createElement("div"), top = document.createElement("div"), labelEl = document.createElement("label");
      const reset = document.createElement("button"), hintEl = document.createElement("p");
      wrap.className = "field";
      top.className = "field-top";
      labelEl.htmlFor = "pref-" + name;
      labelEl.dataset.i18n = label;
      reset.type = "button";
      reset.className = "reset-field";
      reset.dataset.i18n = "reset";
      reset.dataset.resetField = name;
      hintEl.className = "field-hint";
      hintEl.id = "pref-hint-" + name;
      let control, custom;
      if (kind === "select" || kind === "retry" || kind === "bool" || kind === "conservatism") {
        control = document.createElement("select");
        // Boolean defaults are rendered with the inherited layer state.
        const defaultKey = kind === "bool" ? undefined : "inherit";
        for (const [value, key] of [["", defaultKey], ...choicesFor(name, kind)]) {
          const option = document.createElement("option");
          option.value = value;
          if (key) option.dataset.i18n = key;
          else option.textContent = value;
          control.append(option);
        }
      } else {
        control = document.createElement("input");
        control.type = "number";
        control.step = kind === "float" ? "any" : "1";
        // Penro accepts zero to follow the host, or a cap at least NUMBER_MIN.
        if (kind === "int") control.min = name === "penroUsableWindow" ? "0" : String(minimums[name]);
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
        custom.className = "custom-input";
        custom.style.marginTop = "4px";
        custom.addEventListener("input", () => {
          draft[name] = "custom:" + custom.value;
          renderAdvanced();
        });
        wrap.append(control, custom);
      } else {
        wrap.append(control);
      }
      top.append(labelEl, reset);
      wrap.prepend(top);
      wrap.append(hintEl);
      fields.append(wrap);
      fieldControls.set(name, { spec, control, custom, reset, hintEl });
    }
    box.append(summary, fields);
    advancedGroupsEl.append(box);
  }
}

function editRoutes(rows) {
  const saved = prefValues[ROUTES];
  // Preserve an explicit empty list, but leave a fresh add/remove untouched.
  if (JSON.stringify(rows) === JSON.stringify(saved ?? []) && saved !== null) delete draft[ROUTES];
  else draft[ROUTES] = rows.length ? rows : "";
  renderAdvanced();
}

function routeRow(index) {
  const row = document.createElement("div");
  row.className = "route-row";
  const error = document.createElement("p");
  error.id = "route-error-" + index;
  error.className = "error";
  error.setAttribute("role", "alert");
  for (const key of ["provider", "model"]) {
    const label = document.createElement("label"), title = document.createElement("span");
    const input = document.createElement("input");
    input.id = "route-" + index + "-" + key;
    input.type = "text";
    input.autocomplete = "off";
    input.autocapitalize = "none";
    input.spellcheck = false;
    input.dir = "ltr";
    input.addEventListener("input", () => {
      const rows = parseField(ROUTES).rows.slice();
      rows[index] = { ...rows[index], [key]: input.value };
      editRoutes(rows);
    });
    label.append(title, input);
    row.append(label);
  }
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "quiet route-remove";
  remove.textContent = "×";
  remove.addEventListener("click", event => {
    if (!event.isTrusted || remove.disabled) return;
    const rows = parseField(ROUTES).rows.filter((_, i) => i !== index);
    editRoutes(rows);
    const next = Math.min(index, rows.length - 1);
    (next < 0 ? routeAdd : $("route-" + next + "-provider")).focus();
  });
  row.append(remove, error);
  return row;
}

function renderRoutes(disabled, result) {
  const { rows, checked, invalid, dirty } = result;
  const guard = parseField("appendOnlyReasoningGuard").value ?? layerDefaults.appendOnlyReasoningGuard ?? "auto";
  const count = $("routes-count");
  count.textContent = !rows ? t("routesInvalid") : invalid ? t("invalid") : !rows.length ? t("routesEmpty")
    : dirty ? t("dirty", { count: formatInteger(rows.length) }) : t("routesCount", { n: formatInteger(rows.length) });
  if (rows?.length && !invalid && !routes.open && guard !== "auto") count.textContent += " · " + t("routesInactive", { mode: t(guard) });
  count.title = count.textContent;
  count.dataset.invalid = String(invalid);
  $("routes-inactive").hidden = guard === "auto";
  $("routes-inactive").textContent = t("routesInactive", { mode: t(guard) });
  routeAdd.disabled = disabled || invalid;
  routeReset.disabled = disabled;
  routeReset.setAttribute("aria-label", t("reset") + " · " + t(ROUTES));
  while (routeRows.children.length > checked.length) routeRows.lastElementChild.remove();
  checked.forEach(({ errors, error }, i) => {
    if (!routeRows.children[i]) routeRows.append(routeRow(i));
    const row = routeRows.children[i];
    const message = row.querySelector(".error");
    message.hidden = !error;
    message.textContent = error ? t(error) : "";
    for (const key of ["provider", "model"]) {
      const input = $("route-" + i + "-" + key);
      input.previousElementSibling.textContent = t(key === "provider" ? "routeProvider" : "routeModel");
      if (input.value !== rows[i][key]) input.value = rows[i][key];
      input.disabled = disabled;
      input.setAttribute("aria-invalid", String(!!errors[key]));
      input.setAttribute("aria-describedby", error ? message.id : "routes-match");
    }
    const remove = row.querySelector("button");
    remove.disabled = disabled;
    remove.title = t("removeRoute");
    remove.setAttribute("aria-label", remove.title + " " + formatInteger(i + 1));
  });
}

function parseField(name) {
  if (name === "uiLocale") {
    const language = draft.uiLocale ?? prefValues.uiLocale ?? "auto";
    return { value: language === "auto" ? null : language, dirty: language !== (prefValues.uiLocale ?? "auto") };
  }
  const raw = draft[name];
  const hasSaved = Object.hasOwn(prefValues, name);
  const saved = hasSaved ? prefValues[name] : undefined;
  if (name === ROUTES) {
    const rows = raw === "" || (!hasSaved && raw === undefined) ? [] : raw ?? saved;
    const checked = rows ? checkRoutes(rows) : [];
    const invalid = !rows || checked.some(row => row.error);
    const value = raw === "" ? null : checked.map(row => row.value);
    return { rows, checked, invalid, value, dirty: raw !== undefined && (raw === "" ? hasSaved : JSON.stringify(value) !== JSON.stringify(saved)) };
  }
  if (raw === undefined) return { value: saved, dirty: false };
  const parsed = parseSetting(name, raw);
  if (parsed?.kind === "clear") return { value: null, dirty: hasSaved };
  if (!parsed || (name === "maxOverflowRetries" && parsed.value !== 0 && parsed.value !== 1)) {
    return { invalid: true, dirty: true };
  }
  return { value: parsed.value, dirty: parsed.value !== saved };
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
    const named = clean === "" || options.foldConservatism.includes(clean);
    control.value = named ? clean : "custom";
    custom.hidden = control.value !== "custom";
    custom.value = named ? "" : clean;
  } else {
    control.value = shown === "vnext" && kind === "select" ? "latest" : shown;
  }
}

function renderAdvanced() {
  const disabled = !connected || !prefLoaded || prefSaving;
  localeSelect.disabled = disabled;
  let dirtyCount = Number(parseField("uiLocale").dirty), firstError;
  for (const group of ADVANCED_GROUPS) {
    let groupDirty = 0, groupError = false;
    for (const spec of group.keys) {
      const parsed = parseField(spec[0]);
      if (parsed.dirty) groupDirty += 1;
      if (parsed.invalid) {
        firstError ??= spec;
        groupError = true;
      }
      if (spec[0] === ROUTES) renderRoutes(disabled, parsed);
    }
    dirtyCount += groupDirty;
    const meta = advancedGroupsEl.querySelector('[data-group-meta="' + group.id + '"]');
    meta.dataset.invalid = String(groupError);
    meta.textContent = groupError ? t("invalid") : groupDirty ? t("dirty", { count: formatInteger(groupDirty) }) : "";
  }
  for (const [name, refs] of fieldControls) {
    const result = parseField(name);
    const bad = !!result.invalid;
    refs.control.setAttribute("aria-invalid", String(bad));
    refs.control.disabled = disabled;
    refs.reset.disabled = disabled;
    if (refs.custom) {
      refs.custom.disabled = disabled;
      refs.custom.setAttribute("aria-invalid", String(bad));
    }
    refs.hintEl.dataset.invalid = String(bad);
    if (refs.spec[2] === "bool") {
      const inherited = layerDefaults[name] ?? refs.spec[3];
      refs.control.options[0].textContent = t("inherit") + " · " + t(inherited ? "on" : "off");
    }
    const [, , , fallback, hint] = refs.spec;
    const text = t(hint, { min: formatInteger(minimums[name]), value: fallback === null ? t("auto") : formatPolicy(fallback) });
    refs.hintEl.textContent = bad ? t("invalid") + " · " + text : text;
  }
  if (!prefSaving) {
    for (const [name] of fieldControls) {
      if (document.activeElement !== fieldControls.get(name).control && document.activeElement !== fieldControls.get(name).custom) syncField(name);
    }
  }
  fixField.hidden = !firstError;
  fixField.dataset.field = firstError?.[0] ?? "";
  fixField.textContent = firstError ? t("badInput", { name: t(firstError[1]) }) + " →" : "";
  saveAdvancedButton.disabled = disabled || prefLoading || !dirtyCount || !!firstError;
  discardAdvancedButton.disabled = !prefLoaded || prefSaving || dirtyCount === 0;
  reloadAdvancedButton.disabled = !connected || prefLoading || prefSaving;
  advancedStatusEl.dataset.dirty = String(dirtyCount > 0);
  const dirty = dirtyCount ? t("dirty", { count: formatInteger(dirtyCount) }) : "";
  advancedBadge.textContent = firstError ? t("invalid") : dirty || t("allSessions");
  if (prefSaving) advancedStatusEl.textContent = t("saving");
  else if (prefLoading && !prefLoaded) advancedStatusEl.textContent = t("loading");
  else if (firstError) advancedStatusEl.textContent = t("fix");
  else advancedStatusEl.textContent = dirty || (prefSaved ? t("saved") : "");
}
let prefSaved = false;

function parsePrefs(result) {
  const data = result?.structuredContent;
  if (!data || typeof data.revision !== "string" || !data.values || typeof data.values !== "object" || Array.isArray(data.values)) return null;
  const values = {};
  if (data.values.uiLocale && data.values.uiLocale !== "auto") values.uiLocale = resolveLocale(data.values.uiLocale);
  for (const key of groups.flatMap(group => group.keys)) {
    const value = data.values[key];
    if (key === ROUTES) {
      if (Object.hasOwn(data.values, key)) values[key] = Array.isArray(value) ? value : null;
    } else if (typeof value === "boolean" || typeof value === "string" || finiteNumber(value)) values[key] = value;
  }
  return { revision: data.revision, values, defaults: data.defaults ?? {} };
}

function setPillVisible(visible) {
  capsule.hidden = !visible || statusData?.managed === false;
  // The pill is also the only way to reopen collapsed controls.
  if (capsule.hidden && !panelOpen) {
    panelOpen = true;
    capsule.setAttribute("aria-expanded", "true");
    $("panel").hidden = false;
  }
}

function applyPreferences(next) {
  prefRevision = next.revision;
  prefValues = next.values;
  layerDefaults = next.defaults;
  setPillVisible(prefValues.showStatusPill ?? layerDefaults.showStatusPill ?? true);
  renderStatus();
}

async function loadPreferences(force = false) {
  if (!connected || prefSaving || (!force && prefLoading)) return;
  const gen = ++prefGeneration;
  prefSaved = false;
  prefError("");
  prefLoading = true;
  renderAdvanced();
  try {
    const result = await callTool({ viewId, action: "preferences" });
    if (gen !== prefGeneration || !connected || prefSaving) return;
    const next = parsePrefs(result);
    if (result?.isError || !next) {
      prefError(result?._meta?.messageKey || "loadFailed");
      return;
    }
    const changedExternally = prefLoaded && next.revision !== prefRevision;
    applyPreferences(next);
    for (const name of Object.keys(draft)) {
      const parsed = parseField(name);
      if (!parsed.invalid && !parsed.dirty) delete draft[name];
    }
    for (const name of fieldControls.keys()) syncField(name);
    prefLoaded = true;
    applyEffectiveLocale();
    if (changedExternally && Object.keys(draft).length) {
      prefError("changed");
    }
  } catch {
    if (gen === prefGeneration && !prefSaving) prefError("loadFailed");
  } finally {
    if (gen === prefGeneration) {
      prefLoading = false;
      renderAdvanced();
    }
  }
}

async function savePreferences() {
  if (!connected || !prefLoaded || prefSaving || prefLoading || !fixField.hidden) return;
  const changes = {};
  for (const name of Object.keys(draft)) {
    const parsed = parseField(name);
    if (parsed.invalid) { prefError("fix"); renderAdvanced(); return; }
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
      prefError(result?._meta?.messageKey || "saveFailed");
      return;
    }
    applyPreferences(next);
    draft = {};
    for (const name of fieldControls.keys()) syncField(name);
    prefSaved = true;
    applyEffectiveLocale();
    prefError("");
  } catch {
    if (gen === prefGeneration) prefError("saveFailed");
  } finally {
    if (gen === prefGeneration) {
      prefSaving = false;
      renderAdvanced();
    }
  }
}

function parseStatus(value, expectedId) {
  if (!value || typeof value !== "object" || value.sessionId !== expectedId) return null;
  if (value.managed === false) return value.showStatusPill === false ? value : null;
  if (value.cold === true || value.restoring === true) return value;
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
  $("session-count").textContent = sessions.length ? formatInteger(sessions.length) : "";
  sessionsEmpty.hidden = sessions.length > 0;
  sessionsEmpty.textContent = t(listLoading ? "loading" : connected ? "empty" : "connecting");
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
    button.setAttribute("aria-label", t("selectSession", { id: item.sessionId, date: label }));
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

function showFreezeConfirmation(show) {
  freezeConfirmation.hidden = !show;
  freezeButton.setAttribute("aria-expanded", String(show));
  if (show) cancelFreeze.focus();
}

let childSnapshot;
function sampleText(receipt, firstUsage) {
  const absent = receipt?.state === "absent";
  const sample = absent ? reading(firstUsage) : receipt?.state === "observed" && reading(receipt);
  if (sample) {
    const usage = sample.rate + " · " + formatInteger(sample.read) + " / " + formatInteger(sample.input);
    return absent ? t("prefixAbsent") + " · " + usage : usage;
  }
  if (receipt?.state === "inherited") return t("childInherited");
  if (receipt?.state === "pending") return t("cachePending");
  if (absent) return t("prefixAbsent");
  return t("prefixUnreported");
}

function renderCache(data) {
  $("step-cache").hidden = !data.firstStepPrefix && !data.afterCompact;
  $("first-cache-row").hidden = !data.firstStepPrefix;
  $("compact-cache-row").hidden = !data.afterCompact;
  $("first-cache").textContent = sampleText(data.firstStepPrefix, data.prefixOptimization?.firstUsage);
  $("compact-cache").textContent = sampleText(data.afterCompact);
  const childCount = data.childCount;
  const group = $("agent-cache");
  group.hidden = !Number.isSafeInteger(childCount) || childCount < 1;
  if (group.hidden) { childSnapshot = undefined; group.open = false; return; }
  const rows = $("child-rows");
  rows.replaceChildren();
  $("child-total").textContent = formatInteger(childCount);
  if (!group.open || childSnapshot?.length !== childCount) return;
  let read = 0, input = 0, measured = 0;
  for (const [index, child] of childSnapshot.entries()) {
    const sample = child?.state === "observed" && (child.instructions || child.skills) && reading(child);
    if (sample) { read += sample.read; input += sample.input; measured++; }
    const row = document.createElement("tr");
    const name = document.createElement("th");
    name.scope = "row";
    name.dir = "auto";
    name.textContent = child?.name || formatInteger(index + 1);
    const value = document.createElement("td");
    value.textContent = sampleText(child);
    row.append(name, value);
    rows.append(row);
  }
  const total = reading({ cacheReadTokens: read, measuredPromptTokens: input });
  $("child-total").textContent = measured + " / " + childCount + (total ? " · " + total.rate + " · " + total.pair : "");
}

function renderStatus() {
  detail.hidden = !selectedId || statusData?.managed === false;
  if (statusData?.managed === false) {
    showFreezeConfirmation(false);
    return;
  }
  const readOnly = statusData?.readOnly === true;
  const preview = statusData?.restoring === true || (statusData?.cold === true && !readOnly);
  const previewKey = statusData?.restoring ? "restoring" : "cold";
  if (!statusData || statusData.frozen || writeInFlight || !panelOpen || preview) showFreezeConfirmation(false);
  const stopped = !!statusData?.frozen || statusData?.enabled === false;
  capsule.dataset.frozen = String(stopped && !!selectedId);
  if (!selectedId) {
    capsule.title = t("controls");
    statusDot.dataset.state = errorBox.hidden ? "" : "error";
    capsuleText.textContent = t(connected ? "controls" : "connecting");
    if (connected && sessions.length) capsuleText.textContent = panelOpen
      ? t("choose")
      : t("sessions") + " (" + formatInteger(sessions.length) + ")";
    capsule.setAttribute("aria-label", capsuleText.textContent + " · " + t(panelOpen ? "collapse" : "expand"));
    return;
  }
  targetIdEl.textContent = selectedId; targetIdEl.title = selectedId;
  const busy = !!writeInFlight, usable = !preview && !!statusData && statusData.sessionId === selectedId;
  const disabled = usable && statusData.enabled === false;
  $("session-data").hidden = !usable;
  $("session-advanced").hidden = readOnly;
  $("read-history").hidden = !preview || !statusData?.inspectStored;
  $("read-history").disabled = !!readInFlight;
  if (usable) renderCache(statusData);
  $("session-preview").hidden = !preview;
  $("session-preview").textContent = preview ? t(previewKey + "Hint") : "";
  sessionToggle.hidden = !disabled || readOnly;
  sessionToggle.disabled = !connected || !disabled || busy;
  sessionToggle.setAttribute("aria-label", sessionToggle.textContent + " · " + selectedId);
  $("disable-row").hidden = !usable || disabled;
  disableSession.disabled = !connected || !usable || disabled || busy;
  disableSession.setAttribute("aria-label", t("disableSession") + " · " + selectedId);
  freezeButton.hidden = preview || readOnly;
  freezeButton.dataset.frozen = String(usable && statusData.frozen);
  freezeButton.disabled = !connected || !usable || busy;
  refreshStatusButton.disabled = !connected || busy || !!readInFlight;
  freezeButton.textContent = t(usable ? (statusData.frozen ? "resume" : "freeze") : "loading");
  freezeButton.setAttribute("aria-label", freezeButton.textContent + " · " + selectedId);
  stateBadge.textContent = readOnly ? t("cold") : preview ? t(previewKey) : usable
    ? t(disabled ? "off" : "on") + " · " + t(statusData.frozen ? "frozen" : "notFrozen")
    : t("loading");
  stateBadge.dataset.frozen = String(usable && stopped);
  for (const button of presetButtons) {
    button.disabled = !connected || !usable || busy;
    button.title = t(POLICY_LABELS[button.dataset.preset] + "Hint");
    button.setAttribute("aria-pressed", String(usable && statusData.presetOverride !== false && statusData.preset === button.dataset.preset));
  }
  $("policy-hint").textContent = usable && PRESETS.includes(statusData.preset) ? t(POLICY_LABELS[statusData.preset] + "Hint") : "";
  currentPresetEl.textContent = "";
  if (usable && typeof statusData.presetOverride === "boolean") {
    currentPresetEl.textContent = t(statusData.presetOverride ? "presetPinned" : "presetFollowing") + " · " + policyName(statusData.preset);
  } else if (usable && !PRESETS.includes(statusData.preset)) currentPresetEl.textContent = statusData.preset;
  inheritPreset.hidden = !usable || !statusData.presetOverride || !PRESETS.includes(statusData.defaultPreset);
  inheritPreset.disabled = !connected || busy;
  if (!inheritPreset.hidden) inheritPreset.textContent = t("restorePolicy") + " · " + policyName(statusData.defaultPreset);
  statEls.active.textContent = usable ? formatInteger(statusData.activeTokens) : "—";
  statEls.peak.textContent = usable ? formatInteger(statusData.peakTokens) : "—";
  statEls.saved.textContent = usable ? formatInteger(statusData.savedTokens) : "—";
  statEls.savings.textContent = usable && finiteNumber(statusData.estimatedSavingsUsd)
    ? usdFormat.format(statusData.estimatedSavingsUsd) : "—";
  statEls.cache.textContent = usable ? formatRatio(statusData.cacheHitRate) : "—";
  const validSample = usable && nonNegative(statusData.cacheReadTokens) && nonNegative(statusData.measuredPromptTokens)
    && statusData.measuredPromptTokens > 0 && statusData.cacheReadTokens <= statusData.measuredPromptTokens;
  statEls.sample.textContent = validSample
    ? formatInteger(statusData.cacheReadTokens) + " / " + formatInteger(statusData.measuredPromptTokens) : "—";
  statEls.scope.textContent = usable ? t(statusData.sessionTotals ? "sessionTotals" : "sinceTakeover") : "";
  for (const layer of ["offloads", "cuts", "folds"]) {
    statEls[layer].textContent = usable ? formatInteger(statusData[layer]) : "—";
    $("saved-" + layer).textContent = usable ? formatInteger(statusData.savedByLayer?.[layer]) : "—";
  }
  statEls.native.textContent = usable ? formatInteger(statusData.nativeCompactions) : "—";
  statEls.policy.textContent = usable ? formatPolicy(statusData.tau) + " / " + formatPolicy(statusData.offload_q) : "—";
  windowUsage.hidden = !usable || statusData.window <= 0;
  statEls.window.textContent = "—";
  if (!windowUsage.hidden) {
    windowUsage.max = statusData.window;
    windowUsage.value = statusData.activeTokens;
    statEls.window.textContent = formatInteger(statusData.activeTokens) + " / " + formatInteger(statusData.window)
      + " · " + formatRatio(statusData.activeTokens / statusData.window);
  }
  const suffix = disabled ? " · " + t("off") : usable && statusData.frozen ? " · " + t("frozen") : "";
  const summary = preview ? shortId(selectedId) + " · " + t(previewKey) : usable
    ? shortId(selectedId) + " · " + formatCompact(statusData.activeTokens) + "/" + formatCompact(statusData.peakTokens) + " · −" + formatCompact(statusData.savedTokens) + " · " + t("cache") + " " + formatRatio(statusData.cacheHitRate) + suffix
    : shortId(selectedId) + " · " + t("loading");
  statusDot.dataset.state = !errorBox.hidden ? "error" : usable && stopped ? "frozen" : "";
  capsuleText.textContent = summary;
  capsule.title = selectedId + (usable ? " · " + t("preset") + " " + policyName(statusData.preset) + suffix
    : " · " + t(preview ? previewKey : "loading"));
  capsule.setAttribute("aria-label", "Live Compact " + summary + " · " + t(panelOpen ? "collapse" : "expand"));
}
function renderAll() { renderSessionList(); renderStatus(); renderAdvanced(); }

function selectSession(sessionId) {
  if (typeof sessionId !== "string" || !sessionId || sessionId === selectedId) {
    clearError(); void fetchStatus(); return;
  }
  selectedId = sessionId;
  childSnapshot = undefined;
  $("agent-cache").open = false;
  $("session-advanced").open = false;
  targetEpoch += 1; statusGeneration += 1;
  readInFlight = null; writeInFlight = null; statusData = null;
  clearError(); report("loading");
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
      if (!quiet) showError(result?._meta?.messageKey || "listFailed");
      if (!sessions.length) report("");
      return;
    }
    sessions = result.structuredContent.sessions
      .filter(item => item && typeof item.sessionId === "string" && item.sessionId.length > 0 && nonNegative(item.updatedAt))
      .map(item => ({ sessionId: item.sessionId, updatedAt: item.updatedAt }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    if (!quiet) clearError();
    if (selectedId && !sessions.some(item => item.sessionId === selectedId) && !quiet) report("notRecent");
  } catch {
    if (gen === listGeneration && !quiet) showError("listFailed");
  } finally {
    if (gen === listGeneration) { listLoading = false; renderAll(); }
  }
}

function acceptStatus(next, request) {
  const recovering = statusData?.managed === false;
  statusData = next;
  if (next.managed === false) {
    $("session-advanced").open = false;
    setPillVisible(false);
  } else if (prefRevision === request.prefRevision && typeof next.showStatusPill === "boolean") {
    setPillVisible(next.showStatusPill);
  } else if (recovering) {
    setPillVisible(prefValues.showStatusPill ?? layerDefaults.showStatusPill ?? true);
  }
}

async function fetchStatus(details = false) {
  if (!connected || !selectedId || writeInFlight || readInFlight || document.hidden) return;
  const req = { id: selectedId, epoch: targetEpoch, gen: ++statusGeneration, prefRevision };
  readInFlight = req; renderStatus();
  try {
    const result = await callTool({ viewId, sessionId: req.id, action: "status", ...(details && { details: true }) });
    if (readInFlight !== req || req.epoch !== targetEpoch || req.id !== selectedId || req.gen !== statusGeneration) return;
    const next = result?.isError ? null : parseStatus(result?.structuredContent, req.id);
    if (!next) {
      showError(result?._meta?.messageKey || "statusFailed");
      renderStatus();
      return;
    }
    if (!statusData || statusData.enabled !== next.enabled || statusData.frozen !== next.frozen || statusData.preset !== next.preset ||
        notices.get(feedback)?.key === "refreshing") report("");
    if (details && Array.isArray(next.children)) childSnapshot = next.children;
    if (!details && next.cold && statusData?.readOnly) return;
    acceptStatus(next, req);
    clearError();
  } catch {
    if (readInFlight === req && req.epoch === targetEpoch && req.id === selectedId) showError("statusFailed");
  } finally {
    if (readInFlight === req) { readInFlight = null; renderStatus(); }
  }
}

async function sendAction(action, preset) {
  if (!connected || !selectedId || !statusData || statusData.managed === false || statusData.cold || statusData.restoring || writeInFlight || document.hidden) return;
  if (action === "preset") {
    if (preset !== "inherit" && !PRESETS.includes(preset)) return;
  } else if (!["enable", "disable", "freeze", "unfreeze"].includes(action)) return;
  if (action === "freeze" && (freezeConfirmation.hidden || statusData.frozen || !panelOpen)) return;
  const write = { sessionId: selectedId, epoch: targetEpoch, prefRevision };
  writeInFlight = write; statusGeneration += 1; readInFlight = null;
  clearError(); report("saving"); renderStatus();
  try {
    const args = { viewId, sessionId: write.sessionId, action };
    if (action === "preset") args.preset = preset;
    const result = await callTool(args);
    if (writeInFlight !== write || write.epoch !== targetEpoch || selectedId !== write.sessionId) return;
    const next = result?.isError ? null : parseStatus(result?.structuredContent, write.sessionId);
    if (!next) showError(result?._meta?.messageKey || "actionFailed");
    else {
      acceptStatus(next, write);
      statusGeneration += 1;
      if (action === "preset") report("presetChanged", { preset: policyName(next.preset) });
      else if (action === "enable" || action === "disable") report("saved");
      else report(next.frozen ? "paused" : "resumed");
    }
  } catch {
    if (writeInFlight === write && write.epoch === targetEpoch && selectedId === write.sessionId) showError("actionFailed");
  } finally {
    if (writeInFlight === write) {
      writeInFlight = null;
      renderStatus();
      if (action === "freeze" && panelOpen) freezeButton.focus();
      if (panelOpen && (!document.activeElement || document.activeElement === document.body)) {
        if (action === "disable" && !sessionToggle.hidden) sessionToggle.focus();
        if (action === "enable" && sessionToggle.hidden) $("session-settings").focus();
      }
      if (!capsule.hidden || !errorBox.hidden) void fetchStatus();
    }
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
  else if (data.method === "ui/notifications/host-context-changed") applyHostContext(data.params);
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
  if (!event.isTrusted || capsule.hidden) return;
  panelOpen = !panelOpen;
  capsule.setAttribute("aria-expanded", String(panelOpen));
  $("panel").hidden = !panelOpen;
  renderStatus();
  if (panelOpen) {
    if (!sessions.length && !listLoading) void loadSessions(true);
    if (selectedId && !statusData) void fetchStatus();
  }
});
window.addEventListener("languagechange", () => {
  if (!hostLocale) applyEffectiveLocale();
});
localeSelect.addEventListener("change", () => {
  draft.uiLocale = localeSelect.value;
  if (!parseField("uiLocale").dirty) delete draft.uiLocale;
  applyEffectiveLocale();
  renderAdvanced();
});
advancedEl.addEventListener("toggle", () => {
  if (advancedEl.open && !prefLoaded) void loadPreferences();
  renderAdvanced();
});
routes.addEventListener("toggle", renderAdvanced);
routeAdd.addEventListener("click", event => {
  if (!event.isTrusted || routeAdd.disabled) return;
  const rows = parseField(ROUTES).rows;
  editRoutes([...rows, { provider: "", model: "" }]);
  $("route-" + rows.length + "-provider").focus();
});
routeReset.addEventListener("click", event => {
  if (!event.isTrusted || routeReset.disabled) return;
  draft[ROUTES] = "";
  renderAdvanced();
  $("routes-title").focus();
});
fixField.addEventListener("click", event => {
  if (!event.isTrusted || fixField.hidden) return;
  const name = fixField.dataset.field;
  let target;
  if (name === ROUTES) {
    routes.open = true;
    target = routes.querySelector('input[aria-invalid="true"]') ?? routeReset;
  } else {
    const refs = fieldControls.get(name);
    target = refs.custom && !refs.custom.hidden ? refs.custom : refs.control;
  }
  target.closest(".adv-group").open = true;
  target.focus();
});
saveAdvancedButton.addEventListener("click", event => { if (event.isTrusted) void savePreferences(); });
discardAdvancedButton.addEventListener("click", event => {
  if (!event.isTrusted || prefSaving) return;
  draft = {}; prefError("");
  applyEffectiveLocale();
  for (const name of fieldControls.keys()) syncField(name);
  renderAdvanced();
});
reloadAdvancedButton.addEventListener("click", event => {
  if (!event.isTrusted) return;
  void loadPreferences(true);
});
refreshSessionsButton.addEventListener("click", event => { if (event.isTrusted && connected) void loadSessions(false); });
refreshStatusButton.addEventListener("click", event => {
  if (event.isTrusted && connected && selectedId) { clearError(); report("refreshing"); void fetchStatus(!!statusData?.readOnly); }
});
sessionToggle.addEventListener("click", event => {
  if (event.isTrusted && statusData?.enabled === false) void sendAction("enable");
});
disableSession.addEventListener("click", event => {
  if (event.isTrusted && !disableSession.disabled) void sendAction("disable");
});
freezeButton.addEventListener("click", event => {
  if (!event.isTrusted || !connected || !statusData || writeInFlight || document.hidden || !panelOpen) return;
  if (statusData.frozen) void sendAction("unfreeze");
  else showFreezeConfirmation(freezeConfirmation.hidden);
});
$("confirm-freeze").addEventListener("click", event => {
  if (event.isTrusted) void sendAction("freeze");
});
function dismissFreeze(event) {
  if (!event.isTrusted || freezeConfirmation.hidden) return;
  showFreezeConfirmation(false);
  freezeButton.focus();
}
cancelFreeze.addEventListener("click", dismissFreeze);
document.addEventListener("keydown", event => {
  if (event.key === "Escape") dismissFreeze(event);
});
inheritPreset.addEventListener("click", event => {
  if (event.isTrusted && !inheritPreset.hidden) void sendAction("preset", "inherit");
});
for (const button of presetButtons) {
  button.addEventListener("click", event => {
    if (!event.isTrusted || !connected || !statusData || writeInFlight || document.hidden) return;
    const preset = button.dataset.preset;
    if (statusData.preset !== preset || statusData.presetOverride === false) void sendAction("preset", preset);
  });
}
$("agent-cache").addEventListener("toggle", () => {
  if ($("agent-cache").open && !document.hidden && panelOpen) void fetchStatus(true);
});
for (const id of ["refresh-children", "read-history"]) {
  $(id).addEventListener("click", event => {
    if (event.isTrusted) void fetchStatus(true);
  });
}
function pollStatus(recoverOwnership) {
  if (!selectedId) return;
  if (statusData?.managed === false) {
    if (!recoverOwnership || (prefValues.showStatusPill ?? layerDefaults.showStatusPill) === false) return;
  } else if (capsule.hidden) return;
  void fetchStatus();
}
window.addEventListener("focus", () => {
  void syncBridge();
  if (!connected || document.hidden || !panelOpen) return;
  pollStatus(true);
  if (!prefSaving && !prefLoading && Object.keys(draft).length === 0) void loadPreferences(true);
});
document.addEventListener("visibilitychange", () => {
  void syncBridge();
  if (!connected || document.hidden || !panelOpen) return;
  pollStatus(true);
  void loadSessions(true);
});
setInterval(() => {
  void refreshActivity();
  if (!connected || document.hidden || !panelOpen) return;
  pollTicks += 1;
  pollStatus(pollTicks % 2 === 0);
  if (pollTicks % 5 === 0) void loadSessions(true);
}, 4000);

buildAdvancedForm();
if (bridgeFeedback) notice(bridgeFeedback, "bridgeLoading");
applyEffectiveLocale();

async function initialize() {
  const result = await request("ui/initialize", {
    protocolVersion: "2026-01-26", appInfo: { name: "Live Compact", version: ${scriptData(ENGINE_VERSION)} }, appCapabilities: {},
  });
  applyHostContext(result.hostContext);
  send({ method: "ui/notifications/initialized", params: {} });
  if (!result.hostCapabilities?.serverTools) {
    report(""); showError("unavailable"); renderAll(); return;
  }
  connected = true;
  renderAll();
  void syncBridge();
  void loadSessions(false);
  void loadPreferences();
}
initialize().catch(() => { report(""); showError("reopen"); renderAll(); });
</script>
</body>
</html>`;
}
