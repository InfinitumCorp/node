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
    async batch(statements) { for (const s of statements) db.exec(s); },
  };
}
