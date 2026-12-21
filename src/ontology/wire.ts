/**
 * Turn the ontology on for a running Nøde (src/server.ts locally, src/worker.ts on Cloudflare).
 *
 * The surface is off unless ONTOLOGY_PRINCIPALS is set: JSON of { "<sha256 hex of key>": { id, roles, attrs? } }.
 * Only key hashes live in configuration; the key travels in the x-node-ontology-key header. The domain's
 * tables (ontology_*) live in the same database as the rest of the app and are created on first use, so a
 * cold start costs nothing until someone actually calls /api/ontology/*.
 */
import type { Sql } from "../sql.ts";
import { createOntologyApi, keyPrincipals, type OntologyApi } from "./api.ts";
import { domainReadScope, openDomain } from "./domain.ts";
import { OntologyStore } from "./store.ts";
import { syncProductData, type ProductSyncReport } from "./sync.ts";

/** What the host app needs from the ontology: only the request handler. */
export type OntologyHandler = Pick<OntologyApi, "handle"> & {
  /** Mirror live product data into the ontology (the scheduled path); never throws, returns null on failure. */
  sync?: () => Promise<ProductSyncReport | null>;
};

/**
 * The ontology handler for this environment, or undefined when ONTOLOGY_PRINCIPALS is unset or blank.
 * An invalid ONTOLOGY_PRINCIPALS throws here, at startup, rather than silently leaving the surface open or shut.
 * If opening the domain fails (for example a transient D1 error) the next request tries again.
 */
export function ontologyFromEnv(sql: Sql, env: Record<string, unknown>, now: () => number = Date.now): OntologyHandler | undefined {
  const raw = env.ONTOLOGY_PRINCIPALS;
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) return undefined;
  const principal = keyPrincipals(raw);
  let ready: Promise<{ api: OntologyApi; store: OntologyStore }> | null = null;
  const open = () =>
    (ready ??= openDomain((r) => new OntologyStore(r, sql, now))
      .then((domain) => ({ api: createOntologyApi({ domain, principal, readScope: domainReadScope }), store: domain.store }))
      .catch((e) => { ready = null; throw e; }));
  const api = async () => (await open()).api;
  return {
    async sync() {
      try {
        const { store } = await open();
        return await syncProductData({ sql, store, now: now() });
      } catch (e) {
        console.error("node: ontology sync failed:", e instanceof Error ? e.message : e);
        return null;
      }
    },
    async handle(req, url, readBody) {
      if (!url.pathname.startsWith("/api/ontology/")) return null;
      return (await api()).handle(req, url, readBody);
    },
  };
}
