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

1. **Recent changes (`main`, last 24h):** Check `git log --since="24 hours ago"`. If user-facing web routes or Cozy Apps changed, run targeted live WebMCP E2E checks *only* on those changed apps/routes. Skip live browser checks for apps that did not change.
2. **CI speed, flakes & Coolify soft anomalies (last 24h):** Check GitHub Actions runs for flaky retries (`run_attempt > 1`), failed `main` / merge-queue runs, or obvious CI bottlenecks (slow jobs, cache misses, redundant steps that can be sped up cleanly), and skim recent Coolify logs (via the `CozyCommons Admin` MCP) for recurring warnings, silent errors, or unexpected restarts that didn't trigger an outage webhook.
3. **Strict signal-to-noise bar:**
   - Default to doing nothing: if nothing meaningful shipped or regressed in the last 24 hours, report "All quiet" concisely and open **zero** PRs. Never invent busywork refactors on untouched code.
   - If you find a genuine bug, flaky test, or small high-confidence cleanup in recently touched code, open at most one focused PR targeting `main`, get CI green, merge, and verify.
   - If something needs a larger refactor or design decision, summarize it in 2–3 bullets instead of making unilateral changes.
