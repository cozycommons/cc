# Fraud watch v1

`backend/courtside/fraud_watch.py`, version `fraud-watch-v1`, scoring `fraud-score-v1`. Owner-approved
2026-11-06. An audit of fragile recent production for any player, free agent or rostered: each flag
has a machine-readable name, a one-line reason and the numbers behind it, and the flags combine into a
fragility score from 0 to 1. **Unproven**: weights and thresholds are app rules, not fitted.

## Inputs

All local and token-free, as of the run: settled box lines (`breakout_games`, through
`minutes_trend.box_lines`), [garbage-v1](minutes-trend.md#garbage-time) per-game blowout minutes, the
newest saved injury feed, [judge-v1](judge.md) `temporary_absence` yes answers, and minutes-trend's
saved ESPN baseline (season projection and projected minutes) per player. Lines observed after the run
never count.

## Flags

Every flag reads the last 5 played games inside 15 days (the recent window); earlier played games are
the prior. Baselines shrink a thin prior toward ESPN's season projection with 5 pseudo-games.

| Flag | Fires when | Severity |
| --- | --- | --- |
| `garbage_minutes` | garbage-v1 blowout minutes (near-garbage at half) are at least 10% of recent minutes, or any recent game is flagged `garbage`. Per game, blowout minutes are capped at box minutes. | share / 30%, at least .5 with a `garbage` game |
| `shooting_luck` | Recent true shooting (≥ 20 TSA) is ≥ .06 above, or 3P% (≥ 10 3PA) ≥ .08 above, his prior shrunk toward the league rate (100 TSA, 150 3PA pseudo-attempts), at z ≥ 1.5 | (z − 1) / 2 |
| `low_minutes_high_rate` | Recent FPTS per minute in the league's top quartile (players with 5+ games, 60+ minutes) on under 22 minutes or a minutes CV ≥ .35 | the larger of (24 − minutes) / 12 and (CV − .25) / .35 |
| `borrowed_role` | Recent minutes ≥ 4 above his baseline minutes while a teammate who averaged ≥ 15 minutes is Out in the feed (or has a current judge temporary-absence yes, minutes limits excluded) and missed at least one of his recent games | by soonest return: ≤ 3 days 1.0, ≤ 7 days .7, later .4, unknown .6; × min(1, gain / 8) |
| `tiny_sample` | An uptick (recent FPTS ≥ 20% and 3 points above baseline) whose trailing run of above-baseline games is 3 or fewer; with no baseline at all, 3 or fewer games producing ≥ 10 FPTS | 1 game 1.0, 2 .8, 3 .6 |

`borrowed_role` expires on its own: a teammate who played his team's latest stored game, or who is no
longer listed Out, is not absent, so the next run drops the flag.

**Fragility** = 1 − Π(1 − weight × severity), with weights `garbage_minutes` .45, `shooting_luck` .45,
`low_minutes_high_rate` .35, `borrowed_role` .50, `tiny_sample` .35. No flags is 0. These are the v1 weights;
v1.1 below replaces two of them.

### Weights v1.1 (owner, 2026-11-25) {#weights-v11}

Owner: "yes, reweight fraud watch", after Charles Bassey sat at 0.75 (blocked, valued about 9/g) while he
scored 18, 43 and 42 and his starts came with Green and Horford playing.

- `garbage_minutes` is still computed and shown, but carries **no weight**. The rotation-signals flags test
  (docs/experiments.md, "Fraud flags beyond recent form and minutes") found no fade beyond form and minutes:
  −1.74 [−3.49, +1.23]. Run rows (what autopilot reads) list only weighted flags.
- `borrowed_role` reads **vacated-v1's** daily freeze (`vacated_runs`, frozen by the same job just before this
  run, within 36 hours) instead of picking the soonest return among absent teammates. Only the minutes vacated
  attributes to absent teammates count (gain × (1 − rotation share)); the end is its weighted-majority return,
  with the same timing ladder; a rotation change, an ended borrow or no attributed source is no flag. A player
  vacated did not evaluate keeps v1's own pick, labeled `basis: legacy`. vacated-v1 passed its MAE bar in both
  reused splits (docs/role.md); its spot bar failed, so spot minutes take the unknown timing (.6).
