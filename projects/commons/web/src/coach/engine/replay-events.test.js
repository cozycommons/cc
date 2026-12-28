// @vitest-environment node
import { expect, test } from "vitest";
import { castWindow, grenadeWindow, shotWindow, utilityWindow } from "./replay-events.js";

test("borrowed windows match full scans through playback, pauses, reversals and random seeks", () => {
  let seed = 491;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const rows = Array.from({ length: 100 }, (_, i) => {
    const t = Math.floor(random() * 90) / 10;
    return { t, end: t + random() * 3, at: i % 13 ? [i, 0, 0] : null,
      kind: ["smoke", "fire", "he", "flash", "wall"][i % 5], broken_at: t + 0.1 };
  });
  rows.push({ t: 0, end: 15, at: [0, 0, 0], kind: "smoke" });
  const shots = rows.map((r, i) => [r.t, i]);
  const world = shotWindow(shots), overlay = shotWindow(rows, true);
  const grenades = grenadeWindow(rows), utility = utilityWindow(rows), radar = utilityWindow(rows, true);
  const casts = castWindow(rows);
  const borrowed = world(0);
  const forward = Array.from({ length: 230 }, (_, i) => i / 20);
  const seeks = Array.from({ length: 90 }, () => random() * 16);
  const edges = rows.slice(0, 12).flatMap(r => [r.t, r.t + 0.18, r.t + 1.6, r.t + 0.4, r.t + 0.7, r.broken_at + 0.5, r.end]);
  for (const t of [...forward, ...forward.reverse(), ...seeks, ...edges, 0, 0, 15, 16, -1]) {
    expect(world(t)).toBe(borrowed);
    expect(world(t)).toEqual(shots.filter(s => s[0] <= t && s[0] >= t - 0.18));
    expect(overlay(t)).toEqual(rows.filter(g => g.t <= t && g.t > t - 1.6));
    expect(grenades(t)).toEqual(rows.filter(g => {
      const age = t - g.t;
      if (age < 0 || !g.at) return false;
      if (g.kind === "he" || g.kind === "flash") return age / (g.kind === "flash" ? 0.4 : 0.7) < 1;
      return t < g.end;
    }));
    expect(casts(t).map(item => item.row)).toEqual(rows.filter(u => u.at && t >= u.t && t - u.t <= 0.55));
    expect(utility(t).map(item => rows[item.order])).toEqual(rows.filter(u => u.at && t >= u.t && t <= u.end &&
      (u.kind !== "wall" || t <= u.broken_at + 0.5)));
    expect(radar(t).map(item => item.row)).toEqual(rows.filter(u => u.at && t >= u.t && t <= u.end));
  }
});
