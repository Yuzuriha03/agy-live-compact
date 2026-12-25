---
name: live-compact-mode
description: View or switch between the three DSH Live Compact modes (fusion, penro, classic) and apply session preset/freeze controls when requested.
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

## Session policy

Use `/live-compact status`, `freeze`, `unfreeze` or `preset` in the selected conversation. Policies are Automatic (`latest` or `vnext`), Paper baseline (`paper-v1`) and Experimental (`experimental`). Select the conversation explicitly in **Live Compact sessions**. Never choose a target by its last update time.

Advanced settings cover ingress and stage folding, cut limits and cooldown, and compaction and retries. `maxOverflowRetries` accepts 0 or 1. AGY owns model selection and general retries.

```text
node --no-warnings <plugin-entry> cli session <id> [status|freeze|unfreeze|preset latest|vnext|paper-v1|experimental] --json
```

Confirm a change only from a hook response or a successful CLI result for that exact `sessionId`. While frozen, archive recall and AGY native compaction still work.
