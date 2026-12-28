// @vitest-environment node
import assert from "node:assert/strict";
import { test } from "vitest";
import { linkedMoment } from "./replay-link.js";

test("a precise moment wins over another moment's lead-in in the same round", () => {
  const moments = [
    {round: 16, t: 48.64, link_time: 48.64, source: "Trade chance"},
    {round: 15, t: 43.2, link_time: 43.2, source: "Trade chance"},
    {round: 16, t: 43.22, link_time: 43, source: "Coach review"},
    {round: 16, t: 21.1, link_time: 21.1, source: "Site entry"},
  ];
  assert.equal(linkedMoment(moments, 16, 43.2), 2);
  assert.equal(linkedMoment(moments, 16, 43.64), 0);
  assert.equal(linkedMoment(moments, 16, 38), 2);
  assert.equal(linkedMoment(moments, 16, 18.1), 3);
  assert.equal(linkedMoment(moments, 16, 10), -1);
});
