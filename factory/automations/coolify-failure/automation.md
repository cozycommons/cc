---
displayName: Coolify Deployment & Health Failure Recovery
stage: ship
triggers:
  - provider: webhook
    event: received
    filter:
      webhook_ids:
        - "01a2ac3e-1856-727e-acec-81bc5d13a4d5"
---
A Coolify deployment or container health failure webhook fired for `cozycommons/cc`. Skip `design` and go straight to `ship` -> `verify`:

1. **Deduplicate first:** Check open PRs (`gh pr list`) and recent active runs for `cozycommons/cc` before diagnosing, rolling back, or opening a PR. If another factory run or maintainer PR is already fixing or queued for the same Coolify app and failure signature, report that in one line and finish immediately—do not duplicate CI polling or live browser verification.
2. Read the webhook payload and inspect the affected application's current container status, deployment logs, and runtime logs via the `CozyCommons Admin` MCP.
3. **Build vs. runtime impact:** Docker build failures in Coolify do not take production down—Coolify keeps the last healthy container serving traffic. Confirm whether live endpoints (`https://cozycommons.dev`, `https://api.cozycommons.dev`, or affected `<slug>.cozycommons.dev`) are actually degraded before touching production. Only roll back to the last healthy deployment/image in `CozyCommons Admin` when production is actively serving errors or unhealthy.
4. Diagnose the root cause, engineer a minimal fix with proportional tests, open a PR targeting `main`, monitor CI until green, merge (via the merge queue), and verify the new deployment succeeds cleanly.
5. Only escalate to the user if blocked on missing credentials or external infrastructure access.
