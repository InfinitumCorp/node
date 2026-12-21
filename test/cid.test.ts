import { test } from "node:test";
import assert from "node:assert/strict";
import { CidUnavailable, cidIssuer, createCidVerifier, DEFAULT_CID_ISSUER, presentedToken, verifyCidJwt } from "../src/cid.ts";

const ISS = "https://id.example.test/realms/cumulus";
const NOW = 1_800_000_000_000;
const enc = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const pub = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1", use: "sig" };

async function sign(claims: Record<string, unknown>, header: Record<string, unknown> = {}, key: CryptoKey = pair.privateKey) {
  const h = enc({ alg: "ES256", typ: "at+jwt", kid: "k1", ...header });
  const p = enc(claims);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${Buffer.from(sig).toString("base64url")}`;
}

const good = (over: Record<string, unknown> = {}) => ({ iss: ISS, aud: "node", sub: "cid_alice", exp: NOW / 1000 + 300, ...over });
const opts = { issuer: ISS, audience: "node", typ: "at+jwt" as const, keys: [pub], now: NOW };

test("verifyCidJwt accepts a well-formed token and returns its claims", async () => {
  const claims = await verifyCidJwt(await sign(good({ aud: ["account", "node"] })), opts);
  assert.equal(claims?.sub, "cid_alice");
});

test("verifyCidJwt rejects bad signatures, algorithms, types and keys", async () => {
  assert.equal(await verifyCidJwt(await sign(good(), {}, other.privateKey), opts), null, "signed by another key");
  assert.equal(await verifyCidJwt(await sign(good(), { alg: "none" }), opts), null);
  assert.equal(await verifyCidJwt(await sign(good(), { alg: "HS256" }), opts), null);
  assert.equal(await verifyCidJwt(await sign(good(), { typ: "JWT" }), opts), null, "id token is not an access token");
  assert.equal(await verifyCidJwt(await sign(good(), { kid: "unknown" }), opts), null);
  assert.equal(await verifyCidJwt(await sign(good()), { ...opts, keys: [{ ...pub, use: "enc" }] }), null);
  assert.equal(await verifyCidJwt(await sign(good()), { ...opts, keys: [] }), null);
  const t = await sign(good());
  const [h, , s] = t.split(".");
  assert.equal(await verifyCidJwt(`${h}.${enc(good({ sub: "cid_mallory" }))}.${s}`, opts), null, "tampered payload");
});

test("verifyCidJwt checks issuer, audience, expiry, not-before and subject", async () => {
  const sec = NOW / 1000;
  assert.equal(await verifyCidJwt(await sign(good({ iss: "https://evil.test" })), opts), null);
  assert.equal(await verifyCidJwt(await sign(good({ aud: "architect" })), opts), null);
  assert.equal(await verifyCidJwt(await sign(good({ exp: sec - 61 })), opts), null);
  assert.ok(await verifyCidJwt(await sign(good({ exp: sec - 30 })), opts), "60 s clock skew allowed");
  assert.equal(await verifyCidJwt(await sign(good({ exp: undefined })), opts), null, "exp is required");
  assert.equal(await verifyCidJwt(await sign(good({ exp: String(sec + 300) })), opts), null);
  assert.equal(await verifyCidJwt(await sign(good({ nbf: sec + 120 })), opts), null);
  assert.equal(await verifyCidJwt(await sign(good({ sub: "alice" })), opts), null);
  assert.equal(await verifyCidJwt(await sign(good({ sub: 42 })), opts), null);
});

test("verifyCidJwt rejects malformed input without throwing", async () => {
  for (const t of ["", "a.b", "a.b.c.d", "!!.!!.!!", `${enc("not json")}.${enc("{")}.AAAA`, "x".repeat(9000)]) {
    assert.equal(await verifyCidJwt(t, opts), null, JSON.stringify(t.slice(0, 20)));
  }
});

function issuer(userinfo: (auth: string) => Response, counts = { certs: 0, userinfo: 0 }) {
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === `${ISS}/protocol/openid-connect/certs`) {
      counts.certs++;
      return Response.json({ keys: [pub] });
    }
    if (url === `${ISS}/protocol/openid-connect/userinfo`) {
      counts.userinfo++;
      return userinfo(new Headers(init?.headers).get("authorization") ?? "");
    }
    return new Response("not found", { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, counts };
}

test("createCidVerifier builds a profile from userinfo and caches it briefly", async () => {
  let clock = NOW;
  const { fetch, counts } = issuer(() => Response.json({ sub: "cid_alice", preferred_username: "alice", email: "a@example.test", name: "" }));
  const verify = createCidVerifier({ issuer: `${ISS}/`, fetch, now: () => clock, ttlMs: 1000 });
  const token = await sign(good());
  assert.deepEqual(await verify(token), { cid: "cid_alice", username: "alice", handle: undefined, email: "a@example.test", name: undefined });
  await verify(token);
  assert.equal(counts.userinfo, 1, "second call served from cache");
  clock += 1001;
  await verify(token);
  assert.equal(counts.userinfo, 2, "cache expires");
  assert.equal(counts.certs, 1, "JWKS cached for longer");
});

test("createCidVerifier refuses when userinfo disagrees or the session is gone", async () => {
  const mismatch = issuer(() => Response.json({ sub: "cid_bob" }));
  assert.equal(await createCidVerifier({ issuer: ISS, fetch: mismatch.fetch, now: () => NOW })(await sign(good())), null);
  const revoked = issuer(() => new Response("", { status: 401 }));
  assert.equal(await createCidVerifier({ issuer: ISS, fetch: revoked.fetch, now: () => NOW })(await sign(good())), null);
  const forged = issuer(() => Response.json({ sub: "cid_alice" }));
  assert.equal(await createCidVerifier({ issuer: ISS, fetch: forged.fetch, now: () => NOW })(await sign(good(), {}, other.privateKey)), null);
  assert.equal(forged.counts.userinfo, 0, "userinfo not asked for a token that fails offline checks");
  const fresh = issuer(() => Response.json({ sub: "cid_alice" }));
  assert.equal(await createCidVerifier({ issuer: ISS, fetch: fresh.fetch, now: () => NOW })("garbage"), null);
  assert.equal(fresh.counts.certs, 0, "malformed tokens never reach the issuer");
});

test("createCidVerifier reports an unreachable issuer instead of 'signed out', and does not cache it", async () => {
  let down = true;
  const { fetch, counts } = issuer(() => (down ? new Response("", { status: 503 }) : Response.json({ sub: "cid_alice" })));
  const verify = createCidVerifier({ issuer: ISS, fetch, now: () => NOW });
  const token = await sign(good());
  await assert.rejects(verify(token), CidUnavailable);
  down = false;
  assert.equal((await verify(token))?.cid, "cid_alice");
  assert.equal(counts.userinfo, 2);
  const noJwks = createCidVerifier({ issuer: ISS, fetch: (async () => new Response("", { status: 500 })) as typeof globalThis.fetch, now: () => NOW });
  await assert.rejects(noJwks(token), CidUnavailable);
});

test("createCidVerifier: a busy issuer (429, 408) is not 'signed out', and is not cached", async () => {
  for (const status of [429, 408]) {
    let busy = true;
    const { fetch } = issuer(() => (busy ? new Response("", { status }) : Response.json({ sub: "cid_alice" })));
    const verify = createCidVerifier({ issuer: ISS, fetch, now: () => NOW });
    const token = await sign(good());
    await assert.rejects(verify(token), CidUnavailable, String(status));
    busy = false;
    assert.equal((await verify(token))?.cid, "cid_alice");
  }
});

test("createCidVerifier fetches the keys again for a new key id, at most every 30 seconds", async () => {
  const next = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const published: object[] = [pub];
  let certs = 0;
  let clock = NOW;
  const fetch = (async (input: string | URL | Request) => {
    if (!String(input).endsWith("/certs")) return Response.json({ sub: "cid_alice" });
    certs++;
    return Response.json({ keys: published });
  }) as typeof globalThis.fetch;
  const verify = createCidVerifier({ issuer: ISS, fetch, now: () => clock });
  assert.ok(await verify(await sign(good())));

  published.push({ ...(await crypto.subtle.exportKey("jwk", next.publicKey)), kid: "k2", use: "sig" });
  clock += 31_000;
  assert.equal((await verify(await sign(good(), { kid: "k2" }, next.privateKey)))?.cid, "cid_alice", "rotated key is picked up");
  assert.equal(certs, 2);

  clock += 31_000;
  for (const kid of ["x1", "x2", "x3"]) assert.equal(await verify(await sign(good(), { kid })), null);
  assert.equal(certs, 3, "made-up key ids can't make every request ask the issuer");
});

test("createCidVerifier bounds its cache", async () => {
  const { fetch, counts } = issuer(() => Response.json({ sub: "cid_alice" }));
  const verify = createCidVerifier({ issuer: ISS, fetch, now: () => NOW, max: 2 });
  const tokens = await Promise.all([1, 2, 3].map((i) => sign(good({ jti: `t${i}` }))));
  for (const t of tokens) await verify(t);
  await verify(tokens[0]!);
  assert.equal(counts.userinfo, 4, "oldest entry was evicted");
});

test("cidIssuer only accepts https overrides; presentedToken prefers the header", () => {
  assert.equal(cidIssuer({}), DEFAULT_CID_ISSUER);
  assert.equal(cidIssuer({ CID_ISSUER: "http://plain.test" }), DEFAULT_CID_ISSUER);
  assert.equal(cidIssuer({ CID_ISSUER: "https://ru.id.example.test/realms/cumulus//" }), "https://ru.id.example.test/realms/cumulus");
  const url = new URL("https://node.test/api/me?token=q");
  assert.equal(presentedToken("Bearer abc", url), "abc");
  assert.equal(presentedToken("bearer   abc ", url), "abc");
  assert.equal(presentedToken(null, url), "q");
  assert.equal(presentedToken("", new URL("https://node.test/")), "");
});

test("verifyCidJwt rejects segments that are valid JSON but not objects; the verifier answers null, not unavailable", async () => {
  const sigPart = (await sign(good())).split(".")[2]!;
  for (const bad of ["null", "5", "[]", '"x"']) {
    assert.equal(await verifyCidJwt(`${enc(bad)}.${enc(good())}.${sigPart}`, opts), null, `header ${bad}`);
    assert.equal(await verifyCidJwt(`${enc({ alg: "ES256", typ: "at+jwt", kid: "k1" })}.${enc(bad)}.${sigPart}`, opts), null, `payload ${bad}`);
  }
  const verify = createCidVerifier({ issuer: ISS, now: () => NOW, fetch: async () => Response.json({ keys: [pub] }) });
  assert.equal(await verify(`${enc("null")}.${enc(good())}.${sigPart}`), null);
});
