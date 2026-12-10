---
name: verify-cozy-app
description: Drive a Cozy App in an isolated local Worker and inspect WebMCP tools and screenshots. Use for UI and UX changes, end-to-end user stories, WebMCP audits, and debugging app flows.
---

# Verify a Cozy App

Run from the repository root with Node 24+, the app's local npm dependencies, and Playwright with Chrome or Chromium. The harness resolves Playwright in the app, the repo root, then Workout. Set `CHROME_EXECUTABLE` to override browser selection.

```bash
node scripts/verify-cozy-app.mjs workout
node scripts/verify-cozy-app.mjs workout --state seeded
node scripts/verify-cozy-app.mjs workout --role contributor --viewport 390x844
node scripts/verify-cozy-app.mjs workout --state seeded --interactive
```

Empty is the default. Private apps default to a synthetic member and public apps default to anonymous access. Use `--role member|owner|contributor|public` to exercise permissions. Use `--skip-build` only when the built assets already match the edits. Evidence defaults to `.cozy-verification/<UTC timestamp>/<slug>/`; `--out <dir>` overrides it.

## Review and repeat

1. Exercise the user story with the relevant state and role. Check the visible result and the canonical app state after mutations.
2. Compare the WebMCP snapshot and query results with the visible controls. Flag raw controls absent from the UI SDK snapshot. If the harness reports `webmcpRegistered: false`, check whether that app is expected to register tools.
3. For each changed `data-agent-confirm` flow, refuse first and verify state stays unchanged. Then accept and verify the intended change. Match the actual dialog text.
4. Check diagnostics for console errors, uncaught exceptions, failed requests, HTTP errors, unexpected dialogs, and horizontal overflow. **Open the saved PNGs with an image-reading tool** and inspect real mobile and desktop layouts, relevant themes, and changed states.
5. Fix any issues, rebuild, and re-run from a new isolated session. Save the captures and the behavior assertions that establish the result.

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
{"id":10,"command":"close"}
```

Use refs from the current snapshot and perform any setup actions before the confirmation command. `capture` also accepts `viewport: { width, height }` and keeps that size for later commands. The session stops on `close`, EOF, a termination signal, or 10 minutes without input.

## App hooks

Add `projects/<slug>/scripts/verify.mjs` when generic mobile and desktop captures are insufficient.

- Export `async function seed({ request, today, userId, role })` for `--state seeded`. Seed synthetic records through the app's relative API paths and assert response status. `request` returns a Fetch `Response` and accepts `{ method, headers, body }`, including plain JSON objects.
- Export `async function verify({ driver, request, capture, today, userId, role, state })` to assert user journeys in one-shot mode. Use `driver.page` for Playwright locators, and use `driver.webmcp.waitForTools()`, `tools()`, `snapshot()`, `query(args)`, and `act(steps, { confirm })` for agent flows. Use `driver.goto(path)`, `reload()`, `setViewport(width, height)`, and `diagnostics()` as needed. Throw on a failed assertion or return `{ ok: false }`. Return small JSON-serializable results.
- Call `capture(name, { viewport, fullPage, note })` at each review checkpoint. It saves a PNG and JSON with the viewport, WebMCP snapshot, overflow, and diagnostic counts.

Use only loopback, synthetic identities, and disposable data. Browser egress is blocked outside the local test origin and the Worker starts with scrubbed credentials and loopback proxy variables, but apps with custom server-side outbound fetches still depend on host or sandbox network isolation. Keep production credentials and endpoints out of hooks, and never commit `.cozy-verification/` or screenshots containing private data.
