import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PostToolUseInput } from "../types.js";
import { validId } from "../upstream/penro-ids.js";

const BINDING_TTL_MS = 120_000;
const BINDINGS_SUBDIR = "mcp-bindings";
const CONTEXT_ACTIONS = new Set(["context", "live_compact_context", "read", "find", "fold", "replace"]);

interface BindingRecord {
  version: 1;
  id: string;
  conversationId: string;
  callKey?: string;
  fingerprint: string;
  createdAt: number;
  expiresAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (isRecord(value)) {
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      const v = canonicalJsonValue(value[key]);
      if (v !== undefined) out[key] = v;
    }
    return out;
  }
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return undefined;
  return value;
}

// Only semantic context-tool fields enter the fingerprint. Model-supplied
// conversationId, toolSummary and other non-schema fields never affect it.
export function mcpBindingFingerprint(args: Record<string, unknown> | undefined): string | undefined {
  if (!isRecord(args)) return undefined;
  const picked: Record<string, unknown> = {};
  const action = cleanString(args.action);
  if (action) picked.action = action.toLowerCase();
  const target = cleanString(args.target ?? args.ref ?? args.toolCallId);
  if (target) picked.target = target;
  for (const key of ["offset", "limit", "column"] as const) {
    if (typeof args[key] === "number" && Number.isFinite(args[key])) picked[key] = args[key];
  }
  if (typeof args.query === "string") picked.query = args.query;
  if (Array.isArray(args.queries) && args.queries.every(q => typeof q === "string")) {
    picked.queries = args.queries;
  }
  if (Array.isArray(args.changes)) {
    picked.changes = args.changes.map(change => {
      if (!isRecord(change)) return canonicalJsonValue(change);
      const row: Record<string, unknown> = {};
      for (const key of ["start_id", "end_id", "text", "correction", "override"] as const) {
        if (change[key] !== undefined) row[key] = canonicalJsonValue(change[key]);
      }
      return row;
    });
  }
  for (const key of ["stageTitle", "title", "summary"] as const) {
    if (typeof args[key] === "string") picked[key] = args[key];
  }
  if (Array.isArray(args.sections)) picked.sections = canonicalJsonValue(args.sections);
  if (picked.action === "checkpoint") {
    for (const key of ["decisions", "constraints", "files", "next", "archives"]) {
      if (args[key] !== undefined) picked[key] = canonicalJsonValue(args[key]);
    }
  }

  if (Object.keys(picked).length === 0) return undefined;
  return sha256(JSON.stringify(canonicalJsonValue(picked)));
}

function isCallMcpTool(name: string): boolean {
  return name === "call_mcp_tool" || name === "CallMcpTool";
}

function isSpineServer(server: string | undefined): boolean {
  if (!server) return true;
  return /^(?:spine|.*[-_]spine|agy[-_]live[-_]compact|lc[-_]probe)$/i.test(server.trim());
}

function isContextToolName(name: string, server?: string): boolean {
  const clean = name.trim();
  const bare = clean.startsWith("spine/") ? clean.slice("spine/".length) : clean;
  if (CONTEXT_ACTIONS.has(bare.toLowerCase())) return isSpineServer(server);
  return /^mcp_[A-Za-z0-9_-]+_spine_(?:context|live_compact_context|read|find|fold|replace)$/i.test(clean);
}

export function isSpineContextTool(name: string): boolean {
  return /^(?:(?:spine\/|mcp_[A-Za-z0-9_-]+_spine_)?(?:context|live_compact_context))$/i.test(name.trim());
}

