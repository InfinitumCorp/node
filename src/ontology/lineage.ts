/**
 * Lineage and provenance graph for the ontology (Unity Catalog style).
 *
 * Nodes are addressed by a kind-prefixed id:
 *   source:<name>        upstream system or table (e.g. source:d1.health_checks)
 *   transform:<name>     a job or function that reshapes data
 *   object:<TypeId>      an ontology object type
 *   field:<TypeId>.<prop> one property (column) of an object type
 *   link:<LinkTypeId>    an ontology link type
 *   metric:<MetricId>    a governed metric
 *   action:<ActionId>    a governed action type
 *   consumer:<name>      a dashboard, report, API route or export
 *   agent:<name>         an AI agent or tool that reads the ontology
 *
 * Edges are directed "flows into" relations (upstream -> downstream) and must form a DAG.
 * object/field/link/metric/action ids are checked against the registry, so lineage cannot point at
 * things that are not governed. Everything is persisted through the repo's Sql surface (D1 / node:sqlite).
 */
import type { Sql } from "../sql.ts";
import type { OntologyRegistry } from "./registry.ts";
import { OntologyError } from "./store.ts";
import { compileMetric } from "./metrics.ts";

export const LINEAGE_KINDS = ["source", "transform", "object", "field", "link", "metric", "action", "consumer", "agent"] as const;
export type LineageKind = (typeof LINEAGE_KINDS)[number];

