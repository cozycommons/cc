# Cozy Commons

A monorepo for community projects amongst our friends.

[cozycommons.dev](https://cozycommons.dev)

## Projects

- **[Dice](docs/dice-feature-map.md)** — live scoring, tournaments, player ratings, and predictions.
- **[Crowdset](docs/crowdset/README.md)** — combine friends’ concert recordings into synchronized video and audio mixes.
- **[Cozy Trips](docs/cozy-trips.md)** — shared trip expenses, balances, and repayments.
- **[Beli](docs/beli.md)** — restaurant recommendations and bookmarks, including finds from Instagram.
- **[Partiful](docs/partiful.md)** — access to friends’ hosted, RSVP’d, and invited events.
- **[Resy](projects/commons/backend/resy/)** — restaurant search, availability, and reservations.
- **[ESPN Fantasy](projects/commons/backend/espn/)** — league stats, rosters, and opt-in lineup automation.
- **[Maple Telemetry](docs/maple-telemetry.md)** — per-user MapleStory Classic EXP telemetry, shipped from the player's machine.
- **[Cozy Bikes](docs/cozy-bikes.md)** — wait at a full Citi Bike dock or ride to the next one, from a year of trips and live docks.
- **[VITAL occupancy](docs/cozy-vital.md)** — how busy VITAL Brooklyn is now, and when it's quiet.
- **[Sous vide](docs/cozy-sous-vide.md)** — bath time for any steak, and what a hotter bath saves.
- **[Cozy Chefs](docs/cozy-chefs.md)** — oven roasts and reverse sears: when to pull, and how far the rest carries it.
- **[Workout](projects/workout/README.md)** — personal lifting, run, and Muay Thai tracker built as a [Cozy App](docs/apps/COZY-APP.md) (Cloudflare Workers + SQLite Durable Objects).
- **[Courtside](docs/cozy-courtside.md)** — a self-hosted fantasy basketball lab: backtest data, forecasts and a guarded autopilot.
- **[Smart Home](docs/smart-home-floor-plan-agent-guide.md)** — interactive apartment control surface, layout studio, and [Cozy CLI](projects/cozy/README.md).

## Cozy CLI

Install `cozy` on any machine with [`uv`](https://docs.astral.sh/uv/) (no PyPI publishing):

```bash
uv tool install --from "git+https://github.com/cozycommons/cc.git#subdirectory=projects/cozy" cozy-cli
```

Then run `cozy home login` (stores a revocable key in your OS Keychain) and `cozy update` to stay current. See [projects/cozy/README.md](projects/cozy/README.md).

## Layout

- `projects/commons/web/` — shared Vite + React web app
- `projects/commons/backend/` — FastAPI services and integrations
- `projects/` — standalone apps and clients alongside the shared Commons app
- `packages/design-system/` — shared design system and visual explorations
- `infra/` — application hosting and API egress configuration
- `infra/supabase/` — local database configuration and seed data
- `scripts/` — development, migration, and verification tooling
- `docs/` — project guides, specs, and operations

## Deployment

The [Cozy App manifest](infra/apps/edge/apps.json) drives Cloudflare Worker
deployments from `main`. See [Cozy Apps architecture](docs/apps/COZY-APP.md)
for app development and [Apps hosting](docs/apps/HOSTING.md) for the
Coolify control plane.

Coolify builds from `cozycommons/cc` on `main`, with separate Dockerfile applications
for the shared frontend (`projects/commons/web/Dockerfile`, port 80) and backend
(`projects/commons/backend/Dockerfile`, port 8000). Push webhooks trigger deployments; watch paths
limit rebuilds to relevant changes. GitHub required PR checks gate changes to `main`.

Environment variables are configured per application in Coolify. The backend runs
database migrations before starting. Crowdset has a separate hosted service.
See the [deployment guide](docs/deployment.md) and
[Crowdset hosting setup](docs/crowdset/README.md#hosted-test-configuration) for details.

The [Apps portal](docs/apps/README.md) provides sign-in and access management for
Cloudflare-hosted apps, including Workout.
