---
triggers:
  - provider: github
    event: workflow_run_completed
    filter:
      repos: [cozycommons/cc]
      branches: [main]
      conclusions: [failure]
---
A GitHub Actions workflow failed on `main` in `cozycommons/cc` (CI, worker deploy, or image publish). Skip the design stage and go straight to `ship` -> `verify`: read the failing run logs, identify the root cause, fix it fast, open a PR, get CI green, merge into `main`, and verify the follow-up run and deployment succeed. Only escalate to the user if blocked on missing credentials or external infrastructure access.
