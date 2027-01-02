import { expect, test } from "vitest";
import { DISTANCES } from "../src/sprints.ts";
import { type Body, type Minutes, planWarmup, total } from "../src/warmup.ts";

const fresh: Body = { calf: "fine", morning: "short", feet: "barefoot", used: true, last: "week", cold: false, over40: false };
const names = (body: Partial<Body>, minutes: Minutes = 12, distance = 100 as const) => planWarmup({ ...fresh, ...body }, distance, minutes).steps.map(({ name }) => name);

test("a fresh, used-to-it runner gets timed sprints, and the warm-up fits the time picked", () => {
  for (const distance of DISTANCES) for (const minutes of [8, 12, 15] as const) {
    const plan = planWarmup(fresh, distance, minutes);
    expect(plan.mode).toBe("sprint");
    expect(Math.abs(total(plan.steps) / 60 - minutes)).toBeLessThanOrEqual(1.5);
    expect(plan.steps.at(-1)?.kind).toBe("build");
  }
});

test("pain always wins and cannot be overridden", () => {
  expect(planWarmup({ ...fresh, calf: "painful" }, 100, 12, true)).toMatchObject({ mode: "stop", steps: [] });
  for (const body of [{ calf: "sore" }, { morning: "long" }] as Partial<Body>[]) {
    expect(planWarmup({ ...fresh, ...body, last: "recent" }, 100, 12, true).mode).toBe("strides");
  }
});

test("coaching limits are advice the runner can overrule", () => {
  for (const body of [{ last: "recent" }, { last: "layoff" }, { used: false }] as Partial<Body>[]) {
    expect(planWarmup({ ...fresh, ...body }, 100, 12)).toMatchObject({ mode: "strides", canOverride: true });
    expect(planWarmup({ ...fresh, ...body }, 100, 12, true).mode).toBe("sprint");
  }
  expect(planWarmup({ ...fresh, used: false, feet: "cushioned" }, 100, 12).mode).toBe("sprint");
});

test("stiff, older or new-to-barefoot calves never get springy drills", () => {
  expect(names({})).toContain("Ankle dribbles");
  for (const body of [{ calf: "stiff" }, { over40: true }, { used: false }] as Partial<Body>[]) expect(names(body)).not.toContain("Ankle dribbles");
  expect(names({ calf: "stiff" }, 8)).toContain("Slow calf raises");
});

test("a stiff calf is checked again before sprinting, and relaxed days stay relaxed", () => {
  expect(planWarmup({ ...fresh, calf: "stiff" }, 100, 12)).toMatchObject({ mode: "sprint", recheck: true });
  const cues = planWarmup({ ...fresh, calf: "sore" }, 100, 12).steps.filter(({ kind }) => kind === "build").map(({ cue }) => Number(/(\d+) percent/.exec(cue)?.[1]));
  expect(Math.max(...cues)).toBe(85);
});
