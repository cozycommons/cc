# Playbook

Owner, 2026-11-07: "learning what works and doesn't, and how to play." Fix forward from the Fable,
Astra, Sol and Terra reviews of 2026-11-07. Everything here starts display only and unproven under the
[strategy contract](strategy.md); only the owner promotes a rule into autopilot.

## What the reviews found

- Team 12 beat us by keeping pickups with a lasting role (`courtside streaming`); Team 7
  churned. Our adds score the fewest points per game: we buy games, not players.
- The engine values every player on today's mean, so it cannot hold a speculative riser. The
  "upside flier slot" move shape had no implementation.
- Minutes trend went into autopilot before its gate and cannot tell a role from a borrowed role.
- Rivals stream on habits we can read. Their picks are predictable or they are not; that is testable.

## Pieces, in build order

| # | Piece | Question it answers | Status |
|---|---|---|---|
| 1 | **Snipe backtest** (`courtside playbook`) | When a rival adds, how high did that player rank on each rule (stream value, ESPN projection, % owned rising, % owned)? Top-1/3/5 hit rates against the random rate, per team | Built, playbook-v1 |
| 2 | **Snipe board** (`courtside playbook`) | Who are the streamers' likely next targets, under the rule that predicted best, and which of them are also our plan's step (contested: move first) | Built, playbook-v1 |
| 2b | **Board freeze and score** | Each Pacific day (out-starter job) freezes the board with our engine's verdict per player (planned, passed with reason, unknown with reason; legacy rows retain not weighed) and the rest of the pool as control; after 7 days: rival takes and points over ESPN's projection, board, engine-passed and control. One owner-run backfill for 2026-11-07 (Burries, passed by our engine, taken by Team 7 5h after the board named him) uses only rows saved before that add and is labeled backfilled | Built; first scores 2026-11-14 |
| 3 | **Flier candidates** | Free agents whose minutes are rising against ESPN's projection for a reason that should last: no shooting luck or tiny sample flag, and a borrowed role only when the teammates it is borrowed from played at least the minutes gained and each may be out 14+ more days, on any of three triggers recorded with the freeze and scored separately: ESPN's return date, a date pushed later twice (ESPN's first date is a next-game placeholder: 17 of 18 changed dates moved later, 2026-11-03..08), or a re-evaluation window in ESPN's comment ("re-evaluated in two weeks"). Two more, display only until the owner promotes them (2026-11-08): **severity**, ESPN's injury detail is Surgery, Fracture, Tear or Rupture (five seasons of official NBA reports, `scripts/injury_severity_study.py`: of players already out 3 games, 72% with surgery, 60% with a fracture and 69% with a tear missed 7+ more, against 33% for a strain, 28% for a sprain and 16-23% for a bruise or soreness), and **timeline**, a duration stated in ESPN's comment ("miss four-to-six weeks", "a four-week timetable", "out for the season"; a range counts its low end), counted from the comment's date like the re-evaluation window. A comment rewritten later restarts that count, so it can run long. The judge's temporary_absence question skips ordinary injuries, so it is not a trigger | Built, playbook-v1 |
| 3b | **Pundits vs this league** (`courtside playbook`) | Each creator's first add/stream/buy take per player against the league's first add within 14 days: ahead, behind or not followed | Built, playbook-v1 |
| 4 | **Freeze and score** | Each Pacific day freezes the top fliers and every other free agent as the control; after 14 days, points per game over ESPN's baseline, flier against control | Built; first scores 2026-11-22 |
| 5 | Borrowed-role control in minutes-trend | Any player fraud watch flags `borrowed_role`, free agent or ours (owner 2026-11-08), keeps a minutes factor of at most 1 in autopilot, unless the borrow lasts on the flier rule's triggers (owner 2026-11-08; the rule now lives in `autopilot.py`, which playbook imports). The triggers are still unproven: lasting-borrow fliers score from 2026-11-22 | Built (autopilot.md#minutes-trend); resets the readiness streak, which the owner accepted 2026-11-06 |
| 1b | **Herd quality** (`courtside playbook`) | Do a rule's top 5 outscore the rest of the same pool over the next 7 days, raw and over ESPN's projection? | Built, playbook-v1 |
| 1c | **Luck and foresight** (`courtside streaming`) | Permutation test of each team's net per add; did minutes or points in the 3 games before an add predict its next 7 days? | Built, streaming-study-v1 |
| 6 | Flier slot in whatif | Holding a flier vs streaming that spot, in playoff % and title %, not only points | After 4 has scores |
| 7 | Plan vs hold backtest | next-week plans scored against holding, on the same settled outcomes | After 2026-11-15 |

## How a piece earns weight

1. Frozen before the outcome, with its control frozen the same day.
2. Scored on what happened after the freeze, failures included.
3. Promoted only by the owner, after it beats its control. A snipe rule that does not beat the random
   rate is retired, not tuned until it does.

Sniping and denial spend adds from the shared weekly budget. A deny is worth it only when the player is
also useful to us; the board marks that, it never recommends spending an add only to block.

## Board engine verdicts, 2026-11-13

New freezes evaluate each board name against the saved pickup planner's exact
`add_plan.replay_inputs`: the corrected prices, fallback price, slots, protections,
locks and shared budget. A constrained first add is compared with the selected
week path, with both net values retained in the reason. This is a bounded search,
not proof of an optimum. Planned means selected in the saved week path. Passed
states an eligibility or constrained-path reason. Unknown states the missing
price, replay, date or coverage that prevents a verdict. Fallback prices retain
`no ESPN projection: priced from recent games, unproven`.

Previously `engine_view` checked only membership in saved add-path candidate IDs
and planned step IDs, including next week's steps. Nonmembers became “not weighed”
without a pickup evaluation. Even a projected player could receive that label
when the saved plan was blocked before candidate enumeration. Old rows are immutable;
they retain their original labels. The 2026-11-12 freeze at 08:14:50 UTC predates
59af2cf (18:03 UTC), so its missing-projection players could not use that fallback.
The 08:01 plan was calendar-blocked with no candidates, whereas the 08:14:43
capture contains Melton. Archive insertion timing is not recorded; concurrent
collection exposing the preceding blocked plan is the supported explanation,
not a proven insertion timeline. Replaying the saved 08:14:43 corrected inputs
forces Melton at net +0.0 versus the chosen +22.1; Mamukelashvili has no price
in that replay, so his verdict is unknown. Neither the new verdict nor a constrained replay
is an acquisition recommendation or an input to a decision path.

## form-rank-v1 protocol (registered 2026-11-13, before first freeze)

**Question:** Does heat5 select better real-league free agents than the corrected
per-game values used by pickup rows? Display only, unproven, promotes nothing.
One candidate, one prospective trial; no tuning or alternate windows.

- **Rule:** raw mean league FPTS over exactly the last five settled played games
  observed before Radar's as-of timestamp. Require five games and at least one
  in the last 15 days. Ties break by ascending player ID. Reuse
  `free_agent_form.value()['last5']`; require five rather than form-v1's three.
  No fitted shrink, ESPN blend, or play-rate multiplier. Backtest v2 applied a
  play-rate multiplier; this owner-requested raw heat5 ranking is a prospective
  test of the live rule, not an exact replay of that arm.
- **Pool:** Radar's real saved top-100 ownership pool, ACTIVE and FREEAGENT,
  with a game in the next seven complete Pacific calendar dates (tomorrow
  through day +7), a finite corrected pickup price and valid heat5. Both arms
  use this same pool. Missing form or price is excluded with a reason; report
  pool size and exclusions. Fewer than three means no freeze. The baseline
  ranks by saved `basis_values.values`, source autopilot, including the owner's
  missing-projection fallback and its unproven label. This compares per-game
  selection values, not legal-start package net gains.
- **Freeze:** out-starter saves at most one append-only freeze per Pacific day,
  from a same-day Radar capture at most six hours old. Save each arm's top three,
  both as-of values, NBA team, scheduled target dates, source timestamp and exclusions.
  No retrospectively inserted trial days.
- **Metric:** each pick's total realized league FPTS divided by its frozen NBA
  team's scheduled games in the target dates, zero for missed games. Each arm's
  daily score is the equal-weight mean of three picks; paired difference is
  heat5 minus baseline. Shared picks remain in both arms. Rival adds after freeze
  through the target window are recorded separately, not censored or zeroed.
  Require one settle day plus observed box evidence that every scheduled team
  game happened; incomplete team coverage or unreadable points stays pending.
  No games on the frozen schedule means ineligible. A trade during the window
  remains on the frozen-team denominator and is a limitation.
- **Bar:** mean daily paired difference **at least +2.0 FPTS per team game per
  pick**, matching the roughly +2 backtest reference (+2.19 pooled heat5 top-3).
  This is an owner evidence bar, not a significance or promotion claim.
- **First read:** **2026-12-18**, only with **at least 28 fully scored daily
  pairs**. If coverage or missed freezes prevents 28, stay pending until 28;
  do not lower the bar. Before then show rankings and counts only, no realized
  outcomes or aggregate effect. At and after that gate show daily pairs and
  the running mean, labeled descriptive. Overlapping seven-day windows and
  repeated players are dependent, so 28 days is not 28 independent weeks.
  No repeated significance tests and no automatic promotion.

`courtside playbook` and `--json` expose the trial. There is no existing playbook
API or tab. The trial reads saved data only; no forecast, lineup, autopilot,
trade gate or publish path reads it. Form-v1 still provides its separate Moves
rows; this trial does not replace that pass or claim improved forecast accuracy.

## pick-quality-v1 (registered 2026-11-21, before scoring)

Owner, 2026-11-21: "we need to do better on pick ups invest in that". Our adds score 21.7 FPTS per added game
against Team 11's 25.9 (streaming-study-v1) while we gain more games. The board scorecard now also scores our
own plan's adds from each freeze's pool: players `engine_view(before=frozen_at)` lists as planned (add-path steps
and next week's plan saved at or before the freeze), points per played game over the next 7 days, against the
board and the rest. `courtside playbook` prints one line per freeze and a running paired summary (board minus ours,
freeze bootstrap 90% interval, days ours better), labeled with its look count. Protocol:
[research/pickups/protocol.json](../research/pickups/protocol.json); 20 paired freezes, judge 2026-12-22, bar
+2.0 pts/g. Display only; a ranking change after it is a separate owner decision with its own backtest.

