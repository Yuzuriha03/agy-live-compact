// Direct adaptation of upstream `penro-host.js`, `penro-fold.js`, and `penro-vault.js`
// exposed as Antigravity MCP tool `mcp_agy-live-compact_spine_context`.
import crypto from "node:crypto";
import { loadSettings } from "../config/settings.js";
import {
  hydratePenroRuntime,
  recordArchiveRejection,
  recordRecallFeedback,
  serializePenroRuntime,
} from "../economics/penro-estimators.js";
import {
  buildHookOnlyPenroFoldArtifact,
  MAX_FOLD_CHANGES,
  type FoldSectionInput,
} from "../economics/penro-fold.js";
import { ENGINE_VERSION, openSpineStore, type ISpineStore } from "../storage/shadow-db.js";
import type { LiveCompactSettings, SerializedSurfaceGroup } from "../types.js";
import { parseArchiveTargetSpec } from "../host/read.js";
import { executeFold, findGroups } from "../host/penro-session.js";
import { readArchive, runWithFoldVaultScope } from "../host/fold-vault.js";
import { resolveMcpBinding } from "../host/mcp-binding.js";
import { effectiveSessionSettings } from "../host/session-controls.js";
import { checkpointTool } from "../host/checkpoint.js";
import { inheritedMatches } from "../host/fork-search.js";
import {
  contextFromMcpMeta,
  FOLD_BRIDGE_ERROR,
  FOLD_SOLO_ERROR,
  hasToolExecutionConflict,
  isToolCallSealed,
  observeMcpBridge,
  throwIfExecutionAborted,
  type ToolExecutionContext,
} from "../host/tool-lifecycle.js";
import { validId } from "../upstream/penro-ids.js";
import { paused } from "../upstream/penro-controls.js";
import { BridgeApp } from "./bridge-app.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Schema aligned with upstream v1.3 `penro-host.js` (`action: "read" | "find" | "fold" | "replace"`,
 * `target`, `offset`, `limit`, `query`, `column`, `queries`,
 * `changes: [{ start_id, end_id?, text: string | null, correction?, override? }]`),
 * plus a session progress checkpoint and backward-compatible aliases.
 */
