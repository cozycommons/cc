# Lineup resilience audit, 2026-11-13

Owner, 2026-11-13: "why do we keep making mistakes with setting line ups each week" and "audit and
build more resilience around this ... limit test our infra to make it resilient to these various
scenarios and bias for action". Earlier, 2026-11-09: "no move is probably worse than a suboptimal move".

Every loss so far had its own cause, but they share one pattern: a job skipped or refused quietly when
unsure, and nothing checked the outcome (are our starting slots filled with players who have games?).
This pass adds a scenario harness that checks the outcome, fixes what it found, and adds one outcome
check that ignores every job: the bench audit.

## The harness

[tests/test_resilience_scenarios.py](../tests/test_resilience_scenarios.py) replays a Saturday on the
installed auto-lineup calendar (read from `deploy/launchd/local.fantasy-lab-auto-lineup.plist`, every
5 minutes 07:00-19:30 PT) against a fake ESPN roster. Injury news, adds and failures land at fixed
minutes before a tip; every scheduled slot runs the real `cli.run_auto`; the test asserts who is in a
starting slot at the tip. Where no slot move can save the start, it asserts the page that names the fix.
Offline: fake clients, frozen clocks, an in-memory store, stubbed ntfy.

"Before" is `origin/main` at `0f3b788` (tonight's fixes included); "after" is this change.

| Scenario | Before | After | App acted | Owner told |
|---|---|---|---|---|
| Nov 13: free lane adds a player to the bench 20 min before his tip | started | started | `lineup_after_move` at once | autopilot push "Free move done" |
| Nov 13: that post-move lineup run fails (ESPN error) | started by next slot | same | next 5-min slot | - |
| Nov 13 staggered: at 3:59 PM a 4:00 PM bench player is near tip, a 7:00 PM bench player could fill the OUT starter's slot | **start lost** (`skipped_locked`) | started | replans around the frozen player | - |
| A bench player's 4 PM game is under way when a 7 PM starter is ruled OUT at 6 PM | **start lost**: the planner kept choosing the locked player | started | replans around the locked player | - |
| Oct 26: IR hold with no end date, healthy player with a game | activated | activated | lineup run | - |
| Nov 6-9: OUT starter, nobody on the bench plays | page names the free move | same | free lane (every 15 min) | out-starter "Free move pending: X → IR, add Y, no drop", escalating to the lock |
| Nov 13: free lane refuses a truncated week search | refused, refusal journaled | same (guard kept) | nothing | autopilot "Free move needs owner review"; out-starter page names the IR move and the add |
| Starter ruled OUT 60 / 20 / 6 min before his tip, IR empty or occupied | started the sub | same | next slot; OUT → IR or bench | - |
| Starter ruled OUT 3 min before a :00 tip | lost | started (tip burst, decision 5) | the :55 run re-checks at :56 and :57 | - |
| App add (free lane, autopilot swap, manual `swap --apply`) 60 / 20 / 6 / 3 min before tip | started | started | `lineup_after_move` at once (no tip margin) | - |
| Owner add made on ESPN 60 / 20 / 6 min before tip | started | started | next slot | - |
| Owner add made on ESPN 3 min before a :00 tip | lost | started (tip burst, decision 5) | the :55 run re-checks at :56 and :57 | - |
| 10:00 AM tip with overnight news; 12:30 PM tip; 7:30 PM tip with 7:20 news | started | started | 07:00 / 12:15 / 19:25 slots | - |
| A tip before 07:00 PT | not covered | not covered (**gap**) | no slot | the saved schedule has dates only; no such tip is known |
| Mac asleep through slots, woken 3 min before tip | started | started | launchd coalesces missed calendar slots into one run on wake | - |
| ESPN read timeout or 503 | **next slot** (error run) | started | one immediate retry | watchdog `lineup-apply` only if the retry fails |
| Non-lock 409 on the lineup POST | **next slot** | started | one immediate retry | same |
| 401 | `auth_error` | `auth_error`, not retried | nothing | watchdog `lineup-apply`; bench audit pages lost starts |
| Verify mismatch (ESPN did not apply) | **next slot** | started | one immediate retry | same |
| Public scoreboard down | **all moves skipped** (`skipped_unknown_start`) | started | tip times from ESPN's own league payload | - |
| No tip time from either source | skipped | skipped | nothing | bench audit pages "start about to be lost" at once |
| `database is locked` (seen 2026-11-06) | **crash**, traceback only | started | error run, one retry | `record_error` and exit 1 if the store stays locked |
| Shared transaction lock held | started | started | lineup moves never take it | - |
| Autopilot add lands between the lineup preview and its live read | **next slot** (`verify_mismatch`) | started | one immediate retry plans the new roster | - |
| DAY_TO_DAY starter | keeps his start | same | - | - |
| Bench player with no ESPN projection (value under 1 FPTS) replaces an idle starter | **sat** (`skipped_no_gain`) | started | a filled start always counts | - |
| Healthy player in IR with a game, full roster | conflict | conflict | no drop is automatic | IR-return push; bench audit names the activation and the drop |
| IR player returns with the free lane's placeholder rostered | covered by `test_free_moves.py` | same | free lane's return rule | autopilot push |
| Adds exhausted, reserve reached, counter unverified | free lane blocked | same (guards) | nothing | out-starter "Free move blocked: <reason>" |

All 58 scenarios pass after the change (the two 3-minute rows above since decision 5, 2026-11-13). Before it, 11 fail on real behaviour; 3 more (the 3-minute
app adds) fail only because the harness passes a clock to `run_horizon`, which `main` did not accept.

## What changed

1. **Replan around locks** (`espn/lineup.py`). `plan_lineup(fixed=...)` keeps locked or caller-frozen
   players in place and plans everyone else around them. `run_lineup` builds today's lock-exclusion plan
   as before, then the replanned one, and keeps the replan only when it credits more starts with every
   player legally placed. Callers pass `freeze(roster, team_tipoffs)`; the auto run freezes players whose
   game is under way, within `NEAR_TIP`, or untimed. A sitter displaced by a lock is a `blocked_by_lock`
   skip, not a conflict.
2. **Auto lineup bias for action** (`cli.run_auto`). An `error` or `verify_mismatch` run is retried once
   at once from a fresh read (auth failures and skips are not). `sqlite3.OperationalError` is an error
   run, not a crash; a store that stays locked reports `record_error`. Tip times fall back to ESPN's
   league payload when the public scoreboard lacks one. A move that fills a start is submitted even when
   its projected gain rounds under 1 FPTS.
3. **Bench audit** (below).

## Bench audit (bench-audit-v1)

[`bench_audit.py`](../backend/courtside/bench_audit.py) runs inside the existing out-starter job (every
5 minutes, `local.fantasy-lab-out-starter`). It reads radar's saved roster (fresh within 30 minutes) and
the day's tip times (public scoreboard, else the cached schedule's teams as "time unknown").

