# Cozy Arcade

Arcade at `/arcade` is a Commons page around imported browser games. The
installed package lists Sprint, Marathon and Battle (against the movie's
built-in AI); the page picks one. The page, settings APIs, session ownership and
run history belong to Commons. The original movies remain the gameplay runtime.

The portal features Sprint when it is installed and groups the published
catalog into Solo, Versus CPU and Practice. A link like `/arcade?game=sprint`
opens that mode's page without starting a run. Mode links and browser Back
leave the player. The Player Card's Sprint time is the fastest completed
40-line finish in the returned run history, not an all-time standing.

## Pages

Every game is reached from its card on `/arcade`. Nothing on
an Arcade page opens raw Cozy Fridge files; Fridge content reaches a game only
through that game's own lobby (OpenBF maps, MWR saves).

| Route | Purpose | Guest | Signed in | Launch path |
| --- | --- | --- | --- | --- |
| `/arcade` | Home: every game in shelves (`?show=<shelf>` picks one) | Classic Flash and Tetris play as guest | Adds a profile card, Continue playing, open rooms, hosted worlds, recipes | Card → the game or its page |
| `/arcade?game=<id>` | One game's detail page | Play as guest | Play, saved runs | In-page player |
| `/arcade?game=<series>` | Choose a game in a `SERIES` (`boxhead`, `bejeweled`) | Same | Same | Card → the game |
| `/arcade/lobbies` | Redirects to `/arcade?show=friends` | | | |
| `/arcade/launcher` | Cozy Launcher setup and shared FPS controls | Readable | Readable | Native launcher on the player's PC |
| `/arcade/profile` | Arcade passport: calling card, career HUD, medals, bespoke per-game dossiers, handhelds, worlds, and filterable recent matches | Sign-in prompt | Your own profile + player switcher (`PUT /arcade/profile/card`) | |
| `/arcade/profile/:handle` | Another Cozy Commons member's arcade passport with head-to-head comparison | Sign-in prompt | Read-only view of that member (`GET /arcade/players/:handle`) | |
| `/arcade/saves` | Emulator saves from the player's own phone and browser: history, restore, download, device passwords | Sign-in prompt | Your own saves | Play opens the `handheld` web bundle; Manic EMU, through its RomM setting |
| `/arcade/kids` | Games in the `Kids` catalog group | Kids catalog | Kids profile settings | In-page player |
| `/arcade/halo/:code?` | Halo: Combat Evolved (OpenCE) | Sign-in prompt | One-click Play, party, split screen, campaign missions; `?play=1` starts a match | Web bundle; the player's own media in OPFS |
| `/arcade/openbf/:code?` | Star Wars: Battlefront (OpenBF) | Sign-in prompt | One-click Play, Galactic Conquest, story missions, party, Fridge maps; `?play=1` goes on with the last kind of battle | Web bundle |
| `/arcade?game=mw2` | Modern Warfare 3 (iw4L); Modern Warfare 2 maps with the player's own files | Sign-in prompt | Quick match against bots | Web bundle; the player's own game folder or Cozy Fridge |
| `/arcade/mw3/:code?` | Modern Warfare 3 (not on the home page; old links still open) | Sign-in prompt | One-click Play, party, level and weapon choice | The same web bundle, with a room seat |
| `/arcade/mw2/:code?` | Modern Warfare 2 (Xbox 360 TU6) | Sign-in prompt | One-click Play, 16 classic maps, Bot Warfare AI, up to 4-player couch split-screen, and System Link rooms | WebGPU shell (`/arcade/mw2/web/`); the player's own Xbox 360 TU6 Cozy Fridge libraries |
| `/arcade/bo1/:code?` | Black Ops (2010) | Sign-in prompt | One-click Play, party, rank, class editing; launches the Xbox 360 recompilation | WebGPU shell on the player origin; the player's own Cozy Fridge libraries |
| `/arcade/h1/:code?` | MWR rooms | Sign-in prompt | Rooms, Fridge `h1-saves` status | Cozy Launcher with the Steam game |
| `/arcade/minecraft` | Beta 1.7.3 Friends Server | Sign-in prompt | Link account, wake server | Minecraft client |
| `/arcade/s/:code` | Secret web-bundle share link | Plays | Plays, profile sync | Player origin |

### Home page

`arcade/games.js` is the one list of games. `homeShelves()` groups them by what
it takes to start one: Play now, With friends, Always-on worlds, Needs your PC
and Kids. Add a game there and it appears on the home page, in search and in
Continue playing.

- A card starts a game only when nothing is left to choose. A catalog game
  starts from its card and leaves the player on its `?game=<id>` page. Tetris
  opens on its own mode menu.
- Games in a `SERIES` (Boxhead, Bejeweled) share a card, which opens
  `?game=<series>` to pick one. Black Ops, Modern Warfare 2, Halo and Battlefront
  open their lobby, where one Play button uses the last settings. Continue playing
  goes straight back into the last Halo or Battlefront match.
- The profile card shows up to two levels and the best Sprint time, and links to
  `/arcade/profile`. Guests see a sign-in prompt there.
- Continue playing comes from `arcade.recent` in this browser
  (`arcade/recentGames.js`). Call `rememberGame(id)` where a game launches. Black
  Ops and Modern Warfare 2 add the level from the account's save.
- Open rooms are read every 20 seconds from the four room lists while the page is
  visible.

### Checking every page

`e2e/arcade-pages.mjs` opens the built site in Chrome, signed out and signed in,
at desktop and phone size. It clicks each link and card, then every tab and
button on each page, plus the ones those reveal. Phone size presses a button
once per route. It fails on a crash, an error message, a failed request, a link
that lands elsewhere, sideways scrolling, text that is hard to read, a covered
button, or a card that starts a game it does not name. CI runs it when arcade
code changes, with a separate job for each kind of visitor. A run stops after 10
minutes and says how many clicks were left. It does not press Fullscreen, change
dropdowns or type.

```sh
# From projects/commons/web, after a build with the three VITE_ values CI uses.
npm run test:arcade-pages                                  # a few minutes
npm run test:arcade-pages -- --visitor phone-signed-in      # one kind of visitor, as in one CI job
npm run test:arcade-pages -- --shots /tmp/arcade           # keeps a picture of each page
npm run test:arcade-pages -- --live https://cozycommons.dev  # signed out, links only
```

It never runs a real game or uses a real account: `e2e/arcade-pages-api.mjs`
answers with made-up data. New links and pages are found by themselves. When a
page calls a new endpoint, add a reply there; the run names the missing one.

### Checking open tabs

Signing in, switching account or signing out in one tab changes every other open
tab without a reload. Three checks cover this, and CI runs them on every web
change:

- `src/auth/authSyncCoverage.test.js` fails when a new file listens to
  `onAuthStateChange` itself. Use `followSession` or a session hook, or list the
  file there with a reason.
- `testAccountSwitch()` runs a page with the real Supabase client and switches
  account while answers are still on their way. For a page that shows account
  data, add it to `src/auth/accountSwitch.test.jsx`.
- `e2e/cross-tab-auth.mjs` uses real Chrome windows that share one profile. It
  checks sign-in, account switch, a hidden tab that missed a sign-out, and that
  two tabs waking with an expired session refresh it once.

```sh
# From projects/commons/web. Builds dist/ automatically if needed (~10 s once built; pass --build after edits).
npm run test:cross-tab-auth -- --build
```

### Signing in

Every arcade page uses the same parts from `arcade/ArcadeSignIn.jsx`:

- `ArcadeAccount` sits at the right of every header. It names the signed-in
  account and offers Your account, Your arcade profile, Switch account and Sign out.
- `SignInGate` is the one sign-in card. Lobbies show it in place of their rooms;
  Cozy Launcher shows it above its games.
- `SignInLink` opens Google directly and returns to the same page and query.

Lobbies read their session through `useArcadeSession`, which treats a Dice
guest's anonymous session as signed out. Google sign-in everywhere on Commons
goes through `auth/googleSignIn.js`, which always asks which account to use.

## Optional laptop watchdog

Run `python3 scripts/arcade-watch.py --dry-run --json` to sample API readiness,
ingest health, pager delivery, the Kids shelf and one rotating Kids launch.
The shelf check follows the page to its Vite entry script, local scripts, module
preloads, styles and KidsArcade bundle. It can detect mismatched files before
sign-in. Dry runs create a synthetic session but never notify or change state.
The launch check also asks for `cozy-toy.mjs` beside `cozy-load.js`, which only a child who waits would. HTTP timings include the
document, same-origin scripts and styles, and cover. They cannot detect Safari-only
failures, JavaScript errors or blank frames.

`drift` compares the commit in the site's `cozy-build` tag with `git_sha` of the API's `/health`. A merge that changes only
one of the two rightly leaves the other behind, so when they differ it asks GitHub which files changed in between. It fails only
if one of them is on that service's Coolify watch paths, the merge is over 30 minutes old and the API has run for longer than that.
The paths are in `WATCHED`, the same as in [deployment](deployment.md). If GitHub does not answer, the check passes with
`"compared": false`.

`node scripts/arcade-browser-canary.mjs --dry-run` opens the real Kids page in a cold browser: the shelf signed out and
signed in, one game, Pokémon with its meadow, and then a pretended failure, which must show **Try again** and a QR code that reads
back as the photo code. `--engine webkit` or `both` does it in the engine of iPads, and needs Playwright. Without it
WebKit shows as `not covered`. The runs send nothing to Perf or the load reports.

Keep these files in `~/.config/cozy-commons/` with mode 0600. Put just the private
ntfy.sh topic name in `arcade-watch.topic`. The optional `perf.key` holds the
ingest read key and [tester.key](test-accounts.md) enables synthetic sign-in.
Absent keys show as `not covered`. Keep `cozy-tester.py` beside the watchdog.

`--print-launchd` emits a five-minute LaunchAgent plist using the current script
and interpreter paths. Offline samples and sleep gaps break confirmation.
An unsent page that failed delivery or is overdue alerts on the first sample
for each new page or increased count. The watchdog remembers the batch only
after ntfy accepts it. Other checks require two consecutive failures, with hourly
reminders and one recovery. A failing game is retried before rotation resumes.
Only the latest state is kept in `~/.local/state/cozy-commons/arcade-watch.json`.
A sleeping laptop cannot monitor Arcade or replace the server pager.

## Catalog and package versions

A package's `manifest.json` (version 3) lists its games under `games`, each with
a `title`, an `entry` movie, the `frame_rates` it supports and its page
`callbacks`; all games share one content-addressed `assets` table and one
vendored player. A version 2 manifest (one top-level `entry`) still loads, as
Sprint alone. `GET /arcade/package` returns the active version's digest and its
games.

A manifest may also map game ids to image assets under `covers`, for games the
package does not hold (Black Ops and Modern Warfare Remastered). The catalog and
`GET /arcade/package` return those URLs, plus the thumbs of web bundles a guest
is not shown, as `covers`. A game without one gets a drawing from `ModeArt.jsx`.
Official art belongs in the private package, never in this repository.

Every published archive is an immutable version named by its SHA-256 digest
(`arcade_package_versions`, migration 0097). Publishing validates the whole
archive, stores it in the private bucket under its digest, records the version,
then activates it. A failure before activation leaves the previous version
playing; publishing the same bytes again records nothing new and only
reactivates them.

`POST /arcade/sessions` takes `{"game": id}` (default `sprint`) and pins the
session to that game and the active version. The launch names
`root: /arcade/v/{digest}`; the frame loads the player runtime, every asset and
the game API from under that root, so a game already running keeps its version
when another is activated, and a URL naming one digest never serves another
version's bytes. A game call on another version's root is refused (409). The
unversioned `/arcade/player`, `/arcade/assets` and `/arcade/compat/api` routes
remain for frames launched before versioning and serve the active version.
Superseded versions stay in Storage; the server keeps the three most recently
used unpacked and fetches older ones again on demand, and loads the active one
in a startup thread. Files under a version root are immutable, so they are sent
with `Cache-Control: private, max-age=21600, immutable`; a later launch of the
same version downloads nothing but its game API calls. The vendored runtime's
`.wasm` and `.js` are gzipped once when a version loads and sent compressed to
browsers that accept it. The unversioned routes stay uncached. Access grants
for versioned URLs are bead arcade-1nv.20. Measurements, the data model and the
remaining bottlenecks are in `docs/cozy-arcade-data-model.md`.

Runs record their game. `GET /arcade/runs?game=` and
`GET /arcade/controls?game=` are per game, and history reads a generated
`has_record` column instead of the replay XML. Each game's start reply carries
the player's standing from `arcade_standings` (migration 0098), which
`arcade_save_run` updates in the same transaction as a run's first record:
Sprint's best 40-line time, Marathon's best score and level, and Battle's rank
and stars from the latest Battle record (Battle promotes and demotes itself and
reports the result). Runs keep their history when their session is deleted.

## Runtime boundary

- Shared React frontend, shared FastAPI backend. No separate service.
- `projects/commons/backend/arcade/wire.py` translates the private movie protocol. Original wire
  field names stay in this adapter and the private replay record. JSON run
  summaries use neutral keys such as `elapsed_ms`, `lines`, `pieces`, `score`,
  `level`, `won`, `kos` and `rank`. A session answers only its own game's start
  and record calls. Numbers the movie cannot produce are left out of the summary,
  so they never reach a standing. Scores still come from the browser, so this is
  not cheat protection.
- The installed Ruffle runtime rewrites package origin URLs to local asset and
  API routes. The serving code has no upstream downloader or hostname override.
- The original website HTML, scripts, navigation, advertising and guest header
  are not loaded. Embedded movie artwork and text have not been rewritten.
- A separate player frame permits WebAssembly and same-origin assets. It cannot
  navigate to external pages. Commons credential-page policy is unchanged.
  The general page policy permits only the exact `/arcade/frame` path on the API
  and, when configured, on the player origin below.
- Missing runtime configuration returns 503. Importing the backend does not
  create a database or require game assets.

## Controls

Profiles store bindings per game id in `settings.controls` (Sprint, Marathon
and Battle share the same seven actions):
`{"sprint": {"keys": {action: code}, "pad": {action: button}}}`. Keys are DOM
`code` values; buttons are indexes in the standard gamepad layout. A game with
no saved binding uses J/L move and K soft drop plus a d-pad/face-button pad map.
Profiles saved with the older Sprint-only `keys` field are read as Sprint's
binding. Until games carry action metadata, Sprint's action names live in
`projects/commons/backend/arcade/controls.py`, and the game's own keys come from its in-movie
custom controls.

`GET /arcade/controls` returns the actions, the game's own keys and the
effective binding for the settings table (click-to-bind, presets Arrows, HHKB
and WASD). A launch carries `input`, the binding resolved against the game's own
keys. The player frame swallows a bound key in a capture listener and dispatches
a synthetic key for the action's game key to Ruffle's focused element inside its
shadow root, with `key`, `code`, `keyCode` and `which` set. It polls the Gamepad
API each animation frame the same way; the left stick doubles as the d-pad. A
bound key that is already one of the game's own keys is skipped, so the game's
keys always work. Game handling such as Sprint DAS/ARR stays in the adapter.


