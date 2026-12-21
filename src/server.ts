// Local Node server: the same API as the Worker, plus the web app from ./web with the same headers.
// Production runs on Cloudflare Workers (src/worker.ts); this is for development and tests.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, PAGE_HEADERS, type Options } from "./app.ts";
import { nodeSqlite } from "./sqlite-node.ts";
import { openStore, type Store } from "./store.ts";
import { pruneExpiredSafely, sweepUnconsentedHotspots } from "./sweep.ts";
import { ontologyFromEnv, type OntologyHandler } from "./ontology/wire.ts";

const WEB = fileURLToPath(new URL("../web/", import.meta.url));
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png",
};

/** Hard cap on any request body the local server will buffer; the API's own per-route caps are far lower. */
export const MAX_REQUEST_BYTES = 1_048_576;

class TooLarge extends Error {}

/** Retention pruning now and then daily, the local counterpart of the Worker's cron. Doesn't keep the process alive. */
export function scheduleRetention(store: Store, everyMs = 86_400_000, ontology?: OntologyHandler): NodeJS.Timeout {
  const run = () => { void pruneExpiredSafely(store).then(() => ontology?.sync?.()); };
  run();
  return setInterval(run, everyMs).unref();
}

/** Request URL on a fixed local origin. A target like "//host/path" must stay a path: parsed
 * against a base it would be read as a network-path reference, moving "host" into the authority
 * and routing "/path" instead of what was asked. */
export function localUrl(target: string | undefined): URL {
  return new URL("/" + (target ?? "").replace(/^\/+/, ""), "http://localhost");
}

async function toRequest(req: IncomingMessage): Promise<Request> {
  const declared = Number(req.headers["content-length"] ?? "");
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) throw new TooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_REQUEST_BYTES) throw new TooLarge(); // stop buffering mid-stream
    chunks.push(c as Buffer);
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  const hasBody = req.method !== "GET" && req.method !== "HEAD" && chunks.length > 0;
  return new Request(localUrl(req.url), { method: req.method, headers, body: hasBody ? Buffer.concat(chunks) : undefined });
}

async function serveStatic(res: ServerResponse, path: string) {
  const rel = path === "/" ? "index.html" : path.slice(1);
  const file = normalize(join(WEB, rel));
  let data: Buffer;
  let served = file;
  if (!file.startsWith(normalize(WEB)) || rel === "_headers") served = join(WEB, "index.html");
  try {
    data = await readFile(served);
  } catch {
    served = join(WEB, "index.html");
    data = await readFile(served); // the app handles its own routes
  }
  const type = TYPES[extname(served)] ?? "text/html; charset=utf-8";
  res.writeHead(200, { "content-type": type, ...PAGE_HEADERS, "cache-control": type.startsWith("text/html") || rel === "sw.js" ? "no-cache" : "public, max-age=3600" });
  res.end(data);
}

export function createNodeHandler(opts: Partial<Options> = {}) {
  const env = opts.env ?? process.env;
  let store = opts.store;
  let ontology = opts.ontology;
  if (!store) {
    const sql = nodeSqlite(process.env.NODE_DB ?? "node.db");
    store = openStore(sql, env);
    ontology ??= ontologyFromEnv(sql, env); // same database file; off unless ONTOLOGY_PRINCIPALS is set
  }
  const handle = createApp({ ...opts, store, env, ontology });
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const r = await handle(await toRequest(req));
      if (r) {
        res.writeHead(r.status, Object.fromEntries(r.headers));
        res.end(Buffer.from(await r.arrayBuffer()));
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Method not allowed." }));
        return;
      }
      await serveStatic(res, localUrl(req.url).pathname);
    } catch (e) {
      if (e instanceof TooLarge) {
        if (!res.headersSent) res.writeHead(413, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ error: "Request too large." }));
        req.resume(); // drain/discard whatever is still arriving; the socket closes after the reply
        return;
      }
      console.error("node: unexpected error", e instanceof Error ? e.message : e);
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Something went wrong." }));
    }
  };
}

/** PORT from the environment: unset/blank means 8080; anything else must be an integer 1-65535
 * (Number("") is 0, which would silently bind a random port, and "abc" is NaN). */
export function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 8080;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`PORT must be an integer from 1 to 65535, got ${JSON.stringify(raw)}`);
  return n;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = parsePort(process.env.PORT);
  const sql = nodeSqlite(process.env.NODE_DB ?? "node.db");
  const store = openStore(sql, process.env);
  sweepUnconsentedHotspots(store).then(
    (r) => r.hotspots && console.warn(`node: switched off ${r.hotspots} hotspot(s) of ${r.owners} host(s) without hosting consent`),
    (e) => console.error("node: consent sweep failed", e instanceof Error ? e.message : e),
  );
  const ontology = ontologyFromEnv(sql, process.env);
  scheduleRetention(store, undefined, ontology);
  createServer(createNodeHandler({ store, ontology })).listen(port, () => console.log(`Nøde listening on http://localhost:${port}`));
}
