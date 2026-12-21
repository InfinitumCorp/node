// node:sqlite adapter for local runs and tests. Never imported by the Worker.
import { DatabaseSync } from "node:sqlite";
import type { Sql } from "./sql.ts";

const open = new Set<DatabaseSync>();

/** Close every database opened by nodeSqlite (file handles block deleting the file on Windows). */
export function closeAllNodeSqlite(): void {
  for (const db of open) { try { db.close(); } catch { /* already closed */ } }
  open.clear();
}

export function nodeSqlite(path = ":memory:"): Sql {
  const db = new DatabaseSync(path);
  open.add(db);
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  const args = (a: unknown[]) => a.map((x) => (x === undefined ? null : x)) as never[];
  return {
    async run(sql, ...a) { db.prepare(sql).run(...args(a)); },
    async get(sql, ...a) { return db.prepare(sql).get(...args(a)) as never; },
    async all(sql, ...a) { return db.prepare(sql).all(...args(a)) as never; },
    // D1's batch() is atomic; match it so a failing statement leaves nothing half-applied.
    async batch(statements) {
      db.exec("BEGIN");
      try { for (const s of statements) db.exec(s); db.exec("COMMIT"); }
      catch (e) {
        // SQLite may already have rolled back (e.g. a statement ended the transaction); never let that mask the real error.
        if (db.isTransaction) { try { db.exec("ROLLBACK"); } catch { /* keep the original error */ } }
        throw e;
      }
    },
  };
}