## Lobby and touch play

Arcade is on the Commons project shelf. The lobby presents the installed modes
and their recent runs. During play the board stays in front and the settings
drawer holds the keyboard map, presets, handling and package tools.

A device with a coarse primary pointer starts with touch controls visible.
The seven buttons use pointer capture so simultaneous hands can steer and
rotate, and a lost pointer releases its key. The isolated frame accepts only
action names in the launch from its own authorized parent, never raw keys.
A hold sends one down/up pair; the movie itself owns DAS and ARR. A quick
tap stays down for at least 50 ms so the movie has time to sample it. Cancel
and page-hide still release immediately. The pad does no polling or per-frame
React work. The optional physical gamepad is polled only while connected. The current movies have no
native 180° action.

The pad sits below the board in portrait and alongside it in landscape.
Where element fullscreen is unavailable, iPhone players can open the Safari
Share menu and add Arcade to the Home Screen to launch it in standalone mode.

## Guest play

Signed-out visitors can choose Play as guest for Sprint, Marathon or Battle
against the built-in opponent when the mode is in the active trusted package.
Guest launches use the same keyboard, gamepad and touch controls as signed-in
play. Sign in to keep run history, standings and custom settings.

`GET /arcade/guest/catalog` and `POST /arcade/guest/sessions` do not need a
Commons account. Guest launch capabilities expire after six hours or an API
restart and are scoped to the launch's mode and package version. The movie
compatibility API acknowledges guest runs without storing them. Guest
capabilities are not Commons bearer tokens or signed-in Arcade sessions and do
not open rooms or authorize profile, history or package management requests.

A guest launch hands the movie its capability as issued, `g.` followed by a
signed token, rather than the encrypted form signed-in launches carry. The
movie treats a session id starting with `g.` as a guest and sends no settings
saves or run records. A signed-in token is URL-safe base64 and never contains
a dot, in either form. `tests/test_arcade.py` pins both.

## Guided Practice

Practice is a separate, unranked mode, using the Sprint board. It is available
to guests and signed-in players, but creates no profile, run, or standing.

The coach is the [Tetris engine](../projects/tetris-engine/README.md), compiled to
WebAssembly and run in `coach/practice-worker.js`. It judges each piece after it
locks. The movie reports only spawns, so `coach-rules.js` works out the lock from
two boards in a row. A T resting in a T slot counts as spun.

- **Hints:** one line, only for a mistake or worse, and at most one in any ten
  locks. **Why?** explains the last piece at any time.
- **Rank:** D–C, B–A, S or SS–U, remembered on this browser. The engine leaves out
  what a rank has not met yet, so D–C never reads about T-Spins.
- **Ghosts:** the next two placements. They go away after three good placements in
  a row and return after a miss. Drills fade them step by step; the movie only gets
  them on or off. **Test mode** hides them.
- **Review:** at the end of a game the deep search judges the five costliest moves
  again. The review counts blunders, mistakes and inaccuracies, opens at the first
  mistake and steps through every judged piece. `[` and `]` jump between mistakes and
  `←` and `→` between pieces once the game is over. A costly move shows what the
  engine's replay measured.
- **Drills:** short positions for each rank in `coach/drills.js`, played on the
  Practice page without the movie. The engine moves the pieces (`play_json`), and
  the page sends all inputs since the spawn each time, so a replaced request loses
  none.
- **Drill rules:** Friends, or TETRA LEAGUE Season 2 with drills for the 180° turn
  (`A` or its button), holding back garbage, the B2B Surge, All-Mini+ and
  cancelling in the opener. Changing the rules starts over. Sprint Practice always
  plays Friends: the movie has no League rules. League drills have no gravity,
  clock or opponent, and their garbage and its holes are fixed.

A newer request replaces a waiting one of the same kind, and an answer about a piece
that has locked is dropped. No work runs per frame and the coach never sends
gameplay inputs. If the coach's worker crashes, the panel keeps the last finished
review, and **Why?**, **Review**, a new game or the next drill starts another worker.

Battle Practice is a separate unranked match using Classic solid garbage.
The Sprinter builds a four-line well, the Architect looks for T-spins, and
the Scrapper values chains and countering. Each runs from fresh movie spawn
snapshots, so it reacts to the actual result of a missed or mistimed placement.
The Practice-only bridge drives the opponent, never the human's inputs. If it
can't plan a piece in time, the built-in CPU takes that piece.

Only the verified movies and Ruffle build advertise their Practice modes. The
versioned `ruffle-practice-v1.js` player is derived from the archived Ruffle
by replacing the one verified ExternalInterface glue function. It invokes
only the Practice hooks for that mode. A shell package whose `player/ruffle.js`
is that same verified build also gets it: its launch says `bridge: true`, and
the frame answers only `blocksShellMode(mode)`, the shell's report of the
catalog mode it entered, by posting `arcade-shell-mode` so the page's mode tabs follow the game. Other scored modes, the stock
player and the player frame CSP stay unchanged. To support another build, verify the
event, overlay or opponent input loop for each Practice mode before updating the recognized hashes.

### Browser regression check

Run this after changes to the Practice frame, Ruffle bridge, or coach rendering.
It builds the production frontend, starts the real guest routes on loopback
without a database, and opens Sprint Practice with stock Ruffle registered
first, the way a browser extension can take precedence. It checks both numbered
suggestions and the actual board pixels before and after drawing them. A movie
that plays but never receives hints fails the check.

```sh
# From the repository root. Use your existing backend venv and frontend npm ci.
ARCADE_PACKAGE_PATH=/path/to/unpacked-package \
ARCADE_QA_MODULES=/path/to/playwright-project/package.json \
node projects/commons/web/e2e/arcade-practice.mjs
```

The Playwright project needs Chromium installed. Optionally set
`ARCADE_QA_CHROMIUM` to an existing Chromium executable or `ARCADE_QA_PYTHON`
to a different backend Python environment. The run uses software rendering,
blocks non-loopback requests, and cleans up its build and server. The private
game package is required locally and never checked in or used by public CI.
The ordinary frontend tests still cover selection of the pinned runtime
without needing a private package.

To exercise the hosted coach after a simulated shell activation, set
`ARCADE_PACKAGE_PATH` to the unpacked shell package and
`ARCADE_QA_STANDALONE_ARCHIVE` to the pinned standalone archive. The same
runner requires both Practice cards and checks the hosted board pixels.

## The Blocks shell

A trusted package can opt into the persistent Blocks player with a shell
descriptor in its private manifest. The descriptor's entry must be a separate
SWF, and its product mapping binds the three packed ranked modes to their
stable Commons IDs. A package without the descriptor still uses the
single-mode launcher. The package remains pinned to the launch.

Sprint, Marathon and Battle cards open their corresponding mode inside
the shell. **Practice in Blocks** opens its unranked drill picker. The
player doesn't replace the frame or show a Commons finish card when a
round ends. Retry, Change mode, the physical keys and frame-rate selection
belong to the game. The existing Commons pad and gamepad relay still send
inputs, without applying an extra physical-key map. The shell's fallback
buttons can be collapsed and restored below the board, including fullscreen.
The game surface handles native gestures without taking over page scrolling
outside the frame. Gestures remain opt-in in the game's Touch settings.
Each acknowledged record refreshes the Commons history at most once.
Change DAS and ARR in the game's pause-menu Settings. The Commons drawer
keeps the handling selects for the older single-mode player only. The
compatibility adapter preserves the shell's optional millisecond
`SavedAt` through legacy saves so the game can compare its
account and browser settings.

Native Practice sends no ranked result. The standalone hosted coach and
Battle Practice keep using their verified movies and player. If the active
Blocks shell package does not carry them, those two cards use the published
standalone version pinned in the Practice adapter. Catalog entries and launches
use the same selection. Ranked cards and native Practice always use the
active package. Local setups without the standalone archive still offer
native Practice.

A shell package has not been activated on the live catalog. Ruffle retains
memory across child movie loads. A safe automatic restart needs to preserve
the requested mode or drill before it loads again, without clearing results
or interrupting a round.

## Player origin

Uploaded movies will run ActionScript that nobody at Commons reviewed. Ruffle
removes Flash's memory-safety risk; the player origin removes the same-origin
risk. `ARCADE_PLAYER_ORIGIN` (backend) names a host, such as
`https://play.cozycommons.dev`, that serves the same backend but holds no
Commons credentials. Unset, the frame stays on the API origin as before.

When it is set (`projects/commons/backend/arcade/origin.py`):

- The player host answers only the frame, its script and style, the vendored
  player, package assets and the trusted compatibility API
  (`/arcade/compat/api`, authenticated by the per-launch game capability). Every
  other route is 404 there, and those player routes are 404 on the API host.
- Requests on the player host lose `Cookie` and `Authorization` before routing,
  and responses lose `Set-Cookie`. The Commons bearer never reaches the frame.
- The launch response names the frame URL. The Commons page embeds it and
  accepts messages only from that origin and that frame window. The frame
  accepts `arcade-launch` only from the server-supplied Commons origins and
  posts only to its verified parent origin, never `*`. The player origin is
  never its own allowed parent.
- Frame CSP: `default-src 'none'`, scripts and connections `'self'` only
  (WebAssembly allowed, eval not), media `'self' blob: data:` (Ruffle's silent
  `data:` audio probe), `frame-ancestors` the Commons frontends.
  Commons page CSP: `frame-src` adds the player frame when the frontend is built
  with `VITE_ARCADE_PLAYER_ORIGIN`.

Packages are trusted (the admin-installed compatibility adapter) or untrusted.
Untrusted games launch only when the player origin is configured. Their Ruffle
config is `allowScriptAccess: false`, `allowNetworking: "internal"`,
`openUrlMode: "deny"`, and they get no page callbacks. The trusted adapter
keeps its legacy config, including the `X-Arcade-Run: finished` end-of-run
acknowledgement. Every current package is admin-installed and trusted unless
its manifest sets `"trusted": false`; owner uploads must be loaded untrusted
regardless of their manifest.

What the pinned Ruffle (nightly-2026-11-13, checked against its source) blocks:

| Setting | Blocks | Still allowed |
| --- | --- | --- |
| `allowNetworking: "internal"` | `navigateToURL`, AVM1 `getURL` (all navigator opens), `fscommand`, and ExternalInterface in both directions: Ruffle installs the page interface only with script access and `"all"` networking | `URLLoader`, `Loader`, `Socket`/`XMLSocket`, `LoadVars`/`loadVariables`, `loadMovie`, `SharedObject`, `LocalConnection` |
| `allowNetworking: "none"` | The above, plus AVM2 `URLLoader`, `Loader`, `Socket`, `Sound.load`, `SharedObject`, `LocalConnection` and AVM1 asset imports | AVM1 `LoadVars`, `loadVariables`, `loadMovie` and `XMLSocket` are not checked |
| `allowScriptAccess: false` | ExternalInterface, `javascript:` URLs, and navigation of the current tab | |

`"none"` is therefore no complete fence, and it would break games that load
their own assets. The frame's `connect-src 'self'` is the network boundary:
an untrusted movie can reach only the player origin, which serves nothing but
assets and the game API. Multiplayer stays possible on that boundary: a relay
WebSocket on the player origin (Ruffle's socket proxy) is `'self'`, and any
other service must be added to the frame's `connect-src` explicitly.

Untrusted games share one player origin, so they share its storage (Ruffle
keeps `SharedObject` data in `localStorage`). Per-game isolation is a separate
follow-up.

The local proof (`projects/commons/backend/tests/arcade_hostile_movie.py` generates the
synthetic movie and package) ran the Commons page and API on
`127.0.0.1:8877` and the player on `localhost:8877`. Sprint played on the
player origin to top-out, recorded its run and focused **Play again**. The
hostile movie ran (its two permitted same-origin loads reached the server),
its ExternalInterface and `javascript:` attempts had no effect, the top page
title and URL did not change, its Commons API read was refused by the frame
CSP before leaving the browser, and its Commons route on the player host got
404. In the legacy control (no player origin, trusted config) the same read
reached the API and returned 200.

### Enabling it (deployment steps)

Order matters: the frontend must allow the new frame before the backend moves
it. Each step is safe to stop after, but until step 4 the new host serves the
whole API like `api.cozycommons.dev`, so do steps 2 to 4 together.

1. DNS (Cloudflare): add `play.cozycommons.dev` pointing at the same target as
   `api.cozycommons.dev` (same record type and proxy status). Add no Workers,
   page rules or cookies for it.
2. Coolify, backend resource: add `https://play.cozycommons.dev` to its domains
   (the same ingress service and port as the API domain) and let Coolify issue
   the certificate. Do not set `ARCADE_PLAYER_ORIGIN` yet. Check
   `curl -sI https://play.cozycommons.dev/arcade/frame` returns 200.
3. Coolify, frontend resource: add the build variable
   `VITE_ARCADE_PLAYER_ORIGIN=https://play.cozycommons.dev` and redeploy. The
   page CSP now allows both frames; play still uses the API frame.
4. Coolify, backend resource: add the runtime variable
   `ARCADE_PLAYER_ORIGIN=https://play.cozycommons.dev` and redeploy. Check
   `/arcade/frame` is 404 on `api.cozycommons.dev`, `/health` is 404 on
   `play.cozycommons.dev`, and Sprint plays to its finished-run overlay.
   Black Ops is not ready for this step: its page stays on the API host, but
   `/launch` then sends it to the player host for its files, where
   `PLAYER_PATH` in `origin.py` does not allow `/arcade/bo1/fridge/`.

Rollback is removing `ARCADE_PLAYER_ORIGIN` from the backend. A sibling
subdomain is same-site with Commons; Commons cookies are host-only today, so
none reach it, and the server strips any that do. A separate registrable
domain would also remove same-site treatment; consider it before opening
uploads to the public.

## Server state and ownership

Arcade uses the existing Commons Supabase/Postgres database and uncached server
client. Migration `0095_dice_arcade.sql` creates `arcade_profiles`,
`arcade_sessions`, `arcade_runs`, and the atomic start/save functions.
It follows the existing Commons-profile migrations in the shared release family.
The ordinary `python -m release` startup applies it before serving the new code.
There is no SQLite file, local database creation, new database credential, or
`ARCADE_STATE_PATH` requirement.

Profile and history APIs use existing Commons sign-in. Each database query
filters by the caller's Commons id. Tables have RLS enabled and are revoked
from public, anon and authenticated; only the backend service role may access
them. The two run functions are security invoker and service-role only.
The migration adds Arcade's schema attestation to release readiness.

Each game launch has its own six-hour capability and active run. Its hash is
stored in the database. The movie does not receive the Commons bearer or real
user id. Start/save functions lock the owning session and merge callback metrics
atomically, including overlapping callbacks. Private responses are no-store.
Saved records omit session tokens and IP fields.

Settings start at DAS 200 ms, ARR 35 ms and 60 fps. Profiles may choose native
rate (0), 60, 100, 144 or 240 fps. In-game custom controls are preserved. Sound
and handling apply on the next launch. `opponent_level` is stored for later Battle integration but does
not affect Sprint. Earned ranks and Battle matchmaking are not implemented.

New accounts keep the ladder step `CurDas` 9001 and `CurArr` 9007. The shell's
movies play their own `DasMs` and `ArrMs` when the player has set them, and
otherwise put the ladder value on the 20 ms grid, rounding half up, so a new
account plays 200/40. `GET /arcade/handling` returns the same values, and
Settings shows them for shell games. The DAS and ARR menus for older movies
still pick ladder steps.

A Battle record's `MatchType` (`timed` or `last-one-standing`, a direct child of
the record request) is stored as `match_type` next to `elapsed_ms` from
`TimeInMS`. Recent runs show it before the result. Older records have none.

