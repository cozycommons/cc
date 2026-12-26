# Perf

What went wrong while people loaded games and pages, grouped into issues. A [Cozy App](../../docs/apps/COZY-APP.md) at
`https://perf.cozycommons.dev` for members of the app, with one SQLite Durable Object.

```text
browser ─┐                        ┌─ PerfIngest (named entrypoint) ─┐
         ├─▶ cc-perf-ingest ──────┤          perf Worker            ├─▶ PerfDO
API ─────┘   (public)             │                                 │
member ───▶ cc-app-edge ──────────┴─ default entrypoint ────────────┘
```

It is a Worker and not part of the shared API because it has to keep working while the VPS is down. That is when it is
needed. The cost is a second way in, [`cc-perf-ingest`](../../infra/apps/perf-ingest/README.md), and limits that keep it in
Cloudflare's free plan.

- **The two ways in cannot be mixed up.** Events come in only through `PerfIngest`, a named entrypoint that
  `cc-perf-ingest` is bound to. `cc-app-edge` is bound to the default one, which has no route that takes events.
- **Every `/api/perf/*` route needs** a UUID in `X-Commons-App-User` and a role in `X-Commons-App-Role`. Without both it
  answers 401. Changing an issue needs `contributor` or `owner`.
- **`/_admin/*` is always 404.** There is nothing to migrate in, so no token opens it.

## Routes

| Route | Answers |
| --- | --- |
| `GET /api/perf/snapshot` | The summary, at most 50 KB, with an `ETag` |
| `GET /api/perf/inbox`, `issues/:id`, `code/:code`, `events` | Issues, one issue with its evidence, the loads behind a photo code, the newest events |
| `GET /api/perf/tail` | A WebSocket with each event as it comes. It closes after an hour, so that access is checked again |
| `POST /api/perf/issues/:id/status` | `{"status": "resolved", "sha": "<commit>"}` |

## What is kept

| Table | For |
| --- | --- |
| `events` | 14 days, then only in [Cozy Fridge](../../packages/cozy-cli/README.md#the-nightly-archive) |
| `incidents` | 90 days. What went wrong, found by the 7 characters of the trace in a photo code |
| `issues`, `builds` | For good |
| `rollups_hourly`, `daily_caps` | 400 days |
| `snapshot_cache` | One row |

Old rows go when new events come in. There is no alarm or timer, so an idle object sleeps and costs nothing.

A player is a hash that the Commons API makes with a secret. No name, email, address or user id gets here, and no answer
to a person holds the hash. Only the archive has it.

## When an issue opens

Events of the same app, page, stage, error class, and game or route share one issue. One opens or reopens on:

- one load that got stuck, a part of a page that did not download, or data that failed its check
- two reloads of one game within 2 minutes by one player
- three 5xx answers or shed requests within 10 minutes on one route
- one Fridge request of more than 30 seconds. The time includes sending the file, so a very slow connection can cause one
- a 24 hour p99 over 10 seconds, with at least 30 loads. With fewer, slow loads are only listed

**Someone signed out can never open or reopen an issue.** Their events are counted on one line of their own and can be
found by photo code. A device without a network does not open one either.

A resolved issue reopens when it happens on a build that was first seen after the last one that had it. An old tab on the broken
build does not count. It then has status `new`, one more in `reopened_count`, and twice the `impact_score`.

## Limits

| Limit | Value |
| --- | --- |
| Rows written in a UTC day, measured by SQLite | 40,000, of which 2,000 are kept for the counts themselves |
| Good loads kept in a day | 5,000, then 1 in 10 with weight 10. Loads over 10 seconds are always kept |
| Events by one player | 20 at once, 30 a minute |
| Events from one address, signed out | 5 at once, 6 a minute |
| New issues in a day | 100 |

Close to the daily limit good loads are dropped first (at 70%), then events of people signed out (80%), then lesser
events (90%), then all. `dropped` in the summary counts each, by reason. After a restart the counts can be up to a
twentieth or a minute behind.

## Look

The page here is a placeholder. The real one will be a dark workbench, an approved exception to the Quiet style that new
apps use: it is a dense tool that stays open beside a terminal.

## Commands

```sh
npm ci --ignore-scripts
npm test              # The real Worker and object, in Miniflare
npm run deploy:check
npm run build         # Frontend and a Wrangler dry run
```
