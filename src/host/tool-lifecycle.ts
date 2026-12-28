// Conservative lifecycle checks for context tool calls at the host/transport boundary.
// Fields on ToolExecutionContext come from transport metadata or host hooks,
// never from model-authored tool arguments.
import type { PenroRuntimeController } from "../economics/penro-estimators.js";
import { isBridgeCallId } from "../upstream/penro-fold.js";

export type ToolTransportKind = "mcp-direct" | "mcp-call-tool" | "host-tool" | "synthetic";

export interface PriorDispatchRecord {
  type?: string;
  rootCallId?: string;
  subCallId?: string;
  callId?: string;
}

export interface ToolExecutionContext {
  transport: ToolTransportKind;
  /** A one-time PreToolUse binding matched the submitted MCP arguments. */
  hostBound?: boolean;
  callId?: string;
  toolName?: string;
  rootCallId?: string;
  parentCallId?: string;
  parentToolName?: string;
  siblingCallIds?: readonly string[];
  priorDispatches?: readonly PriorDispatchRecord[];
  aborted?: boolean;
  signal?: AbortSignal;
}

export const FOLD_SOLO_ERROR = "Fold must be called alone";
export const FOLD_BRIDGE_ERROR = "Fold is unavailable on out-of-band MCP bridge turns (no matching trailing tool call)";

export function setFoldProvider(runtime: PenroRuntimeController, value: unknown): void {
  const provider = clean(value) ?? "antigravity";
  const state = runtime.state ??= {};
  if (provider !== (state.provider ?? "antigravity")) {
    runtime.grant = null;
    runtime.deferredGrant = undefined;
    runtime.noticeFingerprint = undefined;
    runtime.latest = 0;
    runtime.latestFromUsage = false;
    runtime.lastOutputTokens = undefined;
    runtime.usageAnchor = undefined;
    runtime.meteredRequest = undefined;
    runtime.bridgeUsageEcho = undefined;
    runtime.policy.resetStepBaseline();
  }
  state.provider = provider;
}

export function foldRoute(runtime: PenroRuntimeController): string {
  return JSON.stringify([runtime.state?.provider ?? "antigravity", runtime.model]);
}

export function isBridgeRoute(runtime: PenroRuntimeController): boolean {
  return runtime.state?.bridgeRoutes?.includes(foldRoute(runtime)) ?? false;
}

// A DSH session survives multiple executions. AGY reconstructs one per request,
// so keep incompatible routes on the conversation across hook/MCP processes.
export function observeMcpBridge(
  runtime: PenroRuntimeController,
  exec: ToolExecutionContext | undefined,
  action: string,
): boolean {
  const callId = clean(exec?.callId);
  if (!exec || !callId) return false;
  const reverseMcp = isBridgeCallId(callId);
  if (action === "fold" || action === "replace") {
    // AGY submits the pre-generation surface. A host call, a matching
    // PreToolUse binding or the observed generation can attest to an in-flight
    // invocation before its receipt appears on the next request.
    const observed = runtime.grant?.observedCallId;
    if (observed && observed === outerCallIdOf(exec)) return false;
    if (!reverseMcp && (isNestedToolExecution(exec) ||
        (!observed && (exec.transport === "host-tool" || exec.hostBound)))) return false;
  } else if (!reverseMcp || (action !== "read" && action !== "find")) {
    return false;
  }
  markBridgeRoute(runtime);
  return true;
}

export function markBridgeRoute(runtime: PenroRuntimeController) {
  const state = runtime.state ??= {};
  const routes = state.bridgeRoutes ??= [];
  const key = foldRoute(runtime);
  if (!routes.includes(key)) routes.push(key);
  runtime.grant = null;
  runtime.deferredGrant = undefined;
  runtime.noticeFingerprint = undefined;
}

export type FoldLifecycleRejectionReason =
  | "aborted"
  | "missing-call-id"
  | "missing-wrapper-name"
  | "outer-wrapper-mismatch"
  | "root-call-id-conflict"
  | "sibling-calls"
  | "grant-parallel"
  | "concurrent-fold"
  | "prior-sibling-dispatch"
  | "sealed-outer";

export interface FoldLifecycleVerdict {
  allowed: boolean;
  nested: boolean;
  outerId?: string;
  reason?: FoldLifecycleRejectionReason;
}