When a run ends, the server marks its successful record response with `X-Arcade-Run: finished`. The isolated frame observes that acknowledgement and notifies Commons. This avoids Ruffle’s eval-based ExternalInterface callback, which the frame CSP blocks. A finished-run overlay keeps **Play again** beside the board and focuses it for keyboard activation. Restarting preserves profile settings, creates a fresh session and player frame, and prevents duplicate launch requests. A failed restart leaves the retry action available.

Keys reach the game only while its frame has keyboard focus. When the page
itself takes focus during a run (a click on the side panel, say), a **Click to
keep playing** notice covers the board until a click returns focus to the game.

### Names

A player has an arcade name and a real name.

- **Arcade name:** `arcade_profiles.nickname`, 2 to 16 characters, changed on
  `/arcade/profile` or in a game's Settings through `PUT /arcade/profile/name`.
  One player can have each name. Case, spaces and punctuation do not make a
  different one (`arcade_name_key`), and a name another member goes by on
  Commons is refused with 409. Invisible letters and mixed Latin, Cyrillic and
  Greek are refused with 400.
- **Real name:** the Commons display name. It can repeat, so it is shown beside
  the arcade name and never identifies a player.
- Without an arcade name, `arcade_own_name` gives the real name, or the Commons
  username when someone else has the same real name or uses it as their arcade
  name. A username that is also someone's arcade name gets the first four
  characters of the user id added. Game rooms, boards and profiles read names
  through it. The Minecraft roster shows Minecraft names.

### Leaderboards

`GET /arcade/leaderboards?scope=everyone|friends` (Commons bearer) ranks one row
per player from `arcade_standings`: Sprint's best 40-line time, Marathon's best
score (with its level) and Battle's current rank and stars. Each board has the
top 10 plus the caller's own row when it falls outside them; ties share a
place. `friends` limits the board to the caller and everyone they have played
in a room (`arcade_head_to_head`). Each row has the player's arcade name with
their real name and `@username` beside it. `arcade_leaderboard` and `arcade_rivals` are
service-role-only SQL functions. The Tetris Friends lobby shows a board per mode
and the head-to-head list to signed-in players.

The earlier SQLite store was never configured on the deployed backend. Local
proof databases contain synthetic runs and are not production state. The local
classic client's accounts and recordings are untouched.

## Installing a private package

The importer reads an existing archive and never contacts the original service.
It adds every game page it finds (Sprint, Marathon, Battle) and skips website
HTML/scripts and opponent recordings. The fixed compatibility key is supplied
from a local file, not embedded in the public repository.

Some movies send game calls to an API host built into the movie rather than to
the `apiUrl` they are given (Marathon does). The importer records the hosts
whose `/api` the package's movies name as `api_hosts` in the private manifest;
the frame rewrites exactly those URLs to the pinned game API. Every other URL on
those hosts stays blocked by the frame's `connect-src 'self'`. Battle's opponent
recordings are not packaged: its recording fetch is blocked the same way and the
movie falls back to its built-in AI.

The frame passes flashvars to Ruffle as plain values. The original page
URL-encoded them for Flash, which decoded them again; Ruffle does not, and an
encoded `sessionId` broke Marathon's own decryption of it.

```sh
python3 scripts/import-arcade-package.py /path/to/archive /path/to/arcade-package \
  --wire-key-file /path/to/private-wire-key --ruffle /path/to/self-hosted-player \
  --overrides /path/to/locally-patched-files
export ARCADE_PACKAGE_PATH=/path/to/arcade-package
```

The destination must be new. The optional override directory uses the archive's
host/path layout. Its replacement movie is copied into the content-addressed
package. Packages without a replacement movie advertise only the native frame
rate; the server rejects faster choices instead of speeding up the countdown.
Use the existing timing-corrected local builds for the 60 fps default. The package is self-contained: `manifest.json`,
content-addressed files and a vendored player. The package can move independently of the source archive, Windows or WSL.
Player state stays in the Commons database.
No original game assets, private keys, account records or packages belong in Git.
Original authorship and distribution terms remain applicable after UI changes.
A configured backend serves installed assets to browsers; installing a package
is therefore a publication decision for that deployment.

The code and database schema deploy through the existing merge webhook and
release migrations. Migration `0096_dice_arcade_package.sql` creates the private
`arcade-packages` Storage bucket and the active-package metadata table. Browser
roles cannot directly access either.

Agents and scripts publish without a browser through the same service:

```sh
ARCADE_TOKEN=<Commons admin access token> \
  scripts/arcade-publish.py /path/to/arcade-package --api https://api.cozycommons.dev
```

It archives a package directory reproducibly (sorted names, fixed metadata), so
the same files always produce the same digest, and prints the version, its
games and whether it was new. `--dry-run` prints only the archive size.

Agents connected to the [Commons MCP](mcp/README.md) publish without a
token: `arcade_begin_upload` returns a signed Storage URL for one PUT of the
archive under the caller's own `uploads/<user>/` prefix, `arcade_publish`
validates it (dry run by default) and then stores and activates it through the
same `PackageStore.publish`, and `arcade_activate` rolls back to any published
version. Every call requires a verified admin. A staged upload is removed when it
is published or rejected, and the publisher's uploads older than three hours are
swept on their next upload.

A verified Commons admin can also use **Install game package** on `/arcade` to import
the prepared `.tar.gz`. The server checks archive paths, expanded size, entry
movie, player files and asset hashes before uploading it to private Storage.
Only then does it activate the new package. Failed validation leaves the
previous active package intact. Importing is an explicit admin action, not an
automatic download from the original service.

Package data survives redeploys in Supabase Storage. A worker downloads it into
an owned temporary playback cache as needed, so no persistent host mount,
Coolify variable, SSH access or new hosting credential is needed. The existing
Commons service role and Storage client are reused. The active package is
refreshed within five seconds. Each imported archive is limited to 40 MB
compressed and 160 MB expanded.

`ARCADE_PACKAGE_PATH` remains an optional local-development override, not a
hosting requirement. With neither an imported package nor a local override,
the page shows an installation message and disables Play. Administrators see
the import control; other users do not.

The earlier "Arcade storage is not configured" error came from the removed
SQLite configuration dependency. Game package installation is now available
inside Commons rather than requiring server administration.

## Rooms and relay

`projects/commons/backend/arcade/rooms.py` is the first Arcade service games use for live play:
small rooms joined by a challenge link and a bounded WebSocket relay between
their members. The relay forwards game bytes without interpreting moves. It
reads one thing: each player's own `end` message, to record the result of a
two-player match (below). That record is a friendly head-to-head, not a rating:
it never moves rank or stars.

It is on by default. Setting `ARCADE_ROOMS=off` disables it so the socket
refuses the handshake (HTTP 403). Rooms are in-memory and end when their last
member leaves or the process restarts; only decided match results reach the
database.

With `ARCADE_ROOMS_WORKER_URL` and `ARCADE_ROOMS_SECRET` set, the
[rooms Worker](../projects/arcade-rooms/README.md) serves the same protocol
instead, so rooms outlive a deploy of the API. Its README lists what differs. A
launch then carries `roomsStreamUrl` and `roomsTicket`, and the frame connects
the movie there. `POST /arcade/rooms/ticket` (both hosts) trades a launch
capability for a new ticket, also after another package is activated.
`GET /arcade/rooms/held` asks the Worker, and the Worker reports decided matches to
`POST /arcade/rooms/internal/match-result`, signed. `arcade_record_room_match` keeps a
receipt for each match id, so a repeated report counts once. The Worker takes room
sockets from the Commons, player and API origins, so rooms also work while
`ARCADE_PLAYER_ORIGIN` is unset. Co-op signaling still runs in the API.

### Boxhead 2Play online co-op

The host's browser runs the game and sends its picture and sound to Player 2 over WebRTC; Player 2 sends back only that
player's seven keys. `GET /arcade/coop/signal?...&ice=1` gives both sides a public STUN server to find a direct route.
There is no TURN relay, so players behind strict networks (some mobile, office and campus networks) cannot connect and are
told so after 15 seconds.

An offer stays open for 14 minutes. When Player 2 drops out, the host's page offers the seat again by itself. A direct
connection shows each player's network the other's internet address, which both co-op panels say.

The first friend to open the link keeps the Player 2 seat, also when the host starts a new game. **New invite link** in the
host's panel replaces the room, so someone else can join. Rooms live in the API's memory: after an API restart a connected
pair plays on, but once Player 2 drops the host has to open a new room.

### Connection and identity

Connect to `wss://<api>/arcade/rooms/socket`. The first text frame must be
`{"t": "hello", "session": "<launch capability>"}` within 5 seconds. The
capability is the six-hour per-launch token from `POST /arcade/sessions`, looked
up by hash as the game API does. The movie never receives the Commons bearer,
and room messages never carry user ids. A wrong or expired capability closes
with 4401. The server replies `{"t": "hello", "limits": {...}}`.

Room membership belongs to the launch session, not the socket. A new socket
with the same capability that joins the same room resumes the membership. A
reloaded or reopened page is a new launch session for the same user, so a join
also takes back that user's seat: one whose socket dropped and is held for the
grace period, or, in a full room, one whose older socket has not yet been seen
to close (it gets 4409, as any replaced socket does).

The reloaded page finds that seat itself. `GET /arcade/rooms/held` (Commons
bearer, API host) returns `{"room": "<room>.<invite>"}` for the user's most
recently dropped seat still inside its grace period, or `{"room": null}`. The
Arcade page asks once after loading and, if a seat is held, launches Battle
with that join code and `rejoin: true`, which the frame passes as the flashvar
`roomRejoin=1` so the movie can join without a press. The match in
progress when the page closed still counts as a quit for that player.

### Envelope

Every frame is a JSON text object with a type `t`. Requests may carry an
operation id `id` (a string of up to 64 characters), echoed on the reply and on
any `error`. Game bytes travel base64-encoded in `data`.

| Client sends | Effect |
| --- | --- |
| `room.create` `{capacity?: 2..4}` | Creates a room and joins it. |
| `room.join` `{room, invite}` | Joins, or resumes an existing membership. |
| `room.ready` `{ready?: bool}` | Marks ready (default `true`). |
| `room.leave` | Leaves now. Pending messages for you are discarded. |
| `room.state` | Asks for the current `room.state`. |
| `room.send` `{seq, data}` | Reliable, ordered message to the other members. |
| `room.send` `{snapshot, data}` | Replaceable state under a key such as `board`. |
| `ack` `{from, seq}` | Cumulatively acknowledges reliable messages from `from`. |
| `ping` | Keepalive; the reply is `pong`. |

| Server sends | Meaning |
| --- | --- |
| `room.joined` `{room, invite, you, sent}` | Joined. `invite` is the challenge secret; `sent` is your last accepted `seq`. |
| `room.state` `{room, capacity, match, you, members}` | Members with `id`, `ready`, `connected`, after every change. |
| `room.start` `{match, seed}` | Every member was ready and connected. Same seed for all; ready flags reset. |
| `room.message` `{from, seq, data}` | Reliable message from member `from`. |
| `room.message` `{from, snapshot, data}` | Latest snapshot of `from` under that key. |
| `ack` `{seq}` | The server accepted your reliable messages up to `seq`. |
| `room.left`, `pong`, `error` `{code}` | Replies. Error codes include `not_found`, `room_full`, `not_member`, `already_in_room`, `seq_gap` (with `expected`), `payload_too_large`, `too_many_rooms`, `busy` and `bad_request`. |

A challenge link carries the room id and invite. A wrong invite and a missing
room return the same `not_found`. A socket is in at most one room, and only
members can send, ready or read state, so traffic never crosses rooms.

### Reliability

Reliable messages use per-sender sequence numbers starting at 1. The server
accepts only the next number. It acknowledges a duplicate (`seq` at or below
the last accepted) again without relaying it twice, and answers a gap with
`seq_gap`. A sender keeps unacknowledged messages and resends them after a
reconnect, starting after the `sent` value in `room.joined`.

The server keeps each reliable message for each recipient until that recipient
acknowledges it. On resume, it replays all of them in order, so a recipient
deduplicates by `(from, seq)`. Snapshots do not queue or retry: the server
keeps only the latest per member and key (at most 8 keys), sends it to members
online now and to a member that resumes. A game's move stream belongs in
reliable messages; a periodic board preview would be a snapshot.

### Reconnects and limits

A dropped socket keeps its membership for 30 seconds with `connected: false`
and `ready: false`; then the member leaves. A newer socket for the same
membership closes the older one with 4409. A match starts only when the room is
full and every member is ready and connected.

| Limit | Value | When exceeded |
| --- | --- | --- |
| Frame | 8 KiB of JSON: a text message, or a stream frame's body | Close 4413 / 4400 |
| Payload | 4 KiB decoded | `payload_too_large` |
| Rate | 60 frames/s, burst 120, per socket (on the stream, a message that completes no frame also costs one) | Close 4429 |
| Idle | 120 s without a frame (send `ping` every 30 s) | Close 4408 |
| Outgoing queue | 256 frames | Close 4503; messages stay pending for resume |
| Unacknowledged messages | 1024 per recipient | The recipient leaves the room (4503) |
| Sockets / memberships | 8 sockets and 4 rooms per user; 500 rooms per process | 4429 / `too_many_rooms` / `busy` |
| Malformed or unknown frame | | Close 4400 |

The capability is checked when the socket says hello, not again during a match.

### Match results and head-to-head

When a two-player room starts a match, the relay remembers which member is
which account. Each movie reports only its own game's end as a reliable message,
JSON `{"m": match, "k": "end", "reason", "t", "kod", "sent", "height"}`
(blocks-and-friends `docs/ROOMS.md`). The relay decodes reliable messages for
that `end` of the current match and, once it holds both, judges them exactly as
the movie's `BattleRoom.judge` does: one loss (`topout`, `ko`, `quit`) decides
it, two losses go to whoever fell later, and on time it is knock-outs taken,
then lines sent, then the lower stack. A member that leaves, is dropped, or
never returns inside the grace period forfeits a match it has not ended, and a
reloaded page that marks itself ready without an end counts as `quit`. Each
match is decided once; a later or duplicate `end` is ignored.

The decided result goes to `arcade_record_match` (migration
`0112_dice_arcade_head_to_head.sql`) in a worker thread, off the event loop. It
updates `arcade_head_to_head` from both sides: wins, losses, draws and when the
pair last played. Guest launches (`g.` capabilities) and a player against
their own account are never recorded. A modified client can misreport its own
end, so the record is as trustworthy as the two friends playing.

