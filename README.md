# Cozy Commons

A monorepo for community projects amongst our friends — [cozycommons.dev](https://cozycommons.dev).

## Projects

- **[Dice](docs/dice-feature-map.md)** — live scoring, tournaments, player ratings, and predictions.
- **[Crowdset](docs/crowdset/README.md)** — combine friends’ concert recordings into synchronized video and audio mixes.
- **[Cozy Trips](docs/cozy-trips.md)** — shared trip expenses, balances, and repayments.
- **[Beli](docs/beli.md)** — restaurant recommendations and bookmarks, including finds from Instagram.
- **[Partiful](docs/partiful.md)** — access to friends’ hosted, RSVP’d, and invited events.
- **[Resy](projects/commons/backend/resy/)** — restaurant search, availability, and reservations.
- **[ESPN Fantasy](projects/commons/backend/espn/)** — league stats, rosters, and opt-in lineup automation.
- **[Maple Telemetry](docs/maple-telemetry.md)** — per-user MapleStory Classic EXP telemetry.
- **[Cozy Bikes](docs/cozy-bikes.md)** — wait at a full Citi Bike dock or ride to the next one.
- **[VITAL occupancy](docs/cozy-vital.md)** — live VITAL Brooklyn headcount and weekly baseline.
- **[Sous vide](docs/cozy-sous-vide.md)** & **[Cozy Chefs](docs/cozy-chefs.md)** — bath times, oven roasts, and reverse sears.
- **[Workout](projects/workout/README.md)** — lifting, run, and Muay Thai tracker ([Cozy App](docs/apps/COZY-APP.md)).
- **[Courtside](docs/cozy-courtside.md)** — self-hosted fantasy basketball lab and guarded autopilot.
- **[Smart Home](docs/smart-home-floor-plan-agent-guide.md)** & **[Cozy CLI](projects/cozy/README.md)** — apartment control surface, layout studio, and `cozy` CLI (`uv tool install --from "git+https://github.com/cozycommons/cc.git#subdirectory=projects/cozy" cozy-cli`).

## Layout & Deployment

- `projects/commons/{web,backend}/` — shared Vite + React frontend and FastAPI backend (Coolify deploys from `main`).
- `projects/` — standalone Cozy Apps ([manifest](infra/apps/edge/apps.json)), clients, and CLIs.
- `packages/`, `infra/`, `scripts/`, `docs/` — design system, SDK, hosting/Supabase config, tooling, and [repository map](docs/repository-map.md).

See [deployment](docs/deployment.md), [Cozy Apps](docs/apps/COZY-APP.md), and [Apps hosting](docs/apps/HOSTING.md).
