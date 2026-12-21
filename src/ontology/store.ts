/**
 * Ontology instance store: objects and links that conform to the types in an OntologyRegistry,
 * persisted through the repo's Sql surface (Cloudflare D1 in production, node:sqlite locally/tests).
 *
 * - Writes are validated against the registry (types, required properties, primary key).
 * - Links are checked against their LinkType: source/target object types and cardinality.
 * - Reads: get, filtered search, neighbours and bounded multi-hop path search.
 */
import type { Sql } from "../sql.ts";
import type { OntologyRegistry, LinkType } from "./registry.ts";

export const ONTOLOGY_SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS ontology_objects (type_id TEXT NOT NULL, pk TEXT NOT NULL, schema_version INTEGER NOT NULL,
    data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (type_id, pk))`,
  `CREATE TABLE IF NOT EXISTS ontology_links (link_type_id TEXT NOT NULL, source_pk TEXT NOT NULL, target_pk TEXT NOT NULL,
    created_at INTEGER NOT NULL, PRIMARY KEY (link_type_id, source_pk, target_pk))`,
  `CREATE INDEX IF NOT EXISTS ontology_links_by_source ON ontology_links(source_pk)`,
  `CREATE INDEX IF NOT EXISTS ontology_links_by_target ON ontology_links(target_pk)`,
];

export interface StoredObject {
  typeId: string;
  pk: string;
  schemaVersion: number;
  data: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface StoredLink {
  linkTypeId: string;
  sourcePk: string;
  targetPk: string;
  createdAt: number;
}

/** A filter on one property: a bare value means equality. */
export type FilterValue =
  | string | number | boolean | null
  | { eq?: unknown; ne?: unknown; gt?: number; gte?: number; lt?: number; lte?: number; in?: unknown[]; contains?: string };

export interface SearchOptions {
  where?: Record<string, FilterValue>;
  limit?: number;
  offset?: number;
  orderBy?: string;
  desc?: boolean;
}

export type Direction = "out" | "in" | "both";

export interface Neighbour {
  linkTypeId: string;
  direction: "out" | "in";
  object: StoredObject;
}

export interface PathStep {
  typeId: string;
  pk: string;
  /** Link used to reach this step; absent on the start node. */
  via?: { linkTypeId: string; direction: "out" | "in" };
}

export class OntologyError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "OntologyError";
  }
}

const MAX_DEPTH = 6;
const MAX_LIMIT = 1000;

type Row = { type_id: string; pk: string; schema_version: number; data: string; created_at: number; updated_at: number };
const fromRow = (r: Row): StoredObject => ({
  typeId: r.type_id, pk: r.pk, schemaVersion: r.schema_version, data: JSON.parse(r.data),
  createdAt: r.created_at, updatedAt: r.updated_at,
});

function matches(value: unknown, f: FilterValue): boolean {
  if (f === null || typeof f !== "object") return value === f;
  if ("eq" in f && value !== f.eq) return false;
  if ("ne" in f && value === f.ne) return false;
  if (f.gt !== undefined && !(typeof value === "number" && value > f.gt)) return false;
  if (f.gte !== undefined && !(typeof value === "number" && value >= f.gte)) return false;
  if (f.lt !== undefined && !(typeof value === "number" && value < f.lt)) return false;
  if (f.lte !== undefined && !(typeof value === "number" && value <= f.lte)) return false;
  if (f.in !== undefined && !f.in.includes(value)) return false;
  if (f.contains !== undefined && !(typeof value === "string" && value.includes(f.contains))) return false;
  return true;
}

export class OntologyStore {
  registry: OntologyRegistry;
  sql: Sql;
  now: () => number;

  constructor(registry: OntologyRegistry, sql: Sql, now: () => number = Date.now) {
    this.registry = registry;
    this.sql = sql;
    this.now = now;
  }

  async init(): Promise<void> {
    await this.sql.batch(ONTOLOGY_SCHEMA);
  }

  private objectType(typeId: string) {
    const t = this.registry.getObjectType(typeId);
    if (!t) throw new OntologyError("unknown_type", `Unknown object type: ${typeId}`);
    return t;
  }

  private linkType(linkTypeId: string): LinkType {
    const l = this.registry.getLinkType(linkTypeId);
    if (!l) throw new OntologyError("unknown_link_type", `Unknown link type: ${linkTypeId}`);
    return l;
  }

  /** Validate and insert or replace an object. Returns the stored object. */
  async putObject(typeId: string, data: Record<string, unknown>): Promise<StoredObject> {
    const type = this.objectType(typeId);
    if (type.deprecated) throw new OntologyError("deprecated_type", `Object type ${typeId} is deprecated; writes are refused`);
    const pkVal = data[type.primaryKey];
    if (typeof pkVal !== "string" && typeof pkVal !== "number") {
      throw new OntologyError("missing_primary_key", `Missing primary key ${type.primaryKey} for ${typeId}`);
    }
    const unknown = Object.keys(data).filter((k) => !(k in type.properties) && k !== type.primaryKey);
    if (unknown.length) throw new OntologyError("unknown_property", `Unknown properties for ${typeId}: ${unknown.join(", ")}`);
    const v = this.registry.validateObject(typeId, data);
    if (!v.valid) throw new OntologyError("invalid_object", v.errors.join("; "));
    const pk = String(pkVal);
    const at = this.now();
    const existing = await this.getObject(typeId, pk);
    const createdAt = existing ? existing.createdAt : at;
    await this.sql.run(
      `INSERT INTO ontology_objects (type_id, pk, schema_version, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(type_id, pk) DO UPDATE SET schema_version = excluded.schema_version, data = excluded.data, updated_at = excluded.updated_at`,
      typeId, pk, type.schemaVersion, JSON.stringify(data), createdAt, at,
    );
    return { typeId, pk, schemaVersion: type.schemaVersion, data: { ...data }, createdAt, updatedAt: at };
  }

  async getObject(typeId: string, pk: string): Promise<StoredObject | undefined> {
    const r = await this.sql.get<Row>(`SELECT * FROM ontology_objects WHERE type_id = ? AND pk = ?`, typeId, pk);
    return r ? fromRow(r) : undefined;
  }

  /** Delete an object and every link that touches it. Returns true if it existed. */
  async deleteObject(typeId: string, pk: string): Promise<boolean> {
    const existing = await this.getObject(typeId, pk);
    if (!existing) return false;
    for (const lt of this.registry.listLinkTypes()) {
      if (lt.sourceTypeId === typeId) await this.sql.run(`DELETE FROM ontology_links WHERE link_type_id = ? AND source_pk = ?`, lt.id, pk);
      if (lt.targetTypeId === typeId) await this.sql.run(`DELETE FROM ontology_links WHERE link_type_id = ? AND target_pk = ?`, lt.id, pk);
    }
    await this.sql.run(`DELETE FROM ontology_objects WHERE type_id = ? AND pk = ?`, typeId, pk);
    return true;
  }

  /** Filtered search over one object type. */
  async search(typeId: string, opts: SearchOptions = {}): Promise<StoredObject[]> {
    return (await this.searchPage(typeId, opts)).objects;
  }

  /** Like search, but also reports the total number of matches (before offset/limit) for pagination. */
  async searchPage(typeId: string, opts: SearchOptions = {}): Promise<{ objects: StoredObject[]; total: number; offset: number; limit: number }> {
    const type = this.objectType(typeId);
    const where = opts.where ?? {};
    for (const k of Object.keys(where)) {
      if (!(k in type.properties) && k !== type.primaryKey) throw new OntologyError("unknown_property", `Cannot filter ${typeId} on unknown property ${k}`);
    }
    const rows = await this.sql.all<Row>(`SELECT * FROM ontology_objects WHERE type_id = ? ORDER BY pk`, typeId);
    let out = rows.map(fromRow).filter((o) => Object.entries(where).every(([k, f]) => matches(o.data[k], f)));
    if (opts.orderBy) {
      const key = opts.orderBy;
      const sign = opts.desc ? -1 : 1;
      out.sort((a, b) => {
        const x = a.data[key] as never, y = b.data[key] as never;
        if (x === y) return a.pk < b.pk ? -1 : a.pk > b.pk ? 1 : 0;
        if (x === undefined || x === null) return 1;
        if (y === undefined || y === null) return -1;
        return (x < y ? -1 : 1) * sign;
      });
    }
    const offset = Math.max(0, opts.offset ?? 0);
    const limit = Math.min(MAX_LIMIT, Math.max(0, opts.limit ?? 100));
    return { objects: out.slice(offset, offset + limit), total: out.length, offset, limit };
  }

  /** Create a link, enforcing endpoint existence, types and cardinality. Idempotent for an identical link. */
  async link(linkTypeId: string, sourcePk: string, targetPk: string): Promise<StoredLink> {
    const lt = this.linkType(linkTypeId);
    if (lt.deprecated) throw new OntologyError("deprecated_link_type", `Link type ${linkTypeId} is deprecated; writes are refused`);
    if (!(await this.getObject(lt.sourceTypeId, sourcePk))) {
      throw new OntologyError("missing_endpoint", `Source ${lt.sourceTypeId}:${sourcePk} does not exist`);
    }
    if (!(await this.getObject(lt.targetTypeId, targetPk))) {
      throw new OntologyError("missing_endpoint", `Target ${lt.targetTypeId}:${targetPk} does not exist`);
    }
    if (lt.sourceTypeId === lt.targetTypeId && sourcePk === targetPk) {
      throw new OntologyError("self_link", `Link ${linkTypeId} cannot connect ${sourcePk} to itself`);
    }
    const existing = await this.sql.get<{ created_at: number }>(
      `SELECT created_at FROM ontology_links WHERE link_type_id = ? AND source_pk = ? AND target_pk = ?`, linkTypeId, sourcePk, targetPk);
    if (existing) return { linkTypeId, sourcePk, targetPk, createdAt: existing.created_at };

    // one-to-*: a target has at most one source. *-to-one: a source has at most one target.
    if (lt.cardinality === "one-to-one" || lt.cardinality === "one-to-many") {
      const c = await this.sql.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ontology_links WHERE link_type_id = ? AND target_pk = ?`, linkTypeId, targetPk);
      if ((c?.n ?? 0) > 0) throw new OntologyError("cardinality", `${lt.targetTypeId}:${targetPk} already has a ${linkTypeId} source (${lt.cardinality})`);
    }
    if (lt.cardinality === "one-to-one" || lt.cardinality === "many-to-one") {
      const c = await this.sql.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ontology_links WHERE link_type_id = ? AND source_pk = ?`, linkTypeId, sourcePk);
      if ((c?.n ?? 0) > 0) throw new OntologyError("cardinality", `${lt.sourceTypeId}:${sourcePk} already has a ${linkTypeId} target (${lt.cardinality})`);
    }
    const at = this.now();
    await this.sql.run(`INSERT INTO ontology_links (link_type_id, source_pk, target_pk, created_at) VALUES (?, ?, ?, ?)`, linkTypeId, sourcePk, targetPk, at);
    return { linkTypeId, sourcePk, targetPk, createdAt: at };
  }

  async unlink(linkTypeId: string, sourcePk: string, targetPk: string): Promise<boolean> {
    this.linkType(linkTypeId);
    const had = await this.sql.get(`SELECT 1 AS x FROM ontology_links WHERE link_type_id = ? AND source_pk = ? AND target_pk = ?`, linkTypeId, sourcePk, targetPk);
    if (!had) return false;
    await this.sql.run(`DELETE FROM ontology_links WHERE link_type_id = ? AND source_pk = ? AND target_pk = ?`, linkTypeId, sourcePk, targetPk);
    return true;
  }

  async listLinks(linkTypeId: string): Promise<StoredLink[]> {
    this.linkType(linkTypeId);
    const rows = await this.sql.all<{ source_pk: string; target_pk: string; created_at: number }>(
      `SELECT source_pk, target_pk, created_at FROM ontology_links WHERE link_type_id = ? ORDER BY source_pk, target_pk`, linkTypeId);
    return rows.map((r) => ({ linkTypeId, sourcePk: r.source_pk, targetPk: r.target_pk, createdAt: r.created_at }));
  }

  /** Raw adjacency for one object (without loading neighbour bodies). */
  private async edges(typeId: string, pk: string, direction: Direction, linkTypeId?: string) {
    const out: { linkTypeId: string; direction: "out" | "in"; typeId: string; pk: string }[] = [];
    for (const lt of this.registry.listLinkTypes()) {
      if (linkTypeId && lt.id !== linkTypeId) continue;
      if (direction !== "in" && lt.sourceTypeId === typeId) {
        const rows = await this.sql.all<{ target_pk: string }>(
          `SELECT target_pk FROM ontology_links WHERE link_type_id = ? AND source_pk = ? ORDER BY target_pk`, lt.id, pk);
        for (const r of rows) out.push({ linkTypeId: lt.id, direction: "out", typeId: lt.targetTypeId, pk: r.target_pk });
      }
      if (direction !== "out" && lt.targetTypeId === typeId) {
        const rows = await this.sql.all<{ source_pk: string }>(
          `SELECT source_pk FROM ontology_links WHERE link_type_id = ? AND target_pk = ? ORDER BY source_pk`, lt.id, pk);
        for (const r of rows) out.push({ linkTypeId: lt.id, direction: "in", typeId: lt.sourceTypeId, pk: r.source_pk });
      }
    }
    return out;
  }

  /** Objects one hop away. */
  async neighbours(typeId: string, pk: string, opts: { direction?: Direction; linkTypeId?: string } = {}): Promise<Neighbour[]> {
    this.objectType(typeId);
    if (opts.linkTypeId) this.linkType(opts.linkTypeId);
    const result: Neighbour[] = [];
    for (const e of await this.edges(typeId, pk, opts.direction ?? "both", opts.linkTypeId)) {
      const object = await this.getObject(e.typeId, e.pk);
      if (object) result.push({ linkTypeId: e.linkTypeId, direction: e.direction, object });
    }
    return result;
  }

  /**
   * Every object reachable within maxDepth hops (BFS, each object visited once), with its hop distance.
   * Depth is capped at MAX_DEPTH so an agent cannot walk the whole graph by accident.
   */
  async reachable(typeId: string, pk: string, opts: { maxDepth?: number; direction?: Direction; linkTypeIds?: string[] } = {}) {
    this.objectType(typeId);
    const depth = Math.min(MAX_DEPTH, Math.max(1, opts.maxDepth ?? 2));
    const key = (t: string, p: string) => `${t}\u0000${p}`;
    const seen = new Set([key(typeId, pk)]);
    const found: { typeId: string; pk: string; depth: number }[] = [];
    let frontier = [{ typeId, pk }];
    for (let d = 1; d <= depth && frontier.length; d++) {
      const next: { typeId: string; pk: string }[] = [];
      for (const n of frontier) {
        for (const e of await this.edges(n.typeId, n.pk, opts.direction ?? "both")) {
          if (opts.linkTypeIds && !opts.linkTypeIds.includes(e.linkTypeId)) continue;
          const k = key(e.typeId, e.pk);
          if (seen.has(k)) continue;
          seen.add(k);
          found.push({ typeId: e.typeId, pk: e.pk, depth: d });
          next.push({ typeId: e.typeId, pk: e.pk });
        }
      }
      frontier = next;
    }
    return found;
  }

  /** Shortest path between two objects within maxDepth hops, or undefined. */
  async shortestPath(from: { typeId: string; pk: string }, to: { typeId: string; pk: string },
    opts: { maxDepth?: number; direction?: Direction } = {}): Promise<PathStep[] | undefined> {
    this.objectType(from.typeId);
    this.objectType(to.typeId);
    const depth = Math.min(MAX_DEPTH, Math.max(1, opts.maxDepth ?? 4));
    const key = (t: string, p: string) => `${t}\u0000${p}`;
    const target = key(to.typeId, to.pk);
    const start: PathStep = { typeId: from.typeId, pk: from.pk };
    if (key(from.typeId, from.pk) === target) return [start];
    const prev = new Map<string, { parent: string; step: PathStep }>();
    const seen = new Set([key(from.typeId, from.pk)]);
    let frontier: PathStep[] = [start];
    for (let d = 1; d <= depth && frontier.length; d++) {
      const next: PathStep[] = [];
      for (const n of frontier) {
        const nk = key(n.typeId, n.pk);
        for (const e of await this.edges(n.typeId, n.pk, opts.direction ?? "both")) {
          const k = key(e.typeId, e.pk);
          if (seen.has(k)) continue;
          seen.add(k);
          const step: PathStep = { typeId: e.typeId, pk: e.pk, via: { linkTypeId: e.linkTypeId, direction: e.direction } };
          prev.set(k, { parent: nk, step });
          if (k === target) {
            const path: PathStep[] = [step];
            let cur = nk;
            while (prev.has(cur)) {
              const p = prev.get(cur)!;
              path.unshift(p.step);
              cur = p.parent;
            }
            path.unshift(start);
            return path;
          }
          next.push(step);
        }
      }
      frontier = next;
    }
    return undefined;
  }
}
