/**
 * The ontology's read/query and action surface for people and AI agents, on standard Request/Response like
 * src/app.ts. One set of governed operations is exposed two ways:
 *
 *   MCP-style tools                   (descriptors with JSON Schema inputs, one call endpoint)
 *     GET  /api/ontology/tools                    tool descriptors for this principal
 *     POST /api/ontology/tools/call               { name, arguments } -> { isError, content, structuredContent }
 *   REST routes                       (thin wrappers over the same tools)
 *     GET  /api/ontology/schema                   object, link, metric and action types
 *     POST /api/ontology/objects/:type/search     { where?, limit?, offset?, orderBy?, desc? }
 *     GET  /api/ontology/objects/:type/:pk
 *     GET  /api/ontology/objects/:type/:pk/neighbours?link&direction
 *     GET  /api/ontology/objects/:type/:pk/reachable?depth&direction
 *     POST /api/ontology/path                     { from: {typeId, pk}, to: {typeId, pk}, maxDepth? }
 *     POST /api/ontology/metrics/:id              { where?, groupBy? }
 *     GET  /api/ontology/lineage/impact?id&depth  downstream impact analysis
 *     GET  /api/ontology/lineage/upstream?id&depth provenance
 *     POST /api/ontology/actions/:id              { params, dryRun? }
 *     GET  /api/ontology/audit?afterSeq&limit&action   (admin)
 *     GET  /api/ontology/audit/verify             (admin) recompute the hash chain
 *     GET  /api/ontology/summary                  (admin) object/link counts per type and audit chain status
 *     POST /api/ontology/sync                     (admin) mirror live routers/hotspots/quality samples
 *
 * Every route needs a principal, resolved from the x-node-ontology-key header (never a URL). Non-admin
 * principals are confined to their own tenant's rows by the domain's read scope on search, get, traversal
 * and metrics; actions run through the ActionEngine's own RBAC/ABAC, preconditions and audit.
 */
import { sha256 } from "../store.ts";
import { ADMIN_ROLE, type ActionEngine, type AuditLog, type Principal } from "./actions.ts";
import type { LineageGraph } from "./lineage.ts";
import type { MetricEngine } from "./metrics.ts";
import type { OntologyRegistry, PropertyDefinition } from "./registry.ts";
import { OntologyError, type FilterValue, type OntologyStore, type StoredObject } from "./store.ts";
import { MAX_SYNC_SAMPLES, MAX_SYNC_WINDOW_DAYS, syncProductData } from "./sync.ts";

export interface OntologyDomain {
  registry: OntologyRegistry;
  store: OntologyStore;
  metrics: MetricEngine;
  lineage: LineageGraph;
  audit: AuditLog;
  actions: ActionEngine;
}

/** Which rows of a type a tenant may read: rows whose `key` property is one of `values`. */
export type ReadScope = (store: OntologyStore, typeId: string, tenant: string) => Promise<{ key: string; values: string[] }>;

export type PrincipalResolver = (req: Request) => Promise<Principal | null>;

export class OntologyApiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/**
 * Principals from configuration that holds only key hashes: { "<sha256 hex of key>": { id, roles, attrs? } }.
 * The key itself travels in the x-node-ontology-key header and is never stored.
 */
export function keyPrincipals(config: unknown): PrincipalResolver {
  const table = new Map<string, Principal>();
  let parsed = config;
  if (typeof config === "string") {
    try { parsed = config.trim() ? JSON.parse(config) : {}; } catch { throw new Error("ONTOLOGY_PRINCIPALS must be JSON"); }
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    for (const [hash, p] of Object.entries(parsed as Record<string, unknown>)) {
      const v = p as Principal;
      if (!/^[0-9a-f]{64}$/.test(hash) || !v || typeof v.id !== "string" || !Array.isArray(v.roles)
        || !v.roles.every((r) => typeof r === "string")) throw new Error(`Invalid ontology principal entry ${hash.slice(0, 8)}`);
      table.set(hash, { id: v.id, roles: [...v.roles], ...(v.attrs ? { attrs: { ...v.attrs } } : {}) });
    }
  }
  return async (req) => {
    const key = req.headers.get("x-node-ontology-key") ?? "";
    if (!key || key.length > 200) return null;
    return table.get(await sha256(key)) ?? null;
  };
}

