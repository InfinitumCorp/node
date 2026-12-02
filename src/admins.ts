// Admins for Nøde API (the "forever admin" capability). No admin identity is written in source:
// the allow-list is read from the deployment's env / secret store, so it can be rotated without a
// code change.
//   INFINITUM_ADMIN_EMAILS  shared allow-list across Infinitum products (comma separated)
//   NODE_ADMINS             optional Nøde API-only extras (comma separated)
// With neither variable set there are no admins. Same rules as HRVST src/cid.ts.

export const ADMIN_ENV_VARS = Object.freeze(['INFINITUM_ADMIN_EMAILS', 'NODE_ADMINS']);

/** The admin addresses named in env (lowercased; entries that are not an address are ignored). */
export function adminAddresses(env: Record<string, string | undefined> = process.env): Set<string> {
  const out = new Set<string>();
  for (const name of ADMIN_ENV_VARS) {
    for (const raw of String(env[name] ?? '').split(',')) {
      const address = raw.trim().toLowerCase();
      if (/^[^@\s]+@[^@\s]+$/.test(address) && address.length <= 254) out.add(address);
    }
  }
  return out;
}

type Profile = { cid?: string; sub?: string; username?: string; preferred_username?: string; email?: string } | null | undefined;

function profileAddresses(profile: Profile): string[] {
  if (!profile) return [];
  return [profile.email, profile.username, profile.preferred_username, profile.cid, profile.sub]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .map((v) => v.trim().toLowerCase());
}

/** True when a verified Cumulus ID profile matches an address in `admins`, case-insensitively. */
export function isAdmin(profile: Profile, admins: Set<string> = adminAddresses()): boolean {
  if (!admins || admins.size === 0) return false;
  return profileAddresses(profile).some((a) => admins.has(a));
}
