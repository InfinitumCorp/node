// The offline shell (web/sw.js), run against a stand-in for the browser's cache and network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const ORIGIN = "https://node.test";
type Req = { method: string; url: string; mode: string; cache: string };
const req = (path: string, over: Partial<Req> = {}): Req => ({ method: "GET", url: ORIGIN + path, mode: "no-cors", cache: "default", ...over });
const page = () => req("/", { mode: "navigate" });
const down = async (): Promise<Response> => { throw new TypeError("offline"); };
const says = (body: string, status = 200) => async () => new Response(body, { status });

function worker() {
  const stored = new Map<string, Response>();
  const key = (r: Req | string) => (typeof r === "string" ? ORIGIN + r : r.url);
  const caches = {
    open: async () => ({ put: async (r: Req, res: Response) => void stored.set(key(r), res) }),
    match: async (r: Req | string) => stored.get(key(r))?.clone(),
  };
  const listeners: Record<string, (e: unknown) => void> = {};
  let network: (r: Req) => Promise<Response> = down;
  runInNewContext(readFileSync(new URL("../web/sw.js", import.meta.url), "utf8"), {
    URL, Response, caches, location: { origin: ORIGIN }, fetch: (r: Req) => network(r),
    self: { addEventListener: (name: string, fn: (e: unknown) => void) => { listeners[name] = fn; } },
  });
  return {
    /** The body and status the page gets, or "passed" when the worker leaves the request to the browser. */
    async get(r: Req, net: (r: Req) => Promise<Response>) {
      network = net;
      let answer: Promise<Response> | undefined;
      listeners.fetch!({ request: r, respondWith: (p: Promise<Response>) => { answer = p; } });
      if (!answer) return "passed";
      const res = await answer;
      await new Promise((done) => setImmediate(done)); // the cache write isn't awaited by the worker
      return res?.type === "error" ? "network error" : `${res.status} ${await res.text()}`;
    },
  };
}

test("offline shell: a server error never replaces the saved copy", async () => {
  const sw = worker();
  assert.equal(await sw.get(page(), says("the app")), "200 the app");
  assert.equal(await sw.get(page(), says("bad gateway", 502)), "200 the app", "the saved copy stands in for a failing server");
  assert.equal(await sw.get(page(), down), "200 the app", "and is still there offline");
  assert.equal(await sw.get(req("/new.js"), says("busy", 503)), "503 busy", "nothing saved: the error is passed on");
  assert.equal(await sw.get(req("/new.js"), down), "network error");
});

test("offline shell: a missing file is reported as missing and isn't saved", async () => {
  const sw = worker();
  assert.equal(await sw.get(req("/gone.js"), says("not found", 404)), "404 not found");
  assert.equal(await sw.get(req("/gone.js"), down), "network error");
});

test("offline shell: only a page falls back to the app, never a script or an image", async () => {
  const sw = worker();
  await sw.get(page(), says("the app"));
  assert.equal(await sw.get(req("/elsewhere", { mode: "navigate" }), down), "200 the app");
  assert.equal(await sw.get(req("/unsaved.js"), down), "network error");
});

test("offline shell: the speed test and the API always go to the network", async () => {
  const sw = worker();
  await sw.get(req("/amplitude.vendor.js"), says("saved"));
  assert.equal(await sw.get(req("/amplitude.vendor.js", { cache: "no-store" }), down), "passed", "a saved copy would read as a very fast download");
  assert.equal(await sw.get(req("/api/me"), down), "passed");
  assert.equal(await sw.get(req("/healthz"), down), "passed");
});
