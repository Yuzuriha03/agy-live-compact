import { literalHits, type ForkGrant, type ISpineStore } from "../storage/shadow-db.js";
import type { SearchMatchItem, ShadowBlobRecord } from "../types.js";

function hitKey(hit: SearchMatchItem): string {
  return hit.refId + ":" + hit.line + (hit.column ? ":" + hit.column : "");
}

export function inheritedMatches(
  store: ISpineStore,
  childId: string,
  queries: string[],
  local: SearchMatchItem[],
  cap = 20,
  publicTarget?: (blob: ShadowBlobRecord) => string | undefined
): SearchMatchItem[] {
  const limit = Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : 0;
  const results: SearchMatchItem[] = [];
  const seen = new Set<string>();

  for (const hit of local) {
    if (results.length >= limit) break;
    const key = hitKey(hit);
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(hit);
  }
  if (results.length >= limit) return results;

  const cleanQueries = [...new Set(queries.filter(query => query.trim()))].slice(0, 8);
  if (cleanQueries.length === 0) return results;

  const lineage = store.getForkLineage(childId);
  if (!lineage || lineage.grants.length === 0) return results;

  const grantsByRef = new Map<string, ForkGrant[]>();
  for (const grant of lineage.grants) {
    if (!grant.refId) continue;
    const grants = grantsByRef.get(grant.refId);
    if (grants) grants.push(grant);
    else grantsByRef.set(grant.refId, [grant]);
  }

  const localRefIds = new Set(local.map((hit) => hit.refId));
  const localConflict = new Map<string, boolean>();
  const hasLocalArchive = (refId: string): boolean => {
    const cached = localConflict.get(refId);
    if (cached !== undefined) return cached;
    let conflict = localRefIds.has(refId);
    if (!conflict) {
      try {
        conflict = store.getScopedBlob(refId, childId, false) !== undefined;
      } catch {
        conflict = true;
      }
    }
    localConflict.set(refId, conflict);
    return conflict;
  };

  for (const [refId, grants] of grantsByRef) {
    if (results.length >= limit) return results;
    // Only the vault can separate parent and child tool results by #S.
    // Without its resolver, preserve the storage-level collision guard.
    if (!(publicTarget && refId.startsWith("raw:")) && hasLocalArchive(refId)) continue;

    let blob: ReturnType<ISpineStore["getInheritedBlob"]>;
    try {
      blob = store.getInheritedBlob(childId, refId);
    } catch {
      continue;
    }
    if (!blob || blob.refId !== refId) continue;
    if (!grants.some((grant) => grant.ownerId === blob.conversationId)) continue;

    let target: string | undefined;
    for (const query of cleanQueries) {
      if (results.length >= limit) return results;
      const hits = literalHits(blob, query, limit);
      if (!hits.length) continue;
      const visibleId = grants[0]?.officialTarget ?? refId;
      target ??= publicTarget ? publicTarget(visibleId === refId ? blob : { ...blob, refId: visibleId }) : visibleId;
      if (!target) break;
      for (const hit of hits) {
        if (results.length >= limit) return results;
        hit.refId = target;
        const key = hitKey(hit);
        if (seen.has(key)) continue;
        seen.add(key);
        hit.rrfScore = Number((1 / (60 + results.length + 1)).toFixed(5));
        results.push(hit);
      }
    }
  }
  return results;
}
