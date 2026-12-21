/**
 * Privacy rules for everything Nøde measures and licenses.
 *
 * - Analytics never carry an account id. Sessions are keyed by a random id the device rotates daily.
 * - Places are coarsened to a geohash cell (precision 5, about 4.9 km x 4.9 km) before storage.
 * - Times are coarsened to the hour before storage.
 * - Reports suppress any group smaller than MIN_GROUP distinct sessions (k-anonymity on output).
 * - Counts in reports are rounded to the nearest 5 so neighbouring reports can't be differenced
 *   down to one person.
 */

export const MIN_GROUP = 10;
export const AREA_PRECISION = 5;
const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";

/** Standard geohash. */
export function geohash(lat: number, lng: number, precision = AREA_PRECISION): string {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new RangeError("lat/lng out of range");
  }
  let latLo = -90, latHi = 90, lngLo = -180, lngHi = 180;
  let out = "", bit = 0, ch = 0, even = true;
  while (out.length < precision) {
    if (even) {
      const mid = (lngLo + lngHi) / 2;
      if (lng >= mid) { ch = (ch << 1) | 1; lngLo = mid; } else { ch <<= 1; lngHi = mid; }
    } else {
      const mid = (latLo + latHi) / 2;
      if (lat >= mid) { ch = (ch << 1) | 1; latLo = mid; } else { ch <<= 1; latHi = mid; }
    }
    even = !even;
    if (++bit === 5) { out += BASE32[ch]; bit = 0; ch = 0; }
  }
  return out;
}

/** Centre of a geohash cell (for showing hotspots on a map at public precision). */
export function geohashCenter(hash: string): { lat: number; lng: number } {
  let latLo = -90, latHi = 90, lngLo = -180, lngHi = 180, even = true;
  for (const c of hash) {
    const v = BASE32.indexOf(c);
    if (v < 0) throw new RangeError("not a geohash");
    for (let b = 4; b >= 0; b--) {
      const on = (v >> b) & 1;
      if (even) { const m = (lngLo + lngHi) / 2; if (on) lngLo = m; else lngHi = m; }
      else { const m = (latLo + latHi) / 2; if (on) latLo = m; else latHi = m; }
      even = !even;
    }
  }
  return { lat: (latLo + latHi) / 2, lng: (lngLo + lngHi) / 2 };
}

/**
 * The geohash cell a point is in and the cells around it (nine, or six at a pole). Steps are one whole cell
 * from the centre of the point's own cell: any other step can jump over a neighbour from near an edge.
 */
export function geohashNeighbourhood(lat: number, lng: number, precision = AREA_PRECISION): string[] {
  const c = geohashCenter(geohash(lat, lng, precision));
  const bits = precision * 5;
  const height = 180 / 2 ** Math.floor(bits / 2), width = 360 / 2 ** Math.ceil(bits / 2);
  const cells = new Set<string>();
  for (const dy of [-1, 0, 1]) for (const dx of [-1, 0, 1]) {
    const y = c.lat + dy * height;
    if (y < -90 || y > 90) continue;
    cells.add(geohash(y, ((c.lng + dx * width + 540) % 360) - 180, precision));
  }
  return [...cells];
}

