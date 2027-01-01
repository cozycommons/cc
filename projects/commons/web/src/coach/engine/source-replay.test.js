// @vitest-environment node
import { test } from "vitest";
import assert from "node:assert/strict";
import { allowedEmbedOrigin, boltCycle, burstVictim, nameplateSlot, drawDuration, roundWeapons, gaitTrack, weaponName, placeName, deployAge, evalAim, evalView, punchAt, recoilAt, scopeFov, verticalFov, viewMotion, blindWindows, bombAt, killTags, radarLevel, radarUV, rosterSlots, stateAt } from "./source-replay.js";

test("seeking uses the last discrete transition, including ties, without carrying future state", () => {
  const rows = [[0, "knife", 100], [1, "awp", 100], [1, "awp", 75, 92, true, true, 0, "Site", true, false],
    [5, "knife", 20, 12, true, false, 0, "Site", true, true]];
  assert.equal(stateAt(rows, -1), null);
  assert.equal(stateAt(rows, 0.999).weapon, "knife");
  const scope = stateAt(rows, 1);
  assert.deepEqual(scope, { time: 1, weapon: "awp", hp: 75, armor: 92, helmet: true, scoped: true,
    flashDuration: 0, place: "Site", defuser: true, defusing: false, money: null, fov: null });
  assert.equal(stateAt(rows, 6).defusing, true);
  assert.deepEqual(stateAt(rows, 4.99), scope);
  assert.deepEqual(stateAt(rows, 1), scope);
});

test("zoom follows recorded FOV and falls back to the weapon on old demos", () => {
  const rows = [[0, "knife"], [2, "awp", 100, 0, false, true, 0, "", false, false, 850, 15],
    [2.1, "awp", 90, 0, false, false, 0, "", false, false, 0, 0]];
  assert.equal(stateAt(rows, 2).money, 850);
  assert.equal(scopeFov(stateAt(rows, 2)), 15);
  assert.equal(scopeFov(stateAt(rows, 2.2)), null);
  assert.equal(scopeFov({ weapon: "awp", scoped: true }), 40);
  assert.equal(scopeFov({ weapon: "sg556", scoped: true }), 45);
  assert.equal(scopeFov({ weapon: "aug", scoped: false, fov: 45 }), 45);
  assert.equal(scopeFov({ hp: 0, fov: 15, scoped: true }), null);
  assert.deepEqual([90, 40, 15, 45, 68].map(x => verticalFov(x).toFixed(1)), ["73.7", "30.5", "11.3", "34.5", "53.7"]);
  assert.equal(deployAge(rows, 0), Infinity);
  assert.equal(deployAge(rows, 2.25), 0.25);
  assert.equal(deployAge(rows, 4), Infinity);
});

test("round preloading includes equipment seen only in shots or kills", () => {
  const round = { states: { p: [[0, "knife"], [2, "awp"], [2.1, "awp"]] },
    shots: [[0, "p", 0, 0, 0, 0, 0, 0, 0, false, "usp_silencer"]], kills: [{ weapon: "hegrenade" }] };
  assert.deepEqual([...roundWeapons(round)], ["knife", "awp", "usp_silencer", "hegrenade"]);
  assert.equal(deployAge(round.states.p, 2.75), 0.75);
  assert.deepEqual(["sniper", "machinegun", "smg", "shotgun", "knife"].map(drawDuration), [0.85, 0.85, 0.6, 0.6, 0.5]);
});

test("replay names keep weapon punctuation and split place acronyms", () => {
  assert.deepEqual(["weapon_m4a1_silencer", "usp_silencer", "ak47", "awp", "hegrenade"].map(weaponName),
    ["M4A1-S", "USP-S", "AK-47", "AWP", "HE Grenade"]);
  assert.deepEqual(["BombsiteA", "SnipersNest", "CTSpawn"].map(placeName), ["Bombsite A", "Snipers Nest", "CT Spawn"]);
});

test("stride stays continuous at 3 m/s and the last 140 ms of movement settle on a seek", () => {
  const track = [[0, 0, 0], [1, 2.99, 0], [2, 6, 0]];
  const phase = gaitTrack("p", track);
  assert.notEqual(phase(1), gaitTrack("q", track)(1));
  assert.ok(Math.abs(phase(1.001) - phase(0.999)) < 0.02);
  const stop = t => [t, Math.min(1, t) * 5, 0, 0, 0, 0, 0];
  const speed = t => viewMotion(stop, t, stop(t)).speed;
  assert.ok(Math.abs(speed(1.07) - 2.5) < 1e-6);
  assert.equal(speed(1.15), 0);
  assert.ok(Math.abs(speed(1.07) - 2.5) < 1e-6);
});

