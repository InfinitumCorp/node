import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-ignore plain browser module
import { hourRanges } from "../web/hours.js";

test("sharing hours read as ranges", () => {
  assert.deepEqual(hourRanges([]), []);
  assert.deepEqual(hourRanges([...Array(24).keys()]), [], "all day is any time");
  assert.deepEqual(hourRanges([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]), [["08:00", "20:00"]]);
  assert.deepEqual(hourRanges([18, 8, 9, 19]), [["08:00", "10:00"], ["18:00", "20:00"]], "order doesn't matter");
  assert.deepEqual(hourRanges([22, 23, 0, 1]), [["22:00", "02:00"]], "across midnight stays one range");
  assert.deepEqual(hourRanges([0]), [["00:00", "01:00"]]);
  assert.deepEqual(hourRanges([23]), [["23:00", "00:00"]]);
});
