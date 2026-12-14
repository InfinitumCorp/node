// The guest's speed test, run on "I'm on it" by people who share network quality.
// Only Nøde's own answers count: a sign-in or payment page answering 200 is not an internet connection,
// and timing it would put a made-up speed in the host's card and the reports.

/**
 * Latency from /healthz and download speed from a file the app already ships.
 * Returns null when a server answered with an error: that says nothing about the hotspot, so nothing is sent.
 */
export async function speedTest(get = fetch, clock = () => performance.now()) {
  let latencyMs;
  try {
    const t0 = clock();
    const health = await get("/healthz", { cache: "no-store" });
    if (!health.ok) return null;
    const ms = Math.round(clock() - t0);
    if ((await health.json()).ok !== true) return { ok: false };
    latencyMs = ms;
    const t1 = clock();
    const file = await get("/amplitude.vendor.js", { cache: "no-store" });
    if (!file.ok) return { ok: true, latencyMs };
    if (!/javascript/i.test(file.headers.get("content-type") ?? "")) return { ok: false, latencyMs };
    const bytes = (await file.arrayBuffer()).byteLength;
    return { ok: true, latencyMs, downMbps: Math.round(((bytes * 8) / ((clock() - t1) / 1000) / 1e6) * 10) / 10 };
  } catch {
    return { ok: false, latencyMs };
  }
}
