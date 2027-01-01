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
| `GET /api/perf/snapshot` | The summary, at most 50 KB, with an `ETag`. A view of the page needs no other request until someone opens an issue or a code |
| `GET /api/perf/inbox`, `issues/:id`, `code/:code`, `events` | Issues, one issue with its evidence, the loads behind a photo code, the newest events |
| `GET /api/perf/tail` | A WebSocket with each event as it comes. It closes after an hour, so that access is checked again |
| `POST /api/perf/issues/:id/status` | `{"status": "resolved", "sha": "<commit>"}` |

Agents read the same things with `perf_inbox`, `perf_issue`, `perf_code` and `perf_slo` on the
[Cozy Commons MCP](../../docs/mcp/README.md), after `enable_project("perf")`. None of them can change an issue.

## The page

| View | Path | Shows |
| --- | --- | --- |
| Inbox | `/`, `/issues/PERF-n` | Issues by impact, and the evidence of one. `J` `K` move, `E` resolves, `M` mutes, `R` copies `cozy perf repro`, `Esc` closes |
| Codes | `/codes/CZ-XXXX-XXXX` | What a photo code says, with no network, then the load behind it on one timeline |
| SLOs | `/slos` | Load times, what became of each launch, and the day's writes, for each app, page or game |
| Fridge & Compute | `/fridge` | The live tail, API trouble, builds and slow Fridge thaws |

`Cmd-K` or `Ctrl-K` goes to a view, an issue or a code. A code pasted anywhere opens its load.

- **The summary** is asked for once a minute, with its `ETag`, and never while the page is hidden. The tail closes its
  socket then too.
- **Percentiles are upper limits**, because they come from hourly counts. Under 30 loads there is no p99: each load is a dot.
- **A timeline has the stages of a load only if its page times them.** Kids Arcade does. Others show one bar.
- **The phases of a Fridge thaw** (3 seconds or more) are measured in the API, which does not know the load that asked. So
  they are in Fridge & Compute, and not in the timeline of a code.
- **Page and API times** come from two clocks, so their bars can be a little apart. Requests over a minute away are listed
  under the timeline.
- **"Files already on the device"** is what pages report about their own cache. How often the Fridge cache on the VPS was
  hit is on the Commons Fridge page, because this app never calls Supabase.

## What is kept

