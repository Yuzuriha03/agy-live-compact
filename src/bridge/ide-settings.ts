import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function ideSettingsPaths(): string[] {
  const home = os.homedir();
  const root = process.platform === "win32" ? process.env.APPDATA || path.join(home, "AppData", "Roaming")
    : process.platform === "darwin" ? path.join(home, "Library", "Application Support")
    : process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  return ["Antigravity IDE", "Antigravity", path.join("Google", "Antigravity")]
    .map(name => path.join(root, name, "User", "settings.json"));
}

const endpointKey = "jetski.cloudCodeUrl";

// Mask comments and trailing commas without changing offsets or touching strings.
// Only the top-level endpoint property is edited. All other JSONC is kept as-is.
export function parseIdeSettings(text: string) {
  const stripped = text.replace(/^\uFEFF/, " ").replace(
    /"(?:[^"\\]|\\.)*"|\/\/[^\n\r]*|\/\*[\s\S]*?\*\//g,
    token => token.startsWith('"') ? token : " ".repeat(token.length)
  );
  const clean = stripped.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, token => token === "," ? " " : token);
  const settings = JSON.parse(clean);
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw Error("Invalid IDE settings");
  const endpoint = settings[endpointKey];
  if (endpoint !== undefined && typeof endpoint !== "string") throw Error("Invalid IDE endpoint");

  function changeEndpoint(value: string | null): string {
    const tokens = [...stripped.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]/g)];
    let depth = 0;
    let at = -1;
    for (const [i, token] of tokens.entries()) {
      if (token[0] === "{" || token[0] === "[") depth++;
      if (token[0] === "}" || token[0] === "]") depth--;
      if (depth === 1 && token[0].startsWith('"') && tokens[i + 1]?.[0] === ":" &&
          JSON.parse(token[0]) === endpointKey) {
        if (at >= 0) throw Error("Duplicate IDE endpoint");
        at = i;
      }
    }
    if (at < 0) {
      if (value === null) return text;
      const index = clean.indexOf("{") + 1;
      const eol = text.includes("\r\n") ? "\r\n" : "\n";
      const prop = JSON.stringify(endpointKey) + ": " + JSON.stringify(value);
      return text.slice(0, index) + eol + "  " + prop + (Object.keys(settings).length ? "," : "") + text.slice(index);
    }
    const key = tokens[at]!;
    const field = tokens[at + 2]!;
    const end = field.index + field[0].length;
    if (value !== null) return text.slice(0, field.index) + JSON.stringify(value) + text.slice(end);
    const next = tokens[at + 3]!;
    if (next[0] === ",") return text.slice(0, key.index) + text.slice(end, next.index) + text.slice(next.index + 1);
    const prev = tokens[at - 1]!;
    const prefix = prev[0] === "," ? text.slice(0, prev.index) + text.slice(prev.index + 1, key.index) : text.slice(0, key.index);
    return prefix + text.slice(end);
  }

  return { settings: settings as Record<string, unknown>, endpoint: endpoint as string | undefined, changeEndpoint };
}

export function readIdeProxy() {
  const proxies = new Map<string, { address: string; bypass: string }>();
  for (const file of ideSettingsPaths()) {
    if (!fs.existsSync(file)) continue;
    const { settings } = parseIdeSettings(fs.readFileSync(file, "utf8"));
    const address = settings["http.proxy"];
    if (typeof address !== "string" || !address.trim()) continue;
    const rules = settings["http.noProxy"];
    const bypass = Array.isArray(rules) ? rules.join(",") : typeof rules === "string" ? rules : "";
    proxies.set(JSON.stringify([address, bypass]), { address: address.trim(), bypass });
  }
  if (proxies.size !== 1) throw Error("IDE proxy missing or ambiguous");
  return [...proxies.values()][0]!;
}
