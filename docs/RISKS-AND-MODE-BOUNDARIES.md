# Configuration and recovery · agy-live-compact v1.2.4

[Chinese edition](./RISKS-AND-MODE-BOUNDARIES.zh-CN.md) · [Installation](../README.md) · [Verification results](BEHAVIOR-ACCEPTANCE.md)

## Where each operation takes effect

The adapter uses [DSH Live Compact v1.2.4](https://github.com/Tranquillitatis-Lab/dsh-live-compact/tree/4800a97b1953385061340ee2454c27614f13f5e6). The [manifest](../src/upstream/source.json) pins 18 upstream modules. AGY owns the conversation transcript and decides when to request a native summary. Bridge handles outgoing requests sent to its local address.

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

## Windows routing

Run these commands from the installed plugin directory. `cli setup` sets `CLOUD_CODE_URL=http://127.0.0.1:18765`, the IDE's `jetski.cloudCodeUrl` and a startup entry. Reopen terminals and the IDE. The desktop client can use `~/.gemini/compaction-spine/launch-antigravity-desktop.cmd`.

```powershell
node --no-warnings ./dist/agy-live-compact.mjs cli mode fusion
node --no-warnings ./dist/agy-live-compact.mjs cli setup
node --no-warnings ./dist/agy-live-compact.mjs cli doctor
```

When the endpoint is set but the listener is down, model listing and conversation requests can fail. Use `cli bridge start` to restart it. To return to direct routing, run the commands below and fully exit and reopen each client. Set `autoStartBridge` to `false` in `settings.json` to suppress automatic startup by the hook.

```powershell
node --no-warnings ./dist/agy-live-compact.mjs cli teardown
node --no-warnings ./dist/agy-live-compact.mjs cli mode penro
node --no-warnings ./dist/agy-live-compact.mjs cli doctor
```

## Archival and recall

The adapter checks tool ownership and the complete result before archiving. `penro-ingress.js` evaluates the threshold, preview, diagnostic excerpts and savings. The default floor for a file read is 12,000 estimated tokens. Errors have a dynamic floor of at least 8,000. `ingressMinTokens` can raise the floor. A failed backup leaves the original text intact.

Search with `find`. Pass `refId`, `line` and optional `column` to `read` as `target`, `offset` and `column`. A tool call ID also identifies a result. An ambiguous ID needs its sequence suffix. For longer results, continue with `nextOffset` and `nextColumn`. The default page size is 160 lines.

| Target | Contents |
| --- | --- |
| `ingress:<callId>` | Original tool result |
| `cut:<id>` | Text replaced by a local cut |
| `fold:index` | Checkpoints visible to the session |
| `fold:<id>:catalog` | Sources for a stage |
| `fold:<id>#L12-L40` | Lines 12 through 40 of an archived stage |

A fork inherits a prefix of events. The adapter compares the shared steps, original messages, archive previews and fork boundary before granting read-only access to a parent's backup. A child can recall a verified pre-fork source. An unverified reference or a later parent result stays outside that grant.

## Local cuts and cache behavior

The upstream planner uses `selectNewestChunk` and `midTurnSkipReason`. The default thresholds are 48,000 tokens during a turn and 20,000 at turn end. Each candidate must also pass the savings, retained-window and tool-group checks. `plan.js` builds the card locally. A large result can shrink to a pointer. The prefix before a cut survives, while rewriting a suffix can affect later cache hits.

The DSH estimator counts messages, reasoning, system text and tool schemas. Reported input usage can anchor a matching prefix. A route change, edit or native compaction invalidates the baseline. `engineMode` accepts `auto`, `cloud` or `local`.

Automatic mode uses the upstream address and observed cache activity on local proxies. `turnEndMinGain` defaults to 0. A positive value defers a turn-end batch when the window has headroom, the rewrite exceeds the savings and the net reduction falls below that value.

The append-only reasoning guard (`appendOnlyReasoningGuard`) defaults to `auto`. It suspends local cuts and stage folding for protected signed or encrypted reasoning. A signature on a standalone tool call is evaluated separately. `on` forces protection and `off` disables it. With `firstStepPrefix` enabled, the adapter can reorder stable instructions at the first step of a new session and verifies that order on replay.

Run `cli stats --review` to inspect committed batches. Set `SPINE_OBSERVE_CUTS=1` in the Bridge process and use `cli economics --json` to compare adjacent usage samples reported by the provider.

## Stage folding

The upstream `PenroSessionController` checks eligibility, authorizes ranges, builds directories and manages retries. A current `<live_compact_notice>` lists the allowed blocks. Call `mcp_agy-live-compact_spine_context` alone with `fold` or `replace`. Supply 1–8 changes in listed order. Use `start_id` and optional `end_id` for a contiguous range in one block. Keep intervening entries of the same kind. Respect user messages and protected boundaries.

## Native summaries and the Thunder path

AGY controls the model, schedule and general retries. On the default summary path, the adapter backs up the original history. Above 82% of the summary window it extracts facts and clues from both ends to shorten the input locally. When the original estimate exceeds 64,000 tokens and the upstream explicitly reports context overflow, a request still at its original length can be shortened and retried once.

DSH Live Compact's [Thunder path](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/4800a97b1953385061340ee2454c27614f13f5e6/thunder.js) is an experimental model summarization mode, off by default. With `SPINE_THUNDER=1`, Bridge backs up recognized Code Assist checkpoint requests and preserves AGY's summary instructions. It selects one input before making a single summary request.

- `attach` includes the full history when the shared prefix covers at least 90% of the previous text and the model permits it.
- `send-less` includes the task, extracted facts and remaining prose if the previous prefix is missing or the match is below 90%. `SPINE_THUNDER_MODEL` defaults to `flash`. With `27b`, a prefix over 80,000 tokens also selects this path.

The `x-spine-thunder` response header records the decision. An unrecognized request or failed backup passes through intact.

## Network and local storage

A local Node.js process handles routed request bodies and authorization headers. Process-based VPN, firewall or proxy rules must allow outbound connections from Node.js. The archive may contain workspace data. Its default directory is `~/.gemini/compaction-spine`. `SPINE_SHADOW_DIR` overrides it.

SQLite schema 322 keeps version 321 archives. Each new cut records a digest of the full range. Older entries without a digest can be read, but the adapter skips them on replay. The search index supports stemming and substring matches. Uninstalling the plugin leaves the default archive in place.

This revision uses the Node.js HTTPS client. The desktop client can follow different proxy settings. The default subscription upstream is `daily-cloudcode-pa.googleapis.com`, with `cloudcode-pa.googleapis.com` as a fallback. If the network blocks that route, restore the original endpoint with `cli teardown`.
