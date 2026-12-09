# Adversarial flow, 2026-11-13

Independent code-first hypotheses: a cached healthy starter suppresses the fresh
apply; a successful POST loses its response; Radar stops updating while lineup
news changes; notification failure coincides with stale coverage; namesakes close
the wrong warning; overlapping eligibility counts a hole twice; a positional
shuffle is needed; IR activation requires a drop; UTC midnight misattributes a
Pacific fantasy day. Compared with the old harness only after forming this list.

| Permutation | Reachable | Before | After | Old harness |
|---|---|---|---|---|
| Cached healthy roster, then OUT news, preview skips apply | yes | fails | fresh preview starts substitute | no, fake had no cache |
| POST accepted, response raises, immediate retry | yes | passes | accepted state replanned | verify mismatch/read retries, not accepted-write exception |
| Radar stale while lineup needs checking | yes | silently stale | fresh auto check requested, urgent coverage page | explicitly expected silent stale |
| Same stale coverage plus ntfy outage | yes | silent | unsent page retries next wake; fix still runs | no combination |
| Move result names a different player with same name | supported by id-based ESPN API | false success possible | ids decide completion | no |
| Two eligible bench players compete for one hole | yes | no metric | one loss, retrospective higher-point ceiling | no metric |
| Credited C must move to UTIL for benched C | yes | no metric | planner matches shuffle | no metric |
| Full IR roster, activation needs a drop | yes | page-only | ledger counts no authorized slot recovery | healthy IR page covered |
| Better bench score, all legal starts occupied | yes | no metric | no invented loss | no metric |
| Box missing | yes | no metric | unknown, not zero | no metric |
| Finished game at UTC midnight, still Nov 13 PT | yes | no metric | Nov 13, last pre-tip skip | no metric |
| Historical OUT status omitted from final daily roster | yes | metric misses a legal recovery | same-day observations restore status | no metric |
| Repeated freeze or attempted update | yes | no metric | one immutable daily row | no metric |

All executable cases are in `tests/test_adversarial_flow.py`. These are bounded
permutations, not exhaustive certification of all axes in the task brief.

## Metric and coverage

`courtside lost-starts` opens SQLite read-only. `/api/plan.lost_starts` is the
same display-only report; no frontend component was added. The out-starter CLI
freezes complete finished days in private `lost_start_days`. The nightly grading
context reads that frozen row. No decision path reads the metric.

Saved final `lineup_days` supplies slots, eligibility and actual points. The
current matchup's saved final boxes bridge the historical collector's settling
lag, using the saved run roster and Radar eligibility. That fallback is labeled;
it cannot prove historical eligibility at tip. Saved box lines supply tip times.
Current slot counts are a fallback when that day's run settings are absent.
Credited starters keep priority but can shuffle positions through `plan_lineup`.
Competing bench points select a retrospective opportunity ceiling, not a claim
that a pregame prediction could have picked the best scorer.

Free-move estimates are separate: only concrete saved `ir_add` paths with a
subsequent game and an empty legal start qualify. No fresh acquisition is
simulated or authorized. Historical pool/guard coverage is incomplete; an empty
estimate list is unknown coverage, not proof that no free fill existed. Estimates
name the saved autopilot status/refusal. Actual roster losses name the latest
lineup/autopilot job before tip; no tip means unknown attribution. A final snapshot
cannot establish every intermediate lock or owner edit.

Read-only season backfill: 25 saved finished days, Oct 20–Nov 13, 78 points,
two starts: 42 under `error`, 36 under `skipped_locked`; no missing points in these roster snapshots.
Nov 13: Myles Turner, id 3133628, bench slot 12, legal UTIL 11, 36 points;
last lineup run 23:57:14 UTC (3:57 PM PT), tip 00:00 UTC (4 PM PT).
Oct 26: Brandin Podziemski, id 4709138, IR slot 13, 42 points; last
pre-tip lineup run `error` at 23:32:47 UTC. Historical OUT status is joined
from that day's saved run roster, not current Radar.
Free-move estimate count 0, with incomplete historical eligibility coverage.
Backfill was computed, not written to production. Out-starter will freeze it
after automatic deployment. Production accounts count verified read-only: 1.

## Owner decisions and limits

- Keep transaction guards. Busy, full IR, unknown schedule/health and unresolved
  outcomes still refuse the same actions. No change to `autopilot_live.py` or
  `espn/roster_swap.py`, so readiness-v2 is not reset.
- Pre-tip saved-roster/pool observations are now recorded by lost-starts-v2 below.
  Historical final snapshots still cannot prove every intermediate owner edit or lock.
- Owner, 2026-11-13: ntfy is sufficient. Keep the existing alert channel.
  A sleeping Mac or failed delivery remains outside the ledger’s coverage.
- Trades, postponements, doubleheaders, DST, scoring-period rollover, clock skew,
  the deployment restart window and permanent DB lock remain follow-ups, not
  newly verified scenarios. Existing retry/lock/unknown-start tests still run.
- No launchd template changed; no installation step required. No live ESPN writes
  or production journaling were performed.

