import { defineFixture, defineFlow, defineProject, defineScreen, http, json } from "@cozy/canvas";
import { computeLedgers, evaluateReadiness } from "../src/readiness.ts";
import { STARTER_TEMPLATES } from "../src/workouts.ts";

const health = http.get("/api/move/health", () => json({ user_id: "10000000-0000-4000-8000-000000000001", role: "member" }));
const reps = [15310, 15040, 14820].map((ms, i) => ({ n: i + 1, ms, session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", distance: 100, goal: "faster", started_at: "2027-01-02T15:00:00.000Z" }));
const nowIso = "2027-01-02T12:00:00.000Z";
const populatedDashboard = {
  today: "2027-01-02",
  readiness: evaluateReadiness([{
    date: "2027-01-02", achilles: 0, heel: 0, foot: 0, shin: 0, knee: 0, fingers: 0, elbows: 0, shoulders: 0,
    sleep_hours: 7.5, bone_focal: false, rest_night_pain: false, limp_or_pop: false, finger_pulley_sharp: false, mode: "build",
  }], [], nowIso),
  ledgers: computeLedgers([], nowIso),
  mornings: [{
    date: "2027-01-02", achilles: 0, heel: 0, foot: 0, shin: 0, knee: 0, fingers: 0, elbows: 0, shoulders: 0,
    sleep_hours: 7.5, bone_focal: false, rest_night_pain: false, limp_or_pop: false, finger_pulley_sharp: false, mode: "build",
  }],
  activities: [],
  templates: [],
  starterTemplates: STARTER_TEMPLATES,
  sharing: { display_name: "", visibility: "private", share_symptoms: false },
};
const emptyDashboard = {
  ...populatedDashboard,
  readiness: evaluateReadiness([], [], nowIso),
  mornings: [],
};

const populated = defineFixture("move.populated", {
  label: "Build morning",
  handlers: [
    health,
    http.post("/api/actions/history", () => json({ reps, checkins: [], bests: [{ distance: 100, ms: 14820 }] })),
    http.post("/api/actions/dashboard", () => json(populatedDashboard)),
    http.post("/api/actions/observeFeed", () => json({ athletes: [] })),
  ],
});

const empty = defineFixture("move.empty", {
  label: "First visit",
  handlers: [
    health,
    http.post("/api/actions/history", () => json({ reps: [], checkins: [], bests: [] })),
    http.post("/api/actions/dashboard", () => json(emptyDashboard)),
    http.post("/api/actions/observeFeed", () => json({ athletes: [] })),
  ],
});

const errorState = defineFixture("move.error", {
  label: "Error",
  handlers: [
    health,
    http.post("/api/actions/history", () => json({ error: "Unavailable" }, { status: 503 })),
    http.post("/api/actions/dashboard", () => json({ error: "Unavailable" }, { status: 503 })),
  ],
});

const HomeScreen = defineScreen("move.home", {
  title: "Move",
  route: "/",
  states: {
    populated: { fixture: populated },
    empty: { fixture: empty },
    error: { fixture: errorState },
  },
});

const MainFlow = defineFlow("move.main", {
  title: "Move States",
  description: "Populated, empty, and error states for Move.",
  steps: [
    {
      id: "populated",
      screen: HomeScreen,
      state: "populated",
      transitions: [
        { label: "Error", to: "error", kind: "branch" },
        { label: "Fresh start", to: "empty" },
      ],
    },
    { id: "error", screen: HomeScreen, state: "error" },
    { id: "empty", screen: HomeScreen, state: "empty" },
  ],
});

export default defineProject("move", {
  title: "Move",
  flows: [MainFlow],
});