const MCP_TOOLS = [
  {
    name: "context",
    description:
      `Read exact lines from Live Compact Shadow archives (action='read', target='ingress:<id>'|'cut:<id>'|'fold:<id>'|'fold:<id>#L1-L80'|'fold:<id>:catalog'|'<toolCallId>', optional offset/limit/query/column), search completed context groups and archives (action='find', queries=[...], 1–8 literal queries), or fold completed multi-stage history ranges (action='fold'|'replace', changes=[{start_id, end_id?, text}], 1–${MAX_FOLD_CHANGES} changes) ONLY when a <live_compact_notice> is present. Call alone. Use text:null to archive and delete a span. To merge non-adjacent summaries, delete the earlier summary and supply reconciled text for the later span in the same call. Only a single experimental append-only factual correction (correction:true) may proceed without a notice. With action='checkpoint', pass summary to save progress before native compaction, or omit it to read the latest saved progress.`,
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["read", "find", "fold", "replace", "checkpoint"],
        },
        target: {
          type: "string",
          description:
            "[action='read'] Use 'fold:index' for visible checkpoints, 'ingress:<id>', 'cut:<id>', 'fold:<id>#L10-L50', 'fold:<id>:catalog', or '<toolCallId>#S<sequence>' for repeated IDs.",
        },
        ref: {
          type: "string",
          description: "Backward-compatible alias for 'target'.",
        },
        offset: {
          type: "integer",
          description: "[action='read'] 1-indexed start line (default: 1 or #L<first>).",
        },
        limit: {
          type: "integer",
          description: "[action='read'] Max lines to return (default: 160, max: 500, capped at <= 3900 tokens).",
        },
        query: {
          type: "string",
          description: "[action='read'] Literal substring filter within target (max 512 chars).",
        },
        column: {
          type: "integer",
          description: "[action='read'] 0-indexed character column offset for long-line continuation.",
        },
        queries: {
          type: "array",
          items: { type: "string" },
          description: "[action='find'] 1–8 literal search strings (each <= 512 chars).",
        },
        toolCallId: {
          type: "string",
          description: "[action='find' | 'read'] Optional toolCallId lookup.",
        },
        changes: {
          type: "array",
          minItems: 1,
          maxItems: MAX_FOLD_CHANGES,
          description:
            "[action='fold' | 'replace'] 1–8 listed range changes referencing r* (work) or x* (summary) group IDs from <live_compact_notice>.",
          items: {
            type: "object",
            required: ["start_id", "text"],
            properties: {
              start_id: {
                type: "string",
                description: 'First group ID. For notice A..B pass {"start_id":"A","end_id":"B"}. For a single ID omit end_id.',
              },
              end_id: {
                type: "string",
                description: 'Last group ID, inclusive. For A..B pass {"start_id":"A","end_id":"B"}. Omit end_id for a single entry.',
              },
              text: {
                anyOf: [{ type: "string", minLength: 1 }, { type: "null" }],
                description: "Replacement summary text, or null to archive and delete the span (replace with a minimal tombstone).",
              },
              correction: {
                type: "boolean",
                description: "Experimental only. Append a factual correction to one summary at the tail.",
              },
              override: {
                type: "boolean",
                description: "Experimental only. Allow a non-shrinking in-place rewrite of a summary.",
              },
            },
          },
        },
        stageTitle: {
          type: "string",
          description: "[Hook-only mode when Bridge is inactive] Stage title.",
        },
        summary: {
          type: "string",
          description: "Progress summary for checkpoint (12000 bytes total) or Hook-only fold summary.",
        },
        decisions: { type: "array", items: { type: "string" }, description: "Checkpoint decisions." },
        constraints: { type: "array", items: { type: "string" }, description: "Checkpoint constraints." },
        files: { type: "array", items: { type: "string" }, description: "Checkpoint file references." },
        next: { type: "array", items: { type: "string" }, description: "Remaining checkpoint tasks." },
        archives: { type: "array", items: { type: "string" }, maxItems: 12, description: "Archive targets in this session." },
        sections: {
          type: "array",
          description: "[Hook-only mode when Bridge is inactive] Structured sub-sections.",
          items: {
            type: "object",
            required: ["title", "summary"],
            properties: {
              title: { type: "string" },
              summary: { type: "string" },
              rawNotes: { type: "string" },
            },
          },
        },
        conversationId: {
          type: "string",
          description: "Optional session ID scope (defaults to active session).",
        },
      },
    },
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function usableHostConversationId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  if (!id || id === "__doctor__" || !validId(id)) return undefined;
  return id;
}

// Transport identity never comes from model-authored arguments. Invalid or
// unbound host metadata fails closed instead of guessing the latest session.
function resolveTransportConversationId(
  store: ISpineStore,
  shadowDir: string,
  args: Record<string, unknown>,
  meta: unknown,
): { conversationId: string; hostBound: boolean } | { error: string } {
  const unavailable = { error: "Unknown or unavailable session archive" } as const;
  if (meta !== undefined && meta !== null && !isRecord(meta)) return unavailable;
  const metaRecord = isRecord(meta) ? meta : {};
  const scoped = isRecord(metaRecord["agy-live-compact"]) ? metaRecord["agy-live-compact"] : undefined;

  const rawMetaConv = metaRecord.conversationId !== undefined
    ? metaRecord.conversationId
    : scoped?.conversationId;
  if (rawMetaConv !== undefined) {
    const hostConv = usableHostConversationId(rawMetaConv);
    if (!hostConv) return unavailable;
    const canonical = store.resolveCanonicalSessionId(hostConv);
    let hostBound = false;
    // Host identity wins, but still consume a matching PreToolUse one-time
    // binding so a post-hook or another MCP client cannot replay it.
    try {
      const matched = resolveMcpBinding(shadowDir, args, metaRecord);
      hostBound = !!matched && store.resolveCanonicalSessionId(matched) === canonical;
    } catch {
      // Host transport identity is already authoritative.
    }
    return validId(canonical) && canonical !== "__doctor__" ? { conversationId: canonical, hostBound } : unavailable;
  }

  let bound: string | undefined;
  try {
    bound = resolveMcpBinding(shadowDir, args, metaRecord);
  } catch {
    return unavailable;
  }
  if (!bound) return unavailable;
  const canonical = store.resolveCanonicalSessionId(bound);
  return validId(canonical) && canonical !== "__doctor__" ? { conversationId: canonical, hostBound: true } : unavailable;
}