- **When:** within 45 minutes of a tip, for each bench player with a game whose start is still movable.
- **Question:** does he sit while a starting slot he can legally fill is empty, idle (no game) or held by
  an OUT player? It uses the lineup job's own matching (`espn.lineup._match_scheduled`), starters with
  games pinned first so it names the fewest moves.
- **Action:** a pure slot move is handed to `cli.run_auto`, the same gated, fresh-read path as the
  5-minute job. The module imports no transaction code; the CLI passes the run in, so no boundary moves.
- **Page:** if the start is still lost, one ntfy message, "Lineup: start <player> (UTIL, tip
  7:00 PM ET), bench <player> (no game). Auto lineup did not (skipped_locked); set it in ESPN.
  15 min to tip.", repeated at out-starter's cadence (state change at once, then 30/15/5, a last call
  under 10 minutes) and closed with "Done" or "Tip passed: ... start lost." A fix that lands sends one
  "lineup fixed" note, because it means the scheduled run missed it. A healthy IR player with a game is
  page-only: activating him needs a drop. Names and times only.
- **Trusts a fresh read:** when the run finds nothing to move, radar's snapshot was stale; no page.

No new LaunchAgent or install step: the out-starter template already runs `courtside out-starter`.

## Where jobs still skip or refuse

| Where | Status | Reason recorded | Owner told | Legal partial action |
|---|---|---|---|---|
| `cli.run_auto` | `skipped_no_gain` | live run row | no (nothing is lost) | n/a |
| `cli.run_auto` | `skipped_locked` | run row, `locked` names | bench audit if a start is lost | yes: replans around locks first |
| `cli.run_auto` | `skipped_unknown_start` | run row | bench audit pages at once | ESPN tip fallback first |
| `cli.run_auto` | `blocked_policy` only when nothing legal is left (IR hold, non-OUT into IR) | run row, `refused` names | watchdog only on later failures; bench audit | yes: refuses that move, submits the rest (decision 4) |
| `cli.run_horizon` | `skipped_future_ir` | run row | no | that day's own run makes it |
| `cli.run_auto` | `auth_error` | run row | watchdog `lineup-apply`, bench audit | no |
| `cli.run_auto` | `error`, `verify_mismatch` after the retry | run row | watchdog `lineup-apply`, bench audit | next slot |
| `espn/lineup.run_lineup` | 409 "X is locked" | `locked_skips` | no | yes: reconciles and resubmits the rest |
| `espn/lineup.run_lineup` | no schedule block and no scoreboard | `error` "refusing to guess" | watchdog | no |
| `cli.lineup_after_move` | lineup error after a verified add | in the move's result | autopilot push shows the move only | next 5-min slot |
| `free_moves.plan` | `blocked(...)` (IR occupied, no adds, reserve, counter, return date, no FA) | radar `add_plan.free_move.reason` | out-starter "Free move blocked: <reason>" | paid fill named when one exists |
| `autopilot_live` free lane | `free_move_blocked` (`SwapRefused`, 20 guards) | journal `refusal` | autopilot push "needs owner review" (no names); out-starter names the move | no (guards) |
| `autopilot_live` | `busy` (transaction lock, after one 60 s retry; or the run lock) | journal | autopilot push | retried once in the run (decision 3) |
| `autopilot_live` | `halted`, `error` | journal, halt row | autopilot push (high) | no |
| `out_starter` | radar older than 30 min | job log only | **no** (follow-up) | n/a |
| `out_starter` | before 8 AM ET with a later lock | job log | deferred to 8 AM ET | n/a |
| `bench_audit` | radar stale | job log `stale` | **no** (same follow-up) | n/a |

