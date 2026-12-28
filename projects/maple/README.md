# Maple

MapleStory Classic training telemetry at `maple.cozycommons.dev`: EXP and mesos per hour by map, sent from the
player's computer by the [shipper](../maple-shipper/README.md).

A public [Cozy App](../../docs/apps/COZY-APP.md): one private Worker behind the Apps edge with one singleton SQLite
Durable Object, `MapleDO`. It needs no shared Postgres tables, native code or heavy compute, so it does not belong in
the shared API. The tradeoff is that the edge admits people and not telemetry tokens, so the shipper sends its token in
a different header and the old MCP tools need a Commons sign-in once they read from here.

**The live data is still in Commons Postgres.** The shared API ([Maple Telemetry](../../docs/maple-telemetry.md))
stays the default until the cutover below.

## Routes

| Route | Caller | What it does |
| --- | --- | --- |
| `GET /health` | anyone | `{ok: true, app: "maple"}` |
| `GET /api/maple/health` | anyone | `{user, role}` |
| `POST /api/maple/ingest/exp-runs` | shipper | Upserts up to 50 log lines |
| `GET /api/maple/runs?limit=&map=&level=` | signed in | Runs, newest first (25 by default, 200 at most) |
| `GET /api/maple/summary?level=` | signed in | Totals and rates per map, best first, over the newest 5,000 lines |
| `GET /api/maple/me` | signed in, with a telemetry token | The token's account |
| `GET`, `POST /api/maple/tokens` | signed in | Lists tokens; creates one from `{label}` |
| `POST /api/maple/tokens/:id/rotate`, `/revoke` | signed in | Replaces or stops a token; its runs stay |
| `DELETE /api/maple/tokens/:id` | signed in | Deletes the token and every run it sent |
| `GET /_admin/export`, `POST /_admin/import` | operator | Cutover only |

- **Shipper:** `X-Cozy-Bridge-Token: ccm_...`. The edge removes `Authorization`. Only the token's SHA-256 is stored.
  An unknown or revoked token gets 401, a body over 256 KiB 413, and more than 60 uploads a minute 429. Bad lines are
  listed in `rejected` by index and do not stop the others.
- **Signed in:** the user id and role that the edge verified. Every query is limited to accounts with that
  `owner_user_id`. A telemetry token sent beside the sign-in narrows the answer to its account, which must be that
  person's. MCP callers cannot manage tokens. A person can have 10.
- **Run ids** match `projects/commons/backend/maple/logic.py` and the shipper. `tests/parity.json` holds what the Python
  code answers; after changing it, run `python tests/generate-parity.py` here with the backend's environment. One known
  difference: JSON has no integer type in the Worker, so it accepts `37.0` as a level and Python does not.

`deploy:check` also tests the cutover script, so it needs Python 3.11 or newer. Batches stop at 50 lines to stay inside 10 ms of CPU.

## Develop

From this directory, with Node 24:

```sh
npm ci --ignore-scripts
npm run deploy:check
npx wrangler deploy --dry-run
```

`node scripts/verify-cozy-app.mjs maple --state seeded` from the repository root opens it in Chrome with synthetic runs.

## Cutover

Never set `workers_dev` on this Worker: it trusts the user header that the edge adds. The `/_admin/*` routes answer 404
unless `MIGRATION_TOKEN` is set and sent as a bearer token, need `X-Migration-User: <uuid>`, and are blocked by the edge.
Reading production needs its own explicit approval. Move one person at a time.

1. **Prepare.** Deploy this app and the edge, and check `https://maple.cozycommons.dev/health`. In this directory run
   `npx wrangler secret put MIGRATION_TOKEN` with a new random value.
2. **Open a private entry point.** In a folder outside the repository, put this in `wrangler.jsonc`:

   ```json
   {"name": "maple-cutover", "main": "relay.js", "compatibility_date": "2026-12-01",
    "services": [{"binding": "MAPLE", "service": "maple", "remote": true}]}
   ```

   and this in `relay.js`, then run `npx wrangler dev --ip 127.0.0.1 --port 8787` there. Do not deploy it.

   ```js
   export default { fetch: (request, env) => new URL(request.url).pathname.startsWith('/_admin/')
     ? env.MAPLE.fetch(request) : new Response(null, { status: 404 }) };
   ```

3. **Stop the shipper** on the player's computer, so nothing new reaches Postgres:
   `launchctl unload ~/Library/LaunchAgents/com.warnerktsang.maple-shipper.plist`.
4. **Export**, from the repository root, the person's accounts. Accounts made by open onboarding have no `owner_user_id`, so confirm with the
   person which ones are theirs. Keep the file out of Git: it holds token hashes. `MAPLE_DB_URL` needs a role that can
   read both tables.

   ```sh
   umask 077
   read -rs MAPLE_DB_URL && export MAPLE_DB_URL
   read -rs MIGRATION_TOKEN && export MIGRATION_TOKEN
   psql "$MAPLE_DB_URL" -XAtq -v ON_ERROR_STOP=1 -v ids='{<account-uuid>,<account-uuid>}' -o ../maple.json <<'SQL'
   select json_build_object(
     'maple_accounts', (select coalesce(json_agg(a), '[]') from public.maple_accounts a where id = any(:'ids'::uuid[])),
     'maple_exp_runs', (select coalesce(json_agg(r), '[]') from public.maple_exp_runs r where user_id = any(:'ids'::uuid[])));
   SQL
   ```

5. **Copy.** From the repository root, check first and then write:

   ```sh
   python3 projects/maple/scripts/migrate_maple.py --input ../maple.json --user <commons-user-uuid> \
     --worker-url http://127.0.0.1:8787 --dry-run
   python3 projects/maple/scripts/migrate_maple.py --input ../maple.json --user <commons-user-uuid> \
     --worker-url http://127.0.0.1:8787 --apply
   ```

   The dry run writes nothing, and on an empty app reports every row as `missing`. The second command reads everything
   back and exits 1 unless `missing` and `different` are 0. It is safe to repeat: accounts already here are kept, and a
   run is replaced only by a newer one.
6. **Switch the shipper.** Install the current `shipper.py`, set `api_base` to `https://maple.cozycommons.dev` in its
   `config.json`, run `shipper.py --once`, then load the launchd agent again. The token stays the same.
7. **Switch MCP reads** once everyone has moved: set `MAPLE_APP_URL=https://maple.cozycommons.dev` on the shared API.
   From then on `/telemetry/mcp` clients must send their Commons sign-in as `Authorization: Bearer ...` as well as
   `api_token`. A client with only `api_token` gets an error that says so. The `/telemetry` REST routes keep reading
   Postgres.
8. **Clean up.** Run `npx wrangler secret delete MIGRATION_TOKEN` here, `unset MIGRATION_TOKEN MAPLE_DB_URL`, stop the
   entry point and delete `../maple.json`. Drop the Postgres tables later, in a new migration with its own review.

**Roll back:** unset `MAPLE_APP_URL` and set the shipper's `api_base` back to `https://api.cozycommons.dev`. Then delete
the shipper's `checkpoint.json`, so it sends its whole log again and Postgres gets the lines it missed. Tokens created or
replaced in this app do not work there.
