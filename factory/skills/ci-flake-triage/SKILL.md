---
name: ci-flake-triage
description: Scan recent GitHub Actions CI runs for flaky tests (retry passes, merge-queue failures, main failures) and audit recently touched tests for flake hazards or tautologies.
---

# CI Flake Triage

Use this procedure when investigating CI flakiness or running a scheduled flake sweep in `cozycommons/cc`:

1. **Find high-signal flakes from the last 7 days via `gh api`**:
   - Query `repos/cozycommons/cc/actions/runs?per_page=100` filtered to `CI`:
     - Any run with `run_attempt > 1` that passed on retry.
     - Any failed merge-queue (`gh-readonly-queue/main/*`) or `main` run.
   - Fetch failed job logs (`repos/cozycommons/cc/actions/jobs/<id>/logs`) and extract exact failing test names and stack traces.
   - Verify whether each failure still exists on `origin/main` before acting.
2. **Audit recently changed tests (last 7 days)**:
   - Inspect `git log --since="7 days ago" --name-only -- '*test*' '*spec*'` for new flake hazards (`time.sleep`, `setTimeout` without fake timers, `pg_sleep`, unawaited async assertions, TOCTOU port binding) and tautological/brittle tests (source-file regexes, `mock_calls ==`, mock-only echoes).
3. **Fix or remove cleanly**:
   - Follow `test-hygiene` to make genuine flakes deterministic (fake timers, barriers, readiness signals) and delete truly tautological/redundant tests without reducing real behavioral coverage.
   - If nothing genuine is found, stop without opening a PR.
4. **Verify before merging**:
   - Run the affected tests locally (multiple times for timing-sensitive fixes), open one clean PR, wait for green CI, and merge.
