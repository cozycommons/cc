import { defineFixture, defineFlow, defineProject, defineScreen, http, json } from "@cozy/canvas";

const active = defineFixture("ping.active", {
  label: "Active",
  now: "2026-12-24T22:18:00Z",
  handlers: [
    http.get("/api/ping", () => json({ count: 128, last_ping_at: "2026-12-24T22:15:00Z" })),
    http.post("/api/ping", () => json({ count: 129, last_ping_at: "2026-12-24T22:16:00Z" })),
  ],
});

const neverPinged = defineFixture("ping.empty", {
  label: "Never Pinged",
  now: "2026-12-24T22:18:00Z",
  handlers: [
    http.get("/api/ping", () => json({ count: 0, last_ping_at: null })),
    http.post("/api/ping", () => json({ count: 1, last_ping_at: "2026-12-24T22:16:00Z" })),
  ],
});

const errorState = defineFixture("ping.error", {
  label: "Error",
  now: "2026-12-24T22:18:00Z",
  handlers: [
    http.get("/api/ping", () => json({ error: "Service unavailable" }, { status: 503 })),
  ],
});

const PingScreen = defineScreen("ping.home", {
  title: "Ping",
  route: "/",
  states: {
    active: { fixture: active },
    neverPinged: { fixture: neverPinged },
    error: { fixture: errorState },
  },
});

const PingFlow = defineFlow("ping.states", {
  title: "Ping States",
  description: "Active counter, never-pinged empty state, and error fallback.",
  steps: [
    {
      id: "active",
      screen: PingScreen,
      state: "active",
      transitions: [
        { label: "Empty", to: "empty" },
        { label: "Error", to: "error", kind: "branch" },
      ],
    },
    { id: "empty", screen: PingScreen, state: "neverPinged" },
    { id: "error", screen: PingScreen, state: "error" },
  ],
});

export default defineProject("ping", {
  title: "Ping",
  flows: [PingFlow],
});
