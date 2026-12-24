# Cozy Commons Arcade — Direct-Launch Pattern

Every `web_bundle` game in Cozy Commons Arcade (starting with **Halo: Combat Evolved** and **Star Wars: Battlefront (`openbf`)**, and all future ports such as TimeSplitters 2, MW2, CoD BO) MUST follow this pattern so players get **1-click direct entry into live gameplay** with a bespoke nostalgic loading screen — eliminating double launchers and bypassing legacy console menus wherever the engine supports direct boot.

---

## 1. Two-Layer Split (Single Configurator Rule)

| Layer | Origin / Path | Owns |
| --- | --- | --- |
| **Game Lobby & Configurator** | `https://cozycommons.dev/arcade/{game}` (`/:code?`) | Bespoke per-game theme, Solo & Multiplayer match config (map, mode, bots, difficulty, rules), active rooms, invites, `?play=1` Quick Play routing, and a secondary `"Manage Maps / Classic Launcher"` escape hatch. |
| **Player Overlay & Engine** | `https://play.cozycommons.dev/arcade/w/{ticket}/` | Zero-flash pre-paint direct-launch loading splash (`?play=1&...`), Cozy Fridge on-demand chunk thawing + OPFS caching, WASM/WebGPU/WebGL boot directly into the configured match, in-game pause/HUD/pointer-lock handoff, and `#launcher` fallback on error or when opened without `?play=1`. |

Add every direct-launch game to `MATCH_PATHS` in `projects/commons/web/src/arcade/games.js`:

```js
export const MATCH_PATHS = {
  'halo-ce': '/arcade/halo?play=1',
  openbf: '/arcade/openbf?play=1',
};
```

Clicking the game's card on `/arcade` routes to `/arcade/{game}?play=1`, which either joins a live room or immediately mints a player session and redirects to `play.cozycommons.dev/arcade/w/{ticket}/?play=1&...`.

---

## 2. Zero-Flash Pre-Paint Splash Contract (`index.html` + CSS)

When `play=1` is present in `location.search`, `#launcher` MUST NOT paint even for a single frame.

1. Load a small synchronous `direct.js` in `<head>` right after the stylesheet link. Do not write it inline: bundles are served with `script-src 'self'`, so an inline script never runs on the live site.
   ```html
   <script src="direct.js"></script>
   ```
   ```js
   if (/[?&]play=1\b/.test(location.search)) document.documentElement.classList.add('<prefix>-direct');
   ```
2. Hide `#launcher` and show `#<prefix>-direct-splash` purely via CSS rules keyed on `html.<prefix>-direct`:
   ```css
   html.<prefix>-direct body { overflow: hidden; background: #030712; }
   html.<prefix>-direct #launcher { display: none; }
   .<prefix>-direct-splash { display: none; position: fixed; inset: 0; z-index: 35; }
   html.<prefix>-direct .<prefix>-direct-splash { display: grid; }
   ```
3. Avoid blocking main-thread canvas generation (e.g., procedural pixel sky buffers) while `directMode` is active; defer heavy launcher art until/unless the user exits to `#launcher`.

---

## 3. Nostalgic Per-Game Loading Splash Requirements

Keep the loading screen **bespoke per game** (Halo CE: glowing orbital Halo ring & UNSC telemetry; Battlefront: deep-space starfield, orbital planet, scanning reticles & amber deployment briefing). Every splash MUST include:

- **Immediate briefing** parsed from URL query params before any network call finishes (Target Map / Mission title, Mode / Era / Difficulty / Bots subtitle).
- **Single unified progress bar + live status line** fed by every boot stage:
  1. Browser capability / WebGPU / OPFS preflight
  2. Cloud profile sync
  3. Cozy Fridge catalog & on-demand chunk thawing (`Thawing from Cozy Fridge…`, byte progress)
  4. WASM compile & engine scene build (`Building the battlefield…`)
- **Two escape hatches** visible on the splash:
  - `Open Launcher` button → calls `exitDirectToLauncher()`
  - `← {Game} Lobby` link → returns to `https://cozycommons.dev/arcade/{game}` (or `/{code}`)
- **`prefers-reduced-motion: reduce`** support disabling/slowing orbital animations.

---

## 4. Cozy Fridge / On-Demand Asset Streaming Contract

Never force players to download an entire multi-gigabyte disc pack up front.

