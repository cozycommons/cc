# Repository map

Where each feature's code, routes and documentation live. [AGENTS.md](../AGENTS.md) has the rules and commands.

## Shared app: `projects/commons/`

- `web/`: Vite + React home, Dice at `/dice`, Trips at `/trips` and the other shared features, one folder per feature
  in `src/`. `src/projects/projectCatalog.js` lists the apps on the home shelves and in the header's projects menu.
- `backend/`: FastAPI API with Dice routes under `/dice`, Trips under `/trips`, and the other integrations.
- `backend/app_runtime/`: Cozy Apps registry, sign-in and directory. [Apps hosting](apps/HOSTING.md) covers the manager
  and portal proxy in `infra/apps/hosted/`.

| Feature | Backend (`projects/commons/backend/`) | Pages | Doc |
| --- | --- | --- | --- |
| Factory Admin | `admin/factory.py` at `/admin/factory`, tools in `cc_mcp/factory_admin.py` | `/admin?section=factory` | [Factory Admin](mcp/README.md#factory-admin) |
| Arcade | `arcade/` at `/arcade` | `/arcade` | [Cozy Arcade](cozy-arcade.md) |
| Beli | `ig_logger/sinks/beli/` at `/beli`, MCP at `/beli/mcp` | | [Beli](beli.md) |
| Bikes | `bikes/` at `/bikes` | `/bikes` | [Cozy Bikes](cozy-bikes.md) |
| Chefs compatibility | `chefs/` at `/chefs` | `/chefs` redirects to the standalone app | [Cozy Chefs](cozy-chefs.md) |
| Instagram logger | `ig_logger/` at `/ig-logger` | | [Beli](beli.md) |
| Smart Home | `smart_home/` at `/smart-home` | `/smart-home`, `/smart-home/simulator` | [Standalone app](../projects/smart-home/README.md) |
| Sous vide compute | `sousvide/` at `/sousvide` | [`chefs.cozycommons.dev/chefs/sousvide`](https://chefs.cozycommons.dev/chefs/sousvide) | [Sous vide](cozy-sous-vide.md) |
| Sprint Start | | `/sprint`, in `web/src/sprint` | |
| Tape | `coach/` | [`/tape`](https://cozycommons.dev/tape), in `web/src/coach` | [Tape](tape-architecture.md) |

### Arcade

- `/arcade/cousin-game` redirects to [Rhino Rush](https://rhino-rush.cozycommons.dev), a standalone Cozy App in `projects/rhino-rush/`.

- This repo owns the public `/arcade` shell (`projects/commons/web/src/arcade/`), auth components
  (`ArcadeAccount`, `SignInGate`, `useArcadeSession`), profiles, run history, multiplayer rooms
  (`rooms.py`, on by default; `ARCADE_ROOMS=off` disables it), and package registry
  (`arcade_package_versions`). Game binaries, mods, cover art, and third-party assets stay outside
  this public repo.
- Games integrate in three ways: (1) versioned private Flash/Ruffle packages registered via
  `scripts/arcade-publish.py`, (2) standalone SSO-authenticated game services launched with signed
  Commons tickets, and (3) lobby-launched web/WebGPU bundles backed by player-owned Cozy Fridge
  libraries (see [Cozy Arcade](cozy-arcade.md)). Black Ops 1 (`/arcade/bo1`, `bo1_fridge.py`,
  `bo1_rooms.py`, `bo1_relay.py`) and Modern Warfare 2 Xbox 360 TU6 (`/arcade/mw2`, `mw2_fridge.py`,
  `mw2_rooms.py`, `mw2_web/`) serve WebGPU host shells backed by chunked Cozy Fridge streaming and
  System Link WebSocket relays, while `/arcade/mw3` remains on `mw3_rooms.py` and `Mw3Lobby.jsx`.
  Battlefront (`/arcade/openbf`, `openbf_rooms.py`, `openbf_relay.py`) downloads the picked map from its lobby
  through a hidden page (`openbf_web/`).
- `toolchain/` decompiles and rebuilds untrusted SWFs in a disposable sandbox container, run as compute jobs
  ([toolchain](cozy-arcade-toolchain.md)).
- Tailnet staging (`scripts/arcade-staging/`) uses synthetic accounts and data only: page `https://<host>:8453/arcade`,
  player `https://<host>:8454`, API `https://<host>:8455`, sign-in at `/staging/`. `<host>` is
  `ARCADE_STAGING_TAILNET_HOST`. See [Tailnet staging](cozy-arcade.md#tailnet-staging).
- Hosted browser-game shells expose the dependency-free `window.__cozyPerf`, so external benchmarks can measure them
  over a URL without coupling this repo to a private one. The contract is `{ game, ready, bootMs, opfsMountMs,
  wasmCompileMs, playableMs, frames, avgFps, p50Ms, p99Ms, onePctLowFps, maxMs, hitchesOver16, errors, snapshot(),
  resetWindow() }`. MW2 also adds `serverStats` (null when unavailable).

### Bikes

| Module in `bikes/` | Role |
| --- | --- |
| `ingest.py`, `model.py` | Offline, on the DuckDB lockfile `requirements-bikes.txt` |
| `routes.py` | `/bikes/live`, `/bikes/weather`, `/bikes/wait`, `/bikes/options`, `/bikes/plan`, `/bikes/wait-or-ride`, from the committed `wait_model.json`, `day_profiles.json.gz` and live GBFS |
| `conditions.py` | Applies live weather (Open-Meteo) and holidays to the rates, and words the riding weather |
| `weather_history.py` | Stores observed and modeled hourly weather for the fit |
| `recorder.py` | Logs live status (stdlib only) |
| `places.py` | Address and place search at `/bikes/places`, from the committed OpenStreetMap index `places.tsv.gz`, which it also builds offline |
| `basemap.py`, `render.py` | Build the OpenStreetMap street tiles in `map/`, served at `/bikes/map/`, and draw them into `/bikes/map.png` |

### Sous vide and Chefs

| Module | Role |
| --- | --- |
| `sousvide/model.py` | Heat conduction through the steak (stdlib only) |
| `sousvide/thermal.py` | Shared v2 surface heat and moisture balance for Chefs, sous vide and the 2-D reference |
| `sousvide/calibrate.py` | Fits the model's constants to a probe log or many finished cooks |
| `sousvide/routes.py` | `/sousvide/plan`, `/sousvide/forecast`, `/sousvide/calibrate`, `/sousvide/tune`, and the calendar alarm `/sousvide/alarm.ics` |
| `sousvide/bridge.py`, `sousvide/selfhost.py` | Self-hosted home server: page, planner and live probe readings on one port. The public API never mounts it. |
| `sousvide/experiments/` | Offline 2-D solver and sweeps behind the planner's rules (stdlib only, not imported by the API) |
| `chefs/roast.py` | Plans reverse sears and oven roasts on the sous vide model, and fits an oven's coefficient to probe logs |
| `chefs/store.py` | A signed-in cook's logged cooks (`chefs_cooks`, migration 0099) |
| `chefs/routes.py` | `/chefs/roast/plan`, `/chefs/roast/forecast`, `/chefs/roast/tune`, `/chefs/cooks` |

`projects/commons/web/src/chefs/frozen.js` plans a steak from frozen in the browser at `/chefs/frozen`, and `fish.js` a whole roast fish at `/chefs/fish`. Both are the poke game in `PokeGame.jsx`, which `poke.js` re-times from each thermometer reading. Neither has an API.

`/chefs/science` shows the sources and model limits.

## Standalone projects: `projects/`

| Directory | What it is |
| --- | --- |
| `arcade-relay/` | Shared Go WebTransport (HTTP/3 UDP/443) + WebSocket (TCP/443) mixed-room datagram relay sidecar for BO1 (`ipv4_12`), OpenBF, and MW3 (`peer16`) ([README](../projects/arcade-relay/README.md)) |
| `arcade-rooms/` | [Live Arcade rooms and co-op signaling](../projects/arcade-rooms/README.md): a public Worker with SQLite Durable Objects at `arcade-rooms.cozycommons.dev`, apart from the edge and the VPS. Off until the API has its address and secret; `projects/commons/backend/arcade/rooms_worker.py` is the API's side |
| `chefs/` | [Cozy Chefs](https://chefs.cozycommons.dev), public Cozy App with a browser oven solver, user-scoped cook storage in a singleton SQLite Durable Object, and Canvas ([README](../projects/chefs/README.md)) |
| `chat/` | [Cozy Chat](../projects/chat/README.md) |
| `coach-client/` | [Tape's](tape-architecture.md) replay importer, read-only Source node and Tape Client app. Build the shared viewer with `npm --prefix projects/commons/web run build:tape-local`. Keep game packages, personal match data and keys outside Git. |
| `colorful/` | [Colorful](https://colorful.cozycommons.dev): private Cozy App film recipe & LUT studio for Ricoh GR IV/III and Fujifilm X100V/X with GRKit v1.6.0 `RECIPES.TXT`, GR IV Web Bluetooth, bidirectional Ricoh↔Fuji translation, Skin/Sky physics scoring, and Tape-style local dual-build ([README](../projects/colorful/README.md)) |
| `cozy-mahjong/` | [Cozy Mahjong engine](../projects/cozy-mahjong/README.md): Hong Kong Mahjong rules in Rust and Wasm, with bots, a coach, puzzles and the training code for its network ([rules](../projects/cozy-mahjong/RULES_SPEC.md)). The game itself runs on Cozy Arcade |
| `espn-connector/` | Browser extension that connects ESPN to Commons ([ESPN](espn.md)) |
| `fridge/` | The Go `fridge` CLI for Cozy Fridge, encrypted tiered storage: each member's Google Drive is the freezer, the VPS is a capped hot tier and relay, and members share by read or copy grants ([product](cozy-fridge/PRODUCT.md), [technical](cozy-fridge/TECH.md)) |
| `home-bridge/` | [Smart Home bridge](../projects/home-bridge/README.md): a Python script for a trusted computer at home that sends Home Assistant or simulated readings out and carries out permitted commands |
| `loop/` | [Loop](../projects/loop/README.md) |
| `maple/` | [Maple](../projects/maple/README.md): MapleStory training telemetry, a public Cozy App with one SQLite Durable Object. The live data stays in the shared API's `maple/` until its cutover ([Maple Telemetry](maple-telemetry.md)) |
| `maple-shipper/` | [Maple EXP Shipper](../projects/maple-shipper/README.md) |
| `monopoly-deal/` | [Monopoly Deal engine](../projects/monopoly-deal/README.md): pure-Rust dual-ruleset Classic & No Mercy engine, 6-format Neural AI + opponent-reply search, WASM Coach/Watch-AI API, and Suphx CUDA training suite ([strategy guide](../projects/monopoly-deal/STRATEGY_GUIDE.md)) |
| `move/` | [Cozy Move](https://move.cozycommons.dev): private Cozy App for minimalist strength, deterministic morning tendon check-ins, hands-free sprints, and opt-in Commons observe sharing in a singleton SQLite Durable Object ([README](../projects/move/README.md)) |
| `perf/` | [Perf inbox](../projects/perf/README.md): load problems grouped into issues, a private Cozy App with one SQLite Durable Object. Its read-only agent tools are in `projects/commons/backend/perf_mcp/` |
| `ping/` | [Minimal Cozy App canary and starter](../projects/ping/README.md) |
| `remote/` | [Browser console gateway](../projects/remote/README.md) |
| `rhino-rush/` | [Rhino Rush](https://rhino-rush.cozycommons.dev), a public 3D parkour game with keyboard and touch controls: a Cozy App with its models and audio in Workers Static Assets and recent runs in a singleton SQLite Durable Object ([README](../projects/rhino-rush/README.md)) |
| `smart-home/` | [Smart Home](../projects/smart-home/README.md), a public Cozy App with user-scoped homes in a singleton SQLite Durable Object. It bundles the pages from `projects/commons/web/src/smart-home/`, and the shared API keeps serving `/smart-home` until its data moves |
| `sprout/` | [Cantonese and Taiwan Mandarin practice](../projects/sprout/README.md), a Cozy App with user-scoped storage in a singleton SQLite Durable Object and a separate speech broker |
| `starfall-brawl/` | [Two-player platform fighter](../projects/starfall-brawl/README.md) at `https://starfall-brawl.cozycommons.dev`: a public Cozy App with a singleton SQLite Durable Object for match stats |
| `tetris-engine/` | [Rust and WebAssembly rules kernel, placement search and move explanations](../projects/tetris-engine/README.md) for Tetris Friends battles and TETRA LEAGUE Season 2. A library with no UI; the Arcade coach and its drills run it in a worker |
| `vital/` | VITAL Brooklyn occupancy at `https://vital.cozycommons.dev`: a public Cozy App with a singleton SQLite Durable Object for the live headcount and a bundled weekly baseline ([doc](cozy-vital.md)) |
| `vpn/` | [Cozy VPN](../projects/vpn/README.md) |
| `workout/` | [Reference Cozy App](../projects/workout/README.md): Cloudflare Workers + Static Assets, one SQLite Durable Object per signed-in user, with WebMCP and Remote MCP (`projects/commons/backend/workout_mcp/`). Blueprint: [Cozy Apps](apps/COZY-APP.md) |

Courtside, the self-hosted fantasy basketball lab, lives in a standalone repository ([pointer](cozy-courtside.md)).

## Shared packages and infrastructure

- `packages/design-system/`: shared design styles and explorations. `packages/cozy-app/`: [Cozy App SDK](apps/SDK.md).
- `packages/apartment-3d/`: [3D apartment renderer](../packages/apartment-3d/README.md) used by Floor Planner and Smart Home. Its tests are in
  `projects/commons/web/src/apartment-3d/`.
- `packages/cozy-perf/`: [load tracking and photo codes](../packages/cozy-perf/README.md), used by `projects/commons/web/src/perf/`
  and `projects/commons/backend/cozy_perf/`.
- [Cozy CLI](../packages/cozy-cli/README.md) in `packages/cozy-cli/` provides `cozy auth`, `cozy arcade` and `cozy perf`.
  `projects/commons/backend/cli_auth/` serves device approval and revocable keys at `/cli`.
  Manage them on `/account`. Admins preview stored Arcade versions at `/arcade?v=<digest>`.
- `infra/apps/edge/`: shared Cloudflare ingress Worker and the [Cozy App manifest](../infra/apps/edge/apps.json).
- `infra/apps/perf-ingest/`: [public Worker](../infra/apps/perf-ingest/README.md) that takes perf events and answers `cozy perf`, apart from the edge and the VPS.
- `infra/api-egress/`: [outbound access](api-egress.md) for the shared API.
- `infra/supabase/`: isolated local Supabase configuration and seed data.
- `scripts/cozy-hibernate.py`: [scale-to-zero](scale-to-zero.md) for Docker stacks on the VPS. `scripts/stack-judge.py` measures their RAM and cold wake.
- `scripts/`: shared development plus project-specific migration and verification tooling.
- `docs/`: product contracts and operational guidance.
