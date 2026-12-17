// Offline shell for Nøde. API calls always go to the network.
const CACHE = "node-v37";
const SHELL = ["/", "/styles.css", "/app.js", "/act.js", "/card.js", "/nav.js", "/i18n.js", "/radar.js", "/hours.js", "/choices.js", "/speed.js", "/qrcode.vendor.js", "/cumulus-bar.js", "/icon.svg", "/manifest.webmanifest"];
self.addEventListener("install", (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/") || url.pathname === "/healthz") return;
  // The speed test asks for no-store: a saved copy would read as a very fast download.
  if (e.request.cache === "no-store") return;
  // The saved copy; a page that was never saved gets the app, a script or an image never does.
  const saved = async () => (await caches.match(e.request)) || (e.request.mode === "navigate" ? caches.match("/") : undefined);
  e.respondWith(fetch(e.request).then(async (r) => {
    // Only a good answer is saved, so an error page can't replace the offline copy.
    if (r.status === 200) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
    return r.status >= 500 ? (await saved()) || r : r;
  }, async () => (await saved()) || Response.error()));
});
