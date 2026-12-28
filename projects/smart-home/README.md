# Smart Home

A public [Cozy App](../../docs/apps/COZY-APP.md) at `smart-home.cozycommons.dev`: see your apartment at a glance, and let
your own [bridge](../home-bridge/README.md) report readings and carry out permitted commands.

- **Storage:** one SQLite Durable Object holds every home. Each table has `owner_user_id`, every query filters on it, and
  the foreign keys include it, so a row cannot belong to another account's home.
- **Pages:** `frontend/` is a small shell around the shared pages in `projects/commons/web/src/smart-home/` and the 3D
  renderer in `packages/apartment-3d/`. `vite.config.ts` replaces three shared modules with Cozy Apps sign-in. The shared
  pages register the WebMCP tools.
- **Why it is separate:** the data belongs to one app and needs no Commons joins, and the work fits the Workers limits.
  The cost is a second home for the feature until the data moves. Until then `cozycommons.dev/smart-home`, its API and the
  MCP tools keep using Postgres, and this app starts empty.

## API

Everything is under `/api/smart-home`, except `GET /health`.

| Route | Caller | Purpose |
| --- | --- | --- |
| `GET /health` | Anyone | `{user, role}`; `user` is null when signed out |
| `GET /state` | Member | Profile, latest snapshot and room summary, with an ETag |
| `PUT /profile` | Member | Name, layout and pins |
| `POST /token/rotate`, `POST /token`, `DELETE /token` | Member | Issue or revoke the connection key; the old one stops at once |
| `GET /home` | Member or agent | Name, readings and freshness; never creates a home |
| `GET /commands`, `POST /commands` | Member or agent | List or queue commands |
| `GET /commands/:id`, `DELETE /commands/:id` | Member or agent | Follow one command, or cancel it while it is queued |
| `POST /ingest` | Bridge | Send a snapshot: 512 KiB, 120 a minute |
| `POST /bridge/sync` | Bridge | Claim commands and report results: 8 KiB, 60 a minute |

Members are verified Commons accounts. Test accounts get 403. Agents, which arrive through Commons MCP, reach only the
routes marked for them. The bridge sends its key in `X-Cozy-Bridge-Token`
([pattern](../../docs/apps/COZY-APP.md#4-connect-a-device-x-cozy-bridge-token)); keys work nowhere else.

Errors are `{detail, code}`. The page shows `detail`. The MCP tools map `code` to their own wording and never repeat `detail`,
so add a new code to `APP_ERRORS` in `projects/commons/backend/smart_home/agent_tools.py`.

## Request budget

Workers Free allows 100,000 Worker requests and 100,000 Durable Object requests a day, shared by every app. Each request
below uses at least one of both.

| Source | Requests a day |
| --- | --- |
| One bridge, polling every 5 seconds (the default here) and sending readings every 30 | About 20,200 |
| The same bridge at 3 seconds | About 31,700 |
| Each page left open, refreshing every 15 seconds | About 5,800 |

- **Watch it** in `/admin` → **Usage**, which shows the account's Cloudflare usage against the daily limits. Check it the day
  after a home moves here.
- **Lower it** with the bridge's `--interval`, up to 60 seconds. Commands expire after 30, so a longer interval misses some.
  Before moving more than a few homes here, replace polling with a hibernating WebSocket.
- **Every request also reaches the VPS.** The edge asks `https://apps.cozycommons.dev/api/internal/edge/authorize` before it
  forwards anything, bridge polls included. The app is therefore down while the Apps manager is, and polling adds the same
  number of requests there. The edge retries that call for up to 2 seconds, so the bridge waits 6 for an answer.

## Develop

```bash
npm ci --ignore-scripts
npm run deploy:check
npx wrangler deploy --dry-run
```

From the repository root, `node scripts/verify-cozy-app.mjs smart-home --role member --state seeded` drives the pages with a
synthetic home.

## Move the data from Postgres

This touches production data, so it needs its own approved task. The edge answers 404 for `/_admin/*`, so use a temporary
private entry point. Both routes need `Authorization: Bearer <MIGRATION_TOKEN>` and `X-Migration-User: <Commons user UUID>`,
and return 404 while the `MIGRATION_TOKEN` secret is unset or wrong.

1. Deploy the app and set `MIGRATION_TOKEN`. Stop the home's bridge and wait 30 seconds for queued commands to expire.
2. Read the account's rows from `smart_home_profiles`, `smart_home_snapshots` and `smart_home_commands`.
3. `POST /_admin/import` with `{"tables": {"smart_home_profiles": [...], "smart_home_snapshots": [...], "smart_home_commands": [...]}}`.
   It writes everything or nothing. Repeating it is safe. It answers 409 rather than replace different or newer data in the
   app, such as a command that has since been claimed, finished or cancelled. Add `"replace": true` only after checking what
   is there, because it can make such a command run again.
4. `GET /_admin/export` and compare it with step 2, row by row.
5. Start the bridge with `COZY_API_URL=https://smart-home.cozycommons.dev`. The key's hash moved too, so the same key works.
6. Set `SMART_HOME_APP_URL=https://smart-home.cozycommons.dev` on the shared API, which sends the MCP tools here. It applies
   to every account, so move them all first. Unset it to go back to Postgres.
7. Remove `MIGRATION_TOKEN`. Keep the Postgres rows until the app has proved itself. They do not receive later changes.
8. Once every home has moved, send people here. In `projects/commons/web`, replace the `/smart-home` routes in `src/App.jsx`
   with a redirect to `https://smart-home.cozycommons.dev` that keeps the path, query and hash, as `/chefs` does, and set
   the Smart Home `href` in `src/projects/projectCatalog.js` to the same address. Until then that page shows the old
   Postgres data. Change the provider `url` in `projects/commons/backend/smart_home/agent_tools.py` in the same pull request.
