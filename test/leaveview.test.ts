// The real web/app.js against a stand-in page: a view still waiting for its answer must not overwrite
// the view the person has moved on to.
import test from "node:test";
import assert from "node:assert/strict";

const stub = (): any => ({ innerHTML: "", textContent: "", dataset: {}, content: { cloneNode: () => stub() },
  addEventListener() {}, append() {}, setAttribute() {}, removeAttribute() {}, querySelector: () => stub(), querySelectorAll: () => [] });

const view = stub();
const listeners: Record<string, () => unknown> = {};
const location = { hash: "#/find", origin: "http://node.test" };
let answer: (status: number, body: unknown) => void = () => {};

const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
define("location", location);
define("navigator", { language: "en", onLine: true });
define("document", {
  title: "", documentElement: stub(), head: { append: (s: { onload(): void }) => s.onload() },
  querySelector: (s: string) => (s === "#view" ? view : s === "#langs" ? null : stub()),
  querySelectorAll: () => [], createElement: () => stub(), addEventListener() {},
});
define("window", { CumulusID: { token: () => "t" }, addEventListener: (type: string, fn: () => unknown) => { listeners[type] = fn; } });
define("fetch", async (path: string) => {
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  if (path === "/api/config") return reply(200, {});
  if (path === "/api/me") return reply(200, { consent: { host_bandwidth: { granted: true } } });
  // Everything else is held until the test answers it.
  return new Promise<Response>((done) => { answer = (status, body) => done(reply(status, body)); });
});

const settle = () => new Promise((r) => setTimeout(r, 20));
const go = async (hash: string) => { location.hash = hash; listeners.hashchange!(); await settle(); };

// @ts-ignore: plain browser module
await import("../web/app.js");
await settle();

test("a late answer doesn't draw its view over the one now open", async () => {
  for (const [hash, status, body] of [
    ["#/host", 200, { hotspots: [] }],
    ["#/host", 500, { error: "Something went wrong." }],
    ["#/sign/hs_abcdefgh", 200, { hotspots: [] }],
    ["#/spot/hs_abcdefgh", 404, { error: "No such hotspot." }],
  ] as const) {
    await go(hash);
    const late = answer;
    await go("#/find");
    late(status, body);
    await settle();
    assert.match(view.innerHTML, /Free Wi-Fi near you/, `${hash} (${status}) replaced Find`);
    assert.equal((globalThis as any).document.title, "Find Wi-Fi · Nøde", `${hash} (${status}) took the title`);
  }
});

test("a view that is still open draws when its answer arrives", async () => {
  await go("#/host");
  answer(200, { hotspots: [] });
  await settle();
  assert.match(view.innerHTML, /Your hotspots/);
});

test("an old request failing after the person came back doesn't replace the view", async () => {
  await go("#/host");
  const old = answer;
  await go("#/find");
  await go("#/host");
  answer(200, { hotspots: [] });
  await settle();
  old(500, { error: "Something went wrong." });
  await settle();
  assert.match(view.innerHTML, /Your hotspots/);
});
