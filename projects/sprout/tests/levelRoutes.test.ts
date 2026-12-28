import { expect, test } from "vitest";
import type { LaneLevels, LevelsByLane, LineResult } from "../src/contracts/levels.ts";
import { LEARNER, memoryDatabase } from "./database";

const NOW = Date.parse("2026-12-20T09:00:00.000Z");
const day = (n: number) => `2026-12-${n}`;
const measured = (level: number): LineResult => ({ level, source: "measured", note: "" });
const check = {
  lane: "cantonese", day: day(20), player: "adult", background: "a_lot", speaks_other: false,
  lines: { ear: measured(4), mouth: measured(1), tune: measured(2), eyes: { level: 0, source: "told", note: "skipped" } },
};

function learner() {
  const { app, storage } = memoryDatabase(NOW);
  const call = async <T>(method: string, path: string, body?: unknown, ok = true): Promise<T> => {
    const response = await app().fetch(new Request(`https://sprout.test/api/sprout/${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) }));
    expect(response.ok, `${path} ${response.status}`).toBe(ok);
    return (await response.json()) as T;
  };
  return {
    storage,
    call,
    save: (body: object) => call<LaneLevels>("POST", "levels/check", body),
    event: (body: object) => call<LaneLevels>("POST", "levels/event", { lane: "cantonese", line: "ear", from: 4, ...body }),
    levels: async () => (await call<{ levels: LevelsByLane }>("GET", "state")).levels,
    brief: async () => (await call<{ markdown: string }>("GET", "brief")).markdown,
  };
}

test("a check keeps four lines for its language, each with where it came from", async () => {
  const { save, levels, brief, call } = learner();
  expect(await levels()).toEqual({});
  expect(await brief()).toContain("Not checked yet");
  await save(check);
  const { cantonese, mandarin } = await levels();
  expect(mandarin).toBeUndefined();
  expect(cantonese.lines.eyes).toMatchObject({ level: 0, source: "told", note: "skipped", changed_day: day(20) });
  expect(cantonese.check).toEqual({ player: "adult", background: "a_lot", speaks_other: false, day: day(20) });
  const text = await brief();
  expect(text).toContain('"They Answer You" · Ear 4 of 6 (measured) · Mouth 1 of 6 (measured) · Tune 2 of 6 (measured) · Eyes 0 of 6 (they told us)');
  expect((await call<{ level_profiles: object }>("GET", "state")).level_profiles).toMatchObject({ cantonese: { ear_band: 4, speak_band: 2, read_band: 1 } });
  await call("POST", "levels/check", { ...check, lines: { ...check.lines, ear: measured(6) } }, false);
});

test("old bands become lines that never claim a measurement they did not have, and are kept", async () => {
  const { storage, levels, brief, event, call } = learner();
  storage.query(
    "INSERT INTO level_profiles (user_id, lane, ear_band, tone_score, read_band, speak_band, summary, updated_at) VALUES (?, 'cantonese', 3, 60, 2, 3, 'Onboarding: Adult', '')", LEARNER,
  );
  const { lines, check: none } = (await levels()).cantonese;
  expect(none).toBeNull();
  expect(Object.values(lines).map(({ level, source }) => [level, source])).toEqual([[2, "measured"], [2, "told"], [0, "unknown"], [1, "told"]]);
  const text = await brief();
  expect(text).toContain("Tune (not checked)");
  expect(text).not.toMatch(/\*\*Measured/);
  expect(storage.query("SELECT ear_band, tone_score, speak_band FROM level_profiles")).toEqual([{ ear_band: 3, tone_score: 60, speak_band: 3 }]);

  await event({ kind: "floor", from: 2, day: day(20) });
  await event({ kind: "too_easy", from: 2, day: day(20) });
  await event({ kind: "too_easy", from: 2, day: day(20) });
  const after = (await levels()).cantonese.lines;
  expect(after.ear).toMatchObject({ level: 3, source: "told", note: "asked" });
  expect([after.mouth, after.tune, after.eyes]).toEqual([lines.mouth, lines.tune, lines.eyes]);

  await call("POST", "level-set", { lane: "cantonese", ear_band: 4, tone_score: 0, read_band: 2, speak_band: 4 });
  const coached = (await levels()).cantonese.lines;
  expect(coached.mouth).toMatchObject({ level: 3, source: "told", note: "coach" });
  expect(coached.ear).toEqual(after.ear);
});

test("three days of reach hits move Ear up the next day, alone, and a bad day before then stops it", async () => {
  const { save, event, call, levels } = learner();
  await save(check);
  for (const n of [20, 21]) await event({ kind: "reach", item: `r${n}`, day: day(n) });
  const waiting = await event({ kind: "reach", item: "r22", day: day(22) });
  expect(waiting.lines.ear).toMatchObject({ level: 4, next_level: 5, next_day: day(23), reach_day: day(22) });

  await event({ kind: "floor", item: "f1", hit: false, day: day(22) });
  const patchy = await event({ kind: "floor", item: "f2", hit: false, day: day(22) });
  expect(patchy.lines.ear).toMatchObject({ level: 4, next_level: null, revisit: ["f1", "f2"] });
  expect((await event({ kind: "floor", item: "f1", day: day(22) })).lines.ear).toMatchObject({ next_level: null, revisit: ["f2"] });
  expect((await event({ kind: "floor", item: "f3", day: day(22) })).lines.ear).toMatchObject({ next_level: 5, revisit: ["f2"] });

  const early = await call<{ moved: object[] }>("POST", "levels/settle", { day: day(22) });
  expect(early.moved).toEqual([]);
  const { moved } = await call<{ moved: object[] }>("POST", "levels/settle", { day: day(25) });
  expect(moved).toEqual([{ lane: "cantonese", line: "ear", from: 4, to: 5 }]);
  const { lines } = (await levels()).cantonese;
  expect(lines.ear).toMatchObject({ level: 5, source: "measured", note: "practice", changed_day: day(23), next_level: null, revisit: [] });
  expect(lines.mouth.level).toBe(1);
  expect(await call("POST", "levels/settle", { day: day(25) })).toMatchObject({ moved: [] });
});

test("a retake that stops early keeps what an earlier check showed", async () => {
  const { save } = learner();
  await save(check);
  const stopped: LineResult = { level: 0, source: "unknown", note: "stopped" };
  const { lines } = await save({ ...check, day: day(21), lines: { ear: measured(3), mouth: stopped, tune: stopped, eyes: stopped } });
  expect(lines.ear).toMatchObject({ level: 3, changed_day: day(21) });
  expect(lines.mouth).toMatchObject({ level: 1, source: "measured", changed_day: day(20) });
});

test("a retake starts the line's evidence again, and one language leaves the other alone", async () => {
  const { save, event, storage, levels } = learner();
  await save(check);
  await save({ ...check, lane: "mandarin", speaks_other: true });
  await event({ kind: "reach", day: day(20) });
  await event({ lane: "mandarin", kind: "reach", day: day(20) });
  await save({ ...check, day: day(21), lines: { ...check.lines, ear: measured(2) } });
  expect(storage.query("SELECT lane FROM level_events")).toEqual([{ lane: "mandarin" }]);
  const { cantonese, mandarin } = await levels();
  expect([cantonese.lines.ear.level, mandarin.lines.ear.level]).toEqual([2, 4]);
});
