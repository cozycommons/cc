import { describe, expect, test } from "vitest";
import { type Activity, type MorningLog, computeLedgers, evaluateReadiness, frozenBaseline } from "../src/readiness.ts";

const baseLog = (overrides: Partial<MorningLog> = {}): MorningLog => ({
  date: "2027-01-02",
  achilles: 0,
  heel: 0,
  foot: 0,
  shin: 0,
  knee: 0,
  fingers: 0,
  elbows: 0,
  shoulders: 0,
  sleep_hours: 7.5,
  bone_focal: false,
  rest_night_pain: false,
  limp_or_pop: false,
  finger_pulley_sharp: false,
  ...overrides,
});

const baseAct = (overrides: Partial<Activity> = {}): Activity => ({
  id: "a1",
  date: "2027-01-01",
  at: "2027-01-01T15:00:00.000Z",
  kind: "run",
  title: "Transport run",
  minutes: 20,
  distance_m: 3000,
  footwear: "zero_drop",
  down_climbed: true,
  heavy_calves: false,
  max_pain: 0,
  pain_site: "none",
  gait_changed: false,
  rpe: 5,
  notes: "",
  ...overrides,
});

describe("readiness state machine", () => {
  test("missing morning data defaults to hold, never build", () => {
    const res = evaluateReadiness([], [], "2027-01-02T12:00:00.000Z");
    expect(res.mode).toBe("hold");
    expect(res.allow.sprints).toBe(false);
  });

  test("frozen baseline uses only healthy build mornings and never drifts upward during flares", () => {
    const logs: MorningLog[] = [
      baseLog({ date: "2026-12-28", achilles: 0, mode: "build" }),
      baseLog({ date: "2026-12-29", achilles: 1, mode: "build" }),
      baseLog({ date: "2026-12-30", achilles: 0, mode: "build" }),
      baseLog({ date: "2026-12-31", achilles: 4, mode: "hold" }),
      baseLog({ date: "2027-01-01", achilles: 5, mode: "rehab" }),
    ];
    expect(frozenBaseline(logs).achilles).toBe(0);
  });

  test("fingertip bone pain triggers stop with zero allowance", () => {
    const res = evaluateReadiness([baseLog({ bone_focal: true })], [], "2027-01-02T12:00:00.000Z");
    expect(res.mode).toBe("stop");
    expect(res.allow.sprints).toBe(false);
    expect(res.allow.plyos).toBe(false);
  });

  test("insertional heel-bone pain disables step heel drops, calf stretch, and zero-drop runs", () => {
    const res = evaluateReadiness([baseLog({ heel: 2 })], [], "2027-01-02T12:00:00.000Z");
    expect(res.insertionalAchilles).toBe(true);
    expect(res.allow.stepHeelDrops).toBe(false);
    expect(res.allow.calfStretch).toBe(false);
    expect(res.allow.zeroDropRun).toBe(false);
    expect(res.mode).not.toBe("build");
  });

  test("sharp palm-side finger base pain activates pulley stop and disables hangboard", () => {
    const res = evaluateReadiness([baseLog({ finger_pulley_sharp: true, fingers: 2 })], [], "2027-01-02T12:00:00.000Z");
    expect(res.pulleyStop).toBe(true);
    expect(res.allow.hangboard).toBe(false);
    expect(res.mode).toBe("deload");
  });

  test("two consecutive nights under 6h sleep nudges build to hold", () => {
    const logs = [
      baseLog({ date: "2027-01-01", sleep_hours: 5.5, mode: "build" }),
      baseLog({ date: "2027-01-02", sleep_hours: 5.0 }),
    ];
    const res = evaluateReadiness(logs, [], "2027-01-02T12:00:00.000Z");
    expect(res.sleepCaution).toBe(true);
    expect(res.mode).toBe("hold");
    expect(res.allow.sprints).toBe(false);
  });
});

describe("separate exposure ledgers", () => {
  test("single-run +10% cap detects spike without using ACWR", () => {
    const acts = [
      baseAct({ id: "r1", date: "2026-12-20", at: "2026-12-20T12:00:00.000Z", distance_m: 4000 }),
      baseAct({ id: "r2", date: "2027-01-01", at: "2027-01-01T12:00:00.000Z", distance_m: 5000 }),
    ];
    const ledgers = computeLedgers(acts, "2027-01-02T12:00:00.000Z");
    expect(ledgers.lastRunExceededCap).toBe(true);
    expect(ledgers.singleRunCapMeters).toBe(5500);
    const res = evaluateReadiness([baseLog()], acts, "2027-01-02T12:00:00.000Z");
    expect(res.mode).toBe("hold");
  });

  test("down-climbed bouldering does not trigger the 48h leg-impact guard, while jump-off climbing does", () => {
    const down = computeLedgers(
      [baseAct({ kind: "climb", distance_m: 0, down_climbed: true, at: "2027-01-01T20:00:00.000Z" })],
      "2027-01-02T12:00:00.000Z",
    );
    expect(down.impact48hGuard).toBe(false);

    const jumpOff = computeLedgers(
      [baseAct({ kind: "climb", distance_m: 0, down_climbed: false, at: "2027-01-01T20:00:00.000Z" })],
      "2027-01-02T12:00:00.000Z",
    );
    expect(jumpOff.impact48hGuard).toBe(true);
  });

  test("flags heavy calf maintenance when 14+ days have elapsed", () => {
    const ledgers = computeLedgers(
      [baseAct({ kind: "strength", distance_m: 0, heavy_calves: true, date: "2026-12-15", at: "2026-12-15T12:00:00.000Z" })],
      "2027-01-02T12:00:00.000Z",
    );
    expect(ledgers.daysSinceHeavyCalves).toBe(18);
    expect(ledgers.calfMaintenanceDue).toBe(true);
  });
});
