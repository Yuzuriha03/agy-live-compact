---
name: live-compact-mode
description: Select three-layer fusion (fusion), Pure Penro Loop (penro) or Classic (classic) in DSH Live Compact.
---

# Compression modes

Use `run_command` in the installed plugin directory to inspect the mode. A global installation normally lives at `~/.gemini/config/plugins/agy-live-compact`. To switch modes, append the requested identifier to `cli mode`.

```sh
node --no-warnings ./dist/agy-live-compact.mjs cli mode
```

| Mode | `ingressOffload` | `localCut` | `stageFold` |
| --- | --- | --- | --- |
| Three-layer fusion (`fusion`, default) | `true` | `true` | `true` |
| Pure Penro Loop (`penro`) | `true` | `false` | `true` |
| Classic (`classic`) | `false` | `true` | `false` |

These are global defaults. Check explicit layer overrides with `cli mode --json`. Local cuts and stage replacements require outgoing requests to pass through Bridge.

For a global Windows installation, the user controls routing with the **Bridge** switch in **Live Compact settings**. Mode selection operates independently. Hook archival and MCP recall work with Bridge off.
