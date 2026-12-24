---
name: live-compact-doctor
description: Run health diagnostics for agy-live-compact (SQLite FTS5, Windows DACL / WSL 9p safety, GB18030 decoder, and Bridge routing for Google subscriptions).
---

# Diagnose Live Compact

Use `run_command` in the intended AGY session and its installed plugin directory. The global default is `~/.gemini/config/plugins/agy-live-compact`. Check storage, SQLite FTS5, WSL filesystem compatibility, permissions and GB18030 decoding separately from request routing. Include warnings and failures even with a zero exit status.

```sh
node --no-warnings ./dist/agy-live-compact.mjs cli doctor
```

If `spine_bridge_and_wiring` reports `Bridge not yet configured/running`, use `cli setup` once at the same entry point to configure `CLOUD_CODE_URL` and `jetski.cloudCodeUrl` and start the local Bridge daemon.
