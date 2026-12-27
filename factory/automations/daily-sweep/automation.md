---
displayName: Daily Proactive Sweep
stage: ship
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      name: daily-proactive-sweep
      cron: "0 15 * * *"
---
Run a lightweight daily proactive sweep for `cozycommons/cc` focused only on what changed or degraded in the last 24 hours.

1. **Recent changes (`main`, last 24h):** Check `git log --since="24 hours ago" --first-parent`. Run targeted live WebMCP E2E checks *only* on changed user-facing apps that register WebMCP tools; use simple HTTP/DOM checks for changed non-WebMCP routes and skip unchanged apps completely.
2. **CI speed, flakes & Coolify soft anomalies (last 24h):** Query failed or retried GitHub Actions runs directly on `main` and `gh-readonly-queue/main/*` (e.g., `gh run list --status failure`) rather than scanning all passing PR runs. Flag obvious CI bottlenecks or recurring flakes that are not already fixed on `main`, and skim recent container logs via the `CozyCommons Admin` MCP for recurring warnings, silent errors, or unexpected restarts.
3. **Strict signal-to-noise bar:**
   - Default to doing nothing: if nothing meaningful shipped or regressed in the last 24 hours, report "All quiet" concisely and open **zero** PRs. Never invent busywork refactors on untouched code.
   - If you find a genuine bug, flaky test, or small high-confidence cleanup in recently touched code, open at most one focused PR targeting `main`, get CI green, merge, and verify.
   - If something needs a larger refactor or design decision, summarize it in 2–3 bullets instead of making unilateral changes.
