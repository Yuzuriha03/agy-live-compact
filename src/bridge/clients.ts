import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export type AgyClient = "cli" | "app" | "ide";

function clientLocations(client: AgyClient): string[] {
  const home = homedir();
  const name = client === "ide" ? "Antigravity IDE" : "Antigravity";
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const roots = [
      path.join(local, "Programs"),
      process.env.ProgramW6432,
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
    ].filter((root): root is string => !!root && path.isAbsolute(root));
    if (client === "cli") {
      return [
        path.join(home, ".gemini", "bin", "agy.exe"),
        ...roots.map(root => path.join(root, "Antigravity", "bin", "agy.exe")),
      ];
    }
    return roots.map(root => path.join(root, name, name + ".exe"));
  }

  if (client === "cli") {
    return [
      path.join(home, ".gemini", "bin", "agy"),
      path.join(home, ".local", "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
      "/usr/bin/agy",
    ];
  }
  if (process.platform === "darwin") {
    return ["/Applications", path.join(home, "Applications")].flatMap(root => {
      const bin = path.join(root, name + ".app", "Contents", "MacOS");
      return [path.join(bin, name), path.join(bin, "Electron")];
    });
  }

  const executable = client === "ide" ? "antigravity-ide" : "antigravity";
  return [
    path.join("/usr/share", executable, executable),
    path.join("/opt", executable, executable),
    path.join("/usr/local/bin", executable),
    path.join("/usr/bin", executable),
  ];
}

function* executableCandidates(client: AgyClient, cwd: string): Generator<string> {
  yield* clientLocations(client);
  const names = {
    cli: ["agy"],
    app: ["antigravity"],
    ide: ["antigravity-ide", "Antigravity IDE"],
  }[client];
  yield* searchPath(names, cwd);
}

function* searchPath(names: string[], cwd: string): Generator<string> {
  const windows = process.platform === "win32";
  for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
    const directory = windows ? entry.replace(/^"(.*)"$/, "$1") : entry;
    // Never implicitly search the caller's workspace or resolve a drive-relative path.
    if (!path.isAbsolute(directory) || (windows && !/^[A-Za-z]:[\\/]/.test(directory))) continue;
    try {
      if (path.relative(cwd, realpathSync(directory)) === "") continue;
    } catch {
      continue;
    }
    for (const name of names) yield path.join(directory, windows ? name + ".exe" : name);
  }
}

// Windows tasks and Linux services run plain Node, even when the desktop
// starts MCP with its Electron wrapper. macOS records the wrapper's Node mode.
export function loginNode() {
  if (process.platform === "darwin" || !process.versions.electron) return process.execPath;
  const cwd = realpathSync(process.cwd());
  for (const candidate of searchPath(["node"], cwd)) {
    try {
      const program = realpathSync(candidate);
      if (program === process.execPath || path.relative(cwd, path.dirname(program)) === "" || !statSync(program).isFile()) continue;
      if (process.platform === "win32" && path.basename(program).toLowerCase() !== "node.exe") continue;
      accessSync(program, constants.X_OK);
      return program;
    } catch {
      // Continue past missing entries in a desktop application's PATH.
    }
  }
  throw Error("Node.js is required to register Bridge at login");
}

/** Prefer known installations. PATH can contain aliases for this launcher or its wrappers. */
export function resolveAgyClient(client: AgyClient): string {
  const cwd = realpathSync(process.cwd());
  const excluded = [process.execPath];
  if (process.argv[1]) {
    const bin = path.resolve(path.dirname(process.argv[1]), "..", "bin");
    excluded.push(process.argv[1], path.join(bin, "agy-spine.sh"), path.join(bin, "agy-spine.ps1"), path.join(bin, "agy-runtime"));
  }
  const launchers = excluded.flatMap(file => {
    try {
      return [statSync(file)];
    } catch {
      return [];
    }
  });
  for (const location of executableCandidates(client, cwd)) {
    try {
      const program = realpathSync(location);
      if (/^agy-spine(?:\.|$)/i.test(path.basename(program))) continue;
      if (path.relative(cwd, path.dirname(program)) === "") continue;
      const file = statSync(program);
      if (!file.isFile() || launchers.some(item => item.dev === file.dev && item.ino === file.ino)) continue;
      accessSync(program, constants.X_OK);
      return program;
    } catch {
      // A missing or inaccessible installation can coexist with a system install.
    }
  }
  throw Error(`Could not locate the installed Antigravity ${client} executable.`);
}

const cliCommands = new Set([
  "agents", "auth", "completion", "config", "conversations", "doctor", "help", "install", "login",
  "logout", "mcp", "models", "plugin", "plugins", "remote", "serve", "server",
  "sessions", "skills", "uninstall", "update", "upgrade", "version",
]);

// Both callers must agree on the effective endpoint and leave literal arguments untouched.
function splitEndpoint(client: AgyClient, args: string[]) {
  const options: string[] = [];
  const acceptsEndpoint = client === "app" || (client === "cli" && args[0] === "acp");
  let upstream: string | undefined;
  let index = 0;
  for (; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") break;
    const match = acceptsEndpoint && /^--cloud[-_]code[-_]endpoint(?:=(.*))?$/.exec(arg);
    if (!match) {
      options.push(arg);
      continue;
    }
    // Repeated flags follow last-value-wins semantics, including mixed spellings.
    upstream = match[1] ?? args[++index];
    if (!upstream || upstream.startsWith("-")) throw Error("Expected a Cloud Code endpoint URL.");
  }
  return { options, literals: args.slice(index), upstream };
}

export function clientUpstream(client: AgyClient, args: string[]): string | undefined {
  return splitEndpoint(client, args).upstream;
}

export function agyClientArgs(client: AgyClient, args: string[], bridgeUrl: string): string[] {
  if (client === "ide") return [...args];
  const { options, literals, upstream } = splitEndpoint(client, args);
  if (!upstream && options.some(arg => ["--version", "-v", "-V", "--help", "-h"].includes(arg))) return [...args];

  const endpoint = `--cloud_code_endpoint=${bridgeUrl}`;
  if (client === "app") return [endpoint, ...options, ...literals];
  if (options[0] === "acp") return ["acp", endpoint, ...options.slice(1), ...literals];
  if (options[0] && cliCommands.has(options[0])) return [...args];
  if (options.some(arg => /^--no-server(?:=|$)/.test(arg))) return [...args];
  return ["--no-server", ...args];
}
