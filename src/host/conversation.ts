import { sha256Hex } from "../cutter/encoding.js";
import { normalizeContentForFingerprint } from "../economics/penro-fold.js";
import type { ISpineStore } from "../storage/shadow-db.js";
import type { DualProtocolGeminiPayload, GeminiContent } from "../types.js";

/**
 * Code Assist envelope identities come only from the JSON body and local store.
 * Subscription CLI streamGenerateContent requests do not carry an
 * X-Aicode-Conversation-Id header, so headers are never consulted here.
 *
 * Normal agent turns emit requestId = "agent/<hookUuid>/<n>/<requestUuid>/<n>"
 * with requestType = "agent". Only the first UUID is the Hook conversation ID;
 * the second UUID identifies one HTTP request. A checkpoint for a known
 * conversation can also carry the same UUID in a different request shape.
 */
const UUID_HEX_SOURCE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CODE_ASSIST_REQUEST_RE = new RegExp(
  "^(agent|checkpoint)/(" + UUID_HEX_SOURCE + ")/[0-9]+/" + UUID_HEX_SOURCE + "/[0-9]+$",
  "i"
);
const LEADING_REQUEST_UUID_RE = new RegExp(
  "^(?:[A-Za-z][A-Za-z0-9_-]*/)?(" + UUID_HEX_SOURCE + ")(?:/|$)"
);
const VALID_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const SAFE_CALL_ID_RE = /^[A-Za-z0-9_|:.-]{1,256}$/;
const SHADOW_INGRESS_RE = /\[shadow:ingress:([^\]\s]+)\]/g;
const LEGACY_INGRESS_SESSION_RE =
  /\[live-compact-ingress\]\s+ref=ingress:([^\s\]]+)\s+session=([A-Za-z0-9_.:-]+)/g;
const RESERVED_SESSION_IDS = new Set([
  "__doctor__",
  "default-session",
  "session-empty",
  "stand-down",
]);

function isValidSessionIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    VALID_SESSION_ID_RE.test(value) &&
    !RESERVED_SESSION_IDS.has(value) &&
    !value.includes("..")
  );
}

/** Follow short alias chains to a fixed point without looping on cycles. */
function resolveCanonical(store: ISpineStore, rawId: string): string {
  let current = rawId;
  const seen = new Set<string>([rawId]);
  for (let hop = 0; hop < 8; hop++) {
    const next = store.resolveCanonicalSessionId(current);
    if (!next || next === current || seen.has(next)) return next || current;
    seen.add(next);
    current = next;
  }
  return current;
}

function contentHashKey(project: unknown, first: GeminiContent): string {
  const projectPrefix = typeof project === "string" && project ? `${project}:` : "";
  const fingerprint = sha256Hex(
    JSON.stringify({ role: first.role, parts: first.parts })
  ).slice(0, 24);
  return `conv-${sha256Hex(projectPrefix + fingerprint).slice(0, 16)}`;
}

function conversationHashes(project: unknown, contents: GeminiContent[]) {
  for (const first of contents) {
    const normalized = normalizeContentForFingerprint(first);
    // A leading standalone settings message is shared by unrelated tasks.
    // Neither its raw text nor its empty normalized form identifies a session.
    if (normalized !== first && normalized.parts.every(p => p.text === "" && Object.keys(p).length === 1)) continue;
    const hashKey = contentHashKey(project, normalized);
    const rawHashKey = first === normalized ? hashKey : contentHashKey(project, first);
    return { hashKey, rawHashKey };
  }
  return { hashKey: "session-empty", rawHashKey: "session-empty" };
}