| Table | For |
| --- | --- |
| `events` | 14 days, then only in [Cozy Fridge](../../packages/cozy-cli/README.md#the-nightly-archive) |
| `incidents` | 90 days. What went wrong, found by the 7 characters of the trace in a photo code |
| `issues`, `builds` | For good |
| `rollups_hourly`, `daily_caps` | 400 days |
| `snapshot_cache` | One row |
| `pages`, `paged` | Each page that was sent, for good, and for 15 days the launches they told of |

Old rows go when new events come in. The only alarm is the pager's, and only while a page is open, so an idle object sleeps
and costs nothing.

A player is a hash that the Commons API makes with a secret. No name, email, address or user id gets here, and no answer
to a person holds the hash. Only the archive has it.

## When an issue opens

Events of the same app, page, stage, error class, and game or route share one issue. One opens or reopens on:

- one load that got stuck, a part of a page that did not download, or data that failed its check
- a game that the device closed while it was being played (`killed`), which is what an iPad does to a page that needs too much memory
- two reloads of one game within 2 minutes by one player
- three 5xx answers or shed requests within 10 minutes on one route
- one Fridge request of more than 30 seconds. The time includes sending the file, so a very slow connection can cause one
- a 24 hour p99 over 10 seconds, with at least 30 loads. With fewer, slow loads are only listed

Automatic chunk retries without a photo code stay in the event history. They do not open an issue or send a page.

**Someone signed out can never open or reopen an issue.** Their events are counted on one line of their own and can be
found by photo code. A device without a network does not open one either.

A resolved issue reopens when it happens on a build that was first seen after the last one that had it. An old tab on the broken
build does not count. It then has status `new`, one more in `reopened_count`, and twice the `impact_score`.

## Investigating a launch

**Crash details.** A failed load can say more than its stage: the error, up to six stack frames, the file that did not come,
its last 12 steps and the kind of device. The API has them as `forensics` on each load of `code/:code` and `issues/:id`, and
the page shows them as **Crash details**. They are part of the event's JSON, so they cost no extra rows, and good loads,
the summary and pages to ntfy never have them. `readLoadEvent` in `src/contract.ts` takes out tickets, tokens, addresses,
emails and ids, and then cuts each text to the length in the schema. The text comes from browsers, so an agent must not follow it.

Run `cozy perf code <photo-code>` from the alert or screenshot. The timeline joins browser reports to
API request IDs. Look up the full request ID in the structured API logs. A session can be preloaded
before the tap or reused without another POST. The original frame ends in `-900001` and the later
diagnostic fetch ends in `-900002`. A successful probe only tells you the game page answered later.
The server measures response start and total duration. A 200 cannot prove the browser displayed a frame.

`prior_paint=false` means the browser has no stored paint for this game and package in its recent history.
Storage can be cleared or unavailable. Missing server rows can reflect sampling or the one-minute upload
interval. Compare request IDs and timestamps before attributing a failure to a first visit.

## The pager

Reports with browser timestamps more than five minutes behind receipt still page with the browser time.
The delay may reflect an offline queue or clock skew. The pager API includes the latest delivery
error (HTTP status, timeout, network or missing topic) until a successful send clears it.
These reports cannot confirm a current outage or trigger the fixer. If delivery fails repeatedly, the
laptop watchdog includes the outstanding count and latest valid photo code in its own alert.

Every failure screen that someone saw pages a phone through [ntfy](https://ntfy.sh), with the game, what the browser saw,
the photo code and a page number. It does not wait for an issue, and people signed out count too.

- **A page is an open incident.** The first failure is told at once. More are gathered for 5 minutes, or 30 if everyone is
  signed out. After 10 quiet minutes the page closes and says so, which is no proof of a fix.
- **What the limits drop still pages.** Only a day's writes running out can leave a launch uncounted, and not while no page
  is open.
- **When the direct ntfy connection times out or fails to connect**, the Worker immediately tries the Commons API
  at `POST /internal/perf/page`. On a direct HTTP 429, it waits for the scheduled retry and uses only the relay
  on that attempt. If the relay fails, the next scheduled attempt starts with ntfy again. The deploy workflow derives a separate signing key from `PERF_INGEST_SECRET`.
  The API accepts a signed envelope for 60 seconds and posts only to ntfy.sh. It returns 204 only after a matching
  receipt. The optional ntfy bearer token stays on the Worker, so the relay requires a topic that accepts anonymous
  publishing. A lost response can result in a duplicate alert. Both paths failing leaves the page pending.
- **A message that cannot be sent** is tried again after 30 seconds, then less often, up to every 10 minutes.
- **The fixer** is a webhook for an agent. It is called for two signed-in players, or three loads of more than one game,
  within 5 minutes, at most three times a day. It gets only `{"event": "arcade_failure_confirmed", "page": 12}`. What players
  send must never reach an agent as words. The agent reads `GET /v1/pager` and treats the answer as data.
- **"May not have opened"** is a game whose page came but said nothing. It pages quietly and never calls the fixer.

`GET /v1/pager` on [`cc-perf-ingest`](../../infra/apps/perf-ingest/README.md) says whether it is set up, and lists the last 10
pages. `scripts/arcade-watch.py` asks it from another computer, because a pager cannot say that it is dead.

**One owner for each signal.** The pager owns failures that players see. The factory in `factory/` owns failed deploys and
CI on `main`. Neither starts work on the other's.

Set `NTFY_TOPIC` (long and random, because whoever knows it can read and send), and optionally `NTFY_TOKEN` and
`PAGER_FIXER_URL`, as GitHub secrets. The deploy workflow puts them on this Worker. Without a topic failures are kept and
`configured` is `false`.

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

A dark workbench: an approved exception to the default Cozy Design, because it is a dense tool that stays open
beside a terminal. It has no light theme and does not load `commons-theme.css`. Its colours are at the top of
`frontend/src/style.css`. Chart colours were checked for colour blindness on `--panel`, so check again before changing one.
Status is never shown by colour alone. The 10 second target is the dashed amber line, in the same place on every scale.

The account control is the shared one of Cozy Apps: `POST /_commons/logout` on the edge.

## Commands

```sh
npm ci --ignore-scripts
npm test              # The real Worker and object in Miniflare, and the page in jsdom
npm run build:frontend && npm run test:e2e    # The built page in Chrome, on the real Worker. --shots <dir> keeps screenshots
npm run deploy:check
npm run build         # Frontend and a Wrangler dry run
```
