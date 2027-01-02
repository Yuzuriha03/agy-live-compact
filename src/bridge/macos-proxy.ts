import { execFile } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";

const run = promisify(execFile);

export function parseMacProxy(text: string) {
  const lines = text.trim().split(/\r?\n/);
  if (lines.shift() !== "<dictionary> {" || lines.pop() !== "}") throw Error("Invalid macOS proxy snapshot");
  const fields = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;
  for (const line of lines) {
    // Nested per-interface settings are not the active global configuration.
    const pair = /^  (\w+) : (.*)$/.exec(line);
    if (pair) {
      fields.set(pair[1]!, pair[2]!);
      inExceptions = pair[1] === "ExceptionsList" && pair[2] === "<array> {";
    } else if (line === "  }") {
      inExceptions = false;
    } else if (inExceptions) {
      const entry = /^    \d+ : (.+)$/.exec(line);
      if (entry) exceptions.push(entry[1]!);
    }
  }
  if (fields.get("ExcludeSimpleHostnames") === "1") exceptions.push("<local>");
  function address(kind: "HTTP" | "HTTPS" | "SOCKS") {
    if (fields.get(kind + "Enable") !== "1") return;
    const host = fields.get(kind + "Proxy");
    const port = fields.get(kind + "Port");
    if (!host || /[\s/?#@\\]/.test(host) || !port || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
      throw Error("Invalid macOS proxy endpoint");
    }
    const name = net.isIPv6(host) ? "[" + host + "]" : host;
    if (name.includes(":") && !net.isIPv6(name.slice(1, -1))) throw Error("Invalid macOS proxy host");
    // macOS Secure Web Proxy is HTTP CONNECT for an HTTPS destination.
    return (kind === "SOCKS" ? "socks5h://" : "http://") + name + ":" + port;
  }
  return {
    http: address("HTTP"), https: address("HTTPS"), socks: address("SOCKS"),
    bypass: exceptions.join(","),
    automatic: fields.get("ProxyAutoConfigEnable") === "1" || fields.get("ProxyAutoDiscoveryEnable") === "1",
  };
}

async function systemProxy() {
  const { stdout } = await run("/usr/sbin/scutil", ["--proxy"], { timeout: 3000, maxBuffer: 512 * 1024 });
  return stdout;
}

// Share a single in-flight read between concurrent requests. A LaunchAgent
// has no interactive shell from which to inherit changes to the system proxy.
export class MacProxyReader {
  private sample?: Promise<ReturnType<typeof parseMacProxy>>;
  private sampledAt = 0;

  constructor(private readonly readText = systemProxy) {}

  read(interval: number) {
    const age = performance.now() - this.sampledAt;
    if (!this.sample || age >= interval) {
      this.sampledAt = Infinity;
      this.sample = this.readText().then(parseMacProxy).catch(() => {
        throw Object.assign(Error("Cannot read macOS proxy settings"), { code: "MACOS_PROXY_UNAVAILABLE" });
      }).finally(() => { this.sampledAt = performance.now(); });
    }
    return this.sample;
  }
}