/** Great-circle distance between two points, in km. */
export function distanceKm(a: number, b: number, c: number, d: number) {
  const r = Math.PI / 180;
  const x = Math.sin(((c - a) * r) / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(((d - b) * r) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(x));
}

export const AREA = /^[0-9bcdefghjkmnpqrstuvwxyz]{1,5}$/;

/** Truncate a timestamp to the start of its hour (UTC). */
export const hourOf = (ms: number): number => Math.floor(ms / 3_600_000) * 3_600_000;

/**
 * A host's "last N days" window as whole hours: [from, to) where `to` is the end of the current hour,
 * so the hour in progress is included and exactly N*24 hourly buckets are covered (no extra partial hour at the start).
 */
export function lastDaysWindow(now: number, days = 7): { from: number; to: number } {
  const to = hourOf(now) + 3_600_000;
  return { from: to - days * 86_400_000, to };
}

/**
 * Start of the earliest UTC day in a host's "last N days" of per-day counts: today and the N-1 days before it.
 * (now - N days, rounded down to a day, would take in N+1 days.)
 */
export const firstOfLastDays = (now: number, days = 7): number => now - (now % 86_400_000) - (days - 1) * 86_400_000;

export const roundCount = (n: number): number => Math.round(n / 5) * 5;

export interface Group<T> { key: T; sessions: number }

/** Drop groups under MIN_GROUP sessions and report how many were held back (never which). */
export function suppress<T extends Group<unknown>>(groups: readonly T[], min = MIN_GROUP): { rows: T[]; suppressed: number } {
  const rows = groups.filter((g) => g.sessions >= min);
  return { rows, suppressed: groups.length - rows.length };
}

/**
 * Nearest-rank percentile of a numeric list; reports use medians and p90s, never individual samples.
 * Non-finite samples (NaN, Infinity) are ignored so one bad row can't poison a report; p must be 0..100.
 */
export function percentile(values: readonly number[], p: number): number | null {
  if (!Number.isFinite(p) || p < 0 || p > 100) throw new RangeError("percentile p must be 0..100");
  const s = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!s.length) return null;
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[i]!;
}

/**
 * How many guests a set of samples is sure to stand for: the most distinct sessions on one UTC day.
 * Session ids rotate daily, so ids from different days may be the same person again.
 */
export function guestFloor(samples: readonly SpeedSample[]): number {
  const days = new Map<number, Set<string>>();
  for (const s of samples) {
    const day = Math.floor(Number(s.hour ?? 0) / 86_400_000);
    let ids = days.get(day);
    if (!ids) days.set(day, (ids = new Set()));
    ids.add(String(s.session));
  }
  return Math.max(0, ...[...days.values()].map((ids) => ids.size));
}

export interface SpeedSample { hour?: unknown; session: unknown; down_mbps?: unknown; up_mbps?: unknown; latency_ms?: unknown; ok: unknown }

/**
 * The speed figures of one report group. Each session counts once, with its own median and success share,
 * so a guest who measures often can't set the group's figures. A figure that fewer than MIN_GROUP sessions
 * measured on one day is null: the group being large enough doesn't make one person's reading publishable.
 */
export function speedFigures(samples: readonly SpeedSample[]) {
  const bySession = new Map<string, SpeedSample[]>();
  for (const s of samples) {
    const own = bySession.get(String(s.session));
    if (own) own.push(s); else bySession.set(String(s.session), [s]);
  }
  const sessions = [...bySession.values()];
  const figure = (column: "down_mbps" | "up_mbps" | "latency_ms", p: number) => {
    // A damaged reading (text, NaN) is no measurement: it must not count toward the guest floor either.
    const measured = (s: SpeedSample) => s[column] != null && s[column] !== "" && Number.isFinite(Number(s[column]));
    const values = sessions.flatMap((own) => percentile(own.filter(measured).map((s) => Number(s[column])), 50) ?? []);
    return guestFloor(samples.filter(measured)) < MIN_GROUP ? null : percentile(values, p);
  };
  // Only 0/1 outcomes count: a damaged `ok` (NaN, text) is ignored like other bad samples, not allowed to turn the rate into NaN.
  const rates = sessions.flatMap((own) => {
    const outcomes = own.map((s) => (s.ok === true || s.ok === 1 ? 1 : s.ok === false || s.ok === 0 ? 0 : null)).filter((v) => v !== null);
    return outcomes.length ? [outcomes.reduce((n, v) => n + v, 0) / outcomes.length] : [];
  });
  const ok = rates.reduce((sum, r) => sum + r, 0);
  return {
    medianDownMbps: figure("down_mbps", 50), medianUpMbps: figure("up_mbps", 50), p90LatencyMs: figure("latency_ms", 90),
    successRate: rates.length ? Math.round((ok / rates.length) * 1000) / 1000 : null,
  };
}
