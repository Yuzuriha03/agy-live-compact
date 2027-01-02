---
name: live-compact-stats
description: View Live Compact statistics for L1 ingress archival, L2 local cuts, L3 stage folding and Shadow backups.
---

# Statistics

Use `run_command` to run the following from the installed plugin directory. A global installation normally lives at `~/.gemini/config/plugins/agy-live-compact`. Append `--json` for structured output.

```sh
node --no-warnings ./dist/agy-live-compact.mjs cli stats
```

On macOS use `./bin/agy-runtime cli stats` to prefer the App's bundled `agy-node`.

Report L1 ingress archival, L2 local cuts and L3 stage folding separately, along with Shadow storage use. Use `cli stats --review` for per-batch savings and rewrites. Keep estimated token savings separate from bytes in storage and cache usage reported by the provider.