// Tracks overlapping in-flight folds per store and conversation. A fold must be
// alone: if a second fold overlaps before commit, both refuse to write.
const activeFoldFlights = new WeakMap<ISpineStore, Map<string, { concurrent: boolean }>>();

export async function executeUpstreamContextTool(
  actionRaw: string,
  args: Record<string, unknown>,
  store: ISpineStore,
  settings: LiveCompactSettings = loadSettings(),
  exec?: ToolExecutionContext,
  mcpMeta?: unknown,
): Promise<{ isError?: boolean; text: string }> {
  const action = actionRaw.trim().toLowerCase();
  const checkpoint = action === "checkpoint" || (action === "read" && typeof args.target === "string" &&
    /^checkpoint:[a-f0-9]{32}$/.test(args.target));
  if (settings.standDown) return { isError: true, text: "No active Live Compact session" };
  let activeConv: string;
  if (mcpMeta !== undefined) {
    const resolved = resolveTransportConversationId(store, settings.shadowDir, args, mcpMeta);
    if ("error" in resolved) return { isError: true, text: resolved.error };
    activeConv = resolved.conversationId;
    if (exec && resolved.hostBound) exec = { ...exec, hostBound: true };
  } else {
    const explicitConv =
      typeof args.conversationId === "string" && args.conversationId.trim()
        ? store.resolveCanonicalSessionId(args.conversationId.trim())
        : undefined;
    if (checkpoint && !explicitConv) return { isError: true, text: "Checkpoint requires a session" };
    activeConv = explicitConv ?? store.resolveCanonicalSessionId(undefined);
  }

  if (!validId(activeConv) || activeConv === "__doctor__") {
    return { isError: true, text: "Unknown or unavailable session archive" };
  }

  // Apply per-session freeze/preset overrides only after canonical session binding.
  const sessionSettings = effectiveSessionSettings(settings, activeConv);
  const sess = store.getSessionState(activeConv, sessionSettings.mode);
  const penro = hydratePenroRuntime(
    sessionSettings,
    undefined,
    sessionSettings.contextWindow,
    undefined,
    sess.penroStateJson
  );

  if (checkpoint) {
    try {
      throwIfExecutionAborted(exec);
      if (isToolCallSealed(penro, exec) || hasToolExecutionConflict(exec)) {
        return { isError: true, text: FOLD_SOLO_ERROR };
      }
      const input = action === "read" ? { target: args.target } : args;
      const result = checkpointTool(store, activeConv, input, sessionSettings);
      return { text: JSON.stringify(result) };
    } catch (error) {
      return { isError: true, text: error instanceof Error ? error.message : "Checkpoint unavailable" };
    }
  }

  // An out-of-band lookup can still read archives. Persist the incompatible
  // route even when the lookup misses or the next event runs in another host.
  function rememberBridgeRoute() {
    if (!observeMcpBridge(penro, exec, action)) return;
    sess.penroStateJson = serializePenroRuntime(penro);
    store.upsertSessionState(sess);
  }

  // ==================== ACTION: READ (`penro-vault.js` `readArchive`) ====================
  if (action === "read") {
    const target = args.target ?? args.ref ?? args.toolCallId;
    if (typeof target !== "string" || !target.trim()) {
      return { isError: true, text: "Unknown or unavailable session archive" };
    }

    try {
      throwIfExecutionAborted(exec);
      if (isToolCallSealed(penro, exec) || hasToolExecutionConflict(exec)) {
        return { isError: true, text: FOLD_SOLO_ERROR };
      }
      rememberBridgeRoute();
      const spec = parseArchiveTargetSpec(target);
      // Let the native reader reject malformed limits and offsets instead of
      // silently converting them to a request for the first page.
      // Forward only read arguments; never pass unrelated fields to the reader.
      const readArgs: { target: string; [key: string]: unknown } = { target: spec.normalized };
      for (const key of ["offset", "limit", "query", "column"] as const) {
        if (args[key] !== undefined) readArgs[key] = args[key];
      }
      let source: string | undefined;
      const { value: page } = runWithFoldVaultScope({ store, conversationId: activeConv }, () =>
        readArchive({ id: activeConv }, readArgs, undefined, undefined, key => { source = key; })
      );

      if (spec.key !== "fold:index") recordRecallFeedback(penro, spec.normalized, source);
      const refreshedSess = store.getSessionState(activeConv, sessionSettings.mode);
      refreshedSess.recallCount++;
      refreshedSess.penroStateJson = serializePenroRuntime(penro);
      store.upsertSessionState(refreshedSess);

      return { text: JSON.stringify(page) };
    } catch (err) {
      return {
        isError: true,
        text: err instanceof Error ? err.message : "Unknown or unavailable session archive",
      };
    }
  }

  // ==================== ACTION: FIND (`penro-fold.js` lines 441–464 + Shadow FTS5) ====================
  if (action === "find") {
    const rawQueries = Array.isArray(args.queries)
      ? args.queries
      : typeof args.query === "string"
        ? [args.query]
        : typeof args.toolCallId === "string"
          ? [args.toolCallId]
          : null;

    if (
      !Array.isArray(rawQueries) ||
      rawQueries.length === 0 ||
      rawQueries.length > 8 ||
      rawQueries.some((q) => typeof q !== "string" || !q.trim() || q.length > 512)
    ) {
      return { isError: true, text: "Expected 1–8 literal queries" };
    }

    const stringQueries = rawQueries as string[];
    let groups: SerializedSurfaceGroup[] = [];
    if (sess.surfaceGroupsJson) {
      try {
        groups = JSON.parse(sess.surfaceGroupsJson) as SerializedSurfaceGroup[];
      } catch {
        groups = [];
      }
    }

    if (exec?.aborted || exec?.signal?.aborted) {
      return { isError: true, text: "This operation was aborted" };
    }
    if (isToolCallSealed(penro, exec) || hasToolExecutionConflict(exec)) {
      return { isError: true, text: FOLD_SOLO_ERROR };
    }
    let found: Awaited<ReturnType<typeof findGroups>>;
    try {
      rememberBridgeRoute();
      found = await findGroups(penro, groups, sessionSettings, activeConv, stringQueries, exec);
    } catch (err) {
      if (exec?.aborted || exec?.signal?.aborted || (err as { name?: string })?.name === "AbortError") {
        return { isError: true, text: "This operation was aborted" };
      }
      return { isError: true, text: err instanceof Error ? err.message : "Search failed" };
    }
    if (exec?.aborted || exec?.signal?.aborted) {
      return { isError: true, text: "This operation was aborted" };
    }
    if (penro.grant?.retryStepFp) {
      // Only write retry bookkeeping onto unchanged state so a concurrent fold
      // commit (grant consumption or sealed outer IDs) is never overwritten.
      const fresh = store.getSessionState(activeConv, sessionSettings.mode);
      if (fresh.penroStateJson === sess.penroStateJson) {
        store.upsertSessionState({ ...fresh, penroStateJson: serializePenroRuntime(penro) });
      }
    }
    const priorityId = typeof args.toolCallId === "string" && args.toolCallId.trim() ? args.toolCallId.trim() : undefined;
    const localMatches = store.findMatches(stringQueries, activeConv, 20, priorityId);
    const archiveMatches = inheritedMatches(store, activeConv, stringQueries, localMatches, 20);

    return {
      text: JSON.stringify({
        matches: found.matches,
        ...(found.truncated ? { truncated: true, ...(found.hint ? { hint: found.hint } : {}) } : {}),
        ...(archiveMatches.length > 0 ? { archiveMatches } : {}),
      }),
    };
  }

  // ==================== ACTION: FOLD / REPLACE (`penro-fold.js` lines 465–695) ====================
  if (action === "fold" || action === "replace") {
    if (sessionSettings.enabled === false) {
      return { isError: true, text: "Live Compact is disabled for this session" };
    }
    if (sessionSettings.frozen) {
      return { isError: true, text: "Live Compact is frozen for this session" };
    }
    if (penro.appendOnly || settings.appendOnlyReasoningGuard === "on") {
      return { isError: true, text: "Append-only reasoning guard" };
    }
    if (!sessionSettings.stageFold) {
      return { isError: true, text: "Unsupported action" };
    }

    let groups: SerializedSurfaceGroup[] = [];
    if (sess.surfaceGroupsJson) {
      try {
        groups = JSON.parse(sess.surfaceGroupsJson) as SerializedSurfaceGroup[];
      } catch {
        groups = [];
      }
    }

    // Primary upstream `changes: [{ start_id, end_id?, text }]` path
    const legacy = args.changes === undefined && !groups.length && sess.gatewayActiveUntil <= Date.now() &&
      (typeof args.summary === "string" || Array.isArray(args.sections) || typeof args.stageTitle === "string");
    if (!legacy) {
      let flights = activeFoldFlights.get(store);
      if (!flights) {
        flights = new Map();
        activeFoldFlights.set(store, flights);
      }
      const running = flights.get(activeConv);
      if (running) {
        running.concurrent = true;
        return { isError: true, text: FOLD_SOLO_ERROR };
      }
      const flight = { concurrent: false };
      flights.set(activeConv, flight);
      try {
        const expected = sess.penroStateJson;
        const bridge = sess.gatewayActiveUntil > Date.now();
        // The native controller mutates estimates as it completes a fold. Keep
        // them local until the archives, grant and pending replacement commit.
        const next = hydratePenroRuntime(sessionSettings, undefined, sessionSettings.contextWindow, undefined, expected);
        let validated = false;
        try {
          const { plans, staged, correction } = await executeFold(
            action, args.changes, next, groups, sessionSettings, activeConv, store, exec
          );
          validated = true;
          if (flight.concurrent) throw Error(FOLD_SOLO_ERROR);
          next.grant = null;
          next.lastOutputTokens = undefined;
          const receiptCallId = exec?.callId?.trim();
          const planRows = (correction ? [correction] : plans).map(plan => ({ ...plan, receiptCallId }));
          const foldId = correction?.compactionId ?? plans[0]?.compactionId;
          // Queue host-surface edits only when the Bridge can observe and bind
          // the matching fold receipt. Hook-only folds remain archive-only.
          const pending = bridge && foldId ? {
            foldId,
            conversationId: activeConv,
            stageTitle: correction
              ? `correction:${correction.sourceId}`
              : plans.map(p => p.startId + ".." + p.endId).join(", "),
            summary: planRows.map(plan => plan.target).join(", "),
            directoryXml: "",
            userSectionsJson: "[]",
            plansJson: JSON.stringify(planRows),
            bound: false,
            createdAt: Date.now(),
          } : undefined;
          const blobs = staged.map((entry, index) => ({
            refId: entry.refId,
            conversationId: activeConv,
            kind: "fold" as const,
            toolName: "live_compact_context:fold",
            rawText: entry.rawText,
            meta: {
              ...entry.meta,
              startId: plans[index]?.startId ?? correction?.startId,
              endId: plans[index]?.endId ?? correction?.endId,
            },
          }));
          // Last synchronous guards before the atomic SQLite commit.
          throwIfExecutionAborted(exec);
          const currentSettings = effectiveSessionSettings(settings, activeConv);
          if (paused(currentSettings) || currentSettings.preset !== sessionSettings.preset) {
            throw Error("Live Compact session settings changed");
          }
          const current = store.getSessionState(activeConv, sessionSettings.mode);
          store.commitFold({
            ...current, archiveCount: current.archiveCount + staged.length, consecutiveFoldFailures: 0,
            foldRetryNotBeforeMs: 0, lastFoldTokensEst: current.totalTokensEst,
            penroStateJson: serializePenroRuntime(next),
          }, expected, blobs, pending);
          if (correction) {
            return {
              text: JSON.stringify({
                corrected: correction.sourceId,
                folded: [correction.target],
                pending: true,
                ...(!bridge && { appliedToHost: false, directory: correction.checkpointText }),
              }),
            };
          }
          return {
            text: JSON.stringify({
              folded: plans.map(p => p.target),
              ...(!bridge && { appliedToHost: false, directory: plans.map(p => p.checkpointText).join("\n") }),
            }),
          };
        } catch (err) {
          const aborted = exec?.aborted || exec?.signal?.aborted || (err as { name?: string })?.name === "AbortError";
          const fresh = store.getSessionState(activeConv, sessionSettings.mode);
          if (!aborted && !flight.concurrent && fresh.penroStateJson === expected) {
            // Rejected validations retain only the permitted retry. A SQLite
            // refusal happens after the DSH commit was staged in memory.
            if (validated) {
              recordArchiveRejection(penro);
            } else {
              penro.grant = next.grant;
              penro.foldRejections = next.foldRejections;
              if (err instanceof Error && err.message === FOLD_BRIDGE_ERROR) {
                penro.state = next.state;
                penro.noticeFingerprint = next.noticeFingerprint;
              }
            }
            store.upsertSessionState({ ...fresh, penroStateJson: serializePenroRuntime(penro) });
          }
          return { isError: true, text: err instanceof Error ? err.message : "Invalid fold range or summary" };
        }
      } finally {
        flights.delete(activeConv);
      }
    }

    // Hook-only mode (when running without Bridge surface groups)
    const stageTitle = String(args.stageTitle ?? args.title ?? "Completed Stage").trim();
    const summary = String(args.summary ?? "").trim() || stageTitle;
    const rawSections = Array.isArray(args.sections) ? args.sections : [];
    const sections: FoldSectionInput[] = rawSections.map((s, idx) => {
      const obj = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
      return {
        title: String(obj.title ?? `Section ${idx + 1}`),
        summary: String(obj.summary ?? ""),
        rawNotes: String(obj.rawNotes ?? obj.summary ?? ""),
      };
    });

    const foldId = crypto.randomUUID();
    const target = `fold:${foldId}`;
    const artifact = buildHookOnlyPenroFoldArtifact(foldId, activeConv, stageTitle, summary, sections);

    const saved = store.saveBlob({
      refId: target,
      conversationId: activeConv,
      kind: "fold",
      toolName: "live_compact_context:fold",
      rawText: artifact.fullArchiveText,
      isError: false,
      meta: {
        stageTitle,
        summary,
        catalog: artifact.catalogText,
      },
    });

    if (!saved.ok) {
      return { isError: true, text: "Unknown or unavailable session archive" };
    }

    sess.archiveCount += 1;
    store.upsertSessionState(sess);

    return {
      text: JSON.stringify({
        folded: [target],
        directory: artifact.directoryXml,
      }),
    };
  }

  return {
    isError: true,
    text: "Unsupported action",
  };
}

