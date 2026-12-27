import { expect, test } from "vitest";
import { playtest } from "../scripts/agent-playtest";

test("fourteen days as a new learner: nothing breaks and no phrase comes back within a week", async () => {
  const { verdict, live, baseline_without_history } = await playtest(14);
  expect(verdict).toBe("PASS");
  expect(live).toHaveLength(4);
  for (const report of live) {
    expect(report, report.name).toMatchObject({
      phrases_shown: 84, repeat_rate_7d_percent: 0, shortest_repeat_gap_days: 7, longest_same_exercise_streak: 1, status_5xx: 0, unexpected_4xx: 0, dead_ends: [],
    });
    expect(report.reviews, report.name).toBeGreaterThan(40);
  }
  for (const { name, repeat_rate_7d_percent } of baseline_without_history) if (name.includes("shuffled library")) expect(repeat_rate_7d_percent, name).toBeGreaterThan(20);
}, 60_000);
