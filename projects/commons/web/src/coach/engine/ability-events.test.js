// @vitest-environment node
import assert from "node:assert/strict";
import { test } from "vitest";
import {
  abilityEvents,
  abilityCue,
  flashLabel,
  duringBlind,
  inferCaster,
  classifyFlashAnim,
  classifyEventAbilityAnim,
  indexMovementBursts,
  inferReviveTime,
  isKnifeRunSpeed,
} from "./ability-events.js";

test("flash labels preserve direction and throw type without guessing", () => {
  assert.equal(flashLabel("phoenix_curveball_left"), "Curveball · left");
  assert.equal(flashLabel("kayo_flash_drive_underhand"), "FLASH/drive · underhand");
  assert.equal(flashLabel("unknown"), "Flash");
});

test("POV follows actual nearsight times across seeks and player switches", () => {
  const events = abilityEvents({ players: { v: { agent: "Vyse" } }, abilities: [
    { t: 1, agent: "Reyna", ability: "Leer", phase: "cast", player: "r" },
    { t: 2, agent: "Reyna", ability: "Leer", phase: "nearsight", target: "v", end: 2.9 },
  ] });
  assert.equal(abilityCue(events, "v", 2.4), "Leer · Nearsighted · 0.5s left");
  assert.equal(abilityCue(events, "r", 2.4), "");
  assert.equal(abilityCue(events, "v", 2.9), "");
  assert.equal(abilityCue(events, "v", 1), "");
  assert.equal(abilityCue(events, "r", 1), "Leer · Cast");
});

test("one ultimate with multiple pulses and one wall with multiple segments", () => {
  const ult = { agent: "KAY/O", ability: "NULL/cmd", phase: "pulse" };
  const wall = { agent: "Sage", kind: "wall", t: 2 };
  const events = abilityEvents({ players: { k: { agent: "KAY/O" } },
    abilities: [{ ...ult, phase: "cast", t: 1 }, { ...ult, t: 2 }, { ...ult, t: 5 }],
    utility: [wall, wall, { agent: "KAY/O", kind: "knife", t: 4 }] });
  assert.equal(events.length, 3);
  assert.match(events[0].text, /2 recorded pulses/);
  assert.match(events[2].text, /suppression unknown/);
  assert.equal(abilityCue(events, "k", 1), "NULL/cmd · Cast");
});

test("the pulse uses fresh enemy positions in three dimensions and admits missing tracks", () => {
  const round = {
    players: { k: { agent: "KAY/O", team: 1 }, ally: { agent: "Jett", team: 1 },
      a: { agent: "Skye", team: 2 }, b: { agent: "Sage", team: 2 }, c: { agent: "Raze", team: 2 } },
    utility: [{ agent: "KAY/O", kind: "knife", at: [100, 200], z: 50, radius: 1500, t: 6 }],
    tracks: { ally: [[6, 100, 200, 50]], a: [[6, 110, 200, 50]],
      b: [[6, 110, 200, 1600]], c: [[5, 110, 200, 50]] },
  };
  const events = abilityEvents(round);
  assert.equal(abilityCue(events, "k", 6.5), "ZERO/point · Skye within ~15 m · partial tracks · suppression unknown");
  assert.equal(abilityCue(events, "k", 5.9), "");
  round.players.other = { agent: "KAY/O", team: 2 };
  assert.equal(abilityEvents(round)[0].focus, null);
  assert.doesNotMatch(abilityEvents(round)[0].text, /within/);
});

test("blind follow-up requires an opposing impact on that player before recovery", () => {
  const hit = { t: 5, seconds: 2, puuid: "v" };
  const impact = (t, who, victim) => {
    const shot = [t, who];
    shot[12] = [{ victim, damage: 40 }];
    return shot;
  };
  const round = { players: { v: { agent: "Vyse", team: 1 }, b: { agent: "Breach", team: 2 } },
    shots: [impact(5.1, "b", "other"), impact(5.2, "v", "v"), impact(7, "b", "v")] };
  assert.equal(duringBlind(round, hit), "");
  round.shots.unshift(impact(6.77, "b", "v"));
  assert.equal(duringBlind(round, hit), "Breach hit Vyse with 0.23s of blind left.");
  assert.equal(duringBlind(round, { ...hit, t: null }), "");
});

test("inferCaster resolves mirror-matchup Sage walls by proximity and facing without suppressing either team", () => {
  const round = {
    players: {
      s1: { agent: "Sage", team: 1 },
      s2: { agent: "Sage", team: 2 },
    },
    tracks: {
      s1: [[10.0, 1000, 1000, 100, 0, 0]],     // facing +X toward wall at (1400, 1000)
      s2: [[10.0, 5000, 5000, 100, 180, 0]],   // far away across the map
    },
    utility: [
      { agent: "Sage", kind: "wall", at: [1400, 1000], z: 0, t: 10.0 },
      { agent: "Sage", kind: "wall", at: [1400, 1260], z: 0, t: 10.0 },
      { agent: "Sage", kind: "wall", at: [4600, 5000], z: 0, t: 10.1 },
    ],
  };
  assert.equal(inferCaster(round, round.utility[0]), "s1");
  assert.equal(inferCaster(round, round.utility[2]), "s2");
  const events = abilityEvents(round);
  assert.equal(events.length, 2);
  assert.equal(events[0].focus, "s1");
  assert.equal(events[1].focus, "s2");
});

