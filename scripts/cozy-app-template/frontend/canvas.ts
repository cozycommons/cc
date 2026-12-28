import { defineFixture, defineFlow, defineProject, defineScreen, http, json } from "@cozy/canvas";

const populated = defineFixture("__SLUG__.populated", {
  label: "Populated",
  handlers: [
    http.post("/api/actions/readCount", () => json({ count: 42 })),
    http.post("/api/actions/increment", () => json({ count: 43 })),
  ],
});

const empty = defineFixture("__SLUG__.empty", {
  label: "Zero",
  handlers: [
    http.post("/api/actions/readCount", () => json({ count: 0 })),
    http.post("/api/actions/increment", () => json({ count: 1 })),
  ],
});

const errorState = defineFixture("__SLUG__.error", {
  label: "Error",
  handlers: [
    http.post("/api/actions/readCount", () => json({ error: "Unavailable" }, { status: 503 })),
  ],
});

const HomeScreen = defineScreen("__SLUG__.home", {
  title: "__TITLE__",
  route: "/",
  states: {
    populated: { fixture: populated },
    empty: { fixture: empty },
    error: { fixture: errorState },
  },
});

const MainFlow = defineFlow("__SLUG__.main", {
  title: "__TITLE__ States",
  description: "Populated, empty, and error states for __TITLE__.",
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

export default defineProject("__SLUG__", {
  title: "__TITLE__",
  flows: [MainFlow],
});