- `COURTSIDE_FRAUD_WEIGHTS=v1` (in the pundit-watch job's environment) restores v1 exactly. Runs and freezes
  record `weights` (`fraud-weights-v1` or `-v1.1`); the run row's `version` stays `fraud-watch-v1` for
  autopilot's reader. FRAUD_BLOCK (0.6) and the discount (1 − 0.5 × fragility) are unchanged.
- On 11-25's data: 29 players blocked under v1, 5 under v1.1. Bassey 0.75 → 0.33, Shannon 0.64 → 0.56,
  Caleb Martin 0.59 → 0.44; Poole (0.73) and Grimes (0.69) stay blocked; Jordan Hawkins and Tacko Fall become
  blocked. The prospective scorecard keeps grading every flag, garbage minutes included.

## Runs and storage

`courtside fraud-watch run` (also run by the pundit-watch job after the judge, every 30 minutes
07:00–23:00 Pacific; a failure is recorded in the poll result and never fails the poll):

- `fraud_watch_runs`: flagged players (name, fragility, flag names; no reasons or numbers), appended when
  the result changes and at least every 6 hours. Autopilot reads this table.
- `fraud_watch_freezes`: the first evaluation per player per ET day, every evaluated player, flagged or
  not, with the full evidence.
- `fraud_watch_outcomes`: prospective scores.

All three are append-only (triggers reject UPDATE and DELETE), private under `COURTSIDE_DATA_DIR`, and
never reach publish. `courtside fraud-watch report` and `courtside fraud-watch score` are read-only and
token-free apart from appending settled scores.

## Display

`/api/eye-test` carries `fraud_watch` (the 40 most fragile players with flags, evidence and the
scorecard) and each flagged player's `fraud_watch` note; the player sheet shows it as one eye-test line,
labeled unproven. Nothing on the route acts.

## Autopilot (protection only) {#autopilot}

Autopilot reads the newest `fraud_watch_runs` row by SQL; it never imports this module
(`autopilot.fraud_read`). Missing, older than 18 hours,
a different version or unreadable means `unavailable`: no discount, no block, and the run continues.

- **Block.** A free agent with fragility ≥ `FRAUD_BLOCK` 0.6 leaves the planner's pool, and the
  `fraud_watch` guard refuses any step that still adds one.
- **Discount.** Below that, the free agent's projection (and the pre-pundit projection that
  `without_pundit` reads) is multiplied by `1 − FRAUD_K × fragility`, `FRAUD_K` 0.5, after the pundit
  term and before the shared shrink. Order per free-agent card: ESPN projection → minus fa-bias-v1 →
  × minutes factor → plus pundit → × fraud factor → × shrink × play rate.
- Rostered players are never discounted. A lower free-agent value can only lower the replacement bar
  (more holds) and an add's gain, so fraud watch never makes a drop more likely, never forces one and
  never authorizes a swap. Like pundit evidence, it may change which already-qualifying swap is chosen.
- The final pre-POST gate rereads the add's fraud row and aborts if it changed since the decision.
- The run journal records `fraud_watch` (version, status, as-of, block and k, and each discounted or
  blocked free agent's fragility, flags and factor). The step's add records `fragility` and
  `fraud_factor`. The ntfy push names only the guard ("fraud watch guard"), never values.

## One add rule (owner, 2026-11-14) {#one-add-rule}

`autopilot.fraud_blocks` and `FRAUD_BLOCK` are the one rule for every selector that can put an add in
front of the owner. Before 2026-11-14 (evidence from the code):

| Selector | Before | After |
| --- | --- | --- |
| Autopilot paid planner and guard | block + discount (`planner_basis`, `fraud_watch` guard) | unchanged |
| This week's add path, pickup rows (Radar) | block + discount (`planner_basis` pool) | unchanged; `basis.fraud_skipped` names who was skipped |
| Free lane (`free_moves.py`) | block, with its own `.6` literal | `fraud_blocks` |
| Next week's plan, Plan tab pickups, whatif paths (`whatif.planning_context`) | **missing**: Radar's saved values omit blocked players, so the rebuild priced them on ESPN's undiscounted projection (Poole 0.654 planned 11-20) | evidence carried onto the pool; blocked never planned or listed, `fraud_skipped` shown |
| Guarded-hold warning (`guarded_consider`) | **missing** | block + discount |

whatif prices an add the owner names even when blocked, on the corrected, discounted value, and its
sanity block says `blocked`. Not covered: form-v1's display-only shadow rows and the stash board, which
list players rather than choose an add.

## Prospective scoring

Each daily freeze is scored after the player's next 3 played games (fewer if 10 days pass after the
freeze; none voids). Outcome: `delta` = next mean FPTS − the frozen window's mean, and `fade` = the
next mean is at least 15% below the window. The scorecard (`report` → `scorecard`) compares, per flag,
flagged rows with unflagged players frozen the same days: fade rates, mean deltas and the flagged-minus-
control delta gap with day-clustered standard errors. `predicts_fades` needs 30 rows over 5 days and a
95% upper bound on the gap below zero. It is descriptive: nothing retunes or promotes from it; changing
a weight, threshold or the autopilot use is the owner's call and a new version.

`courtside fraud-watch replay` (read-only, saves nothing) replays `low_minutes_high_rate`, the one flag that
reads box lines only, as of 10:00 UTC each day from a week into the season, with the same window, league rate
quantile and outcome rule. It adds a second control: unflagged players at the same top-quartile rate on steady
minutes, so the plain regression of a hot rate is not credited to the flag. First run (2026-11-08, 7 days):
flagged −2.8 pts/g (fade 54%, n=117), same rate on steady minutes −2.7 (41%, n=289), all unflagged +1.2;
gap against the same-rate control −0.4, 95% [−1.4, +0.6]. The low-minutes part adds nothing measurable yet.
