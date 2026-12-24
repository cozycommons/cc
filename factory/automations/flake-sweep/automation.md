---
displayName: Weekly CI Flake & Test Hygiene Sweep
stage: ship
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      name: weekly-flake-sweep
      cron: "0 14 * * 1"
---
Run a weekly CI flake and test-hygiene sweep for `cozycommons/cc` using the `ci-flake-triage` and `test-hygiene` skills.

1. Scan the last 7 days of GitHub Actions CI runs for `run_attempt > 1` retry passes and failed merge-queue (`gh-readonly-queue/main/*`) or `main` runs, and audit test files touched in the last 7 days for flake hazards or tautological/brittle checks.
2. If no genuine flakes or test-hygiene issues exist on `main`, report that concisely and finish without opening a PR.
3. Otherwise, fix or remove the offending tests, run proportional local verification, open a single clean PR targeting `main`, get CI green, and merge.
