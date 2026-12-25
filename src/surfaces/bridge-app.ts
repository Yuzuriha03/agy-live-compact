import { randomUUID } from "node:crypto";
import { bridgePreference, canConfigureStartup } from "../bridge/startup.js";
import type { LiveCompactSettings } from "../types.js";
import { bridgePanel } from "./bridge-panel.js";

const title = "Live Compact 设置";
const resource = {
  uri: "ui://live-compact/settings.html",
  name: "bridge_settings",
  title,
  mimeType: "text/html;profile=mcp-app",
};

export const bridgeAppTools = [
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

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toolError(text: string) {
  return { isError: true, content: [{ type: "text", text }] };
}

/** One instance per stdio connection. The view ID travels only in the HTML resource. */
export class BridgeApp {
  private viewId?: string;

  constructor(private readonly settings: LiveCompactSettings) {}

  static supported(capabilities: unknown, settings: LiveCompactSettings): boolean {
    if (!isObject(capabilities) || !isObject(capabilities.extensions)) return false;
    const ui = capabilities.extensions["io.modelcontextprotocol/ui"];
    const agy = capabilities.extensions["com.google.antigravity/ui"];
    if (!isObject(ui) || !isObject(agy)) return false;
    if (ui.mimeTypes !== undefined &&
        (!Array.isArray(ui.mimeTypes) || !ui.mimeTypes.includes(resource.mimeType))) return false;
    return Array.isArray(agy.entrypoints) && agy.entrypoints.includes("global") &&
      canConfigureStartup(settings);
  }

  resources(method: string, uri: unknown) {
    if (method === "resources/list") return { result: { resources: [resource] } };
    if (method === "resources/templates/list") return { result: { resourceTemplates: [] } };
    if (method !== "resources/read") return undefined;
    if (uri !== resource.uri) return { error: { code: -32002, message: "Resource not found" } };

    // Multiple open views on the same connection must keep working together.
    this.viewId ??= randomUUID();
    const text = bridgePanel(this.viewId);
    return { result: { contents: [{ uri: resource.uri, mimeType: resource.mimeType, text }] } };
  }

  async call(name: string, args: unknown) {
    if (!isObject(args)) return toolError("设置参数无效。");
    const keys = Object.keys(args);
    if (name === "bridge_settings") {
      if (keys.length) return toolError("请从 AGY 插件菜单打开设置。");
      return { content: [{ type: "text", text: title }] };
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