function parseArgsObject(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

// Normalizes direct MCP calls and call_mcp_tool wrapper calls to inner arguments.
function extractContextArgs(nameRaw: string, args: Record<string, unknown>): Record<string, unknown> | undefined {
  const name = nameRaw.trim();
  if (!name) return undefined;
  if (isCallMcpTool(name)) {
    const innerName = cleanString(args.toolName ?? args.tool_name ?? args.ToolName ?? args.name);
    const server = cleanString(args.serverName ?? args.server_name ?? args.ServerName ?? args.server);
    if (!innerName || !isContextToolName(innerName, server)) return undefined;
    return parseArgsObject(args.arguments ?? args.args ?? {});
  }
  return isContextToolName(name) ? args : undefined;
}

function bindingsDir(shadowDir: string): string {
  return path.join(shadowDir, BINDINGS_SUBDIR);
}

function isBindingRecord(value: unknown): value is BindingRecord {
  if (!isRecord(value)) return false;
  return value.version === 1
    && typeof value.id === "string" && /^[a-f0-9]{64}$/.test(value.id)
    && typeof value.conversationId === "string" && validId(value.conversationId)
    && (value.callKey === undefined || (typeof value.callKey === "string" && /^[a-f0-9]{64}$/.test(value.callKey)))
    && typeof value.fingerprint === "string" && /^[a-f0-9]{64}$/.test(value.fingerprint)
    && typeof value.createdAt === "number" && Number.isFinite(value.createdAt)
    && typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt);
}

function removeQuietly(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Another process may already have consumed or removed it.
  }
}

function loadActiveBindings(shadowDir: string): Array<{ file: string; record: BindingRecord }> {
  const dir = bindingsDir(shadowDir);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const now = Date.now();
  const active: Array<{ file: string; record: BindingRecord }> = [];
  for (const name of names) {
    const file = path.join(dir, name);
    if (name.includes(".tmp") || name.includes(".claim.")) {
      try {
        if (now - fs.statSync(file).mtimeMs > BINDING_TTL_MS * 2) removeQuietly(file);
      } catch { /* Already gone. */ }
      continue;
    }
    if (!name.endsWith(".json")) continue;
    let record: unknown;
    try {
      record = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      removeQuietly(file);
      continue;
    }
    if (!isBindingRecord(record) || record.expiresAt <= now) {
      removeQuietly(file);
      continue;
    }
    active.push({ file, record });
  }
  return active;
}

export function mcpTransportIdentity(meta: unknown): { conversationId?: string; callId?: string } {
  if (meta == null) return {};
  if (!isRecord(meta)) throw Error("Invalid MCP transport metadata");
  const scoped = meta["agy-live-compact"];
  if (scoped !== undefined && !isRecord(scoped)) throw Error("Invalid MCP transport metadata");
  const identity: { conversationId?: string; callId?: string } = {};
  for (const key of ["conversationId", "callId", "rootCallId", "parentCallId"] as const) {
    const top = meta[key];
    const nested = scoped?.[key];
    if (top !== undefined && nested !== undefined &&
        (typeof top !== "string" || typeof nested !== "string" || top.trim() !== nested.trim())) {
      throw Error("Conflicting MCP transport identity");
    }
    if (key !== "conversationId" && key !== "callId") continue;
    if (top === undefined && nested === undefined) continue;
    const id = cleanString(top !== undefined ? top : nested);
    // An explicitly invalid identity must not fall back to a pending
    // same-argument call in an unrelated session.
    if (!id || (key === "conversationId" && (!validId(id) || id === "__doctor__"))) {
      throw Error("Invalid MCP transport identity");
    }
    identity[key] = id;
  }
  return identity;
}