// The cancellation registry is unique to a stdio connection, even before a
// store is opened. Settings calls must not need an archive or conversation.
const bridgeApps = new WeakMap<Map<string | number, AbortController>, BridgeApp>();

// Global views have no conversation. Keep conversation-scoped requests out
// of the settings path even if a host forwards a hidden tool by name.
function isConversationRequest(meta: unknown): boolean {
  if (!isRecord(meta)) return false;
  const scoped = meta["agy-live-compact"];
  return Boolean(meta.conversationId || (isRecord(scoped) && scoped.conversationId));
}

export async function handleRpcMessage(
  msg: JsonRpcRequest,
  getStore: () => Promise<ISpineStore>,
  framingMode: "line" | "content-length",
  inFlight: Map<string | number, AbortController> = new Map(),
  settings: LiveCompactSettings = loadSettings(),
): Promise<void> {
  const send = (payload: Record<string, unknown>) => {
    if (!process.stdout.writable) return;
    const json = JSON.stringify(payload);
    if (framingMode === "content-length") {
      const byteLen = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(json + "\n");
    }
  };

  if (msg.method === "notifications/cancelled") {
    const requestId = msg.params?.requestId;
    if (typeof requestId === "string" || typeof requestId === "number") {
      const controller = inFlight.get(requestId);
      const reason = typeof msg.params?.reason === "string" ? msg.params.reason : undefined;
      if (controller) controller.abort(reason ? Error(reason) : undefined);
    }
    return;
  }
  if (msg.id === undefined || msg.id === null) return;

  try {
    if (msg.method === "initialize") {
      const clientVersion =
        typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2024-11-05";
      bridgeApps.delete(inFlight);
      const views = new BridgeApp(settings, msg.params?.capabilities);
      const supportsApp = views.tools.length > 0;
      if (supportsApp) bridgeApps.set(inFlight, views);
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: clientVersion,
          capabilities: {
            tools: { listChanged: false },
            ...(supportsApp && { resources: { listChanged: false, subscribe: false } }),
          },
          serverInfo: {
            name: "agy-live-compact",
            version: ENGINE_VERSION,
          },
        },
      });
      return;
    }

    if (msg.method === "ping") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }

    const app = isConversationRequest(msg.params?._meta) ? undefined : bridgeApps.get(inFlight);
    if (app && msg.method.startsWith("resources/")) {
      const reply = app.resources(msg.method, msg.params?.uri);
      if (reply) {
        send({ jsonrpc: "2.0", id: msg.id, ...reply });
        return;
      }
    }

    if (msg.method === "tools/list") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: app ? [...MCP_TOOLS, ...app.tools] : MCP_TOOLS },
      });
      return;
    }

    if (msg.method === "tools/call") {
      const toolName = String(msg.params?.name ?? "").trim();
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      const abort = new AbortController();
      inFlight.set(msg.id, abort);
      try {
        if (toolName === "bridge_switch" || toolName === "session_panel" || toolName === "session_control") {
          if (!app) {
            send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Unknown tool" } });
            return;
          }
          const result = await app.call(toolName, msg.params?.arguments ?? {}, getStore);
          if (!abort.signal.aborted) send({ jsonrpc: "2.0", id: msg.id, result });
          return;
        }
        const store = await getStore();
        if (abort.signal.aborted) return;
        const metaExec = contextFromMcpMeta(msg.params?._meta);
        const exec: ToolExecutionContext = {
          ...metaExec,
          transport: metaExec.transport ?? "mcp-direct",
          signal: abort.signal,
        };
        const knownTool = toolName === "context" || toolName === "live_compact_context" ||
          ["find", "read", "fold", "replace"].includes(toolName);
        if (!knownTool) {
          send({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: `Unknown tool: ${toolName}` },
          });
          return;
        }
        const actionArg = toolName === "context" || toolName === "live_compact_context"
          ? String(args.action ?? "")
          : toolName;
        const res = await executeUpstreamContextTool(actionArg, args, store, loadSettings(), exec, msg.params?._meta ?? {});
        if (abort.signal.aborted) return;
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            ...(res.isError ? { isError: true } : {}),
            content: [{ type: "text", text: res.text }],
          },
        });
      } finally {
        inFlight.delete(msg.id);
      }
      return;
    }

    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    });
  } catch (err) {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : "Internal MCP server error",
      },
    });
  }
}

