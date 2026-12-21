import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePort } from "../src/server.ts";

test("parsePort: unset or blank falls back to 8080", () => {
  assert.equal(parsePort(undefined), 8080);
  assert.equal(parsePort(""), 8080);
  assert.equal(parsePort("  "), 8080);
});

test("parsePort: accepts valid ports", () => {
  assert.equal(parsePort("3000"), 3000);
  assert.equal(parsePort(" 65535 "), 65535);
  assert.equal(parsePort("1"), 1);
});

test("parsePort: rejects 0, out of range, fractional and non-numeric values", () => {
  for (const bad of ["0", "-1", "65536", "80.5", "abc", "8080x", "1e9"]) {
    assert.throws(() => parsePort(bad), /PORT must be an integer/, bad);
  }
});
