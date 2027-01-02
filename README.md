# agy-live-compact v1.4.4

[简体中文](./README.zh-CN.md) · [Configuration and recovery](docs/RISKS-AND-MODE-BOUNDARIES.md) · [Verification results](docs/BEHAVIOR-ACCEPTANCE.md)

This community port brings [DSH Live Compact v1.4.4](https://github.com/Tranquillitatis-Lab/dsh-live-compact/tree/d746c7832cc1dbfbee30de8cde146fc4d8575c38) to the Google Antigravity CLI, App and IDE. It saves the original text of large tool results locally and gives the model a shorter preview. When a detail matters, the agent can search the archive and read the exact lines.

## Install

Use Antigravity CLI 1.6.5 or later to install the default branch. The macOS App supplies `agy-node`. For standalone use, put Node.js 22.16+ or 24 LTS on `PATH`. [CLI runtime support](https://antigravity.google/docs/changelog/#rel-cli-1.6.5)

```sh
agy plugin install https://github.com/Yuzuriha03/agy-live-compact
```

Open a new conversation in AGY. The `PostToolUse` hook can archive eligible tool results immediately. AGY starts the MCP server for search and recall. Both work independently of Bridge.

To install a specific version, check out its tag and run `agy plugin install .` from the repository root. The repository includes the built entry point in `dist/`.

| Manage the plugin | Command |
| --- | --- |
| Disable | `agy plugin disable agy-live-compact` |
| Enable | `agy plugin enable agy-live-compact` |
| Uninstall | `agy plugin uninstall agy-live-compact` |

## Compress outgoing requests

Local cuts and stage folding take effect on model requests that pass through Bridge. AGY decides when to run native compaction.

**Bridge is off by default.** For a global installation on macOS, Windows or Linux, open **Live Compact** in the AGY App sidebar and turn on **Bridge**.

- **macOS** uses a per-user LaunchAgent. Quit AGY with **⌘Q** and reopen it from the Dock or Finder. Relaunch your terminal app for new CLI sessions to inherit the endpoint.
- **Windows** registers a sign-in task for the current user. Fully quit AGY, including the background instance, and reopen it.
- **Linux** uses a systemd user service and `environment.d`. Without a user manager, it uses XDG autostart and a marked block in `~/.profile`. Sign out and back in, then open AGY from the new session.

After the listener is ready, the plugin sets `CLOUD_CODE_URL` to a loopback address for the user session. Applications that inherit this variable can use the endpoint. Existing endpoint settings take precedence.

Use **Plugins → Installed** to disable, enable or remove the plugin. Disabling removes the plugin's startup and routing settings and remembers the switch. Re-enabling restores that choice. A fresh installation starts with Bridge off.

To check one conversation, run `/live-compact-doctor` before and after a turn. Compare the same listener instance and worker. An increase in `successfulGenerations` shows a completed response. An increase in `shortenedGenerations` shows that a successful request carried fewer JSON bytes. Token estimates and cache hit rates use separate measurements.

## How compression works

DSH Live Compact supplies the three layers. The adapter maps Gemini messages to DSH events, stores Shadow backups and checks each affected range before replaying it. If a backup fails, the original content stays in the request.

| Layer | When it runs | What the model receives |
| --- | --- | --- |
| L1 · Ingress archival | A completed tool result meets the threshold and its preview saves enough space. | A preview and a reference to the original text. |
| L2 · Local cuts | A complete older range qualifies during or at the end of a turn. | A local card or pointer. The prefix before the cut stays intact. This step makes no model call. |
| L3 · Stage folding | The policy recommends a fold and the model submits a valid summary in a separate tool call. | A summary and a directory of sources after Bridge verifies the matching receipt. |

| Mode | Ingress archival | Local cuts | Stage folding |
| --- | --- | --- | --- |
| Three-layer fusion (`fusion`, default) | On | On | On |
| Pure Penro Loop (`penro`) | On | Off | On |
| Classic (`classic`) | Off | On | Off |

Use `/live-compact-mode` to inspect or change the mode. Explicit layer settings take precedence. The [configuration guide](docs/RISKS-AND-MODE-BOUNDARIES.md) covers thresholds, cache protection, proxies and recovery.

## Session controls

In **Live Compact**, select a conversation to see current usage, peak usage, the context window, estimated savings and KV cache hit rate. The selected policy applies to that conversation.

With first-step prefix optimization enabled, the panel shows separate cache readings for the first request and the first reply after native compaction. Expand **Direct subagents** to see their first-step readings. The combined rate divides total cache reads by total measured input across eligible children.

Estimated cost savings accumulate as Bridge receives usage data for completed requests. Each reuse of compressed history adds savings at that request's model rates. Reported cache reads limit the one-time cost of rewriting the affected suffix. A negative balance can recover as later requests reuse the shorter history.

| Command | Effect on this conversation |
| --- | --- |
| `/live-compact status` | Show usage, policy, compression state and stage folding activity since attachment. |
| `/live-compact disable` and `/live-compact enable` | Disable or enable the session while preserving its freeze state. |
| `/live-compact freeze` and `/live-compact unfreeze` | Pause or resume compression. Archive recall and native compaction remain available. |
| `/live-compact preset latest` | Select Automatic (alias `vnext`). Replace `latest` with `paper-v1` for Paper baseline or `experimental` for Experimental. |
| `/live-compact preset inherit` | Clear the session override and follow the global setting. |

Send a command on its own line. To use the CLI, take the exact conversation ID from the panel and run the following command in the installed plugin directory. The other session commands can replace `status`.

On macOS, `./bin/agy-runtime cli session <id> status --json` uses the App's bundled runtime even when your shell cannot find `node`.

```sh
node --no-warnings ./dist/agy-live-compact.mjs cli session <id> status --json
```

## Native compaction

After a successful native summary, Bridge adds a verified `[shadow:official:<id>]` reference to the matching summary sent to the model. The agent can use `read` to recover exact task definitions, mappings and constraints. Use `fold:index` to list visible backups.

The session counter advances when AGY replaces the history. A matching transcript event and Bridge receipt count once. On protected replay routes, the adapter uses the upstream pressure budget and respects explicit model settings.

On the default summary path, the adapter backs up the history first. When the estimated input exceeds 82% of the configured summary window, it shortens the summary input locally. An explicit context overflow can trigger one shorter retry for an unshortened input above 64,000 estimated tokens.

The [Thunder path](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/d746c7832cc1dbfbee30de8cde146fc4d8575c38/thunder.js) is DSH Live Compact's experimental model summarization mode. It is **off by default**. With `SPINE_THUNDER=1`, Bridge chooses between full history (`attach`) and reduced input (`send-less`) for a recognized summary request. It preserves AGY's instructions and sends one summary request.

Before compaction, the plugin can prompt the model to save progress once per cycle. The next invocation restores the latest checkpoint and up to 12 references in the same conversation.

Bridge checks the installed bundle's hash even when the version number stays the same. It drains active requests, verifies the new worker and switches on the same port. If the new worker crashes within 10 seconds, the host can restore the previous build from memory.

## Archives and reference

Archives and `settings.json` live under `~/.gemini/compaction-spine` by default. Set `SPINE_SHADOW_DIR` to choose another location. Use `find` to locate a passage, then `read` with the returned reference and line number to verify it.

For forks in the CLI, App and IDE, the adapter verifies shared steps and previews before granting access to pre-fork archives. An inherited `official:<id>` also requires a completed checkpoint matching the original summary receipt. Later parent results stay private to the parent.

- [Request diagnostics](skills/live-compact-doctor/SKILL.md) · [Statistics](skills/live-compact-stats/SKILL.md) · [Compression modes](skills/live-compact-mode/SKILL.md)
- [Session commands](skills/live-compact/SKILL.md)
- [MCP recall and stage folding](rules/live-compact-protocol.md)

## Release notes

- [v1.4.4](docs/releases/v1.4.4.md) · macOS Bridge, multi-turn folding, retry guidance and managed routes
- [v1.4.1](docs/releases/v1.4.1.md) · Stage folding costs, subagent status and cache readings
- [v1.4.0](docs/releases/v1.4.0.md) · Stage folding, billing modes, table previews and replay across model switches
- [v1.3.4](docs/releases/v1.3.4.md) · Stage folding intervals, summary budgets and first-step cache readings
- [v1.3.3](docs/releases/v1.3.3.md) · Context budgets, native compaction counts and forked conversation recall
- [v1.3.2](docs/releases/v1.3.2.md) · Upstream scheduling, stage folding and history replay
- [v1.3.1](docs/releases/v1.3.1.md) · Session controls, cache protection and recall
- [v1.3.0](docs/releases/v1.3.0.md) · Session policy, progress recovery and Bridge updates
- [v1.2.4](docs/releases/v1.2.4.md) · Windows routing and archive access across forks

## Build and verify

```sh
npm ci
npm run typecheck
npm run build
npm test
agy plugin validate --strict .
```

The strict validator looks up `agy-node` on the shell's `PATH`. To validate from Terminal on a Mac with the App installed, run `PATH="$HOME/Library/Application Support/Antigravity/bin:$PATH" agy plugin validate --strict .`.

The [source manifest](src/upstream/source.json) pins 40 JavaScript modules to [d746c78](https://github.com/Tranquillitatis-Lab/dsh-live-compact/tree/d746c7832cc1dbfbee30de8cde146fc4d8575c38). The build verifies their Git blob IDs, the estimator's SHA-256 digest and the version in each manifest. [The planner](scripts/planner.mjs) binds the original DSH selection and maintenance methods. AGY supplies the [tool registry](src/host/dsh-tools.ts), [session history](src/host/dsh-history.ts) and [archive storage](src/host/vault-storage.ts) used by the upstream modules.

Set `SPINE_UPSTREAM_REF_DIR` to a checkout of DSH Live Compact v1.4.4 with its dependencies installed to include the upstream summary and pressure tests. Run `node scripts/verify-meter.mjs` for token and cut comparisons. See [verification results](docs/BEHAVIOR-ACCEPTANCE.md) for the reference versions and measured limits.

## License

Merkyor's DSH Live Compact and the Antigravity adapter use the [MIT license](LICENSE). Penro Loop by Xiangjin Xie uses [Apache 2.0](LICENSE-PENRO). The DeepSeek token estimator carries its own [MIT license](src/upstream/token-meter/LICENSE). See [NOTICE](NOTICE) for attribution.
