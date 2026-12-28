# Cozy Commons

A public monorepo for community projects amongst our friends.

[cozycommons.dev](https://cozycommons.dev)

> **Public repo & public container images:** This repository and its four GHCR
> images (`ghcr.io/cozycommons/commons-backend`, `commons-web`,
> `commons-compute`, and `commons-crowdset`) are **public**. Never put secrets,
> credentials, private hostnames, or private game assets in Git, Dockerfiles, or
> build arguments. Runtime secrets belong only in Coolify (`is_buildtime=false`),
> never in GitHub Actions image builds (enforced on every PR by
> `test_publish_commons_images_forbids_secret_build_args`). Images built from
> private repositories remain private.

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
- **[Courtside](docs/cozy-courtside.md)** — a self-hosted fantasy basketball lab, developed in its own repository.
- **[Workout](projects/workout/README.md)** — workout planning, active sessions, and exercise history.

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

Coolify runs the shared frontend (`projects/commons/web/Dockerfile`, port 80),
backend (`projects/commons/backend/Dockerfile`, port 8000), Compute
(`projects/commons/backend/compute/Dockerfile`, port 8011), and Crowdset
(`projects/commons/backend/crowdset/Dockerfile`, port 8010) from `main`.
[`.github/workflows/publish-commons-images.yml`](.github/workflows/publish-commons-images.yml)
also publishes public, secret-free container images for all four services to
GHCR (`ghcr.io/cozycommons/commons-{backend,web,compute,crowdset}`) with
automatic version pruning (`main` + 10 latest `sha-*` tags). GitHub required PR
checks gate changes to `main`.

Environment variables are configured per application in Coolify. The backend runs
database migrations before starting. Crowdset has a separate hosted service.
See the [deployment guide](docs/deployment.md) and
[Crowdset hosting setup](docs/crowdset/README.md#hosted-test-configuration) for details.

The [Apps portal](docs/apps/README.md) provides sign-in and access management for
Cloudflare-hosted apps, including Workout.
