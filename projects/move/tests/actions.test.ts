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


test("morning check-ins, activities, templates, and opt-in observe mode preserve privacy", async () => {
  await app.action("saveMorning", {
    date: "2027-01-02",
    achilles: 0, heel: 0, foot: 0, shin: 0, knee: 0, fingers: 0, elbows: 0, shoulders: 0,
    sleep_hours: 7.5, bone_focal: false, rest_night_pain: false, limp_or_pop: false, finger_pulley_sharp: false,
  }, one);

  await app.action("saveActivity", {
    id: "act-1", date: "2027-01-02", at: "2027-01-02T14:00:00.000Z",
    kind: "climb", title: "Bouldering", minutes: 70, distance_m: 0, footwear: "climbing",
    down_climbed: true, heavy_calves: false, max_pain: 2, pain_site: "elbows",
    gait_changed: false, rpe: 7, notes: "Private elbow note",
  }, one);

  await app.action("saveTemplate", {
    id: "tpl-1", name: "My Minimal Day", minutes: 35, summary: "Fast health work",
    exercises: [{ id: "e1", name: "Squat", sets: "4", reps: "5", cue: "Tripod foot", tag: "strength", video_url: "https://youtu.be/dQw4w9WgXcQ" }],
  }, one);

  // Reject unsafe non-https video links
  expect((await app.action("saveTemplate", {
    id: "tpl-bad", name: "Bad", minutes: 20, summary: "",
    exercises: [{ id: "e1", name: "Squat", sets: "4", reps: "5", cue: "", tag: "strength", video_url: "javascript:alert(1)" }],
  }, one)).status).toBe(400);

  // Private by default: invisible on observeFeed
  const feedPrivate = (await (await app.action("observeFeed", { now: "2027-01-02T16:00:00.000Z" }, two)).json()) as { athletes: unknown[] };
  expect(feedPrivate.athletes).toEqual([]);

  // Opt in to commons sharing without symptoms: visible to user two, private pain/notes stripped
  await app.action("setSharing", { display_name: "Matt", visibility: "commons", share_symptoms: false }, one);
  const feedShared = (await (await app.action("observeFeed", { now: "2027-01-02T16:00:00.000Z" }, two)).json()) as {
    athletes: Array<{ owner_id: string; display_name: string; mode: string; recent_activities: Array<Record<string, unknown>>; templates: Array<{ id: string }> }>;
  };
  expect(feedShared.athletes).toHaveLength(1);
  expect(feedShared.athletes[0]!.display_name).toBe("Matt");
  expect(feedShared.athletes[0]!.mode).toBe("build");
  expect(feedShared.athletes[0]!.recent_activities[0]!.max_pain).toBeUndefined();
  expect(feedShared.athletes[0]!.recent_activities[0]!.notes).toBeUndefined();

  // User two can clone the shared template into their own isolated account without affecting user one
  const copyRes = await app.action("copySharedTemplate", { owner_id: one.id, template_id: "tpl-1" }, two);
  expect(copyRes.status).toBe(200);
  const dashTwo = (await (await app.action("dashboard", { now: "2027-01-02T16:00:00.000Z" }, two)).json()) as { templates: Array<{ name: string }> };
  expect(dashTwo.templates[0]!.name).toContain("from Matt");
});
