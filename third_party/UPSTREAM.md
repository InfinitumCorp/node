# Vendored: infinitum-crypto (inf512-v1 reference implementation)

- Upstream: `InfinitumCorp/infinitum-crypto`, branch `feat/inf512-v1`
- Upstream commit: `6d7b7751354059ee594cf3635e9cdf07780da371` (2026-12-05, "Add README and SECURITY-ENCRYPTION.md")
- Copied unmodified: `src/format.ts`, `src/web.ts`, `src/node.ts`, `src/index.ts`,
  `vectors/inf512-v1.json` (frozen envelope vectors — the contract), `README.md`,
  `SECURITY-ENCRYPTION.md`.

## Local changes (mechanical only, keep in sync on re-vendor)

Import specifiers were changed from `.js` to `.ts`
(`import * as F from "./format.js"` → `"./format.ts"`, and the same for `node.js`/`index.js`).
Reason: this repo runs TypeScript source directly under Node type stripping (no build step,
no tsconfig), where relative specifiers must name the real `.ts` files. String contents,
logic, envelope layout and vector data are byte-identical to upstream.

## How it is used here

Only the WebCrypto path (`web.ts`: GCM envelopes) is exercised by this product's code
(`src/crypt.ts`), because Nøde's API must run identically on Cloudflare Workers (production)
and Node (local/tests), and the app persists no files, volumes or local databases — so no XTS.
The full vendored library is kept intact so envelope bytes stay verifiable against the shared
vectors from both paths (`test/inf512.test.ts` covers node.ts too).