export async function runMcpServer(bridge?: { signal: AbortSignal; close(): Promise<void> }): Promise<void> {
  const settings = loadSettings();
  let closed = false;
  let store: Promise<ISpineStore> | undefined;
  const inFlight = new Map<string | number, AbortController>();
  const pending = new Set<Promise<void>>();

  function getStore(): Promise<ISpineStore> {
    if (closed) return Promise.reject(Error("MCP server is closing"));
    // Fold exclusion is keyed by store identity, including concurrent first calls.
    if (!store) {
      store = openSpineStore(settings.shadowDir, settings.shadowMaxBytes).catch(error => {
        store = undefined;
        throw error;
      });
    }
    return store;
  }

  function dispatch(body: string, framing: "line" | "content-length") {
    let message: JsonRpcRequest;
    try {
      message = JSON.parse(body);
    } catch {
      return;
    }
    const task = handleRpcMessage(message, getStore, framing, inFlight, settings);
    pending.add(task);
    const finished = () => pending.delete(task);
    void task.then(finished, finished);
  }

  let buffer = Buffer.alloc(0);

  process.stdin.on("data", (chunk: Buffer) => {
    if (closed) return;
    buffer = Buffer.concat([buffer, chunk]);

    while (!closed && buffer.length > 0) {
      const headerProbe = buffer.subarray(0, Math.min(32, buffer.length)).toString("ascii");
      if (headerProbe.toLowerCase().startsWith("content-length:")) {
        const sepIdx = buffer.indexOf("\r\n\r\n");
        if (sepIdx === -1) break;
        const headerStr = buffer.subarray(0, sepIdx).toString("ascii");
        const m = headerStr.match(/content-length:\s*(\d+)/i);
        const bodyLen = m ? Number.parseInt(m[1]!, 10) : 0;
        const totalFrameLen = sepIdx + 4 + bodyLen;
        if (buffer.length < totalFrameLen) break;
        const jsonBody = buffer.subarray(sepIdx + 4, totalFrameLen).toString("utf8");
        buffer = buffer.subarray(totalFrameLen);
        dispatch(jsonBody, "content-length");
      } else {
        const nlIdx = buffer.indexOf(0x0a);
        if (nlIdx === -1) break;
        const line = buffer.subarray(0, nlIdx).toString("utf8").trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (!line) continue;
        dispatch(line, "line");
      }
    }
  });

  async function closeStore() {
    // Cancelled tools may still be unwinding a fold or waiting for the first open.
    await Promise.allSettled(pending);
    (await store)?.close();
  }

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    process.stdin.pause();
    for (const controller of inFlight.values()) controller.abort();
    inFlight.clear();
    const results = await Promise.allSettled([
      closeStore(),
      Promise.resolve().then(() => bridge?.close()),
    ]);
    process.exit(results.some(result => result.status === "rejected") ? 1 : 0);
  };

  bridge?.signal.addEventListener("abort", cleanup, { once: true });
  process.stdin.on("end", cleanup);
  process.stdin.on("close", cleanup);
  process.stdin.on("error", cleanup);
  process.stdout.on("error", cleanup);
  process.stdout.on("close", cleanup);
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  if (bridge?.signal.aborted) await cleanup();
}
