---
name: test-hygiene
description: Use when writing, reviewing, pruning, or speeding up tests. Choose coverage by risk, prevent flaky waits, and verify CI runs the intended cases.
---

# Test Hygiene

## Choose what earns a test

- Name the failure a user or caller would notice. Check nearby coverage before copying its pattern. For a regression, reproduce the failure through a public interface and verify the same case passes after the fix.
- Use the cheapest layer that can expose that failure. Exercise pure rules directly, cross real boundaries for integration bugs, and reserve browser journeys for critical flows that depend on the assembled app. For cross-tab sign-out, use the existing real Chrome check with loopback services. A mocked storage event alone cannot show that the other tab loses access.
- When a harmless refactor breaks a test, identify the contract before updating expectations. Replace incidental markup, styling, or call order checks with observable outcomes. Before pruning a duplicate, point to the surviving check for each distinct failure or move the missing case there.

## Never synchronize with wall-clock sleeps
- **JS/React (Vitest + RTL)**: Use `vi.useFakeTimers()` + `vi.advanceTimersByTimeAsync(...)` for debounce/polling intervals (`setInterval` / `setTimeout`). Keep RTL's `asyncUtilTimeout` strictly below Vitest's `testTimeout` so failures emit DOM diagnostics instead of generic 5000ms timeouts.
- **Python (pytest)**: Use `threading.Event` / `threading.Barrier`, controllable clocks, or temp release-file gates — never `time.sleep(...)` to hope another thread/subprocess reached a state. For Postgres lock tests via `psql`, print a readiness marker (`\echo LOCKED`) and read it from stdout before launching the competing query.
- **Go**: Use channel barriers (`sync.Once` + `chan struct{}`) instead of `time.Sleep(...)` to assert concurrent execution or background loop state.
- **Servers / ports**: Bind port `0` directly (`server.listen(0, '127.0.0.1')`) rather than reserving a port, closing it, and re-binding (TOCTOU race).

## Keep tests focused and fast
- Do not render a full app multiple times inside a single `it()` block — split distinct scenarios into separate `it()` tests so each stays well under the per-test timeout.
- Keep async assertions wrapped in `findBy*` or `waitFor(...)` rather than asserting synchronously on effect cleanups or background fetches.

## Avoid misleading assertions
- Avoid brittle source-file regex tests (`readFileSync('...jsx')`) or raw SQL substring greps when real render or Postgres integration tests already cover the behavior.
- Avoid exact `mock_calls == [...]` list equality that breaks on harmless read/status calls; assert the specific side-effect calls or observable outcomes.
- Never commit zero-production-code tests (hardcoded arithmetic, constructor-default echoes, or stub-only tests that duplicate real integration coverage).

## Cover gaps that examples miss

- For a rule over many inputs, generate cases with the project's property or fuzz tools. For example, vary when a tab goes into the background and check that showing it after sign-out clears the previous account. Save the smallest failing input or replay seed as a regression.
- For high-impact races, write down the forbidden state and the actions that could reach it. Consider bounded model checking when event orderings are too numerous to enumerate by hand. Record the bounds and assumptions, then replay any counterexample against the implementation.
- For a changed critical journey, try the built app with isolated test data, including a failure or recovery path. Report what you observed, which dependencies were simulated, and what remains unverified. Include a sanitized screenshot or trace when it clarifies the result.

## Keep repeat checks fast and verify CI discovery

- Run the affected cases while iterating, then widen to consumers of changed shared code. When optimizing, compare cold and repeat timings on the same workload. Try supported lint caching before changing tools. Measure CI worker counts against memory use and elapsed time, preserving rule coverage and test discovery.
- Confirm new test files are actually picked up by `.github/workflows/ci.yml` and `scripts/ci-selection.py`, and run the affected tests locally before pushing.