## Owner decisions

Owner, 2026-11-13: "Agreed with all". Each decision below was built as recommended; the "Built" line says how.

1. **Free lane refuses a truncated week search** (`autopilot_live.py`, "Whole-matchup path search
   incomplete"). Evidence: docs/add-path-search.md, the 7-day/7-add case is still `truncated` at the
   6,000-node budget and completes at 120k nodes in 4.9 s. On a Monday or Tuesday with a full budget the
   free lane refuses every IR-then-add. Recommendation: raise the node budget for the free lane's check
   to 120k (a planner budget, not a guard), keeping the refusal for any search that still truncates.
   **Built** (owner, 2026-11-13: "Agreed with all"): `add_path.build(node_budget=...)`; autopilot's own
   plan (the lane's route), the lane's fresh check and `free_moves.return_paths` pass
   `FREE_LANE_NODE_BUDGET` (120,000). The refusal is unchanged. Test:
   `test_free_lane_budget_finishes_the_week_the_default_budget_truncates`,
   `test_free_lane_executes_a_week_only_its_own_budget_completes`.
2. **Autopilot runs 3 times a day** (07:40, 11:10, 15:10 PT + up to 5 min). An OUT ruling after about
   15:15 before a later first tip gets a named page but no free move. Recommendation: run autopilot every
   15 minutes from 07:00 until the roster lock (template change, owner installs; readiness-v2 still counts
   clean shadow runs, so more runs reach it sooner).
   **Built** (owner, 2026-11-13: "Agreed with all"): the template runs every 15 minutes from 07:40 through
   19:25 PT, each 90 s after its minute so it starts between two lineup runs (the parent agent installs
   it; commands in `deploy/launchd/README.md`). What 48 runs a day changed:
   - Swap caps (one per run, one per day) and the approved plan's once-a-day page count per day: unchanged.
   - `autopilot_push` pushes a run only when its decision text differs from the run before it, always for
     a verified move, and for a halt or error when it starts or its reason changes. Test:
     `test_a_day_of_15_minute_runs_pushes_only_what_changed` (13 runs, 8 pushes).
   - Journal: a run row is about 24 KB, 22 KB of it pundit, fraud-watch and minutes-trend audit blobs. A
     `hold`/`skip` run that repeats the previous run's decision that day keeps its decision fields and
     stores sha256 digests instead (about 1.3 KB). Test:
     `test_an_unchanged_hold_run_is_journaled_compactly_and_a_change_in_full`. The hold list (5.3 KB a run,
     its own table) is unchanged.
   - readiness-v2 is unchanged: 6 clean shadow runs still need 2 Pacific days, so the second day still
     decides. It is stricter in practice: one `error` run since the last change still blocks it, and 48
     runs a day see more transient ESPN errors than 3 did.
   - ESPN reads: a plain run reads about 2 (fresh league + available players); 45 more runs add about 90
     a day. Watchdog lists a day's missing slots as a span.
3. **`busy` is not retried.** A manual swap in flight costs the free lane its slot for hours.
   Recommendation: one retry after 60 seconds.
   **Built** (owner, 2026-11-13: "Agreed with all"): `autopilot_live.run` catches `TransactionBusy` from
   the free lane or `_submit_live`, waits `BUSY_RETRY_SECONDS` (60), and decides again from fresh reads
   with every guard; one journaled run carries `busy_retried`. Still busy: `busy`, as before. Test:
   `test_a_busy_transaction_lock_is_retried_once_after_60_seconds`,
   `test_a_busy_free_lane_is_retried_once_with_a_fresh_decision`.
4. **`blocked_policy` blocks the whole lineup run** when any move would break an IR hold or put a non-OUT
   player in IR. It guards against planner regressions. Recommendation: keep blocking the offending move
   but submit the rest; needs your yes because it changes a guard's blast radius.
   **Built** (owner, 2026-11-13: "Agreed with all"): `cli._run_auto` asks `_ir_refusals` which planned moves
   break an IR rule, freezes those players (`freeze` source `blocked_policy`, reconciled like a lock by
   `run_lineup`, so moves that depend on them drop out), replans around them and submits the rest. The run
   result lists `refused` by name and reason. The gate still stops the whole run if a refused move is ever
   submittable. Test: `test_an_illegal_ir_move_is_refused_by_name_and_the_independent_move_still_goes_in`.
5. **Late news window.** Scheduled slots fall at :55 and :00, so news in the last 3 minutes before a :00
   or :30 tip has no run (`NEAR_TIP` was 2 minutes; 30 seconds since 2026-11-13). Recommendation: a tip burst, re-running the auto lineup
   each minute for the 5 minutes before each distinct tip (about 60 more ESPN reads a day).
   **Built** (owner, 2026-11-13: "Agreed with all"), no template change: the scheduled `lineup --auto` is
   `cli.run_auto_burst`. When a rostered player outside IR tips 2 to 6 minutes after the slot's run, the
   same invocation re-checks once a minute until `NEAR_TIP` (at most 4 minutes, so it ends before the next
   slot). Each re-check is a dry run on one fresh ESPN read through a store that records no run row; only
   a re-check that finds a move runs the real, recorded `run_auto`. About 2 re-checks per distinct tip, so
   roughly 8-12 extra reads on a 4-6-tip day. Tests: `test_tip_burst_replaces_a_starter_ruled_out_3_minutes_before_a_00_tip`,
   `test_tip_burst_no_op_rechecks_leave_no_run_rows_and_end_before_the_next_slot`, and the 3-minute
   rows of `test_starter_ruled_out_before_his_tip` and `test_owner_add_on_espn_is_started_by_the_next_slot`.

## Start values

Owner, 2026-11-14: "We want to optimal based on our projections not espn". Before this, the lineup ranked
who starts on a crowded day by ESPN's day projection (else its season projection average) and ignored the
chance a player sits. Now `cli.run_auto` and `cli.run_horizon` pass `values=lineup_values.valuer(...)` to
`run_lineup`, and each player is worth the headline matchup forecast's expected points for that game:

- mean: ESPN's season projection average × the fitted shrink (and cluster factor), as `simulation.projected_lineup`;
- P(play): `forecast_model.availability()` on the fresh read's injury status, with the saved injury feed's
  return dates, the horizon-v1 ACTIVE curve, recent-missed-v1 while matchup v2.2 leads (the default; `COURTSIDE_MATCHUP_FORECAST=v2` drops it);
- × 1 − p_sit from the newest saved rest-risk-v2 run (36-hour freshness) on that player's date, as lead guard
  and whatif apply it. `courtside autopilot --rest-risk off` removes it here too. The headline matchup v2
  capture does not apply rest risk, so lineup values sit slightly below it on back-to-back nights.

Every input is local (the roster payload the run already read, SQLite, the learned-parameters store): no
new network call, about 0.04 s on the live store. Players the forecast cannot price (no season projection)
keep ESPN's value with `value_source` `espn_fallback:<source>`; a failed read prices nobody that way and the
auto result carries `value_error`. Each planned player records `value`, `value_source`, `espn_value` and
`value_detail` (mean, p_play, rule, rest). The ≥1 FPTS gain rule is in the new units. Slot legality, locks,
`NEAR_TIP`, retries, IR rules and frozen-player replanning are unchanged.

Scenarios: ops-sim fixtures `start-values-dtd-vs-active`, `start-values-b2b-second-night` and
`start-values-missing-fallback` (tests in `test_ops_sim.py`), the timeline
`test_a_day_to_day_star_sits_for_a_sure_starter_and_starts_again_once_ruled_active`, and
`test_the_one_point_gain_rule_is_measured_in_our_values`.

Scoreboard: `courtside lost-starts --crowded` (crowded-days-v1, `crowded_days.py`, private, display only).
For every day with more of our players with a game (not OUT) than starts, it sets the credited starters
(`lineup_days`) against the best legal lineup by the last pregame matchup v2 capture's mean × P(play) and
against hindsight actual points. It ignores locks and mid-day roster changes, so hindsight is a ceiling.
Days under the new values start
2026-11-15.

**Long shots** (2026-11-14, same owner rule): With caller values, an OUT player with a game and a positive value now takes a
start no scheduled player can use: `plan_lineup` matches him after every scheduled player (augmenting paths
never unseat one), never from IR and only while the active roster already fits without parking him there.
`long_shot: true` marks him and his value counts toward the ≥1 FPTS gain; ESPN-only runs (`values=None`)
and `espn_fallback` values never make long shots, and an OUT player with no return date is worth 0.
Tests: `tests/test_lineup_values.py` (start, keep, never unseat, ESPN-only) and ops-sim
`start-values-out-no-return`.

## Follow-ups (not built)

- Store journal mode is `delete` with a 15 s timeout; WAL would remove most `database is locked` errors
  for every job, not only lineups.
- Page when radar is stale during game hours: a stale snapshot silences out-starter and the bench audit.
- Watchdog's `auto-lineup` expectation still checks only 08:00/11:30/15:30; a "no live run for 15
  minutes between 07:00 and 19:30" check matches the new calendar.
- `autopilot_push` could name the free move on `free_move_blocked` (the route is in radar; the journal
  row does not record it, and adding it touches `autopilot_live.py`, which resets readiness-v2).
