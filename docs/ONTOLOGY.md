# Nøde ontology

A Databricks Unity Ontology–style semantic layer for the Nøde network. The idea is to define once how the
network's data connects and how its KPIs are computed. Then people, dashboards and AI agents all read the same
meaning of "a node", "uptime" or "peer count". They don't have to guess which table to look at or how to
aggregate it.

Everything lives in `src/ontology/` and persists through the app's own `Sql` surface: Cloudflare D1 in
production and `node:sqlite` locally and in tests. There's no separate engine or service.

| File | What it holds |
|------|---------------|
| `registry.ts` | Object, link, metric and action **types** (the schema) |
| `store.ts` | Object and link **instances**: validated writes, search, neighbours, reachability, shortest path |
| `metrics.ts` | Governed metric grammar, compiler and group-by aggregation |
| `lineage.ts` | Lineage/provenance DAG, impact analysis |
| `actions.ts` | Action engine: typed params, RBAC/ABAC, preconditions, dry-run, hash-chained audit |
| `domain.ts` | The Nøde domain itself: types, metrics, lineage, action executors, tenant read scope |
| `api.ts` | HTTP routes and MCP-style tool descriptors for agents |
| `wire.ts` | Turns the surface on from `ONTOLOGY_PRINCIPALS` in `server.ts` / `worker.ts` |

## Model

### Object types
An object type has an `id`, a `primaryKey`, typed `properties` (`string | number | boolean | object | array`,
optionally `required`), a `schemaVersion`, `metadata` (owner, tags, domain version) and a `deprecated` flag.
Every write (`store.putObject`) is validated against its type. Unknown types, missing required properties,
wrong types and a missing primary key are refused, and so are writes to a deprecated type. Each row records the
`schema_version` it was written under, plus `created_at` and `updated_at`.