// Called from PreToolUse. Fail-open on I/O errors so hooks never break tool calls.
export function recordMcpBinding(shadowDir: string, input: PostToolUseInput): void {
  try {
    if (typeof shadowDir !== "string" || !shadowDir.trim() || !input) return;
    const conversationId = cleanString(input.conversationId);
    if (!conversationId || !validId(conversationId)) return;
    const extra = input as unknown as Record<string, unknown>;
    const toolCall = isRecord(extra.toolCall) ? extra.toolCall : undefined;
    const callId = cleanString(toolCall?.id ?? extra.callId ?? extra.toolCallId);
    const name = cleanString(toolCall?.name) ?? cleanString(input.toolName) ?? cleanString(extra.name);
    const args = parseArgsObject(toolCall?.args ?? toolCall?.arguments ?? extra.args ?? extra.arguments ?? extra.toolInput);
    if (!name || !args) return;
    const innerArgs = extractContextArgs(name, args);
    if (!innerArgs) return;
    const fingerprint = mcpBindingFingerprint(innerArgs);
    if (!fingerprint) return;

    const dir = bindingsDir(shadowDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    // A host call ID can be reused in another conversation, including a fork.
    const id = sha256(callId ? `call:${conversationId}:${callId}` : `fp:${fingerprint}:${conversationId}:${crypto.randomUUID()}`);
    const record: BindingRecord = {
      version: 1,
      id,
      conversationId,
      ...(callId ? { callKey: sha256(callId) } : {}),
      fingerprint,
      createdAt: now,
      expiresAt: now + BINDING_TTL_MS,
    };
    const target = path.join(dir, `${id}.json`);
    const tmp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(record), { encoding: "utf8", mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, target);
    } finally {
      removeQuietly(tmp);
    }
  } catch {
    // Recording is best-effort; resolveMcpBinding fails closed when absent.
  }
}

function consumeBinding(file: string): BindingRecord | undefined {
  const claim = `${file}.claim.${process.pid}.${crypto.randomUUID()}`;
  try {
    fs.renameSync(file, claim);
  } catch {
    return undefined; // Already consumed by another process.
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(claim, "utf8"));
    return isBindingRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  } finally {
    removeQuietly(claim);
  }
}

// Returns the bound conversationId and consumes the one-time binding, or
// undefined when no binding information matches. Throws on conflict/ambiguity.
export function resolveMcpBinding(
  shadowDir: string,
  args: Record<string, unknown>,
  meta: unknown,
): string | undefined {
  if (typeof shadowDir !== "string" || !shadowDir.trim()) return undefined;
  const identity = mcpTransportIdentity(meta);
  const fingerprint = mcpBindingFingerprint(args);
  const records = loadActiveBindings(shadowDir);

  let matched: Array<{ file: string; record: BindingRecord }> = [];
  if (identity.callId) {
    const callKey = sha256(identity.callId);
    const candidates = records.filter(entry => entry.record.callKey === callKey);
    if (candidates.length > 0) {
      const byCall = identity.conversationId
        ? candidates.filter(entry => entry.record.conversationId === identity.conversationId)
        : candidates;
      if (!byCall.length || new Set(byCall.map(entry => entry.record.conversationId)).size !== 1) {
        throw new Error("Conflicting MCP conversation binding for callId");
      }
      if (fingerprint) {
        const byArgs = byCall.filter(entry => entry.record.fingerprint === fingerprint);
        if (byArgs.length === 0) throw new Error("MCP arguments do not match bound callId");
        matched = byArgs;
      } else {
        matched = byCall;
      }
    }
  }

  if (matched.length === 0 && !identity.callId && fingerprint) {
    const pool = identity.conversationId
      ? records.filter(entry => entry.record.conversationId === identity.conversationId)
      : records;
    matched = pool.filter(entry => entry.record.fingerprint === fingerprint);
  }

  const distinct = new Map<string, { file: string; record: BindingRecord }>();
  for (const entry of matched) distinct.set(entry.record.id, entry);
  if (distinct.size === 0) return undefined;
  // Without a host conversation scope, multiple matches could belong to
  // different sessions and must refuse. Scoped by meta.conversationId they all
  // belong to the verified host session, so consume the oldest pending one.
  if (distinct.size > 1 && !identity.conversationId) {
    throw new Error("Ambiguous MCP binding: multiple pending calls match");
  }
  const sorted = [...distinct.values()].sort((a, b) => a.record.createdAt - b.record.createdAt);
  const selected = sorted[0]!;
  const claimed = consumeBinding(selected.file);
  if (!claimed || claimed.expiresAt <= Date.now() ||
      claimed.conversationId !== selected.record.conversationId ||
      claimed.fingerprint !== selected.record.fingerprint ||
      claimed.callKey !== selected.record.callKey) return undefined;
  return claimed.conversationId;
}
