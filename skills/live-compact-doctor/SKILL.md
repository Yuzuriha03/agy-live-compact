---
name: live-compact-doctor
description: Diagnose agy-live-compact storage, SQLite FTS5, WSL filesystem safety, GB18030 decoding, Bridge availability, session controls and observed generation traffic.
---

# Diagnose Live Compact

Use `run_command` in the intended AGY session and its installed plugin directory. The global default is `~/.gemini/config/plugins/agy-live-compact`. Check storage, SQLite FTS5, WSL filesystem compatibility, permissions and GB18030 decoding separately from request routing. Include warnings and failures even with a zero exit status.

```sh
node --no-warnings ./dist/agy-live-compact.mjs cli doctor
node --no-warnings ./dist/agy-live-compact.mjs cli bridge status --json
```

On macOS, use `./bin/agy-runtime cli doctor` and `./bin/agy-runtime cli bridge status --json` to prefer the App's bundled `agy-node`.

## Identify the listener

Keep routine diagnostics read-only. A separate terminal can see another listener. `bridge.alive` shows availability. Report `proxyRoute` as the last route or idle state. Identify `owner` as MCP (`mcp`), a launched client (`client`), an older installation (`daemon`) or unknown.

`startup` identifies a macOS LaunchAgent, Windows logon task or Linux user session registration. Workspace installations and other platforms can use an MCP-hosted worker.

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

## Inspect the session

For an explicit ID use `node --no-warnings ./dist/agy-live-compact.mjs cli session <id> status --json`. If unknown, have the user select the conversation in **Live Compact**. Never infer it from recency. `frozen: true` pauses ingress, cuts and folds. Recall and native compaction remain available. Confirm `unfreeze` only after a successful response. The preset affects fold savings and search limits. `maxOverflowRetries` controls one explicit overflow retry (0 or 1). AGY selects models and manages other retries.

Check `enabled` separately. `enable` restores a disabled session. A frozen session also needs `unfreeze` to resume compression.

## When the instance shows no traffic

On macOS the **Bridge** switch in **Live Compact** registers a user LaunchAgent. After the listener is ready, `launchctl` publishes `CLOUD_CODE_URL` for future apps in the GUI session. Quit AGY with **⌘Q** and reopen it from Finder or the Dock. For CLI sessions, relaunch the terminal app. The `macos` proxy route uses the manual system proxy.

For Windows request compression, use the single **Bridge** switch in **Live Compact**. The default is off. Enabling registers a standard-privilege user logon task and sets `CLOUD_CODE_URL` after the listener is ready. Existing user or machine endpoints take precedence. Fully exit AGY, including its background instance, before reopening.

Linux uses the same switch. Bridge starts through the systemd user manager or XDG autostart. After enabling, sign out and back in. Check that the process launching AGY inherited the listener's `CLOUD_CODE_URL`.

Disabling, removing or switching off clears the task and matching endpoint. A registered service may still send pass-through traffic. Re-enabling the same installation restores a previously enabled switch. A manual switch-off or a fresh installation starts off.

The v1.3.0 App and CLI comparisons used process-local endpoints. The logon task measurements used v1.2.4. Check the current session separately.

If the plugin is missing, use the AGY plugin manager or `agy plugin install https://github.com/Yuzuriha03/agy-live-compact`. If it is disabled, use `agy plugin enable agy-live-compact`. Open a new conversation after activation. Do not infer an installation problem from zero traffic alone.

Reserve `cli teardown` for explicitly requested restoration of persistent routing and startup settings from a previous installation. Use the original archive directory outside the old managed environment, then fully restart affected background processes and terminals.
