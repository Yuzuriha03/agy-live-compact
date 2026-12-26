import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";
import type { ShadowBlobRecord } from "../types.js";

export { sessionDir } from "../upstream/shadow.js";

// Only shadow-search.js imports these two IO functions. The directory is
// deliberately invalid on disk, even if the host bindings are absent.
const directory = resolve("\0shadow-record");
const current = new AsyncLocalStorage<{
  file: { path: string; sessionKey: string; size: number };
  body: string;
}>();

export function withSearchRecord<T>(record: ShadowBlobRecord, body: string, search: (dir: string) => T): T {
  const file = { path: record.refId, sessionKey: record.conversationId, size: record.byteLen };
  return current.run({ file, body }, search, directory);
}

export function listPluginShadows(dir: string) {
  const scope = current.getStore();
  return scope && dir === directory ? [scope.file] : [];
}

export function readFileSync(file: string, encoding: string): string {
  const scope = current.getStore();
  if (!scope || file !== scope.file.path || encoding !== "utf8") throw Error("Unknown or unavailable session archive");
  // The real cut header has already been stripped. Escape user-authored
  // header lines in the search view with a byte excluded from stored text.
  return scope.body.includes("# spine-session ")
    ? scope.body.replace(/(^|\n)(?=# spine-session )/g, "$1\0")
    : scope.body;
}
