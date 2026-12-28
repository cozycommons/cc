import { describe, expect, test } from "vitest";
import type { LineResult } from "../src/contracts/levels.ts";
import {
  climb, earResult, eyesResult, inOrder, mostPairs, mouthResult, notChecked, sceneIsPassed, shouldCopy, startEar, startMouth, tuneResult, type Climb,
} from "../src/levels/check.ts";
import {
  clipSpeedFor, fromBands, isAheadOfTune, levelName, levelNames, lineState, mergeBands, newWordsWait, planOf, readingModeFor, sentenceFor, shownMouth, toBands, type Levels,
} from "../src/levels/start.ts";
import { asksFor, decide, type LevelEvent } from "../src/levels/week.ts";

const play = (state: Climb, answers: string) => [...answers].reduce((now, answer) => climb(now, answer === "r"), state);
const measured = (level: number, note: LineResult["note"] = ""): LineResult => ({ level, source: "measured", note });
const levels = (ear: number, mouth: number, tune: number, eyes: number | "skip"): Levels => ({
  ear: measured(ear), mouth: measured(mouth), tune: measured(tune), eyes: eyes === "skip" ? eyesResult("skipped") : measured(eyes),
});
const grownUp = { player: "adult", speaks_other: false } as const;

describe("Ear", () => {
  test.each([
    ["none", 1], ["a_little", 2], ["a_lot", 3],
  ] as const)("someone who heard it %s starts at clip %i, and a child always at 1", (background, at) => {
    expect(startEar({ player: "adult", background }).at).toBe(at);
    expect(startEar({ player: "several", background }).at).toBe(at);
    expect(startEar({ player: "child", background })).toMatchObject({ at: 1, top: 3 });
  });

  test.each([
    ["none", "m", 0], ["none", "rm", 1], ["none", "rrrrr", 5], ["none", "rrrm", 3],
    ["a_little", "mm", 0], ["a_little", "mr", 1], ["a_little", "rm", 2], ["a_little", "rrrr", 5],
    ["a_lot", "mmm", 0], ["a_lot", "mmr", 1], ["a_lot", "mr", 2], ["a_lot", "rm", 3], ["a_lot", "rrm", 4], ["a_lot", "rrr", 5],
  ] as const)("%s then %s stops with %i", (background, answers, level) => {
    const start = startEar({ player: "adult", background });
    const last = play(start, answers.slice(0, -1));
    expect(last.done).toBe(false);
    const end = play(start, answers);
    expect(end.done).toBe(true);
    expect(earResult(end)).toEqual(measured(level));
    expect(climb(end, true)).toBe(end);
  });

  test("a child stops after three clips", () => {
    expect(play(startEar({ player: "child", background: "a_lot" }), "rrr")).toMatchObject({ done: true, best: 3 });
  });

  test("a cut keeps earlier answers, and one before any answer claims nothing", () => {
    const start = startEar({ player: "adult", background: "a_lot" });
    expect(earResult(play(start, "r"), "timed_out")).toEqual(measured(3, "timed_out"));
    expect(earResult(start, "timed_out")).toEqual({ level: 0, source: "unknown", note: "timed_out" });
    expect(earResult(play(start, "m"), "no_sound")).toEqual({ level: 0, source: "unknown", note: "no_sound" });
  });
});

