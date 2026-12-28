import { randomUUID } from "node:crypto";
import { bridgeActivity, bridgePreference, canConfigureStartup } from "../bridge/startup.js";
import type { LiveCompactSettings } from "../types.js";
import type { I18nKey } from "../i18n/en.js";
import { sessionPanel } from "./session-panel.js";
import { applySessionControl, SESSION_ACTIONS } from "../host/session-controls.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import { loadSettings } from "../config/settings.js";
import { sessionPreferences } from "../config/preferences.js";

const resource = {
  uri: "ui://live-compact/sessions.html",
  name: "session_panel",
  title: "Live Compact",
  mimeType: "text/html;profile=mcp-app",
};

const bridgeSwitch = {
  name: "bridge_switch",
  title: "Bridge",
  description: "读取或更新 Bridge 开关。",
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: "object",
    properties: {
      viewId: { type: "string" },
      activity: { type: "boolean" },
      enabled: { type: "boolean" },
      revision: { type: "string" },
    },
    required: ["viewId"],
    additionalProperties: false,
  },
  _meta: { ui: { visibility: ["app"] } },
};

function panelTool(panes: string[]) {
  return {
    name: resource.name,
    title: resource.title,
    description: "查看当前用量、峰值和预计节省，管理会话压缩策略与插件设置。",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: {
      ui: { resourceUri: resource.uri, visibility: ["app"] },
      "com.google.antigravity/ui": { entrypoints: panes.map(type => ({ type, title: resource.title })) },
    },
  };
}

const sessionControl = {
  name: "session_control",
  title: "会话压缩",
  description: "读取会话用量或更新用户选定的会话。",
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: "object", required: ["viewId"], additionalProperties: false,
    properties: {
      viewId: { type: "string" }, sessionId: { type: "string" },
      action: { type: "string", enum: [...SESSION_ACTIONS, "preferences"] },
      details: { type: "boolean" },
      revision: { type: "string" }, changes: { type: "object" },
      preset: { type: "string", enum: ["latest", "vnext", "paper-v1", "experimental", "inherit"] },
    },
  },
  _meta: { ui: { visibility: ["app"] } },
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toolError(text: string, messageKey?: I18nKey) {
  return { isError: true, content: [{ type: "text", text }], ...(messageKey && { _meta: { messageKey } }) };
}

/** One instance per stdio connection. The view ID travels only in the HTML resource. */
export class BridgeApp {
  private viewId?: string;
  readonly tools;
  private readonly hasBridge: boolean;

  constructor(private readonly settings: LiveCompactSettings, capabilities: unknown) {
    const panes = BridgeApp.entrypoints(capabilities);
    this.hasBridge = panes.includes("global") && canConfigureStartup(settings);
    this.tools = panes.length ? [panelTool(panes), sessionControl, ...(this.hasBridge ? [bridgeSwitch] : [])] : [];
  }

  private static entrypoints(capabilities: unknown): string[] {
    if (!isObject(capabilities) || !isObject(capabilities.extensions)) return [];
    const ui = capabilities.extensions["io.modelcontextprotocol/ui"];
    const agy = capabilities.extensions["com.google.antigravity/ui"];
    if (!isObject(ui) || !isObject(agy)) return [];
    if (ui.mimeTypes !== undefined &&
        (!Array.isArray(ui.mimeTypes) || !ui.mimeTypes.includes(resource.mimeType))) return [];
    const supported = agy.entrypoints;
    return Array.isArray(supported) ? ["global", "aux_pane"].filter(type => supported.includes(type)) : [];
  }

  resources(method: string, uri: unknown) {
    if (method === "resources/list") return { result: { resources: [resource] } };
    if (method === "resources/templates/list") return { result: { resourceTemplates: [] } };
    if (method !== "resources/read") return undefined;
    if (uri !== resource.uri) return { error: { code: -32002, message: "Resource not found" } };

    // Multiple open views on the same connection must keep working together.
    const text = sessionPanel(this.viewId ??= randomUUID(), this.hasBridge);
    return { result: { contents: [{ uri, mimeType: resource.mimeType, text }] } };
  }

  async call(name: string, args: unknown, getStore: () => Promise<ISpineStore>) {
    if (!isObject(args)) return toolError("设置参数无效。");
    if (!this.tools.some(t => t.name === name)) return toolError("当前视图不可用。", "unavailable");
    const keys = Object.keys(args);
    if (name === resource.name) {
      if (keys.length) return toolError("请从 AGY 插件菜单打开设置。");
      return { content: [{ type: "text", text: resource.title }] };
    }
    if (!this.viewId || args.viewId !== this.viewId) return toolError("请重新打开 Live Compact。", "reopen");
    if (name === "session_control") {
      if (args.action === "preferences") {
        if (keys.some(key => !["viewId", "action", "revision", "changes"].includes(key))) {
          return toolError("全局设置参数无效。");
        }
        try {
          const draft = await sessionPreferences(this.settings.shadowDir, args.revision, args.changes);
          return { structuredContent: draft, content: [{ type: "text", text: "Live Compact 高级设置" }] };
        } catch {
          return toolError("设置已变化或存在无效值，请重新加载并核对。");
        }
      }
      const store = await getStore();
      if (keys.length === 1) {
        return { structuredContent: { sessions: store.recentSessions() }, content: [{ type: "text", text: resource.title }] };
      }
      if (typeof args.sessionId !== "string" || typeof args.action !== "string" ||
          !SESSION_ACTIONS.includes(args.action) ||
          (args.details !== undefined && (args.action !== "status" || typeof args.details !== "boolean")) ||
          (args.action === "preset" ? typeof args.preset !== "string" : args.preset !== undefined) ||
          keys.some(key => !["viewId", "sessionId", "action", "preset", "details"].includes(key))) {
        return toolError("会话操作无效。");
      }
      try {
        const state = await applySessionControl(
          store, loadSettings(), args.sessionId, args.action, args.preset as string | undefined,
          { dock: true, details: args.details === true },
        );
        return { structuredContent: state, content: [{ type: "text", text: resource.title }] };
      } catch {
        return toolError("无法读取或保存该会话的设置。");
      }
    }
    if (name !== "bridge_switch" || !this.hasBridge) {
      return toolError("请从 AGY 插件菜单重新打开设置。");
    }
    if (keys.length === 2 && args.activity === true) {
      try {
        const activity = await bridgeActivity(this.settings);
        return { structuredContent: activity, content: [{ type: "text", text: "Bridge" }] };
      } catch {
        return toolError("暂时无法读取 Bridge 状态。", "bridgeReadError");
      }
    }
    let change: { enabled: boolean; revision: string } | undefined;
    if (keys.length !== 1) {
      if (keys.length !== 3 || typeof args.enabled !== "boolean" || typeof args.revision !== "string") {
        return toolError("设置参数无效。");
      }
      change = { enabled: args.enabled, revision: args.revision };
    }
    try {
      const state = await bridgePreference(this.settings, change);
      return {
        ...(change && state.enabled !== change.enabled ? { isError: true } : {}),
        structuredContent: state,
        content: [{ type: "text", text: state.message || (state.enabled ? "Bridge 已开启" : "Bridge 已关闭") }],
      };
    } catch {
      return toolError("无法读取或保存 Bridge 设置，请重新打开设置后重试。");
    }
  }
}