// ---------- argument checks ----------

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, name: string, max = 200): string => {
  if (typeof v !== "string" || !v || v.length > max || /[\u0000-\u001f\u007f]/.test(v)) {
    throw new OntologyApiError(400, `${name} must be a string of 1-${max} characters`);
  }
  return v;
};
const optInt = (v: unknown, name: string, lo: number, hi: number): number | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < lo || n > hi) throw new OntologyApiError(400, `${name} must be an integer from ${lo} to ${hi}`);
  return n;
};
const direction = (v: unknown) => {
  if (v === undefined || v === null || v === "") return undefined;
  if (v !== "in" && v !== "out" && v !== "both") throw new OntologyApiError(400, "direction must be in, out or both");
  return v;
};
const where = (v: unknown): Record<string, FilterValue> => {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) throw new OntologyApiError(400, "where must be an object");
  if (Object.keys(v).length > 20) throw new OntologyApiError(400, "where takes up to 20 properties");
  return v as Record<string, FilterValue>;
};
const ref = (v: unknown, name: string) => {
  if (!isObj(v)) throw new OntologyApiError(400, `${name} must be { typeId, pk }`);
  return { typeId: str(v.typeId, `${name}.typeId`), pk: str(v.pk, `${name}.pk`) };
};

// ---------- tool descriptors ----------

const jsonType = (p: PropertyDefinition) => ({ type: p.type, ...(p.description ? { description: p.description } : {}) });
const REF_SCHEMA = { type: "object", properties: { typeId: { type: "string" }, pk: { type: "string" } }, required: ["typeId", "pk"] };
const DIRECTION_SCHEMA = { type: "string", enum: ["in", "out", "both"] };

export interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export function createOntologyApi(opts: { domain: OntologyDomain; principal: PrincipalResolver; readScope: ReadScope }) {
  const { registry, store, metrics, lineage, audit, actions } = opts.domain;
  const isAdmin = (p: Principal) => p.roles.includes(ADMIN_ROLE);

  /** Per-call cache of tenant scopes, so one traversal resolves each type's scope once. */
  function scoper(p: Principal) {
    const cache = new Map<string, Promise<{ key: string; values: Set<string> }>>();
    const tenant = typeof p.attrs?.tenant_id === "string" ? p.attrs.tenant_id : null;
    const scope = (typeId: string) => {
      if (!cache.has(typeId)) {
        cache.set(typeId, tenant === null
          ? Promise.resolve({ key: "id", values: new Set<string>() })
          : opts.readScope(store, typeId, tenant).then((s) => ({ key: s.key, values: new Set(s.values) })));
      }
      return cache.get(typeId)!;
    };
    return {
      async visible(o: StoredObject): Promise<boolean> {
        if (isAdmin(p)) return true;
        const s = await scope(o.typeId);
        const v = s.key === registry.getObjectType(o.typeId)?.primaryKey ? (o.data[s.key] ?? o.pk) : o.data[s.key];
        return typeof v === "string" && s.values.has(v);
      },
      /** Merge the tenant scope into a user filter; a user filter on the scope key is intersected, never widened. */
      async scopedWhere(typeId: string, w: Record<string, FilterValue>): Promise<Record<string, FilterValue>> {
        if (isAdmin(p)) return w;
        const s = await scope(typeId);
        const allowed = [...s.values];
        const user = w[s.key];
        let values = allowed;
        if (user !== undefined) {
          if (user === null || typeof user !== "object") values = allowed.filter((x) => x === user);
          else if (Object.keys(user).length === 1 && Array.isArray(user.in)) values = allowed.filter((x) => (user.in as unknown[]).includes(x));
          else if (Object.keys(user).length === 1 && "eq" in user) values = allowed.filter((x) => x === user.eq);
          else throw new OntologyApiError(400, `Filter on ${s.key} must be a value, { eq } or { in } here`);
        }
        return { ...w, [s.key]: { in: values } };
      },
    };
  }

  const needType = (typeId: string) => {
    if (!registry.getObjectType(typeId)) throw new OntologyApiError(404, `Unknown object type: ${typeId}`);
  };
  const needAdmin = (p: Principal) => {
    if (!isAdmin(p)) throw new OntologyApiError(403, "Only an admin can read the audit log");
  };
  const view = (o: StoredObject) => ({ typeId: o.typeId, pk: o.pk, schemaVersion: o.schemaVersion, data: o.data, createdAt: o.createdAt, updatedAt: o.updatedAt });

  type Handler = (p: Principal, a: Record<string, unknown>) => Promise<unknown>;
  const reads: Record<string, { description: string; inputSchema: Record<string, unknown>; run: Handler }> = {
    ontology_schema: {
      description: "List the ontology's object types, link types, governed metrics and action types.",
      inputSchema: { type: "object", properties: {} },
      run: async (p) => ({
        objectTypes: registry.listObjectTypes().map((t) => ({ ...t, history: registry.getObjectTypeHistory(t.id) })),
        linkTypes: registry.listLinkTypes().map((l) => ({ ...l, history: registry.getLinkTypeHistory(l.id) })),
        metrics: registry.listMetricDefinitions(),
        actions: actions.describe(p),
      }),
    },
    ontology_search: {
      description: "Search objects of one type with property filters (eq, ne, gt, gte, lt, lte, in, contains).",
      inputSchema: { type: "object", required: ["typeId"], properties: {
        typeId: { type: "string" }, where: { type: "object" }, limit: { type: "integer", minimum: 0, maximum: 1000 },
        offset: { type: "integer", minimum: 0 }, orderBy: { type: "string" }, desc: { type: "boolean" } } },
      run: async (p, a) => {
        const typeId = str(a.typeId, "typeId");
        needType(typeId);
        const w = await scoper(p).scopedWhere(typeId, where(a.where));
        const page = await store.searchPage(typeId, { where: w, limit: optInt(a.limit, "limit", 0, 1000) ?? 100,
          offset: optInt(a.offset, "offset", 0, 1_000_000), orderBy: a.orderBy == null ? undefined : str(a.orderBy, "orderBy", 64),
          desc: a.desc === true });
        return { typeId, objects: page.objects.map(view), total: page.total, offset: page.offset, limit: page.limit,
          hasMore: page.offset + page.objects.length < page.total };
      },
    },
    ontology_get: {
      description: "Get one object by type and primary key.",
      inputSchema: { type: "object", required: ["typeId", "pk"], properties: { typeId: { type: "string" }, pk: { type: "string" } } },
      run: async (p, a) => {
        const typeId = str(a.typeId, "typeId");
        needType(typeId);
        const o = await store.getObject(typeId, str(a.pk, "pk"));
        // Another tenant's row answers exactly like a missing one.
        if (!o || !(await scoper(p).visible(o))) throw new OntologyApiError(404, `No ${typeId} ${String(a.pk)}`);
        return { object: view(o) };
      },
    },
    ontology_neighbours: {
      description: "Objects one link away from an object, optionally for one link type and direction.",
      inputSchema: { type: "object", required: ["typeId", "pk"], properties: {
        typeId: { type: "string" }, pk: { type: "string" }, linkTypeId: { type: "string" }, direction: DIRECTION_SCHEMA } },
      run: async (p, a) => {
        const s = scoper(p);
        const typeId = str(a.typeId, "typeId");
        needType(typeId);
        const o = await store.getObject(typeId, str(a.pk, "pk"));
        if (!o || !(await s.visible(o))) throw new OntologyApiError(404, `No ${typeId} ${String(a.pk)}`);
        const linkTypeId = a.linkTypeId == null || a.linkTypeId === "" ? undefined : str(a.linkTypeId, "linkTypeId");
        const all = await store.neighbours(typeId, o.pk, { linkTypeId, direction: direction(a.direction) });
        const out = [];
        for (const n of all) if (await s.visible(n.object)) out.push({ linkTypeId: n.linkTypeId, direction: n.direction, object: view(n.object) });
        return { neighbours: out };
      },
    },
    ontology_reachable: {
      description: "Every object reachable within maxDepth links (1-6), with its distance.",
      inputSchema: { type: "object", required: ["typeId", "pk"], properties: {
        typeId: { type: "string" }, pk: { type: "string" }, maxDepth: { type: "integer", minimum: 1, maximum: 6 },
        direction: DIRECTION_SCHEMA, linkTypeIds: { type: "array", items: { type: "string" } } } },
      run: async (p, a) => {
        const s = scoper(p);
        const typeId = str(a.typeId, "typeId");
        needType(typeId);
        const o = await store.getObject(typeId, str(a.pk, "pk"));
        if (!o || !(await s.visible(o))) throw new OntologyApiError(404, `No ${typeId} ${String(a.pk)}`);
        let linkTypeIds: string[] | undefined;
        if (a.linkTypeIds != null) {
          if (!Array.isArray(a.linkTypeIds) || a.linkTypeIds.length > 20) throw new OntologyApiError(400, "linkTypeIds must be a list of up to 20");
          linkTypeIds = a.linkTypeIds.map((x, i) => str(x, `linkTypeIds[${i}]`));
        }
        const found = await store.reachable(typeId, o.pk, { maxDepth: optInt(a.maxDepth, "maxDepth", 1, 6), direction: direction(a.direction), linkTypeIds });
        const out = [];
        for (const f of found) {
          const obj = await store.getObject(f.typeId, f.pk);
          if (obj && (await s.visible(obj))) out.push(f);
        }
        return { reachable: out };
      },
    },
    ontology_path: {
      description: "Shortest link path between two objects within maxDepth (1-6).",
      inputSchema: { type: "object", required: ["from", "to"], properties: { from: REF_SCHEMA, to: REF_SCHEMA,
        maxDepth: { type: "integer", minimum: 1, maximum: 6 }, direction: DIRECTION_SCHEMA } },
      run: async (p, a) => {
        const s = scoper(p);
        const from = ref(a.from, "from"), to = ref(a.to, "to");
        needType(from.typeId);
        needType(to.typeId);
        for (const r of [from, to]) {
          const o = await store.getObject(r.typeId, r.pk);
          if (!o || !(await s.visible(o))) throw new OntologyApiError(404, `No ${r.typeId} ${r.pk}`);
        }
        const path = await store.shortestPath(from, to, { maxDepth: optInt(a.maxDepth, "maxDepth", 1, 6), direction: direction(a.direction) });
        // A path through rows the principal cannot see would reveal them, so it is reported as no path.
        if (path) for (const step of path) {
          const o = await store.getObject(step.typeId, step.pk);
          if (!o || !(await s.visible(o))) return { path: null };
        }
        return { path: path ?? null };
      },
    },
    ontology_metric: {
      description: "Compute a governed metric (one canonical computation), optionally filtered and grouped by properties.",
      inputSchema: { type: "object", required: ["metricId"], properties: { metricId: { type: "string" }, where: { type: "object" },
        groupBy: { type: "array", items: { type: "string" }, maxItems: 5 } } },
      run: async (p, a) => {
        const metricId = str(a.metricId, "metricId");
        let compiled;
        try { compiled = metrics.get(metricId); } catch { throw new OntologyApiError(404, `Unknown metric: ${metricId}`); }
        let groupBy: string[] | undefined;
        if (a.groupBy != null) {
          if (!Array.isArray(a.groupBy) || a.groupBy.length > 5) throw new OntologyApiError(400, "groupBy must be a list of up to 5 properties");
          groupBy = a.groupBy.map((g, i) => str(g, `groupBy[${i}]`, 64));
        }
        const w = await scoper(p).scopedWhere(compiled.metric.targetTypeId, where(a.where));
        return await metrics.compute(metricId, { where: w, groupBy });
      },
    },
    ontology_lineage_impact: {
      description: "Downstream impact of a lineage node (e.g. field:Node.state): everything that depends on it.",
      inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" }, depth: { type: "integer", minimum: 1, maximum: 32 } } },
      run: async (_p, a) => lineage.impact(str(a.id, "id", 240), { depth: optInt(a.depth, "depth", 1, 32) }),
    },
    ontology_lineage_upstream: {
      description: "Upstream provenance of a lineage node: the sources and transforms it comes from.",
      inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" }, depth: { type: "integer", minimum: 1, maximum: 32 } } },
      run: async (_p, a) => lineage.upstream(str(a.id, "id", 240), { depth: optInt(a.depth, "depth", 1, 32) }),
    },
    ontology_audit: {
      description: "Read the append-only action audit log (admin).",
      inputSchema: { type: "object", properties: { afterSeq: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 1000 },
        actionId: { type: "string" } } },
      run: async (p, a) => {
        needAdmin(p);
        return { entries: await audit.list({ afterSeq: optInt(a.afterSeq, "afterSeq", 0, Number.MAX_SAFE_INTEGER),
          limit: optInt(a.limit, "limit", 1, 1000), actionId: a.actionId == null || a.actionId === "" ? undefined : str(a.actionId, "actionId") }) };
      },
    },
    ontology_audit_verify: {
      description: "Recompute the audit log's hash chain and report the first broken entry, if any (admin).",
      inputSchema: { type: "object", properties: {} },
      run: async (p) => { needAdmin(p); return audit.verify(); },
    },
    ontology_summary: {
      description: "Counts of stored objects per object type and links per link type, plus audit log length and chain status (admin).",
      inputSchema: { type: "object", properties: {} },
      run: async (p) => {
        needAdmin(p);
        const objects: Record<string, number> = {};
        for (const t of registry.listObjectTypes()) objects[t.id] = 0;
        for (const r of await store.sql.all<{ type_id: string; n: number }>(`SELECT type_id, COUNT(*) AS n FROM ontology_objects GROUP BY type_id`)) objects[r.type_id] = r.n;
        const links: Record<string, number> = {};
        for (const l of registry.listLinkTypes()) links[l.id] = 0;
        for (const r of await store.sql.all<{ link_type_id: string; n: number }>(`SELECT link_type_id, COUNT(*) AS n FROM ontology_links GROUP BY link_type_id`)) links[r.link_type_id] = r.n;
        const chain = await audit.verify();
        const last = await store.sql.get<{ n: number; seq: number | null }>(`SELECT COUNT(*) AS n, MAX(seq) AS seq FROM ontology_audit`);
        return { objects, links, metrics: registry.listMetricDefinitions().length, actions: actions.describe(p).length,
          audit: { entries: last?.n ?? 0, lastSeq: last?.seq ?? null, chain } };
      },
    },
    ontology_sync_product: {
      description: "Mirror the product's live hotspots, routers and recent quality samples into the ontology (admin).",
      inputSchema: { type: "object", properties: { sinceDays: { type: "integer", minimum: 1, maximum: MAX_SYNC_WINDOW_DAYS },
        maxSamples: { type: "integer", minimum: 1, maximum: MAX_SYNC_SAMPLES } } },
      run: async (p, a) => {
        needAdmin(p);
        const days = optInt(a.sinceDays, "sinceDays", 1, MAX_SYNC_WINDOW_DAYS) ?? 7;
        const now = store.now();
        return syncProductData({ sql: store.sql, store, now, since: now - days * 86_400_000,
          maxSamples: optInt(a.maxSamples, "maxSamples", 1, MAX_SYNC_SAMPLES) });
      },
    },
  };

  const ADMIN_TOOLS = new Set(["ontology_audit", "ontology_audit_verify", "ontology_summary", "ontology_sync_product"]);
  const ACTION_PREFIX = "action_";

  function tools(p: Principal): ToolDescriptor[] {
    const out: ToolDescriptor[] = Object.entries(reads)
      .filter(([name]) => isAdmin(p) || !ADMIN_TOOLS.has(name))
      .map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema,
        annotations: { readOnlyHint: name !== "ontology_sync_product" } }));
    for (const d of actions.describe(p)) {
      if (!d.allowed) continue;
      const required = Object.entries(d.parameters).filter(([, v]) => v.required).map(([k]) => k);
      out.push({
        name: ACTION_PREFIX + d.id,
        description: `${d.description || d.name}. Preconditions: ${d.preconditions.join(", ") || "none"}. Set dryRun to preview the change without committing.`,
        inputSchema: { type: "object", required, additionalProperties: false, properties: {
          ...Object.fromEntries(Object.entries(d.parameters).map(([k, v]) => [k, { ...jsonType(v), ...("enum" in v ? { enum: v.enum } : {}) }])),
          dryRun: { type: "boolean", description: "Return the planned change without committing it" } } },
        annotations: { readOnlyHint: false, destructiveHint: false },
      });
    }
    return out;
  }

  async function runAction(p: Principal, actionId: string, params: unknown, dryRun: unknown) {
    if (!isObj(params)) throw new OntologyApiError(400, "params must be an object");
    if (dryRun !== undefined && typeof dryRun !== "boolean") throw new OntologyApiError(400, "dryRun must be true or false");
    return actions.invoke(p, actionId, params, { dryRun: dryRun === true });
  }

  /** Run one tool by name, as an agent would. */
  async function call(p: Principal, name: string, args: Record<string, unknown>): Promise<unknown> {
    if (name.startsWith(ACTION_PREFIX)) {
      const { dryRun, ...params } = args;
      return runAction(p, name.slice(ACTION_PREFIX.length), params, dryRun);
    }
    const t = Object.hasOwn(reads, name) ? reads[name] : undefined;
    if (!t) throw new OntologyApiError(404, `Unknown tool: ${name}`);
    return t.run(p, args);
  }

  const ACTION_STATUS: Record<string, number> = { committed: 200, dry_run: 200, denied: 403, invalid: 400, precondition_failed: 409 };

  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });

  const statusOf = (e: unknown): { status: number; message: string } | null => {
    if (e instanceof OntologyApiError) return { status: e.status, message: e.message };
    if (e instanceof OntologyError) {
      const status = /^unknown_(type|link_type|metric|lineage_node|lineage_ref|action)$/.test(e.code) ? 404 : 400;
      return { status, message: e.message };
    }
    return null;
  };

  /**
   * Answer /api/ontology/*. `readBody` is the host app's capped JSON reader. Returns null for other paths.
   * Errors the host app knows (its own HttpError from readBody) are rethrown for it to answer.
   */
  return {
    tools,
    call,
    async handle(req: Request, url: URL, readBody: () => Promise<Record<string, unknown>>): Promise<Response | null> {
      const path = url.pathname;
      if (!path.startsWith("/api/ontology/")) return null;
      const m = req.method;
      const q = (k: string) => url.searchParams.get(k) ?? undefined;
      const p = await opts.principal(req);
      if (!p) return reply(401, { error: "An ontology key is required (x-node-ontology-key)." });
      try {
        if (path === "/api/ontology/tools" && m === "GET") return reply(200, { tools: tools(p) });
        if (path === "/api/ontology/tools/call" && m === "POST") {
          const b = await readBody();
          const name = str(b.name, "name", 100);
          const args = b.arguments === undefined ? {} : b.arguments;
          if (!isObj(args)) throw new OntologyApiError(400, "arguments must be an object");
          try {
            const result = await call(p, name, args);
            const isError = isObj(result) && result.ok === false;
            return reply(200, { isError, content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
          } catch (e) {
            const s = statusOf(e);
            if (!s) throw e;
            // MCP reports tool failures in the result, not as transport errors.
            return reply(200, { isError: true, content: [{ type: "text", text: s.message }], structuredContent: { error: s.message, status: s.status } });
          }
        }
        if (path === "/api/ontology/schema" && m === "GET") return reply(200, await call(p, "ontology_schema", {}));
        if (path === "/api/ontology/path" && m === "POST") return reply(200, await call(p, "ontology_path", await readBody()));
        if (path === "/api/ontology/lineage/impact" && m === "GET") return reply(200, await call(p, "ontology_lineage_impact", { id: q("id"), depth: q("depth") }));
        if (path === "/api/ontology/lineage/upstream" && m === "GET") return reply(200, await call(p, "ontology_lineage_upstream", { id: q("id"), depth: q("depth") }));
        if (path === "/api/ontology/audit" && m === "GET") return reply(200, await call(p, "ontology_audit", { afterSeq: q("afterSeq"), limit: q("limit"), actionId: q("action") }));
        if (path === "/api/ontology/audit/verify" && m === "GET") return reply(200, await call(p, "ontology_audit_verify", {}));
        if (path === "/api/ontology/summary" && m === "GET") return reply(200, await call(p, "ontology_summary", {}));
        if (path === "/api/ontology/sync" && m === "POST") return reply(200, await call(p, "ontology_sync_product", await readBody()));

        const seg = path.slice("/api/ontology/".length).split("/").map((s) => { try { return decodeURIComponent(s); } catch { return "\u0000"; } });
        if (seg[0] === "metrics" && seg.length === 2 && m === "POST") {
          const b = await readBody();
          return reply(200, await call(p, "ontology_metric", { metricId: seg[1], where: b.where, groupBy: b.groupBy }));
        }
        if (seg[0] === "actions" && seg.length === 2 && m === "POST") {
          const b = await readBody();
          const r = await runAction(p, str(seg[1], "action"), b.params ?? {}, b.dryRun);
          return reply(ACTION_STATUS[r.outcome] ?? 200, r);
        }
        if (seg[0] === "objects") {
          if (seg.length === 3 && seg[2] === "search" && m === "POST") return reply(200, await call(p, "ontology_search", { ...(await readBody()), typeId: seg[1] }));
          if (seg.length === 3 && m === "GET") return reply(200, await call(p, "ontology_get", { typeId: seg[1], pk: seg[2] }));
          if (seg.length === 4 && seg[3] === "neighbours" && m === "GET") {
            return reply(200, await call(p, "ontology_neighbours", { typeId: seg[1], pk: seg[2], linkTypeId: q("link"), direction: q("direction") }));
          }
          if (seg.length === 4 && seg[3] === "reachable" && m === "GET") {
            return reply(200, await call(p, "ontology_reachable", { typeId: seg[1], pk: seg[2], maxDepth: q("depth"), direction: q("direction") }));
          }
        }
        return reply(404, { error: "Not found." });
      } catch (e) {
        const s = statusOf(e);
        if (!s) throw e;
        return reply(s.status, { error: s.message });
      }
    },
  };
}

export type OntologyApi = ReturnType<typeof createOntologyApi>;
