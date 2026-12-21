// Nøde on Cloudflare Workers: the API on D1, the web app from Workers static assets.
// Static files are served by the assets layer with headers from web/_headers; only /api/* and
// /healthz reach this code (run_worker_first in wrangler.jsonc).
import { createApp } from "./app.ts";
import { d1, type D1Like } from "./sql.ts";
import { openStore, type Store } from "./store.ts";
import { pruneExpiredSafely, sweepUnconsentedHotspots } from "./sweep.ts";
import { ontologyFromEnv } from "./ontology/wire.ts";

interface Env {
  DB: D1Like;
  ASSETS: { fetch(req: Request): Promise<Response> };
  CID_ISSUER?: string;
  CID_PUBLIC_ISSUER?: string;
  TELEMETRY_IP?: RateLimit;
  TELEMETRY_HOTSPOT?: RateLimit;
  ROUTER_LIMIT?: RateLimit;
  /** Secret: JSON of { "<sha256 of key>": { id, roles, attrs? } }. Unset = /api/ontology/* answers 404. */
  ONTOLOGY_PRINCIPALS?: string;
}

interface RateLimit { limit(o: { key: string }): Promise<{ success: boolean }> }
const limiter = (rl?: RateLimit) => rl && (async (key: string) => (await rl.limit({ key })).success);

let cached: { db: D1Like; store: Store; handle: ReturnType<typeof createApp> } | null = null;

interface Ctx { waitUntil(p: Promise<unknown>): void }

/** Switch off hotspots whose owners no longer grant host_bandwidth (see src/sweep.ts). Never throws. */
async function sweep(store: Store) {
  try {
    const r = await sweepUnconsentedHotspots(store);
    if (r.hotspots) console.warn(`node: switched off ${r.hotspots} hotspot(s) of ${r.owners} host(s) without hosting consent`);
  } catch (e) {
    console.error("node: consent sweep failed", e instanceof Error ? e.message : e);
  }
}

/** The ontology surface, or off (404) with a log line if ONTOLOGY_PRINCIPALS is invalid; the rest of the API keeps serving. */
function ontologyOrOff(sql: ReturnType<typeof d1>, env: Env) {
  try {
    return ontologyFromEnv(sql, env as unknown as Record<string, unknown>);
  } catch (e) {
    console.error("node: ontology disabled:", e instanceof Error ? e.message : e);
    return undefined;
  }
}

export default {
  async fetch(req: Request, env: Env, ctx?: Ctx): Promise<Response> {
    if (!cached || cached.db !== env.DB) {
      const sql = d1(env.DB);
      const store = openStore(sql, env as unknown as Record<string, unknown>);
      cached = { db: env.DB, store, handle: createApp({
        store, env: env as unknown as Record<string, unknown>,
        ontology: ontologyOrOff(sql, env),
        limits: { ip: limiter(env.TELEMETRY_IP), hotspot: limiter(env.TELEMETRY_HOTSPOT), router: limiter(env.ROUTER_LIMIT) },
      }) };
      // Once per isolate, after the response: a cheap consent check over active hotspots only.
      ctx?.waitUntil(sweep(cached.store));
    }
    const r = await cached.handle(req);
    return r ?? env.ASSETS.fetch(req);
  },
  /** Cron trigger (wrangler.jsonc "triggers.crons", daily): consent sweep and retention pruning. */
  async scheduled(_event: unknown, env: Env, ctx: Ctx): Promise<void> {
    const store = openStore(d1(env.DB), env as unknown as Record<string, unknown>);
    const sql = d1(env.DB);
    const ontology = ontologyOrOff(sql, env);
    // The product tables are created lazily by the store, so mirror into the ontology only after the sweep has opened them.
    ctx.waitUntil(Promise.all([sweep(store), pruneExpiredSafely(store)]).then(() => ontology?.sync?.()));
  },
};
