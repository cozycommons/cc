import assert from "node:assert/strict";
import { test } from "vitest";
import { abilityEvents, abilityCue, flashLabel, duringBlind } from "./ability-events.js";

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