describe("Mouth", () => {
  const mouth = (ear: number, answers: string, extra: object = {}) =>
    mouthResult({ player: "adult", state: play(startMouth("adult", ear), answers), ear: measured(ear), silentAtFirst: false, ...extra });

  test("starts at scene 1 for Ear 0 or 1, else at 2, and plays four at most", () => {
    expect([0, 1, 2, 5].map((ear) => startMouth("adult", ear).at)).toEqual([1, 1, 2, 2]);
    expect(play(startMouth("adult", 1), "rrrr")).toMatchObject({ done: true, best: 4, asked: 4 });
    expect(play(startMouth("adult", 2), "rrrr")).toMatchObject({ done: true, best: 5, asked: 4 });
  });

  test("the highest scene passed is the result", () => {
    expect(mouth(0, "m")).toEqual(measured(0));
    expect(mouth(3, "mr")).toEqual(measured(1));
    expect(mouth(3, "rm")).toEqual(measured(2));
    expect(mouth(3, "rrm")).toEqual(measured(3));
  });

  test("a scene needs both witnesses", () => {
    const turn = { started: true, syllables: 8, needed: 4, face: "said" } as const;
    expect(sceneIsPassed(turn)).toBe(true);
    for (const wrong of [{ started: false }, { syllables: 3 }, { face: "some" }, { face: "nothing" }] as const) {
      expect(sceneIsPassed({ ...turn, ...wrong })).toBe(false);
    }
  });

  test("silence from someone who follows a lot is 1, and nobody measured it", () => {
    expect(mouth(3, "mm", { silentAtFirst: true })).toEqual({ level: 1, source: "unknown", note: "silent" });
    expect(mouth(2, "mm", { silentAtFirst: true })).toEqual(measured(0));
    expect(mouth(3, "mm")).toEqual(measured(0));
  });

  test("no microphone skips it and says so", () => {
    expect(mouth(4, "", { cut: "no_microphone" })).toEqual({ level: 1, source: "unknown", note: "no_microphone" });
    expect(mouth(0, "", { cut: "no_microphone" })).toEqual({ level: 0, source: "unknown", note: "no_microphone" });
    expect(mouth(2, "r", { cut: "no_microphone" })).toEqual(measured(2, "no_microphone"));
  });

  test("a child plays one scene, and it is the grown-up's word", () => {
    const state = play(startMouth("child", 3), "r");
    expect(state.done).toBe(true);
    expect(mouthResult({ player: "child", state, ear: measured(3), silentAtFirst: false })).toEqual({ level: 1, source: "told", note: "" });
  });
});

describe("Tune and Eyes", () => {
  test("Tune counts pairs in order, and a failed copy holds it at 1", () => {
    expect(tuneResult(play(inOrder(mostPairs("adult")), "m"), "unasked")).toEqual(measured(0, "heard_only"));
    expect(tuneResult(play(inOrder(3), "rrr"), "yes")).toEqual(measured(3));
    expect(tuneResult(play(inOrder(3), "rrr"), "no")).toEqual(measured(1));
    expect(tuneResult(play(inOrder(3), "rrm"), "unasked")).toEqual(measured(2, "heard_only"));
    expect(play(inOrder(mostPairs("child")), "rr")).toMatchObject({ done: true, best: 2 });
    expect(tuneResult(inOrder(3), "unasked", "stopped")).toEqual({ level: 0, source: "unknown", note: "stopped" });
  });

  test("copying is asked only when it can change the result", () => {
    expect([0, 1, 2, 3].map((heard) => shouldCopy("adult", heard))).toEqual([false, false, true, true]);
    expect(shouldCopy("child", 2)).toBe(false);
  });

  test("Eyes counts signs in a row, and not reading is the learner's word", () => {
    expect(eyesResult(play(inOrder(5), "rrm"))).toEqual(measured(2));
    expect(eyesResult("skipped")).toEqual({ level: 0, source: "told", note: "skipped" });
  });
});

