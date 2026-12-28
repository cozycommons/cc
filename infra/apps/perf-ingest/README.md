# cc-perf-ingest

The public door of the [perf app](../../../projects/perf/README.md), at `https://perf-ingest.cozycommons.dev`.

It is a Worker of its own, not behind `cc-app-edge`. The edge asks the Apps manager on the VPS about every request, so
events would be lost exactly when the VPS is down. This Worker talks only to the `perf` Worker, through a service binding to
its `PerfIngest` entrypoint.

| Route | Who | How it is checked |
| --- | --- | --- |
| `GET /v1/health` | Anyone | Nothing. It reads no secret and no database |
| `POST /v1/events`, `text/plain` | Pages of the site | `Origin` on the list in `wrangler.jsonc`, at most 4,096 bytes, and optionally a `pt1.` ticket |
| `POST /v1/events`, `application/json` | The Commons API | `X-Cozy-Perf-Signature: v1=<HMAC-SHA256 of the body>`, at most 256 KiB and 500 events |
| `GET /v1/inbox`, `/v1/issues/:id`, `/v1/issues/:id/verify`, `/v1/code/:code`, `/v1/events` | [`cozy perf`](../../../packages/cozy-cli/README.md) | `Authorization: Bearer <read key>` |
| `GET /v1/pager` | `scripts/arcade-watch.py`, and the agent that fixes failures | The same key. Whether the [pager](../../../projects/perf/README.md#the-pager) is set up, and its last 10 pages |
| `GET /v1/archive/export?day=YYYY-MM-DD` | `cozy perf archive` | The same key. NDJSON of one finished UTC day, with the number of events in `X-Cozy-Perf-Count` |

- **A ticket makes an event count.** It comes from `POST /arcade/perf-ticket` and holds a hash of the player's id for 24
  hours. With no ticket, or one that is old or changed, the event is kept as signed out, and cannot open an issue. `Origin`
  is no proof of anything outside a browser, so nothing depends on it alone.
- **Signatures and the key** are compared in constant time. A secret that is missing or shorter than 32 characters
  shuts its routes with 503.
- **Statuses tell the page what to do.** After 400, 413 or 422 it forgets the events. After 429 or 503 it keeps them.
- **Free text is scrubbed here**, by the perf app's `readLoadEvent`, whatever the page already did. Text that is too long is cut, and
  the failure still counts. An event with a field that the schema does not have is refused, so deploy this before a page that sends a new one.
- **Nothing sent is repeated** in an answer or a log. The log gets only the class of an error.
- **Addresses** become a keyed hash that changes every day and lives only in memory.

## Setup, in this order

1. Merge. The workflow deploys `perf` first and then this Worker. Until step 2 every route but health answers 503.
2. Set three different random secrets here, with `openssl rand -hex 32 | npx wrangler secret put <name>`:
   `PERF_TICKET_SECRET`, `PERF_INGEST_SECRET` and `PERF_CLI_READ_KEY`.
3. Give the Commons API the same `PERF_TICKET_SECRET` and `PERF_INGEST_SECRET`, and
   `PERF_INGEST_URL=https://perf-ingest.cozycommons.dev/v1/events`.
4. Build the web image with `VITE_PERF_INGEST_URL=https://perf-ingest.cozycommons.dev/v1/events`. This also adds the address
   to the page's `connect-src`. Without it the page sends nothing here.
5. Give the computer that runs the nightly archive `COZY_PERF_URL=https://perf-ingest.cozycommons.dev` and `COZY_PERF_KEY`.

Pages also keep sending load reports to `POST /arcade/telemetry/load`. That copy can end after 7 days in which both agree.

## What is left

- An API batch has no time in its signature. Whoever holds a copy can send it again, but the same events count once
  within 14 days. Only the number of events the API says it lost would grow.
- The account's Workers share 100,000 free requests a day. The `BEACONS` limit of 120 a minute for each address protects
  the database, but refused requests also count. A large attack needs a rule in the Cloudflare firewall.
- A member can send false events about their own loads, within their own limit. An issue shows how many players it affected.

## Commands

The tests run this Worker against the real perf app, so that needs its install too:

```sh
(cd ../../../projects/perf && npm ci --ignore-scripts)
npm ci --ignore-scripts
npm run deploy:check
npx wrangler deploy --dry-run
```
