---
name: live-compact
description: Show Live Compact statistics, freeze or resume compression, or choose the Penro preset for this AGY conversation.
---

# Session commands

Use the hook status from the current invocation. In the user's language, report the session policy, freeze state and requested statistics. Archive search and recall work while frozen.
| Command | Effect |
| --- | --- |
| `/live-compact status` | Show usage, context window, savings by layer, estimated cost savings and KV cache hit rate. Mark unavailable values as unknown. |
| `/live-compact freeze` | Pause compression. |
| `/live-compact unfreeze` | Clear the pause and resume compression if enabled. |
| `/live-compact preset latest` | Use Automatic. `vnext` is an alias. |
| `/live-compact preset paper-v1` | Use Paper baseline. |
| `/live-compact preset experimental` | Allow corrections and explicit overrides. |

If the host omits the hook response, use only the explicitly requested command and a verified current ID. Replace `<entry>` with `~/.gemini/config/plugins/agy-live-compact/dist/agy-live-compact.mjs`. When the ID is unknown, have the user select the conversation in **Live Compact**. Never infer it from recency.

```text
node --no-warnings <entry> cli session <conversation-id> <command> --json
```
