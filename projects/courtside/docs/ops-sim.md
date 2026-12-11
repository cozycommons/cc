# Operations simulator

Owner, 2026-11-13: "Let's have a resilient testing system. Operations are the biggest edge NOT predictions".

`ops-sim` is an offline day replay. Any change to a job, schedule or transaction lane
must add or update a simulator scenario. Run the existing transaction-lane tests as
well when changing acquisition behavior.

## Run it

```sh
.venv/bin/python -m courtside ops-sim --fixture tests/fixtures/ops_sim/injury-before-tip.json
.venv/bin/python -m courtside ops-sim --from-day 2026-11-13
.venv/bin/python -m courtside ops-sim --sweep 3000 --seconds 120 --out /tmp/courtside-ops-sweep
.venv/bin/python -m pytest -q -p no:cacheprovider tests/test_ops_sim.py
```

Replay opens the source database read-only. Simulation uses an in-memory SQLite
store and a temporary `COURTSIDE_DATA_DIR`. Socket creation and construction of a
real ESPN client raise an assertion. Pages and lineup transactions are returned in
the JSON report. No simulator command calls a model or submits to ESPN.

## Add a scenario

Add JSON under `tests/fixtures/ops_sim/`. Use numeric ids and `Player ID` names;
never commit cookies, source database files or private player values. The schema is:

