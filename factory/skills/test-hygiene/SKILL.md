---
name: test-hygiene
description: Write deterministic, high-signal, non-redundant tests and avoid flaky timing waits, tautological assertions, and CI runner blind spots when adding or modifying tests.
---

# Test Hygiene

Apply these rules whenever adding, editing, or reviewing tests in `cozycommons/cc`:

## 1. Never synchronize with wall-clock sleeps
- **JS/React (Vitest + RTL)**: Use `vi.useFakeTimers()` + `vi.advanceTimersByTimeAsync(...)` for debounce/polling intervals (`setInterval` / `setTimeout`). Keep RTL's `asyncUtilTimeout` strictly below Vitest's `testTimeout` so failures emit DOM diagnostics instead of generic 5000ms timeouts.
- **Python (pytest)**: Use `threading.Event` / `threading.Barrier`, controllable clocks, or temp release-file gates — never `time.sleep(...)` to hope another thread/subprocess reached a state. For Postgres lock tests via `psql`, print a readiness marker (`\echo LOCKED`) and read it from stdout before launching the competing query.
- **Go**: Use channel barriers (`sync.Once` + `chan struct{}`) instead of `time.Sleep(...)` to assert concurrent execution or background loop state.
- **Servers / ports**: Bind port `0` directly (`server.listen(0, '127.0.0.1')`) rather than reserving a port, closing it, and re-binding (TOCTOU race).

## 2. Keep tests focused and fast
- Do not render a full app multiple times inside a single `it()` block — split distinct scenarios into separate `it()` tests so each stays well under the per-test timeout.
- Keep async assertions wrapped in `findBy*` or `waitFor(...)` rather than asserting synchronously on effect cleanups or background fetches.

## 3. Test behavior, not trivia or mocks
- Avoid brittle source-file regex tests (`readFileSync('...jsx')`) or raw SQL substring greps when real render or Postgres integration tests already cover the behavior.
- Avoid exact `mock_calls == [...]` list equality that breaks on harmless read/status calls; assert the specific side-effect calls or observable outcomes.
- Never commit zero-production-code tests (hardcoded arithmetic, constructor-default echoes, or stub-only tests that duplicate real integration coverage).

## 4. Verify CI discovery
- Confirm new test files are actually picked up by `.github/workflows/ci.yml` and `scripts/ci-selection.py`, and run the affected tests locally before pushing.
