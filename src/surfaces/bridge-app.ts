import { randomUUID } from "node:crypto";
import { bridgePreference, canConfigureStartup } from "../bridge/startup.js";
import type { LiveCompactSettings } from "../types.js";
import { bridgePanel } from "./bridge-panel.js";
import { sessionPanel } from "./session-panel.js";
import { applySessionControl } from "../host/session-controls.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import { loadSettings } from "../config/settings.js";
import { sessionPreferences } from "../config/preferences.js";

const title = "Live Compact 设置";
const resource = {
  uri: "ui://live-compact/settings.html",
  name: "bridge_settings",
  title,
  mimeType: "text/html;profile=mcp-app",
};

const bridgeAppTools = [
  {
    name: "bridge_settings",
    title,
    description: "打开 Live Compact 设置。",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: {
      ui: { resourceUri: resource.uri, visibility: ["app"] },
      "com.google.antigravity/ui": { entrypoints: [{ type: "global", title }] },
    },
  },
  {
    name: "bridge_switch",
    title: "Bridge",
    description: "读取或更新 Bridge 开关。",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        viewId: { type: "string" },
        enabled: { type: "boolean" },
        revision: { type: "string" },
      },
      required: ["viewId"],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
];

const sessions = {
  uri: "ui://live-compact/sessions.html",
  name: "session_panel",
  title: "Live Compact 会话",
  mimeType: resource.mimeType,
};

const sessionTools = [
  {
    name: sessions.name,
    title: sessions.title,
    description: "查看当前用量并管理本会话的压缩策略与暂停状态。",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: {
      ui: { resourceUri: sessions.uri, visibility: ["app"] },
      "com.google.antigravity/ui": { entrypoints: [
        { type: "aux_pane", title: sessions.title }, { type: "global", title: sessions.title },
      ] },
    },
  },
  {
    name: "session_control",
    title: "会话压缩",
    description: "读取会话用量或更新用户选定的会话。",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object", required: ["viewId"], additionalProperties: false,
      properties: {
        viewId: { type: "string" }, sessionId: { type: "string" },
        action: { type: "string", enum: ["status", "freeze", "unfreeze", "preset", "preferences"] },
        revision: { type: "string" }, changes: { type: "object" },
        preset: { type: "string", enum: ["latest", "vnext", "paper-v1", "experimental"] },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
];

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toolError(text: string) {
  return { isError: true, content: [{ type: "text", text }] };
}

/** One instance per stdio connection. The view ID travels only in the HTML resource. */
export class BridgeApp {
  private viewId?: string;
  private sessionView?: string;
  readonly tools;
  private readonly available;

  constructor(private readonly settings: LiveCompactSettings, capabilities: unknown) {
    const panes = BridgeApp.entrypoints(capabilities);
    const bridge = panes.includes("global") && canConfigureStartup(settings);
    const panel = panes.includes("aux_pane") || panes.includes("global");
    this.tools = [...(bridge ? bridgeAppTools : []), ...(panel ? sessionTools : [])];
    this.available = [...(bridge ? [resource] : []), ...(panel ? [sessions] : [])];
  }

  private static entrypoints(capabilities: unknown): unknown[] {
    if (!isObject(capabilities) || !isObject(capabilities.extensions)) return [];
    const ui = capabilities.extensions["io.modelcontextprotocol/ui"];
    const agy = capabilities.extensions["com.google.antigravity/ui"];
    if (!isObject(ui) || !isObject(agy)) return [];
    if (ui.mimeTypes !== undefined &&
        (!Array.isArray(ui.mimeTypes) || !ui.mimeTypes.includes(resource.mimeType))) return [];
    return Array.isArray(agy.entrypoints) ? agy.entrypoints : [];
  }

  resources(method: string, uri: unknown) {
    if (method === "resources/list") return { result: { resources: this.available } };
    if (method === "resources/templates/list") return { result: { resourceTemplates: [] } };
    if (method !== "resources/read") return undefined;
    const selected = this.available.find(r => r.uri === uri);
    if (!selected) return { error: { code: -32002, message: "Resource not found" } };

    // Multiple open views on the same connection must keep working together.
    const text = selected === sessions
      ? sessionPanel(this.sessionView ??= randomUUID()) : bridgePanel(this.viewId ??= randomUUID());
    return { result: { contents: [{ uri, mimeType: selected.mimeType, text }] } };
  }

  async call(name: string, args: unknown, getStore: () => Promise<ISpineStore>) {
    if (!isObject(args)) return toolError("设置参数无效。");
    if (!this.tools.some(t => t.name === name)) return toolError("当前视图不可用。");
    const keys = Object.keys(args);
    if (name === sessions.name || name === "bridge_settings") {
      if (keys.length) return toolError("请从 AGY 插件菜单打开设置。");
      return { content: [{ type: "text", text: name === sessions.name ? sessions.title : title }] };
    }
    if (name === "session_control") {
      if (!this.sessionView || args.viewId !== this.sessionView) return toolError("请重新打开会话面板。");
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
        return { structuredContent: { sessions: store.recentSessions() }, content: [{ type: "text", text: sessions.title }] };
      }
      if (typeof args.sessionId !== "string" || typeof args.action !== "string" ||
          !["status", "freeze", "unfreeze", "preset"].includes(args.action) ||
          (args.action === "preset" ? typeof args.preset !== "string" : args.preset !== undefined) ||
          keys.some(key => !["viewId", "sessionId", "action", "preset"].includes(key))) {
        return toolError("会话操作无效。");
      }
      try {
        const state = await applySessionControl(store, loadSettings(), args.sessionId, args.action, args.preset as string | undefined);
        return { structuredContent: state, content: [{ type: "text", text: sessions.title }] };
      } catch {
        return toolError("无法读取或保存该会话的设置。");
      }
    }
    if (name !== "bridge_switch" || !this.viewId || args.viewId !== this.viewId) {
      return toolError("请从 AGY 插件菜单重新打开设置。");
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