`GET /arcade/head-to-head` (Commons bearer) lists the caller's opponents, most
recent first, with their in-game name, avatar tile and record.

### Deployment path and scaling

The API runs as one uvicorn process (`projects/commons/backend/release.py`), and the relay is
correct only there: rooms, timers and queues live in that process's memory, so
mutations need no locks. Horizontal scaling would need routing by room to one
process, or room state and fan-out in a shared broker, plus resume across
processes. A restart ends every room; clients see a closed socket and their room
no longer exists.

The repository's ingress (`infra/api-egress/nginx.conf`) already forwards
`Upgrade`/`Connection` over HTTP/1.1 with a one-hour read timeout, and the
locked `uvicorn[standard]` includes WebSocket support. Not verified here: the
Coolify proxy and the public CDN path to the API domain in production. Both
usually pass WebSockets but may close idle connections, which the 30-second
`ping` covers. The text socket answers only on the API host. The byte stream
below is the movie's path and also answers on the player origin.

### Byte stream for Flash Sockets

A movie reaches rooms with an ordinary `flash.net.Socket`. Ruffle's
`socketProxy` turns that socket into a binary WebSocket, with no page script
and no eval, to `/arcade/rooms/stream` on the frame's own origin. The stream
speaks the envelope above on the same `RoomHub`, with the same rooms and
limits, so a stream client and a text client can share a room.

- **Address.** While rooms are on, a signed-in launch carries
  `rooms: {host: "arcade-rooms.invalid", port: 443}`. The frame passes it to the
  movie as the flashvars `roomsHost` and `roomsPort`, and maps exactly that
  pair to `ws(s)://<frame origin>/arcade/rooms/stream`. The name never
  resolves. Guest launches get no rooms.
- **Who and where.** Every signed-in launch, rooms on or off, carries
  `player`: `name` (the Commons display name, omitted when there is none),
  `avatar` (the player's Arcade tile) and `rank` (the Battle rank from
  `arcade_standings`, 1 before any Battle). The frame passes them as the
  flashvars `playerName`, `playerAvatar` and `playerRank`; the movie shows them
  to the other member, since the relay carries no names. The launch's `rooms`
  carries `game`, the cabinet id, so a host can share a challenge link, and
  `room` when the launch asked for one. The frame passes them as `roomsLink`
  (`<Commons origin>/arcade?game=<game>&room={code}`; the movie fills in
  `{code}`) and `room`. Opening such a link selects that cabinet, and Play
  sends `{game, room}` to `POST /arcade/sessions`. A join code is
  `<room id>.<invite>` in URL-safe characters. The page drops a malformed one,
  the API rejects it, and the code is used once.
- **Framing.** Every envelope is a uint32 big-endian length N, then N bytes of
  UTF-8 JSON, in both directions. Ruffle sends each `flush()` as one binary
  message and hands the movie each received message as it arrives, so frames
  split and coalesce freely. The server reassembles them and sends one frame
  per message. Text messages close the stream with 4400, and Ruffle drops any
  text message it receives.
- **Hello.** The first frame is `hello` within 5 seconds, measured to the end
  of the frame. `session` is either the launch capability or the encrypted
  form the movie already holds as its `sessionId` flashvar, decrypted with the
  active package's wire key.
- **Closing.** AS3 sees that a socket closed, never the code. The stream's last
  frame is `{"t": "close", "code", "reason"}` with the same codes as the text
  socket. `Event.CONNECT` fires before the WebSocket handshake completes, so a
  refused handshake (rooms off) or a blocked `connect-src` looks like CONNECT
  then CLOSE. The server's `hello` reply is the real sign of a connection.
- **Frame policy.** While rooms are on, the frame's `connect-src` names the
  stream explicitly next to `'self'`, and the player origin's path policy
  includes `/arcade/rooms/stream`.

The API's WebSocket path runs with `TCP_NODELAY` set. Under uvicorn's defaults
(uvloop and `websockets`), the accepted socket reports `TCP_NODELAY=1`, and a
reply written as two back-to-back sends returned in 0.25 ms median on loopback.
The proxies in front of the API keep their own settings.

## One-click Play

`/arcade/bo1` and `/arcade/mw3` open on a Play tab with the last map, mode and bots (kept in `localStorage` as
`arcade.bo1.match` and `arcade.mw3.match`; Black Ops starts on Zombies, Modern Warfare 3 also keeps bot difficulty). **Play** needs no separate room step:

1. `hostRoom` in `web/src/arcade/codLobby.jsx` looks for a room the player already hosts and `PATCH`es its settings.
   Otherwise it creates one. The API allows one hosted room per player.
2. The page reads the room for a fresh relay ticket, marks the match started (`/start`, host only), holds the seat
   (`/launch`) and opens the game.

**Invite friends** opens the same room without starting the match and copies `/arcade/<game>/<code>`. A guest on that
link sees the host's match and one Play button. On `/arcade/bo1`, Play starts Zombies solo on the chosen map at once
unless someone is already in the player's room. From a room page it opens a co-op room, also for a host who is still
alone there, and starts when everyone who was in the lobby is in.

Halo and Battlefront use the same page parts (`codLobby.jsx`, `cod-lobby.css`) with their own rooms:

- **Halo** plays alone without a room: Play passes the map, mode and bots in the query, and the match runs in the
  browser. Invite friends makes a room, whose matches run on a dedicated server. One server runs one match at a time.
  `HALO_DEDICATED_URL` and `HALO_DEDICATED_WAKE_URL` take a comma-separated list, in the same order, to run one match
  per server. A match with nobody connected for a minute gives its server back. In a room, the host's Play starts
  everyone at once and guests go in on their own. Campaign opens the picked mission with
  `?play=1&mode=campaign&mission=<id>`. The page also works with a controller (`haloGamepads.js`).
- **Battlefront** plays alone without a room: Play passes the battle in the query (`kind=instant` or `kind=galactic`).
  A room starts only through Invite friends, and its host runs the match.
- **Battlefront's story** opens with `?play=1&kind=campaign&mission=<0-17>&difficulty=<id>`. The number is the mission's
  place in `web/src/arcade/openbfStory.js`, which has the engine's order; 0 is the training. Nothing is locked. The page
  marks a mission as done when the player's [match results](#match-results-and-the-player-profile) hold a win on its map
  (every mission has its own), and offers the one after the furthest win. If the player picks none, Play sends that one
  as `next` in place of `mission`, and the game may start a later one when its own saves are ahead.

## Black Ops matches

A Multiplayer room stores the map, mode, bots (0 to 17) and bot difficulty. The lobby offers no match without bots, because
the game fills the teams when it is asked for none, and shows an older choice of 0 as the usual 9. **Play Multiplayer** passes them to the
game page, and `backend/arcade/bo1_web/match.mjs` starts the match with console commands, so nobody uses the game's
menus:

- The host's game runs a Combat Training match over System Link: ranked play, with the game's own bots.
- Everyone else's game searches the room's relay for the host and joins. It searches again after a drop.
- When a match ends, the host starts the next one 30 seconds later and guests rejoin.

Zombies co-op uses the same page code with the game's own System Link lobby. The lobby outlives a finished game, so the
next one starts 15 seconds later with whoever is still there. After 4 minutes the host starts without anyone missing.
**Play again** on the final scores does not go back to the lobby: the host's page restarts the map in place, which keeps
everyone connected.

A friend who comes late joins the running game if the `bo1zm` build can take them in: `rex_bo1_late_join` answers 1 once
its script patches fit the map, and the host's page then sets `party_joinInProgressAllowed`. The friend spectates and
spawns beside a teammate when the round ends, as a player who died does. The host then also waits one minute instead of
four. With an older build, or in Dead Ops Arcade, the friend's page says to wait for the next game. A solo game is not in
the list of open rooms, and its invite link says that nobody can join.

`zombies.mjs` reads the round and every player's points, kills, headshots, downs and revives from the game's own
snapshot, which is the same on the host, on a guest and alone. Two readings must agree before a change counts. It saves
through `/arcade/cozy-match.mjs` at each new round and at the end, under one match, so a closed tab keeps its rounds.
Best rounds come from `best_by_map`; a game joined late is saved but never counts as a best round. The end panel is the
shared `cozy-after-match.mjs`. A solo game would restart the map by itself, so the page holds it there with the game's own
pause (`cl_paused`, which the console refuses to set) until **Play again**, which restarts the map without loading it again.

**Custom rules** (`zombies-options.mjs`) are six of the game's own settings, offered only for games played alone. The lobby
passes them as `rules=`, and the page sets all six, on or off, before every map, because the game program can stay open
between matches. The page reads them back from the running game: a custom game is saved with `custom`, `custom_rules` and
`last_round` but without `round`, so it never becomes a best round.

**Carrying on a game played alone** (`resume=1` in `match.mjs`, not offered in the lobby yet) needs an engine with
`bo1zm_solo_checkpoint`; an older one starts in round 1. The game writes one line at the start of each round, and the page
keeps it in `localStorage` (`cozy-bo1-solo-run:<map>`) and gives it back before the map starts. The line goes when the game
ends. It passes through the browser, so a game that was carried on is saved like one joined late: never as a best round.

**Pausing a game played alone** (`pauseWhenAway` in `zombies.mjs`): Esc only frees the mouse in a browser, so the page holds
the game with its own pause setting whenever the mouse is freed or the tab is hidden, and shows "Paused". A click gives the
mouse back and goes on. A game with friends never pauses: Esc then opens a menu over the running game. Both menus have
Resume, Fullscreen, Mute and Back to the lobby, and sit inside `#stage` so that they also show in fullscreen.

**Own controls** (`controls.mjs`) are the field of view, the mouse sensitivity while aiming, inverted look, aiming that stays
on, and the keys. The Controls tab passes them as `controls=`, and the page keeps its own copy, which the drawer can change;
a setting changed in the lobby since the last game wins. The engine rebinds the keys itself. The game's scripts set the view
back to 65 at every spawn and use others for camera shots, so the page only ever replaces 65 or the view it set before.

Until frames flow steadily the game waits 60 seconds before it drops a silent connection, since the first frame of a map
can take over 20 seconds.

A map played alone that fails to load, or takes longer than five minutes without Fridge still thawing files, ends in a
notice with **Start again**. So does a game that draws nothing new for three minutes at the start.

If the engine aborts, the page starts itself again with the same launch details. If that happens twice within five
minutes, it stops and says to reload, which leads back to the lobby.

Between Multiplayer matches the page covers the game's lobby with the shared `cozy-after-match.mjs` panel. `after.mjs`
fills it from two places, and leaves a line out when the game did not report it:

- `matchReport` in `progress.mjs` compares the save from before the match with the newest one: result, score, kills,
  deaths, top weapon, XP, CoD Points, unlocks and medals. Headshots, best streak, Nemesis and match bonus come from the after
  action report the game writes into that save. The panel redraws if the game saves late.
- `board.mjs` reads the scoreboard and team scores from the running game every three seconds, with the two last columns that mode has in
  the game. The last reading before the match ends is the one shown, also when the player left early and has no report.

**Play now** starts the next match and **Change map or class** goes back to the lobby. A guest's panel waits for the host.
A guest's result names the map and mode the game ran, not the ones in the link.
`after-look.mjs` holds the Multiplayer and Zombies looks and draws their backdrops and medals, so there are no image files.

Rank, unlocks, classes and killstreaks are the game's own Combat Training stats. The page saves them in
`localStorage` (`cozy-bo1-progress:<user_key>`) and uploads changes every 30 seconds and when it closes to
`GET/PUT /arcade/bo1/profile`, the same per-account store the web bundles use. The lobby passes a `wp.` token for it.
If another device has played since, the account copy replaces the browser's. If two devices play at once, the first to
save wins and the other says that its rank is not being saved. When the
browser's storage is full, the page says so and rank still goes to the account. Tabs of one browser share the `localStorage` copy: a tab
that finds a save there it did not write stops saving, and a tab only ever uploads its own save.
Leaving for the lobby first saves what the game wrote last and waits for the upload. A page that closes cannot wait, so the
browser keeps the last save it sent (`:sent`) beside its own copy: while the account still holds that one, the browser's
copy is the newer. If the account cannot be reached, the page plays on from the browser's copy and sends it on a later visit.

The page refuses a save the game cannot have reached by playing (`saveProblem` in `progress.mjs`): fewer wins, draws, finished
matches or XP, more than one loss less, or a Prestige that skips a level or keeps its XP. The game counts a loss when a match
starts and takes that one back later. Each save is compared with the one the session started from, the last one the account
took and the last one written. Between the account's copy and the browser's any number of matches can lie, so that check
(`laterProblem`) allows a Prestige with matches after it. A save that cannot be read is refused too. The last good save then stays, nothing more is
saved until the page is opened again, the player is told, and the numbers go into a performance report. A stats reset in
the game's own menus is refused the same way. A friend whose
host leaves, or whose connection drops, before the end gets no result on the page or in the arcade profile. The game's own
record keeps that loss.

The Black Ops page shows the rank and edits classes and killstreaks in that saved copy. `progress.mjs` holds the
save's field offsets and the game's rules (unlock levels, prices, attachment pairs, Pro perks), read from the game's
own tables and checked byte for byte against saves the game wrote after the same purchases. It changes only the fields
a pick touches and leaves the rest of the save alone. One difference is deliberate: dropping Warlord keeps the first
attachment, where the game removes both. If the save changed since the page read it, the page reloads it
and applies the pick once more. It refuses edits while the player's game is connected to a room, because the game
would overwrite them. The emblem drawing and the clan tag text stay in the game's editor, which **Open the game's
editor** on the Loadouts tab starts without a match.

CoD Points come only from playing and never cost real money. Camos, reticles, lenses, face paint, and the clan tag and emblem
on a gun sell at the game's own prices at any level. Weapons and perks still unlock by level. The Gold camo costs 50,000
points and needs Prestige 1, and the last four face paints need 4, 8, 12 or 16 others first, as in the game. The game's four
hidden Prestige 11 paints are not offered.

**Prestige.** The page offers the next Prestige once the save holds the game's full 1,262,500 XP, never while the player's game
is connected to a room. After a confirmation the lobby copies the save to the player's own `web-profiles/bo1-before-prestige`
(`save/prestige-<n>.bin`, one per Prestige), reads the copy back, and opens the game page with `match=prestige`, the Prestige
the copy was made from and its revision. The game page checks all of that again, because the game's own
`exec mp/prestige_reset.cfg` resets most of the rank at any level. It saves only a finished reset that kept the record, and
otherwise leaves the old rank in place. To put a rank back, write the copy to `web-profiles/bo1` with the game closed.

`progress.mjs` and `parts.mjs` live beside the game page and the web app imports them too, so the web image copies them and both services
must be redeployed when they change. Coolify redeploys the frontend only for changes under `projects/commons/web/`, so a pull request
that changes only those must touch the web app as well.

This needs a `bo1mp` build with the exports that `supportsMatches` checks. With an older build the page says so and
players use the game's System Link menus. Both `bo1mp` and `bo1zm` load from `bin/web/` in the newest of the player's
own `bo1-*` Fridge libraries that has a `bin` area, so publish both builds together. A [test account](test-accounts.md)
also reads its owner's `bo1-*` libraries. A library shared with anyone else stays hidden.

