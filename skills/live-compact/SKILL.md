---
name: live-compact
description: Show Live Compact statistics, enable, disable or freeze compression, or choose the Penro preset for this AGY conversation.
---

# Session commands

Use the hook status from this invocation. Report session enablement, freeze state, policy and requested statistics on separate lines in the user's language. Compression runs when enabled and unfrozen. Recall remains available when paused or disabled.

| Command | Effect |
| --- | --- |
| `/live-compact status` | Show usage, context window, savings by layer, estimated cost savings and KV cache hit rate. Mark unavailable values as unknown. |
| `/live-compact disable` | Disable this session's compression and preserve its freeze state. |
| `/live-compact enable` | Enable this session's compression and preserve its freeze state. |
| `/live-compact preset inherit` | Follow the global setting and its future changes. |
| `/live-compact freeze` | Pause compression. |
| `/live-compact unfreeze` | Clear the pause and resume compression if enabled. |
| `/live-compact preset latest` | Use Automatic. `vnext` is an alias. |
| `/live-compact preset paper-v1` | Use Paper baseline. |
| `/live-compact preset experimental` | Allow corrections and explicit overrides. |

If the host omits the hook response, use only the explicitly requested command and a verified current ID. Replace `<entry>` with `~/.gemini/config/plugins/agy-live-compact/dist/agy-live-compact.mjs`. When the ID is unknown, have the user select the conversation in **Live Compact**. Never infer it from recency.

```text
node --no-warnings <entry> cli session <conversation-id> <command> --json
```

On macOS run `./bin/agy-runtime cli session <conversation-id> <command> --json` in the installed plugin directory to use `agy-node`.