describe("the route", () => {
  test.each([
    ["heard Cantonese at home", levels(4, 1, 2, 0), grownUp, { route: "answer_back", missions: 2, clips: 5, tune: 3, lessons: { first: 6, second: null } }],
    ["Mandarin for a partner's family", levels(0, 0, 1, "skip"), grownUp, { route: "guest", missions: 1, clips: 1, tune: 2, reading: null }],
    ["child of 5", { ...levels(2, 1, 2, 0), eyes: notChecked("") }, { player: "child", speaks_other: false } as const, { route: "two_player", missions: 2, clips: 3, reading: null }],
    ["speaks Cantonese, wants Mandarin", levels(3, 1, 2, 4), { player: "adult", speaks_other: true } as const, { route: "bridge", also: "answer_back", missions: 2, clips: 4, tune: 3, reading: 5 }],
    ["three years of apps", levels(3, 3, 1, 2), grownUp, { route: "re_tune", missions: 4, tune: 2 }],
  ])("%s", (_, result, check, plan) => {
    expect(planOf(result, check)).toMatchObject(plan);
  });

  test("the first true line wins, and Bridge keeps the practice", () => {
    expect(planOf(levels(5, 3, 1, 0), grownUp).route).toBe("answer_back");
    expect(planOf(levels(1, 1, 1, 3), grownUp).route).toBe("sound_first");
    expect(planOf(levels(3, 3, 1, 2), { player: "adult", speaks_other: true })).toMatchObject({ route: "bridge", also: "re_tune", lessons: { first: null, second: 11 } });
    expect(planOf(levels(4, 1, 0, 0), { player: "child", speaks_other: true }).route).toBe("two_player");
    expect(planOf(levels(2, 1, 1, 1), null)).toMatchObject({ route: "guest", also: null });
  });

  test("missions stop at 5, a child's at 3 and clips at 6", () => {
    expect(planOf(levels(5, 5, 3, 0), grownUp)).toMatchObject({ missions: 5, clips: 6, tune: 4 });
    expect(planOf(levels(3, 5, 3, 0), { player: "child", speaks_other: false }).missions).toBe(3);
  });

  test("a line nobody checked never decides the route", () => {
    expect(planOf({ ...levels(3, 3, 0, 0), tune: notChecked("no_sound") }, grownUp).route).toBe("guest");
    expect(planOf({ ...levels(0, 0, 0, 4), ear: notChecked("no_sound") }, grownUp).route).toBe("guest");
  });

  test("the last screen has one true sentence and a level name, never a number", () => {
    for (const result of [levels(4, 1, 2, 0), levels(0, 0, 0, "skip"), levels(1, 0, 1, 0), levels(3, 3, 1, 2), levels(3, 2, 2, 0), levels(1, 1, 1, 3), levels(5, 5, 3, 5)]) {
      const sentence = sentenceFor(result, planOf(result, grownUp));
      expect(sentence.length).toBeGreaterThan(10);
      expect(sentence).not.toMatch(/\d/);
    }
    expect([levelName(0), levelName(3), levelName(9)]).toEqual(["Starting Out", "They Send You", "They Forget"]);
    expect(levelNames.join(" ")).not.toMatch(/\d/);
  });
});

describe("what the result changes", () => {
  test("Eyes decides the readings, and an unchecked line leaves them alone", () => {
    expect([0, 1, 2, 3, 5].map((level) => readingModeFor(measured(level)))).toEqual(["reading", "both", "both", "hanzi", "hanzi"]);
    expect(readingModeFor(notChecked("timed_out"))).toBeNull();
    // Reading through the other language says nothing about these sounds.
    expect([0, 1, 4].map((level) => readingModeFor(measured(level), true))).toEqual(["reading", "both", "both"]);
  });

  test("only someone who catches nothing yet gets slow clips", () => {
    expect([null, 1, 2, 6].map(clipSpeedFor)).toEqual([1, 0.75, 1, 1]);
  });

  test("stops are only called known for a Mouth someone showed", () => {
    expect(shownMouth(levels(0, 3, 0, 0))).toBe(3);
    expect(shownMouth({ ...levels(4, 0, 0, 0), mouth: { level: 1, source: "unknown", note: "silent" } })).toBeNull();
    expect(shownMouth(fromBands({ ear_band: 4, tone_score: 80, read_band: 1, speak_band: 4, summary: "Onboarding: Adult" }))).toBeNull();
    expect(shownMouth(null)).toBeNull();
  });

  test("new words wait five days once Mouth is two ahead of Tune", () => {
    const lines = (mouth: number, tune: LineResult, day = "2026-12-01") => ({
      ear: lineState(measured(3), day), mouth: lineState(measured(mouth), day), tune: lineState(tune, day), eyes: lineState(measured(0), day),
    });
    expect(isAheadOfTune(levels(3, 2, 1, 0))).toBe(false);
    expect(newWordsWait(lines(2, measured(1)), "2026-12-02")).toBe(false);
    expect(newWordsWait(lines(3, measured(1)), "2026-12-01")).toBe(true);
    expect(newWordsWait(lines(3, measured(1)), "2026-12-05")).toBe(true);
    expect(newWordsWait(lines(3, measured(1)), "2026-12-06")).toBe(false);
    expect(newWordsWait(lines(3, notChecked("no_sound")), "2026-12-01")).toBe(false);
    expect(newWordsWait({ ...lines(3, measured(1)), mouth: lineState(measured(3), "2026-12-20") }, "2026-12-21")).toBe(true);
  });
});

