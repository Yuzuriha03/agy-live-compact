import net from "node:net";
import type { LiveCompactSettings } from "../types.js";
import { readIdeProxy } from "./ide-settings.js";
import { MacProxyReader } from "./macos-proxy.js";
import { openWindowsProxyReader, proxyUnavailable, WindowsProxyMonitor } from "./windows-proxy.js";

export type ProxySource = "settings" | "environment" | "windows" | "macos" | "bypass" | "direct";
export interface OutboundRoute {
  source: ProxySource;
  proxy?: URL;
}

export interface WindowsProxy {
  enabled: boolean;
  server?: string;
  bypass?: string;
  pac?: boolean;
}

export function hostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

export function upstreamBase(value: string): string {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || url.search || url.port === "0") {
    throw Error("Expected an HTTP(S) upstream base without credentials, query or fragment");
  }
  return url.href.replace(/\/+$/, "");
}

export function safeOrigin(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
  } catch {
    // Never include an unparsed address in diagnostics.
  }
  return "(invalid endpoint)";
}

export function portOf(url: URL): number {
  return Number(url.port || (url.protocol === "https:" ? 443 : url.protocol === "http:" ? 80 : 1080));
}

export function isLocalHost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return name === "localhost" || name.endsWith(".localhost") || name === "::1" ||
    name === "::" || name === "0.0.0.0" || (net.isIPv4(name) && name.startsWith("127.")) ||
    /^::ffff:7f[0-9a-f]{2}:/.test(name);
}

function matchesSubnet(host: string, pattern: string): boolean {
  const [address, bits] = pattern.split("/");
  const family = net.isIP(host);
  if (!address || !bits || !family || net.isIP(address) !== family || !/^\d+$/.test(bits)) return false;
  if (Number(bits) > (family === 4 ? 32 : 128)) return false;
  const type = family === 4 ? "ipv4" : "ipv6";
  const block = new net.BlockList();
  block.addSubnet(address, Number(bits), type);
  return block.check(host, type);
}

export function bypassesProxy(target: URL, list: string, exactHost = false): boolean {
  const host = hostname(target).toLowerCase().replace(/\.$/, "");
  for (const token of list.toLowerCase().split(/[,;\s]+/)) {
    if (!token) continue;
    if (token === "*") return true;
    if (token === "<local>" && !host.includes(".") && !net.isIP(host)) return true;
    const endpoint = net.isIP(token) ? null : /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(token);
    if (endpoint && Number(endpoint[2]) !== portOf(target)) continue;
    const pattern = (endpoint?.[1] ?? token).replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (host === pattern) return true;
    if (pattern.includes("/") && matchesSubnet(host, pattern)) return true;
    if (pattern.includes("*") || pattern.includes("?")) {
      const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
      if (new RegExp("^" + escaped + "$").test(host)) return true;
    } else if (!exactHost && !net.isIP(host)) {
      const suffix = pattern.replace(/^\./, "");
      if (host === suffix || host.endsWith("." + suffix)) return true;
    }
  }
  return false;
}

export function parseProxy(raw: string): URL {
  if (!raw.includes("://") && !/^(?:\[[^\]]+\]|[^/:@\s]+):\d+$/.test(raw)) {
    throw Error("Expected a proxy URL or host:port");
  }
  const url = new URL(raw.includes("://") ? raw : "http://" + raw);
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol) ||
      !url.hostname || !portOf(url) || (url.pathname && url.pathname !== "/") || url.search || url.hash) {
    throw Error("Unsupported proxy URL");
  }
  if (url.protocol.startsWith("socks") && /[^\x21-\x7e]/.test(url.hostname)) throw Error("Invalid SOCKS address");
  if (url.username || url.password) {
    const user = decodeURIComponent(url.username);
    const secret = decodeURIComponent(url.password);
    if (!user || user.includes(":") || (url.protocol.startsWith("socks") &&
        (!secret || Buffer.byteLength(secret) > 255 || Buffer.byteLength(user) > 255))) {
      throw Error("Invalid proxy authentication settings");
    }
  }
  return url;
}

