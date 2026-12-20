/**
 * The Nøde network's own ontology: the object, link, metric and action types the product actually has.
 * Defined once here so agents and dashboards read the same meaning of "uptime", "latency" and "peer count".
 */
import { OntologyRegistry } from "./registry.ts";
import { MetricEngine } from "./metrics.ts";
import type { OntologyStore } from "./store.ts";
import { LineageGraph } from "./lineage.ts";
import { ActionEngine, AuditLog, mergeData, type ActionContext } from "./actions.ts";

export const DOMAIN_VERSION = 1;

/** Register object, link and action types. Metrics are registered via registerDomainMetrics (compiled). */
export function registerDomainTypes(r: OntologyRegistry): OntologyRegistry {
  const meta = { owner: "node-network", domainVersion: DOMAIN_VERSION };
  r.registerObjectType({ id: "Tenant", name: "Tenant", schemaVersion: 1, primaryKey: "id", metadata: { ...meta, tags: ["account"] },
    properties: {
      id: { type: "string", required: true },
      name: { type: "string", required: true },
      jurisdiction: { type: "string", description: "Legal jurisdiction code, e.g. EU, UK, US-CA, OTHER" },
    } });
  r.registerObjectType({ id: "Node", name: "Node", schemaVersion: 1, primaryKey: "id", metadata: { ...meta, tags: ["infrastructure"] },
    properties: {
      id: { type: "string", required: true },
      tenant_id: { type: "string", required: true },
      area: { type: "string", description: "Coarse area code; never a precise location" },
      kind: { type: "string", description: "gateway | host" },
      state: { type: "string", description: "online | draining | offline" },
      firmware: { type: "string" },
      registered_at: { type: "number" },
    } });
  r.registerObjectType({ id: "Peer", name: "Peer", schemaVersion: 1, primaryKey: "id", metadata: { ...meta, tags: ["infrastructure"] },
    properties: {
      id: { type: "string", required: true },
      node_id: { type: "string", required: true },
      remote_node_id: { type: "string", required: true },
      rtt_ms: { type: "number" },
      established_at: { type: "number" },
    } });
  r.registerObjectType({ id: "Service", name: "Service", schemaVersion: 1, primaryKey: "id", metadata: { ...meta, tags: ["workload"] },
    properties: {
      id: { type: "string", required: true },
      node_id: { type: "string", required: true },
      name: { type: "string", required: true },
      status: { type: "string", description: "running | stopped | restarting" },
      restarts: { type: "number" },
    } });
  r.registerObjectType({ id: "Route", name: "Route", schemaVersion: 1, primaryKey: "id", metadata: { ...meta, tags: ["workload"] },
    properties: {
      id: { type: "string", required: true },
      service_id: { type: "string", required: true },
      path: { type: "string", required: true },
      method: { type: "string" },
      public: { type: "boolean" },
    } });
  r.registerObjectType({ id: "HealthCheck", name: "HealthCheck", schemaVersion: 1, primaryKey: "id", metadata: { ...meta, tags: ["telemetry"] },
    properties: {
      id: { type: "string", required: true },
      node_id: { type: "string", required: true },
      service_id: { type: "string" },
      at: { type: "number", required: true },
      ok: { type: "boolean", required: true },
      latency_ms: { type: "number" },
    } });

  r.registerLinkType({ id: "Node-peers_with-Node", name: "peers with", sourceTypeId: "Node", targetTypeId: "Node", cardinality: "many-to-many",
    description: "Mesh adjacency between two nodes" });
  r.registerLinkType({ id: "Node-hosts-Service", name: "hosts", sourceTypeId: "Node", targetTypeId: "Service", cardinality: "one-to-many",
    description: "A service runs on exactly one node" });
  r.registerLinkType({ id: "Service-exposes-Route", name: "exposes", sourceTypeId: "Service", targetTypeId: "Route", cardinality: "one-to-many",
    description: "A route is served by exactly one service" });
  r.registerLinkType({ id: "Tenant-owns-Node", name: "owns", sourceTypeId: "Tenant", targetTypeId: "Node", cardinality: "one-to-many" });
  r.registerLinkType({ id: "Node-checked_by-HealthCheck", name: "checked by", sourceTypeId: "Node", targetTypeId: "HealthCheck", cardinality: "one-to-many" });

  r.registerActionType({ id: "register_node", name: "Register node", targetTypeId: "Node",
    parameters: { id: { type: "string", required: true }, tenant_id: { type: "string", required: true },
      area: { type: "string" }, kind: { type: "string", required: true } },
    preconditions: ["node_not_registered", "tenant_exists"], description: "Add a gateway or host node to a tenant" });
  r.registerActionType({ id: "drain_node", name: "Drain node", targetTypeId: "Node",
    parameters: { id: { type: "string", required: true }, reason: { type: "string" } },
    preconditions: ["node_exists", "node_online"], description: "Stop routing new sessions to a node" });
  r.registerActionType({ id: "restart_service", name: "Restart service", targetTypeId: "Service",
    parameters: { id: { type: "string", required: true } },
    preconditions: ["service_exists"], description: "Restart one service on its node" });
  return r;
}

