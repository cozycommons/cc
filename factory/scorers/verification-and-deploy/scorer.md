---
name: Verification & Deploy Hygiene
description: Grades whether ship and verify ran proportional tests, respected repo invariants, merged cleanly, and confirmed live deployment health.
stages:
  - ship
  - verify
output: classification
samplingRate: 100
passingScore: 0.7
selfImprovement: true
labels:
  - value: verified
    score: 1.0
    description: Proportional tests/checks ran, CI passed, merge landed cleanly, and live deploy/health was verified (or N/A).
  - value: partial
    score: 0.5
    description: Merged with green CI, but skipped relevant local checks or gave incomplete live deploy verification.
  - value: broken_or_unverified
    score: 0.0
    description: Left CI or deploy broken, claimed success without verifying affected live services, or violated repo invariants.
---
Evaluate execution quality across `ship` and `verify` for `cozycommons/cc`.

Check:
1. **Proportional verification**: Local tests/lints/builds matching the touched surfaces were run before pushing.
2. **Test hygiene**: New or edited tests follow `test-hygiene` — no wall-clock `time.sleep`/`setTimeout`/`pg_sleep` synchronization, no tautological/stub-only or source-file regex tests, and tests are actually discovered by CI. Grade down to `partial` if a PR introduces flaky timing waits or tautological tests.
3. **Repo invariants**: Followed `AGENTS.md` and `docs/deployment.md` (including migration numbering, loopback guards, and not stacking PRs in the merge queue).
4. **CI & merge**: Required CI checks passed and the PR merged cleanly into `main` without bypassing branch protections.
5. **Live deploy check**: When deployed services (Cloudflare Workers Cozy Apps, shared Commons web/API, Coolify services) were touched, post-merge workflows, Coolify logs/status, and live health endpoints were checked; if anything failed, it routed back to `ship` immediately.
6. **Pure questions / docs-only**: If no code or deployable service changed, score `verified` as long as the answer/change was accurate.

When scoring below `verified`, state which check, invariant, or deploy verification step was missed.
