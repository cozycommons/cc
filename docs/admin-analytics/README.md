# Admin analytics

The frontend workspace is `/admin`. The shared backend owns `/admin/*` APIs and
`POST /track/events`. Coolify remains the infrastructure dashboard. All charts
execute online; there is no warehouse or processing job.

## Setup

Deploy the additive analytics migration through the normal release runner. It
creates a **NOLOGIN** reader role; enable login and set its password through a
trusted database console. Do not put the password in a migration or shell history:

```sql
ALTER ROLE commons_analytics_reader LOGIN;
```

In `psql`, use `\password commons_analytics_reader`. Configure only the backend:

```dotenv
ANALYTICS_DATABASE_URL=postgresql://commons_analytics_reader.PROJECT_REF:PERCENT_ENCODED_PASSWORD@SESSION_POOLER:5432/postgres?sslmode=require
```

Use the actual reader username required by your direct/pooler connection. Local
sandbox connections must use `commons_analytics_reader` and the harness's owned
loopback database port (Dice 54322; Trips 55322). Never use the migration account,
service-role credentials, or a hosted URL in a sandbox. Missing reader configuration
leaves event ingestion and product APIs running; charts return an unavailable error.

Commons administrators are assigned in the application-owned
`commons_user_roles` table. Existing admins can grant or revoke roles in
`/admin` → Users. The backend checks the role live on every request; Supabase
Auth metadata and Dice email allowlists no longer grant access.
See [Commons roles](../commons-roles/README.md) for migration and recovery.

Allow `https://cozycommons.dev/admin` as an Auth redirect. Deploy the shared
backend, shared frontend, **and Crowdset's separate frontend image**. The existing
SPA fallback already serves `/admin`; no infrastructure dashboard is embedded.


## Metrics

- Active users: distinct verified authenticated account IDs with accepted events.
- Visits: distinct browser session IDs, shared across tabs when storage works,
  expiring after 30 minutes without reports. Hidden tabs do not send heartbeats;
  visible tabs report presence every five minutes, even without input.
- Logged-in/logged-out visit counts overlap if authentication changes. Do not
  sum them. Daily uniques also cannot be summed to get range uniques.
- Dates use UTC with an exclusive query end. Today's bucket is partial.
- Reliable metrics include only version-1 events. Legacy tracking remains
  queryable separately; it cannot establish verified identity or visit history.
- Client telemetry is best effort, can be blocked/spoofed, and is not an audit
  record. Storage denial falls back to tab-memory sessions. Without Web Locks,
  simultaneous cross-tab session creation can rarely split a visit.

The initial dashboard provides range active users/visits and their daily trends.
Every query uses the same editor, execution boundary, and chart renderer. The
schema catalog includes a minimal user directory without credentials or tokens.

## People and agents

`analytics.events` and `analytics.route_users` have an `actor` column, `person` or
`agent`. The Usage tab counts people by default and lists agents separately. It is
`agent` for:

- anything a [test account](../test-accounts.md) does, including past traffic and
  accounts deleted since (`analytics_agent_users` keeps their ids);
- MCP tool calls, which are listed as that person's agent;
- page events from a browser that reports it is automated (`navigator.webdriver`,
  sent as `metadata.automated`). Older signed-out automated visits have no such
  mark and still count as people.

An agent driving someone's own signed-in browser usually looks like that person.
`analytics.route_usage`, and so the Errors list, has no user and covers everyone.
Saved queries count both unless they filter on `actor`.

## Route usage

The shared API counts its own traffic server-side, so `/admin` can answer which
routes and MCP tools are used, by whom, and which are dead. Nothing is sent from
browsers and no client change is needed.

- `http` rows count every request by route template (`/dice/games/{game_id}`,
  never the raw path), method and status class (2xx to 5xx). Legacy
  `/<project>/mcp` mounts and the OAuth routes count as `http`. Paths that match
  no route collapse into one `(unmatched)` row. `/health` and `/ready` are skipped.
- `mcp` rows count `/mcp` tool calls by tool name: status class 2 for success,
  4 for a refusal or a tool's own `ToolError`, 5 when the tool crashed (FastMCP
  wraps the exception in a `ToolError` with the crash as its cause).
- A user id is stored only when an auth helper has already verified the
  caller's token (`mark_verified_user` in `projects/commons/backend/route_usage.py`),
  the user is not an anonymous Supabase user, and the call did not fail with a
  4xx or 5xx, so refused probes never list someone as a user. IPs, query strings, bodies, headers and tokens are never stored.
- Each API worker counts in memory and flushes once a minute and on shutdown.
  A failed flush keeps the counts for the next one and logs once. Per-user rows
  are deleted after 400 days.
- At startup each worker registers every HTTP route and declared MCP tool
  (`OPTIONS` is left out, since CORS answers preflights before routing), and
  retries at each flush until registration succeeds. A
  route that disappears in a deploy keeps its old `last_registered_at`, so
  `analytics.route_inventory.is_current` turns false.
- `project` is the first path segment (`dice`, `trips`, `arcade`) or the MCP
  provider. The `$3` project filter matches it.

Saved queries: **Route usage** (calls, distinct users and errors per route in
range), **Unused routes** (current routes with no calls in range, with the last
call ever, if any) and **Route users** (who called what, by display name).

Cozy App Workers on Cloudflare are not counted here.

