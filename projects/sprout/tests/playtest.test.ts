import { expect, test } from "vitest";
import { playtest } from "../scripts/agent-playtest";

test("fourteen days as a new learner: nothing breaks, every phrase can be heard and every day brings new ones", async () => {
  const { verdict, live, baseline_without_history } = await playtest(14);
  expect(verdict).toBe("PASS");
  expect(live).toHaveLength(4);
  for (const report of live) {
    expect(report, report.name).toMatchObject({
      phrases_shown: 84, distinct_phrases: 84, new_phrases_per_day: Array(14).fill(6), steps_without_audio: 0,
      repeat_rate_7d_percent: 0, shortest_repeat_gap_days: null, longest_same_exercise_streak: 1, status_5xx: 0, unexpected_4xx: 0, dead_ends: [],
    });
    expect(report.phrase_steps, report.name).toBeGreaterThan(150);
    expect(report.reviews, report.name).toBeGreaterThan(40);
  }
  for (const { name, repeat_rate_7d_percent } of baseline_without_history) if (name.includes("shuffled library")) expect(repeat_rate_7d_percent, name).toBeGreaterThan(20);
}, 60_000);
