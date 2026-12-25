---
name: live-compact-doctor
description: Diagnose agy-live-compact storage, SQLite FTS5, WSL filesystem safety, GB18030 decoding, AGY-managed Bridge availability and observed generation traffic.
---

# Diagnose Live Compact

Use `run_command` in the intended AGY session and its installed plugin directory. The global default is `~/.gemini/config/plugins/agy-live-compact`. Check storage, SQLite FTS5, WSL filesystem compatibility, permissions and GB18030 decoding separately from request routing. Include warnings and failures even with a zero exit status.

```sh
node --no-warnings ./dist/agy-live-compact.mjs cli doctor
node --no-warnings ./dist/agy-live-compact.mjs cli bridge status --json
```

## Identify the listener

Keep routine diagnostics read-only. A separate terminal can see another listener. `bridge.alive` shows availability. Report `proxyRoute` as the last route or idle state. Identify `owner` as MCP (`mcp`), a launched client (`client`), an older installation (`daemon`) or unknown.

Compare snapshots before and after one turn. Check `owner`, `port`, `pid` and `instance`. Start over if any changes or counters fall. Account for concurrent sessions. Report each available counter and mark missing values as unknown.

Check `workerStartedAt` as well. A restart resets counters even when the process and instance are reused. Without that field, mention the possibility of a restart between samples.

| Counter | Interpretation |
| --- | --- |
| `receivedRequests` | Incoming application requests, excluding health, statistics and internal shutdown. |
| `receivedGenerations` | Recognized generation requests, including those interrupted or rejected before upload. |
| `generationRequests` | Completed upstream uploads. Each retry adds a send. |
| `successfulGenerations` | Complete 2xx responses written back to the client. |
| `shortenedGenerations` | Successful requests whose rewritten JSON used fewer UTF-8 bytes. |

If arrivals stay flat, the worker saw no eligible request in this interval. If only `receivedRequests` rises, no generation was recognized. If generations arrive but uploads stay flat, check `activeRequests`, cancellations, route selection and proxy or upstream failures. Zero completed uploads alone leaves arrival unknown.

If sends increase without successes, check for pending, interrupted or failed responses. If successes increase without shortening, check eligibility with `cli stats --review`. Use model usage metadata for token and cache measurements. Hook archival and MCP recall can work independently. A fold with `appliedToHost: false` produced a local directory only.

## When the instance shows no traffic

In ordinary startup tests the CLI, App and IDE answered while listeners recorded zero completed uploads. Explicitly routed comparisons used a separate endpoint. A zero count alone cannot diagnose an installation failure.

If the plugin is missing, use the AGY plugin manager or `agy plugin install https://github.com/Yuzuriha03/agy-live-compact`. If it is disabled, use `agy plugin enable agy-live-compact`. Open a new conversation after activation. Do not infer an installation problem from zero traffic alone.

Reserve `cli teardown` for explicitly requested restoration of persistent routing and startup settings from a previous installation. Use the original archive directory outside the old managed environment, then fully restart affected background processes and terminals.
