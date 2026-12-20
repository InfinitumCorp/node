/**
 * Governed metrics: every MetricDefinition has exactly one canonical computation, written in a small
 * closed grammar so an agent (or a person) cannot invent a different formula for the same KPI.
 *
 *   count(*)                    number of matching objects
 *   count(prop)                 number of objects where prop is set
 *   sum|avg|min|max(prop)       over a numeric property
 *   ratio(prop)                 share of objects where a boolean property is true (0..1)
 *   sum|avg|min|max(degree(L))  over each object's number of L links (both directions)
 *
 * Compilation checks the property exists on the metric's target type and has the right type, and that a
 * degree() link type touches the target type. Aggregation reads through the OntologyStore, so the same
 * code runs on D1 in production and node:sqlite in tests.
 */
import type { OntologyRegistry, MetricDefinition } from "./registry.ts";
import { OntologyError, type OntologyStore, type FilterValue, type StoredObject } from "./store.ts";

export type AggFn = "count" | "sum" | "avg" | "min" | "max" | "ratio";

export type MetricSource =
  | { kind: "all" }
  | { kind: "property"; property: string }
  | { kind: "degree"; linkTypeId: string };

export interface CompiledMetric {
  metric: MetricDefinition;
  fn: AggFn;
  source: MetricSource;
}

export interface MetricQuery {
  where?: Record<string, FilterValue>;
  /** Properties of the target type (or its primary key) to group by. Empty means one overall row. */
  groupBy?: string[];
}

export interface MetricRow {
  group: Record<string, unknown>;
  value: number | null;
  /** Objects in the group (before property-presence filtering). */
  count: number;
}

export interface MetricResult {
  metricId: string;
  computation: string;
  targetTypeId: string;
  rows: MetricRow[];
}

const GRAMMAR = /^\s*(count|sum|avg|min|max|ratio)\s*\(\s*(\*|[A-Za-z_][A-Za-z0-9_]*|degree\s*\(\s*([A-Za-z0-9_\-]+)\s*\))\s*\)\s*$/;
const MAX_GROUPS = 1000;
const SCAN_LIMIT = 1000;

/** Parse and type-check a metric against the registry. Throws OntologyError("invalid_metric") on any problem. */
export function compileMetric(registry: OntologyRegistry, metric: MetricDefinition): CompiledMetric {
  const bad = (msg: string) => new OntologyError("invalid_metric", `Metric ${metric.id}: ${msg}`);
  const type = registry.getObjectType(metric.targetTypeId);
  if (!type) throw bad(`unknown target type ${metric.targetTypeId}`);
  const m = GRAMMAR.exec(metric.computation ?? "");
  if (!m) throw bad(`computation "${metric.computation}" is not in the governed grammar`);
  const fn = m[1] as AggFn;
  const arg = m[2];
  if (arg === "*") {
    if (fn !== "count") throw bad(`${fn}(*) is not allowed; only count(*)`);
    return { metric, fn, source: { kind: "all" } };
  }
  if (m[3] !== undefined) {
    const linkTypeId = m[3];
    const lt = registry.getLinkType(linkTypeId);
    if (!lt) throw bad(`unknown link type ${linkTypeId}`);
    if (lt.sourceTypeId !== type.id && lt.targetTypeId !== type.id) throw bad(`link ${linkTypeId} does not touch ${type.id}`);
    if (fn === "count" || fn === "ratio") throw bad(`${fn}(degree(...)) is not allowed`);
    return { metric, fn, source: { kind: "degree", linkTypeId } };
  }
  const isPk = arg === type.primaryKey;
  const prop = type.properties[arg];
  if (!prop && !isPk) throw bad(`unknown property ${arg} on ${type.id}`);
  if (fn === "ratio" && prop?.type !== "boolean") throw bad(`ratio() needs a boolean property; ${arg} is ${prop?.type ?? "the primary key"}`);
  if ((fn === "sum" || fn === "avg" || fn === "min" || fn === "max") && prop?.type !== "number") {
    throw bad(`${fn}() needs a number property; ${arg} is ${prop?.type ?? "the primary key"}`);
  }
  return { metric, fn, source: { kind: "property", property: arg } };
}