describe("the old bands", () => {
  const adult = { ear_band: 4, tone_score: 60, read_band: 2, speak_band: 3, summary: "Onboarding: Adult" };

  test("keep their level and say how it was learned", () => {
    expect(fromBands(adult)).toEqual({
      ear: { level: 3, source: "measured", note: "converted" },
      mouth: { level: 2, source: "told", note: "converted" },
      tune: { level: 0, source: "unknown", note: "converted" },
      eyes: { level: 1, source: "told", note: "converted" },
    });
    expect(fromBands({ ...adult, summary: "Steady", tone_score: 72.5 })).toMatchObject({ ear: { source: "told" }, tune: { level: 2, source: "told" } });
  });

  test("a skipped question is unknown, and freezing up is not", () => {
    const skipped = fromBands({ ear_band: 1, tone_score: 0, read_band: 1, speak_band: 1, summary: "Onboarding: Kid" });
    expect(Object.values(skipped).map(({ source }) => source)).toEqual(["unknown", "unknown", "unknown", "unknown"]);
    expect(fromBands({ ear_band: 1, tone_score: 20, read_band: 1, speak_band: 1, summary: "Onboarding: Adult" }).mouth).toEqual({ level: 0, source: "told", note: "converted" });
  });

  test("clips still start at the same band, and an old gap pauses nothing", () => {
    const old = fromBands({ ...adult, speak_band: 4, tone_score: 80 });
    expect(planOf(old, null).clips).toBe(4);
    expect(toBands(old)).toMatchObject({ ear_band: 4, read_band: 2, speak_band: 4 });
    expect(isAheadOfTune(old)).toBe(false);
  });

  test("a coach changes only the lines that differ", () => {
    const now = levels(4, 1, 2, 0);
    expect(mergeBands(now, toBands(now))).toEqual({});
    expect(mergeBands(now, { ...toBands(now), speak_band: 3 })).toEqual({ mouth: { level: 2, source: "told", note: "coach" } });
    expect(mergeBands(now, { ...toBands(now), speak_band: 1, tone_score: 20 })).toEqual({ mouth: { level: 0, source: "told", note: "coach" } });
  });
});

