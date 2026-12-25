#!/usr/bin/env node
import { createHash } from "node:crypto";
import { chmodSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { plannerSource } from "./planner.mjs";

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
for (const [file, expected] of Object.entries(manifest.files)) {
  const bytes = readFileSync(path.join(upstream, file));
  const hash = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
  if (hash !== expected) {
    throw Error(file + " differs from the pinned DSH revision " + manifest.revision);
  }
  sources.set(file, bytes.toString("utf8"));
}

// Bind DSH host functions at build time. Check the source anchor even on a
// deliberate version update, so a moved hook cannot silently bypass storage.
function replaceOnce(source, before, after) {
  if (source.split(before).length !== 2) throw Error("Expected one DSH binding for " + before);
  return source.replace(before, () => after);
}

const host = {
  name: "antigravity-host",
  setup(builder) {
    builder.onResolve({ filter: /^dsh:planner$/ }, () => ({ path: "index.js", namespace: "dsh" }));
    builder.onLoad({ filter: /.*/, namespace: "dsh" }, () => ({
      contents: plannerSource(sources.get("index.js")),
      resolveDir: upstream,
    }));

    builder.onResolve({ filter: /^\.\/(penro-vault|shadow)\.js$/ }, ({ importer }) => {
      if (importer === path.join(upstream, "penro-fold.js")) {
        return { path: path.join(root, "src/host/fold-vault.ts") };
      }
      if (importer === path.join(upstream, "penro-ingress.js")) {
        return { path: path.join(root, "src/host/ingress-vault.ts") };
      }
    });

    builder.onLoad({ filter: /[\\/]upstream[\\/]penro-ingress\.js$/ }, () => {
      let source = sources.get("penro-ingress.js");
      // Return the threshold as diagnostics, and price the actual tool name the model will see.
      source = replaceOnce(source, "const large = text.length", "engine.thresholdTokens = threshold;\n  const large = text.length");
      source = replaceOnce(source, "call live_compact_context {", "call mcp_agy-live-compact_spine_context {");
      return { contents: source, resolveDir: upstream };
    });

    builder.onLoad({ filter: /[\\/]upstream[\\/]penro-vault\.js$/ }, () => {
      // SQLite has already resolved and verified the session-scoped original.
      // The upstream reader owns range checks, Unicode splitting, and pagination.
      const source = replaceOnce(sources.get("penro-vault.js"), "lookup(session, key, resultSeq).split", "session.text.split");
      return { contents: source, resolveDir: upstream };
    });
    // The plugin can serve more than one AGY profile in the same process.
    // Bind control files to the caller's store rather than the DSH home.
    builder.onLoad({ filter: /[\\/]upstream[\\/]penro-controls\.js$/ }, () => {
      let source = sources.get("penro-controls.js");
      source = replaceOnce(source, "function location(key) {\n  const root = shadowDirectory();",
        "function location(key, root) {");
      source = replaceOnce(source, "readControls(key, logger) {\n  const { root, dir, file } = location(key);",
        "readControls(key, logger, shadowDir) {\n  const { root, dir, file } = location(key, shadowDir);");
      source = replaceOnce(source, 'if (error.code === "ENOENT") return { frozen: false };',
        'if (error.code === "ENOENT") return {};');
      source = replaceOnce(source, "function saveControls(key, value) {\n  const { root, dir, file } = location(key);",
        "function saveControls(key, value, shadowDir) {\n  const { root, dir, file } = location(key, shadowDir);");
      source = replaceOnce(source, "saveControls(state.key, next);", "saveControls(state.key, next, state.shadowDir);");
      return { contents: source, resolveDir: upstream };
    });
    builder.onLoad({ filter: /[\\/]upstream[\\/]penro-economics\.js$/ }, () => {
      let source = sources.get("penro-economics.js");
      source = replaceOnce(source, "pending.root !== shadowDirectory()", "pending.root !== session.shadowDir");
      source = replaceOnce(source, "const root = shadowDirectory();", "const root = session.shadowDir;");
      return { contents: source, resolveDir: upstream };
    });
  },
};

const outfile = path.join(root, "dist/agy-live-compact.mjs");
await build({
  absWorkingDir: root,
  entryPoints: ["src/index.ts"],
  bundle: true,
  target: "node22",
  platform: "node",
  format: "esm",
  banner: { js: "#!/usr/bin/env node" },
  plugins: [host],
  outfile,
  logLevel: "info",
});
if (process.platform !== "win32") chmodSync(outfile, 0o755);
