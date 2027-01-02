import { startApp } from "@cozy/app/testing";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Checkin, Rep } from "../src/app.ts";
import { DISTANCES, fastestPossible, planFor } from "../src/sprints.ts";

let app: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => { app = await startApp(); }, 20_000);
afterAll(() => app.close());

const one = { id: "10000000-0000-4000-8000-000000000001", role: "member" as const };
const two = { id: "20000000-0000-4000-8000-000000000002", role: "member" as const };
const rep = { session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", n: 1, distance: 100, goal: "faster", started_at: "2027-01-02T15:00:00.000Z", ms: 15310 };
const history = async (user: typeof one | typeof two) =>
  (await (await app.action("history", {}, user)).json()) as { reps: Rep[]; checkins: Checkin[]; bests: { distance: number; ms: number }[] };

test("a rep sent twice is kept once, and bests are per distance", async () => {
  await app.action("saveRep", rep, one);
  await app.action("saveRep", rep, one);
  await app.action("saveRep", { ...rep, n: 2, ms: 14820 }, one);
  await app.action("saveRep", { ...rep, n: 3, distance: 60, ms: 9100 }, one);
  const saved = await history(one);
  expect(saved.reps.map(({ n, ms }) => [n, ms])).toEqual([[1, 15310], [2, 14820], [3, 9100]]);
  expect(saved.bests).toEqual([{ distance: 60, ms: 9100 }, { distance: 100, ms: 14820 }]);
});

test("one runner cannot see, replace or delete another runner's reps", async () => {
  expect(await history(two)).toEqual({ reps: [], checkins: [], bests: [] });
  await app.action("saveRep", { ...rep, ms: 20000 }, two);
  await app.action("deleteRep", { session_id: rep.session_id, n: 2 }, two);
  expect((await history(one)).reps.map(({ ms }) => ms)).toEqual([15310, 14820, 9100]);
  await app.action("deleteRep", { session_id: rep.session_id, n: 1 }, two);
  expect((await history(two)).reps).toEqual([]);
  expect((await app.action("history", {}, null)).status).toBe(401);
});

test("a check-in can be corrected and stays private to its runner", async () => {
  const check = { session_id: rep.session_id, moment: "after", level: 1, at: "2027-01-02T16:00:00.000Z" };
  await app.action("saveCheckin", check, one);
  await app.action("saveCheckin", { ...check, level: 2 }, one);
  expect((await history(one)).checkins).toEqual([{ ...check, level: 2 }]);
  expect((await history(two)).checkins).toEqual([]);
  expect((await app.action("saveCheckin", { ...check, level: 9 }, one)).status).toBe(400);
});

test("impossible times and unknown distances are refused", async () => {
  for (const bad of [{ ms: 5000 }, { distance: 90 }, { n: 0 }, { goal: "lazy" }, { started_at: "yesterday" }]) {
    expect((await app.action("saveRep", { ...rep, ...bad }, one)).status).toBe(400);
  }
});

test("getting faster always means fewer sprints and longer rests, and a bump never beats a world record", () => {
  for (const distance of DISTANCES) {
    const [faster, fitter] = [planFor("faster", distance), planFor("fitter", distance)];
    expect(faster.reps).toBeLessThan(fitter.reps);
    expect(faster.rest).toBeGreaterThan(fitter.rest);
  }
  expect(fastestPossible(100)).toBeLessThan(9580);
  expect(fastestPossible(200)).toBeLessThan(19190);
});