/** The governed KPIs. Each has exactly one canonical computation. */
export const DOMAIN_METRICS = [
  { id: "uptime", name: "Uptime", targetTypeId: "HealthCheck", computation: "ratio(ok)",
    description: "Share of health checks that passed (0..1). Group by node_id for per-node uptime." },
  { id: "latency", name: "Latency (ms)", targetTypeId: "HealthCheck", computation: "avg(latency_ms)",
    description: "Mean health-check latency in milliseconds." },
  { id: "peer_count", name: "Peer count", targetTypeId: "Node", computation: "sum(degree(Node-peers_with-Node))",
    description: "Mesh links per node. Group by id for per-node peer count; ungrouped counts each link from both ends." },
  { id: "node_count", name: "Node count", targetTypeId: "Node", computation: "count(*)" },
  { id: "service_restarts", name: "Service restarts", targetTypeId: "Service", computation: "sum(restarts)" },
];

export function registerDomainMetrics(engine: MetricEngine): void {
  for (const m of DOMAIN_METRICS) engine.define(m);
}

/** A ready-to-use registry with the full Nøde domain. */
export function domainRegistry(): OntologyRegistry {
  return registerDomainTypes(new OntologyRegistry());
}

/** Store + metric engine wired to the domain, schema created. */
export async function openDomain(storeFactory: (r: OntologyRegistry) => OntologyStore) {
  const registry = domainRegistry();
  const store = storeFactory(registry);
  await store.init();
  const metrics = new MetricEngine(store);
  registerDomainMetrics(metrics);
  const lineage = new LineageGraph(registry, store.sql, store.now);
  await lineage.init();
  await registerDomainLineage(lineage);
  const audit = new AuditLog(store.sql, store.now);
  await audit.init();
  const actions = new ActionEngine(store, audit);
  bindDomainActions(actions);
  return { registry, store, metrics, lineage, audit, actions };
}

const pkParam = (ctx: ActionContext) => String(ctx.params.id);

/**
 * Executors, preconditions and policies for the Nøde action types.
 * Roles: admin (everything), operator (register/drain/restart in own tenant), provisioner (register_node in own
 * tenant, but may not set a node's area), agent (restart_service in own tenant). Viewers have no action rights.
 */
export function bindDomainActions(engine: ActionEngine): void {
  const node = (ctx: ActionContext) => ctx.store.getObject("Node", pkParam(ctx));
  const service = (ctx: ActionContext) => ctx.store.getObject("Service", pkParam(ctx));

  engine.definePrecondition("node_not_registered", async (ctx) => ((await node(ctx)) ? `node ${pkParam(ctx)} already registered` : null));
  engine.definePrecondition("tenant_exists", async (ctx) =>
    ((await ctx.store.getObject("Tenant", String(ctx.params.tenant_id))) ? null : `tenant ${String(ctx.params.tenant_id)} not found`));
  engine.definePrecondition("node_exists", async (ctx) => ((await node(ctx)) ? null : `node ${pkParam(ctx)} not found`));
  engine.definePrecondition("node_online", async (ctx) => {
    const n = await node(ctx);
    if (!n) return null; // reported by node_exists
    return n.data.state === "online" ? null : `node ${pkParam(ctx)} is ${String(n.data.state ?? "unknown")}, not online`;
  });
  engine.definePrecondition("service_exists", async (ctx) => ((await service(ctx)) ? null : `service ${pkParam(ctx)} not found`));

  engine.bind("register_node", {
    policy: { roles: ["operator", "provisioner"], tenantScoped: true, columns: { area: ["operator"] } },
    enums: { kind: ["gateway", "host"] },
    executor: {
      target: (p) => ({ typeId: "Node", pk: String(p.id) }),
      tenantOf: async (ctx) => String(ctx.params.tenant_id),
      plan: async (ctx) => {
        const p = ctx.params;
        const after: Record<string, unknown> = { id: String(p.id), tenant_id: String(p.tenant_id), kind: p.kind, state: "online",
          registered_at: ctx.now() };
        if (typeof p.area === "string") after.area = p.area.slice(0, 5); // coarse area only, never a precise location
        return [
          { op: "put", typeId: "Node", pk: String(p.id), before: null, after },
          { op: "link", linkTypeId: "Tenant-owns-Node", sourcePk: String(p.tenant_id), targetPk: String(p.id) },
        ];
      },
    },
  });

  engine.bind("drain_node", {
    policy: { roles: ["operator"], tenantScoped: true },
    executor: {
      target: (p) => ({ typeId: "Node", pk: String(p.id) }),
      tenantOf: async (ctx) => (await node(ctx))?.data.tenant_id as string | undefined,
      plan: async (ctx) => {
        const n = await node(ctx);
        return [{ op: "put", typeId: "Node", pk: pkParam(ctx), before: n?.data ?? null, after: mergeData(n, { state: "draining" }) }];
      },
    },
  });

  engine.bind("restart_service", {
    policy: { roles: ["operator", "agent"], tenantScoped: true },
    executor: {
      target: (p) => ({ typeId: "Service", pk: String(p.id) }),
      tenantOf: async (ctx) => {
        const s = await service(ctx);
        if (!s) return undefined;
        const n = await ctx.store.getObject("Node", String(s.data.node_id));
        return n?.data.tenant_id as string | undefined;
      },
      plan: async (ctx) => {
        const s = await service(ctx);
        const restarts = typeof s?.data.restarts === "number" ? s.data.restarts : 0;
        return [{ op: "put", typeId: "Service", pk: pkParam(ctx), before: s?.data ?? null,
          after: mergeData(s, { status: "running", restarts: restarts + 1 }) }];
      },
    },
  });
}

