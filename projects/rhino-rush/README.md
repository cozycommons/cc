# Rhino Rush

Rhino Rush is a public 3D parkour game with keyboard and touch controls, at
[rhino-rush.cozycommons.dev](https://rhino-rush.cozycommons.dev). It is a [Cozy App](../../docs/apps/COZY-APP.md):
Workers Static Assets serve the page, Three.js, models and audio, and one SQLite Durable Object keeps recent runs.
The old address, `cozycommons.dev/arcade/cousin-game`, redirects here with only `?scene=`, so
sign-in tokens in an old address never reach this site.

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

Runs are stored without the player. A separate table holds user IDs for the rate limit. Each save, by any player,
deletes the rows older than 10 minutes, so the last ones stay until someone saves again. `POST` answers 409 when `X-Rhino-Account` is not the signed-in account, which happens when
another tab switched accounts.

`GET /api/rhino-rush/health` answers 200 with `{ "user_id": null, "role": "public" }` for a guest or an unverified
identity. The page can then tell a guest from a failed check, which it repeats on the next run, when the browser is back
online or when the page is shown again. `POST /api/rhino-rush/scores` always answers 401 to the same visitors.

## Deploy order

`https://rhino-rush.cozycommons.dev` must work before Commons serves the `/arcade/cousin-game` redirect, or old links
lead to a dead page. One merge to `main` can start these deployments side by side, so hold the Commons rollout or merge
the redirect separately, after step 3.

1. `rhino-rush`, by the [Worker deployment workflow](../../.github/workflows/deploy-workers.yml).
2. `Cozy Commons Apps Pilot` in Coolify, from the same revision. The workflow waits up to 8 minutes for it to load the
   new `infra/apps/edge/apps.json` (`scripts/wait-apps-manifest.py`). On a timeout the edge is not deployed: deploy
   Apps Pilot, then dispatch the workflow with `edge`.
3. `cc-app-edge`, by the same workflow run. Check that `https://rhino-rush.cozycommons.dev/api/rhino-rush/health`
   answers 200 and the game loads.
4. Commons in Coolify, which starts the redirect.

## Commands

Run `npm ci --ignore-scripts`, then:

- `npm run deploy:check` for types, tests and the frontend build.
- `npm run build` for a frontend build and a Wrangler dry run.
- `npx vite` for the game with hot reload and a level picker. It has no API, so it plays as a guest.
- `npm run dev` for the built game and its API on a local Worker.