export const LINEAGE_SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS ontology_lineage_nodes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL,
    meta TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ontology_lineage_edges (from_id TEXT NOT NULL, to_id TEXT NOT NULL, relation TEXT NOT NULL,
    recorded_by TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (from_id, to_id))`,
  `CREATE INDEX IF NOT EXISTS ontology_lineage_by_to ON ontology_lineage_edges(to_id)`,
];

export interface LineageNode {
  id: string;
  kind: LineageKind;
  name: string;
  meta: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface LineageEdge {
  from: string;
  to: string;
  relation: string;
  recordedBy: string;
  createdAt: number;
}

export interface ImpactEntry {
  node: LineageNode;
  /** Hops from the nearest analysed root. */
  depth: number;
  /** One shortest path from a root to this node (ids, root first). */
  path: string[];
}

export interface ImpactReport {
  root: string;
  /** Roots actually analysed: the node itself plus, for an object, each of its fields. */
  roots: string[];
  total: number;
  truncated: boolean;
  byKind: Partial<Record<LineageKind, string[]>>;
  entries: ImpactEntry[];
}

const MAX_DEPTH = 32;
const MAX_NODES = 5000;
const ID_RE = /^(source|transform|object|field|link|metric|action|consumer|agent):[A-Za-z0-9_.\-\/]{1,200}$/;
const RELATION_RE = /^[a-z_]{1,40}$/;

type NodeRow = { id: string; kind: string; name: string; meta: string; created_at: number; updated_at: number };
type EdgeRow = { from_id: string; to_id: string; relation: string; recorded_by: string; created_at: number };
const nodeFrom = (r: NodeRow): LineageNode => ({
  id: r.id, kind: r.kind as LineageKind, name: r.name, meta: JSON.parse(r.meta), createdAt: r.created_at, updatedAt: r.updated_at,
});
const edgeFrom = (r: EdgeRow): LineageEdge => ({
  from: r.from_id, to: r.to_id, relation: r.relation, recordedBy: r.recorded_by, createdAt: r.created_at,
});

export const kindOf = (id: string): LineageKind => id.slice(0, id.indexOf(":")) as LineageKind;

export class LineageGraph {
  registry: OntologyRegistry;
  sql: Sql;
  now: () => number;

  constructor(registry: OntologyRegistry, sql: Sql, now: () => number = Date.now) {
    this.registry = registry;
    this.sql = sql;
    this.now = now;
  }

  async init(): Promise<void> {
    await this.sql.batch(LINEAGE_SCHEMA);
  }

  /** Check that an id is well-formed and, for governed kinds, refers to something in the registry. */
  private checkId(id: string): LineageKind {
    if (typeof id !== "string" || !ID_RE.test(id)) throw new OntologyError("invalid_lineage_id", `Invalid lineage id: ${String(id)}`);
    const kind = kindOf(id);
    const ref = id.slice(kind.length + 1);
    const missing = (what: string) => new OntologyError("unknown_lineage_ref", `Lineage ${kind} refers to unknown ${what}: ${ref}`);
    switch (kind) {
      case "object":
        if (!this.registry.getObjectType(ref)) throw missing("object type");
        break;
      case "field": {
        const dot = ref.indexOf(".");
        const type = dot > 0 ? this.registry.getObjectType(ref.slice(0, dot)) : undefined;
        const prop = ref.slice(dot + 1);
        if (!type || !(prop in type.properties || prop === type.primaryKey)) throw missing("field");
        break;
      }
      case "link":
        if (!this.registry.getLinkType(ref)) throw missing("link type");
        break;
      case "metric":
        if (!this.registry.getMetricDefinition(ref)) throw missing("metric");
        break;
      case "action":
        if (!this.registry.getActionType(ref)) throw missing("action type");
        break;
    }
    return kind;
  }

  /** Create or update a node. `meta` is free-form provenance (owner, system, description...). */
  async addNode(id: string, opts: { name?: string; meta?: Record<string, unknown> } = {}): Promise<LineageNode> {
    const kind = this.checkId(id);
    const at = this.now();
    const existing = await this.getNode(id);
    const name = opts.name ?? existing?.name ?? id.slice(kind.length + 1);
    const meta = { ...(existing?.meta ?? {}), ...(opts.meta ?? {}) };
    if (kind === "field") meta.parent = `object:${id.slice(6, id.indexOf("."))}`;
    await this.sql.run(
      `INSERT INTO ontology_lineage_nodes (id, kind, name, meta, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, meta = excluded.meta, updated_at = excluded.updated_at`,
      id, kind, name, JSON.stringify(meta), existing?.createdAt ?? at, at,
    );
    return { id, kind, name, meta, createdAt: existing?.createdAt ?? at, updatedAt: at };
  }

  async getNode(id: string): Promise<LineageNode | undefined> {
    const r = await this.sql.get<NodeRow>(`SELECT * FROM ontology_lineage_nodes WHERE id = ?`, id);
    return r ? nodeFrom(r) : undefined;
  }

  async listNodes(kind?: LineageKind): Promise<LineageNode[]> {
    const rows = kind
      ? await this.sql.all<NodeRow>(`SELECT * FROM ontology_lineage_nodes WHERE kind = ? ORDER BY id`, kind)
      : await this.sql.all<NodeRow>(`SELECT * FROM ontology_lineage_nodes ORDER BY id`);
    return rows.map(nodeFrom);
  }

  /**
   * Record that `from` flows into `to`. Missing endpoint nodes are created (after registry checks).
   * Self-edges and edges that would close a cycle are refused. Re-recording an edge is idempotent.
   */
  async addEdge(from: string, to: string, opts: { relation?: string; recordedBy?: string } = {}): Promise<LineageEdge> {
    this.checkId(from);
    this.checkId(to);
    if (from === to) throw new OntologyError("lineage_self_edge", `Lineage edge cannot point at itself: ${from}`);
    const relation = opts.relation ?? "feeds";
    if (!RELATION_RE.test(relation)) throw new OntologyError("invalid_lineage_relation", `Invalid relation: ${relation}`);
    const recordedBy = (opts.recordedBy ?? "system").slice(0, 200);
    const existing = await this.sql.get<EdgeRow>(`SELECT * FROM ontology_lineage_edges WHERE from_id = ? AND to_id = ?`, from, to);
    if (existing) return edgeFrom(existing);
    // A cycle would appear if `from` is already reachable from `to`.
    const down = await this.walk([to], "down", MAX_DEPTH);
    if (down.has(from)) throw new OntologyError("lineage_cycle", `Edge ${from} -> ${to} would create a cycle`);
    if (!(await this.getNode(from))) await this.addNode(from);
    if (!(await this.getNode(to))) await this.addNode(to);
    const at = this.now();
    await this.sql.run(
      `INSERT INTO ontology_lineage_edges (from_id, to_id, relation, recorded_by, created_at) VALUES (?, ?, ?, ?, ?)`,
      from, to, relation, recordedBy, at,
    );
    return { from, to, relation, recordedBy, createdAt: at };
  }

  async removeEdge(from: string, to: string): Promise<boolean> {
    const had = await this.sql.get(`SELECT 1 AS x FROM ontology_lineage_edges WHERE from_id = ? AND to_id = ?`, from, to);
    await this.sql.run(`DELETE FROM ontology_lineage_edges WHERE from_id = ? AND to_id = ?`, from, to);
    return !!had;
  }

  async edges(id: string, dir: "up" | "down"): Promise<LineageEdge[]> {
    const rows = dir === "down"
      ? await this.sql.all<EdgeRow>(`SELECT * FROM ontology_lineage_edges WHERE from_id = ? ORDER BY to_id`, id)
      : await this.sql.all<EdgeRow>(`SELECT * FROM ontology_lineage_edges WHERE to_id = ? ORDER BY from_id`, id);
    return rows.map(edgeFrom);
  }

  /** BFS from roots; returns reached id -> {depth, parent}. Roots are not included. */
  private async walk(roots: string[], dir: "up" | "down", maxDepth: number) {
    const seen = new Map<string, { depth: number; parent: string }>();
    const visited = new Set(roots);
    let frontier = [...roots];
    for (let depth = 1; depth <= maxDepth && frontier.length && seen.size < MAX_NODES; depth++) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const e of await this.edges(id, dir)) {
          const n = dir === "down" ? e.to : e.from;
          if (visited.has(n)) continue;
          visited.add(n);
          seen.set(n, { depth, parent: id });
          next.push(n);
          if (seen.size >= MAX_NODES) break;
        }
      }
      frontier = next;
    }
    return seen;
  }

  private async report(root: string, roots: string[], dir: "up" | "down", depth?: number): Promise<ImpactReport> {
    const maxDepth = Math.min(Math.max(1, Math.floor(depth ?? MAX_DEPTH)), MAX_DEPTH);
    const reached = await this.walk(roots, dir, maxDepth);
    const rootSet = new Set(roots);
    const entries: ImpactEntry[] = [];
    for (const [id, { depth: d }] of reached) {
      if (rootSet.has(id)) continue;
      const path = [id];
      let cur = id;
      while (!rootSet.has(cur)) {
        cur = reached.get(cur)!.parent;
        path.unshift(cur);
      }
      const node = (await this.getNode(id))!;
      entries.push({ node, depth: d, path });
    }
    entries.sort((a, b) => a.depth - b.depth || a.node.id.localeCompare(b.node.id));
    const byKind: Partial<Record<LineageKind, string[]>> = {};
    for (const e of entries) (byKind[e.node.kind] ??= []).push(e.node.id);
    return { root, roots, total: entries.length, truncated: reached.size >= MAX_NODES, byKind, entries };
  }

  private async rootsFor(id: string): Promise<string[]> {
    this.checkId(id);
    if (!(await this.getNode(id))) throw new OntologyError("unknown_lineage_node", `No lineage recorded for ${id}`);
    if (kindOf(id) !== "object") return [id];
    // An object's impact includes everything that depends on any of its fields.
    const fields = await this.sql.all<{ id: string }>(
      `SELECT id FROM ontology_lineage_nodes WHERE kind = 'field' AND id LIKE ? ORDER BY id`, `field:${id.slice(7)}.%`,
    );
    return [id, ...fields.map((f) => f.id).filter((f) => f.slice(6, f.indexOf(".")) === id.slice(7))];
  }

  /** Impact analysis: everything downstream that depends on `id` (for an object: on it or any of its fields). */
  async impact(id: string, opts: { depth?: number } = {}): Promise<ImpactReport> {
    return this.report(id, await this.rootsFor(id), "down", opts.depth);
  }

  /** Provenance: everything upstream that `id` is derived from. */
  async upstream(id: string, opts: { depth?: number } = {}): Promise<ImpactReport> {
    this.checkId(id);
    if (!(await this.getNode(id))) throw new OntologyError("unknown_lineage_node", `No lineage recorded for ${id}`);
    return this.report(id, [id], "up", opts.depth);
  }

  /**
   * Record the lineage implied by the registry itself, so it never drifts from the governed definitions:
   *  - every object type and its fields,
   *  - field -> metric (property metrics), object -> metric (count(*)), link -> metric (degree metrics),
   *  - source/target object -> link,
   *  - object -> action (the action's target type).
   * Idempotent; returns the number of edges that now exist for registry-derived relations.
   */
  async syncFromRegistry(): Promise<number> {
    const by = "registry";
    let n = 0;
    for (const t of this.registry.listObjectTypes()) {
      await this.addNode(`object:${t.id}`, { name: t.name, meta: { schemaVersion: t.schemaVersion, deprecated: !!t.deprecated } });
      for (const p of Object.keys(t.properties)) {
        await this.addNode(`field:${t.id}.${p}`, { meta: { type: t.properties[p].type } });
        await this.addEdge(`field:${t.id}.${p}`, `object:${t.id}`, { relation: "part_of", recordedBy: by }); n++;
      }
    }
    for (const l of this.registry.listLinkTypes()) {
      await this.addNode(`link:${l.id}`, { name: l.name, meta: { cardinality: l.cardinality } });
      await this.addEdge(`object:${l.sourceTypeId}`, `link:${l.id}`, { relation: "link_source", recordedBy: by }); n++;
      if (l.targetTypeId !== l.sourceTypeId) {
        await this.addEdge(`object:${l.targetTypeId}`, `link:${l.id}`, { relation: "link_target", recordedBy: by }); n++;
      }
    }
    for (const m of this.registry.listMetricDefinitions()) {
      const c = compileMetric(this.registry, m);
      await this.addNode(`metric:${m.id}`, { name: m.name, meta: { computation: m.computation } });
      const from = c.source.kind === "property" ? `field:${m.targetTypeId}.${c.source.property}`
        : c.source.kind === "degree" ? `link:${c.source.linkTypeId}` : `object:${m.targetTypeId}`;
      await this.addEdge(from, `metric:${m.id}`, { relation: "computes", recordedBy: by }); n++;
    }
    for (const a of this.registry.listActionTypes()) {
      await this.addNode(`action:${a.id}`, { name: a.name });
      await this.addEdge(`object:${a.targetTypeId}`, `action:${a.id}`, { relation: "acts_on", recordedBy: by }); n++;
    }
    return n;
  }
}