function clean(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function abortError(): Error {
  const error = new Error("This operation was aborted");
  error.name = "AbortError";
  return error;
}

// Canonical outer call ID: rootCallId, else immediate parentCallId, else the direct call ID.
export function outerCallIdOf(exec?: ToolExecutionContext): string | undefined {
  return clean(exec?.rootCallId) || clean(exec?.parentCallId) || clean(exec?.callId);
}

export function hasToolExecutionConflict(exec?: ToolExecutionContext): boolean {
  if (!exec) return false;
  const root = clean(exec.rootCallId);
  const parent = clean(exec.parentCallId);
  const call = clean(exec.callId);
  return Boolean((root && parent && root !== parent) || (parent && call && parent === call));
}

export function isNestedToolExecution(exec?: ToolExecutionContext): boolean {
  if (!exec) return false;
  const call = clean(exec.callId);
  return Boolean(clean(exec.parentCallId) || (outerCallIdOf(exec) && outerCallIdOf(exec) !== call));
}

export function readSealedOuterIds(runtime: PenroRuntimeController): string[] {
  return runtime.sealedOuterCallIds ?? [];
}

export function sealOuterCallId(runtime: PenroRuntimeController, outerId?: string): void {
  if (!outerId) return;
  // Like DSH's sealedOuterIds, a successful nested call stays sealed for
  // the session even when many later programs have completed.
  runtime.sealedOuterCallIds = [...new Set([...readSealedOuterIds(runtime), outerId])];
}

export function isToolCallSealed(runtime: PenroRuntimeController, exec?: ToolExecutionContext): boolean {
  const outerId = outerCallIdOf(exec);
  return Boolean(outerId && readSealedOuterIds(runtime).includes(outerId));
}

export function throwIfExecutionAborted(exec?: ToolExecutionContext): void {
  exec?.signal?.throwIfAborted();
  if (exec?.aborted || exec?.signal?.aborted) throw abortError();
}

export function foldLifecycleError(reason?: FoldLifecycleRejectionReason): Error {
  return reason === "aborted" ? abortError() : Error(FOLD_SOLO_ERROR);
}

export function classifyFoldExecution(
  exec: ToolExecutionContext | undefined,
  options: { parallelGrant?: boolean; sealedIds?: readonly string[]; concurrentFold?: boolean } = {}
): FoldLifecycleVerdict {
  const nested = isNestedToolExecution(exec);
  const callId = clean(exec?.callId);
  const outerId = outerCallIdOf(exec);
  const base = { nested, ...(outerId ? { outerId } : {}) };

  if (exec?.aborted || exec?.signal?.aborted) return { ...base, allowed: false, reason: "aborted" };
  if (outerId && options.sealedIds?.includes(outerId)) return { ...base, allowed: false, reason: "sealed-outer" };
  if (options.parallelGrant) return { ...base, allowed: false, reason: "grant-parallel" };
  if (options.concurrentFold) return { ...base, allowed: false, reason: "concurrent-fold" };
  if (!exec) return { ...base, allowed: true };

  const claimsIdentity = Boolean(
    exec.callId !== undefined || exec.rootCallId !== undefined || exec.parentCallId !== undefined ||
    exec.siblingCallIds !== undefined || exec.transport === "host-tool" || exec.transport === "synthetic"
  );
  // Signal-only contexts keep the existing surface/grant guards.
  if (!claimsIdentity) return { ...base, allowed: true };
  if (hasToolExecutionConflict(exec)) return { ...base, allowed: false, reason: "root-call-id-conflict" };
  if (!callId) return { ...base, allowed: false, reason: "missing-call-id" };

  if ((exec.siblingCallIds ?? []).some(id => clean(id) && clean(id) !== callId)) {
    return { ...base, allowed: false, reason: "sibling-calls" };
  }
  if (nested) {
    const wrapper = clean(exec.parentToolName);
    if (!wrapper) return { ...base, allowed: false, reason: "missing-wrapper-name" };
    if (wrapper !== "run_code") return { ...base, allowed: false, reason: "outer-wrapper-mismatch" };
    if (!outerId || outerId === callId) return { ...base, allowed: false, reason: "root-call-id-conflict" };
    for (const record of exec.priorDispatches ?? []) {
      if (record.type && record.type !== "tool/ptc-dispatch-start" && record.type !== "tool/ptc-dispatch") continue;
      const dispatchedId = clean(record.subCallId) || clean(record.callId);
      if ((clean(record.rootCallId) || outerId) === outerId && dispatchedId !== callId) {
        return { ...base, allowed: false, reason: "prior-sibling-dispatch" };
      }
    }
  }
  return { ...base, allowed: true };
}

// Build the exec shape expected by upstream PenroSessionController.execute so
// upstream soloCall, sealed() and AbortSignal checks run unmodified.
export function buildDshToolExec(
  agent: unknown,
  exec: ToolExecutionContext | undefined,
  fallbackCallId: string
): Record<string, unknown> & { callId: string } {
  const innerCallId = clean(exec?.callId) || fallbackCallId;
  const outerId = outerCallIdOf(exec) || innerCallId;
  const nested = isNestedToolExecution(exec);
  return {
    agent,
    callId: innerCallId,
    ...(nested
      ? {
          rootCallId: outerId,
          parent: {
            callId: clean(exec?.parentCallId) || outerId,
            ...(clean(exec?.parentToolName) ? { name: clean(exec?.parentToolName) } : {}),
          },
        }
      : {}),
    ...(exec?.signal ? { signal: exec.signal } : {}),
  };
}

// Extract only transport-supplied JSON-RPC _meta fields, never params.arguments.
export function contextFromMcpMeta(meta: unknown): Partial<ToolExecutionContext> {
  if (!isRecord(meta)) return {};
  const scoped = isRecord(meta["agy-live-compact"]) ? meta["agy-live-compact"] : undefined;
  const source: Record<string, unknown> = scoped ? { ...meta, ...scoped } : meta;
  const result: Partial<ToolExecutionContext> = {};

  const transport = source.transport;
  if (transport === "mcp-direct" || transport === "mcp-call-tool" || transport === "host-tool" || transport === "synthetic") {
    result.transport = transport;
  }
  for (const key of ["callId", "rootCallId", "parentCallId", "parentToolName"] as const) {
    const value = clean(source[key]);
    if (value) result[key] = value;
  }
  if (Array.isArray(source.siblingCallIds)) {
    result.siblingCallIds = source.siblingCallIds.filter((v): v is string => Boolean(clean(v))).map(v => v.trim());
  }
  if (Array.isArray(source.priorDispatches)) {
    result.priorDispatches = source.priorDispatches.filter(isRecord).map(record => ({
      ...(typeof record.type === "string" ? { type: record.type } : {}),
      ...(typeof record.rootCallId === "string" ? { rootCallId: record.rootCallId } : {}),
      ...(typeof record.subCallId === "string" ? { subCallId: record.subCallId } : {}),
      ...(typeof record.callId === "string" ? { callId: record.callId } : {}),
    }));
  }
  return result;
}
