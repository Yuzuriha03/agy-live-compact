export interface SqliteStatementLike {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

export interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

export interface OpenedSqlite {
  db: SqliteDatabaseLike;
  hasFts5: boolean;
}

/**
 * Dynamically loads Node's built-in `node:sqlite` (unflagged in Node >= 22.13 / 24 LTS / 26+).
 * Uses runtime symbol lookup (`sqlite.Database ?? sqlite.DatabaseSync`) so it compiles and runs
 * cleanly across Node 22, Node 24 (where `Database` named import throws), and Node 26.11+
 * (where `DatabaseSync` is deprecated in favor of `Database`).
 * Returns `null` on legacy Node (< 22.5) so the caller can gracefully degrade to FileSpineStore.
 */
export async function tryOpenNodeSqlite(dbPath: string): Promise<OpenedSqlite | null> {
  const modName = "node:sqlite";
  let sqlite: Record<string, unknown>;
  try {
    sqlite = await import(modName);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_UNKNOWN_BUILTIN_MODULE") return null;
    throw error;
  }
  const Ctor = (sqlite.Database ?? sqlite.DatabaseSync) as
    (new (p: string, opts: { timeout: number }) => SqliteDatabaseLike) | undefined;
  if (!Ctor) return null;

  // A second process can be switching the same new database to WAL. A lock
  // here must never split the conversation across SQLite and the JSON backend.
  const deadline = Date.now() + 5000;
  for (;;) {
    const db = new Ctor(dbPath, { timeout: 5000 });
    try {
      db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA temp_store = MEMORY;
        PRAGMA auto_vacuum = INCREMENTAL;
      `);
      const probe = db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS fts5_ok").get();
      return { db, hasFts5: Number(probe?.fts5_ok) === 1 };
    } catch (error) {
      db.close();
      const code = (error as { errcode?: number }).errcode;
      if ((code !== 5 && code !== 6) || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  }
}

/**
 * Escapes arbitrary code/log strings (such as `error[E0308]:` or `127.0.0.1:8080`)
 * into a safe SQLite FTS5 phrase query `"..."`.
 */
export function toFts5PhraseQuery(rawQuery: string): string {
  const cleaned = rawQuery.replace(/\u0000/g, "").trim();
  if (!cleaned) return '""';
  return `"${cleaned.replace(/"/g, '""')}"`;
}