- `day`: Pacific ISO date; `counts`: ESPN slot id to capacity.
- `roster`: players with `id`, `team`, `slot`, `eligible`, `injury`, `projection` (ESPN's season
  projection average, the mean of the lineup's start values; `null` for none), optional `espn_day`
  (ESPN's day projection, the old ranking value) and optional settled `points` (synthetic default 20).
- `rest_risk`: optional `[{id, p_sit, night}]`, saved as a rest-risk-v2 run for the day.
- `tips`: pro-team id to timezone-aware tip timestamp.
- `events`: timestamped `injury` (`id`, `status`), `owner_slot` (`id`, `slot`),
  `owner_add` (`player`), `read_error`/`post_error` (`status`), `sleep` or
  `ntfy_down` (`until`). Unknown events are rejected.
- `source`: only for a reality regression, with `date` and `observed_at`.

The test suite discovers fixtures automatically. `disabled_jobs` exists to test
that the loss detector catches broken operations; do not add it to passing fixtures.
The sweep enforces a wall-time budget between cases. Failures save their seed and
a deletion-minimized event script preserving the same failure signature. After
fixing the failure, copy that JSON into the fixture directory and run it again.
A case or its shrinking may finish just beyond the wall-time bound.

## Runtime coverage and invariants

The scheduler reads the actual auto-lineup, out-starter and watchdog launchd
calendars (including interval timers). It fires `cli.run_auto_burst`,
`out_starter.run`, `bench_audit.run` with a real lineup fix, and
`watchdog.run_watchdog`. Tip-burst sleeps advance a frozen clock and apply events.
Sleep spans coalesce missed job runs on wake. Other jobs due during a burst run
when the burst returns; this is serialized replay, not concurrent execution.

The fake ESPN models the four-minute cache and the fresh-read bypass. Every POST
checks each player's tip lock and rejects non-OUT moves to IR. At each tip the
harness freezes the actual slots. Final scoring calls production
`lost_starts.losses`, retaining credited starters. A remaining bench/IR opportunity
fails the scenario, and absence of a delivered pre-tip page naming that player is
a separate failure. These assertions intentionally expose unavoidable losses too;
reports distinguish events from a claimed operational guarantee during outages.

The fast gate also runs `test_resilience_scenarios`, `test_adversarial_flow`,
`test_free_moves` and `test_autopilot`. These exercise acquisition behavior with
existing fakes, separately from the new timeline runner.

## Reality coverage

New production pre-tip observations retain team-to-tip mapping and historical slot
counts as well as the roster and saved pool. Replay refuses older observations
missing this evidence. It does not invent historical locks using today's schedule.
The nightly grading payload lists frozen loss days without a reality fixture in
`loss_days_without_regression`.

On the development host's read-only database at implementation time there was no
`lost_start_pretip` table. The requested November 13 saved-data Turner replay could
not be established. Existing November 13 synthetic incident tests remain in the
gate; they are not represented as saved-data replay.

## Deploy gate

Deploy exports the target commit to temporary storage and runs the six fast test
files listed below with the existing Python environment, a temporary data directory and
a 60-second subprocess timeout. It gates before fast-forwarding the live checkout,
frontend build exchange or restart. Failure retains the old checkout/build and
records an error in `deploy.json` and the existing deployment watchdog alert.
`ops_gate_seconds` records successful elapsed gate time. No new launchd install is
needed. Emergency owner override: `scripts/deploy.py --skip-ops-gate`; deployment
records `ops_gate_override: true`. See the launchd README.

## Pass 2, 2026-11-13

| Area | Before | Now |
|---|---|---|
| Autopilot calendar | Not covered | Actual plist slots and 90-second delay |
| Free fill | Separate unit tests | Real gather, whole-matchup planner, executor, shared flock, journal, rereads and CLI lineup callback |
| Paid shadow / approved steps | Separate unit tests | Replay tests cover shadow, blocked approval and verified exact approved swap |
| Matchup week | Not covered | Seven consecutive Monday–Sunday days share roster, pool, counter and absence journal; 0–7 adds left; placeholder return |
| Empty starts | Not covered | `lost_start_empty.price` and week `summarize`; synthetic projections and settled fixture points |
| Overlap | Not covered | Real shared transaction flock; busy retry advances clock and repeats fresh reads |
| Accepted POST failure | Not covered | Fail after IR or add mutation, before verification; durable unfinished absence prevents another add |
| SQLite contention | Not covered | Two real store writers; 30-second busy timeout; committed main-file copy read-only test |
| History | Loader tests | Still tests saved pre-tip evidence and nightly missing-regression list; no historical fixture fabricated |

A week fixture has `days` (seven objects with `day`, `tips`, `events`, optional
`config`), plus shared `roster`, `pool`, `used`, `counts`, and `autopilot: true`.
The existing fixture CLI accepts it. Each day uses the remaining week's slates.
The pool must include at least three valued ACTIVE free agents for the hold-list
contract. Return tests explicitly model owner droppable pins; an ordinary hold
still requires an owner decision. Defaults do not bypass calibration or any guard.

New events: `counter` (`used`), `transaction_busy` (`until`),
`crash_after_post` (`post`, default 1, counts accepted writes), and
`owner_before_read` (`player`, applied on the next league read). The latter is a
between-read external change, not a guarantee that every possible pre-POST race
has been covered. `approve: true` previews and confirms a plan against the fake
client before scheduled runs. No production account is loaded.

The incident fixture is a **synthetic Murray/Turner-shaped timeline**, using
numeric identities, OUT news at 13:19 and tips at 16:00. It is not a historical
snapshot. Current code fills and starts at 13:26:30. With independent lineup/audit
repairs disabled, an old 15:40 autopilot slot and no immediate lineup callback lose
36 fixture points. Restoring the callback prevents that loss.

The fixed 3,000-seed pass completed in 55.286 seconds and found three losses:
1107, 1527 and 2839. A busy transaction delayed the accepted add to 15:58 and the
then 2-minute near-tip margin refused his 16:00 start (36 synthetic settled points each).
Owner, 2026-11-13: "Fix forward". `cli.NEAR_TIP` is now 30 seconds; ESPN itself locks at
tip and refuses a post that races it, which the lineup retry handles. The three minimized
scripts are regressions at `tests/fixtures/ops_sim/near-tip-busy-seed-*.json` and must start.

### SQLite change and rollback

Keep DELETE journaling. `SQLiteStore` already waited 15 seconds; it now explicitly
sets `busy_timeout=30000` and connects with a 30-second timeout. Deployment alert
writes use this same store. Read-only URI openers keep their own timeouts and do
not run migrations. This improves bounded writer contention; it does **not** prove
all production lock failures fixed, resolve a transaction held beyond 30 seconds,
or cure a read-to-write upgrade deadlock.

WAL is enabled (2026-11-17). In rollback-journal mode a reader's shared lock made
every writer wait out its 30 s timeout, and the waiting writer's pending lock then
blocked new readers: autopilot's 16:10 run, Sunday's weekly learn, deploy state
saves and watchdog reads failed "database is locked". In WAL readers and the writer
never block each other; writers still queue on `busy_timeout`, so a write transaction
held past 30 s still fails. The switch is persistent and happens on the first store
open that finds every other connection idle (2 s try, then the next open retries).
`?mode=ro` openers work with Python's SQLite 3.53 even with no writer open
(`test_read_only_reader_opens_a_wal_store_with_no_writer_open`); Apple's
`/usr/bin/sqlite3` 3.43 cannot, which caused the first attempt's revert. Snapshot
with `Connection.backup`; the last connection to close checkpoints, so a copy of a
closed store is complete. Rollback: stop writers, `PRAGMA journal_mode=DELETE`, and
remove the switch in `storage.py`.

### Database locks

The watchdog's `db-locks` check (2026-11-18) counts today's "database is locked" lines in
`server-error.log` and `logs/*.error.log`, reading only bytes appended since its last run, and
pages above 10 a Pacific day. Tracebacks there carry a UTC time line (`errlog.install()` in the CLI
and server entrypoints; the HTTP server stamps its request errors), so a page can be matched to a
writer. `kill -USR1 <server pid>` dumps every thread's stack to `server-error.log`; the thread
holding a write transaction past 30 s is the one to fix.

### Not covered yet

True process death/restart is represented by a raised post-acceptance IO error,
not a killed OS process. Arbitrary simultaneous SQLite job execution and timed
`database_locked` scheduler events remain uncovered; contention is tested with
real threads separately. There is no automatic historical fixture generation
without trustworthy pre-tip data. Future ESPN availability is fixture evidence,
not a promise. The sweep varies acquisition cases on one day; the eight week
budget cases are deterministic. Lead guard, hold/pin and truncation guards retain
existing focused tests, rather than a new exhaustive sweep of their points costs.

The deploy gate includes `test_ops_sim_lanes.py` alongside the original five
files; the 3,000-seed sweep stays outside the gate.

Verification: the exported-commit deploy gate passed in **52.771 seconds**, inside
its existing 60-second limit; no subset split was needed. Revalidating the same
3,000 seeds after the scoring fix took 56.122 seconds and retained exactly the
three documented near-tip losses, with no additional failure signatures. Focused
simulator/lane/boundary checks: 235 passed. Commits: implementation `50f4b98f`,
coverage reconciliation `5e043039`, normalized empty-start scoring `77390842`.

Full local suite: **2,675 passed, 1 skipped**, 193.21 seconds. Production account
count was exactly one on a read-only connection; journal mode was DELETE.

Deep-reserve collection replay (2026-11-14):
`test_deep_reserve_collection_then_owner_add_before_tip` feeds Radar's production
pool selector 100 ownership leaders and a recently used reserve, asserts a single
bounded GET, and replays the resulting reserve's owner add before tip. The simulator
still blocks real network and submissions. This complements pool-selection and
forced-next-week tests; it is not evidence of a live transaction.

The evening-stoppage regression seeds a successful 15:30 lineup observation,
then stops lineup and out-starter jobs ahead of an 18:00 tip. It requires a
watchdog page before tip, exercising the installed calendar and real check.

The pundit client-block regression seeds two legacy zero-cost/no-output attempts.
It verifies that the real scheduled watchdog keeps the coverage gap visible while
lineup jobs continue and no starts are lost. Model retries/backoff and paid/unknown
cost protections are covered by the focused pundit-watch scenarios.

The pundit poll also has an isolated scenario for the vacated-minutes freeze.
The free agent watch (fa-watch-v1, out-starter) has an isolated timeline scenario in `tests/test_fa_watch.py`:
Kevin Porter Jr.'s 2026-11-25 surge and 11-26 rival drop, each pushed once, then spent when a rival re-adds him.
It runs before fraud watch. A failed freeze still lets fraud watch complete.
NBA moves (nba-moves-v1) run first in the pundit poll, before any model call; an ESPN read failure is recorded
as `nba_moves.error` and the poll continues. `tests/test_nba_moves.py` replays Kevin Porter Jr.'s 2026-11-25 10:37 PT
signing item: one page while he is a free agent here, and ESPN's Orlando team flip on 11-26 joins that move without
a second page. The news cap leaves unread players marked unread, so the next run reads them.

## Read cadence (owner 2026-11-27)

"Increase frequency ... in evening when I'm busier, or escalate on presence." The auto lineup reads each identical
league payload once per preview (the apply still rereads ESPN before it posts), and reuses its projected-teams
check for 30 minutes only while `read_cadence.refresh_seconds` says no tip is within the hour; near a tip, during
games or without a saved scoreboard every run reads fresh. Radar's 15-minute cadence drops to 5 minutes while the
app is open (roster watch's presence signal). Scenarios: `tests/test_auto_lineup.py` (one read per preview, reuse
only when calm) and `tests/test_radar_presence.py`.