function aggregate(fn: AggFn, values: unknown[], groupSize: number): number | null {
  if (fn === "count") return values.filter((v) => v !== undefined && v !== null).length;
  if (fn === "ratio") {
    const b = values.filter((v): v is boolean => typeof v === "boolean");
    return b.length ? b.filter(Boolean).length / b.length : null;
  }
  const n = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (!n.length) return fn === "sum" && groupSize > 0 ? 0 : null;
  if (fn === "sum") return n.reduce((a, b) => a + b, 0);
  if (fn === "avg") return n.reduce((a, b) => a + b, 0) / n.length;
  if (fn === "min") return Math.min(...n);
  return Math.max(...n);
}

export class MetricEngine {
  store: OntologyStore;
  private compiled = new Map<string, CompiledMetric>();

  constructor(store: OntologyStore) {
    this.store = store;
  }

  /** Compile, then register in the registry. A metric that does not compile is never registered. */
  define(metric: MetricDefinition): CompiledMetric {
    const c = compileMetric(this.store.registry, metric);
    this.store.registry.registerMetricDefinition(metric);
    this.compiled.set(metric.id, c);
    return c;
  }

  /** Compiled form of a registered metric (compiles lazily; refuses ungoverned computations). */
  get(metricId: string): CompiledMetric {
    const cached = this.compiled.get(metricId);
    const metric = this.store.registry.getMetricDefinition(metricId);
    if (!metric) throw new OntologyError("unknown_metric", `Unknown metric: ${metricId}`);
    if (cached && cached.metric === metric) return cached;
    const c = compileMetric(this.store.registry, metric);
    this.compiled.set(metricId, c);
    return c;
  }

  private async valueOf(c: CompiledMetric, o: StoredObject): Promise<unknown> {
    if (c.source.kind === "all") return 1;
    if (c.source.kind === "property") return o.data[c.source.property];
    const n = await this.store.neighbours(o.typeId, o.pk, { linkTypeId: c.source.linkTypeId });
    return n.length;
  }

  /** Evaluate a governed metric, optionally filtered and grouped by properties of its target type. */
  async compute(metricId: string, q: MetricQuery = {}): Promise<MetricResult> {
    const c = this.get(metricId);
    const type = this.store.registry.getObjectType(c.metric.targetTypeId)!;
    const groupBy = q.groupBy ?? [];
    for (const g of groupBy) {
      if (!(g in type.properties) && g !== type.primaryKey) {
        throw new OntologyError("unknown_property", `Cannot group ${type.id} by unknown property ${g}`);
      }
    }
    const objects: StoredObject[] = [];
    for (let offset = 0; ; offset += SCAN_LIMIT) {
      const page = await this.store.search(type.id, { where: q.where, limit: SCAN_LIMIT, offset });
      objects.push(...page);
      if (page.length < SCAN_LIMIT) break;
    }
    const groups = new Map<string, { group: Record<string, unknown>; values: unknown[]; count: number }>();
    for (const o of objects) {
      const group: Record<string, unknown> = {};
      for (const g of groupBy) group[g] = g === type.primaryKey ? (o.data[g] ?? o.pk) : (o.data[g] ?? null);
      const key = JSON.stringify(groupBy.map((g) => group[g]));
      let entry = groups.get(key);
      if (!entry) {
        if (groups.size >= MAX_GROUPS) throw new OntologyError("too_many_groups", `More than ${MAX_GROUPS} groups`);
        entry = { group, values: [], count: 0 };
        groups.set(key, entry);
      }
      entry.values.push(await this.valueOf(c, o));
      entry.count++;
    }
    let rows: MetricRow[] = [...groups.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, e]) => ({ group: e.group, value: aggregate(c.fn, e.values, e.count), count: e.count }));
    if (!groupBy.length && !rows.length) rows = [{ group: {}, value: aggregate(c.fn, [], 0), count: 0 }];
    return { metricId: c.metric.id, computation: c.metric.computation, targetTypeId: type.id, rows };
  }
}