test("measured punch overrides shot and damage estimates, including a recorded zero", () => {
  const rows = [[1, 0, 0, 0, 0, 0, 0, 0, 0], [1.5, 0, 0, 0, 0, 0, 0, -1, 3]];
  assert.equal(punchAt(rows, 0), null);
  rows.push([2, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(punchAt(rows, 1.75), [-0.5, 1.5]);
  assert.deepEqual(punchAt(rows, 2), [0, 0]);
  assert.deepEqual(punchAt(rows, 1.25), [-0.5, 1.5]);
  const shot = { t: 1, yaw: -179, viewYaw: 179, pitch: 6, viewPitch: 2, weapon: "ak47", n: 4 };
  const hit = { t: 1, part: "head" };
  const measured = recoilAt(1, punchAt(rows, 1), shot, hit, 0);
  assert.equal(measured.pitch, 0);
  assert.equal(measured.yaw, 0);
  assert.ok(measured.roll > 0);
  assert.deepEqual(recoilAt(1, null, shot), { yaw: 1, pitch: 2, roll: 0, pulse: 0 });
  assert.equal(recoilAt(1.2, null, shot).pitch.toFixed(4), (2 / Math.E).toFixed(4));
});

test("fallback recoil scales with bursts, weapon class and protection, independent of seek order", () => {
  const shot = { t: 1, yaw: 0, viewYaw: 0, pitch: 0, viewPitch: 0, n: 5, weapon: "ak47" };
  const burst = recoilAt(1, null, shot);
  assert.ok(burst.pitch > recoilAt(1, null, { ...shot, n: 1 }).pitch);
  assert.ok(burst.pitch > recoilAt(1, null, { ...shot, weapon: "glock" }).pitch);
  const hit = { t: 1, part: "chest" };
  const armored = recoilAt(1, null, null, hit, 80);
  const bare = recoilAt(1, null, null, hit, 0);
  const head = recoilAt(1, null, null, { ...hit, part: "head" }, 80);
  assert.ok(head.pitch > bare.pitch && bare.pitch > armored.pitch);
  assert.ok(head.roll > bare.roll && bare.roll > armored.roll);
  for (const t of [0.9, 3]) assert.deepEqual(recoilAt(t, null, shot, hit), { yaw: 0, pitch: 0, roll: 0, pulse: 0 });
  assert.deepEqual(recoilAt(1, null, shot), burst);
});

test("look lag, jump and landing use timeline samples and ignore crouch height", () => {
  const aim = t => [t, 0, 0, Math.max(0, 5 * (0.9 - t)), t * 90, t * -60, 0];
  const landed = viewMotion(aim, 1, aim(1));
  assert.ok(landed.jump < 0 && landed.turn > 0 && landed.look < 0);
  const rise = t => [t, 0, 0, t * 5, 0, 0, 0];
  assert.ok(viewMotion(rise, 1, rise(1)).jump > 0);
  const duck = t => [t, 0, 0, -9 * 0.0254 * t, 0, 0, t];
  assert.equal(viewMotion(duck, 1, duck(1)).jump, 0);
  assert.deepEqual(viewMotion(aim, 1, aim(1)), landed);
});

test("a latched flash duration neither extends a blind nor restarts on weapon changes", () => {
  const states = { a: [[1, "knife", 100, 0, false, false, 4], [6, "ak47", 100, 0, false, false, 4]] };
  const blinds = [{ victim: "a", t: 1, seconds: 3.825 }];
  assert.deepEqual(blindWindows({ states, blinds }), blinds);
  assert.deepEqual(blindWindows({ states }), [{ victim: "a", t: 1, seconds: 4 }]);
});

test("the bomb stays on site through a defuse, explosion and backward seeks", () => {
  const at = [1, 2, 3];
  const round = { bomb: [{ action: "pickup", t: 1 }, { action: "plant", t: 4, at },
    { action: "begin_defuse", t: 6, at: [9, 9, 9] }, { action: "defuse", t: 11 }] };
  assert.equal(bombAt(round, 3), null);
  assert.equal(bombAt(round, 11).label, "Defused");
  assert.deepEqual(bombAt(round, 7), { action: "begin_defuse", at, age: 1, label: "Defusing" });
  assert.equal(bombAt(round, 5).label, "C4 planted");
  round.bomb[3].action = "explode";
  assert.equal(bombAt(round, 12).label, "Exploded");
});

test("Highrise projects the recorded T spawn near the bottom and changes levels at the feet", () => {
  const [u, v] = radarUV({ posX: -2503, posY: 3101, scale: 6, size: 1024 }, 38.3728, 72.0085);
  assert.ok(Math.abs(u - 0.65332) < 0.0001 && Math.abs(v - 0.9661) < 0.0002);
  const levels = [{ name: "lower", minZ: -10000, maxZ: 40 }, { name: "default", minZ: 40, maxZ: 200 }];
  assert.equal(radarLevel(levels, 39 * 0.0254).name, "lower");
  assert.equal(radarLevel(levels, 40 * 0.0254).name, "default");
});

test("larger teams keep their extra cards without stealing the other team's keys", () => {
  const players = {}, tracks = {};
  for (const team of ["T", "CT"]) for (let i = 0; i < 7; i++) {
    players[team + i] = { team };
    tracks[team + i] = [[0]];
  }
  assert.deepEqual(rosterSlots({ players, tracks }).map(s => s.key),
    ["1", "2", "3", "4", "5", "", "", "6", "7", "8", "9", "0", "", ""]);
  assert.equal(killTags({ headshot: true, penetrated: 1, throughSmoke: true, noscope: true, attackerBlind: true }),
    "Headshot · Wallbang · No scope · Through smoke · Blinded");
});

test("burst distance follows the latest recorded victim, with no future or previous burst hits", () => {
  const round = {
    shots: [[0, "Crusher"], [1, "Crusher"], [1.1, "Crusher"], [1.2, "Crusher"]],
    damage: [
      { t: 1.01, shotIndex: 0, attacker: "Crusher", victim: "Old" },
      { t: 1.12, shotIndex: 2, attacker: "Crusher", victim: "Shark" },
      { t: 1.13, attacker: "Rock", victim: "Crusher" },
      { t: 1.2, shotIndex: 3, attacker: "Crusher", victim: "Rock" },
    ],
  };
  const burst = [{ t: 1, impacts: [{ victim: "Vitaliy" }] }, { t: 1.1, hit: true }, { t: 1.2, hit: true }];
  assert.equal(burstVictim(round, "Crusher", burst, 1.15), "Shark");
  assert.equal(burstVictim(round, "Crusher", burst, 1.11), "Vitaliy");
  assert.equal(burstVictim(round, "Crusher", burst, 0.99), null);
  assert.equal(burstVictim(round, "Crusher", [{ t: 1 }], 1.05), null);
  assert.equal(burstVictim(round, "Crusher", burst, 1.2), "Rock");
});

test("nameplates stay inside the stage, clear the reticle and radar, and drop crowded labels", () => {
  const reticle = { left: 354, right: 446, top: 254, bottom: 346 };
  const radar = { left: 12, right: 224, top: 376, bottom: 588 };
  const slot = (x, y, ...others) => nameplateSlot(x, y, 60, 18, 800, 600, [reticle, radar, ...others]);
  const center = slot(400, 300);
  assert.ok(center.bottom < reticle.top && center.shift <= 64);
  assert.equal(slot(3, 180).left, 10);
  assert.equal(slot(797, 590).bottom, 552);
  assert.equal(slot(504, 39).top, 42);
  assert.ok(slot(221, 480).left > radar.right);
  assert.equal(slot(100, 465), null);
  assert.equal(slot(400, 300, center), null);
});

test("bolt animation is seekable, scoped to bolt actions, cancelled by weapon switches and settled by 1.15 seconds", () => {
  const mid = boltCycle("awp", 0.575);
  assert.ok(mid.pull > 0.99 && mid.tilt > 0.9);
  assert.equal(boltCycle("awp", 0.16), null);
  assert.equal(boltCycle("awp", 1.15), null);
  assert.equal(boltCycle("ssg08", 0.9).pull, 0);
  assert.equal(boltCycle("scar20", 0.575), null);
  assert.deepEqual(boltCycle("weapon_ssg08", 0.575), mid);
  // ZywOo quick-switches after both Mirage R20 AWP shots (82.711s and 84.289s): bolt must stay cancelled even after switching back.
  const states = [
    [80.0, "awp"], [82.766, "knife"], [82.828, "awp"],
    [84.330, "knife"], [84.922, "awp"],
  ];
  assert.equal(boltCycle("awp", 83.286 - 82.711, { t: 82.711, weapon: "awp" }, states, 83.286), null);
  assert.equal(boltCycle("awp", 84.950 - 84.289, { t: 84.289, weapon: "awp" }, states, 84.950), null);
  assert.equal(boltCycle("awp", 85.300 - 84.289, { t: 84.289, weapon: "awp" }, states, 85.300), null);
  // Pistol shot followed by switching to AWP must not bolt-cycle the AWP.
  assert.equal(boltCycle("awp", 0.5, { t: 10.0, weapon: "usp_silencer" }, [[10.0, "usp_silencer"], [10.1, "awp"]], 10.5), null);
  // Continuous AWP hold with no switch after shot plays the bolt cycle normally.
  assert.deepEqual(boltCycle("awp", 0.575, { t: 50.0, weapon: "awp" }, [[45.0, "awp"], [50.2, "awp"]], 50.575), mid);
});

test("embed bridge accepts only same-origin, loopback and tailnet origins", () => {
  assert.equal(allowedEmbedOrigin("http://127.0.0.1:8800", "http://127.0.0.1:8777"), true);
  assert.equal(allowedEmbedOrigin("http://localhost:8800", "http://127.0.0.1:8777"), true);
  assert.equal(allowedEmbedOrigin("https://viewer.example.ts.net", "https://viewer.example.ts.net:8453"), true);
  assert.equal(allowedEmbedOrigin("https://evil.example.com", "https://viewer.example.ts.net:8453"), false);
  assert.equal(allowedEmbedOrigin("null", "http://127.0.0.1:8777"), false);
  assert.equal(allowedEmbedOrigin("javascript:alert(1)", "http://127.0.0.1:8777"), false);
});

test("aim sampling owns endpoints, clears old punch and keeps simultaneous camera samples separate", () => {
  const keys = [[0, 0, 1, 2, 3, 4, 0], [0.2, 2, 3, 4, 5, 6, 1], [1, 3, 4, 5, 6, 7, 0],
    [1.1, 12, 4, 5, 6, 7, 0]].map(row => Object.freeze(row));
  const track = { keys, ticks: [[0, 0, 0, 0, 0, 0, 0, 1, 2], [0.2]] };
  const main = [], other = [];
  assert.equal(evalAim(track, 0.1, main), main);
  assert.deepEqual(main, [0.1, 1, 2, 3, 4, 5, 0.5, 0.5, 1]);
  const snapshot = evalAim(track, 0.1);
  assert.equal(evalAim(track, 1.1, other), other);
  assert.deepEqual(other, [...keys[3], 0, 0]);
  assert.equal(evalView(track, 1.05, other), other);
  assert.deepEqual(other, keys[2]);
  assert.equal(evalAim(track, -1, other), other);
  assert.deepEqual(other, keys[0]);
  assert.equal(evalView(track, 0.6, other), other);
  assert.equal(other[1], 2.5);
  assert.deepEqual(main, snapshot);
  const motion = {};
  assert.equal(viewMotion((t, out) => evalAim(track, t, out), 0.1, main, motion, [[], []]), motion);
  assert.deepEqual(main, snapshot);
  assert.deepEqual(motion, viewMotion(t => evalAim(track, t), 0.1, snapshot));
  evalView(track, 0, main)[1] = 99;
  assert.equal(keys[0][1], 0);
  assert.equal(snapshot[1], 1);
  assert.equal(evalAim(null, 0, other), null);
});

test("state scratch drops optional values after a backward seek without changing retained results", () => {
  const rows = [[0, "knife", 100], [1, "awp", 70, 60, true, true, 3, "Site", true, true, 500, 40]];
  const snapshot = stateAt(rows, 1), out = {};
  assert.equal(stateAt(rows, 1, out), out);
  assert.deepEqual(out, snapshot);
  assert.equal(stateAt(rows, 0, out), out);
  assert.deepEqual(out, stateAt(rows, 0));
  assert.equal(snapshot.money, 500);
  assert.equal(snapshot.scoped, true);
  assert.equal(stateAt(rows, -1, out), null);
});