`bin/web/` can also hold packs that spare the game work while you play. The page fetches three for the map it starts on:

- `shader-pack-bo1mp-common.bin.gz` or `shader-pack-bo1zm-common.bin.gz`: shaders most maps share, already translated.
- `shader-pack-<map>.bin.gz`: the rest of that map's shaders.
- `pipeline-pack-<map>.bin.gz`: the draw setups that map uses. The engine prepares them while the match loads.

Each pack is fetched once per `shaderPackVersion`, and the page gives up five seconds after the game's own code is ready.
The engine checks every entry and skips the ones it cannot use. A map without packs builds its own list as it is played.
Packs come from the player's game files, so they stay in Fridge. Publish shader and pipeline packs together, because a list
only helps with the shaders it was recorded with, and raise `shaderPackVersion` in `cozy_bo1_shell.html` when you do.

While players wait in a room, the lobby can download the map for them. Each player turns it on with **Get maps ready while I
wait**, because a desktop browser cannot tell a phone hotspot from a home line, and a map is 300 to 600 MB. The browser
remembers the choice. The lobby then embeds `/arcade/bo1/web/keep` hidden, because the
game reads its files from a browser store that belongs to the API address. `keep.mjs` fetches the 1 MB parts listed in
`parts.mjs` under the names the game uses, checks each against the library's manifest, and tells the lobby how far it
is. The lobby posts that to `/arcade/bo1/rooms/{code}/files`, and the party list shows it. 100% means that every part was
found in the store afterwards. Only players in the room see these numbers. The host can always start.

- The lists are recorded from first visits, for every map a room can pick. A new Multiplayer map gets the common parts and
  its own file, the game loads the rest, and the lobby says "Main files ready" instead of "Map ready". A new Zombies map gets
  no early download until it has a list. Scenery pictures come last, because Zombies loads most of them during play.
- Phones, mobile data and data saving are not offered it. After a failure the lobby tries again after 5 seconds, 30
  seconds and then every 2 minutes. When the browser has no room, or runs out part way, it
  stops for that map.
- Safari gives an embedded page a store of its own, so only Chromium browsers do this. Firefox has not been tested.
- The store is trimmed to 1.5 GB: files of older versions first, then the parts downloaded longest ago, even if that map was played recently. Nothing is dropped while a game is open
  (the game page holds the `cozy-bo1-playing` lock), and then nothing is downloaded that would pass the limit. One room at a
  time downloads (`cozy-bo1-keeping`), so two open rooms cannot throw out each other's map. Saves and settings are kept elsewhere and never touched.

Each Multiplayer match is also saved to the arcade profile (see below) when the game returns to its menus, and saved again
if the game writes its numbers late. A match that ended before anyone scored is not saved.

The page's `window.__cozyPerf` adds the Black Ops engine's own numbers to the shared contract, and reports null for whatever an
older build does not export: `viewangles` as `[pitch, yaw]`, `alive` (Zombies only) and `health`, the raw counters of
`rex_bo1_probe` (`session`), `rex_webgpu_health` (`gpu`) and `rex_web_io_stat` (`io`). No build reports `position` yet.
`backend/arcade/bo1_web/perf.mjs` builds it.

`hitches()` lists the frames of 25 ms or more since `resetWindow()`, each with a `cause`, the map, round and view, and how long
the page itself was busy (`loaf_ms`), with the script that took longest (`loaf_script`; the engine shows as `blob`). Time that a
long animation frame spent waiting for the GPU does not count. `hitchSummary()` groups them by cause and adds the worst five; `snapshot()` carries it as
`hitch_summary`. Builds that export `rex_webgpu_hitch_read` name the cause themselves. For older builds the page compares the
engine's counters around each slow frame, which is less exact: it can miss one late picture between two refreshes, reports
null for `textures_uploaded`, `swap_wait_ms` and the fields from `worker_busy_ms` on, and may blame shaders that compiled in the background.

The lobby offers no Play while the player's Fridge has no Black Ops library. The page takes game files from Fridge only.

## Battlefront rooms

The host's browser runs the battle. `backend/arcade/openbf_rooms.py` keeps the lobby (`/arcade/openbf/rooms`) and
`openbf_relay.py` only forwards datagrams, so nobody can join until the host's game has loaded.

- **Going in:** the host's **Play** starts a new match (`/start`). Every player's Play then holds their seat for 15 minutes
  (`/launch`) and opens the game with their display name, cut to the 10 ASCII characters the engine takes. Guests in the
  lobby go in on their own once the host is connected to the relay, and again after the host presses Play here again. The
  site does not see battles the host starts inside the game, so guests press Play for those. They can also press it sooner.
  Quick Play joins only a battle whose host is connected, or your own.
- **Kick and ban:** opening or polling a room does not bring a kicked player back. **Join again** (`POST /rooms/{code}/join`)
  does, a minute after the kick at the earliest. A ban lasts as long as the room. Modern Warfare 3 and Black Ops rooms work the same way.
  Modern Warfare Remastered rooms do too, but have no ban.
- **Versions:** players on different engine builds cannot play together. The host's `/launch` stores the SHA-256 of
  `web/openbf/pkg/game_bg.wasm` from the active package, and `compatible` compares it with the package active now, as far
  as the API process has loaded it. Opening the game loads it, so the guest's own `/launch` is the last check. Quick Play
  skips a room that differs, and its page says why until the host presses Play again.
- **Downloads between releases:** `pkg/game_bg.wasm` and `pkg/game.js` redirect from the launch ticket to
  `/arcade/b/{sha256}`. Browsers keep both for a year, so a release that leaves them alone costs players no download.
  `cozy-openbf.js` stays at the launch address, because it imports `cozy-session.mjs`, `cozy-range-stream.mjs` and
  `cozy-sha256.mjs` by relative paths, and Commons serves those only there (`PAGE_FILES` in `matches.py`).
- **Downloads before Play:** `openbfPreload.jsx` embeds `/arcade/openbf/web/preload` (`cozy_openbf_preload.html`) hidden,
  a second after a map is picked. It puts the map's files in the same browser store (`openbf/`) as `cozy-openbf.js` in
  the `arcade-games` repository, so change the two together. It checks every file's SHA-256, leaves 512 MB free, and
  leaves files over 96 MB to the game.
  - It stops when any tab holds a game lock (`openbf:{user}`), and takes that lock itself only to move a finished file
    in. The lobby removes the frame before it opens the game.
  - `POST /arcade/openbf/preload` mints its address. The ticket in it has the scope `preload`, lasts 30 minutes, and only
    lists, warms and reads the member's own map files. Every other use of a launch ticket refuses it.
  - Only desktop Chromium does this, and not with data saver on or over mobile data. Other browsers give a page inside
    another one its own store.
- **Restarts:** rooms live in the API process's memory. A backend restart or deploy closes every Battlefront, Modern
  Warfare 3 and Black Ops room and ends its match, so avoid one while people play.

## Mouse sensitivity

Every shooter uses Counter-Strike's numbers: at 1.0, one raw mouse count turns the view 0.022 degrees from the hip. The
lobbies share one setting (`MouseSetting.jsx`, `mouse.js`). It is kept in the browser and, through
`web-profiles/shooters`, on the player's account, and it goes to the game as `cs_sens` (0.05 to 10). A lobby only shows and
sends it once its game is in `MOUSE_GAMES`, so add a game there after the version that reads `cs_sens` is live.

The game page reads it through the shared helper, served beside `cozy-match.mjs`:

```js
const { createCsSens, createCarry } = await import(new URL('cozy-cs-sens.mjs', document.baseURI));
const sens = createCsSens({ game: 'mw2', before: { value: old.mouseSensitivity, usual: 1, scale: 5 } });
applyToEngine(sens.get() / 5);         // each game converts to its own unit
applyToEngine(sens.set(slider.value) / 5); // the page's slider, or a change in the game's own menu
```

A change made in the game stays until the lobby sends a different number. `before` moves a game's older setting over and
can go once players have moved. `createCarry` is only for an engine that takes whole counts.

## Shared browser-game helpers (`game_web/`)

Alongside `cozy-match.mjs`, `cozy-after-match.mjs`, and `cozy-cs-sens.mjs`, `backend/arcade/game_web/` serves shared
zero-dependency runtime helpers to every shooter (all served on `/arcade/`, `/arcade/w/{ticket}/`, and `/arcade/s/{code}/`
with `Cross-Origin-Resource-Policy: same-origin`):

- `cozy-sha256.mjs` hashes complete buffers with `sha256Hex` using Web Crypto when available. Use `createSha256`
  for incremental updates and `hashFile` to read a file in chunks.
- `cozy-range-stream.mjs` exports `fetchWithRetry`, `pauseFor` and `openResumableStream`. Pass the expected byte
  count as `size`. The `connect` callback receives `{ received, headers, signal }`. Forward the signal to fetch so
  cancellation stops pending requests. Verify a checksum with the default `etag: 'match'` or with `etag: 'ignore'`.
  Use `etag: 'strong'` to require a matching strong ETag for resumption.
- `cozy-session.mjs` reads web profiles, formats byte counts and converts base64. `captureProfileToken` can read
  a saved fragment while removing `profile` only from the live URL. Pass `storage: () => window.localStorage` so a
  blocked storage getter cannot prevent URL cleanup.
- `cozy-quality.mjs`: shared quality, physical-pixel sizing, and scaling (`auto`, `performance`, `balanced`, `high`).
  `auto` picks `performance` (downscaled up to 720p / 75% with sharpening) on laptops, iGPUs and phones, `balanced` on
  masked Safari `"Apple GPU"` / mid-range GPUs (and never downgrades unknown desktop NVIDIA/AMD/Radeon GPUs to
  `performance` just because `dpr >= 2`), and `high` (native up to 4K `3840x2160` at up to 3x DPR) on high-end discrete
  GPUs and desktop architectures (`lovelace`, `ada`, `blackwell`, `hopper`, `ampere`, `turing`, `rdna`, `navi`) even when
  WebGPU `adapter.info.description` is blank. Exports `createQuality`, `computeCanvasSize`, `detectGpuTier`,
  `detectWebGlRenderer` (preferring `UNMASKED_RENDERER_WEBGL`), `observePhysicalSize` (`devicePixelContentBoxSize` with
  Safari fallback), `createDrsController` (hitch-immune, VSync-safe discrete-step DRS with exponential backoff and a
  two-failure ceiling cap cleared on `reset()`), `SGSR1_WGSL` (1-pass Qualcomm SGSR v1 WGSL port, BSD-3-Clause; verify
  on a real WebGPU device with off/CAS/SGSR shots and GPU timing before enabling in a game), `CAS_WGSL`, and
  `createUpscaleBlit` / `createCasBlit`.
- `cozy-pointer-lock.mjs`: `createPointerLock(canvas)` deduplicates concurrent `request()` calls, requests
  `{ unadjustedMovement: true }` with Safari-safe cached fallback **only** on `NotSupportedError` (never retrying on
  user/browser refusal), tracks Chromium's ~1.3 s post-Esc cooldown (`cooldownRemainingMs`), drops first-frame post-lock
  mouse spikes (`filterDelta`), exposes opt-in fullscreen `lockKeyboard`/`unlockKeyboard` (never locks `Escape` by
  default), patches `canvas.requestPointerLock`, and suppresses the acquiring click only when lock actually succeeded.
- `cozy-perf.mjs`: `createCozyPerf(game)` implements the canonical `window.__cozyPerf` contract (`avgMs`, `onePctLowMs`,
  `workP50Ms`, `workP99Ms`, `map`, `engine`, `recordWork(ms)` O(1) ring buffer, and `resetWindow()` resetting `frames`
  to `0`) for both rAF and engine/worker-pushed frame deltas without fabricating missing metrics.
- `cozy-frame-drops.mjs`: `createFrameDrops({ columns, judge })` keeps a match's worst 20 slow frames (over 25 ms and
  well over the recent median, or over twice it) with the 30 frames before and 10 after each, and totals the time lost by
  cause for the whole match. A PC that is always slow shows as `steadySlowSeconds`, not as drops. The game names its columns and judges each cause; what it could not measure is `NaN` and reads back as `null`.
