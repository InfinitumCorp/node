// Pure helpers behind scripts/add-buyer.ts: argument validation and the production (D1) INSERT.
// Kept here so they can be tested without spawning the script.
import { sha256 } from "./store.ts";

export const PRODUCTS = ["connectivity", "venue_activity"] as const;
export type Product = (typeof PRODUCTS)[number];
export const MAX_NAME = 200;
export const MAX_LICENSE = 200;

export type AddBuyerArgs = { name: string; license: string; products: Product[]; d1: boolean };

export const USAGE = `usage: add-buyer "<name>" <license-ref> ${PRODUCTS.join("|")}[,...] [--d1]`;

// Control characters (incl. newlines, tabs, DEL, C1) would let a value spill into
// other log lines or SQL/shell statements; none belong in a buyer name or license ref.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function text(label: string, v: string | undefined, max: number): string {
  const s = (v ?? "").trim();
  if (!s) throw new Error(`${label} is required`);
  if (CONTROL.test(s)) throw new Error(`${label} must not contain control characters`);
  if (s.length > max) throw new Error(`${label} is longer than ${max} characters`);
  return s;
}

/** Parse `"<name>" <license-ref> products[,...] [--d1]`. Throws Error with a readable message. */
export function parseAddBuyerArgs(argv: string[]): AddBuyerArgs {
  const d1 = argv.includes("--d1");
  const rest = argv.filter((a) => a !== "--d1");
  const unknown = rest.find((a) => a.startsWith("--"));
  if (unknown) throw new Error(`unknown option ${unknown}`);
  if (rest.length > 3) throw new Error("too many arguments (quote the buyer name)");
  const [rawName, rawLicense, rawProducts] = rest;
  const name = text("buyer name", rawName, MAX_NAME);
  const license = text("license reference", rawLicense, MAX_LICENSE);
  const list = (rawProducts ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  if (!list.length) throw new Error("at least one product is required");
  const bad = list.find((p) => !(PRODUCTS as readonly string[]).includes(p));
  if (bad !== undefined) throw new Error(`unknown product ${JSON.stringify(bad)}`);
  // Deduplicate, keep catalogue order so equal grants always serialise identically.
  const products = PRODUCTS.filter((p) => list.includes(p));
  return { name, license, products, d1 };
}

/** SQL string literal. */
export function sqlQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** POSIX shell single-quoted word: safe for any content, including quotes, $, ` and \. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function newBuyerKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return `nb_${Buffer.from(bytes).toString("base64url")}`;
}

/**
 * The INSERT for production plus a ready-to-run wrangler command. Only the key's hash is
 * stored. The license reference goes in plaintext here (the master key never leaves the
 * Worker); reads accept plaintext, and the row is indistinguishable in every other way.
 */
export async function d1Insert(args: Pick<AddBuyerArgs, "name" | "license" | "products">, key: string, now = Date.now()) {
  const sql = `INSERT INTO buyers (key_hash, name, products, license, created_at) VALUES (${sqlQuote(await sha256(key))}, ${sqlQuote(args.name)}, ${sqlQuote(JSON.stringify(args.products))}, ${sqlQuote(args.license)}, ${Math.trunc(now)});`;
  return { sql, command: `npx wrangler@4 d1 execute node --remote --command ${shellQuote(sql)}` };
}
