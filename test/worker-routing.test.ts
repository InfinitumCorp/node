import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Cloudflare sends only the paths in assets.run_worker_first to src/worker.ts; everything else is
// served from web/ without running the Worker. If an API route is added outside /api/ (or the
// pattern changes), the route would silently never reach the API in production, and this fails.

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// wrangler.jsonc is JSON with full-line // comments only (no // inside strings on those lines).
const wrangler = JSON.parse(read("wrangler.jsonc").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n"));

test("the Worker runs for /api/* and /healthz, the only paths src/worker.ts answers", () => {
  assert.deepEqual(wrangler.assets.run_worker_first, ["/api/*", "/healthz"]);
});

test("every route in web/openapi.json is /healthz or under /api/, so it reaches the Worker", () => {
  const paths = Object.keys(JSON.parse(read("web/openapi.json")).paths);
  const outside = paths.filter((p) => p !== "/healthz" && !p.startsWith("/api/"));
  assert.deepEqual(outside, [], "add the route to run_worker_first in wrangler.jsonc, or move it under /api/");
});

test("the Worker entry answers only /healthz and /api/ (the static fallback is the assets binding)", () => {
  const app = read("src/app.ts");
  assert.match(app, /if \(url\.pathname !== "\/healthz" && !url\.pathname\.startsWith\("\/api\/"\)\) return null;/);
});