export function selectWindowsProxy(config: WindowsProxy, target: URL): OutboundRoute {
  if (config.pac) throw Error("PAC requires an explicit proxy selection");
  if (!config.enabled) return { source: "direct" };
  if (bypassesProxy(target, config.bypass ?? "", true)) return { source: "bypass" };
  const server = config.server?.trim();
  if (!server) throw Error("Windows proxy enabled without a server");
  if (!/^\w+\s*=/.test(server)) return { source: "windows", proxy: parseProxy(server) };
  const entries = new Map<string, string>();
  for (const item of server.split(";")) {
    if (!item.trim()) continue;
    const [name, ...value] = item.split("=");
    entries.set(name!.trim().toLowerCase(), value.join("=").trim());
  }
  const value = entries.get(target.protocol.slice(0, -1));
  if (value !== undefined) {
    if (!value) throw Error("Empty Windows proxy");
    // The https= key names the destination protocol, not TLS to the proxy.
    return { source: "windows", proxy: parseProxy(value) };
  }
  if (entries.has("socks")) {
    const socks = entries.get("socks")!;
    if (!/^socks5h?:\/\//i.test(socks)) throw Error("Specify the SOCKS version explicitly");
    return { source: "windows", proxy: parseProxy(socks) };
  }
  if (!entries.has("http") && !entries.has("https")) throw Error("Invalid Windows proxy");
  return { source: "direct" };
}

function environmentProxy(target: URL) {
  const env = process.env;
  const scheme = target.protocol === "https:" ? env.https_proxy || env.HTTPS_PROXY : env.http_proxy || env.HTTP_PROXY;
  return scheme || env.all_proxy || env.ALL_PROXY;
}

function bypass(target: URL, settings: LiveCompactSettings) {
  return bypassesProxy(target, settings.noProxy) ||
    bypassesProxy(target, process.env.no_proxy ?? process.env.NO_PROXY ?? "");
}

export class ProxyResolver {
  private monitor?: WindowsProxyMonitor;

  constructor(
    private readonly openReader = process.platform === "win32" ? openWindowsProxyReader : undefined,
    private readonly macReader = process.platform === "darwin" ? new MacProxyReader() : undefined,
  ) {}

  // Warm the system route at bind time, in parallel with opening storage.
  // Explicit proxy settings and loopback-only deployments need no reader.
  configure(settings: LiveCompactSettings) {
    if (!this.openReader) return;
    const automatic = settings.upstreamProxy === "auto" &&
      [settings.codeAssistUpstream, settings.geminiApiUpstream].some(base => {
        const target = new URL(base);
        return !isLocalHost(hostname(target)) && !environmentProxy(target) && !bypass(target, settings);
      });
    if (automatic && this.monitor?.interval === settings.proxyRefreshIntervalMs) return;
    this.close();
    if (automatic) this.monitor = new WindowsProxyMonitor(settings.proxyRefreshIntervalMs, this.openReader);
  }

  close() {
    this.monitor?.close();
    this.monitor = undefined;
  }

  async select(target: URL, settings: LiveCompactSettings, listenPort: number): Promise<OutboundRoute> {
    const host = hostname(target);
    if (isLocalHost(host)) {
      if (portOf(target) === listenPort) throw Error("Upstream points back to the Bridge");
      return { source: "bypass" };
    }
    const configured = settings.upstreamProxy;
    if (configured === "direct") return { source: "direct" };
    if (bypass(target, settings)) return { source: "bypass" };

    let route: OutboundRoute;
    if (configured === "ide") {
      const ide = readIdeProxy();
      if (bypassesProxy(target, ide.bypass)) return { source: "bypass" };
      route = { source: "settings", proxy: parseProxy(ide.address) };
    } else if (configured !== "auto") {
      route = { source: "settings", proxy: parseProxy(configured) };
    } else {
      const value = environmentProxy(target);
      if (value) {
        route = { source: "environment", proxy: parseProxy(value.trim()) };
      } else if (this.openReader) {
        if (!this.monitor) throw proxyUnavailable();
        route = selectWindowsProxy(await this.monitor.read(), target);
      } else if (this.macReader) {
        const snapshot = await this.macReader.read(settings.proxyRefreshIntervalMs);
        if (bypassesProxy(target, snapshot.bypass, true)) return { source: "bypass" };
        if (snapshot.automatic) throw Error("PAC or automatic discovery requires an explicit proxy selection");
        const destination = target.protocol === "https:" ? snapshot.https : snapshot.http;
        const address = destination ?? snapshot.socks;
        route = address ? { source: "macos", proxy: parseProxy(address) } : { source: "direct" };
      } else {
        route = { source: "direct" };
      }
    }
    if (route.proxy && isLocalHost(hostname(route.proxy)) && portOf(route.proxy) === listenPort) {
      throw Error("Proxy points back to the Bridge");
    }
    return route;
  }
}

export function describeRoute(route: OutboundRoute): string {
  if (!route.proxy) return route.source;
  return route.source + " " + route.proxy.protocol + "//" + route.proxy.host;
}