function canonicalExplicitId(raw: unknown, store: ISpineStore): string | undefined {
  if (!isValidSessionIdentifier(raw)) return undefined;
  const canonical = resolveCanonical(store, raw);
  return isValidSessionIdentifier(canonical) ? canonical : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

interface ForkLineageHint {
  isFork: boolean;
  parentIds: string[];
}

function forkLineageHint(payload: DualProtocolGeminiPayload): ForkLineageHint {
  const inner =
    payload.request && typeof payload.request === "object"
      ? (payload.request as Record<string, unknown>)
      : {};
  const parentIds = [
    payload.parentConversationId,
    payload.parent_conversation_id,
    inner.parentConversationId,
    inner.parent_conversation_id,
  ]
    .map(nonEmptyString)
    .filter((value): value is string => value !== undefined);
  const marked =
    payload.fork === true ||
    payload.isFork === true ||
    payload.is_fork === true ||
    payload.forked === true ||
    inner.fork === true ||
    inner.isFork === true ||
    inner.is_fork === true ||
    inner.forked === true;
  return { isFork: parentIds.length > 0 || marked, parentIds };
}

// A forked child must never inherit the parent's canonical identity through
// explicit parent IDs, parent-bound hash aliases, Hook requestId or tool-result
// pointers. Only a non-conflicting explicit child ID identifies the child.
function resolveForkChildKey(
  payload: DualProtocolGeminiPayload,
  store: ISpineStore,
  parentIds: string[]
): string {
  const childCanonical =
    canonicalExplicitId(payload.conversation_id, store) ??
    canonicalExplicitId(payload.session_id, store);
  if (!childCanonical) return "session-empty";

  const parentCanonicals = new Set<string>();
  for (const rawParent of parentIds) {
    parentCanonicals.add(rawParent);
    parentCanonicals.add(resolveCanonical(store, rawParent));
  }
  if (parentCanonicals.has(childCanonical)) return "session-empty";
  return childCanonical;
}

/**
 * Bind an alias without redundant writes or destructive merges:
 * - existing aliases pointing at canonicalId (or already chained to it) are no-ops;
 * - aliases pointing at a different session are left untouched;
 * - unbound keys with their own active state are not merged into another session.
 */
function bindSessionAliasSafely(
  store: ISpineStore,
  aliasKey: string,
  canonicalId: string
): void {
  if (!aliasKey || aliasKey === canonicalId) return;
  const immediateTarget = store.resolveCanonicalSessionId(aliasKey);
  if (immediateTarget !== aliasKey) return;
  // A legacy hash may own an archive before it has any session_state row.
  if (store.hasSession(aliasKey)) return;
  store.bindSessionAlias(aliasKey, canonicalId);
}

function extractCodeAssistHookConversationId(
  payload: DualProtocolGeminiPayload,
  store: ISpineStore
): string | undefined {
  if (typeof payload.requestId !== "string") return undefined;
  const requestId = payload.requestId.trim();

  const structured = CODE_ASSIST_REQUEST_RE.exec(requestId);
  if (structured) {
    if (payload.requestType !== undefined && payload.requestType !== structured[1]) return undefined;
    return resolveCanonical(store, structured[2]!.toLowerCase());
  }
  if (/^agent\//i.test(requestId)) return undefined;

  // Fallback for non-"agent/" shapes such as /compact: only a leading structured
  // UUID segment is considered, and only after the store proves this session
  // already exists. Never scan later path segments for per-request UUIDs.
  const leading = LEADING_REQUEST_UUID_RE.exec(requestId)?.[1]?.toLowerCase();
  if (!leading) return undefined;
  const canonical = resolveCanonical(store, leading);
  if (!isValidSessionIdentifier(canonical)) return undefined;
  if (canonical !== leading || store.hasSession(canonical)) {
    return canonical;
  }
  return undefined;
}

interface ParsedIngressPointer {
  refId: string;
  convHint?: string;
}

function parseIngressTarget(rawTarget: string): ParsedIngressPointer | undefined {
  const atIdx = rawTarget.indexOf("@");
  const convHint = rawTarget.match(/@conv:([A-Za-z0-9_.:-]+)/)?.[1];
  let head = atIdx >= 0 ? rawTarget.slice(0, atIdx) : rawTarget;
  head = head.replace(/#L\d+(?:-L?\d+)?$/i, "");
  if (head.endsWith(":catalog")) head = head.slice(0, -":catalog".length);
  if (!SAFE_CALL_ID_RE.test(head)) return undefined;
  const refId = head.startsWith("ingress:") ? head : `ingress:${head}`;
  return {
    refId,
    ...(convHint && isValidSessionIdentifier(convHint) ? { convHint } : {}),
  };
}

function verifyPointerOwner(
  store: ISpineStore,
  refId: string,
  convHint?: string
): string | undefined {
  if (convHint) {
    const hinted = resolveCanonical(store, convHint);
    if (
      isValidSessionIdentifier(hinted) &&
      store.getScopedBlob(refId, hinted, false)
    ) {
      return hinted;
    }
  }
  const uniqueOwner = store.findConversationByRef(refId);
  if (uniqueOwner && isValidSessionIdentifier(uniqueOwner)) {
    const canonical = resolveCanonical(store, uniqueOwner);
    if (store.getScopedBlob(refId, canonical, false)) return canonical;
  }
  return undefined;
}

/**
 * Inspect tool results (functionResponse parts) for ingress pointers. User text
 * and functionCall args are ignored so quoted pointers cannot hijack a session.
 * Verified pointers must all agree on one canonical owner.
 */
function resolveVerifiedPointerOwner(
  contents: GeminiContent[],
  store: ISpineStore
): string | undefined {
  const owners = new Set<string>();
  for (const msg of contents) {
    if (!Array.isArray(msg.parts)) continue;
    for (const part of msg.parts) {
      if (!part.functionResponse || typeof part.functionResponse !== "object") continue;
      let serialized: string;
      try {
        serialized = JSON.stringify(part.functionResponse);
      } catch {
        continue;
      }
      for (const match of serialized.matchAll(SHADOW_INGRESS_RE)) {
        const parsed = match[1] ? parseIngressTarget(match[1]) : undefined;
        if (!parsed) continue;
        const owner = verifyPointerOwner(store, parsed.refId, parsed.convHint);
        if (owner) owners.add(owner);
      }
      for (const match of serialized.matchAll(LEGACY_INGRESS_SESSION_RE)) {
        const [, callId, claimedSession] = match;
        if (!callId || !isValidSessionIdentifier(claimedSession)) continue;
        const canonicalClaimed = resolveCanonical(store, claimedSession);
        if (store.getScopedBlob(`ingress:${callId}`, canonicalClaimed, false)) {
          owners.add(canonicalClaimed);
        }
      }
    }
  }
  return owners.size === 1 ? [...owners][0] : undefined;
}

// request.sessionId belongs to the client and can span unrelated conversations.
// Only explicit top-level IDs, the Hook UUID and verified archive owners bind.
export function resolveAndBindConversationKey(
  payload: DualProtocolGeminiPayload,
  contents: GeminiContent[],
  store: ISpineStore
): string {
  const safeContents = Array.isArray(contents) ? contents : [];
  const lineage = forkLineageHint(payload);
  if (lineage.isFork) {
    return resolveForkChildKey(payload, store, lineage.parentIds);
  }
  const { hashKey, rawHashKey } = conversationHashes(payload.project, safeContents);
  const canonical =
    canonicalExplicitId(payload.conversation_id, store) ??
    canonicalExplicitId(payload.session_id, store) ??
    extractCodeAssistHookConversationId(payload, store) ??
    resolveVerifiedPointerOwner(safeContents, store);
  if (hashKey === "session-empty") return canonical ?? hashKey;
  if (!canonical) {
    if (
      rawHashKey !== hashKey &&
      (store.resolveCanonicalSessionId(rawHashKey) !== rawHashKey || store.hasSession(rawHashKey))
    ) {
      return resolveCanonical(store, rawHashKey);
    }
    return resolveCanonical(store, hashKey);
  }
  bindSessionAliasSafely(store, hashKey, canonical);
  if (rawHashKey !== hashKey) bindSessionAliasSafely(store, rawHashKey, canonical);
  return canonical;
}