describe("the first week", () => {
  const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}`;
  const event = (kind: LevelEvent["kind"], on: number, hit = true, extra: Partial<LevelEvent> = {}): LevelEvent => ({
    line: "ear", kind, level: 2, item: `${kind}-${on}`, hit, day: day(on), ...extra,
  });
  const stays = { move: "none", revisit: [] };

  test("three reach hits in the last four, on three days, move up tomorrow", () => {
    expect(decide([event("reach", 1), event("reach", 2)], 2, day(2))).toEqual(stays);
    expect(decide([event("reach", 1), event("reach", 2), event("reach", 3)], 2, day(3))).toEqual({ move: "tomorrow", level: 3 });
    expect(decide([event("reach", 1), event("reach", 2), event("reach", 3, false), event("reach", 4)], 2, day(4))).toEqual({ move: "tomorrow", level: 3 });
    expect(decide([event("reach", 1), event("reach", 2), event("reach", 2)], 2, day(2))).toEqual(stays);
    expect(decide([event("reach", 1), event("reach", 2, false), event("reach", 3, false), event("reach", 4), event("reach", 5)], 2, day(5))).toEqual(stays);
  });

  test("two floor misses in the last three move down tomorrow", () => {
    expect(decide([event("floor", 1, false)], 2, day(1))).toEqual(stays);
    expect(decide([event("floor", 1, false), event("floor", 2), event("floor", 3, false)], 2, day(3))).toEqual({ move: "tomorrow", level: 1 });
    expect(decide([event("floor", 1, false), event("floor", 2), event("floor", 3), event("floor", 4, false)], 2, day(4))).toEqual(stays);
  });

  test("both at once stay, and the missed items come back", () => {
    const events = [event("reach", 1), event("floor", 1, false), event("reach", 2), event("floor", 2, false), event("reach", 3)];
    expect(decide(events, 2, day(3))).toEqual({ move: "none", revisit: ["floor-1", "floor-2"] });
  });

  test("two taps in two days move the same day, as the learner's word", () => {
    expect(decide([event("too_easy", 1), event("too_easy", 2)], 2, day(2))).toEqual({ move: "now", level: 3, source: "told" });
    expect(decide([event("too_hard", 2), event("too_hard", 2)], 2, day(2))).toEqual({ move: "now", level: 1, source: "told" });
    expect(decide([event("too_easy", 1), event("too_easy", 3)], 2, day(3))).toEqual(stays);
    expect(decide([event("too_easy", 1), event("too_hard", 1)], 2, day(1))).toEqual(stays);
  });

  test("three right answers to what they said back are one reach hit", () => {
    const said = (on: number) => event("said_back", on);
    expect(decide([event("reach", 1), event("reach", 2), said(3), said(3)], 2, day(3))).toEqual(stays);
    expect(decide([event("reach", 1), event("reach", 2), said(3), event("said_back", 3, false), said(4), said(5)], 2, day(5))).toEqual({ move: "tomorrow", level: 3 });
  });

  test("only answers since the last move, at this level, count", () => {
    const moved = event("moved", 2);
    expect(decide([event("reach", 1), event("reach", 2), moved, event("reach", 3)], 2, day(3))).toEqual(stays);
    expect(decide([event("reach", 1), event("reach", 2, true, { level: 1 }), event("reach", 3)], 2, day(3))).toEqual(stays);
  });

  test("a fourth move in a week mixes both levels instead, for a week", () => {
    const moves = [event("moved", 1), event("moved", 2), event("moved", 3)];
    const taps = [event("too_hard", 4), event("too_hard", 4)];
    expect(decide([...moves, ...taps], 2, day(4))).toEqual({ move: "mix" });
    expect(decide([...moves, event("mixed", 4), ...taps], 2, day(4))).toEqual(stays);
    expect(decide([...moves, event("mixed", 4), event("too_hard", 11), event("too_hard", 11)], 2, day(11))).toMatchObject({ move: "now", level: 1 });
  });

  test("the bottom and level 5 are the ends", () => {
    expect(decide([event("floor", 1, false, { level: 0 }), event("floor", 2, false, { level: 0 })], 0, day(2))).toEqual(stays);
    expect(decide([1, 2, 3].map((n) => event("reach", n, true, { level: 5 })), 5, day(3))).toEqual(stays);
  });

  test("one level wrong is right in four days, and two within about a week", () => {
    let level = 1;
    let events: LevelEvent[] = [];
    let next: number | null = null;
    const seen: number[] = [];
    for (let n = 1; n <= 8; n += 1) {
      if (next !== null) {
        level = next;
        events = [...events, event("moved", n, true, { level })];
        next = null;
      }
      seen.push(level);
      events = [...events, event("reach", n, level < 3, { level }), event("floor", n, true, { level })];
      const decision = decide(events, level, day(n));
      if (decision.move === "tomorrow") next = decision.level;
    }
    expect(seen).toEqual([1, 1, 1, 2, 2, 2, 3, 3]);
  });

  test("each line in use gets one of each a day for a week, then one of each a week", () => {
    const line = (level: number, extra = {}) => ({ ...lineState(measured(level), day(1)), ...extra });
    const lines = { ear: line(2), mouth: line(0), tune: line(5), eyes: line(0) };
    expect(asksFor(lines, day(1), day(1), ["ear", "mouth", "tune"]).map(({ line: id, kind, level }) => [id, kind, level])).toEqual([
      ["ear", "reach", 4], ["ear", "floor", 2], ["mouth", "reach", 2], ["mouth", "floor", 1], ["tune", "reach", 6], ["tune", "floor", 5],
    ]);
    const asked = { ...lines, ear: line(2, { reach_day: day(3), floor_day: day(2), revisit: ["x"] }) };
    expect(asksFor(asked, day(3), day(1), ["ear"])).toEqual([{ line: "ear", kind: "floor", level: 2, from: 2, revisit: ["x"] }]);
    expect(asksFor(asked, day(8), day(1), ["ear"])).toEqual([]);
    expect(asksFor(asked, day(10), day(1), ["ear"]).map(({ kind }) => kind)).toEqual(["reach", "floor"]);
    expect(asksFor({ ...asked, ear: line(2, { reach_day: day(8), floor_day: day(8), mixed_until: day(12) }) }, day(9), day(1), ["ear"])).toHaveLength(2);
  });
});
