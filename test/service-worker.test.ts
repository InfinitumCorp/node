import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// Runs web/sw.js for real in a sandbox with fake service-worker globals, so the install precache,
// the API/non-GET bypass and the offline fallback are checked by behaviour, not by pattern.
const source = readFileSync(new URL("../web/sw.js", import.meta.url), "utf8");
const webDir = new URL("../web/", import.meta.url);

type Listener = (e: any) => void;

function loadWorker(opts: { fetch?: (req: any) => Promise<any>; cached?: Map<string, any>; addAllFails?: boolean } = {}) {
  const listeners: Record<string, Listener> = {};
  const cache = opts.cached ?? new Map<string, any>();
  const puts: string[] = [];
  const added: string[][] = [];
  const store = {
    open: async () => ({
      addAll: async (urls: string[]) => {
        added.push(urls);
        if (opts.addAllFails) throw new Error("precache failed");
      },
      put: async (req: any, res: any) => { puts.push(req.url); cache.set(req.url, res); },
    }),
  };
  const caches = {
    open: store.open,
    keys: async () => ["old-cache", "node-v29"],
    delete: async () => true,
    match: async (req: any) => {
      const key = typeof req === "string" ? req : new URL(req.url).pathname === "/" ? "/" : req.url;
      return cache.get(key);
    },
  };
  const self: any = {
    addEventListener: (type: string, fn: Listener) => { listeners[type] = fn; },
    skipWaiting: async () => undefined,
    clients: { claim: async () => undefined },
  };
  const deletedCaches: string[] = [];
  caches.delete = async (k: string) => { deletedCaches.push(k); return true; };
  runInNewContext(source, {
    self,
    caches,
    location: { origin: "https://node.test" },
    URL,
    fetch: opts.fetch ?? (async () => { throw new Error("offline"); }),
  });
  return { listeners, cache, puts, added, deletedCaches };
}

function fetchEvent(url: string, method = "GET") {
  const e: any = { request: { url, method }, responded: undefined as Promise<any> | undefined };
  e.respondWith = (p: Promise<any>) => { e.responded = p; };
  return e;
}

test("every precached shell file exists in web/, so the install step cannot fail on a missing file", async () => {
  const w = loadWorker();
  let installed: Promise<any> | undefined;
  w.listeners.install({ waitUntil: (p: Promise<any>) => { installed = p; } });
  await installed;
  assert.equal(w.added.length, 1);
  assert.ok(w.added[0]!.length > 0);
  for (const path of w.added[0]!) {
    if (path === "/") { assert.ok(existsSync(new URL("index.html", webDir))); continue; }
    // A folder page such as /privacy/ is served from its index.html, as Cloudflare and web/server.ts do.
    if (path.endsWith("/")) { assert.ok(existsSync(new URL("." + path + "index.html", webDir)), `precache entry ${path} has no index.html in web/`); continue; }
    assert.ok(existsSync(new URL("." + path, webDir)), `precache entry ${path} has no file in web/`);
  }
});

test("the store-listing pages (privacy policy and deletion) are precached, so they work offline too", async () => {
  const w = loadWorker();
  let installed: Promise<any> | undefined;
  w.listeners.install({ waitUntil: (p: Promise<any>) => { installed = p; } });
  await installed;
  assert.ok(w.added[0]!.includes("/privacy/"), "privacy policy page is not precached");
  assert.ok(w.added[0]!.includes("/account/delete/"), "deletion page is not precached");
});

test("a failed precache is passed to waitUntil, so the worker does not activate a half-filled shell", async () => {
  const w = loadWorker({ addAllFails: true });
  let installed: Promise<any> | undefined;
  w.listeners.install({ waitUntil: (p: Promise<any>) => { installed = p; } });
  await assert.rejects(installed!, /precache failed/);
});

test("activate removes every cache except the current one", async () => {
  const w = loadWorker();
  let done: Promise<any> | undefined;
  w.listeners.activate({ waitUntil: (p: Promise<any>) => { done = p; } });
  await done;
  assert.deepEqual(w.deletedCaches, ["old-cache"]);
});

test("API calls, non-GET requests and cross-origin requests are left to the network untouched", () => {
  const w = loadWorker();
  for (const [url, method] of [
    ["https://node.test/api/me", "GET"],
    ["https://node.test/api/telemetry", "POST"],
    ["https://node.test/healthz", "GET"],
    ["https://node.test/app.js", "POST"],
    ["https://cdn.example/lib.js", "GET"],
  ] as const) {
    const e = fetchEvent(url, method);
    w.listeners.fetch(e);
    assert.equal(e.responded, undefined, `${method} ${url} must not be answered by the worker`);
  }
  assert.equal(w.puts.length, 0);
});

test("a same-origin GET is answered from the network and stored in the cache", async () => {
  const response = { status: 200, clone: () => ({ status: 200, clone: () => null }) };
  const w = loadWorker({ fetch: async () => response });
  const e = fetchEvent("https://node.test/app.js");
  w.listeners.fetch(e);
  assert.equal(await e.responded, response);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.puts, ["https://node.test/app.js"]);
});

test("when the network fails, a cached copy is served, and otherwise the app shell", async () => {
  const shell = { status: 200, name: "shell" };
  // The worker asks for the shell as "/", which Cache.match resolves against the origin.
  const cached = new Map<string, any>([["/", shell]]);
  const w = loadWorker({ cached });
  const e1 = fetchEvent("https://node.test/styles.css");
  w.listeners.fetch(e1);
  assert.equal(await e1.responded, shell, "unknown path falls back to the cached index shell");

  const cachedCss = { status: 200, name: "css" };
  cached.set("https://node.test/styles.css", cachedCss);
  const e2 = fetchEvent("https://node.test/styles.css");
  w.listeners.fetch(e2);
  assert.equal(await e2.responded, cachedCss, "a cached copy of the same path is preferred");
});
