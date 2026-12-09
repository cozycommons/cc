# Ping

Ping is a minimal [Cozy App](../../docs/apps/COZY-APP.md) canary and starter.
It runs at `https://ping.cozycommons.dev` behind the shared edge Worker.
A Vite React page displays the count and latest ping from one SQLite Durable Object.

- `GET /health` checks the Worker.
- `GET /api/ping` reads the counter and latest timestamp.
- `POST /api/ping` increments the counter and records an ISO timestamp.

Run `npm ci --ignore-scripts` and `npm run deploy:check` to verify the app.
Run `npm run build` for a frontend build and a Wrangler dry run.

The [edge manifest](../../infra/apps/edge/apps.json) registers the public app.
The [edge Worker config](../../infra/apps/edge/wrangler.jsonc) supplies its domain and service binding.
