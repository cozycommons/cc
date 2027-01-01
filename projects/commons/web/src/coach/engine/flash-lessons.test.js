import assert from "node:assert/strict";
import { test } from "vitest";
import { evidence, lessons, previewTiming, tossPose } from "./flash-lessons.js";

test("the first shot can use the blind even when the kill is later", () => {
  const round = {
    players: { me: { me: true, team: 1 }, sage: { agent: "Sage", team: 2 } },
    tracks: { me: [[11]], sage: [[11]] },
    flashes: [{ player: "me", t: 11.09, kind: "phoenix_curveball_left",
      hits: [{ player: "sage", t: 11.69, seconds: 1.5 }] }],
    kills: [{ killer: "me", victim: "sage", t: 13.51 }],
    shots: [[10, "me"], [12, "sage"], [12.55, "me"]],
  };
  const { shot, end, kill } = evidence(round, lessons[2]);
  assert.ok(shot < end && end < kill);
  round.shots[2][0] = 13.4;
  assert.throws(() => evidence(round, lessons[2]), /no longer matches/);
});

test("do not teach the Jett example if the same flash also caught an enemy", () => {
  const round = {
    players: { me: { me: true, team: 1 }, ally: { agent: "Jett", team: 1 }, enemy: { agent: "Jett", team: 2 } },
    tracks: { me: [[10]], ally: [[10]] },
    flashes: [{ player: "me", t: 10.54, kind: "phoenix_curveball_right",
      hits: [{ player: "ally", t: 11.14, seconds: 1.5 }] }],
    kills: [{ killer: "enemy", victim: "ally", t: 11.81 }],
    shots: [],
  };
  assert.equal(evidence(round, lessons[0]).target, "ally");
  round.flashes[0].hits.push({ player: "enemy", t: 11.14, seconds: 1.5 });
  assert.throws(() => evidence(round, lessons[0]), /no longer matches/);
});

test("round 6 shows Sage recovering before the first shot and a recorded hit on her", () => {
  const round = {
    players: { me: { me: true, team: 1 }, sage: { agent: "Sage", team: 2 } },
    tracks: { me: [[11]], sage: [[11]] },
    flashes: [{ player: "me", t: 10.88, kind: "phoenix_curveball_left",
      hits: [{ player: "sage", t: 11.48, seconds: 1.5 }] }],
    kills: [{ killer: "sage", victim: "me", t: 13.62 }],
    shots: [[13.16, "me"], [13.55, "me"]],
  };
  assert.throws(() => evidence(round, lessons[1]), /no longer matches/);
  round.shots[1][12] = [{ victim: "sage" }];
  const { shot, end, kill } = evidence(round, lessons[1]);
  assert.ok(end < shot && shot < kill);
  round.shots[0][0] = 12.7;
  assert.throws(() => evidence(round, lessons[1]), /no longer matches/);
});

test("the first pass includes the outcome, then rewinds to the frame the question is about", () => {
  for (const [i, kill, shot] of [[0, 11.81, undefined], [1, 13.62, 13.16], [2, 13.51, 12.55]]) {
    const item = lessons[i];
    const preview = previewTiming(item, { kill, shot });
    assert.ok(preview.start < item.cast && preview.end > kill);
    if (item.ally) assert.ok(preview.rewind < item.cast);
    else assert.equal(preview.rewind, shot);
  }
});

test("the illustrated toss holds the flash until the cast and rewinds with the replay", () => {
  const grip = tossPose(-0.18);
  assert.equal(grip.release, 0);
  assert.equal(tossPose(0).release, 0);
  const flight = tossPose(0.1);
  assert.equal(flight.release, 1);
  assert.ok(flight.spread > grip.spread);
  assert.ok(tossPose(0.48).y > 1);
  assert.deepEqual(tossPose(-0.18), grip);
});