Registration itself is checked: ids must match `[A-Za-z][A-Za-z0-9_-]{0,63}`, property names must be
identifiers, every property `type` must be one of `string | number | boolean | object | array`, and the primary
key must be a declared `string` or `number` property. Bad metadata (non-object, or `tags` that aren't strings)
is refused with `OntologySchemaError`. Registry getters return copies, so callers can't mutate the schema by
accident.

Schema evolution is explicit. `registry.updateObjectType(id, { properties, name, metadata, schemaVersion,
change })` bumps the version (default: current + 1; it must increase) and appends a `{ schemaVersion, at,
change }` record to `getObjectTypeHistory(id)`. Removing a property or changing its type is a breaking change
and is refused unless you pass `{ allowBreaking: true }`; the primary key can never be removed or retyped.
`deprecateObjectType(id, true|false)` flips the `deprecated` flag (and is recorded in the history). Writes to a
deprecated type are refused, while reads keep working. Link types have `deprecateLinkType` and
`getLinkTypeHistory` too; links of a deprecated link type are refused. The schema endpoint includes each
type's `history`.

Nøde types: **Tenant**, **Node**, **Peer**, **Service**, **Route**, **HealthCheck**. `Node.area` holds only a
coarse area code, never a precise location.

### Link types
Links are typed and directional, with a source type, a target type and a cardinality (`one-to-one`,
`one-to-many`, `many-to-one`, `many-to-many`). `store.link` checks that both endpoints exist, that they have
the declared types and that the cardinality allows the link. For example, a Service can only be hosted by one Node.

Nøde links: `Node-peers_with-Node` (many-to-many), `Node-hosts-Service`, `Service-exposes-Route`,
`Tenant-owns-Node` and `Node-checked_by-HealthCheck` (all one-to-many).

### Metrics (governed KPIs)
Each metric has one canonical computation in a small, type-checked grammar:

```
count(*) | count(prop) | sum(prop) | avg(prop) | min(prop) | max(prop) | ratio(boolProp)
sum|avg|min|max(degree(<LinkTypeId>))
```

`compileMetric` rejects anything outside the grammar, unknown properties or links, and functions that don't fit
the property type (for example `sum` over a string). A query takes a `where` filter and `groupBy` properties and
returns `{ group, value, count }` rows.

| Metric | Type | Computation |
|--------|------|-------------|
| `uptime` | HealthCheck | `ratio(ok)` (group by `node_id` for per-node uptime) |
| `latency` | HealthCheck | `avg(latency_ms)` |
| `peer_count` | Node | `sum(degree(Node-peers_with-Node))` |
| `node_count` | Node | `count(*)` |
| `service_restarts` | Service | `sum(restarts)` |

### Query engine
`OntologyStore` provides:

- `getObject`
- `search(type, { where, orderBy, desc, limit, offset })`
- `neighbours(type, pk, { linkTypeId, direction })`
- `reachable` (multi-hop, depth-limited)
- `shortestPath` (bounded breadth-first search)

Filters are equality, or `{ eq, ne, gt, gte, lt, lte, in, contains }` for each property. Every traversal has a
hard depth cap.

## Lineage and provenance
`LineageGraph` keeps a DAG in `ontology_lineage_nodes` and `ontology_lineage_edges`. Node ids carry their kind as
a prefix: `source:`, `transform:`, `object:`, `field:Type.prop`, `link:`, `metric:`, `action:`, `consumer:` and
`agent:`. Ids that refer to the ontology are checked against the registry. Each edge records a relation,
`recorded_by` and `created_at`. Self-edges and cycles are refused.

- `syncFromRegistry()` derives edges from the schema (field→object, field/link→metric, object→link,
  object→action), so lineage can't drift from the types.
- `DOMAIN_LINEAGE` declares the real ingest paths. For example, `source:d1.quality_samples →
  transform:telemetry_ingest → field:HealthCheck.ok → metric:uptime → consumer:api.reports.connectivity`.
- `impact(id, depth)` lists everything downstream, grouped by kind, with the shortest path to each item. The
  impact of an object includes the impact of all its fields. `upstream(id, depth)` gives provenance.

## Actions, policies and audit
An action type, such as `register_node`, `drain_node` or `restart_service`, is bound to an object type. When an
action is invoked, the engine runs these steps in order:

1. **Typed parameters**: unknown, missing, wrong-type, enum and length checks.
2. **RBAC**: `policy.roles`. `admin` is always allowed.
3. **Row policy (ABAC)**: with `tenantScoped`, the target row's tenant must equal `principal.attrs.tenant_id`.
4. **Column policy**: `policy.columns[param]` limits who may set a given parameter. For example, only an
   `operator` may set a node's `area`.
5. **Preconditions**: named checks against live state, such as `node_exists`, `node_online`, `tenant_exists`
   or `node_not_registered`.
6. **Plan**: the executor returns a list of `put` and `link` operations with `before` and `after` values. With
   `dryRun: true`, the plan is returned and nothing is written.
7. **Commit**: the planned operations are applied.

Every outcome (`committed`, `dry_run`, `denied`, `invalid`, `precondition_failed`) is appended to
`ontology_audit`. Each entry has an explicit `seq`, the `prev_hash`, and a SHA-256 hash over the entry's
canonical JSON. `BEFORE UPDATE` and `BEFORE DELETE` triggers make the table append-only, and `audit.verify()`
recomputes the whole chain.

Nøde roles:

| Role | Allowed actions |
|------|-----------------|
| `admin` | Everything |
| `operator` | Register, drain and restart in its own tenant |
| `provisioner` | `register_node` in its own tenant, but may not set `area` |
| `agent` | `restart_service` in its own tenant |
| `viewer` | Read only |

### Read policy
Callers without the admin role are confined to their own tenant's rows by `domainReadScope`:

- Tenant and Node rows by id.
- Peer, Service and HealthCheck rows by `node_id`.
- Route rows by `service_id`.

Search and metric queries get the scope merged into their filter, so a caller's own filter can only narrow it.
Get and traversal calls hide rows that are out of scope. Another tenant's row answers **404**, exactly like a
row that doesn't exist. Types without a tenant rule are admin-only.

## Real data: syncing the product
`src/ontology/sync.ts` mirrors the product's own tables into the ontology, so agents query live rows instead of
a declarative sample:

| Product table | Ontology object | Link |
|---------------|-----------------|------|
| `hotspots` | `Node` (kind `host`; `state` online unless inactive or paused) | `Tenant-owns-Node` |
| `routers` | `Node` (kind `gateway`; `state` online while `sharing`, `registered_at` = `created_at`) | `Tenant-owns-Node` |
| `quality_samples` (within the window) | `HealthCheck` (`node_id` = hotspot, `at` = hour, `ok`, `latency_ms`) | `Node-checked_by-HealthCheck` |
| owner account id | `Tenant` with a stable pseudonymous id `tenantIdForOwner(owner)` | — |

Privacy: `routers.key_hash` is never selected and accounts are never read; the owner becomes
`tn_<16 hex of sha256("node:ontology:tenant:" + owner)>`, so the ontology is not a second directory of account
ids. A non-admin principal for that owner sets `attrs.tenant_id` to that same pseudonym.

Sync is idempotent (upserts and idempotent links), keeps only the last 7 days of quality samples by default
(`sinceDays` 1–90, at most 2000 samples per run, newest first) and deletes `HealthCheck` objects older than the
window. It never turns a `draining` node back online, so a governed `drain_node` survives later syncs.

Run it as an admin with `POST /api/ontology/sync { sinceDays?, maxSamples? }` or the `ontology_sync_product`
tool. It returns `{ at, since, tenants, nodes, healthChecks, links, skipped, pruned }`.

## API and agent surface
Turn it on by setting `ONTOLOGY_PRINCIPALS`. On Cloudflare this is a Worker secret (`wrangler secret put
ONTOLOGY_PRINCIPALS`); locally it is an environment variable. The value is JSON that holds only the **hashes** of
the keys:

```json
{ "<sha256 hex of key>": { "id": "agent:ops", "roles": ["agent"], "attrs": { "tenant_id": "t1" } } }
```

Callers send the key in the `x-node-ontology-key` header, never in a URL. The configuration behaves like this:

| Configuration | Result |
|---------------|--------|
| Unset or blank | `/api/ontology/*` answers 404 |
| Valid | Requests without a valid key get 401 |
| Invalid, local server | Startup fails |
| Invalid, Worker | The ontology is switched off and an error is logged; the rest of the API keeps serving |

The tables are created in the app's database on the first ontology request.

MCP-style tools:

- `GET /api/ontology/tools` lists the tool descriptors visible to the principal, with JSON Schema inputs and
  read-only or destructive hints.
- `POST /api/ontology/tools/call` takes `{ name, arguments }` and returns `{ isError, content, structuredContent }`.

Read tools: `ontology_schema`, `ontology_search`, `ontology_get`, `ontology_neighbours`, `ontology_reachable`,
`ontology_path`, `ontology_metric`, `ontology_lineage_impact`, `ontology_lineage_upstream`, `ontology_audit`
(admin), `ontology_audit_verify` (admin), `ontology_summary` (admin: object and link counts per type, audit length and chain status) and `ontology_sync_product` (admin). Action tools are named
`action_<id>` and accept `dryRun`.

REST routes are thin wrappers over the same tools:

```
GET  /api/ontology/schema
POST /api/ontology/objects/:type/search        { where?, limit?, offset?, orderBy?, desc? }
GET  /api/ontology/objects/:type/:pk
GET  /api/ontology/objects/:type/:pk/neighbours?link&direction
GET  /api/ontology/objects/:type/:pk/reachable?depth&direction
POST /api/ontology/path                        { from: {typeId, pk}, to: {typeId, pk}, maxDepth? }
POST /api/ontology/metrics/:id                 { where?, groupBy? }
GET  /api/ontology/lineage/impact?id&depth
GET  /api/ontology/lineage/upstream?id&depth
POST /api/ontology/actions/:id                 { params, dryRun? }  -> 200 / 400 / 403 / 409
GET  /api/ontology/audit?afterSeq&limit&action (admin)
GET  /api/ontology/audit/verify                (admin)
GET  /api/ontology/summary                      (admin) counts per type + audit chain status
POST /api/ontology/sync                        { sinceDays?, maxSamples? } (admin)
```

Request bodies are capped at 16 KB, like the rest of the API.

## Extending it
1. **A new object or link type**: register it in `registerDomainTypes` (`domain.ts`). Bump `schemaVersion` when
   its properties change and `DOMAIN_VERSION` when the domain changes. Set `deprecated: true` instead of
   deleting a type.
2. **Its read scope**: add a case to `domainReadScope`. Until you do, the type is admin-only.
3. **A metric**: add one entry to `DOMAIN_METRICS` with a computation in the grammar. It is compiled and
   type-checked at startup.
4. **Lineage**: add the type's real sources and consumers to `DOMAIN_LINEAGE`. Edges derived from the schema
   appear automatically.
5. **An action**: register the `ActionType` (parameters and preconditions), then `engine.bind` it in
   `bindDomainActions` with a policy and an executor whose `plan()` is pure. Define any new named preconditions
   with `definePrecondition`. The engine handles dry-run and audit.
6. **Tests**: add tests to the matching `test/ontology-*.test.ts` file. `npm test` picks up every
   `test/*.test.ts` file.

## Search pagination

`ontology_search` / `POST /api/ontology/objects/:type/search` now also return `total` (matches before paging, after tenant scoping), `offset`, `limit` and `hasMore`, so agents can page with `offset` without guessing. In code use `OntologyStore.searchPage`.

### Scheduled sync

When `ONTOLOGY_PRINCIPALS` is set, the Worker's daily cron trigger (`scheduled`) and the local server's daily timer
(`scheduleRetention`) call `sync()` on the ontology handler after retention pruning, so the ontology tracks the live
product without anyone calling `POST /api/ontology/sync`. A failed sync is logged and never breaks the cron. With the
surface off, nothing is synced.
