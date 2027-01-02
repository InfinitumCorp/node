/**
 * Real-data sync: mirrors the product's own tables into ontology objects so agents query live rows through the
 * governed surface instead of guessing where to look.
 *
 * What is mapped:
 *   hotspots           -> Node (kind "host")            + Tenant-owns-Node
 *   routers            -> Node (kind "gateway")         + Tenant-owns-Node
 *   quality_samples    -> HealthCheck (node_id = hotspot) + Node-checked_by-HealthCheck
 *   router/hotspot owner -> Tenant (stable pseudonymous id, never the account id itself)
 *
 * Privacy: routers.key_hash is never selected; accounts are not read. The owner account is represented by
 * tenantIdForOwner(owner), a one-way hash prefix, so the ontology is not a second directory of account ids.
 * A governed drain_node action (Node.state = "draining") is preserved: sync never turns a drained node back online.
 * Sync is idempotent (upserts + idempotent links) and prunes HealthChecks older than the sync window, matching the
 * product's own analytics retention.
 */
import type { Sql } from "../sql.ts";
import { sha256 } from "../store.ts";
import type { OntologyStore } from "./store.ts";

export const DEFAULT_SYNC_WINDOW_MS = 7 * 86_400_000;
export const MAX_SYNC_SAMPLES = 2000;
export const MAX_SYNC_WINDOW_DAYS = 90;

/** Stable pseudonymous tenant id for an owner account id. */
export async function tenantIdForOwner(owner: string): Promise<string> {
  return "tn_" + (await sha256("node:ontology:tenant:" + owner)).slice(0, 16);
}

export interface ProductSyncOptions {
  sql: Sql;
  store: OntologyStore;
  /** Wall clock used for pause checks and the default window; defaults to Date.now(). */
  now?: number;
  /** Only quality samples at or after this time are mirrored (default: now - 7 days). */
  since?: number;
  /** Cap on quality samples per run (latest first); default and max MAX_SYNC_SAMPLES. */
  maxSamples?: number;
}

export interface ProductSyncReport {
  at: number;
  since: number;
  tenants: number;
  nodes: number;
  healthChecks: number;
  links: number;
  skipped: number;
  pruned: number;
}

type HotspotRow = { id: string; owner: string; area: string | null; active: number; paused_until: number | null };
type RouterRow = { id: string; hotspot: string; owner: string; created_at: number; state: string | null };
type SampleRow = { hotspot: string; hour: number; session: string; latency_ms: number | null; ok: number };

/** The Node.state a router reports; a drained node stays drained. */
const routerState = (reported: string | null, existing: unknown): string =>
  existing === "draining" ? "draining" : reported === "sharing" ? "online" : "offline";

export async function syncProductData(opts: ProductSyncOptions): Promise<ProductSyncReport> {
  const { sql, store } = opts;
  const at = opts.now ?? Date.now();
  // Never look back further than the max window, and ignore a non-finite value (direct callers bypass the tool's validation).
  const floor = at - MAX_SYNC_WINDOW_DAYS * 86_400_000;
  const requested = typeof opts.since === "number" && Number.isFinite(opts.since) ? opts.since : at - DEFAULT_SYNC_WINDOW_MS;
  const since = Math.min(at, Math.max(floor, requested));
  const maxSamples = Math.min(MAX_SYNC_SAMPLES, Math.max(0, opts.maxSamples ?? MAX_SYNC_SAMPLES));
  const report: ProductSyncReport = { at, since, tenants: 0, nodes: 0, healthChecks: 0, links: 0, skipped: 0, pruned: 0 };

  const tenants = new Set<string>();
  const tenant = async (owner: string): Promise<string> => {
    const id = await tenantIdForOwner(owner);
    if (!tenants.has(id)) {
      tenants.add(id);
      await store.putObject("Tenant", { id, name: `Account ${id.slice(-6)}` });
      report.tenants++;
    }
    return id;
  };

  // Hotspots first so health checks can attach to their host node.
  const hotspots = await sql.all<HotspotRow>(
    `SELECT h.id, h.owner, h.area, h.active, p.until AS paused_until
     FROM hotspots h LEFT JOIN hotspot_pauses p ON p.hotspot = h.id ORDER BY h.id`);
  const hotspotArea = new Map<string, string>();
  for (const h of hotspots) {
    const tid = await tenant(h.owner);
    const area = typeof h.area === "string" && h.area ? h.area.slice(0, 5) : undefined;
    if (area) hotspotArea.set(h.id, area);
    const online = Number(h.active) !== 0 && !(h.paused_until != null && Number(h.paused_until) > at);
    const existing = await store.getObject("Node", h.id);
    const state = existing?.data.state === "draining" ? "draining" : online ? "online" : "offline";
    await store.putObject("Node", { id: h.id, tenant_id: tid, kind: "host", state, ...(area ? { area } : {}) });
    await store.link("Tenant-owns-Node", tid, h.id);
    report.nodes++;
    report.links++;
  }

  // Routers: never select key_hash.
  const routers = await sql.all<RouterRow>(`SELECT id, hotspot, owner, created_at, state FROM routers ORDER BY id`);
  for (const r of routers) {
    const tid = await tenant(r.owner);
    const existing = await store.getObject("Node", r.id);
    const state = routerState(r.state, existing?.data.state);
    const area = hotspotArea.get(r.hotspot);
    await store.putObject("Node", { id: r.id, tenant_id: tid, kind: "gateway", state,
      ...(area ? { area } : {}), registered_at: Number(r.created_at) });
    await store.link("Tenant-owns-Node", tid, r.id);
    report.nodes++;
    report.links++;
  }

  // Health checks from anonymous quality samples, newest first within the window.
  const samples = await sql.all<SampleRow>(
    `SELECT hotspot, hour, session, latency_ms, ok FROM quality_samples WHERE hour >= ?
     ORDER BY hour DESC, hotspot, session LIMIT ?`, since, maxSamples);
  for (const s of samples) {
    if (!hotspotArea.has(s.hotspot) && !(await store.getObject("Node", s.hotspot))) {
      report.skipped++;
      continue;
    }
    const id = "hc_" + (await sha256(`${s.hotspot}|${Number(s.hour)}|${String(s.session)}`)).slice(0, 24);
    const latency = typeof s.latency_ms === "number" && Number.isFinite(s.latency_ms) ? s.latency_ms : undefined;
    await store.putObject("HealthCheck", { id, node_id: s.hotspot, at: Number(s.hour), ok: Number(s.ok) !== 0,
      ...(latency !== undefined ? { latency_ms: latency } : {}) });
    await store.link("Node-checked_by-HealthCheck", s.hotspot, id);
    report.healthChecks++;
    report.links++;
  }

  // Keep the ontology's health checks within the same window as the sync.
  for (;;) {
    const stale = await store.search("HealthCheck", { where: { at: { lt: since } }, limit: 1000 });
    if (!stale.length) break;
    for (const o of stale) if (await store.deleteObject("HealthCheck", o.pk)) report.pruned++;
    if (stale.length < 1000) break;
  }

  return report;
}
