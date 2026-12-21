// Consent sweep: no hotspot may stay active unless its owner currently grants host_bandwidth.
// The API already enforces this on every write (starting a hotspot needs consent, withdrawing it
// switches hotspots off), but rows written before that rule, restored from a backup or edited by
// hand can still be active. This one-off check switches those off; it never deletes anything.
import { currentConsent, jurisdiction } from "./consent.ts";
import type { Store } from "./store.ts";

export interface SweepResult {
  /** Owners with at least one active hotspot that were checked. */
  checked: number;
  /** Owners whose hotspots were switched off because host_bandwidth isn't granted. */
  owners: number;
  /** Hotspots switched off. */
  hotspots: number;
}

/** Scheduled retention pruning (store.pruneExpired). Never throws, so it can't stop a server or a cron run. */
export async function pruneExpiredSafely(store: Store, now = Date.now()): Promise<void> {
  try {
    await store.pruneExpired(now);
  } catch (e) {
    console.error("node: retention pruning failed", e instanceof Error ? e.message : e);
  }
}

export async function sweepUnconsentedHotspots(store: Store, now = Date.now()): Promise<SweepResult> {
  const res: SweepResult = { checked: 0, owners: 0, hotspots: 0 };
  const failures: unknown[] = [];
  for (const o of await store.activeHostingOwners()) {
    res.checked++;
    try {
      const granted = currentConsent(await store.ledger(o.cid), jurisdiction(o.jurisdiction)).host_bandwidth.granted;
      if (granted) continue;
      const n = await store.deactivateOwnerHotspots(o.cid, now);
      if (n) {
        res.owners++;
        res.hotspots += n;
      }
    } catch (e) {
      failures.push(e); // one owner's failure must not leave every later unconsented host active
    }
  }
  if (failures.length) throw new AggregateError(failures, `consent sweep failed for ${failures.length} of ${res.checked} owner(s); the rest were processed`);
  return res;
}
