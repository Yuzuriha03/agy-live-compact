#!/usr/bin/env node
import { createHash } from "node:crypto";
import { chmodSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { plannerSource } from "./planner.mjs";
import { bindVault } from "./vault.mjs";
import { hostModule } from "./host-modules.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const upstream = path.join(root, "src/upstream");
const manifest = JSON.parse(readFileSync(path.join(upstream, "source.json"), "utf8"));
for (const file of ["package.json", "plugin.json"]) {
  const { version } = JSON.parse(readFileSync(path.join(root, file), "utf8"));
  if (!manifest.version || version !== manifest.version) {
    throw Error(`${file} version ${version} must match src/upstream/source.json version ${manifest.version}`);
  }
}

const sources = new Map();
const meter = readFileSync(path.join(upstream, "token-meter/estimate.js"));
if (createHash("sha256").update(meter).digest("hex") !== manifest.tokenMeter.sha256) {
  throw Error("Token meter source differs from the pinned DSH package");
}
for (const [file, expected] of Object.entries({ ...manifest.files, ...manifest.resources })) {
  const bytes = readFileSync(path.join(upstream, file));
  const hash = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
  if (hash !== expected) {
    throw Error(file + " differs from the pinned DSH revision " + manifest.revision);
  }
  sources.set(file, bytes.toString("utf8"));
}

const host = {
  name: "antigravity-host",
  setup(builder) {
    const hostFile = name => ({ path: path.join(root, "src/host", name) });
    bindVault(builder, root, upstream);
    builder.onResolve({ filter: /^dsh:planner$/ }, () => ({ path: "index.js", namespace: "dsh" }));
    builder.onLoad({ filter: /.*/, namespace: "dsh" }, () => ({
      contents: plannerSource(sources.get("index.js")),
      resolveDir: upstream,
    }));

    builder.onResolve({ filter: /^(node:fs|\.\/shadow\.js)$/ }, ({ importer }) => {
      if (importer === path.join(upstream, "shadow-search.js")) return hostFile("shadow-search.ts");
    });
    builder.onResolve({ filter: /^\.\/(penro-vault|shadow)\.js$/ }, ({ importer, path: request }) => {
      if (importer === path.join(upstream, "penro-ingress.js")) return hostFile("ingress-vault.ts");
      if (importer === path.join(upstream, "penro-fold.js")) return hostFile("fold-vault.ts");
      if (request === "./shadow.js" && (importer === path.join(upstream, "penro-controls.js") ||
          importer === path.join(upstream, "penro-economics.js") ||
          importer === path.join(upstream, "penro-session-file.js"))) return hostFile("dsh-shadow.ts");
    });

    // The AGY process supplies its own Agent Loop markers. The DSH desktop
    // loaders in adapter.js are unused and tree-shaken together with their imports.
    builder.onResolve({ filter: /^@deepseek-ai\// }, ({ importer, path: request }) => {
      if (importer === path.join(upstream, "adapter.js")) return { path: request, external: true };
    });

    builder.onLoad({ filter: /[\\/]upstream[\\/](client|settings|penro-(controls|host|fold|ingress|ingress-kind|route|vault))\.js$/ }, ({ path: file }) => {
      const name = path.basename(file);
      return { contents: hostModule(name, sources.get(name)), resolveDir: upstream };
    });
  },
};

// Test-specific mocks take precedence over the production host bindings.
export function buildHost({ plugins = [], ...options }) {
  return build({ ...options, plugins: [...plugins, host] });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outfile = path.join(root, "dist/agy-live-compact.mjs");
  await buildHost({
    absWorkingDir: root,
    entryPoints: ["src/index.ts"],
    bundle: true,
    target: "node22",
    platform: "node",
    format: "esm",
    banner: { js: "#!/usr/bin/env node" },
    outfile,
    logLevel: "info",
  });
  if (process.platform !== "win32") chmodSync(outfile, 0o755);
}
