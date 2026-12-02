import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import {
  CidUnavailable,
  cidIssuer,
  createCidVerifier,
  DEFAULT_CID_ISSUER,
  presentedToken,
  verifyCidJwt,
} from "../src/cid.ts";

const ISSUER = "https://id.example.test/realms/cumulus";
const NOW = 1_800_000_000_000; // ms
const b64url = (buf: Buffer | string) => Buffer.from(buf).toString("base64url");

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig" } as Record<string, string>;
const JWKS = { keys: [jwk] };

function makeToken(over: { header?: Record<string, unknown>; claims?: Record<string, unknown>; key?: typeof privateKey } = {}) {
  const header = { alg: "ES256", typ: "at+jwt", kid: "k1", ...over.header };
  const claims = {
    iss: ISSUER,
    aud: "node",
    sub: "cid_abc123",
    exp: NOW / 1000 + 300,
    iat: NOW / 1000,
    ...over.claims,
  };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const sig = nodeSign("sha256", Buffer.from(signingInput), { key: over.key ?? privateKey, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${b64url(sig)}`;
}

const opts = { issuer: ISSUER, audience: "node", typ: "at+jwt" as const, keys: JWKS.keys, now: NOW };

test("a well-formed ES256 access token from the issuer verifies and returns its claims", async () => {
  const claims = await verifyCidJwt(makeToken(), opts);
  assert.equal(claims?.sub, "cid_abc123");
});

test("tokens are refused when the signature, issuer, audience, expiry or subject do not hold", async () => {
  const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  assert.equal(await verifyCidJwt(makeToken({ key: other }), opts), null, "signed by another key");
  assert.equal(await verifyCidJwt(makeToken({ claims: { iss: "https://evil.test" } }), opts), null, "wrong issuer");
  assert.equal(await verifyCidJwt(makeToken({ claims: { aud: "someone-else" } }), opts), null, "wrong audience");
  assert.equal(await verifyCidJwt(makeToken({ claims: { exp: NOW / 1000 - 3600 } }), opts), null, "expired");
  assert.equal(await verifyCidJwt(makeToken({ claims: { nbf: NOW / 1000 + 3600 } }), opts), null, "not yet valid");
  assert.equal(await verifyCidJwt(makeToken({ claims: { sub: "bob" } }), opts), null, "subject is not a Cumulus ID");
});

test("the audience may be a list that includes node; the token type must match", async () => {
  assert.ok(await verifyCidJwt(makeToken({ claims: { aud: ["x", "node"] } }), opts));
  assert.equal(await verifyCidJwt(makeToken({ header: { typ: "JWT" } }), opts), null, "an ID token is not an access token");
  assert.equal(await verifyCidJwt(makeToken({ header: { alg: "RS256" } }), opts), null, "only ES256 is accepted");
});

test("malformed input never throws, it is just refused", async () => {
  assert.equal(await verifyCidJwt("not-a-jwt", opts), null);
  assert.equal(await verifyCidJwt("a.b.c", opts), null);
  assert.equal(await verifyCidJwt(`${b64url("{")}.${b64url("{")}.${b64url("x")}`, opts), null);
  assert.equal(await verifyCidJwt(makeToken(), { ...opts, keys: [] }), null, "no matching key in the JWKS");
});

test("the issuer comes from CID_ISSUER only when it is https; trailing slashes are dropped", () => {
  assert.equal(cidIssuer({}), DEFAULT_CID_ISSUER);
  assert.equal(cidIssuer({ CID_ISSUER: "http://plain.test/realms/x" }), DEFAULT_CID_ISSUER, "plain http is ignored");
  assert.equal(cidIssuer({ CID_ISSUER: "https://ru.id.example.test/realms/cumulus///" }), "https://ru.id.example.test/realms/cumulus");
});

test("presentedToken reads the Bearer header, then ?token=, and gives back nothing otherwise", () => {
  const u = new URL("https://node.test/api/me");
  assert.equal(presentedToken("Bearer  abc ", u), "abc");
  assert.equal(presentedToken(null, new URL("https://node.test/api/x?token=q1")), "q1");
  assert.equal(presentedToken("Bearer ", new URL("https://node.test/api/x?token=q2")), "q2", "an empty header falls through");
  assert.equal(presentedToken(undefined, u), "");
});

function fakeFetch(answers: { certs?: Response; userinfo?: Response }) {
  const calls: string[] = [];
  const f = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/certs")) return answers.certs ?? Response.json(JWKS);
    if (url.endsWith("/userinfo")) return answers.userinfo ?? Response.json({ sub: "cid_abc123", preferred_username: "ana", email: "a@x.test" });
    return new Response("nope", { status: 404 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

test("the verifier checks the token offline, then userinfo, and returns the profile", async () => {
  const { f, calls } = fakeFetch({});
  const verify = createCidVerifier({ issuer: ISSUER, fetch: f, now: () => NOW });
  const token = makeToken();
  const profile = await verify(token);
  assert.deepEqual(profile, { cid: "cid_abc123", username: "ana", handle: undefined, email: "a@x.test", name: undefined });
  assert.deepEqual(calls, [`${ISSUER}/protocol/openid-connect/certs`, `${ISSUER}/protocol/openid-connect/userinfo`]);
});

test("answers are cached briefly, the JWKS is fetched once, and the cache never holds the token", async () => {
  let t = NOW;
  const { f, calls } = fakeFetch({});
  const verify = createCidVerifier({ issuer: ISSUER, fetch: f, now: () => t, ttlMs: 60_000 });
  const token = makeToken();
  await verify(token);
  await verify(token);
  assert.equal(calls.length, 2, "second call answered from cache");
  t += 61_000;
  await verify(token);
  assert.equal(calls.filter((u) => u.endsWith("/userinfo")).length, 2, "after the TTL userinfo is asked again");
  assert.equal(calls.filter((u) => u.endsWith("/certs")).length, 1, "JWKS is cached for longer");
});

test("a token the issuer no longer accepts (userinfo 401) is not signed in", async () => {
  const { f } = fakeFetch({ userinfo: new Response("no", { status: 401 }) });
  const verify = createCidVerifier({ issuer: ISSUER, fetch: f, now: () => NOW });
  assert.equal(await verify(makeToken()), null);
});

test("a userinfo subject that differs from the token's is refused", async () => {
  const { f } = fakeFetch({ userinfo: Response.json({ sub: "cid_someoneelse" }) });
  const verify = createCidVerifier({ issuer: ISSUER, fetch: f, now: () => NOW });
  assert.equal(await verify(makeToken()), null);
});

test("an unreachable issuer is reported as CidUnavailable, not as signed out, and is not cached", async () => {
  let fail = true;
  const f = (async (input: string | URL | Request) => {
    if (fail) throw new Error("ECONNREFUSED");
    return String(input).endsWith("/certs") ? Response.json(JWKS) : Response.json({ sub: "cid_abc123" });
  }) as unknown as typeof fetch;
  const verify = createCidVerifier({ issuer: ISSUER, fetch: f, now: () => NOW });
  const token = makeToken();
  await assert.rejects(verify(token), CidUnavailable);
  fail = false;
  assert.ok(await verify(token), "the next request reaches the issuer again");
});

test("a 5xx from userinfo counts as unavailable; a token that fails offline never reaches userinfo", async () => {
  const { f: f5, calls: c5 } = fakeFetch({ userinfo: new Response("x", { status: 503 }) });
  await assert.rejects(createCidVerifier({ issuer: ISSUER, fetch: f5, now: () => NOW })(makeToken()), CidUnavailable);
  assert.equal(c5.filter((u) => u.endsWith("/userinfo")).length, 1);

  const { f, calls } = fakeFetch({});
  const verify = createCidVerifier({ issuer: ISSUER, fetch: f, now: () => NOW });
  assert.equal(await verify(makeToken({ claims: { iss: "https://evil.test" } })), null);
  assert.equal(calls.some((u) => u.endsWith("/userinfo")), false, "no userinfo call for a bad token");
});

test("garbage tokens are refused before any network call", async () => {
  const { f, calls } = fakeFetch({});
  const verify = createCidVerifier({ issuer: ISSUER, fetch: f, now: () => NOW });
  assert.equal(await verify("hello"), null);
  assert.equal(calls.length, 0);
});
