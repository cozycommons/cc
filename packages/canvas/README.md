# `@cozy/canvas`

A minimal code-derived screen canvas for viewing and interacting with all your app's screens, states, and user flows on one Figma-style pan/zoom canvas—rendered with your real frontend code.

## Core Primitives

1. **`defineFixture(id, { auth, handlers, storage, now })`** & **`extendFixture(base, id, overrides)`**
   Named API + auth presets using MSW-shaped `http.get/post/put/delete` handlers. Isolated per iframe with zero cross-talk. Set `now` (ISO timestamp or epoch ms) to pin `Date.now()` / `new Date()` so live timers and relative timestamps never drift.

2. **`defineScreen(id, { title, route, states, heightMode, status, spec })`**
   Declares a screen and its notable states. Multiple states can share the same `route` and differ by `fixture`, `query`, or a `play(doc)` interaction step (e.g. opening a modal/drawer). Set `heightMode: 'viewport'` for fixed-viewport (`100dvh`) app shells, or `status: 'planned'` to render a spec placeholder before the screen is built.

3. **`defineFlow(id, { title, description, steps })`**
   Curates an intended user story (X-axis = progression, Y-axis = branches/alternate states) without auto-crawling nav chrome.

4. **`defineProject(id, { title, flows })`**
   Groups flows under a project shown in `<CanvasHost />`.

## Controls
- **Click directly** inside any artboard to interact with the live app.
- **Pan:** Two-finger scroll anywhere, hold **`Space` + drag**, **`H`** (Hand tool), drag background, or drag an artboard header.
- **Zoom:** Pinch / `Cmd`+scroll, `Shift+1` (Fit), `Shift+0` (100%).
- **Reset:** Click `↺` on any artboard header (or `↺ Reset navigated` in the toolbar) if you clicked out to another route.
- **Notes:** Press **`C`** and click any element on a screen to anchor a local note to that DOM element.
