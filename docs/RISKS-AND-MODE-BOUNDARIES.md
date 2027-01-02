# Configuration and recovery · agy-live-compact v1.4.4

[简体中文](./RISKS-AND-MODE-BOUNDARIES.zh-CN.md) · [Installation](../README.md) · [Verification results](BEHAVIOR-ACCEPTANCE.md)

## Where each operation takes effect

The adapter uses [DSH Live Compact v1.4.4](https://github.com/Tranquillitatis-Lab/dsh-live-compact/tree/d746c7832cc1dbfbee30de8cde146fc4d8575c38). The [manifest](../src/upstream/source.json) pins 40 upstream modules. AGY owns the conversation transcript and decides when to request a native summary. Bridge handles outgoing requests sent to its local address.

| Operation | Hook and MCP | When a request passes through Bridge |
| --- | --- | --- |
| Ingress archival | `PostToolUse` checks the result against its conversation and step. After the full text is saved, the hook returns a preview. Missing, ambiguous and truncated results pass through. | A new text result at the request tail can be archived when its tool call matches. |
| Local cuts | Text already in the conversation remains available to AGY. | The adapter verifies each complete range and replaces it with a local card or pointer in the outgoing request. |
| Stage folding | A hook can append a notice to the result. MCP can save the sources and return a directory. `appliedToHost: false` means that the original range still occupies context. | A notice can apply to just this request. Replacement requires an authorized range, a matching standalone tool receipt, complete tool pairs and a matching range digest. |
| Recall | `find` searches eligible text and `read` returns exact lines from an available archive. | The same tool and archive references work on the routed request. |

Set the default mode with `SPINE_MODE` or `cli mode`. Explicit layer settings override the mode. From the installed directory, inspect effective settings with `node --no-warnings ./dist/agy-live-compact.mjs cli mode --json`.

| Mode | L1 · Ingress archival | L2 · Local cuts | L3 · Stage folding |
| --- | --- | --- | --- |
| Three-layer fusion (`fusion`, default) | On | On | On |
| Pure Penro Loop (`penro`) | On | Off | On |
| Classic (`classic`) | Off | On | Off |
| Setting | `ingressOffload` | `localCut` | `stageFold` |
| Environment | `SPINE_INGRESS_OFFLOAD` | `SPINE_LOCAL_CUT` | `SPINE_STAGE_FOLD` |

## Bridge on macOS

Open **Live Compact** in the App sidebar after a global installation and turn on **Bridge**. The plugin creates `~/Library/LaunchAgents/com.agy.live-compact.bridge.plist` for this user. The agent runs the same executable as the MCP server, including the Node mode used by the App's `agy-node` wrapper.

After the local listener passes its health check, `launchctl` publishes `CLOUD_CODE_URL` in the current GUI session. Existing model endpoints take precedence. Quit AGY with **⌘Q**, then reopen it from Finder or the Dock. Relaunch Terminal before starting a CLI session. On subsequent logins, the agent checks the listener before publishing the address again.

From the installed plugin directory, run `./bin/agy-runtime cli bridge status --json`. The login listener reports `owner: "startup"`. The launcher checks `agy-node` on `PATH`, then `~/Library/Application Support/Antigravity/bin/agy-node`, then `node`. Use `./bin/agy-runtime` in place of `node --no-warnings ./dist/agy-live-compact.mjs` in the commands below.

Turning off Bridge removes its login file and clears the matching address. Registered AGY processes can finish using the listener in pass-through mode. Turning it back on during this time can reuse the same port. Disabling the plugin remembers the choice for that installation. Uninstalling removes the registration, with a cleanup check at the next login for offline removal.

## Bridge on Windows

For a global installation, open **Live Compact** in the App sidebar. The **Bridge** switch starts off. Turning it on registers a standard-privilege logon task for the current user. After the listener passes its readiness check, the plugin sets the user's `CLOUD_CODE_URL` to the loopback endpoint. Other processes that read this variable can inherit the address. Existing user or machine endpoints take precedence and keep the switch off.

Fully quit AGY after first enabling Bridge. A background instance can reuse its original language service and endpoint even when a new window appears. Windows can start the logon task and other applications concurrently.

| Action in AGY | Effect |
| --- | --- |
| Disable and re-enable under **Plugins → Installed** | The installation remembers the switch. An already routed session can resume on the same connection. AGY started while disabled picks up the restored endpoint on its next full launch. |
| Turn Bridge off | The switch stays off across subsequent disable and enable operations. |
| Remove and reinstall | The new installation starts with Bridge off. The archives stay on disk. |

Each stop path removes the logon task and clears the endpoint only if it still matches the value written by the plugin. Registered language services can continue in pass-through mode until the last one exits. If the task process was already stopped during removal, its next invocation checks the installation and clears obsolete settings.

## Bridge on Linux

Open **Live Compact** in the App sidebar after a global installation. Turn on **Bridge**, sign out of the desktop and sign back in. Open AGY from the new session. Bridge listens on a loopback port and publishes `CLOUD_CODE_URL` after the listener passes its health check.

With a systemd user manager, the plugin installs `systemd/user/agy-live-compact-bridge.service` and `environment.d/80-agy-live-compact-bridge.conf` under `$XDG_CONFIG_HOME` (default `~/.config`). The service reports readiness after binding. Applications launched by the user manager inherit the endpoint.

Without that manager, the plugin registers `autostart/agy-live-compact-bridge.desktop` and adds a marked endpoint block to `~/.profile`. This path requires an XDG session that reads the login profile. A shell or launcher that does not inherit `CLOUD_CODE_URL` can still use the process-local launch commands below.

Disabling removes the owned registration and remembers the switch. Re-enabling the same installation restores it when AGY starts the plugin. Uninstalling clears the registration, including after an offline removal on the next login. Existing sessions can retain their original environment until sign-out.

## Listener lifecycle

macOS, Windows and Linux can keep Bridge available across AGY restarts within the same login session. Workspace installations and other platforms use an MCP-hosted worker.

When several hosts request the same port, the operating system decides which one binds it. The others wait and retry. Closing the MCP input releases the resources owned by that process. A closed desktop window can leave a background process running.

The host restarts a crashed or unresponsive worker with backoff. Its heartbeat runs independently of upstream responses. Recovery can interrupt a stream. Each worker starts a fresh set of traffic counters.

The host checks the installed bundle's hash, including updates that keep the version number. It retains the port, lets active requests finish and verifies a candidate on a private channel. New connections move to the candidate only after it passes. If validation fails the old worker keeps serving while the host retries. A crash within 10 seconds of takeover can restore the previous build from memory. Exiting the host releases that copy.

For the first upgrade of an older Windows logon instance, the updated MCP server starts a trial worker, verifies the task, instance, process and supervisor, then waits for idle before rebinding the port. This first handoff has a short interruption. Later updates switch workers inside the running host. Check `liveUpgrade` and `updateAvailable` in `cli bridge status --json`.

## Trace one generation

In the target conversation run `/live-compact-doctor` before sending a message and again after the response finishes. A separate terminal can reach a different listener. To inspect raw counters, use the installed plugin directory and the target process environment.

```sh
node --no-warnings ./dist/agy-live-compact.mjs cli bridge status --json
node --no-warnings ./dist/agy-live-compact.mjs cli doctor
```

Compare `bridge.owner`, `port`, `pid` and `instance`. Include `workerStartedAt` when available. Take a new baseline after any change or counter decrease. A missing counter is unknown. A missing worker start time makes a restart harder to detect. Traffic from other sessions can share the same counters.

| Field in `bridge` | What an increase shows |
| --- | --- |
| `receivedRequests` | A business request reached the listener. Health, statistics and internal shutdown calls are excluded. |
| `receivedGenerations` | A generation was recognized, even if it was later rejected or interrupted. |
| `generationRequests` | An upload finished. Each summary retry counts separately. |
| `successfulGenerations` | The upstream returned a complete 2xx response and the client received the completed stream. |
| `shortenedGenerations` | A successful upload used fewer UTF-8 bytes than the normalized original JSON. |

When only arrivals increase, first check `activeRequests`. If the request has finished, check cancellation, routing, proxy selection and connectivity. A single arrival can cause multiple upstream attempts.

`alive` reports listener availability. If uploads rise but successes do not, check for errors or interrupted streams. If successes rise but shortened requests do not, check the active layers, history length, reasoning protection and fold receipts. Use provider usage data to measure tokens and cache reads.

## Session policy

The panel provides pause and resume controls. Advanced settings contain the session policy and the option to disable compression for that session. A saved session awaiting attachment opens in read-only mode. AGY restores counters from the session store. The `l3SinceAttach` field in `/live-compact status` counts main requests, policy evaluations, notices, submissions and committed folds for the current attachment.

Open **Live Compact** in the AGY App and select the intended session. The panel reports usage, peak, context window, cache hit rate, savings and counts for each layer, native compactions, reuse interval in steps (`tau`) and estimated reread probability (`offload_q`). Cache metrics use requests reporting cache reads. Measured input includes ordinary input, cache reads and cache writes.

**Estimated cost savings** starts with the earlier estimate when Bridge takes over an existing session. Older records lack the per-request history needed to reconstruct past reuse. Bridge prices each completed request with usable usage data at that model's rates. It credits new ingress previews at the input rate and repeated previews and shortened history at the cache-read rate. Hook-only sessions retain the single input credit for each new preview.

Bridge charges overlapping suffix rewrites once per batch. The estimate caps the charge at the affected suffix and the reported uncached input, excluding new input when the preceding prompt matches. Without a cache reading, the estimate skips the first use of a rewrite whose cost is unknown. Later reuses still count. A negative balance means estimated rewrite costs exceed savings so far.

Use `/live-compact` on its own line in the current `lastUserInput`, or run the CLI with an exact session ID. The default command is `status`. A blank, placeholder, path-like or unknown ID is rejected.

```text
node --no-warnings ./dist/agy-live-compact.mjs cli session <id> [status|enable|disable|freeze|unfreeze|preset latest|vnext|paper-v1|experimental|inherit] --json
```

`freeze` pauses new ingress archival, local cuts, fold notices and fold submissions. Existing cards and summaries, `read`, `find` and native compaction stay available. Use `unfreeze` to lift the pause. Session changes are rejected while another engine has taken over (`standDown`).

`enable` and `disable` change session enablement independently of `freeze`. A frozen session stays frozen when re-enabled. `preset inherit` clears the local override. Changing any of these controls invalidates unconsumed fold grants and pending receipts. The Bridge switch controls routing across sessions on macOS, Windows and Linux.

With Bridge active, pausing or disabling a session or turning off a layer stops new work for that scope. Previously committed previews, cuts and folds still apply to matching history. Edited spans keep their current contents. Turning off Bridge returns requests to AGY.

| Policy | Cost and active work | Folding and search |
| --- | --- | --- |
| Automatic (`latest`, default, alias `vnext`) | Known standard models start at `lambda` 1. Light models and unlisted cloud models start at 2. `activeWorkHysteresis` defaults to 2 and accepts positive multipliers. | Eligible summary merges can share a net saving. At 20 matches `find` returns the first 20 with `truncated: true` and a hint to narrow the query. |
| Paper baseline (`paper-v1`) | Fixes `lambda` at 1 and the multiplier at 2. | Checks net savings per span. More than 20 matches cause an error. |
| Experimental (`experimental`) | Uses the automatic defaults. | Adds correction and override. Tracks archives by compression interval, decays past misses and lets quiet turns restore the reuse interval. Search truncates at 20. |

Under `latest`, feedback follows the verified source of a nonempty read. Ingress reads match the original tracked result. Other archives count at most once per source per turn across pages and aliases. Directory navigation, failed reads and empty searches add no penalty. `latest` keeps cumulative archive misses. Only `experimental` reduces the weight of older feedback.

Session totals survive archive rotation. The last 1,024 evicted references suppress duplicate counts. A reference outside that history can count again. Totals for older records removed before counters were stored cannot be reconstructed.

### Advanced settings

The panel writes changed, valid fields to the global `settings.json`. Clear a field or reset it to inherit the environment or default value. A session policy takes precedence over `penroPreset`.

| Group | Fields |
| --- | --- |
| Session controls | `engineMode`, `billingMode`, `showStatusPill`, `appendOnlyReasoningGuard`, `firstStepPrefix`, `statelessResponsesRoutes` |
| Ingress and stage folding | `ingressOffload`, `ingressMinTokens`, `stageFold`, `penroUsableWindow`, `penroPreset`, `activeWorkHysteresis`, `foldConservatism` |
| Cut limits and cooldown | `localCut`, `minTokens`, `keepRounds`, `pointerTokens`, `chunkMin`, `chunkMax`, `turnEndMinGain`, `keepRoundTokens`, `bigGate`, `cooldownMs` |
| Compaction and retries | `thresholdRatio`, `headroomTokens`, `retainTokens`, `maxOverflowRetries` |

**Enable deterministic local cuts** controls `localCut`. Use the default to inherit the mode and environment. The language selector supports 30 locales. Save the preview to keep the selected language.

`billingMode` defaults to `auto`. Set `metered` for a pay-per-token service, including one reached through a local relay. Use `local` for local inference or `flat` for a flat-rate plan. These two modes preserve the KV cache while the window has room. New tool results can still be archived. Near the limit, an urgent fold can free space. If folding is unavailable, a safe turn-end cut may run.

`penroUsableWindow` caps the usable budget in tokens. A positive cap must be at least 4,096 and can only lower the host limit. Set it to `0` to use the host limit. Clear it to inherit the environment or default.

Turning off `showStatusPill` hides the indicator and stops its status polling. Commands and compression continue. AGY schedules native compaction for main sessions and subagents. The DSH reference host allows separate presets to inherit the root threshold and override it per preset or model. With sufficient headroom, a ratio of 0.25 on a 200,000-token window gives a 50,000-token trigger in DSH. [Upstream threshold test](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/d746c7832cc1dbfbee30de8cde146fc4d8575c38/test/subagent-threshold.test.mjs)

When another compaction engine takes over, the panel hides the session indicator and checks ownership every eight seconds while visible. The indicator returns when Live Compact regains the session. An explicit `showStatusPill: false` stops these checks.

### Resume after native compaction

The plugin uses the most recent 20 positive input increases, capped at 12,000 tokens each. It warns once per cycle, 12,000 to 24,000 tokens before a default ceiling of 450,000. A smaller policy window or CLI threshold lowers that ceiling.

The model can use `checkpoint` to save a summary, decisions, constraints, files and next steps. After compaction, `PreInvocation` restores the latest progress and up to 12 local references once in the same conversation. Without a saved checkpoint, only the available references return. Freezing pauses warnings and new saves while allowing recovery of earlier progress.

## Archival and recall

The Bridge planner serializes archive writes on its worker. For oversized Hook inputs, the CLI runs the Hook on a separate worker and checks the saved original before publishing the preview. If the write fails or session ownership changes, AGY keeps the original result.

Tools can use `toolOperation` from `agy-live-compact/tool-operation` to declare the outcome of a single call in the host's result metadata. For version 1, read protection requires `operation: "read"`, `mutates: false` and `resultKind: "content"`. The same check applies to each completed nested dispatch. Older tools can still use presentation hints and the upstream reader list.

The adapter checks tool ownership and the complete result before archiving. `penro-ingress.js` evaluates the threshold, preview, diagnostic excerpts and savings. The default floor for a file read is 12,000 estimated tokens. Errors have a dynamic floor of at least 8,000. `ingressMinTokens` can raise the floor. A failed backup leaves the original text intact.

For eligible JSON and NDJSON tables the preview can show rows or changes from a verified previous result. A comparison requires a unique call and a matching predecessor in the same session. Otherwise the preview describes the current result. A read of a verified cut or fold can include matching source lines from its archived tool output.

The AGY marker `[... tool result middle pruned ...]` counts only on a line of its own. With a protected reasoning prefix, `latest` can archive a new, successful search or command at the tail when the full result would reach the compaction threshold and an eligible preview would stay below it. The minimum size and savings checks still apply.

Search with `find`. Pass `refId`, `line` and optional `column` to `read` as `target`, `offset` and `column`. A tool call ID also identifies a result. An ambiguous ID needs its sequence suffix. For longer results, continue with `nextOffset` and `nextColumn`. The default page size is 160 lines.

| Target | Contents |
| --- | --- |
| `ingress:<callId>` | Original tool result |
| `cut:<id>` | Text replaced by a local cut |
| `official:<id>` | Original context for a confirmed native summary in this session or its verified inherited prefix |
| `fold:index` | Visible checkpoints, with each official backup selected from the latest attached footer |
| `fold:<id>:catalog` | Sources for a stage |
| `fold:<id>#L12-L40` | Lines 12 through 40 of an archived stage |

A fork inherits a prefix of events. The adapter compares the shared steps, original messages, archive previews and fork boundary before granting read-only access to a parent's backup. A child can recall a verified pre-fork source. An unverified reference or a later parent result stays outside that grant.

For an inherited official backup, each link in the fork must preserve the completed checkpoint and its source. The adapter checks the summary against the original response receipt and verifies the archived bytes again at read time. A quoted reference alone grants no access.

## Local cuts and cache behavior

For models without a known rate, the controller counts a missing cache reading as zero only when the independently reported input and output account for the total. The input count in a Gemini receipt already includes cache writes. Bridge can still estimate context pressure from partial usage data.

When AGY identifies a direct subagent and its parent turn, a local cut can record the child's status on the card. The adapter matches the original user messages before replaying earlier cuts. A new invocation can reopen the same child in the same turn. [AGY hook events](https://antigravity.google/docs/hooks/)

When a complete batch cannot be priced exactly, the upstream planner uses an upper bound on the possible savings in the remaining eligible history. The rewrite ratio check still applies.

Stage folding gets the first opportunity to summarize completed work. The local cut threshold scales with the usable window and whether stage folding is active. The default `bigGate` follows the usable window. Explicit positive `minTokens` and `bigGate` values take precedence. The planner protects recent turns at low pressure and spaces cuts and folds apart. It checks expected savings and tool pairs before creating a local card or pointer. The prefix before the cut survives, while rewriting a suffix can affect later cache hits.

The DSH estimator counts messages, reasoning, system text and tool schemas. Reported input usage can anchor a matching prefix. A route change, edit or native compaction invalidates the baseline. `engineMode` accepts `auto`, `cloud` or `local`.

Automatic mode checks the upstream address, subscription provider and cache reads and writes. When `turnEndMinGain` and `SPINE_TURN_END_MIN_GAIN` are both unset, cloud routes and proxies with observed cache activity can defer batches whose rewrite exceeds eight times the net saving while the window has headroom. Set 0 to disable the check. A positive value sets a net token floor instead. It defers a batch only when there is headroom, rewriting exceeds savings and net savings fall below the floor.

The append-only reasoning guard (`appendOnlyReasoningGuard`) defaults to `auto`. It suspends local cuts and stage folding for protected signed or encrypted reasoning. Ordinary Gemini text and tool calls can carry a `thoughtSignature` and still qualify for compression. `on` forces protection and `off` disables it. Changes to the guard appear in `spine-decisions.jsonl` under `append-only` with a reason of `forced`, `protected-replay`, `responses` or `inactive`. With `firstStepPrefix` enabled, the adapter can reorder stable instructions at the first step of a new session and verifies that order on replay.

Matching pi-ai v2 replay metadata, signed or redacted thinking and protected Responses routes also activate the guard. `statelessResponsesRoutes` in `settings.json` defaults to `[]`. In automatic mode an exact `provider` and `model` entry can allow a Responses route to rewrite only after session and source verification. Assistant history must contain plain text or tool calls with no opaque state, signatures or continuation IDs. The adapter rechecks each request.

Run `cli stats --review` to inspect committed batches. Set `SPINE_OBSERVE_CUTS=1` in the Bridge process and use `cli economics --json` to compare adjacent usage samples reported by the provider.

## Stage folding

The controller prices the eligible history together, including the cost of rewriting the retained suffix once. A routine notice lists up to four ranges and fits within 800 tokens. Each range pays for its directory and estimated summary. If the oldest set would save too little, the controller can try a later set. Host notices separate ranges while the current user turn continues.

When a submission exceeds a limit, use the returned change count, legal ranges or summary budget to correct it. Follow the remaining retry count. Two rejections in one turn pause folding for that turn. Continue the task until a new notice arrives.

After a fold, ordinary invitations pause for eight steps. Ignored invitations introduce delays of 8, 16 and then 32 steps within a turn. Under urgent pressure, the controller can authorize a direct fold during the post-fold interval if the exchange still releases at least 256 net tokens. A successful standalone search can preserve the original scope for one follow-up without repeating the urgent notice.

The upstream `PenroSessionController` checks eligibility, authorizes ranges, builds directories and manages retries. A current `<live_compact_notice>` lists the allowed blocks. Call `mcp_agy-live-compact_spine_context` alone with `fold` or `replace`. Follow the limit in the notice and submit changes in listed order. Ordinary folds allow up to four changes. Urgent folds and pricing cliffs allow up to eight. Use `start_id` and optional `end_id` for a contiguous range in one block. Keep intervening entries of the same kind. Respect user messages and protected boundaries.

For `A..B`, send `start_id: "A", end_id: "B"`. The combined range also works in `start_id` when `end_id` is empty or absent. A parallel call must be resubmitted alone. If the route reports an out-of-band MCP call, use `read` and `find` there and stop retrying folds.

Reverse MCP routes suppress stage-fold notices from the first recognized tool execution. Ingress archival, local cuts and notices on other model routes continue under their usual rules.

- **Delete a span.** `text: null` archives the original first and leaves `<live_compact_deleted/>` and a `[shadow:fold:<id>]` pointer. The span still needs deletion permission.
- **Merge separated summaries.** In one call, delete the earlier summary and place the combined text in the later span. Leave intervening work intact. Source links follow the surviving directory. Automatic and Experimental can combine savings when every affected span contains summaries only.
- **Correct a fact.** With `experimental`, read the evidence first. Submit one change with `correction: true` for one completed summary. This is the only exception to the notice requirement. Use the same ID for both ends or omit `end_id`. The text must be plain, nonempty, at most 32,000 characters and free of `<penro_directory>` tags. An isolated successful receipt permits an appended correction. The original summary stays intact. Bridge must still bind the receipt and digest before replay.
- **Rewrite in place.** With `experimental`, `override: true` permits one authorized summary to stay the same size or grow. It waives the minimum saving for that change. It still requires a notice and a valid backup. Choose either correction or override. A `pending: true` receipt alone only shows that a change is waiting.

## Native summaries and the Thunder path

AGY supplies the complete context window. The adapter uses the pressure calculation from DSH 0.4.0-rc.1. Output reservation still reduces the message budget used to calculate proportional retention. Set `minSummaryTokens` globally or in a matching `modelPolicies` entry to limit how far the default summary output cap can shrink.

AGY controls the model, schedule and general retries. The DSH settings for a separate summary provider and model belong to its native host. Bridge uses the model selected by AGY. If the original backup exceeds `shadowMaxBytes`, Bridge sends the original request and preserves older archives. Above 82% of the summary window, a verified backup allows the adapter to shorten the input locally. When the original estimate exceeds 64,000 tokens and the upstream explicitly reports context overflow, a request still at its original length can be shortened and retried once.

`maxOverflowRetries` accepts 1 (default) or 0 to disable that retry. The adapter uses `thresholdRatio` (default 0.8) and `headroomTokens` to estimate context pressure. An exact `provider` and `model` match in `modelPolicies` can override either value. Summary input shortening has a fixed 82% threshold. `retainTokens` controls the budget for complete recent turns. AGY manages `forceCurrentModel` and `compactionRetries`.

On protected replay routes, DSH can reduce implicit headroom to 15% of the message budget, with a floor of 16,384 tokens. Bridge uses the same adjusted threshold for new tool results and the summary budget. Explicit headroom and per-model overrides take precedence. A host-supplied output limit takes precedence over the default summary cap. Native compaction counts advance when AGY replaces history. A transcript event and its matching Bridge receipt count once.

DSH Live Compact's [Thunder path](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/d746c7832cc1dbfbee30de8cde146fc4d8575c38/thunder.js) is an experimental model summarization mode, off by default. With `SPINE_THUNDER=1`, Bridge backs up recognized Code Assist checkpoint requests and preserves AGY's summary instructions. It selects one input before making a single summary request.

- `attach` includes the full history when the shared prefix covers at least 90% of the previous text and the model permits it.
- `send-less` includes the task, extracted facts and remaining prose if the previous prefix is missing or the match is below 90%. `SPINE_THUNDER_MODEL` defaults to `flash`. With `27b`, a prefix over 80,000 tokens also selects this path.

The `x-spine-thunder` response header records the decision. An unrecognized request or failed backup passes through intact.

## Network and local storage

A local Node.js process handles routed request bodies and authorization headers. Process-based VPN, firewall or proxy rules must allow outbound connections from Node.js. The archive may contain workspace data. Its default directory is `~/.gemini/compaction-spine`. `SPINE_SHADOW_DIR` overrides it.

SQLite schema 322 keeps version 321 archives. Each new cut records a digest of the full range. Older entries without a digest can be read, but the adapter skips them on replay. The search index supports stemming and substring matches. Uninstalling the plugin leaves the default archive in place.

In `settings.json`, `upstreamProxy` takes precedence over `SPINE_UPSTREAM_PROXY`. Files are reread for later requests. Environment variables come from process startup. `bridge.proxyRoute` shows the last selected route. A proxy change sends new requests through a new connection pool while existing streams drain.

| Route | Behavior |
| --- | --- |
| `auto` | Checks `HTTPS_PROXY` or `HTTP_PROXY` for the target scheme, then `ALL_PROXY`. Lowercase names work. On macOS and Windows, Bridge then checks manual system proxy settings, refreshed every two seconds by default. |
| `direct` | Node.js connects directly. System DNS, NRPT, VPN, TUN and transparent routing still apply. A DNS-based Gemini Tunnel needs local resolution. |
| `ide` | Reads `http.proxy` and `http.noProxy` from recognized IDE profiles. Conflicting values prevent selection. |
| HTTP or HTTPS | HTTPS destinations use CONNECT. HTTP destinations use forward proxying. Basic authentication is supported. Node.js must trust both proxy and upstream certificates. |
| `socks5://` and `socks5h://` | The former resolves locally and sends an IP. The latter sends the hostname for remote resolution. Both allow anonymous or username/password access. Resolution affects domain routing and Fake-IP. |
| `noProxy` and `NO_PROXY` | Match hosts, domains, ports, wildcards and literal IPs in CIDR ranges. Loopback upstreams stay local. The adapter rejects routes that point back to Bridge. |

macOS uses the active HTTP or HTTPS proxy from `scutil --proxy`, then SOCKS5 with remote DNS if the corresponding web proxy is off. The system exception list and simple-hostname exclusion apply. A LaunchAgent inherits the GUI login environment. To use a proxy set only in your shell, set `upstreamProxy` in `settings.json`.

Clash, Mihomo, v2rayN and sing-box can supply HTTP or SOCKS5 endpoints. PAC and automatic discovery require an explicit proxy selection. Bridge supports Basic proxy authentication and anonymous or password-based SOCKS5.

Reverse proxy URLs may include a path prefix. Use HTTP or HTTPS and omit credentials, query parameters and fragments. Invalid proxy or upstream settings stop forwarding. Unparseable request bodies pass through intact.

On a fresh direct connection to the default subscription upstream, Bridge completes TLS before sending HTTP data. Selected DNS or connection failures, a reset or a handshake still pending after four seconds allow one attempt at the official fallback domain, provided no headers or body have been sent. Proxy routes, custom reverse proxies, reused connections, certificate failures, cancellations, HTTP 429 responses and failures after upload do not trigger that retry.

## Recover an older installation

If an earlier persistent installation left a route or startup entry, use its original archive directory and run the following command outside the managed process. Check the result, quit existing terminals and AGY processes, then reopen them normally. Daily management goes through AGY's plugin controls.

```sh
node --no-warnings ./dist/agy-live-compact.mjs cli teardown
```

## Process-local routing for comparison

From the installed plugin directory, start a fresh process with one of these commands. Pass client arguments after `--`. Exit background instances first. A running desktop instance can take over a new window and keep its earlier endpoint.

```sh
node --no-warnings ./dist/agy-live-compact.mjs launch cli --
node --no-warnings ./dist/agy-live-compact.mjs launch app --
node --no-warnings ./dist/agy-live-compact.mjs launch ide --
```

The launcher waits for a temporary loopback listener, then passes the endpoint to the new process. Inherited proxies stay active with the local endpoint added to the bypass list. The CLI comparison uses `--no-server`. `CLOUD_CODE_URL` and `GOOGLE_GEMINI_BASE_URL` are handled separately. A conflicting custom upstream blocks startup.

In the v1.2.4 comparison, requests from all three clients were shorter under this temporary routing. A connected MCP process can take over the port if the launcher dies. After disabling or removing the plugin, exit the experimental client to discard its temporary endpoint. The [test record](BEHAVIOR-ACCEPTANCE.md) separates these results from ordinary launches.