## Verification

Full local Python suite: 2,417 passed, 1 skipped in 160.66 seconds. After the
final historical-status join, all 15 focused adversarial tests passed. Node:
232 passed. Frontend source unchanged, so no frontend build required. No live
ESPN mutation or notification delivery was tested. The authenticated app URL
returned HTTP 200 before delivery. Earlier local runs exposed the optional
nightly-table assumption and assertions needing the added player id; both fixed.

## Lost-starts-v2 empty-start estimates

Owner, 2026-11-13: “Ok great fix forward”. This is descriptive accounting, not a
forecast or a recommendation. Bench losses remain separate from empty starts
left after the best legal lineup of the roster actually held that day.

`lost_start_empty.match` calls `espn.lineup.plan_lineup` for roster placement and
again for the residual slots and saved pool. There is no new slot matcher. The
pool is the latest `free_agent_snapshots` strictly before the earliest saved tip
that day (settled boxes plus final roster tips). Each row records snapshot time
and age. Incomplete saved tip coverage cannot establish the absolute first NBA
tip; this is an attribution limitation. Schedule teams come from the saved
season calendar. Only saved ACTIVE FREEAGENT players with ESPN projections and
a game qualify. One player fills at most one slot per day. The pool covers the
top 100 by ownership, not every available player. Missing coverage stays unknown.

Projection chooses the players; their same-day saved settled box stats are then
scored with saved league scoring. Actual points never choose the pickups.
Reported actual totals sum known boxes, alongside an explicit unknown count.
The no-drop subset needs a rostered OUT, IR-eligible player and an empty IR slot.
One opening prices at most one fill. Unknown historical health is labeled.
The remaining priced starts form the other subset. These estimates reconstruct
neither execution guards nor long-term drop costs and authorize nothing.

The saved pool's ESPN acquisition counter anchors adds left at first tip;
subsequent saved activity adds and confirmed swap records (deduplicated against
activity) decrement it. Matchup totals select the best k projections across days,
subject to each day's observed remaining budget, never granting each day a new
seven adds. Unknown counters exclude those opportunities from the known subtotal.
An add can last several days, so this is a rough bound, not an optimal stream plan.

The out-starter CLI saves `lost_start_pretip` once per distinct tip in the next
30 minutes. It captures compact roster slots, health, eligibility and the top 100
free agents by ESPN projection from saved Radar, with observation time and Radar
as-of time. Stale saved data is visible rather than represented as a fresh ESPN
read. Later ledger rows prefer these observations when at least as recent as the
last pre-tip lineup observation. No second alert channel or model call is added.
Replaying a three-tip Nov 12 slate with the current saved roster/pool in isolated
SQLite measured **54,591 payload bytes/day**, 18,197 per observation; SQLite page
and index overhead is additional. This is a size measurement, not historical
pre-tip data: no such snapshots existed for those dates.

New complete daily freezes append to `lost_start_days_v2`; old v1 freezes remain
immutable. Unpriced or unsettled v2 days are recomputed on later reads rather
than freezing an unknown forever. `frozen_day` prefers v2, so nightly grading
gets its new fields when settled, with v1 fallback. The Plan card displays season
category totals, unknown counts, daily empty starts and acquisition budgets.
The legacy `free_move_estimates` field retains saved-path attribution; v2 pool
estimates live under `empty.fills` and season `totals`.

Read-only validation, Oct 20–Nov 13: 78 bench points; 90 empty starts, 36 priced
at 949.1 projected points and 548 known actual points (one unknown box); one
IR-add start, 27.0 projected / 38 actual. The shared-budget subtotal is 11 starts,
325.5 projected / 193 actual. There are 54 unpriced starts, 14 days with unknown
add counters and one day with incomplete historical health. No production rows
were written during this backfill.

| Day | Empty starts | Projection | Known actual | Adds left | Snapshot age, minutes |
| --- | ---: | ---: | ---: | ---: | ---: |
| Nov 6 | 3 | 90.4 | 51 | 2 | 3.5 |
| Nov 7 | 3 | 81.6 | 55 | 2 | 19.9 |
| Nov 8 | 4 | 110.6 | 46 | 1 | 49.7 |
| Nov 9 | 3 | 77.4 | 50 | 6 | 6.0 |
| Nov 12 | 7 | 166.4 | 79 | 3 | 19.8 |
| Nov 13 | 0 | 0 | 0 | 1 | 2.1 |

Nov 9 includes Jerami Grant as the no-drop estimate (27.0 projected, 38 actual).
IR was occupied on Nov 6–8 and Nov 12. Nov 13's separate bench loss remains
Myles Turner's 36 points. Availability changes between captures, unknown early
season pool data and multi-day acquisition optimization remain follow-ups.

Local v2 checks: 2,443 Python tests passed in 149.94 seconds; final focused
ledger/boundary pass: 29 passed. Node: 233 passed. Vite production build passed
with the existing CSS import-order warning. Production `accounts` count was
checked read-only: exactly one. No live snapshot scheduling, ESPN mutation or
notification delivery was exercised by these tests.