1. Fetch `data/maps.json` from the ticket origin (`cache: 'no-store'`).
2. Compare required files for **only the requested map/mission** (core files + target map files) against OPFS.
3. For missing files, stream only the delta into OPFS while updating both the splash progress bar and the launcher progress bar from the same callback:
   - **Cozy Fridge chunked reference (`openbf`):** Call `POST data/maps/warm` in batches of `<= 32` filenames, fetch with bounded concurrency (`<= 3`), retry `503` responses using `Retry-After` (clamped `1.5s..10s`, fail fast on `code === "node_offline"`), and verify streaming SHA-256 before committing each chunk into OPFS.
   - **Single-map pack reference (`halo-ce`):** Stream only `core` + `ui.map` + target `<map>.map` sequentially into OPFS `maps/` and refresh `.complete`.
4. Once cached in OPFS, subsequent launches of that map skip downloading completely (`0 MB` transferred).

---

## 5. Engine Direct-Boot Contract

The overlay passes full match configuration into the engine before initialization so the engine boots straight into gameplay (skipping its legacy title screen and lobby when supported):

- **Halo CE (`OpenCE`):** `direct.js` sets `window.__COZY_DEFER_AUTOPLAY__` for `?play=1` so the engine waits for the overlay, which writes display/bot/input settings to OPFS `config.toml` (without overwriting saved `localStorage` bot prefs when URL overrides are used), streams the target `.map`, injects `HALO_NETWORK_TEST=...` settings via `multiplayerLaunch()` (`local:<map>:<gametype>` for a match in the browser, `join` for a room's server), and calls `app.play()`. The engine tells the page about each match with a `halo-match` event on `window`: `started`, `ended` (map, gametype, seconds, and each player's score, kills, deaths, assists and result), `left`, and `map_missing` when the server moved to a map this browser lacks, which the overlay fetches before it joins again. Note: for `?play=1&mode=campaign&mission=<file>`, the splash streams only that mission + core files, then starts the mission itself through OpenCE's `map` option (`init.txt`, `map_name levels\<id>\<id>`). `mission=all` opens the menus. Use the start page to resume a checkpoint.
- **Battlefront (`openbf`):** Sets `window.openbf.launch` with `{ v: 1, kind: 'instant' | 'campaign' | 'galactic' | 'room', ... }` (plus optional explicit `?name=` -> `playerName`), including `options: { bots, heroes, aiHeroes, dlcHeroes }` for Instant Action and `{ relayUrl, ticket, role, map, mode, era, difficulty, bots, heroes, aiHeroes, dlcHeroes, awards, cheats, players }` for hosted Rooms. Browser rooms always pass `players: 1` so the host starts immediately into live battle and friends join in progress; on `wasm32`, `peer.rebuild` is omitted (`None`) because OS threads cannot spawn in WASM, so desync checks use the guest-fallback path without a host background self-check thread.
- **Phase transition:** Keep the splash visible through `fetching` and `building` (including relay `NetWait` handshake, with a 25s status hint if waiting on a host); remove `html.<prefix>-direct` only when gameplay actually starts (`phase === 'playing'` / `app.isStarted()`), or when an error/end sheet appears.

---

## 6. Cross-Origin Gesture & Pointer-Lock Handoff

Because navigating from `cozycommons.dev` → `play.cozycommons.dev/?play=1` starts boot on page load without a user gesture on the player origin, browsers may withhold Pointer Lock and suspend audio until the first interaction.

- Render the live match immediately behind a lightweight, single-click overlay (`"Click anywhere to deploy & aim"`).
- That single click inside the player origin locks the pointer and supplies the user gesture the engine needs to resume audio cleanly.

---

## 7. Fail-Closed Error Fallback

Any failure during direct launch (WebGPU/WebGL unsupported, private window blocking OPFS, two-tab lock conflict, Cozy Fridge node offline, missing assets, or WASM load failure) MUST call `exitDirectToLauncher(message)`:

1. Remove `html.<prefix>-direct`.
2. Strip `play` from `location.search` via `history.replaceState` (so Reload doesn't loop).
3. Reveal `#launcher` with the human-readable error message and manual folder / `.xiso` drop fallback.

---

## 8. Checklist for Adding a New Direct-Launch Game

- [ ] Add `<game>: '/arcade/<slug>?play=1'` to `MATCH_PATHS` in `games.js`.
- [ ] Add bespoke lobby route `/arcade/<slug>/:code?` handling `?play=1` Quick Play, solo direct-launch, and auto-launching waiting room members when the host starts.
- [ ] Add `<head>` pre-paint `<prefix>-direct` script + bespoke nostalgic `#<prefix>-direct-splash` in `games/<game>/overlay/index.html` and CSS.
- [ ] Wire Cozy Fridge on-demand thawing into `#<prefix>-direct-splash` progress.
- [ ] Pass full match config into the engine so neither solo nor multiplayer host hits legacy menus.
- [ ] Verify `exitDirectToLauncher(err)` cleanly reveals `#launcher` on any error.
- [ ] Verify no commercial game assets are bundled (`sdk/tests` asset-guard tests pass).
