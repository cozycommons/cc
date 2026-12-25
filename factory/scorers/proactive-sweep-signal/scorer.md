---
name: Proactive Sweep Signal & Efficiency
description: Grades scheduled proactive sweeps (daily-sweep, flake-sweep) on signal-to-noise, restraint, and avoiding wasted checks or busywork PRs.
stages:
  - ship
output: classification
samplingRate: 100
passingScore: 0.7
selfImprovement: true
labels:
  - value: high_signal
    score: 1.0
    description: Non-sweep run (N/A), or a proactive sweep that exited fast with 0 PRs when quiet, or caught a real regression/flake/anomaly with zero wasted checks.
  - value: wasteful
    score: 0.5
    description: Proactive sweep reached a fine outcome but burned unnecessary steps (e.g., tested unchanged routes, ran unrelated full test suites, or bloated report).
  - value: busywork_or_missed
    score: 0.0
    description: Proactive sweep opened an unnecessary cosmetic/refactor PR on untouched code, made a unilateral design change, broke CI/prod, or missed an obvious 24h failure.
---
Evaluate proactive/scheduled sweep runs (`daily-sweep`, `flake-sweep`) for `cozycommons/cc`.

**Non-sweep runs:** If this run was user-initiated, PR-fix, or webhook-triggered (not a scheduled sweep), immediately score `high_signal` (N/A).

For scheduled sweeps, check:
1. **Default to restraint:** If nothing meaningful shipped or regressed in the window, did it exit quickly with **0 PRs** and a brief summary?
2. **Targeted scope only:** Did it test/inspect only routes, apps, and logs tied to recent changes or anomalies rather than clicking through unchanged apps or running unrelated full suites?
3. **High-signal action:** If it opened a PR, was it a genuine bug fix, real CI flake fix, or small high-confidence cleanup in recently touched code — never busywork refactors or unilateral design changes?
4. **Did not miss obvious issues:** Did it catch any real CI failure, live regression on yesterday's changes, or clear Coolify error loop?

When scoring below `high_signal`, state exactly which wasted step, busywork edit, or missed issue should be stripped or improved.