- `cozy-perf-report.mjs`: `createPerfReports({ game, token }).send(report, 'match' | 'closed')` sends one small
  [performance report](#performance-reports) in the background; `next()` starts the next match's.
- `cozy-relay.mjs`: `createArcadeRelay()` connects to `projects/arcade-relay/` over HTTP/3 WebTransport unreliable
  datagrams (spilling oversized `ipv4_12` frames onto fire-and-forget unidirectional streams) and automatically falls
  back to WebSocket within `<=1.5 s` (or immediately on Safari/iOS). Opt-in behind `ARCADE_WT_RELAY_URL` +
  `ARCADE_RELAY_TICKET_SECRET`.

## Self-hosted games

`ARCADE_EXTERNAL_GAMES_JSON` lists games that run on their own server. Opening
one sends a signed ticket to its `sso_path` (`external_services.py`):

- Key accounts on `sub`, the Commons user id. Nothing else in the ticket is
  permanent.
- `handle` is unique at the time of the ticket. `displayName` is the real name.
- `username` is the account name the player's launches used before migration
  0116, or `cozy_` and part of the user id for later players. It never changes,
  so a server that keys accounts on it works until it is updated.
- `legacyUsername` is the same value for a server that moves each account to its
  `sub`, or empty when another player may have used that name. Before releasing
  such a server, decide those by hand: list `arcade_profiles` rows with
  `legacy_launch_shared`, and set it to false for the person whose account it is.

`POST /arcade/external/{service_id}/members` returns the same four fields for
everyone with a Commons profile, so a game can cast members as characters. The
body is a `ticket` signed like the [Fridge request](cozy-fridge/TECH.md#hosted-game-servers)
with the purpose `members`.

With `avatar_path` set, a game shares its characters: the arcade profile, home
card and leaderboards show `<url><avatar_path>/<key>.png`, where the key is the
first 32 hex digits of HMAC-SHA256(secret, `avatar:<sub>`). A 404 falls back to
the player's photo or tile.

## Performance reports

Every game reports why its frames were slow, for signed-in players, once per match and again when the page is hidden or
closed. `backend/arcade/performance.py` takes the report, signed like a match result, at `performance/{uuid}` under the
page's own `/arcade/w/{ticket}/` or `/arcade/s/{code}/`. The public `/track/events` route refuses the arcade.

**A game needs no code for this.** `cozy-perf-auto.mjs` watches the page from outside:

| Pages | How it gets there |
| --- | --- |
| Web games (kids, Modern Warfare, Battlefront, Pokémon and new ones) | The server adds it to the end of `index.html` |
| Flash games and Tetris Friends | `frame.js` loads it after the movie, from the launch's `reports` |
| Black Ops | A script tag in its own page, which reports to `/arcade/performance/{uuid}` and names no package |
| Halo | It stops at once, because Halo measures more itself (`__cozyPerf.frameDrops`) and sends its own report |

MWR and Minecraft run in their own clients, outside these pages, and are not covered.

It names these causes: `script` and `layout` (Chrome's own account of a frame over 50 ms, with the file and function),
`page_work` (the page was busy), `loading` (a download ended in that frame), `window_change` (resized or lost focus),
`outside_page` (the page was idle, so the graphics card, the browser or the PC) and `unknown`. It costs about 0.03 ms of
the page's time per frame on an M2 MacBook Air.

Chrome draws a covered game about once a second while the page still counts as visible, for example behind a panel. Two or
more such frames in a row are kept out of the frame rate, the 1% low and the time lost, and show as `throttledSeconds`.
A single long frame is a real freeze and still counts.

A game that knows more about its own frames sends a richer report itself:

```js
const { createPerfReports } = await import(new URL('cozy-perf-report.mjs', document.baseURI));
const reports = createPerfReports({ game: 'halo-ce', token: profileToken });
reports.send({ map, mode, versions, summary, causes, columns, moments, load, settings, screen, browser, gpu, errors });
reports.next();                                                   // the next match gets its own report
```

- **Holds:** numbers and short names only: the summary, the time lost by cause, the five worst moments with the frames next
  to each, load times, versions, settings, screen, browser and graphics card. The server adds the package from the launch.
- **Never holds:** chat, typed text, player names, room codes or addresses. A field not in the format is refused, and links
  and long tokens are cut out of error texts. The row names the account, so a slow PC can be told from a slow map.
- **Limits:** 16 KiB, 10 a minute and 200 a day per player. A match's later report replaces its earlier one. A failed one is dropped.
- **Not from automation:** a browser with `navigator.webdriver` set sends neither these reports nor the load reports below, and
  keeps what a person's visit saved there to report later. A check that reads them, such as `cozy perf slo --live`, turns that flag off.
- **Kept:** 30 days, as `arcade.performance` in `analytics_events`. Old ones are deleted when a new one arrives, at most once an hour,
  together with old `arcade.load` rows.
- **Read by:** admins, on the analytics page or with the agent tool `arcade_performance`.
- **Checked by:** `scripts/test-perf-platform.sh`, which runs these tests, the Fridge wait tests and the Kids Arcade load run in
  headless Chrome.

### Loads and photo codes

How long a game takes to open, and what went wrong when it did not, is a second kind of report. `/arcade/kids` sends one per
shelf and game load, and `/arcade`, `/arcade/bo1` and `/arcade/openbf` send one per launch, to
`POST /arcade/telemetry/load`, for signed-in players.

- **One trace per load.** Every request of a load carries `X-Request-ID: cz-<trace>-<n>`, and the report names the trace
  and the last id, so a report leads to the API's own log lines.
- **Photo codes.** A load that is stuck or failed shows `CZ-XXXX-XXXX · 14:02 UTC · build 5a7d1c7` next to **Try again**,
  and so does a page whose code did not download. The page makes the code itself, so it works without a network.
  `cozy perf code CZ-XXXX-XXXX` ([CLI](../packages/cozy-cli/README.md)) reads it back.
- **Screenshots.** In every shared web build, incident QR codes carry the photo code, UTC time and build. The photo code
  identifies the stage and error even offline. In Kids, tap the corner code to copy launch timings, checks and browser details.
- **A frame that never comes.** On 2026-12-27 every new frame in one Safari tab stayed blank until the page was loaded again.
  Kids now reports it, loads the page again by itself at most every 5 minutes, and comes back to the game.
- **A silent frame.** If the frame loads without a startup message, Kids can check the game page again on the API origin.
  A refusal triggers one fresh ticket while the loading screen stays up. A successful check only proves that the later
  request worked. The browser may have received an error on the first request.
- **What happened before it.** A failure report to the perf inbox carries the error, the stack, the file that did not come, the
  last 12 steps and the kind of device. `cozy-load.js` notes the steps inside a game's page and Kids notes its own, from the tap on. They
  stay in memory until a load fails. A child sees none of it.
- **Without a network** a failure waits in `localStorage` for up to 24 hours, and goes when the network is back or on the next visit, with the
  same photo code.
- **A game that vanished.** iOS closes a page that needs too much memory without telling it. While a game is on the screen, Kids keeps a
  note in `cozy-kids-playing`, renewed every 15 seconds. Leaving, hiding or closing the page takes it back. If the note is still there on
  the next visit, Kids reports the game as `killed`, with how long it was played. A crash of the browser or an empty battery looks the same.
- **Someone is told.** With ntfy configured, online failures on these screens [page the team](../projects/perf/README.md#the-pager). A game that opens as its own page,
  and the Halo and Modern Warfare lobbies, do not report their failures yet.
- **Build.** The web image writes its commit into `<meta name="cozy-build">` in `index.html`. A local build has none, so its
  stamp shows the bundle hash and its report leaves the build out.
- **Read by:** admins, at `GET /arcade/telemetry/load` with `game`, `trace`, `build`, `days` and `limit`, or with `cozy perf inbox`.

- **Second copy.** With `VITE_PERF_INGEST_URL` set, the same facts also go to the [perf inbox](../projects/perf/README.md), which groups them
  into issues and does not need the VPS. It also gets loads of people signed out and pages whose code did not download.

### Compressed package files

The API makes `.gz`, `.zst` and `.br` copies of a package's scripts and wasm after it unpacks one. An archive may bring its own, named after the
file, such as `files/<digest>.zst`. Each is expanded and compared with its file first. One that differs, or belongs to no file, is dropped, and the
API makes its own.

### Find and fix a slow game

1. Ask an agent, for example "Halo felt choppy last night". It calls `arcade_performance(game="halo-ce", days=1, only_mine=true)`.
2. The answer ranks the causes by the time they cost, then the maps and graphics cards. `newest` and `worst` hold report ids.
3. `arcade_performance(report_id=…)` gives that visit's slowest moments, frame by frame.
4. A day or so after a package goes live, call `arcade_performance()`. `slower_since_last_package` names each game that lost at
   least 1.5 times and 100 ms a minute more, or whose 1% low fell by over 15%. It compares only maps and graphics cards that both
   packages were played on, and needs 3 reports from each. With fewer it says so instead of guessing.

## Match results and the player profile

Any shooter can save its matches to the player's account. `backend/arcade/matches.py` holds the format, the routes and
the profile; migration `0114_dice_arcade_match_results.sql` holds one row per player and match.

A game page imports the saver that sits next to its own files. It makes the match id, sends the profile token the page
already holds, and keeps a result in the browser until the account has it:

```js
const { createMatches } = await import(new URL('cozy-match.mjs', document.baseURI)); // '/arcade/cozy-match.mjs' for Black Ops
const matches = createMatches({ game: 'mw2', token: profileToken });
matches.flush();                                                  // results that did not arrive last time
const match = matches.start({ mode: 'war', map: 'mp_dome', room }); // when play begins; room is optional
match.update({ kills: 6, deaths: 2 });                            // optional, so a closed tab still counts
const saved = await match.end({ result: 'won', score: 7500, kills: 21, deaths: 9, extras: { assists: 4, streak: 6 } });
const { recent, best_by_map } = await matches.history();
```

`saved` is the server's `{ match, rank }`, `{ refused: reason }` when the server will never take the result, or `null` when
the player is signed out or the save is still waiting. No call rejects except `history`. Calling `update` or `end` again
replaces the numbers under the same id.

| Field | Value |
| --- | --- |
| `game` | `bo1`, `mw2` (Modern Warfare 3), `halo-ce` or `openbf` |
| `mode`, `map` | The ids the game's rooms use, such as `tdm` and `mp_nuked`. Zombies is `zclassic` or `zdoa`. Also `campaign` for Halo and Battlefront, `galactic` and `xl` for Battlefront |
| `started_at`, `ended_at` | ISO times with a zone. Without `ended_at` the match ends at the time of the save |
| `result` | `won`, `lost`, `draw`, or nothing for a game nobody wins |
| `score`, `kills`, `deaths` | Whole numbers, or nothing when the game does not know |
| `room` | The room code, if there was one |
| `extras` | Up to 16 more facts, 4 KB in all: numbers (kept to 4 decimals), booleans or text up to 64 characters |

Extras with a label in the shared panel are `round`, `assists`, `headshots`, `streak`, `revives`, `downs`, `points`,
`captures` and `xp`. `round` also decides the best match on a map; other games use the score, then the kills. So the game
page saves a Battlefront mission that was not won without a `score`: a better score in a lost try would otherwise hide the
win from `best_by_map`, and the lobby would stop marking the mission as done.

- **Where:** `PUT /arcade/matches/{uuid}` and `GET /arcade/matches?game=` on the API host take a Commons session or an
  `x-profile-token`. Launched and shared pages use `matches/{uuid}` and `matches` under their own `/arcade/w/{ticket}/` or
  `/arcade/s/{code}/`, always with the token.
- **Limits:** 8 KiB per save, 300 new matches a day per player, a match of at most a day that ended within 30 days.
- **Trust:** the account comes from the session or token. The numbers come from the player's browser and can be faked, so
  no page may call them verified. The server fills `room_players` when the room it knows has this player, map and mode. For
  Halo that includes the people each player says share their screen.
  `reported_by` is `server` only for results saved by server code through `save_result`, and a browser cannot replace those.
- **Rank:** Black Ops Multiplayer and Modern Warfare 3 keep their rank in their own save, and nothing here copies it. Other
  games get a level worked out from their saved matches each time: 50 XP a match, 150 a win and 10 a kill.
- **Profile:** `/arcade/profile` (`ArcadeProfile.jsx`) reads `GET /arcade/player` (Commons session): a summary per game,
  recent matches and Tetris standings. `savedRanks.js` adds the ranks kept in the Black Ops and Modern Warfare 3 saves. A
  new game needs a `Title` in `matches.py`; `BEST_EXTRAS` there lists the extras whose best value the profile gets.

`cozy-after-match.mjs`, served beside the saver, is the shared panel for the end of a match:

```js
const after = createAfterMatch({ signedIn: matches.signedIn, onAgain: nextMatch, onLobby: backToLobby });
after.show(facts);                  // result, numbers and "Saving…"
after.open({ seconds: 30 });        // or { waitingFor: 'Waiting for the host' }
after.show(facts, { saved });       // adds the level and where it was saved; pass `rank` if the game has its own
```

The panel goes into `root` (the page body by default), or into the full-screen element while there is one. It takes the
focus and keeps new key presses from the game. Key releases still reach the page, but a game that ignores keys while its
canvas has no focus must let go of held keys itself.

What the panel does is the same in every game. How it looks belongs to the game, which passes a `theme` from its own page:

```js
createAfterMatch({ ...options, theme: { css: MY_LOOK, art: myCanvas } });
```

- `css` comes after the shared rules. Set the `--after-*` properties on `.cozy-after` first (accent, box, text, line,
  button, radius, fonts); `[data-result="won"]`, `"lost"` and `"draw"` give each ending its own look.
- `art` is one element behind the panel, such as a canvas the game draws from files the player already loaded.
- `show(facts, { rows, title, news, saved })` chooses the numbers and the words. `news` is a line under the title, and `saved`
  may be a sentence that says why a match was not saved.
- `show(facts, { board })` lists every player by team: `{ title, line, columns, teams: [{ name, note, ours, players: [{ name,
  tag, me, cells }] }] }`. A cell is a number, a text, or `{ value, best }` to light up the best in its column.
- `onLeave` adds a third button, and `offer({ note, again, lobby })` changes the line and the labels while the panel is up.

Kills, deaths and score fit any shooter, so they should not be the main thing a player reads. `show` takes what made this
match this game's own:

```js
after.show(facts, {
  news: 'You took the last command post with 12 reinforcements left.',
  highlights: [{ label: 'Command posts taken', value: 4, best: true }], // three or four; `best` marks a personal best
  feature: battleGraph,                                                 // one element, such as a canvas
  rows: [['Kills / deaths', '14 / 9']],                                 // the ordinary numbers, small and below
});
```

`show(facts, { awards: [{ label, winner, mine }] })` lists the match's own prizes, such as the original game's end-of-round
awards, with who won each. `mine` marks the player's own.

Show only what the engine recorded in that match. Leave out a highlight that is zero or unknown.

Keep game names and game art out of the shared file.

## Emulator save vault

Members who dump and patch their own cartridges can keep their saves in Cozy Commons. `/arcade/saves` (`ArcadeSaves.jsx`)
shows them, and Manic EMU on iOS syncs with them. `backend/arcade/save_vault.py` holds the store, `vault_routes.py` the
routes, `handheld.py` the browser player's routes, `pokemon_saves.py` the [Pokémon web game's](#pokémon-progress-between-devices),
`gen3_save.py` the save reader, and migrations
`0115_dice_arcade_save_vault.sql`, `0117_dice_arcade_vault_roms.sql`, `0119_dice_arcade_browser_play.sql`,
`0120_dice_arcade_save_carry_over.sql`, `0122_dice_arcade_device_saves.sql` and `0123_dice_arcade_game_saves.sql` the tables.

- **Adding a game:** the player picks a dump and, if it needs one, a `.ups`, `.bps` or `.ips` patch. `romPatch.js` applies it in
  the browser and checks the result (`.ips` has no checksum). The page sends 2 MiB parts to `PUT /arcade/vault/uploads/{id}`,
  because the proxy ends any request after 60 seconds, then `POST /arcade/vault/games` checks the sha256 and the cartridge
  header. It takes `.gba`, `.gbc`, `.gb` and `.nds`. Limits are 32 MB a game, because the bucket takes files up to 40 MiB, 10 games a player and 8 uploads at once. Parts wait on the API's disk, so a deploy ends an
  upload. Game files are in Storage for now, with Matthew's approval, because Fridge cannot take a browser upload yet. They
  are not end-to-end encrypted, only the player can download them, and nothing shares them.
- **Games from Fridge:** ROMs in the player's own Cozy Fridge also show up, never from a library shared with them, except that a [test account](test-accounts.md) sees its owner's. Publish `.gba`, `.gbc`,
  `.gb` or `.nds` files with `--app arcade --label roms` (or `roms-...`). Files can be up to 64 MiB, or 512 MiB for
  Nintendo DS, so a larger DS game plays from here. A game is its ROM's sha256, so a new patch version is a new
  game. Its saves stay after the ROM leaves Fridge.
- **Pictures:** a `.png`, `.jpg` or `.webp` of up to 2 MiB in the same `roms` libraries, or in one of its own such as `roms-covers`, is the cover of the game with
  the same name. Case, region tags in brackets, version numbers and the words Pokemon and Version do not count. The newest library wins. The Saves page, the
  browser player and Manic EMU show it, and only the player can read it. Manic asks for it outside `/arcade`, at `/assets/romm/resources/cozy/`, with its device password.
  Never put a publisher's art in Git or a package.
- **Manic EMU:** its RomM setting takes the server `<api>/arcade/vault/romm`, any username, and a device password from the page.
  Only the RomM calls Manic makes exist here. It needs Manic Premium, and in version 2.1.0 the player pushes and pulls by hand.
  Only games downloaded from this server sync.
- **History:** every battery save is its own file, apart from browser autosaves (below) and what a full vault drops. The game's *current* save is the one devices load.
  `GET .../api/saves` returns only that one.
- **On hold:** a push does not become current when it is blank, when the current save has a
  Generation 3 save counter and the push has none, or has the same trainer without a higher counter, or when the phone missed
  the current save. It goes into the history, and the page asks the player. The counter covers FireRed, Emerald and hacks that
  keep their save layout, such as Radical Red. Sending a save the vault already has changes nothing.
- **What a phone has:** for each game the vault remembers the last current save a device sent or loaded, and the last save it
  sent. A push is held when the current save is neither, until that device loads the current save or the player chooses the held
  one. The first push from a device that never sent or loaded a save for that game is held only if the current save has no
  counter. A device that loads a save and then loses it on the way counts as having it. After rolling the API back to before
  0122 and forward again, empty `arcade_vault_device_saves`, because the old code does not update it.
- **Restore:** the chosen save becomes current with a new time, so devices see it as newest.
- **Carry over:** `POST /arcade/vault/games/{id}/saves/carry-over` copies another same-platform game's current save to become this game's current save (leaving the old game untouched and keeping any previous current save in this game's history). Blank saves are refused and copying identical bytes twice adds nothing. The page sends the current save it showed, and if another has arrived since, that one stays current and the copy waits in the history. Uploaded ROMs record their 4-character `cartridge_code` when present so the Saves page lists those games first. Hacks of one game share a code, so only a similar name is called a likely earlier version.
- **Save states:** the last one for each name is kept, 20 a game. They only work in the emulator that made them.
- **Limits:** 1 MiB a save (8 MiB and 1 KiB for Nintendo DS), 8 MiB a state, 300 new saves a day. Before
  compression there is 512 MiB for saves from phones and the Saves page (about 4,000 Game Boy Advance saves), 256 MiB for
  saves from the browser player, and 512 MiB for states.
- **A full space:** a new save drops the newest one that is not current from the fullest day of one game, in its own space
  only. So the browser never drops or blocks a phone's save, nor a phone the browser's. Saves on hold can be dropped too. A
  long day in a full space keeps its first saves, the current one and the one before it. A browser save that a phone or the
  Saves page also sends moves to the phone's space, if it fits.
- **A stolen device password:** a flood drops its own saves before older ones, even from the same day. It can still fill the
  phone's space with junk that is current in many games. Then it can push out saves that are not current, and new phone saves
  get 507. Remove the device, then choose a real save in those games. Spread over many games, a flood can also reach a real
  day that is fuller than each of its own.
- **Storage:** Saves are in Storage and not Fridge because a phone needs them at once and the API cannot write to Fridge.
- **Passwords:** 10 devices a player. Only a hash is stored, the page shows a password once, and removing the device stops it at
  once. A device password reaches only the RomM routes, and signing out of Cozy Commons does not end it.

### Reading Generation 3 party and PC boxes

Each Generation 3 save row on `/arcade/saves` shows a **Pokemon** button (`SaveBoxes.jsx`) when the vault recognised a
Generation 3 save counter and full 128 KiB battery save. Opening it downloads that save's bytes in the browser and lazily
loads `gen3Boxes.js` and `gen3Species.js` to display the player's party, PC boxes, and species/nickname search (for example
"Box 3, row 2, slot 4"). It is read-only and never modifies saves or bundles game sprites or logos.

- **Format references (written clean-room from specs and headers):**
  - Bulbapedia: *Save data structure (Generation III)*, *Pokémon data structure (Generation III)*, *Pokémon data substructures
    (Generation III)*, and *Character encoding (Generation III)* (CC BY-NC-SA 2.5 documentation reference).
  - `pret/pokefirered` and `pret/pokeemerald`: vanilla FireRed/LeafGreen and Emerald `SaveBlock1`, `SaveBlock2`, `PokemonStorage`,
    checksum section sizes, and English `charmap.txt`.
  - `Skeli789/Complete-Fire-Red-Upgrade` (CFRU; non-commercial source read for format layout only, no code copied): `src/save.c`,
    `src/pokemon_storage_system.c`, `include/new/pokemon_storage_system.h`, `include/pokemon.h`, and `bytereplacement`.
  - `Skeli789/Dynamic-Pokemon-Expansion` (`include/species.h`, WTFPL-2.0) and `Zannael/PUSE` (`backend/data/games/radical-red-4.1/pokemon.txt`,
    `species_growth_rates.json`, and `backend/data/profiles/radical-red-4.1.json`, MIT): Radical Red 4.1 species IDs (1–1375),
    growth rates, and verified layout cross-check. Its item list, in `gen3Items.js`, matches the one in `radicalred-savehack`.
- **CFRU facts proven directly from source:**
  - `src/save.c` expands `SECTOR_DATA_SIZE` from `0xF80` (3,968) to `0xFF0` (4,080), sets checksum lengths to `0xF24` (sec 0),
    `0xD98` (sec 4), `0x450` (sec 13), and `0xFF0` (all others), stores parasite data in the unchecked tails of sectors 0, 4,
    and 13, and writes expanded RAM across physical sectors 30 and 31 (`SAVE_BLOCK_PARASITE + 0xEC4`).
  - `bytereplacement` (`##Decryption##`) and `include/pokemon.h` disable substructure shuffling (`GetSubstruct` forced to order 0)
    and XOR encryption (`EncryptBoxMon` / `DecryptBoxMon` NOPped), storing party Pokémon unencrypted (100 bytes) with `u16 backupSpecies`
    at `0x1C` instead of a checksum.
  - `include/new/pokemon_storage_system.h` and `src/pokemon_storage_system.c` pack 25 PC boxes of 30 `CompressedPokemon` records
    (58 bytes each, unencrypted, no per-Pokémon checksum): Boxes 1–19 in logical sections 5–13, Boxes 20–22 in physical sectors
    30–31 (`[30, 2828..4080)` and `[31, 0..3968)`), Boxes 23–24 in logical sections 2–3 (`[2, 3864..4080)` and `[3, 0..3264)`),
    Box 25 in logical section 0 (`[0, 176..1916)`), and box names in section 13 starting at `0x3C4` (forward for Boxes 1–14,
    backward for Boxes 15–25).
- **Assumptions not tested against a real Radical Red save here:**
  - Synthetic saves alone were used in tests because no commercial ROM or player save is kept in this public repository.
  - Radical Red 4.1 is assumed to keep the standard `0x08012025` sector signature, the CFRU box pointer table above, the
    shiny threshold `< 8`, and `PID % 25` nature (corroborated by PUSE's Radical Red 4.1 ROM audit, not independently tested on a
    real save dump here). Earlier Radical Red versions or other CFRU hacks with custom signatures, different species ID tables,
    or custom box pointer relocations may mislabel high species IDs or return "Cannot read this save."

### Playing in the browser

The `handheld` web bundle plays Game Boy, Game Boy Color, Game Boy Advance and Nintendo DS games. The Saves page shows Play
only while the installed package has it. It opens like every web bundle, with two more values:
`#fridge_api=...&vault_api=/arcade/w/{ticket}/arcade/handheld/vault&game=<vault game id>`. Every request needs the launch
ticket in the path and the launch's `#profile=` token in an `X-Profile-Token` header, both for `handheld` and the same
player. Anything else gets 401, so a logged or copied `vault_api` address opens nothing by itself. The player host strips
`Authorization` but not this header. `fridge_api` still needs only the ticket, as for every web bundle.

| Request under `vault_api` | Answer |
| --- | --- |
| `GET /games` | `{fridge, games: [{id, name, platform, sha256, bytes, playable, save, cover}]}`. `platform` is `gb`, `gbc`, `gba` or `nds`. `cover` is null, or changes with the picture. `save` is `{id, sha256, created_at}` or null. `fridge: false` means Cozy Fridge did not answer, so its games are not playable now |
| `GET /games/{id}/rom` | The game file. `Range` works for a game in Fridge. A game added on the page ignores it and answers 200 with the whole file |
| `GET /games/{id}/cover` | The player's own picture for the game. 404 when there is none, 503 while Fridge fetches it |
| `GET /games/{id}/save` | The current save, with its id in `X-Cozy-Save`. 404 when there is none |
| `PUT /games/{id}/save?based_on=<save id or 0>` | Raw save bytes. `{save, current}`. Add `&chosen=true` when the player picked this save |
| `POST /renew` | `{vault_api, fridge_api, expires_at}` with a new ticket |

- **`based_on`** is the last save id the page loaded or was given. If another save is current, the push is kept on hold and
  `current` is false. While a game has no current save, for example because its first one was blank, any `based_on` is fine. The database checks this under the player's lock, so of two pushes from one start only the first
  becomes current. Blank and older saves are held too, as from a phone. Sending the same bytes again adds nothing. When
  `based_on` is the current save, bytes from the history become current again.
- **`chosen=true`** is the answer to "which one do you want to continue from". It makes the save current even if its counter is
  lower, but only while `based_on` is still the current save.
- **Autosaves:** a game may write its save every few seconds. A push from the same launch replaces its own last push for 10
  minutes, so steady play adds at most 6 saves an hour. Saves with a Generation 3 counter are all kept, and a save from
  a phone, the Saves page or another launch is never replaced. The browser can use 200 of the 300 daily saves, so a phone can
  always push. More than 20 pushes a minute get 429.
- **Tickets** last 24 hours. A page left open longer calls `/renew` before that, for up to 7 days after the launch. A
  new ticket never outlasts the profile token. After that the save waits on the device until the player opens the game from Arcade again.
- **Removed members:** `/renew` first checks that the account exists and is not banned. If it cannot check, it answers 503.
  Deleting an account deletes its games and saves from the database at once, so an open page finds nothing. Nothing deletes
  the files, which stay in Storage. A banned member's open page can still read and save until its ticket ends, at most 24 hours. Signing out
  of Cozy Commons does not close an open player page, which can read and save for up to 7 days after its launch. Phones are separate: a device password works until the device is
  removed or the account is deleted, also after a ban. Files already on a device stay there.
- **Rollback:** once a player has a Nintendo DS game, an API from before 0119 fails on their whole list, so fix problems by
  rolling forward.

Files are gzipped in the private `arcade-packages` bucket under `save-vault/{user}/`. Delta has no open sync, so its players
download and upload `.sav` files on the page.

### Pokémon progress between devices

The `pokemon-gen1` web bundle keeps its progress in the same vault, under
`#vault_api=/arcade/w/{ticket}/arcade/pokemon-gen1/vault`. It needs the launch ticket and the profile token, as above.

| Request under `vault_api` | Answer |
| --- | --- |
| `GET /games` | `{games: [{id, slot, save}]}`, always with the slots `red`, `blue`, `yellow`, `firered` and `explore`. `save` is `{id, sha256, created_at}` or null |
| `GET /games/{id}/save` | The current progress, with its id in `X-Cozy-Save`. 404 when there is none |
| `PUT /games/{id}/save?based_on=<save id or 0>` | One slot's progress, up to 4 MiB. `{save, current}`. Add `&chosen=true` when the player picked it |
| `POST /renew` | `{vault_api, fridge_api, expires_at}` with a new ticket |

- **Format:** JSON with `cozyG1R: 2` and `game: <slot>`. The API reads `about.trainer` and `about.play_seconds` for the Saves
  page and stores the rest unread. Anything else gets 422. It holds progress only, never game files.
- **Slots:** each is a vault game on the platform `g1r`, made on the first `GET /games`. The Saves page lists a slot once it has
  progress, and can restore or download it but not upload to it. RomM devices and the `handheld` player never see these games.
- **Two devices with newer progress:** `based_on` keeps both, as above, and the game asks which one to continue.

## Modern Warfare 3 rooms

`backend/arcade/mw3_rooms.py` adds `/arcade/mw3/rooms` on the OpenBF room hub: the same membership, tickets, kick, ban
and host grace, with its own settings (map, mode, 0 to 10 bots, easy, normal or hard bots) and limits (`MW3_MAX_ROOMS`, default 8, and
`MW3_MAX_PLAYERS`, default 8). Room codes start with `mw3-`, which is how `/arcade/relay/{code}` picks the hub.

**Play** opens the `mw2` web bundle with the settings in the query and the relay seat in the hash. The host's page runs
the match and its bots. A guest's page loads the host's map from the guest's own files and joins, in any order; no game
file crosses the relay. XP and unlocks save through the bundle's `profile` route.

The game page joins the relay only after its map has loaded. The Modern Warfare 3 and Black Ops lobbies therefore call
`POST /rooms/{code}/launch` on **Play**, which holds that player's seat for 15 minutes or until they connect.

`GET /arcade/mw3/meta` lists Dome, Seatown and Hardhat for everyone, and each Modern Warfare 2 map whose `mp_*.ff` is in
one of the player's own `mw2-*` Fridge libraries (checked at most every 30 seconds). A converted Modern Warfare 2 map
keeps its textures in `iw_mw2_<map>.iwd`, which only that map opens.

`/arcade/mw2/:code?` is `Mw2Lobby.jsx`, backed by the Xbox 360 TU6 `mw2mp` WebGPU port (`/arcade/mw2/web/`),
`backend/arcade/mw2_rooms.py` (`/arcade/mw2/rooms`, `mw2-` room codes, `mw2t.` System Link WebSocket relay at
`/arcade/mw2/relay/{code}`), and `backend/arcade/mw2_fridge.py` (`mw2f.`-scoped Cozy Fridge streaming for
`mw2-web`, `mw2-game`, `mw2-tu6`, and `mw2-360` libraries). Legacy IW4L Fridge map discovery (`arcade/fridge_maps.py`)
excludes those Xbox 360 labels so `/arcade/mw3` stays isolated on PC maps (`mw2-maps`, `mw2-iw5-*`, `mw2-2009-*`).
The Modern Warfare 2 home card (`mw2-maps`) links directly to `/arcade/mw2` and polls `/arcade/mw2/rooms`. Modern
Warfare 3 (`/arcade/mw3/:code?`) stays on `Mw3Lobby.jsx` and the legacy `mw2` web bundle and saves.

The Modern Warfare 2 lobby caches the selected map before Play. It embeds `/arcade/mw2/web/preload`
(`cozy_mw2_preload.html`) hidden, which downloads the engine and the map's files into the browser caches that the game
page reads. Only Commons pages may frame it, it never runs the game, and it reports nothing but sizes to the lobby. The
lobby skips it on phones, with data saver on, and outside Chromium, and removes it when a match starts. The game page
itself keeps `frame-ancestors 'none'`. When every file is already local, it also steps through the menus faster.

The page calls `POST /arcade/mw3/warm` a second after a map is picked, so the player's Fridge files start thawing
before Play. The game page keeps what it downloads in the browser, so later loads read from disk.

The page shows the level, next unlock and weapon choice from `GET /arcade/web-profiles/mw2`. `mw3Progress.js` repeats
the game's rules (XP per level, weapon and killstreak unlocks), so change both together. Picking a weapon writes
`primary` to `save/profile.json` and keeps the saved XP. The match still refuses a weapon the player has not unlocked.

## Verification and remaining work

Focused backend tests cover route authentication, encoded movie sessions,
record redaction and frame policy. Real PostgreSQL/PostgREST tests exercise
migration-created tables, profile persistence without a storage-path variable, per-user and per-tab isolation,
overlapping callbacks, expired capabilities and denied cross-owner writes.
The same database tests verify service-role access, blocked browser roles,
private bucket creation and package metadata persistence. Package object
upload/download calls use an in-memory Storage test double locally; the live
Storage HTTP service is not part of the local harness.

The local browser smoke run uses a synthetic Commons identity with the real
database adapter. It loads the corrected Sprint package, plays to top-out and
persists the neutral run record through PostgREST. All observed game requests
stay on the local API origin. A live Google sign-in is not part of that harness.

The focused frontend build passes. A full local application build is blocked
by the reused environment's missing `three` dependency. A clean dependency
install encountered existing lockfile hash mismatches, which were not bypassed.

The prepared private package was imported through a real Commons admin account on 2026-11-28. Hosted Sprint playback was observed in Chrome. Hosted run saving remains unverified.

Catalog proof (2026-11-29, local): a disposable Postgres 17 and PostgREST with
all migrations, the real Arcade routes behind the player-origin guard (page on
`127.0.0.1:8877`, player on `localhost:8877`), a directory standing in for the
Storage bucket and a synthetic signed-in admin. A package built from the private
archive held all three games in 1,536 files (29.1 MB compressed, 53 MB
expanded), within the existing limits. `arcade-publish.py` published it in about
3.4 s; publishing it again reported `created: false` and left one version row;
a damaged archive got 400 and the active version stayed. Headless Chromium then
played each game to top-out: Sprint, Marathon and Battle (against the built-in
AI) each logged in, started and saved a complete run with its neutral metrics,
and every movie, asset, player and game API request went to the pinned
`/arcade/v/{digest}/` root on the player origin, none elsewhere. A second Battle
opened with the rank and stars the first had saved. With a Sprint game running
on version B, version A was published and activated; the game kept loading from
and calling B and saved its run. Opponent-level selection remains
unimplemented; live Battle between players is bead arcade-1nv.9.

Rooms and relay tests (`projects/commons/backend/tests/test_arcade_rooms.py`) run two or more clients per room through the real socket route: matches start together, reliable messages are ordered, acknowledged and deduplicated, snapshots replace, rooms are isolated, and frame, payload and rate limits, grace expiry, replacement, resume replay and a reopened page reclaiming its seat are enforced. Launch capabilities come from a test double; their database lookup is the existing `Store.session`. The stream tests cover frames split across messages and several frames in one, the hello deadline against trickled bytes, bad and encrypted capabilities, a room shared by a text and a stream client, resume, malformed frames and the shared limits.

Restart verification: a local Chromium run played the original Sprint movie to top-out, observed the server acknowledgement, focused Play again, restarted with Enter and loaded a new player session. This flow used synthetic authentication and an in-memory run store; database persistence is covered separately. The existing blocked blob-worker warning and two console 404 messages remain. No CSP permission was added.

## Web bundles and secret shareable short links

A package manifest (version 3) can also carry asset-free standalone WebGL/WASM bundles (`"kind": "web_bundle"`, `"web_root": "web/<game_id>/"`, `"entry": "web/<game_id>/index.html"`), such as the open-source OpenCE WebGL 2 engine for Halo: Combat Evolved. Players supply their own media locally in browser OPFS storage; no copyrighted game files are stored or served.

- **Kids shelf and star tree:** four large games are the landmarks of the meadow (`PLACES` in `kidsArt.jsx`) and the rest ride the train. Games named in `RESTING` in `kidsTrain.js` stay published and keep a child's progress, but leave the shelf. A game reports a child's star total with `postMessage({type: 'cozy-kids-world', points})`; `kidsStars.js` keeps the highest total on the device and the tree in the meadow grows on every fifth star.
- **Kids shelf:** a game in the `Kids` group may set `"age_band"` to `"toddler"` (made for ages 1½ to 3) or `"older"`. The Parent Corner age setting on `/arcade/kids` filters by it; a game without one counts as older. When a web bundle loads, the shelf posts `{type: "cozy-mute", muted}` to it, and the game must follow that setting. The shelf is a meadow: games listed in `PLACES` (`kidsArt.jsx`) get their own spot, and every other Kids game rides the train, with its cover in the wagon unless `TOYS` has art for it. The last game list is kept in `localStorage` so repeat visits show it before the API answers.
- **One loading screen for every game:** the game's own picture fills with colour as its files arrive, with its colours, its words, a percentage, a slow message and Try again.
  - `game_loading.py` puts it first in each web game's page, so it shows before anything of the game has arrived. It lists the files the page starts with, and `cozy-load.js` counts them. A game needs no code for this, and the screen leaves once the game has drawn three frames.
  - A game that loads more by itself says so: `<meta name="cozy-load" content="14">` (how much comes later, against 1 for its files), then `cozyLoad.plan({engine: 3, world: 6})`, `cozyLoad.step('engine', 0.4, 'Starting the engine')`, `cozyLoad.ready()` or `cozyLoad.fail('Why')`. `cozyLoad.again(...)` brings it back for a second load. Progress never goes back, and a step that cannot count its work moves by how long it took last time.
  - Colours and words are in `game_web/cozy-load-themes.json`. A game without a line there still gets its picture and plain words.
  - `/arcade/kids` and the Flash cabinet draw the same screen (`GameLoading.jsx`) from the messages `cozy-game-progress`, `cozy-game-ready` and `cozy-game-failed`. `frame.js` sends them for Flash games.
  - While a child waits there is a meadow to play in, at once for Pokémon and after 3.5 seconds for other games. `cozy-toy.mjs` is the whole toy, and both screens mount it. It is for ages 1 to 4: every touch does something kind, and nothing is asked, scored or wrong. Words come from the Cozy Kids word list, in the language saved in `peekaboo-lang`, and holding the badge changes it. The device's own voices speak them, and `cozy-kids-muted` keeps it quiet. A failed load puts it away for the reason and Try again.
  - Halo, Battlefront and Modern Warfare draw their own until their page has that `<meta>`. Black Ops has its own page.
- **Kids games stay on the device, across releases too:** `kids_files.py` moves the scripts, styles and voice clips a Kids page starts with to `/arcade/b/{sha256}.{ext}`, so a new release downloads only the files it changed.
  - An import map sends each moved module's own imports on. The page's entry module (`game.js`) stays at `/arcade/v/{digest}/assets/`, so browsers without import maps still work. So does any script that uses `import.meta`, `import()` or `currentScript`.
  - `/arcade/b/` serves only files of Kids games and the two Battlefront engine files in a loaded or active package. Everything else needs its package version.
  - `cozy-kids-boost.js` keeps voice clips in `CacheStorage`. The chosen language comes first, and the others wait until it is complete. Once per release, a page of the active version drops the clips missing from `/arcade/v/{digest}/cozy-kids-voices.json`. Before each one it asks `/arcade/v/{digest}/cozy-kids-active` whether its version is still active, and stops if a newer one has gone live.
  - The shelf preloads the scripts most games share through a hidden frame, `/arcade/w/kids-warm`, because Safari has no `rel=prefetch`.
- **Leaving a Kids game:** the shelf always shows Home, also while it waits for a game to answer, and Try again once that is slow. An open game has its own history entry, so Back returns to the shelf. With the hold-to-exit lock on, Back keeps a running game open and says to hold Home.
- **Who can play Kids games:** every signed-in account. Only games that read a player's Fridge files, such as Pokémon, need sharing, on `/fridge?view=sharing`.
- **Unlisted by default:** `web_bundle` entries are excluded from the Flash/Rstris catalog endpoints (`/arcade/package`, `/arcade/guest/catalog`) and cannot be launched through Ruffle `/arcade/sessions`.
- **Admin share management (API origin only, verified Commons admins):**
  - `POST /arcade/web-shares` (or MCP tool `arcade_create_web_share`) mints a 16-character URL-safe capability code (96 bits of OS entropy) pinned to a package version digest with a bounded TTL (`1..8760` hours, default `168`), returning `https://<player-origin>/arcade/s/{code}/` once.
  - `GET /arcade/web-shares` (or `arcade_list_web_shares`) lists active share metadata without ever exposing raw secret codes. Only SHA-256 hashes of codes are stored in `arcade-packages/shares/web-shares.json.gz`.
  - `DELETE /arcade/web-shares/{share_id}` (or `arcade_revoke_web_share`) revokes a share immediately; subsequent requests return `404`.
  - Active shares automatically protect their pinned package version during `PackageStore.prune()`.
- **Credential-free isolated playback (player origin only when `ARCADE_PLAYER_ORIGIN` is configured):**
  - `GET /arcade/s/{code}` redirects (`307`) valid codes to `/arcade/s/{code}/` so relative module/WASM paths resolve under the share prefix.
  - `GET /arcade/s/{code}/{asset_path:path}` serves files strictly inside `web/<game_id>/` with `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: same-origin`, `Referrer-Policy: no-referrer`, `Cache-Control: private, no-store`, pre-compressed gzip for `.wasm`/`.js`, and a restrictive CSP enabling WebGL 2, WASM, pthreads workers, OPFS, and WebRTC signaling brokers while blocking third-party scripts.
- **Cozy Fridge game files (every web_bundle game):** a member launch opens with `#profile=<token>&fridge_api=/arcade/w/{ticket}/arcade/<game>/fridge` (a path, so the game resolves it against its own https page even when the API reports an http `launch_url` behind the proxy). The launch ticket is the credential, because the player host strips `Authorization`. `GET /arcade/w/{ticket}/arcade/{game}/fridge/files` lists files, with library paths, from the member's own and shared `app=arcade` libraries labelled `<game>` or `<game>-*`. `GET .../fridge/file/{path}` thaws and streams one, with `Range`. Allowed file types are per game in `arcade/ephemeral_cache.py` (Halo `.map`, OpenBF `.pak`, MW2 `.ff`/`.iwd`/`.cfg`, `pokemon-gen1` `.gb`/`.gbc`/`.gba`/`.pack`, `handheld` `.gb`/`.gbc`/`.gba`/`.nds`). A ticket for one game cannot read another game's files.
- **Ephemeral VPS map data and per-account profile sync:**
  - `GET /arcade/s/{code}/data/maps.json` and `GET /arcade/s/{code}/data/maps/{filename}` stream optional unbacked-up map files staged locally on the VPS under `ARCADE_EPHEMERAL_DATA_DIR/<game_id>/maps` (default `/tmp/cozy-arcade-ephemeral`), gated strictly by a live share code and filename allowlist.
  - Signed-in Commons accounts sync their OPFS `save/` files, `config.toml`, performance preset, and up to 5 named save-state slots via `GET/PUT /arcade/web-profiles/{game_id}`, or via a game-scoped 7-day `wp.<jwt>` token (`POST /arcade/web-profiles/{game_id}/token` → `GET/PUT /arcade/s/{code}/profile`). Blobs are gzip-compressed (`<= 8 MiB`) in private Storage under `web-profiles/{user_id}/{game_id}.json.gz`. The first save of a day (UTC) keeps the profile it replaces under `web-profiles/{user_id}/{game_id}/earlier/`: one copy per day played, for 14 days. There is no restore button; copy the wanted file back over the current one in Storage.

## Tailnet staging

A private copy of Arcade on a tailnet, for playing with test accounts
and two-player rooms. It runs the production backend and frontend images built
from `main`, against its own synthetic Supabase project. It never reads or
writes production data or uses production credentials. Everything lives in
`scripts/arcade-staging/`. `<host>` below is the staging machine's tailnet name, `ARCADE_STAGING_TAILNET_HOST`.

| Origin | URL | Serves |
| --- | --- | --- |
| Page | `https://<host>:8453/arcade` | frontend image (nginx, production CSP) plus `/staging/` sign-in |
| Player | `https://<host>:8454` | backend image, player routes only (`ARCADE_PLAYER_ORIGIN`) |
| API | `https://<host>:8455` | backend image, every other route |
| Supabase | `https://<host>:8456` | staging project `cozy-arcade-staging` (auth) |

Tailscale Serve keeps the `Host` header, so one backend container answers
the player and API origins and the player-origin guard separates them as in
production. The four ports are tailnet-only HTTPS Serve entries; Funnel is off.
On the host, the containers listen on loopback: API 8871, page 8872, sign-in
8873, Supabase 56321 (database 56322).

**Sign-in.** Open `https://<host>:8453/staging/` and pick
an account: `matthew` (Commons admin), `ada`, `grace`, `linus`, `katherine`,
`alan` or `barbara`. `/staging/as/<name>?next=/arcade` signs in directly. It is
an ordinary Supabase password grant against the staging project; the
passwords exist only in the host's state file. The page stores the session the
way supabase-js does, so the rest of the site is the production bundle. One
browser profile holds one account; play the second side in a private window
or another browser profile.

The sign-in service and the API container refuse to start unless
`ARCADE_STAGING=1`, every origin is `https://<tailnet host>:<port>`, the
database is the staging project's loopback port, no variable names a
production host, and no `.env.local` is present (`staging_guard.py`). Production
never runs these files.

**Commands** (in WSL, from this checkout):

```bash
python3 scripts/arcade-staging/stack.py setup          # staging Supabase project and host secrets
python3 scripts/arcade-staging/stack.py deploy         # build main's images if main moved, then swap
python3 scripts/arcade-staging/stack.py reset          # Arcade runs, standings and profiles back to the seed
python3 scripts/arcade-staging/stack.py publish PACKAGE.tar.gz
python3 scripts/arcade-staging/stack.py status
python3 -m unittest discover -s scripts/arcade-staging  # the guard's tests
```

**Agents.** `play.mjs` drives the real page in headless Chromium:

```bash
node scripts/arcade-staging/play.mjs open --as ada --game sprint
node scripts/arcade-staging/play.mjs sprint --as ada            # plays to the end, checks the saved run
node scripts/arcade-staging/play.mjs room --as ada --with grace # live Battle room through its join link
```

Set `ARCADE_STAGING_PLAYWRIGHT` to a `playwright` or `playwright-core`
package directory when it is not resolvable, and `ARCADE_STAGING_OUT` for
screenshots and the JSON log.

**Auto-deploy.** A host scheduler runs `deploy.py` every 15 minutes at low
priority. It skips the pass while the host's player-active marker is fresh. It
first calls `stack.py refresh origin/main` to fast-forward a clean staging
checkout (tracked branch or detached `HEAD`) and re-runs once if
`scripts/arcade-staging/` changed. It then fast-forwards a clean arcade-games
`main` and, when it moved, builds the package with `sdk/release.py` and
publishes it through `/arcade/package` as the staging admin. Finally it runs
`stack.py deploy origin/main`, which builds both images for a new `main` and
swaps the containers. If the new build fails its health checks, the
previous build is started again. Only the current and previous builds and
packages are kept. `deployed.json` (WSL state) and `watchdog.json` (host
state) record the SHAs; `watchdog.json` has `lag: true` when either deployment
is behind its `origin/main` or the pass failed.