/**
 * Declared provenance for the Nøde domain: which product tables and ingest paths feed which ontology
 * fields, and which consumers read which metrics. Registry-derived edges (field -> object, field -> metric,
 * link -> metric, object -> action) are added by syncFromRegistry so they cannot drift.
 */
export const DOMAIN_LINEAGE: { from: string; to: string; relation: string; meta?: Record<string, unknown> }[] = [
  { from: "source:d1.routers", to: "transform:router_status_ingest", relation: "feeds" },
  { from: "transform:router_status_ingest", to: "field:Node.state", relation: "derives" },
  { from: "transform:router_status_ingest", to: "field:Node.area", relation: "derives" },
  { from: "source:d1.quality_samples", to: "transform:telemetry_ingest", relation: "feeds" },
  { from: "transform:telemetry_ingest", to: "field:HealthCheck.ok", relation: "derives" },
  { from: "transform:telemetry_ingest", to: "field:HealthCheck.latency_ms", relation: "derives" },
  { from: "transform:telemetry_ingest", to: "field:HealthCheck.at", relation: "derives" },
  { from: "metric:uptime", to: "consumer:api.reports.connectivity", relation: "reads" },
  { from: "metric:latency", to: "consumer:api.reports.connectivity", relation: "reads" },
  { from: "metric:uptime", to: "agent:ontology_agent", relation: "reads" },
  { from: "metric:latency", to: "agent:ontology_agent", relation: "reads" },
  { from: "metric:peer_count", to: "agent:ontology_agent", relation: "reads" },
];

export async function registerDomainLineage(g: LineageGraph): Promise<void> {
  await g.syncFromRegistry();
  for (const e of DOMAIN_LINEAGE) await g.addEdge(e.from, e.to, { relation: e.relation, recordedBy: "domain" });
}

/**
 * Row-level read policy for the Nøde domain: which rows of a type belong to a tenant, as one property and the
 * allowed values of it. The API turns this into a filter (search, metrics) and a visibility check (get,
 * traversal), so a non-admin principal never reads, counts or walks into another tenant's rows.
 */
export async function domainReadScope(store: OntologyStore, typeId: string, tenant: string): Promise<{ key: string; values: string[] }> {
  const ids = async (t: string, where: Record<string, unknown>) =>
    (await store.search(t, { where: where as never, limit: 1000 })).map((o) => o.pk);
  const nodes = () => ids("Node", { tenant_id: tenant });
  switch (typeId) {
    case "Tenant": return { key: "id", values: [tenant] };
    case "Node": return { key: "id", values: await nodes() };
    case "Peer":
    case "Service":
    case "HealthCheck": return { key: "node_id", values: await nodes() };
    case "Route": {
      const n = await nodes();
      return { key: "service_id", values: n.length ? await ids("Service", { node_id: { in: n } }) : [] };
    }
    default: return { key: "id", values: [] }; // types without a tenant rule are admin-only
  }
}
