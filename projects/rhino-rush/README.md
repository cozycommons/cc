# Rhino Rush

Rhino Rush is a public 3D parkour game with keyboard and touch controls, at
[rhino-rush.cozycommons.dev](https://rhino-rush.cozycommons.dev). It is a [Cozy App](../../docs/apps/COZY-APP.md):
Workers Static Assets serve the page, Three.js, models and audio, and one SQLite Durable Object keeps recent runs.
The old address, `cozycommons.dev/arcade/cousin-game`, redirects here and keeps `?scene=`.

It has its own Worker so that about 9 MB of models and audio stay out of the shared Commons image. The tradeoff is
that Cloudflare does not compress `.glb` files, which nginx did, so a first visit downloads about 2 MB more.

- `frontend/src/CousinGame.jsx` is the page and HUD. `rhino.js` starts the engine, and the other `rhino*.js` files
  are its scenes. [Model credits](frontend/src/rhinoModels.md) covers sources, licenses and compression.
- `frontend/src/runs.js` turns HUD reports into cleared levels. `account.js` handles sign-in and saves the runs.
- `src/worker.ts` is the Worker and `RhinoRushDO`.

## Runs

Anyone can play. When a signed-in player clears a level, the page saves the level, the game's points and the time
with the page in view, retries included. The page reports its own runs, so they are casual records, not a ranking to trust.

| Route | Who | What |
| --- | --- | --- |
| `GET /health` | Anyone | Worker health |
| `GET /api/rhino-rush/health` | Anyone | The caller's own `user_id` and `role`, or `null` and `public` |
| `GET /api/rhino-rush/scores` | Anyone | Totals, the ten best and the ten latest of the last 500 runs. No player is named |
| `POST /api/rhino-rush/scores` | Signed in | Saves `{ level, score, duration_ms }`, up to 1 KiB and 30 runs in 10 minutes |

Runs are stored without the player. A separate table holds user IDs for the rate limit, and each save deletes the
rows older than 10 minutes. `POST` answers 409 when `X-Rhino-Account` is not the signed-in account, which happens when
another tab switched accounts.

## Commands

Run `npm ci --ignore-scripts`, then:

- `npm run deploy:check` for types, tests and the frontend build.
- `npm run build` for a frontend build and a Wrangler dry run.
- `npx vite` for the game with hot reload and a level picker. It has no API, so it plays as a guest.
- `npm run dev` for the built game and its API on a local Worker.
