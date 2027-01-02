# Verification results · agy-live-compact v1.4.4

[简体中文](./BEHAVIOR-ACCEPTANCE.zh-CN.md) · [Installation](../README.md) · [Configuration and recovery](RISKS-AND-MODE-BOUNDARIES.md)

## Reading these results

Each table describes the build and routing conditions used at the time. Shortening compares transmitted bytes on successful requests. Savings come from the local ledger. Cache hits and billing require provider usage data. Build hashes identify the original samples.

## v1.4.4 upstream integration and macOS Bridge

On January 2, 2027, the 40 modules and three resources in the [source manifest](../src/upstream/source.json) matched [DSH Live Compact v1.4.4](https://github.com/Tranquillitatis-Lab/dsh-live-compact/tree/d746c7832cc1dbfbee30de8cde146fc4d8575c38) byte for byte. The archive's Git tree matched the release commit. The DSH 0.4.1-alpha.1 meter matched all 37 comparisons. Selected upstream suites passed 789 tests on DSH 0.4.1-alpha.1 and 879 on 0.2.0-rc.2, with 16 skips on the older host.

The full suite ran on Apple silicon with macOS 27.3.1, including the upstream native-pressure and Thunder tests. Each run skipped one Windows migration test and two Linux startup tests.

| Runtime | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Antigravity App 2.43.1 `agy-node` (Node 24.22.0) | 598 | 0 | 3 |
| Node 24.24.0 | 598 | 0 | 3 |
| Node 22.22.0 | 598 | 0 | 3 |

Type checking and Antigravity CLI 1.6.7 strict validation passed with the App's `agy-node` directory on `PATH`. Node 22 and 24 produced the same bundle, SHA-256 `9e0fc657ccda6089d5aa88790f5c4b13c2b5f1de4b5c2dea91bf87b8dad8b0a1`.

The packaged hooks processed a 220,028-byte result with `agy-node` and returned a 1,076-byte preview. The MCP server used the PreToolUse binding to read the original Chinese text at line 22,002. Search found the same line.

With 16 completed turns and a large active turn, v1.4.1 issued no fold notice in ten synthetic requests. On the same history, v1.4.4 offered the oldest four eligible ranges on request four and accepted all four summaries. The turn-end rewrite guard also deferred a low-gain cut with the output limit omitted.

The macOS integration run used real `launchd` jobs with temporary profile paths, unique job names and a separate test environment variable. It exercised the MCP Apps switch, listener readiness, same-port recovery and hot swap, job reload with a cleared environment, disabling and re-enabling, rapid toggling, preserving independent edits, active-client draining, online removal and offline cleanup. All seven diagnostics passed. The test unloaded its jobs and cleared its test variables.

| Local HTTP receiver | Original bytes | First cut | Replay |
| --- | ---: | ---: | ---: |
| Code Assist | 62,721 | 48,256 | 48,256 |
| Gemini API | 62,628 | 48,163 | 48,163 |

Both protocols sent a short opening request followed by the same synthetic history twice. All six requests completed, and four carried fewer bytes. Actual account traffic and a full GUI logout and login remain unverified.

[Bridge lifecycle](../tests/bridge-lifecycle.test.mjs) · [Proxy selection](../tests/bridge-routing.test.mjs) · [Fold grants](../tests/v131-fold.test.mjs) · [Native backups](../tests/summary-bridge.test.mjs)

## v1.4.1 upstream integration on Windows

All 40 JavaScript modules and three resources in the [source manifest](../src/upstream/source.json) matched the Git blobs in [DSH Live Compact v1.4.1](https://github.com/Tranquillitatis-Lab/dsh-live-compact/tree/6692f07a3b349c0961c782c5d601b892aa0269fd). With the DSH 0.4.1-alpha.1 reference dependencies, all 37 metering comparisons passed. Across 15 upstream test files, 488 tests passed and the Windows run skipped one symbolic link case.

On Windows with Node.js 24.22.1, 592 tests passed across 46 files. The two Linux login tests were skipped. Type checking, strict AGY validation and a byte-for-byte rebuild passed. The bundle's SHA-256 was `7f1209dae38a8a3b38cc45a28f0d55f4b65253e6367e03f3b1dac211d3b2c2ad`.

An isolated Bridge forwarded synthetic tool histories to a local HTTP receiver. The Code Assist request shrank from 116,331 to 30,996 bytes and the Gemini API request from 116,293 to 30,958 bytes. Both contained a local cut card and the final user message. All seven diagnostic checks passed with the test listener active.

[Subagent lifecycle](../tests/lifecycle-acceptance.test.mjs) · [Cache readings](../tests/v13-settings.test.mjs) · [Fold ranges](../tests/v131-fold.test.mjs) · [Archive access](../tests/v13-reads.test.mjs)

## v1.4.0 upstream integration on Windows

On Windows with Node.js 24.22.1, 581 tests passed across 46 files. Two Linux login tests were skipped. Type checking, the build and strict AGY plugin validation passed. The bundle's SHA-256 was `0687f5215b64761857f9c614c4d32b5ef5e69fd05be91692e4a047106e1059fb`.

All 40 pinned JavaScript modules and three resources matched [DSH Live Compact v1.4.0](https://github.com/Tranquillitatis-Lab/dsh-live-compact/tree/c7f71d33fa604d651d3b52ddf7d8bd2c5eabd1ee) byte for byte. With the DSH 0.4.0-rc.1 reference dependencies, all 37 metering comparisons and all 198 tests in five upstream suites passed. Those suites covered billing and window limits, policy, economics, folding and recall.

The Bridge and MCP fixtures used local HTTP servers and synthetic histories. They checked replay of mixed v2 and v3 records after model settings changed, rejection after user edits, and concurrent recall feedback in SQLite and JSON. Table tests covered exact recovery of JSON and NDJSON, including large numbers and line endings. The panel tests exercised the settings in all 30 locales with a simulated DOM.

[Replay](../tests/replay.test.mjs) · [Billing and settings](../tests/v14-sync.test.mjs) · [Table previews](../tests/ingress.test.mjs) · [Evidence](../tests/v14-evidence.test.mjs) · [Panel](../tests/v14-panel.test.mjs)

## v1.3.4 upstream integration on Windows

On Windows with Node.js 24.22.1, 548 tests passed across 43 files. The two Linux login lifecycle tests were skipped. TypeScript, the build and strict AGY plugin validation passed. The reference Shadow worker pool test exceeded its deadline during concurrent testing and passed with the Windows `icacls` verifier under the original deadline.

The 33 JavaScript modules, icon, tool operation type declaration and Shadow worker matched [DSH Live Compact v1.3.4](https://github.com/Tranquillitatis-Lab/dsh-live-compact/tree/bf03be8dcc0e1493d916d712e9c07230dc692dcd) byte for byte. The bundle's SHA-256 was `0045710eab28b34ad093739f91de3293abb8cf5e3cc9beda66d89a5957d358a7`.

The adapter and the upstream pressure functions agreed on all 5,040 combinations of window size, output reserve, threshold ratio, summary floor, model policy and replay protection. Of these, 900 adjusted the default budget. All 32 metering checks and 336 upstream tests passed with the DSH 0.4.0-rc.1 host dependencies.

Local tests covered tool result archival, signed savings across merged summaries and separate cache readings after native compaction. A panel test used synthetic direct subagents with 810 of 900 and 30 of 300 input tokens read from cache. The combined rate was 70% in all 30 locales for both panel variants. Inherited and pending children contributed no samples.

## v1.3.3 upstream integration on Windows

All 32 JavaScript modules and the tool operation type declaration matched [DSH Live Compact v1.3.3](https://github.com/Tranquillitatis-Lab/dsh-live-compact/tree/d60a4397263a15908d719e482b54f7c16cdd9676) byte for byte. The final bundle had SHA-256 `9e54e005c450408c3721a56f2eb8185574a748180e181dc694f836c0cfc2eb9a`. TypeScript, the build, strict AGY plugin validation and all 32 metering checks passed.

Across 42 test files on Node.js 24.22.1, 542 tests passed and two Linux lifecycle tests were skipped. The totals include targeted reruns after fixes. Three Bridge tests exceeded their time limits during the wider run and passed individually with the original limits. Six upstream test files reported 141 passes and 10 skips.

The tests covered pressure budgets during protected replay, tool operation metadata, reverse MCP routes and counting a history replacement once across Hook and Bridge. Fork tests covered upgrading existing links across two generations and rejecting unrelated or malformed checkpoints. [Pressure tests](../tests/summary-bridge.test.mjs) · [Checkpoint tests](../tests/checkpoint.test.mjs) · [Fork tests](../tests/fork-lineage.test.mjs)

## v1.3.2 Bridge lifecycle on Linux

[GitHub Actions](https://github.com/Yuzuriha03/agy-live-compact/actions/runs/52058039704) tested build `e5fad337ad81b3afaedef5a44ee7c91c665c71121eeb41d7b536ad35006f4ca7` on 14 x86-64 images across 15 environments. The matrix covered Ubuntu 22.04, 24.04 and 26.04, Debian 12 and 13, Fedora 44 and 45, Rocky Linux 8 and 9, openSUSE Leap 16.0 and Tumbleweed, Linux Mint 22, Arch Linux and Devuan 6. All images used Node.js 24.24.0. Ubuntu 22.04 also ran on Node.js 22.16.0.

The main run passed 1,074 checks. A [separate run](https://github.com/Yuzuriha03/agy-live-compact/actions/runs/52058712365) supplied a temporary certificate for the six skipped TLS checks on Fedora and Node.js 22.16.0. All six passed. Each Linux job skipped one Windows migration check.

Antigravity CLI 1.6.4 installed, disabled, re-enabled and removed the plugin in each environment. The tests exercised systemd user managers from 239 to 263 and the XDG login profile on Devuan. A local HTTP receiver measured 62,721 bytes before compression and 48,256 bytes after both the initial cut and its replay. The tests covered isolated user sessions. Graphical desktop launches and live model calls remain unverified on Linux.

### Ubuntu under WSL2

The Windows and Linux builds produced the same SHA-256 digest, `5652876caaa1433aa91bcb88973b73c4b6a6d4b5e75a4bd4ac1af6f72a3a847f`. The Linux checks ran on Ubuntu 26.04 under WSL2 with Node.js 24.22.1 and Antigravity CLI 1.6.4. They used an isolated systemd user manager, a separate XDG login profile, the MCP Apps switch interface and a local Code Assist HTTP receiver.

The service restored its port after a login cycle. Recovery took 1.78 seconds after terminating the listener and 2.11 seconds after terminating the supervisor. A same-version bundle update switched workers on the same port. The initial cut and its replay each reduced a 62,721-byte body to 48,256 bytes.

The CLI disabled and re-enabled the installation. The next MCP connection restored the previous switch setting. Online removal cleaned up the XDG entry and preserved unrelated profile edits. Removal with the systemd service stopped cleared the remaining registration and listener record at the next login.

## v1.3.2 adapter checks

All 527 local tests across 42 files passed, with no skips. The host tests cover upstream tool registration, concurrent reads, session-scoped storage, paged restoration, card pricing and budget updates after a successful commit. The adapter matched the pinned engine in 2,592 scheduling decisions, 192 selection cases, 6,641 configuration checks and 65,664 replay protection checks. The protection checks evaluate 32,832 inputs before and after context replacement.

The token meter passed all 32 checks. Another 108 calls across 12 local scenarios covered replay, changed history and native compaction.

Build `fecdd931542dc385f6cbbbe8554e3b77515b0920ef98cca1c55e24fdcc65e54c` uses 29 JavaScript files checked byte for byte against [DSH Live Compact v1.3.2](https://github.com/Tranquillitatis-Lab/dsh-live-compact/tree/de9520734916f03d8d2290aec3f5c01775ed43a4). Two local HTTP receivers accepted 30 synthetic requests. The Gemini API request shrank from 404,335 to 138,361 bytes after local cuts. The Code Assist request shrank from 404,360 to 138,380 bytes. Stage folding reduced separate requests from 135,393 to 93,192 bytes and from 135,413 to 93,211 bytes respectively.

The native summary tests verified a successful streamed reply, a truncated reply, archive ownership, retries and recall through `fold:index`. The settings checks covered 30 locales and the two Bridge states. AGY provides 25 settings from the upstream panel. Agent takeover presets, forced summary models and native compaction retries belong to the DSH host. [Summary tests](../tests/summary-bridge.test.mjs) · [Settings tests](../tests/v13-settings.test.mjs)

## v1.3.1 test environment and build

The original Windows run used Node.js 24.22.1 and DSH Live Compact at `e48a8f404c15f4d06e39dce4675bfd4d94c0c956`. The App represented desktop clients in this run. [dsh-live-compact v1.3.1](https://github.com/Tranquillitatis-Lab/dsh-live-compact/tree/e48a8f404c15f4d06e39dce4675bfd4d94c0c956)

Build `cb4ce33d1e65563ead0bd6b01edae4e84c05921fc881015ec4aba3e78ec40995` passed 318 local regression tests and all 116 metering checks, comprising 20 fixed cases and 32 cases on each of three reference hosts. AGY installed and enabled v1.3.1 in an isolated profile. Strict validation passed and the installed entry point matched the test build.

An isolated MCP host ran v1.3.0 with a simulated generation streaming when the bundle changed to v1.3.1. The response finished before takeover. The process, port and instance stayed the same while `updateAvailable` changed from `false` to `true` and back to `false`. For the same 62,720-byte history, the upstream saw 2,178 bytes when enabled, 62,720 when disabled and 2,178 when re-enabled. Each request was forwarded once. [Lifecycle](../tests/bridge-lifecycle.test.mjs) · [Session controls](../tests/session-controls.test.mjs)

Coverage included cache rewrite limits, reasoning replay, ingress archival under prefix protection, range shorthand, out-of-band versus parallel MCP calls, source-based recall deduplication and per-layer statistics after rotation. [Policy](../tests/v131-policy.test.mjs) · [Folding](../tests/v131-fold.test.mjs) · [Recall](../tests/v13-reads.test.mjs) · [Storage](../tests/v131-storage.test.mjs)

## Session controls on live requests

On 2026-12-25, the v1.3.0 comparison used AGY App 2.43.1 and CLI 1.6.4. An isolated `agy plugin install` loaded four skills, one rule, a hook group and one MCP server. A test harness ran the installed Bridge and set the endpoint only for test processes. The App recovered from an upstream reset while loading models. Both clients read the same three synthetic files, returned `HOST1 HOST2 HOST3` and, while frozen, recalled `HOST3 HOST2 HOST1`.

| Scenario | Result |
| --- | --- |
| App session panel | The panel listed recent sessions and three advanced settings groups. The CLI confirmed the selected `experimental` policy and freeze state. All 4 generations succeeded and 0 requests shortened. |
| App `/live-compact unfreeze` | The next 2 generations succeeded with smaller requests. The ledger added 1 cut worth an estimated 6,789 tokens. The panel showed about 30.1K current, 49K peak and a 69.6% cache hit rate. |
| CLI `cli session` | Selected `paper-v1`, froze, resumed and checked status. All three turns answered correctly, ending with `HOST2 RECOVERED`. Of 4 successes, 1 request shortened after resuming. The ledger estimated 6,789 tokens saved. |

The App ran build `991e6036`. A later fix cleared stale panel feedback after an external unfreeze. The CLI and full regression suite used `ede6373a11ba652feb078249a47ca5e7c15c4fd21d4c79237ad522d8ba854150`. Shortening compares normalized JSON bytes on successful requests. A cut counts once at commit and can shorten later requests on replay.

The local suite covered byte-for-byte forwarding while frozen, recall and usage after resuming, session isolation, conflicting settings drafts, cross-process controls, backup before deletion, separated summary merges, corrections and overrides, failed reads, read-only PTC thresholds and JSON layout recovery. [Session controls](../tests/session-controls.test.mjs) · [Stage folding](../tests/v13-fold.test.mjs) · [Reads and feedback](../tests/v13-reads.test.mjs) · [Settings and diagnostics](../tests/v13-settings.test.mjs)

## Windows sign-in and lifecycle baseline for v1.2.4

On 2026-12-25 the Windows App and CLI both sent shorter requests. An isolated `agy plugin install` used build `b468f8bd44444d14344eacde687d51fd8f1a7a3b009ac7f4861af4c48b11db7e`. The settings panel offered one Bridge switch, initially off, with guidance on its first use.

## Windows plugin controls

Enabling Bridge in the App started a standard-privilege logon task for the current user. After a full exit, Windows Explorer launched the isolated process. Only the profile, project and archive paths were specified. The original App and CLI executables inherited the desktop endpoint. Each read three synthetic files and returned `HOST1 HOST2 HOST3`, then recalled `HOST3 HOST2 HOST1` without tools.

| Action | Observed result |
| --- | --- |
| App 2.43.1, first turn | 3 successful generations, 0 shortened. |
| Plugins → Installed → Disable | After about 6.9 seconds the task and plugin-managed user endpoint were gone. The existing language service retained pass-through access. |
| Enable on the same page | After about 5.8 seconds the task and endpoint returned. Only MCP restarted. The App, language service, Bridge process, worker and port stayed the same. |
| Next turn in the original App session | 1 successful generation and 1 shortened request. The ledger added 1 turn-end cut, saving an estimated 6,789 tokens. |
| CLI 1.6.4, two turns | 3 successful generations, 1 shortened request and an estimated 6,788 tokens saved. |
| Remove on the same page | The installation, sidebar entry, task and user endpoint disappeared in about 6.3 seconds. A fresh desktop process inherited its original environment. The listener, process and client records cleared when the original App exited. |

These single-machine intervals run from click to confirmation. Size comparisons used transmitted JSON bytes. Token estimates came from the local ledger. The test set `minTokens=2000`, `chunkMin=400`, `keepRounds=1` and `keepRoundTokens=2000` and used the App for desktop coverage. Startup ordering after an actual Windows sign-out and sign-in remains unmeasured.

With earlier build `f972243c`, `agy plugin uninstall` ran while the App stayed open. The original session returned `HOST2 REMOVED` with 1 more success, 0 new shortened requests and 0 new cuts. A separate task and isolated endpoint recovered on the same port about 2.7 seconds after a forced exit. After stopping the task and uninstalling offline, its next trigger cleared the test endpoint, task, PID file and registration.

Automated cases covered manual switch-off, disable and re-enable, idle listener recovery, reinstall isolation, user-edited endpoints, rollback on publication failure and stale actions from other windows. [Lifecycle tests](../tests/bridge-lifecycle.test.mjs)

## Installation and earlier startup paths

AGY CLI 1.6.4 installed the plugin with `agy plugin install https://github.com/Yuzuriha03/agy-live-compact` in an isolated profile. It started enabled. `disable`, `enable` and `uninstall` all succeeded. Searching the App 2.43.1 marketplace for `agy-live-compact`, `Live Compact` and the repository URL found no listing. Marketplace installation remains unverified.

**MCP-hosted comparison.** The isolated App was already running when `agy plugin install` installed local build `d4ac9305`. The list grew from 14 to 15 entries and the plugin was enabled. The test sampled processes, listeners and files about every 0.1 seconds after each click. The App and language service kept their PIDs throughout.

| Plugins → Installed → Live Compact | One local observation |
| --- | --- |
| Disable | MCP exited, the port closed and the listener record disappeared after about 0.68 seconds. The plugin stayed listed. |
| Enable | A new MCP process bound the same port in about 1.50 seconds. Health reported owner `mcp`. |
| Remove | MCP exited and the port and listener record cleared after about 0.43 seconds. The manifest disappeared after about 0.64 seconds. The list returned to 14 entries and `agy plugin list` omitted the plugin. |

All three ordinary launches used bundle SHA-256 `8ee0566389a276f977e7acd75ffbb93d6a978b6bc2f8c6891bdea71294dafbad`. The CLI installed a local directory with `agy plugin install` in an isolated profile. App and IDE used workspace plugins with separate names and archive directories. Hooks counted events only. Each host kept its native endpoint, read three synthetic files and repeated their final markers in reverse on the next turn.

| Host | Session and cleanup | Bridge uploads / successes / shortened |
| --- | --- | --- |
| CLI 1.6.4 | Both turns were correct. The listener was ready before turn two. Disabling released it and re-enabling bound the original port. Turn three was correct. Uninstalling the enabled plugin released the listener and the CLI exited normally. | 0 / 0 / 0 |
| App 2.43.1 | Both turns were correct in a new session, with 5 `PreInvocation` and 3 `PostToolUse` events. Removing the test directory with the App open cleared the listener record in about 2.4 seconds. The port was then free. | 0 / 0 / 0 |
| IDE 2.10.0 | Both turns were correct in a new session, with 5 `PreInvocation` and 3 `PostToolUse` events. Closing the window exited the IDE and freed the port. | 0 / 0 / 0 |

CLI 1.6.4 rejected `cloudCodeUrl`, `cloudCodeEndpoint`, `cloud_code_endpoint`, `CLOUD_CODE_URL` and `env` under `--settings`. Strict manifest validation reported ignored endpoint and environment fields. The `env` field in `mcp_config.json` applied only to the MCP child. Built-in hooks could append steps or stop execution but lacked fields for model routing or replacement of outgoing history.

## How the App selects its endpoint

Two cold launches used experimental build `abebaf5845c5591565666616a58499ab2106a9b64148d2f11a7359da7389ab71` in the same isolated profile. Each read three final lines and recalled them in reverse. The test compared worker counters and the cut ledger before and after each two-turn run.

| App 2.43.1 startup | Arrivals / uploads / successes / shortened | Cut ledger |
| --- | --- | --- |
| The harness waited for the listener, then set `CLOUD_CODE_URL` only for the App and its children. | 4 / 4 / 4 / 1 | 1 `turn-end` cut, an estimated 6,788 tokens saved |
| Ordinary launch with the App's own MCP process | 0 / 0 / 0 / 0 | 0 cuts. All 4 `streamGenerateContent` requests reached `daily-cloudcode-pa.googleapis.com`. |

The first group released the port on exit. The harness bound the endpoint before startup. The installed App's plugin loader did not invoke that binding. Enabling main build `d4ac9305` in the running App and reopening the first session returned `HOST2 HOT_ENABLE` directly from Google. All five Bridge counters stayed at 0.

The App alone ran build `d4ac93050c5c22e7c84b3e5c3ccd6b6b0feaefb61a3424348b239247b6da66ba`, installed through AGY with 1 MCP server and 0 sidecars. On 2026-12-25 the language service started at 13:39:56 local time and MCP at 13:40:01. The first prompt arrived 43 seconds after readiness. File reading and reverse recall both succeeded. All 4 `streamGenerateContent` calls went to `daily-cloudcode-pa.googleapis.com`, 3 on turn one and 1 on turn two. The PID and `workerStartedAt` stayed constant. `receivedRequests`, `receivedGenerations`, `generationRequests`, `successfulGenerations`, `shortenedGenerations` and new cuts stayed at 0. With the App open, uninstalling cleared MCP, the port, the record and the manifest in about 2.24 seconds. A follow-up saw 5 direct TLS handshake timeouts to Google before AGY retried and returned `HOST2 UNINSTALLED_OK`.

The Windows App 2.43.1 controls used the same synthetic prompt and Gemini Helium Medium in an isolated profile. All returned `APP_PATH_OK`. The test copy counted TCP connections and HTTP requests. The first three groups shared a process, instance and worker. The App exited fully between groups.

| Endpoint source | Observation |
| --- | --- |
| Ordinary startup | 0 application connections, 0 generation arrivals. |
| App received only `--cloud_code_endpoint` | The language service still received Google's address. 0 application connections, 0 generation arrivals. |
| `CLOUD_CODE_URL` set only for the App process | The language service logged an override of `CloudCodeServerURL`. Bridge received `loadCodeAssist` and 2 generations, both uploaded successfully and completed. |
| Same address only in `mcp_config.json` under `env` | The App's own MCP process read the local address. Application connections and generation arrivals both stayed at 0. |

The first two groups saw 6 TCP connections and 6 HTTP requests, all health probes. In group three the App's MCP process took over in about 0.86 seconds after the first owner exited. The session answered correctly with 1 further success. The fourth group ran separately and saw 2 health probes. AGY passes the MCP environment to the tool process. [Plugin configuration](https://antigravity.google/docs/build-plugins/)

### Configuration and the first request

**Configuration loading.** The App loaded a new plugin while running, released the listener on disable and recreated MCP on enable. Placing `.env` in the isolated user, application and project directories before startup produced 0 generation arrivals. With `personal_customization_dir` in `.gemini/config.json` both project and personal `PreInvocation` hooks ran, but the tested environment fields were absent from the hooks and project command. [Workspace trust](https://antigravity.google/docs/workspace-trust/) · [Customization directory](https://antigravity.google/docs/customization-discovery/)

**Cold start.** With an inherited endpoint and a free port, an MCP-only launch refused `loadCodeAssist` and had no listener within 30 seconds. The App displayed `Error Loading Models`. An experimental headless sidecar passed strict validation. On one launch the first `loadCodeAssist` preceded script entry by about 379 ms and port readiness by about 842 ms. AGY then stopped several sidecars. On another launch a sidecar kept listening. After the model list recovered, both marker orders were correct. Of 6 successful generations, 1 shortened, saving an estimated 6,776 tokens. Both trials required the preset endpoint. The comparison build hosted Bridge through MCP. [Sidecar lifecycle](https://antigravity.google/docs/sidecars/)

**Traffic.** After the first sidecar stopped, another AGY session in the same isolated profile provided the listener for experimental build `d4ac9305`. Refreshing models in the App let Gemini Neon Medium read three files and return `HOST1 HOST2 HOST3`, then `HOST3 HOST2 HOST1`. The worker received 5 generations. 1 failed before upload finished, 4 succeeded and turn two shortened. A single `turn-end` cut saved an estimated 6,788 tokens. The App still needed the endpoint before startup.

**Connection and response failures.** In another isolated run, the App reached Bridge with 5 arrivals and 5 uploads but 0 successes. The language service reported HTTP 429. A loopback upstream confirmed that only a default direct route failing before HTTP submission attempted the fallback host. Certificate failures, cancellation, HTTP 429 and disconnects after upload did not trigger it. [Routing](../tests/bridge-routing.test.mjs)

## Shared server experiments in an interactive CLI

Each experiment launched `agy` in a real terminal with an isolated CLI 1.6.4 profile and Gemini Neon High. The client inherited no model endpoint. It read three synthetic files individually and repeated the markers in reverse. The test checked instance identity and counter deltas. The prototype ran only under temporary settings.

| Setting and action | Result |
| --- | --- |
| Default `Shared Server = off` with an endpoint already bound to an AGY server | Both answers were correct. Generation delta 0. |
| `attach` with a ready server | 4 successes, 1 shortened request and an estimated 6,788 tokens saved. |
| `attach` with `agy server start` called from this CLI's MCP process | Both turns bypassed the listener. Server MCP took over after exit. Reopening the CLI yielded 4 successes, 1 shortened. |
| `auto-start` after the prototype finished binding | AGY started the server. After checking for idle, the client's MCP process passed the endpoint only to `agy server restart --wait`. The first interactive session saw 4 successes, 1 shortened and an estimated 6,788 tokens saved. |
| Same prototype with immediate input | Client MCP observed 1 active turn and skipped the restart. Both answers were correct. Generation delta 0. |

### First-turn and removal timing

**Installation and first turn.** The package with `settings.json` passed strict validation and retained `sharedServer: "auto-start"`. Host preferences were empty. `agy server status` returned `inactive` and the first response `FIRST_TURN_OK` had 0 generations through Bridge. Only setting the preference in the isolated CLI profile started the server automatically.

On a separate cold start, `SessionStart`, `PreInvocation` and `Stop` each saw `Active turns` at 1. The count fell to 0 after completion. The next `PreInvocation` and `Stop` also saw 1. Running `restart --wait` from an active hook would make the turn wait for its own completion.

**Uninstallation.** Closing only the listener left the old server returning `Model unavailable`. Recovery started by the server's MCP process after stdin closed left the original server alive. A client-side watcher then checked the server PID and idle state before a native restart. In one `agy plugin uninstall agy-live-compact` run, the port closed and the session returned `HOST1 HOST2 HOST3 UNINSTALLED_OK`. On repetition both MCP processes saw EOF first. Preferences reverted but the server kept the old address. AGY commands stopped the isolated server afterward.

**Desktop clients.** The App used `language_server.exe`. The IDE started `agy --hub --app_data_dir=antigravity`. Both started plugin MCP processes in the same profile. The shared server stayed at 8 uploads, 8 successes and 2 shortened requests before and after each reply, a delta of 0. The CLI rejected `--server` with `--hub`. Desktop configuration files also produced 0 additional generations despite successful replies and a ready listener.

Repeating with the desktop `antigravity` data directory returned `APP_ROUTE_B` in the App and `HOST3 HOST2 HOST1 DIR_CHECK` in the resumed IDE session. The listener still saw 0 generations. An attached CLI returned `APPDATA_OK` and produced 2 successes on that listener. Sharing session data allowed reuse of the conversation while each desktop client chose its own generation backend.

## Process-local controls for developers

Two `agy.exe` processes used the same isolated profile, model, project, samples, prompt and build `8ee05663`. The first launched normally and held MCP. Both turns were correct with 0 generations observed. Only the second inherited `CLOUD_CODE_URL` pointing to the first listener. It answered both turns correctly with 3 successes, 1 shortened request and an estimated 6,801 tokens saved. The listener survived the second process and stopped with the first.

All three `launch` tests used SHA-256 `74043e46b2974663372dda9f0391214360636bad91d93375481a142e619b6c2a`, an isolated archive, `fusion`, three synthetic files, `minTokens=2000`, `chunkMin=400`, `keepRounds=1` and `keepRoundTokens=2000`. Only uploaded requests with complete 2xx responses counted. Sizes compare normalized UTF-8 JSON. The DSH ledger supplied estimates. Provider billing requires separate evidence.

| Launch command | Live result |
| --- | --- |
| `launch cli` | CLI 1.6.4 installed from an isolated profile using `agy plugin install`. Both turns were correct with 3 successes, 1 shortened and about 6,806 tokens saved. `agy plugin disable` released the listener with the CLI open. No listener record remained after uninstall and exit. |
| `launch ide` | IDE 2.10.0 resumed the session with three file results and returned the reversed markers and `IDE_READY`. The successful request shortened by about 6,805 estimated tokens. Normal exit left no listener or active lease. |
| `launch app` | App 2.43.1 started cold after full background exit. Turn one read the files in order. After system resume and a model list refresh, the port stayed the same and counters restarted. The shorter second turn returned the reversed markers and `APP_OK`, saving about 6,806 tokens. Closing the window left the App and listener running. Ending the idle test instance cleared the listener and all leases. |

## Lifecycle and recovery

An isolated build `d4ac9305` used MCP over standard input and output. After forced launcher exit, MCP reclaimed the address in 0.77 seconds. After a worker stall, a response succeeded at the same address in 5.48 seconds. A worker sending heartbeats without binding was replaced at the 10-second startup deadline. That case took 10.8 seconds on this machine. Tests also covered partial manifests, port conflicts, concurrent handoffs, draining streams, disablement by installation directory, reclaiming leases after host failure and releasing JSON fallback locks left by dead writers. [Lifecycle](../tests/bridge-lifecycle.test.mjs) · [Proxy routing](../tests/bridge-routing.test.mjs) · [Storage](../tests/fork-storage.test.mjs)

## Compression and recovery with a CLI subscription

A fresh `gemini-helium-medium` session used an isolated project, a disabled global plugin and a temporary Bridge address scoped to the test process.

| Step | Result |
| --- | --- |
| Host pressure | With `AGY_CLI_AUTO_COMPACT_OVERRIDE=40K` and `SPINE_THUNDER=1`, the host requested a checkpoint after the first long read. The Thunder path selected `attach`, followed by one `official-compaction-skip-once`. All 6 generations returned HTTP 200. |
| Stage folding | Local cuts were off in a 36,000-token policy window. Two standalone MCP receipts bound successfully and saved an estimated 7,612 and 1,098 tokens. No pending records remained. |
| Process restart | Restoring the 64,000-token window and resuming the same CLI conversation replayed both folds. Estimated input fell from 34,869 to 26,159. The reply preserved the original constraint and all three file markers. |
| Originals | The 48,992-byte summary backup and the 31,523- and 6,037-byte stage archives passed individual length and SHA-256 checks. |

Additional regression cases covered activating and releasing signed reasoning protection, detecting cache use through proxies, local and cloud turn-end gain floors, rewrite counts, sequence-qualified duplicate IDs, visible checkpoints and recovery from repeated rejection. The default summary path also passed the 82% threshold, pass-through on backup failure and at most one shorter retry after explicit overflow. [Subscription checks](../tests/subscription-acceptance.test.mjs) · [Bridge tests](../tests/summary-bridge.test.mjs) · [Integration tests](../tests/integration.test.mjs)

## Archive access across forks

On 2026-12-24 all three Windows clients used `gemini-helium-medium` on a direct subscription route and the same `dist/agy-live-compact.mjs` (SHA-256 `e949f5f8f97c65e2d4b2239e40e7f2aa45b4c9388513da134c232fc603fb6f66`). Each used a separate project and archive. A test copy named `live-compact` adjusted the `PreToolUse` matcher to isolate the global plugin. A recorder forwarded hook and MCP calls and replies verbatim. Counts include only results the host delivered.

The parent archived Alpha before the fork and Beta afterward. In all three children, native MCP `find` returned Alpha and excluded Beta. `read` restored the Alpha marker and rejected a direct Beta reference. Each child received one grant. Step numbering starts at 0 and the boundary marks the first child-local step.

| Host | Fork method | Alpha step | Boundary | Beta step | Passed |
| --- | --- | ---: | ---: | ---: | ---: |
| CLI 1.6.3 | ACP `session/fork` | 10 | 20 | 26 | 24/24 |
| App 2.43.1 | `Fork in Current Folder` | 4 | 6 | 8 | 22/22 |
| IDE 2.10.0 | `Fork in Current Folder` | 2 | 4 | 6 | 22/22 |

The CLI's 40 KB sample delivered through `read_file` fell below the 12,000-token threshold. A read-only command supplied the archived receipts at 10,240 bytes each. All 4 process-restart checks passed. Resuming the child with `agy --conversation` retrieved Alpha through native MCP again. The read count rose from 1 to 2 and all one-time bindings were consumed. On the first ACP `session/load` attempt, project MCP was still starting.

Each desktop client used a read-only MCP fixture returning two independent 9,300-byte texts. File, hook input and archived text had matching SHA-256 digests. Previews hid the random values. Each parent and child ran `find` once and `read` twice. Children used only archive tools. `trajectory_meta.source` was 1 on both desktops and 17 for ACP. The adapter required matching sources, conversation type 4 and a byte-identical prefix, then checked the fork record, boundary ownership and preview digest. [Fork boundaries](../src/host/fork-lineage.ts)

Live coverage used `ingress` archives. Local tests covered cross-session `cut` and `fold` access. Old archives without a preview digest remained readable in their original session. [Hooks and MCP](../tests/fork-lineage.test.mjs) · [Concurrent bindings](../tests/fork-mcp-binding.test.mjs) · [Directories and recall](../tests/fork-vault.test.mjs)

---

## Reproduce the checks

Run from the repository root. The tests create temporary conversations and archives. HTTP fixtures listen on random loopback ports.

```powershell
npm run typecheck
npm run build
npm test
agy plugin validate --strict .
node ./dist/agy-live-compact.mjs --version
```

The build checks the Git blob IDs of 29 upstream JavaScript modules against the source manifest and verifies the SHA-256 digest of `@deepseek-ai/dsh-token-meter` in `src/upstream/token-meter/estimate.js`. It checks the versions in `package.json`, `plugin.json` and the source manifest. The planner extracts upstream selection functions. The adapter handles session mapping, storage and tool names. [Build script](../scripts/build.mjs) · [Source manifest](../src/upstream/source.json) · [Planner](../scripts/planner.mjs)

### Upstream reference tests

An isolated checkout ran the 8 original Penro test files from v1.3.1. Each of the three hosts also passed all 26 `test:release131` cases and this adapter's native compaction and Thunder path tests. Host 0.4 delivered overflow through `agent/request-finish`. Hosts 0.2 and 0.3 used `agent/request-error`. [Upstream tests](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/e48a8f404c15f4d06e39dce4675bfd4d94c0c956/package.json) · [Native compaction under pressure](../tests/native-pressure-acceptance.test.mjs) · [Thunder path](../tests/thunder-acceptance.test.mjs)

| Reference host | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| DSH 0.2.0-rc.2 | 211 | 0 | 3 |
| DSH 0.3.0-rc.5 | 214 | 0 | 0 |
| DSH 0.4.0-alpha.1 | 214 | 0 | 0 |

The three skips on host 0.2 required V4 fork data. Hosts 0.3 and 0.4 passed all three. AGY uses its own session and archive mechanisms.

### Adapter regression coverage

Integration numbers refer to the ordered output of `integration.test.mjs`. For other suites, locate the named test in the linked file. A single run may establish several conditions. [integration.test.mjs](../tests/integration.test.mjs)

An earlier `npm test` run with `SPINE_UPSTREAM_REF_DIR` set passed 288 cases, with zero failures, cancellations or skips. Type checking and strict plugin validation passed. Counts include subtests and script totals. The 13,440 `midTurnSkipReason` combinations count as one test. Separate metering runs passed all 20 fixed samples and 32 comparisons for each of two DSH reference versions.

All 10 initial Penro audit cases reproduced discrepancies. The fixes passed those cases and 4 new boundary cases. Run `node --test tests/penro-audit.test.mjs` to repeat them.

---

## Configuration, first-step prefix optimization and metering

The reference functions are `readSettings`, `hybridSettings`, `engineConfig`, `orderFirstStep`, `configure`, `observe` and `onNativeCompacted`. Each check below covers its stated condition. The six-area summary records end-to-end results for metering, identity and native event delivery. [settings.js](../src/upstream/settings.js) · [index.js](../src/upstream/index.js) · [penro-fold.js](../src/upstream/penro-fold.js) · [Settings adapter](../src/config/settings.ts) · [Session metering](../src/economics/penro-estimators.ts) · [Bridge](../src/surfaces/spine-bridge.ts)

- [x] Zero values, numeric strings and empty environment variables follow upstream behavior. Tests covered retention, headroom, minimum chunk size, tool rounds and the archive floor. [Settings](../tests/penro-audit.test.mjs)
- [x] With `SPINE_STAND_DOWN=1`, cuts and fold notices stopped and MCP rejected execution. Integration 8. [Recall tests](../tests/penro-audit.test.mjs)
- [x] First-step prefix optimization defaults to off. An identical replay preserved instruction order, left temporary time data after the task and rejected the saved order when the snapshot changed. Integration 11 and 18. [First-step prefix tests](../tests/penro-audit.test.mjs)
- [x] Replaying a request counted once. Identical assistant text at different positions counted as separate steps. Replaying 275 model messages did not duplicate learning. [Long histories](../tests/penro-audit.test.mjs)
- [x] When the provider reported only total and output usage, input was total minus candidate and reasoning output. Switching to measured usage reset the baseline. Integration 17. [Metering](../tests/penro-audit.test.mjs)
- [x] With an 80,000-token window, `headroomTokens` of 4,096 and `thresholdRatio` of 0.99, MCP read back 75,904 usable tokens. Default headroom gives 14,464. [Cross-process state](../tests/penro-audit.test.mjs)
- [x] A restored summary established a baseline. A new native summary skipped one cut and cleared stale measurements and grants. Quoted markers in ordinary text did not trigger it. Integration 9. [Native compaction](../tests/penro-audit.test.mjs)

## Ingress archival

Compared `offload`, `touchesVault`, `structured`, `excerpt`, `shellExitMarker` and `shouldOffloadMeasuredIngress` against the hook, transcript and request adapters. [penro-ingress.js](../src/upstream/penro-ingress.js) · [penro-policy.js](../src/upstream/penro-policy.js) · [Hook](../src/surfaces/hook-handler.ts) · [Transcript matching](../src/host/hook-fold.ts) · [Request adapter](../src/host/bridge-ingress.ts)

- [x] Without `result`, the adapter matched the step, tool, arguments and call ID. Missing, out-of-order or ambiguous results preserved the original output. [Hook tests](../tests/hook-fold.test.mjs) · [Ingress audit](../tests/ingress-audit.test.mjs)
- [x] A transcript marked as truncated required a matching complete line. Duplicate full records could not authorize substitution. Failure events retained their error status. [Ingress audit](../tests/ingress-audit.test.mjs)
- [x] Dynamic thresholds and savings after preview applied. File reads and errors used distinct floors. Writes, edits, recall tools and archive directory reads bypassed automatic archival. Integration 2, 5 and 12.
- [x] JSON, NDJSON, first-error location and CRLF stayed intact. A file containing an archive marker remained eligible. Integration 5 and 12. [Upstream byte comparison](../tests/ingress.test.mjs)
- [x] Foreground commands retained nonzero exit codes even with `isError=false`. Both stdout and stderr could be recovered from distinct streams. [Exit codes and parallel replies](../tests/ingress-audit.test.mjs)
- [x] Only consecutive tool results at the tail qualified for new archival. Replay required the original text and call details to match. Changed arguments or content kept the new result. [Preview replay](../tests/ingress-audit.test.mjs)
- [x] Identical call IDs in separate conversations retained distinct originals. A retry in one conversation preserved the original evidence. Integration 15. [Immutable writes](../tests/storage.test.mjs)

## Local cuts and replay

Compared `selectNewestChunk`, `midTurnSkipReason`, `tryMidTurnCut`, `finishTurn`, `commitSelectedSpan`, `buildCard` and `checkpointPointers` with event mapping and request planning. [index.js](../src/upstream/index.js) · [plan.js](../src/upstream/plan.js) · [Event mapping](../src/cutter/gemini-surface-session.ts) · [Request planner](../src/cutter/gemini-planner.ts)

- [x] Parallel calls paired by ID even with out-of-order results. No cut could split a result batch. [Parallel tools](../tests/cut-audit.test.mjs)
- [x] Antigravity file reads, commands and PascalCase arguments mapped to upstream names. System envelopes, plugin notices and user messages became distinct events. [Projection](../tests/cut-audit.test.mjs)
- [x] All 13,440 combinations matched upstream mid-turn decisions on savings, prefix, rewrite budget, repeat savings and unfinished tasks. This count covers only `midTurnSkipReason`. [Decision comparison](../tests/replay.test.mjs)
- [x] Growth below 8,000 after a mid-turn cut skipped the current attempt and retained step eligibility for the next one. Integration 18.
- [x] Cards preserved root errors, exit codes and explicit constraints. Uncovered decisions could veto a cut. Reasoning stayed separate from content. Integration 3 and 11.
- [x] Each cut emitted one user-role checkpoint and one new pointer even with snapshot statistics enabled. Integration 11. [Cut cards](../tests/cut-audit.test.mjs)
- [x] Replaying identical history produced the same card. An edited tool result in the middle or an inserted user instruction invalidated the full-range digest. Both engines passed local HTTP forwarding checks. [Replay](../tests/replay.test.mjs)
- [x] If capacity covered the cut backup alone but not the original tool ID record, the request passed through intact. Neither the archive nor the cut ledger gained a record. [Capacity](../tests/replay.test.mjs)

## Stage folding, search and recall

Compared `groupsOf`, `notice`, `soloCall`, `execute`, `directory`, `commit`, `lookup` and `readArchive` with the session, MCP and pagination adapters. [penro-fold.js](../src/upstream/penro-fold.js) · [penro-vault.js](../src/upstream/penro-vault.js) · [Session adapter](../src/host/penro-session.ts) · [MCP server](../src/surfaces/mcp-server.ts) · [Pagination](../src/host/read.ts)

- [x] Invalid `find` or fold arguments allowed one immediate matching retry within the original scope. A second failure revoked the grant. Upstream issues #106, #113 and #121. [Retries](../tests/penro-audit.test.mjs)
- [x] An empty session without a grant could not produce a checkpoint via `fold` or `replace`. Unrelated results could not complete a partial group. [Grants](../tests/penro-audit.test.mjs)
- [x] Protected boundaries, discontiguous spans, insufficient savings and parallel folds were rejected. A multi-span write failure rolled back all changes. A successful commit consumed its grant immediately. Integration 10 and 14.
- [x] Read targets covered summary directories, line anchors, bare and compound tool IDs and columns on long lines. Invalid paging added no feedback. A missing session header prevented reading a cut backup. Integration 5, 6 and 16. [Paging comparison](../tests/ingress.test.mjs) · [Validation](../tests/penro-audit.test.mjs)
- [x] Usage from gzip-compressed SSE informed fold cost. Applying a fold adjusted the context estimate by the actual reduction and prevented repeat emergency notices. Integration 17.
- [x] With only hooks and MCP, a completed fold returned a directory and `appliedToHost: false`. Reusing the grant failed. [Hook and MCP tests](../tests/hook-fold.test.mjs)

## Storage, recovery and builds

Shadow backup and rotation tests compared local storage to the upstream modules linked here. [shadow.js](../src/upstream/shadow.js) · [raw.js](../src/upstream/raw.js) · [penro-vault.js](../src/upstream/penro-vault.js) · [Shadow backups and rotation](../src/storage/shadow-db.ts)

- [x] Archive checks covered text, byte length, digest and session ownership. Bare IDs resolved ingress and raw tool records only. Restored aliases retained access to cut backups. [Storage audit](../tests/storage-audit.test.mjs) · [Aliases](../tests/penro-audit.test.mjs)
- [x] A truncated retry had to match both ends of the existing full text. Conflicting or missing originals prevented storage. [Retries with original text](../tests/storage-audit.test.mjs)
- [x] Capacity checks included metadata. Active leases, committed cut backups and transitive directory references were protected. Failed writes rolled back earlier evictions. Integration 15. [Protected references](../tests/storage-audit.test.mjs) · [Transactions](../tests/storage.test.mjs)
- [x] Concurrent writes of different contents under one ID allowed one winner. Upgrading SQLite schema 321 to 322 preserved originals. Both FTS5 indexes worked. Integration 20. [Concurrent writers](../tests/storage-race.test.mjs) · [Upgrades](../tests/storage.test.mjs)
- [x] TypeScript, single-file builds, strict plugin validation and runtime version checks passed. The release manifest matched the upstream version. Integration 4 and 19.

---

## Historical client baselines

The early client runs used several v1.2.2 builds. The desktop 512K measurements used AGY's own direct route. The v1.2.4 results appear earlier in this record.

### First installation on the Google subscription route

Windows used separate projects, the `lc-probe` plugin directory, automatic Bridge startup off and separate Shadow stores. The global plugin was disabled. Each project entry and the installed bundle had SHA-256 `075e184ea1ffef3a679197684edcc826f9a5fea7f56b6fca8268135a61dd0258`. This digest identifies the tested build. Later builds under the same version require separate comparisons.

| Client | Model availability | Live hook and archive | MCP recall against source |
| --- | --- | --- | --- |
| CLI 1.6.1 | `agy models` listed 23 models after retry | Passed | Matched `CLI-81e78190d8bae6` |
| IDE 2.9.0 | Gemini model menu opened | Passed | Matched `IDE-99557d19e8c3d8` |
| App 2.43.0 | Gemini menu opened after exiting the tray process and clearing an inherited endpoint | Passed | Matched `App-bb7aa778b4042c` |

All three `PostToolUse` hooks received `result`. The file contained 59,233 bytes. `read_file` returned 46,317 bytes including one `Partial read` line and content through source line 234. That placed `MIDDLE_CODE` from line 137 at archive line 138. None of the roughly 3.7 KB previews included it. All three archive digests passed SHA-256 verification. Reading the rest of the file still required another tool call.

The CLI permitted project MCP for one test session. The user authorized it once in each desktop client. CLI and IDE called `mcp_lc-probe_spine_context` directly. The App routed `lc-probe_spine/context` through `call_mcp_tool`. Each session recorded 1 archival and 1 read, skipped re-archiving the reply and ended with `Stop`. Both desktop clients reported the `antigravity` log directory.

The restarted App no longer requested `127.0.0.1:18765`. Intermittent TLS handshake timeouts cleared on retry and both model and tool requests completed. The following sections cover session restoration and temporary Bridge routing.

### Six areas of historical verification

| Area | Result | Evidence and limits |
| --- | --- | --- |
| 1. CLI subscription and Bridge | Listed live cases passed | 1.6.1 exercised three-layer fusion. 1.6.3 exercised native compaction with a process-local threshold and recall after restart. |
| 2. App and IDE | Native automatic and manual paths passed | Each Helium Medium client recorded 1 compaction, recovered progress and recalled 4/4 markers with 0 tool calls. Manual compaction preserved 6/6 markers across both. See the desktop routing results above for Bridge. |
| 3. First-step prefix and official compaction | Identification and deduplication passed | CLI agent and checkpoint requests shared a hook UUID. Automatic and manual summaries, retry and skipping one cut passed. The first live CLI request contained only a user message. Fixtures covered movable stable blocks. |
| 4. Thunder path | Live and local cases passed | Both `attach` and `send-less` returned HTTP 200 through Bridge. Cases covered backup failure, instruction preservation and separate summary accounting. |
| 5. Native tool lifecycle | Adapter cases passed | Covered ordering, parallel calls, cancellation, late results, sealing and visible background receipts. DSH-style job events and the `run_code` sandbox remain unobserved on live AGY. |
| 6. Metering and persistence | DSH comparisons passed | 20/20 fixed samples, 32/32 with reference packages, 21/21 metering regressions and 6 reopen, interruption and rotation cases passed. |

### Native compaction and the Thunder path on CLI 1.6.3

One isolated project used a Google subscription, Hydrogen Medium, a temporary loopback port and `agy --no-server`. Setting `SPINE_THUNDER=1` before launch enabled DSH Live Compact's experimental summary mode, which defaults to off. The first pressure run set `AGY_CLI_AUTO_COMPACT_OVERRIDE=40K` and disabled all three layers so the host controlled compaction. At 29K the client had reported `maxMessageTokens must be positive`. The 40K run succeeded. Build IDs below are the first eight SHA-256 digits.

| Build | Action | Result |
| --- | --- | --- |
| `47a8e24f` | Read one large file followed by three short files | The first result triggered `requestType=checkpoint` with a 6,301-character instruction at the tail. The Thunder path chose `attach`. Both estimates were 37,889. The next request began with `<CONTEXT_SUMMARY>` and the reply retained the constraint and three markers. |
| `3eaa394c` | Manual `/compact` from a new process in the same session | The user instruction with metadata, prefixed system message and 6,421-character summary instruction survived. The Thunder path chose `send-less`. The estimate fell from 35,767 to 29,024. |
| `3eaa394c` | Reopen and recall from context alone | `official-compaction-skip-once` applied. The model reproduced `SKY-7106` but missed all three file markers. |
| `3eaa394c` | Read pages from a separate MCP process | The automatic and manual backups contained 49,314 and 41,137 bytes across 6 and 5 pages respectively. Reassembly reproduced both SHA-256 digests. The second archive retained all three markers. |
| `c477cfe2` | Reopen the same subscription session after the long-line search fix | One `mcp_lc-probe_spine_context` call used `find` to recover all three markers and the reply repeated the constraint. Independent `read` calls verified line 1 at column offsets 12,174, 23,510 and 34,898. |

#### Repeating the run with local cuts enabled

Build `2d59806a` enabled ingress archival and local cuts, disabled stage folding and started a fresh CLI session with `40K` and `SPINE_THUNDER=1`. The first long result triggered a summary. All 6 generations returned HTTP 200. The second request used `attach`. The third began with `<CONTEXT_SUMMARY>` and skipped one cut. The next three followed normal policy. The reply preserved the constraint and all three file values.

Changing the session's policy window to 36,000 reduced the next input from 34,263 to 26,927 through a local cut. Each of the next two requests replayed it once. Folding a short reply of only 29 estimated tokens returned `Insufficient net saving`. A repeated call returned `No current fold notice`. The database showed zero new folds and zero pending bindings for that turn.

A system reminder appended after user input included a lead-in and time data, previously counting as an extra user turn. Build `9eb5962a` classified it as host context and recognized a complete `<CONTEXT_SUMMARY>` as a summary. Regressions covered varying timestamps, retaining the prior tool group and preserving the user-turn budget. [Subscription requests](../tests/subscription-acceptance.test.mjs)

#### Stage folding across process restarts

In a separate session, build `9eb5962a` read three samples and tested stage folding at 36,000 with `SPINE_LOCAL_CUT=0`. One request produced a notice. The next carried the standalone MCP receipt. Both returned HTTP 200. The second bound 1 fold and reduced estimated input from 33,073 to 25,379, saving 7,694 tokens. The original constraint and three markers were correct. The 31,523-byte archive passed SHA-256 verification. No binding remained pending. The project window returned to 64,000.

A new CLI process resumed the session with tools disabled and requested the constraint and three markers. HTTP 429 on the first generation led to a retry and HTTP 200. Each request replayed the same fold once and went from an estimated 33,608 to 25,914. There was no new cut backup or duplicate binding. All four values were correct.

Normal and summary `requestId` values followed `agent/<hook UUID>/<number>/<request UUID>/<number>` and `checkpoint/<hook UUID>/<number>/<request UUID>/<number>`. Automatic and manual summaries, resume and search shared one conversation key. The nested `request.sessionId` differed from the hook ID. Each summary was forwarded once with isolated backups. Distinct successful checkpoints each skipped one cut, even at the same position with identical text. Duplicate checkpoint IDs triggered no repeat. With only a text wrapper, the adapter used position and content fingerprints. [Request identity](../tests/conversation-identity.test.mjs) · [Bridge tests](../tests/summary-bridge.test.mjs)

### Three-layer fusion on CLI 1.6.1

The test used `agy --no-server`, Gemini Hydrogen Medium and project plugin `lc-probe`. Bridge bound a random loopback port and passed `CLOUD_CODE_URL` only to the CLI child. The global plugin stayed disabled. The test added no startup entry. A separate command fixture delivered 10,239 bytes from `run_command`. 1 archival and 1 MCP read restored the marker. The transcript already existed at hook entry but lacked the current trailing step, so the supplied `result` took precedence.

**Tool pairing.** Real Code Assist traffic used role `model` for both a call and its `functionResponse`. The earlier build classified the completed group as pending and produced 0 cuts. The fix matched part kind and call ID. A separate project repeated the subscription test. Both workspace and CLI copies had SHA-256 `ac3b6e3063bfa7925060f99725a1a848c9d4905b382a14eb1bf74cd65f38cf20`. The global installation retained `075e184e…`.

The isolated store used `fusion`, `minTokens=3000`, `keepRounds=1`, `keepRoundTokens=3000`, `chunkMin=600`, `midTurnCut=false` and `firstStepPrefix=true`. One large file and three medium files were read at 64,000. The plugin policy window moved to 30,000 for the next stage and back to 64,000 before reopening the session. The client retained control of its own window.

| Selected request | HTTP | Before | After | New cuts | Replays | Newly bound folds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First request in a new user turn | 200 | 10,409 | 1,865 | 1 | 0 | 0 |
| Standalone fold receipt | 200 | 11,157 | 2,321 | 0 | 1 | 1 |
| Another process resumed the session | 200 | 11,411 | 2,575 | 0 | 2 | 0 |

After reopening, the model recalled `SKY-7106`. Another MCP process read 1 ingress archive, 1 cut backup, 3 raw tool results and 1 stage archive. All 6 digests and pages matched and 0 folds awaited binding. Table estimates come from `x-spine-tokens-before/after`. Provider totals, billing and KV cache hits require separate measurements.

### Native 512K desktop compaction and blind recall

On 2026-12-24, App 2.43.0 and IDE 2.10.0 each used a fresh project and conversation over a direct Google subscription. Every `model` field reported `gemini-helium-medium`. The global plugin was disabled. Sample directories contained only text files. Neither a CLI threshold override nor a manual compaction command was used.

Each client had 96 independently generated files and an answer key outside the project. Three random `KEEP` values were on lines 16, 80 and 144 of `001.txt`. Line 161 of every file had a unique `END` value. Each batch used only `read_file` to read 4 files in parallel until compaction. Both clients completed 15 batches covering 60 files. All results were `DONE`, covered lines 1–161 and matched the final markers.

| Client | Sample before compaction | First full reply after compaction | Native `CHECKPOINT` in UTC | Blind recall without tools |
| --- | --- | --- | --- | --- |
| App | 449.6K / 512K (88%, through 056) | 30.2K (6%) | 01:01:46, step 78, DONE | 4/4, progress 060.txt |
| IDE | 479.6K / 512K (94%, through 060) | 27.9K (5%) | 01:14:42, step 77, DONE | 4/4, progress 060.txt |

Each client recorded its only `CHECKPOINT` after file 60. The App reported `Compacted since the last response`, first showing 27.6K and then 30.2K after completion. The pre-compaction values came from UI samples. The host selected the trigger.

A separate question in the same session stopped further reading and required an answer from existing context. Neither the question nor prior visible replies contained the three random values. Each client returned the three `KEEP` values, the last filename and `END_060`. The transcript showed one model response and 0 tool calls after that input. The test compared each answer against the external key and files.

The first App request was interrupted and succeeded on retry in the original session. The IDE initially tried old port 18765. Reopening the sample directory without the inherited override loaded subscription models. These results cover native desktop compaction and recovery.

### Manual desktop compaction and older archives

Both clients opened a blank conversation, resumed the earlier session, switched temporarily from Carbon High to Hydrogen Medium and read two new files in one turn. The App made `read_file` calls at steps 10 and 11. The IDE used 15 and 16. Neither pair had an intervening `PreInvocation`. Both showed `compacted since the last response`. The follow-up omitted the answers and prohibited tools. Hook logs confirmed no new tool calls.

| Client | Earlier marker | Left file | Right file | Correct after compaction |
| --- | --- | --- | --- | --- |
| App | `App-bb7aa778b4042c` | `App-left-319839449d` | `App-right-82692884ba` | 3/3 |
| IDE | `IDE-99557d19e8c3d8` | `IDE-left-07511fe95f` | `IDE-right-8124c29518` | 3/3 |

Before the first manual compaction both clients showed about 6% usage. The IDE showed about 30.7K / 512K.

Later, both project hooks used `3eaa394c`. Each `read_file` result included the correct marker at line 69. Neither produced a new ingress pointer. The hard read threshold was 12,000 estimated tokens. The earlier 46,317 ASCII characters now measured about 11,588. Neither client offered `grep_search` in its tool list. Each then used a real `mcp_lc-probe_spine_context` call in the original session and recovered line 138 from the prior store. The hook recorded 155 and 154 bytes respectively. The IDE restarted project MCP while the App retained its original MCP build. This exercised the new hook with historical archives.

### Lifecycle, Thunder path and persistence

- **Tool lifecycle.** Cases covered out-of-order and split results, pending groups, late cross-turn receipts, cancellation and background tasks. `collectJobs` identified visible receipts. Bridge detected multiple tools in complete SSE and JSON responses. MCP rejected observed parallel folds and otherwise checked exclusivity on subsequent requests. Explicit host identity or MCP `_meta` covered cross-process sealing of an outer call, overlapping folds, zero writes on cancellation and history retention on errors. Live AGY evidence remains unavailable for `job/registered`, `job/settled` and nested `run_code`. [Lifecycle](../tests/lifecycle-acceptance.test.mjs) · [Nested and concurrent tools](../tests/nested-lifecycle.test.mjs)
- **Thunder path.** Cases covered the 90% prefix boundary, 27B at 80,000 and 80,001 tokens and character splitting. The DSH fixture with mock transport selected reduced input on the first request and full history for a stable prefix, rejected empty summaries and confirmed local cuts required no model summary. Host tests covered default and custom templates, attachments, quoted instructions and task choice. Native pressure cases covered automatic registration, below-threshold skips, pressure triggers, restored snapshots, empty summaries, cancellation and overflow retries. [Thunder path tests](../tests/thunder-acceptance.test.mjs) · [Host adapter](../tests/thunder-host.test.mjs) · [Upstream pressure tests](../tests/native-pressure-acceptance.test.mjs)
- **Persistence.** Test children were killed while waiting for a write lock before commit and after commit before close. Reopening preserved committed text, cuts, folds and session state with no partial batch. Across 80 rounds, 160 archives and 8 reopens, logical usage peaked at 599,933 bytes against a 600,000-byte budget. All 24 unprotected old archives were evicted and all 10 protected records remained readable. Power loss and physical disk usage are outside this test. [Persistence](../tests/persistence-acceptance.test.mjs)

### Metering comparisons

The standalone script uses fixed samples by default. With a reference directory, it also compares `estimateMessage`, `TokenMeter.measure` and ingress decisions with `@deepseek-ai/dsh-token-meter` 0.3.0-rc.5 and 0.4.0-alpha.1. These values use DSH accounting. Gemini tokenization and cache billing require provider measurements. [Metering script](../scripts/verify-meter.mjs)

| Case | DSH | Adapter | Check |
| --- | ---: | ---: | --- |
| 700 Chinese characters in one message | 183 | 183 | Block estimate |
| 411,072 characters with Chinese text concentrated at both ends | 102,776 | 102,776 | Full input measured |
| Mixed tool session | 2,425 | 2,425 | Nodes of 75, 334, 1,008 and 1,008 |
| 12 turns of 6,000 ASCII characters each | 18,463 | 18,463 | Below 20,000 |
| 12 turns of 1,100 Chinese characters each | 3,763 | 3,763 | Below 20,000 |
| 150 messages with 40 short text blocks each | 30,600 | 30,600 | Above 20,000 |
| Unchanged replay after reported input of 90,000 | 90,000 | 90,000 | Only input counted before another answer |

All 14 earlier discrepancies passed their original criteria. Command receipts with 6,700 and 7,000 Chinese characters or 7,200 ASCII characters matched upstream decisions. System text, tool schemas, reasoning and the first appended reply shared one accounting method. Header, model or measured-prefix changes and history rollback invalidated the baseline. Small samples fell back to full estimation. Integration cases 14 and 17 increased outputs from 34,000 and 36,000 characters to 38,000 and 41,000 to cross the same pressure threshold. Window, budget and rollback assertions stayed in place. [Metering regression](../tests/token-meter-acceptance.test.mjs)

### Repeat specific tests

```powershell
# Set SPINE_UPSTREAM_REF_DIR to a DSH Live Compact v1.4.1 checkout with dependencies and test/helpers/hybrid.mjs.
npm test
node scripts/verify-meter.mjs
# DSH_TOKEN_METER_REF can point to a DSH reference checkout with node_modules.
node scripts/verify-meter.mjs --reference-meter "$env:DSH_TOKEN_METER_REF"
```

Without `SPINE_UPSTREAM_REF_DIR`, the upstream Thunder path and native compaction under pressure tests report a skip. A nonzero meter exit code indicates a discrepancy even if other tests pass.