## Measure a Cozy App

A Cozy App runs on its own host, so it sends its events across origins with
[`measureApp`](../../projects/commons/web/src/analytics/measureApp.js):

```jsx
const visits = measureApp('chefs');
// In a component inside the router:
useEffect(() => visits.viewed(`${key}:${pathname}`), [key, pathname]);
```

| Event | Sent when | Metadata |
| --- | --- | --- |
| `chefs.page_viewed` | A page opens | |
| `chefs.page_loaded` | The first `h1` shows, unless the tab was hidden before that | `load_ms`, to the nearest 100 |
| `chefs.page_error` | Our own code fails, for up to 3 different problems a load | `error`, `where` |
| `chefs.activity` | Every 5 minutes on screen, and when the tab is shown or returned to | |

The Usage tab shows the middle load time next to each app and lists **Page problems**.
Neither sends an alert.

- It sends no cookie, account or query string. Every visit counts as signed out, so an app
  has visits but no people.
- Problem text goes through the `scrub` that Perf uses, which removes emails, tokens and ids.
- It sends nothing from any host but `<project>.cozycommons.dev`.

To add an app:

1. Call `measureApp` in its frontend. Allow `https://api.cozycommons.dev/track/events` in
   its `connect-src`.
2. Add it to `PROJECTS` in `projects/commons/backend/analytics.py` and to `NAMES` in
   `projects/commons/web/src/admin/Usage.jsx`.
3. Let its origin call `POST /track/events`, as `projects/commons/backend/sousvide/cors.py`
   does for Chefs.
4. List `measureApp.js`, `visit.js` and `perf/forensics.js` for it in `scripts/ci-selection.py`
   and `.github/workflows/deploy-workers.yml`.

The API must have the change before events are kept. Until then it refuses them, and the
page carries on.

## Add a product event

```js
import { trackEvent } from './analytics/events.js';
void trackEvent({
  project: 'dice',
  eventType: 'action',
  eventName: 'dice.game_created',
  metadata: { mode: 'ranked' },
});
```

The collector accepts event categories `pageview`, `search`, `activity`, and
`action`. New actions use namespaced `event_name` values; they do not require enum
changes. Metadata must be an object no larger than 4 KiB. Never include tokens,
freeform user content, email, or URL query parameters. Call this helper after an
operation succeeds; do not await it in the product's critical path.

The collector has an 8 KiB envelope cap, server receipt timestamps, UUID retry
idempotency, verified bearer identity, and a best-effort per-process limit of 300
reports/minute per direct peer. A reverse proxy can make that a shared limit;
configure edge abuse controls if deployment scale requires finer attribution.
The client makes one bounded attempt and keeps no durable queue.

## Queries and charts

Create a named SELECT, run it, choose table/line/bar, and save. X and optional
series columns name result columns; Y columns are comma-separated numeric result
columns. Give columns distinct aliases. Position orders cards. Running a draft
does not save it; Duplicate creates an unsaved copy. Revision checks prevent
silent overwrites by concurrent editors.

SQL parameters are `$1` (start timestamptz), `$2` (exclusive end timestamptz),
and `$3` (nullable project text). Cast parameters explicitly. Filters affect only
queries that reference them:

```sql
SELECT event_name, count(*) AS events
FROM analytics.events
WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz
  AND ($3::text IS NULL OR project = $3::text)
  AND event_type = 'action'
GROUP BY event_name
ORDER BY events DESC
```

Only the approved `analytics.events`, `analytics.legacy_events`,
`analytics.users`, `analytics.route_inventory`, `analytics.route_usage` and
`analytics.route_users` views are queryable. To add product data, add a reviewed
projection and SELECT grant in a forward migration, then extend `VIEWS` in
`projects/commons/backend/admin/query.py`. Review the view owner, fields, RLS boundary, and parser
function/type allowlists. Avoid blanket grants on current or future tables.
The views intentionally expose admin projections through their owner; ordinary
Supabase browser roles receive no schema access.

The AST validator accepts a restricted SELECT subset, including scoped CTEs,
joins, grouping, and supported built-ins; it is not full PostgreSQL compatibility.
It rejects arbitrary functions, casts, operators, modifying statements, and
unapproved relations. A separate reader login and read-only transaction enforce
another boundary. Each statement has a five-second timeout, execution has a
ten-second deadline after connection validation, and four queries can run at once.
Results cap at 1,000 rows, 50 columns, and 1 MiB, with truncation indicated.
Connection setup has a three-second connect timeout.

## Validation

```bash
RUN_ANALYTICS_DB_TESTS=1 PYTHONPATH=projects/commons/backend projects/commons/backend/.venv/bin/python -m pytest projects/commons/backend/tests/test_admin_analytics.py projects/commons/backend/tests/test_admin_analytics_db.py projects/commons/backend/tests/test_route_usage.py projects/commons/backend/tests/test_route_usage_db.py -q
cd projects/commons/web
npm test -- --run src/admin/Admin.test.jsx src/analytics/events.test.js src/App.test.jsx
```

The opt-in database test creates and drops a uniquely named database on loopback
54322 (or the dedicated localhost PostgreSQL service in GitHub Actions). It
creates its own temporary reader login and never changes an existing reader
password. It never loads dotenv or uses hosted credentials. See `TECH.md` for current validation evidence and limitations.