test("classifyFlashAnim and classifyEventAbilityAnim map every major ability to a distinct prop and style", () => {
  assert.equal(classifyFlashAnim("vyse_arc_rose").kind, "ability_rose");
  assert.equal(classifyFlashAnim("yoru_blindside").kind, "ability_rift");
  assert.equal(classifyFlashAnim("phoenix_curveball_left").style, "curve_left");
  assert.equal(classifyFlashAnim("kayo_flash_drive_underhand").style, "underhand");

  const sageWall = classifyEventAbilityAnim({ agent: "Sage", ability: "Barrier Orb" });
  assert.equal(sageWall.kind, "ability_wall");
  assert.equal(sageWall.style, "wall_place");

  const vyseWall = classifyEventAbilityAnim({ agent: "Vyse", ability: "Shear" });
  assert.equal(vyseWall.kind, "ability_rose");

  const omenSmoke = classifyEventAbilityAnim({ agent: "Omen", ability: "Dark Cover" });
  assert.equal(omenSmoke.kind, "ability_smoke");
  assert.equal(omenSmoke.style, "smoke_cast");

  const kayoKnife = classifyEventAbilityAnim({ agent: "KAY/O", ability: "ZERO/point" });
  assert.equal(kayoKnife.kind, "ability_blade");
});

test("indexMovementBursts detects teleports and updrafts while ignoring spawns and void falls", () => {
  const players = {
    omen: { agent: "Omen", team: "Blue" },
    jett: { agent: "Jett", team: "Blue" },
    fallen: { agent: "KAY/O", team: "Red" },
  };
  const tracks = {
    omen: [
      [0.1, 0, 0, 100, 0, 0],
      [0.2, 1200, 0, 100, 0, 0], // spawn settle (< 0.45 s): ignored
      [5.0, 1200, 0, 100, 0, 0],
      [5.1, 2400, 0, 100, 0, 0], // 12 m Shrouded Step teleport
      [5.2, 2410, 0, 100, 0, 0],
    ],
    jett: [
      [3.0, 0, 0, 100, 0, 0],
      [3.1, 20, 0, 110, 0, 0],
      [3.2, 40, 0, 185, 0, 0], // +7.5 m/s upward launch (Updraft)
      [3.3, 60, 0, 260, 0, 0], // continuation of same launch: deduplicated
    ],
    fallen: [
      [8.0, 0, 0, 100, 0, 0],
      [8.1, 10, 0, -20, 0, 0], // -12 m/s void fall: must NOT trigger updraft or teleport
    ],
  };
  const { teleports, updrafts } = indexMovementBursts(tracks, players, 100);
  assert.equal(teleports.length, 1);
  assert.equal(teleports[0].pid, "omen");
  assert.equal(teleports[0].t, 5.1);
  assert.ok(teleports[0].distM >= 11.9);

  assert.equal(updrafts.length, 1);
  assert.equal(updrafts[0].pid, "jett");
  assert.equal(updrafts[0].t, 3.2);
});

test("inferReviveTime ignores post-death corpse drift and detects real Clove/Sage revives", () => {
  // Dead ragdoll drifts 190 cm with pitch locked to 0.0 -> must stay dead (null)
  const corpseRows = [
    [10.0, 1000, 1000, 100, 45, -2.5, 0, 400],
    [10.5, 1060, 1040, 100, 45, 0.0, 0, 120],
    [11.2, 1180, 1110, 100, 45, 0.0, 0, 0],
    [12.5, 1190, 1115, 100, 45, 0.0, 0, 0],
  ];
  assert.equal(inferReviveTime(corpseRows, 10.0), null);

  // Genuine Clove Not Dead Yet / Sage Res: active pitch resumes at t = 13.0
  const revivedRows = [
    ...corpseRows,
    [13.0, 1190, 1115, 100, 52, -1.8, 0, 320],
    [13.1, 1220, 1130, 100, 55, -2.1, 0, 540],
  ];
  assert.equal(inferReviveTime(revivedRows, 10.0), 13.0);
});

test("isKnifeRunSpeed switches to knife on sustained 6.75 m/s runs without firing", () => {
  const rows = [
    [1.0, 0, 0, 100, 0, 0, 0, 675],
    [1.1, 67.5, 0, 100, 0, 0, 0, 675],
    [1.2, 135, 0, 100, 0, 0, 0, 675],
    [1.3, 202.5, 0, 100, 0, 0, 0, 675],
    [2.0, 580, 0, 100, 0, 0, 0, 540], // Vandal run speed (5.4 m/s)
    [2.2, 688, 0, 100, 0, 0, 0, 540],
  ];
  assert.equal(isKnifeRunSpeed(rows, 1.3, "Sage", 2.0, 100), true);
  assert.equal(isKnifeRunSpeed(rows, 1.3, "Sage", 0.2, 100), false); // fired recently
  assert.equal(isKnifeRunSpeed(rows, 2.2, "Sage", 2.0, 100), false); // rifle run speed
});
