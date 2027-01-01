# Workout

Workout runs as a TypeScript Cloudflare Worker. Workers Static Assets serves the React app with SPA fallback. A SQLite Durable Object per signed-in Commons user stores workout history, active progress, exercise overrides, and settings. The frontend keeps its existing `/workout/*` URLs. The Worker also serves `/api/workout/*` and `/health`.

Workout uses Cozy Design focus, control geometry and overlay styles. Its
activity colors and existing Jaycee appearance are local to Workout.

## Local development

Use Node.js 24 or later.

```sh
npm ci
npm run dev
```

Wrangler uses local SQLite storage for development. `workers_dev` and preview URLs are disabled in [wrangler.jsonc](wrangler.jsonc). The public hostname is `workout.cozycommons.dev`. Configure it on the Cozy Commons edge Worker, which calls this private Worker over its `WORKOUT` service binding and supplies the authorized Commons user UUID. Local API requests require an `X-Commons-App-User` header with a test UUID. The browser discovers its Commons account from `GET /workout/health` and scopes saved progress to that account. The standalone `GET /health` only checks Worker health.

## Import and backup

Set the `MIGRATION_TOKEN` Worker secret before importing. For local Wrangler, place the token in an ignored `.dev.vars` file. The import and export routes return 404 when the token is unset or invalid. Both routes require `X-Migration-User` with the target Commons user UUID and are blocked at the public edge. Use a private Worker entry point or local Wrangler.

Start with a checkpointed SQLite backup and a fresh destination for the selected user. An empty library serves bundled exercises until an exercise is created or an import supplies the library. The migration script opens the source as immutable, sends the original row keys and payload strings in transactional batches, and verifies the exported contents and table counts. Retrying the same import replaces rows by primary key.

```sh
npm run migrate:sqlite -- /path/to/workout.sqlite3 http://127.0.0.1:8787 --user <uuid>
```

Set `MIGRATION_TOKEN` in the shell environment for this command. To back up the Durable Object, issue `GET /_admin/export` with that bearer token and the same `X-Migration-User` header and save the JSON response privately. It contains the same row array accepted by `POST /_admin/import`, which accepts up to 200 rows per request.

## Verification

```sh
npx playwright install chromium webkit
npm run typecheck
npm test
npm run build
```

The browser tests can use system Chrome on Linux. Set `CHROME_EXECUTABLE` to choose another Chrome binary. The real-database test runs when `~/jason-health-backup/workout.sqlite3` is available. Set `WORKOUT_BACKUP_PATH` to point to a copy of the same Dec 4 backup. The test verifies 951 rows, compares hashes of FastAPI responses against the TypeScript API, and logs approximate local thread CPU time for ranking, preview, and calendar month. Preview uses an oracle with its mixed-timezone history comparison corrected. Local measurements vary with machine load and differ from Cloudflare production CPU metering.

`npm run build` builds the Vite frontend and runs Wrangler's deployment dry run.
