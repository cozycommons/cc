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

1. Read the webhook payload and inspect the affected application's deployment status and container logs via the Coolify MCP (`CozyCommons Admin`).
2. If production is currently degraded or serving errors, **roll back to the last healthy deployment/image in Coolify first** and confirm live health (`https://cozycommons.dev`, `https://api.cozycommons.dev`, or affected `<slug>.cozycommons.dev`) recovers.
3. Diagnose the root cause, engineer a minimal fix with proportional tests, open a PR targeting `main`, monitor CI until green, merge (via the merge queue), and verify the new deployment succeeds cleanly.
4. Only escalate to the user if blocked on missing credentials or external infrastructure access.
