// Direct adaptation of upstream `penro-host.js`, `penro-fold.js`, and `penro-vault.js`
// exposed as Antigravity MCP tool `mcp_agy-live-compact_spine_context`.
import crypto from "node:crypto";
import { contextTool } from "../host/dsh-tools.js";
import { sha256Hex } from "../cutter/encoding.js";
import { loadSettings } from "../config/settings.js";
import {
  hydratePenroRuntime,
  recordArchiveRejection,
  serializePenroRuntime,
} from "../economics/penro-estimators.js";
import {
  buildHookOnlyPenroFoldArtifact,
  type FoldSectionInput,
} from "../economics/penro-fold.js";
import { ENGINE_VERSION, openSpineStore, type ISpineStore } from "../storage/shadow-db.js";
import type { CommittedFoldSpanPlan, LiveCompactSettings, SearchMatchItem, SerializedSurfaceGroup, ShadowBlobRecord } from "../types.js";
import { parseArchiveTargetSpec } from "../host/read.js";
import { executeFold, findGroups, readContext, recordL3Diagnostics, sessionAttachment } from "../host/penro-session.js";
import { readArchive, resolveRawReadTarget, runWithFoldVaultScope } from "../host/fold-vault.js";
import { mcpBindingFingerprint, mcpTransportIdentity, resolveMcpBinding } from "../host/mcp-binding.js";
import { effectiveSessionSettings } from "../host/session-controls.js";
import { checkpointTool } from "../host/checkpoint.js";
import { inheritedMatches } from "../host/fork-search.js";
import {
  classifyFoldExecution,
  contextFromMcpMeta,
  FOLD_BRIDGE_ERROR,
  FOLD_SOLO_ERROR,
  hasToolExecutionConflict,
  isToolCallSealed,
  observeMcpBridge,
  sealOuterCallId,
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

// Extend DSH's tool contract with the AGY checkpoint and legacy aliases.
const contextParameters = contextTool.parameters;
const fields = contextParameters.properties;
const MCP_TOOLS = [
  {
    name: "context",
    description: contextTool.description +
      " On AGY, find also searches session archives. Use fold:index to list visible checkpoints." +
      " With action='checkpoint', pass summary to save progress before native compaction, or omit it to read the latest saved progress.",
    inputSchema: {
      ...contextParameters,
      properties: {
        ...fields,
        action: { ...fields.action, enum: [...fields.action.enum, "checkpoint"] },
        target: {
          ...fields.target,
          description:
            "[action='read'] Use 'fold:index' for visible checkpoints, 'ingress:<id>', 'cut:<id>', 'official:<id>', 'fold:<id>#L10-L50', 'fold:<id>:catalog', or '<toolCallId>#S<sequence>' for repeated IDs.",
        },
        ref: {
          type: "string",
          description: "Backward-compatible alias for 'target'.",
        },
        offset: { ...fields.offset, description: "[action='read'] 1-indexed start line (default: 1 or #L<first>)." },
        limit: { ...fields.limit, description: "[action='read'] Max lines to return (default: 160, max: 500, capped at <= 3900 tokens)." },
        query: { ...fields.query, description: "[action='read'] Literal substring filter within target (max 512 chars)." },
        column: { ...fields.column, description: "[action='read'] 0-indexed character column offset for long-line continuation." },
        queries: { ...fields.queries, description: "[action='find'] 1–8 literal search strings (each <= 512 chars)." },
        toolCallId: {
          type: "string",
          description: "[action='find' | 'read'] Optional toolCallId lookup.",
        },
        changes: {
          ...fields.changes,
          description: `[action='fold' | 'replace'] 1–${fields.changes.maxItems} listed range changes referencing r* (work) or x* (summary) group IDs from <live_compact_notice>.`,
          items: {
            ...fields.changes.items,
            properties: {
              ...fields.changes.items.properties,
              text: {
                ...fields.changes.items.properties.text,
                description: "Replacement summary text, or null to archive and delete the span (replace with a minimal tombstone).",
              },
            },
          },
        },
        stageTitle: {
          type: "string",
          description: "[Hook-only mode when Bridge is inactive] Stage title.",
        },
        title: { type: "string", description: "Backward-compatible alias for stageTitle." },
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
  const metaRecord = isRecord(meta) ? meta : {};
  let rawMetaConv: string | undefined;
  try {
    rawMetaConv = mcpTransportIdentity(meta).conversationId;
  } catch {
    return unavailable;
  }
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

function projectedGroups(json: string): SerializedSurfaceGroup[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

type ReceiptGroup = NonNullable<SerializedSurfaceGroup["rawReceiptGroups"]>[number] &
  Partial<Pick<SerializedSurfaceGroup, "genuineUser" | "toolCallCount" | "messages">>;

function issuingUserHash(groups: ReceiptGroup[]): string {
  return sha256Hex(groups.filter(group => group.kind === "user" && group.genuineUser !== false)
    .map(group => group.startMsgFp).join(","));
}

// The same pending call may be absent from the Bridge request or mirrored
// at its tail. Clock reminders do not change the issuing surface.
function correctionSurfaceHash(groups: ReceiptGroup[], callId?: string, normalized = true): string {
  const visible = groups.filter(group => group.genuineUser !== false);
  const tail = visible.at(-1);
  const soleCall = tail?.toolCallCount === 1 && tail.messages?.length === 1
    ? tail.messages[0]?.calls?.[0]?.id : tail?.soleCallId;
  if (callId && soleCall === callId) visible.pop();
  const fps = visible.flatMap(group => normalized ? group.eventFps ?? group.msgFps : group.msgFps);
  return (normalized ? "v2:" : "") + sha256Hex(fps.join(","));
}

function hasPendingCorrection(
  store: ISpineStore, conversationId: string, groups: SerializedSurfaceGroup[], active: boolean, attachment?: string,
): boolean {
  let busy = false;
  for (const pending of store.listUnboundStageFolds(conversationId)) {
    if (!pending.stageTitle.startsWith("correction:")) continue;
    let plan: (CommittedFoldSpanPlan & { receiptSurfaceHash?: string }) | undefined;
    try {
      plan = JSON.parse(pending.plansJson)[0];
    } catch {
      // An unreadable plan cannot bind to a future receipt.
    }
    const matches = (surface: ReceiptGroup[]) => plan?.receiptSurfaceHash
      ? plan.receiptSurfaceHash === correctionSurfaceHash(surface, plan.receiptCallId, plan.receiptSurfaceHash.startsWith("v2:"))
      : plan?.receiptUserHash === issuingUserHash(surface) && surface.some(group => group.id === plan?.startId);
    // A pre-upgrade correction can outlive a new Bridge projection. Match
    // the entire issuing surface using one fingerprint convention at a time.
    const matchesLegacy = () => {
      if (groups[0]?.rawReceiptGroups) return matches(groups[0].rawReceiptGroups);
      if (!groups.some(group => group.rawMsgFps || group.rawEventFps)) return false;
      return matches(groups.map(group => ({
        ...group,
        startMsgFp: group.rawMsgFps?.[0] ?? group.startMsgFp,
        msgFps: group.rawMsgFps ?? group.msgFps,
        eventFps: group.rawEventFps ?? group.eventFps,
      })));
    };
    if (active && plan?.append && (!plan.receiptAttachment || plan.receiptAttachment === attachment) &&
        (matches(groups) || matchesLegacy())) {
      busy = true;
    } else {
      // DSH cancels a staged correction on the next user turn, another
      // assistant step, a changed surface, or a switch out of experimental.
      store.markStageFoldBound(pending.foldId);
    }
  }
  return busy;
}

const ARCHIVE_MATCH_LIMIT = 20;

// Search indexes storage keys, while read resolves public targets against the
// projected session. Probe each distinct archive without recording a recall.
function readableMatches(
  store: ISpineStore,
  conversationId: string,
  queries: string[],
  priorityId?: string,
): SearchMatchItem[] {
  const targets = new Map<string, string | undefined>();
  function resolveTarget(refId: string, inherited?: ShadowBlobRecord): string | undefined {
    try {
      if (refId.startsWith("raw:")) {
        const blob = inherited ?? store.getScopedBlob(refId, conversationId, false);
        return blob && resolveRawReadTarget(store, conversationId, blob);
      }
      let target = refId;
      readArchive({ id: conversationId }, { target: refId, limit: 1 }, undefined, undefined, source => {
        if (source.startsWith("official:")) target = source;
      });
      return target;
    } catch {
      return undefined;
    }
  }
  function localTarget(refId: string) {
    if (!targets.has(refId)) targets.set(refId, resolveTarget(refId));
    return targets.get(refId);
  }
  return runWithFoldVaultScope({ store, conversationId }, () => {
    // Apply the hit budget and deduplication to readable public selectors.
    // A parent and child can share a storage ID but have distinct Hook steps.
    const local = store.findMatches(queries, conversationId, ARCHIVE_MATCH_LIMIT, priorityId, ref => !!localTarget(ref));
    const readable: SearchMatchItem[] = [];
    for (const hit of local) {
      const refId = localTarget(hit.refId);
      if (refId) readable.push({ ...hit, refId });
    }
    return inheritedMatches(store, conversationId, queries, readable, ARCHIVE_MATCH_LIMIT, blob => resolveTarget(blob.refId, blob));
  }).value;
}

// Upstream v1.4.0 read() awaits linkedEvidence before recording recall feedback.
// Serialize reads per conversation so concurrent calls cannot clobber pending feedback.
const activeReadTails = new Map<string, Promise<unknown>>();
function runSerializedRead<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = activeReadTails.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  activeReadTails.set(key, next);
  next.finally(() => {
    if (activeReadTails.get(key) === next) activeReadTails.delete(key);
  }).catch(() => {});
  return next;
}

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
  try {
    throwIfExecutionAborted(exec);
  } catch (error) {
    return { isError: true, text: error instanceof Error ? error.message : "This operation was aborted" };
  }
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
  if (action === "fold" || action === "replace") {
    recordL3Diagnostics(store, activeConv, { submissions: 1 });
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

  if (isToolCallSealed(penro, exec) || hasToolExecutionConflict(exec)) {
    return { isError: true, text: FOLD_SOLO_ERROR };
  }

  if (checkpoint) {
    try {
      const input = action === "read" ? { target: args.target } : args;
      const result = checkpointTool(store, activeConv, input, sessionSettings);
      return { text: JSON.stringify(result) };
    } catch (error) {
      return { isError: true, text: error instanceof Error ? error.message : "Checkpoint unavailable" };
    }
  }

  // An out-of-band lookup can still read archives. Persist the incompatible
  // route even when the lookup misses or the next event runs in another host.
  if ((action === "read" || action === "find") && observeMcpBridge(penro, exec, action)) {
    sess.penroStateJson = serializePenroRuntime(penro);
    store.upsertSessionState(sess);
  }

  // ==================== ACTION: READ (`penro-vault.js` `readArchive`) ====================
  if (action === "read") {
    const target = args.target === undefined ? args.ref ?? args.toolCallId : args.target;
    if (typeof target !== "string" || !target.trim()) {
      return { isError: true, text: "Unknown or unavailable session archive" };
    }

    try {
      throwIfExecutionAborted(exec);
      return await runSerializedRead(activeConv, async () => {
        const spec = parseArchiveTargetSpec(target);
        // Let the native reader reject malformed limits and offsets instead of
        // silently converting them to a request for the first page.
        // Forward only read arguments; never pass unrelated fields to the reader.
        const readArgs: { target: string; [key: string]: unknown } = { target: spec.normalized };
        for (const key of ["offset", "limit", "query", "column"] as const) {
          if (args[key] !== undefined) readArgs[key] = args[key];
        }
        const directory = spec.key === "fold:index";
        // A separate MCP process or hook can update the policy during evidence
        // lookup. Retry once against its state, never against a new #S mapping.
        for (let attempt = 0; attempt < 2; attempt++) {
          throwIfExecutionAborted(exec);
          const fresh = store.getSessionState(activeConv, sessionSettings.mode);
          if (fresh.conversationId !== activeConv || fresh.surfaceGroupsJson !== sess.surfaceGroupsJson) break;
          const readPenro = hydratePenroRuntime(
            sessionSettings, undefined, sessionSettings.contextWindow, undefined, fresh.penroStateJson,
          );
          if (isToolCallSealed(readPenro, exec)) throw Error(FOLD_SOLO_ERROR);
          const page = await readContext(readPenro, sessionSettings, activeConv, store, readArgs, exec);
          throwIfExecutionAborted(exec);
          // Directory navigation only increments the host's recall counter.
          if (store.commitRecall(fresh, directory ? undefined : serializePenroRuntime(readPenro))) {
            return { text: JSON.stringify(page) };
          }
        }
        throw Error("Session busy");
      });
    } catch (err) {
      return {
        isError: true,
        text: err instanceof Error ? err.message : "Unknown or unavailable session archive",
      };
    }
  }

  // ==================== ACTION: FIND (`penro-fold.js` lines 441–464 + Shadow FTS5) ====================
  if (action === "find") {
    const rawQueries = args.queries !== undefined
      ? args.queries
      : typeof args.query === "string"
        ? [args.query]
        : typeof args.toolCallId === "string"
          ? [args.toolCallId]
          : null;

    const groups = projectedGroups(sess.surfaceGroupsJson);

    let found: Awaited<ReturnType<typeof findGroups>>;
    try {
      found = await findGroups(penro, groups, sessionSettings, activeConv, rawQueries, exec);
      throwIfExecutionAborted(exec);
    } catch (err) {
      const fallback = exec?.aborted || exec?.signal?.aborted ? "This operation was aborted" : "Search failed";
      return { isError: true, text: err instanceof Error ? err.message : fallback };
    }
    // A concurrent projection can shift #S coordinates during findGroups.
    const fresh = store.getSessionState(activeConv, sessionSettings.mode);
    const sameSurface = fresh.surfaceGroupsJson === sess.surfaceGroupsJson;
    if (penro.grant?.retryStepFp && sameSurface && fresh.penroStateJson === sess.penroStateJson) {
      store.upsertSessionState({ ...fresh, penroStateJson: serializePenroRuntime(penro) });
    }
    const priorityId = typeof args.toolCallId === "string" && args.toolCallId.trim() ? args.toolCallId.trim() : undefined;
    // The registered DSH find tool validates the whole array before searching.
    const archiveMatches = readableMatches(store, activeConv, rawQueries as string[], priorityId);
    const truncated = found.truncated || archiveMatches.length === ARCHIVE_MATCH_LIMIT;

    return {
      text: JSON.stringify({
        matches: found.matches,
        ...(truncated ? { truncated: true, hint: found.hint ?? "Showing first 20 matches; narrow queries to see more." } : {}),
        ...(archiveMatches.length > 0 ? { archiveMatches } : {}),
      }),
    };
  }

  // ==================== ACTION: FOLD / REPLACE (`penro-fold.js` lines 465–695) ====================
  if (action === "fold" || action === "replace") {
    if (!sessionSettings.stageFold) {
      return { isError: true, text: "Unsupported action" };
    }
    if (sessionSettings.enabled === false) {
      return { isError: true, text: "Live Compact is disabled for this session" };
    }
    if (sessionSettings.frozen) {
      return { isError: true, text: "Live Compact is frozen for this session" };
    }
    if (penro.appendOnly || settings.appendOnlyReasoningGuard === "on") {
      return { isError: true, text: "Append-only reasoning guard" };
    }

    const groups = projectedGroups(sess.surfaceGroupsJson);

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
        const attachment = sessionAttachment(store, activeConv);
        const bridge = sess.gatewayActiveUntil > Date.now();
        // The native controller mutates estimates as it completes a fold. Keep
        // them local until the archives, grant and pending replacement commit.
        const next = hydratePenroRuntime(sessionSettings, undefined, sessionSettings.contextWindow, undefined, expected);
        let validated = false;
        try {
          const pendingCorrection = hasPendingCorrection(
            store, activeConv, groups, bridge && sessionSettings.preset === "experimental", attachment,
          );
          const { plans, staged, correction, reply } = await executeFold(
            action, args.changes, next, groups, sessionSettings, activeConv, store, exec, pendingCorrection,
          );
          validated = true;
          if (flight.concurrent) throw Error(FOLD_SOLO_ERROR);
          next.grant = null;
          next.lastOutputTokens = undefined;
          const receiptCallId = exec?.callId?.trim();
          const receiptFingerprint = mcpBindingFingerprint({ action, changes: args.changes });
          // The same summary can precede different issuing tasks. Bind the
          // ordered user history independently of host reminder positions.
          const receiptUserHash = issuingUserHash(groups);
          const planRows = (correction ? [correction] : plans).map(plan => ({
            ...plan, receiptCallId, receiptAction: action, receiptFingerprint, receiptUserHash,
            ...(correction ? { receiptAttachment: attachment, receiptSurfaceHash: correctionSurfaceHash(groups, receiptCallId) } : {}),
          }));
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
          if (sessionAttachment(store, activeConv) !== attachment) throw Error("Session busy");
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
          if (correction && pending && exec?.signal) {
            const id = pending.foldId;
            exec.signal.addEventListener("abort", () => {
              try { store.markStageFoldBound(id); } catch { /* Store already closed. */ }
            }, { once: true });
          }
          return { text: JSON.stringify(bridge ? reply : {
            ...reply, appliedToHost: false, directory: planRows.map(plan => plan.checkpointText).join("\n"),
          }) };
        } catch (err) {
          const aborted = exec?.aborted || exec?.signal?.aborted || (err as { name?: string })?.name === "AbortError";
          const fresh = store.getSessionState(activeConv, sessionSettings.mode);
          const lostRace = validated && err instanceof Error && err.message === "Session busy";
          if (!aborted && !lostRace && !flight.concurrent && fresh.penroStateJson === expected &&
              sessionAttachment(store, activeConv) === attachment) {
            // Rejected validations retain only the permitted retry. A SQLite
            // refusal happens after the DSH commit was staged in memory.
            if (validated) {
              recordArchiveRejection(penro);
            } else {
              penro.grant = next.grant;
              penro.deferredGrant = next.deferredGrant;
              penro.foldRejections = next.foldRejections;
              if (err instanceof Error && err.message === FOLD_BRIDGE_ERROR) {
                penro.state = next.state;
                penro.noticeFingerprint = next.noticeFingerprint;
              }
            }
            store.upsertSessionState({ ...fresh, penroStateJson: serializePenroRuntime(penro) });
          }
          const fallback = aborted ? "This operation was aborted" : "Invalid fold range or summary";
          return { isError: true, text: err instanceof Error ? err.message : fallback };
        }
      } finally {
        flights.delete(activeConv);
      }
    }

    // Hook-only mode (when running without Bridge surface groups)
    const verdict = classifyFoldExecution(exec, { parallelGrant: penro.grant?.parallel });
    if (!verdict.allowed) return { isError: true, text: FOLD_SOLO_ERROR };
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

    const blob = {
      refId: target,
      conversationId: activeConv,
      kind: "fold" as const,
      toolName: "live_compact_context:fold",
      rawText: artifact.fullArchiveText,
      isError: false,
      meta: {
        stageTitle,
        summary,
        catalog: artifact.catalogText,
      },
    };

    const expected = sess.penroStateJson;
    sess.archiveCount += 1;
    if (verdict.nested) {
      sealOuterCallId(penro, verdict.outerId);
      sess.penroStateJson = serializePenroRuntime(penro);
    }
    try {
      store.commitFold(sess, expected, [blob]);
    } catch (error) {
      return { isError: true, text: error instanceof Error ? error.message : "Unknown or unavailable session archive" };
    }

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
  return Object.hasOwn(meta, "conversationId") || (isRecord(scoped) && Object.hasOwn(scoped, "conversationId"));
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
          ? (typeof args.action === "string" ? args.action : "")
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
      } catch (error) {
        if (!abort.signal.aborted) throw error;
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
