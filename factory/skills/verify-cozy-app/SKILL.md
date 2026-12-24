---
name: verify-cozy-app
description: Drive a Cozy App in an isolated local Worker with WebMCP, screenshots, and runner-only Durable Object SQL. Use for UI and UX changes, end-to-end user stories, WebMCP audits, and debugging app flows.
---

# Verify a Cozy App

Run from the repository root with Node 24+, the app's local npm dependencies, and Playwright with Chrome or Chromium. The harness resolves Playwright in the app, the repo root, then Workout. Set `CHROME_EXECUTABLE` to override browser selection.

```bash
node scripts/verify-cozy-app.mjs workout
node scripts/verify-cozy-app.mjs workout --state seeded
node scripts/verify-cozy-app.mjs workout --state seeded --browser webkit
node scripts/verify-cozy-app.mjs workout --role contributor --viewport 390x844
node scripts/verify-cozy-app.mjs workout --state seeded --interactive
```

Unregistered SDK starters can run locally as private apps with synthetic members. Empty is the default. Private apps default to a synthetic member and public apps default to anonymous access. Use `--role member|owner|contributor|public` to exercise permissions. Use `--skip-build` only when the built assets already match the edits. Evidence defaults to `.cozy-verification/<UTC timestamp>/<slug>/`; `--out <dir>` overrides it.

## Review and repeat

1. Exercise the user story with the relevant state and role. Check the visible result and the canonical app state after mutations.
2. Compare the WebMCP snapshot and query results with the visible controls. Flag raw controls absent from the UI SDK snapshot. If the harness reports `webmcpRegistered: false`, check whether that app is expected to register tools.
3. For each changed `data-agent-confirm` flow, refuse first and verify state stays unchanged. Then accept and verify the intended change. Match the actual dialog text.
4. Check diagnostics for console errors, uncaught exceptions, failed requests, HTTP errors, unexpected dialogs, horizontal overflow, and overlay geometry issues (`overlays` / `overlayIssues`, such as stretched dialog buttons or viewport-overflowing modals). **Capture every modal, alert dialog, sheet, and menu state you touch—not just top-level tabs—open the saved PNGs with an image-reading tool**, and inspect real mobile and desktop layouts, relevant themes, and changed states.
5. For any layout, overlay, modal, CSS positioning, or `@ui-sdk` wrapper change, run mobile verification in **both Chromium and WebKit** (`--browser webkit`, which catches iOS Safari layout bugs that Chromium hides).
6. Fix any issues, rebuild, and re-run from a new isolated session. Save the captures and the behavior assertions that establish the result.

## Interactive commands

Keep stdin open to receive the ready line. Send one JSON object per line. Each response echoes `id` and includes `ok` and either `result` or `error`.

```jsonl
{"id":1,"command":"snapshot"}
{"id":2,"command":"query","args":{"text":"Discard"}}
{"id":3,"command":"act","steps":[{"ref":"Tap again to confirm discard","action":"press"}],"confirm":{"accept":false,"expectMessage":"Discard this workout and its unsaved sets?"}}
{"id":4,"command":"act","steps":[{"ref":"Tap again to confirm discard","action":"press"}],"confirm":{"accept":true,"expectMessage":"Discard this workout and its unsaved sets?"}}
{"id":5,"command":"goto","path":"/"}
{"id":6,"command":"reload"}
{"id":7,"command":"viewport","width":1440,"height":900}
{"id":8,"command":"capture","name":"desktop","fullPage":true,"note":"After confirmation"}
{"id":9,"command":"diagnostics"}
{"id":10,"command":"sql","sql":"SELECT COUNT(*) AS count FROM workout_rows","params":[],"mode":"read"}
{"id":11,"command":"sql","sql":"DELETE FROM workout_rows WHERE table_name = ?","params":["example"],"mode":"write"}
{"id":12,"command":"close"}
```

Use refs from the current snapshot and perform any setup actions before the confirmation command. `capture` also accepts `viewport: { width, height }` and keeps that size for later commands. The session stops on `close`, EOF, a termination signal, or 10 minutes without input.

The interactive ready line and one-shot summary report `sqlMode` as `direct-sql` when the Worker accepts the SQL probe, `sqlite-readonly` when a local Durable Object database exists, or `none` when no database has been created yet. Visit the app or make a domain API request to initialize its Durable Object. If several databases exist, pass `database` with a unique substring of the relative path shown in the error.

## App hooks

Add `projects/<slug>/scripts/verify.mjs` when generic mobile and desktop captures are insufficient.

- Export `async function seed({ request, sql, today, userId, role })` for `--state seeded`. Seed synthetic records through the app's relative API paths or its direct SQL endpoint. `request` returns a Fetch `Response` and accepts `{ method, headers, body }`, including plain JSON objects. Assert domain API response status.
- Export `async function verify({ driver, request, sql, capture, today, userId, role, state })` to assert user journeys in one-shot mode. Use `driver.page` for Playwright locators, and use `driver.webmcp.waitForTools()`, `tools()`, `snapshot()`, `query(args)`, and `act(steps, { confirm })` for agent flows. Use `driver.goto(path)`, `reload()`, `setViewport(width, height)`, and `diagnostics()` as needed. Throw on a failed assertion or return `{ ok: false }`. Return small JSON-serializable results.
- Call `await sql(query, { params, mode, database })` to inspect persisted state or run direct SQL writes. The defaults are `params: []` and `mode: 'read'`. The optional `database` selector applies to read-only SQLite inspection.
- Call `capture(name, { viewport, fullPage, note })` at each review checkpoint. It saves a PNG and JSON with the viewport, WebMCP snapshot, overflow, and diagnostic counts.

SQL runs only from the runner. It sends `X-Commons-App-Caller: mcp` directly to the loopback Worker, and the browser proxy strips that header from incoming requests. Writes go through `/api/<slug>/sql` so Durable Object transactions and cache invalidation stay consistent. Apps without that endpoint support read-only inspection through `node:sqlite`. Use domain APIs to set up or change their state.

Use only loopback, synthetic identities, and disposable data. Browser egress is blocked outside the local test origin and the Worker starts with scrubbed credentials and loopback proxy variables, but apps with custom server-side outbound fetches still depend on host or sandbox network isolation. Keep production credentials and endpoints out of hooks, and never commit `.cozy-verification/` or screenshots containing private data.
