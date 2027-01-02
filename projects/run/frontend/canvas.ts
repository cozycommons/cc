import { defineFixture, defineFlow, defineProject, defineScreen, http, json } from "@cozy/canvas";

const health = http.get("/api/run/health", () => json({ user_id: "10000000-0000-4000-8000-000000000001", role: "member" }));
const reps = [15310, 15040, 14820].map((ms, i) => ({ n: i + 1, ms, session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", distance: 100, goal: "faster", started_at: "2027-01-02T15:00:00.000Z" }));

const populated = defineFixture("run.populated", {
  label: "With past sprints",
  handlers: [health, http.post("/api/actions/history", () => json({ reps, checkins: [], bests: [{ distance: 100, ms: 14820 }] }))],
});

const empty = defineFixture("run.empty", {
  label: "First visit",
  handlers: [health, http.post("/api/actions/history", () => json({ reps: [], checkins: [], bests: [] }))],
});

const errorState = defineFixture("run.error", {
  label: "Error",
  handlers: [health, http.post("/api/actions/history", () => json({ error: "Unavailable" }, { status: 503 }))],
});

const HomeScreen = defineScreen("run.home", {
  title: "Run",
  route: "/",
  states: {
    populated: { fixture: populated },
    empty: { fixture: empty },
    error: { fixture: errorState },
  },
});

const MainFlow = defineFlow("run.main", {
  title: "Run States",
  description: "Populated, empty, and error states for Run.",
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

export default defineProject("run", {
  title: "Run",
  flows: [MainFlow],
});
