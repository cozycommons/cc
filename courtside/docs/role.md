# Role (role-v1)

Owner, 2026-11-14: "When we make moves in the future we should always ask. What is this players roles
exactly and the goal is a high opus can go figure out what that means for a role to grow and quantify
that."

role-v1 answers two questions for any player with saved box lines (ours, free agents, rivals): what is
his role right now, and is it growing or shrinking, and why. It is **unproven**. No forecast, lineup, gate,
trade or publish path reads `role.py` or `role_runs`; since 2026-11-15 the week planner reads the saved
`role_runs` freeze by SQL ([role-price-v1](#role-price-v1-the-week-planner-reads-roles-owner-directed-2026-11-15)).

## Definition

Box lines are `minutes_trend.box_lines` (the public ESPN finals in `breakout_games`) plus one absent row
for every team game he missed (`minutes_trend.with_absences`, the same rule minutes-trend uses).

| Piece | Rule |
| --- | --- |
| Windows | **now** = last 5 played games; **before** = the up to 10 played games before them (needs 5) |
| Start role | start share of the last 5: starter ≥ 80%, bench ≤ 20%, else spot starter |
| Minutes tier | core ≥ 30, rotation ≥ 20, fringe ≥ 12, else deep bench |
| Usage | 36 × (FGA + 0.44 FTA + TOV) / minutes, now and before |
| Growing | minutes now − before ≥ +4.0 (fraud watch's `ROLE_GAIN`) and now ≥ 15 |
| Shrinking | minutes now − before ≤ −4.0 and before ≥ 15 |
| Cause (growing) | **return**: he missed 3+ straight team games inside the windows; else **teammate out**: fraud watch's newest borrowed-role evidence or teammate-out-v1's newest run names a teammate out; else **rotation** |
| Thin | fewer than 10 played games: role only, "too few for a trend" |

Teammates out come from saved runs by SQL (`fraud_watch_freezes`, `teammate_out_runs`), with their
ESPN return dates. role-v1 adds no new estimator: fraud watch decides who is out and when he returns.

## Surfaces

- `courtside role` (our roster) or `courtside role NAME...` (anyone); `--json`. Read-only.
- `courtside whatif --add A --drop B`: one `role add` and one `role drop` line.
- Player sheet: a **Role** label under the minutes spark (the spark is the visual), from the newest
  saved freeze through `/api/eye-test`.
- Each line ends with what history says that kind of change is worth (below).
- Borrowed-role displays add the currently OUT players who share a position on the saved ESPN depth
  chart, with the injury feed's estimated return dates. This also appears alongside creator attributions
  in sanity and Pundits. The context uses depth charts saved within 36 hours and includes players without
  a played game this season. The return-date replay is recorded in [Experiments](experiments.md#borrowed-role-return-dates).

## What a growing role is worth (role-growth-v1)

Protocol: [research/role/protocol.json](../research/role/protocol.json), committed in `ac68ba66` before
any outcome. One pass, 181,610 Monday anchors 2002-2026, rows in
[results-2026-11-14.json](../research/role/results-2026-11-14.json). Outcome: FPTS per **team** game over
the next 14 days (zeros for missed games), minus a baseline, minus the same residual for steady players
on the same Monday in the same prior-minutes bucket. ESPN projections were not archived, so the season
average × play rate stands in for "the projection"; the last-5 average × play rate is the form baseline.

| Gated row (Holm across 3, pooled 2002-25 and 2020-25 both) | Pooled | 2020-25 | Verdict |
| --- | --- | --- | --- |
| F1 growing vs season baseline ≥ +1.0 | +2.12 [1.89, 2.36] | +2.25 [1.71, 2.79] | **pass** |
| F2 growing vs last-5 baseline > 0 | −2.34 [−2.54, −2.13] | −2.29 [−2.78, −1.79] | **fail** |
| F3 rotation growth − teammate-out growth > 0 | −1.24 [−1.67, −0.81] | −1.48 [−2.75, −0.21] | **fail** (reversed) |

By cause, next 14 days, pooled 2002-2025 (FPTS per team game vs matched steady players):

| Cause | Share of growers | vs season avg | vs last 5 |
| --- | --- | --- | --- |
| all growing | 100% | +2.1 | −2.3 |
| teammate out | 60% | +1.9 | −3.0 |
| return from his own absence | 24% | +3.8 | +0.4 |
| rotation (no absence either way) | 16% | +0.6 | −3.7 |
| shrinking | | −2.1 | +2.0 |

Plain reading:

- A growing role is real but about half of what the hot stretch shows. Price a grower above his season
  average and below his last five games.
- Rotation growth with no absence behind it is mostly noise (+0.6 pooled, +0.2 [−1.2, +1.7] recent).
- Borrowed roles pay over two weeks: absences usually last that long. Strategy bet 4 (sell borrowed
  roles) is about trade and season horizons; this test does not speak to those.
- Return-from-absence growth looks best, partly because the play-rate baseline still carries the games
  he missed.
- Only about a fifth of the minutes gain shows up per team game over the next 14 days (1.5 of 7.2
  pooled; 0.5 in 2020-25): growers also miss games, the box-form C finding again.

Looks: `box-history:2002-2025` look 1 and `box-form:2026` look 4, both reused (slump-tails-v1 and
box-form looked at these outcomes first). **Weaker evidence, never a clean pass.** The 2026 season,
reported separately as an exposed holdout, agrees (+3.7 vs season, −0.9 vs last 5).

## Prospective score

The pundit-watch job freezes every player with box lines once per ET day (`role.run`, table
`role_runs`, append only, after teammate-out). `role.scorecard` grades each freeze after 14 days: FPTS per
team game against the frozen season and last-5 baselines, flagged rows against steady rows of the same
day and bucket. A player with no box line in the window is skipped (a tracking gap, not zero). Judge date
2027-01-15. A pass is evidence for the owner, not a switch (docs/strategy.md).

The job change touches no lineup, schedule or transaction lane, and ops-sim does not replay pundit-watch,
so no simulator scenario applies.

## role-v1.1: a trajectory from 3 played games (owner, 2026-11-15)

Owner: "our plan should evaluate new players better even with just 7 games because we want to know their
growing or shrinking role better or trajectory". role-v1 says "too few for a trend" under 10 played games;
role-v1.1 (`role.trajectory`) answers from 3.

| Piece | Rule |
| --- | --- |
| Recent | last 5 played games (fewer if he has fewer) |
| Established | up to 10 earlier played games this season plus last season's minutes per game counted as 3 games (`role_prior.json`, built by `scripts/role_prior.py` from the 2025-26 boxes, 10+ games). No earlier games and no last season: unclear |
| Band | 90% on recent − established, from 6.0 min game-to-game spread and 4.0 min season-to-season role drift |
| Labels | growing: +4 or more with the band above 0 and recent ≥ 15; shrinking: −4 or less with the band below 0 and established ≥ 15; steady: within ±4; else unclear |
| Predicted | established + n/(n+3) × (recent − established), minutes per played game over the next two weeks |
| Cause | role-v1's precedence on a rising trajectory: return > teammate out (with the teammate's return date) > rotation |

10+ played games keep role-v1's trend; the trajectory rides beside it. `courtside role` prints it on thin
rows, the player sheet shows the label, and the daily freeze (`role_runs`) now keeps thin rows, the
trajectory and teammates' return dates. The role-v1 scorecard still grades 10+ game rows only.

### Check (role-trajectory-v1.1, preregistered)

[Protocol](../research/role/protocol-v1.1.json) committed before scoring; results in
[results-v1.1-2026-11-15.json](../research/role/results-v1.1-2026-11-15.json). Players with 3–9 played
games, Monday anchors, minutes per played game over the next 14 days, paired absolute error against the
season-to-date average (what "too few for a trend" leaves you).

| Slice | Rows | MAE season avg | MAE role-v1.1 | Improvement [95%] | Verdict |
| --- | --- | --- | --- | --- | --- |
| Dev 2003–23 | 27,888 | 3.96 | 3.89 | +0.07 [+0.03, +0.11] | pass |
| Dev 2018–23 | 8,943 | 3.93 | 3.84 | +0.09 [+0.02, +0.17] | pass |
| Holdout 2024–25 | 3,279 | 4.06 | 4.01 | +0.04 [−0.07, +0.16] | **fail** |
| Exposed 2026 | 1,570 | 3.91 | 3.97 | −0.05 [−0.27, +0.16] | reported |

**Fail**: the holdout does not confirm, and the dev gain is 2% of the error. The trajectory's minutes
forecast is about as good as the season average. The labels told us more than the number:

| Label (dev 2003–23) | Rows | Next 2 wks minus season avg | Minus predicted |
| --- | --- | --- | --- |
| growing | 1,402 | −1.5 | +1.2 |
| steady | 13,363 | +0.3 | +0.1 |
| shrinking | 2,166 | **+2.2** | −1.9 |
| unclear | 10,957 | +0.8 | +0.2 |

A small-sample shrinking role bounces back: those players play 2 minutes more than their season average
next, landing between it and the shrunk forecast (holdout +2.5, 2026 +1.8). A growing one keeps part of
its gain. So the planner does not discount shrinking or unclear roles (below).

Looks: box-history 2003-2023 look 2, 2024-2025 look 2, box-form 2026 look 6, all reused, weaker evidence.
The first pass crashed (KeyError) after recording its looks and before any outcome was aggregated; the
amendment in the protocol skips same-date duplicate rows (1 row) and the rerun recorded its own looks.

## role-price-v1: the week planner reads roles (owner-directed, 2026-11-15)

Owner, rejecting a churn-heavy next-week plan: "Fix forward your plan is a little out there and doesn't pass
the eye test." Owner-promoted early (docs/strategy.md), `courtside autopilot --role-trajectory on|off`,
default on; off reproduces prior plans exactly. The new key changes the autopilot config fingerprint, so
readiness-v2's clean-run count restarts at deploy (and again on any flip).

- `autopilot.role_read` reads the newest `role_runs` freeze by SQL (36-hour freshness; never `role.py`).
  Every card gets a `role` tag (label, cause, source) for display.
- **Borrowed role, priced.** A free agent whose rising role has cause teammate out with a known ESPN return
  date gets `role_price`: from that date his day values and his keep credit scale by established / current
  minutes (floor 0.5). Rostered players are never discounted, as with fraud watch.
- **Shrinking, unclear, growing, steady: not priced.** The check above found small-sample shrinking roles
  revert upward, role-growth-v1 found shrinking players beat their last five, and minutes-trend already
  scales autopilot's values by recent minutes. A discount would count the same minutes twice in the wrong
  direction. The label shows on each step instead.
- **Stream margin.** The path is chosen with free agents at 80% of value (add-path's `pool_x08`
  sensitivity), then reported at 100%: a stream must beat holding the incumbent by more than that
  uncertainty. Pool-for-pool churn pays only through credited starts, as before.
- Each next-week step carries a one-line why: days held, starts credited, the add's and drop's role labels,
  the drop's keep cost and flags (waiver claim not certain, borrowed, fragile, no ESPN projection).
- Reaches Radar's add path (Home, Plan's This week), pickup rows, whatif, holds and next-week. autopilot's own
  lanes (`autopilot_live.py`) build without this basis, so paid and free-lane decisions are unchanged and no
  ops-sim scenario applies.

### First live comparison (2026-11-15 capture, next week Nov 16-22)

Run on a file copy of the saved data with a fresh in-memory role freeze. With the switch off and on the
planner picks the same six steps (+90.0 at full value; +52.2 with free agents at 80%): Camara for Turner
(claim), Hachimura for Green (claim), Kuzma, Huerter, Marshall (claim), McBride. Every step adds a credited
start the roster would leave empty, so each survives the 80% margin; the margin bites on like-for-like swaps,
which this week's plan has none of. The borrowed-role price did not bind either: Huerter's role is borrowed
(Jalen Duren back 11-24) but he holds one day, Nov 20, before the return. What changed the plan since the
rejected version is the one fraud-watch add rule (Poole skipped at 0.65) and waiver steps shown as claims,
both from the parallel fix. `courtside next-week --score` has no finished week yet (week 4 ends 11-15), so
neither planner is graded.


## Vacated minutes

`vacated-v1` uses saved ESPN boxes to compare the last five appearances with up to ten earlier
appearances on the same team. A teammate needs to miss a larger share of the recent window
and have enough minutes at an overlapping position to cover part of the gain. Long absences
already present in the baseline carry no share. A game with most of the excess minutes and at
least three newly missing regulars can be a spot start. Minutes retained with all sources playing
count toward rotation. A return ends a borrow when more than half its attributed share is back.
If a same-position regular has yet to play for this team, his return appears as a standing opening.

The pundit poll appends one `vacated_runs` row per ET day before fraud watch. The player sheet
shows the latest fresh freeze. Role and whatif show a fresh local read. Each surface labels the
attribution unproven. Since 2026-11-25 (owner: "yes, reweight fraud watch") fraud watch's `borrowed_role` reads the freeze ([weights v1.1](fraud-watch.md#weights-v11)); prices and roster decisions see it only through that flag.

The box-only replay uses actual returns for every arm to isolate the choice of teammate. Its
MAE and rotation bars passed in both reused splits. The spot bar failed in both. The first 28
daily freezes form the prospective read, due 49 days after the first freeze. Owner approval is
required to switch any consumer. [Protocol](../research/role/protocol-vacated.json),
[results](../research/role/results-vacated-2026-11-23.json).
