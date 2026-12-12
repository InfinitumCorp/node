/**
 * inf512-v1 field encryption for data at rest ("512-bit key material": a 64-byte master key,
 * AES-256-GCM, HKDF-SHA-512; see third_party/inf512-v1/SECURITY-ENCRYPTION.md).
 *
 * What is encrypted: columns that hold free text or commercial secrets in the store
 * (host notes at hotspot_notes.note, buyer license refs at buyers.license) and nothing else —
 * analytics are deliberately anonymous and keys are already stored only as hashes (see
 * SECURITY-ENCRYPTION.md in this repo for exact scope).
 *
 * The GCM path comes from the vendored WebCrypto reference (third_party/inf512-v1/web.ts), so one
 * implementation serves both Cloudflare Workers (production) and Node (local runs/tests). Envelope
 * layout is frozen and verified against vectors/inf512-v1.json.
 *
 * Master key: INF512_MASTER_KEY in env/config — 64 bytes as 128 hex chars or base64. Generate with
 * `randomMaster()` from the vendored library (or `openssl rand -base64 48 | head -c 64`... simpler:
 * node -e "console.log(Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString('base64'))").
 * Never commit a key. One key per deployment (org); record ids are bound into the info string so
 * each row has its own subkey.
 *
 * Without a configured key there is no behaviour change: writes stay plaintext and reads pass
 * legacy/plaintext values through untouched (one warning per process per state).
 */
import { sealGcm, openGcm } from "../third_party/inf512-v1/web.ts";
import { MASTER_LEN } from "../third_party/inf512-v1/format.ts";

export const PRODUCT = "node";
export const INFO_PURPOSE = { note: "hotspot_note", license: "buyer_license" } as const;

/** Decoded INF512_MASTER_KEY values, memoised by the raw config string (a Worker's env is fixed
 * for its lifetime, but tests and local tools may use several keys in one process). */
const cache = new Map<string, Uint8Array | null>();

export function decodeMaster(raw: string): Uint8Array {
  const s = raw.trim();
  let key: Uint8Array;
  if (/^(?:0x)?[0-9a-f]{128}$/i.test(s)) {
    // Hex only when the whole value is (optionally 0x-prefixed) 128 hex digits. A base64 key may
    // itself start with "0x"/"0X" (about 1 in 2048 random keys); treating every 0x prefix as hex
    // misparsed those (non-hex pairs became NaN -> 0) and silently fell back to plaintext.
    key = Uint8Array.from(s.replace(/^0x/i, "").match(/../g)!, (h) => Number.parseInt(h, 16));
  } else {
    let bin: string;
    try { bin = atob(s); } catch { throw new Error("INF512_MASTER_KEY is neither 128 hex chars nor valid base64"); }
    key = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  }
  if (key.length !== MASTER_LEN) throw new Error(`INF512_MASTER_KEY must be ${MASTER_LEN} bytes (hex or base64), got ${key.length}`);
  return key;
}

function master(env: Record<string, unknown>): Uint8Array | null {
  const raw = typeof env.INF512_MASTER_KEY === "string" ? env.INF512_MASTER_KEY : "";
  if (cache.has(raw)) return cache.get(raw)!;
  let key: Uint8Array | null = null;
  if (!raw) {
    console.warn("INF512_MASTER_KEY not set: encrypted-at-rest fields are stored as plaintext.");
  } else {
    try {
      key = decodeMaster(raw);
    } catch (e) {
      // A malformed key must not take the whole service down; keep serving plaintext until it's fixed.
      console.warn(`INF512_MASTER_KEY is malformed (${e instanceof Error ? e.message : e}); storing plaintext.`);
    }
  }
  cache.set(raw, key);
  return key;
}

/** For tests: forget memoised key decisions (envs can differ between stores). */
export function resetMasterCache() { cache.clear(); }

const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * Encrypts a column value with the record's id bound into the info string:
 * info = "inf512-v1|node|<purpose>|<id>". Returns the value unchanged when no master key is set.
 */
export async function sealField(
  env: Record<string, unknown>, purpose: string, id: string, value: string,
): Promise<string> {
  const m = master(env);
  if (!m) return value;
  return toB64url(await sealGcm(m, infoString(purpose, id), enc.encode(value)));
}

/**
 * Opens a sealed column value. Legacy/plaintext and rows written before encryption come back as
 * they are (migration happens on next write). A wrong key or tampered envelope also degrades to the
 * stored bytes rather than breaking reads — say `strict` to get an error instead.
 */
export async function openField(
  env: Record<string, unknown>, purpose: string, id: string, stored: string,
  opts: { strict?: boolean } = {},
): Promise<string> {
  // Stored values are base64url; "SU5GNQ" is the "INF5" magic. Anything else is legacy/plaintext.
  if (!looksLikeEnvelope(stored)) return stored;
  const m = master(env);
  if (!m) return stored;
  try {
    // A truncated envelope can be invalid base64 (length % 4 == 1): handled like any damaged envelope.
    return dec.decode(await openGcm(m, infoString(purpose, id), fromB64url(stored)));
  } catch (e) {
    if (opts.strict) throw new Error(`${purpose}/${id}: cannot open envelope (${e instanceof Error ? e.message : e})`);
    console.warn(`inf512: cannot open ${purpose} of "${id}" with the configured key; returning stored bytes.`);
    return stored;
  }
}

const infoString = (purpose: string, id: string) => `inf512-v1|${PRODUCT}|${purpose}|${id}`;

const toB64url = (b: Uint8Array) => {
  // Chunked: spreading a large array into fromCharCode overflows the argument stack (~100k+ bytes).
  let bin = "";
  for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromB64url = (s: string): Uint8Array => {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b64 + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
};
/** True when the stored text decodes to bytes beginning with the frozen INF5 magic. */
function looksLikeEnvelope(s: string): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(s) || s.length < 12) return false;
  try { return fromB64url(s.slice(0, 8))[0] === 0x49 && fromB64url(s.slice(0, 8))[1] === 0x4e; }
  catch { return false; }
}
