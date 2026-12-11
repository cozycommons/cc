# What-if (whatif-v1)

Owner, 2026-11-06: every add/drop analysis runs through the engine, not per-game value × games by
hand. Hand math called Draymond Green replaceable, but he was our only C-eligible player with a
Saturday game. Dropping him would have left Saturday's C slot empty.

An illegal swap (for example dropping an IR player for an add, which overfills the active roster) prints
`ILLEGAL: <reason> · no gain shown` and `matchup ILLEGAL · next week ILLEGAL · rest of season ILLEGAL`, and
no day rows, path or gains (owner 2026-11-22: a +90.7 printed beside "ILLEGAL" for Goodwin/Murray was quoted
as a gain). Read a whatif whole or by its `matchup` line, never through a filter that can drop a verdict.

## Run it

```
courtside whatif --drop 'Draymond Green'                       # cost of losing him
courtside whatif --add 'Mikel Brown Jr.' --drop 'Quentin Grimes' --next-day
courtside whatif --add 'Mikel Brown Jr.'                       # engine picks the drop
courtside whatif ... --refresh   # fresh read-only Radar capture first; --json for the full result
```

`GET /api/whatif?add=<id|name>&drop=<id|name>[&next_day=1]` returns the same result. `/api/radar` carries
a `whatif` block: `need` (positional need per rostered player) and `swaps` (each plan step and one-for-one
pickup row, keyed `add:drop:effective_date`).

## What it computes

- **Inputs**: Radar's saved snapshot, with no ESPN reads. The values are the corrected per-game values that
  add-path-v1.2 and schedule-swap-v2.2 ranked on (`basis_values`, autopilot's FA bias, minutes trend, pundit
  and fraud chain). A projection is recovered as value / (shrink × ACTIVE play rate). The rebuilt baseline
  must match the planner's saved one within 0.5 points, or the what-if is blocked. Without the corrected
  basis it falls back to ESPN projections and says so (`basis: espn`).
- **Value steps**: Radar saves each card's chain (`basis_values.steps`): ESPN → FA bias → minutes factor →
  pundit → fraud factor, each on the per-game value scale. whatif prints the add's and drop's, leaving out steps
  that changed nothing. Snapshots before 2026-11-08 have none.
- **Days**: `market.scheduled_day` + `espn.lineup._match_scheduled` (the engine behind
  `market.day_lineup`) for every remaining matchup day. The schedule is rebuilt from the cached season
  schedule, as form-v1 does.
- **Effective date**: add-path-v1's rule. Today while the add lock is open, else tomorrow. `--next-day`
  forces tomorrow. Days before the swap are identical.
- **Per day**: credited starts and points before and after. Slot reasons come from coverage: a position
  slot type is "empty without X" when someone playing could fill it before and no one can after.
- **Totals**: the matchup delta, plus a rest-of-season per-game delta against autopilot's hold bar. ESPN's
  number appears only as an "ESPN +N" comparison.
- **Flags** (labels, never gates): guarded hold, hold list, pins, policy protection, added today (league
  activity and local journals), draft patience, IR, injury, waivers, denied add.
- **Add only**: constrain add-path's first add and effective date. Its keep-cost objective chooses
  the drop and later steps. An exact `--add --drop` forces both ids. The report prints the path's
  net and keep cost spent beside the existing exact-pair per-day comparison. A blocked path says
  why; protected drops are never alternatives. Path totals include conditional later moves, so they
  can differ from holding the first swap through matchup end.
- **Positional need**: a rostered player is the only playing player eligible for a position slot (UTIL
  aside) on a remaining matchup day. Home's lineup rows and the not-playing strip show one mark ("C Sat").
  Plan and pickup drop rows show "Only C Sat". The player sheet shows the per-day dots.

## Limits

Display and read-only. No planner, autopilot run, guard, lineup job, forecast or publish path reads it.
It prices a swap on
the same projected legal starts as the planners. These are not realized ESPN credits, and the long-term
cost of cutting an incumbent beyond the per-game delta is unpriced. A what-if authorizes nothing.

## Scenarios and the lock (2026-11-06)

- `--activate NAME --drop NAME` prices a forced IR move: our player in IR (healthy, so ESPN wants him out of IR)
  moves to the bench in place of an add; before, he does not play, as in IR (owner 2026-11-08).
- IR moves (`ir_moves` in /api/radar's what-if block, owner 2026-11-08), shown in Moves' "Ways to spend your adds"
  after the top three: **activate** an IR player who is healthy or ESPN lists back by the end of next week (the
  shared availability rule prices his first game back at the day-to-day rate, 0.6, then 0.97), and **stash** an
  OUT free agent listed back by then into an open IR slot, the drop waiting for his return date. Each carries the
  engine's best drop (`best_drop`, keep-cost objective). A stash is marked "Do in ESPN": `courtside swap` refuses injured
  adds, and whether ESPN takes an add straight into IR is unverified (no read-only check exists). The league's
  `isBenchUnlimited: true` is also unverified against the 3-slot bench the lineup job and swap guard assume.
- A waiver add counts only from the Pacific day ESPN clears him (`waiver_date`), this week and next.
- `--sits NAME[@YYYY-MM-DD]` (repeatable) is an owner scenario: that rostered player sits that day (every
  remaining day without a date), on both sides of the comparison, e.g. a questionable player ruled out.
- After today's lock, the baseline check compares only the days after today: the planner may have priced
  today's games as still `pre` minutes after the first tip, while the rebuild locks them.
- ESPN's `rosterLocked` is today's lock; a next-day swap is not refused for it (`courtside swap --next-day`).
- Next week (owner, 2026-11-06: weigh next week too): when the cached schedule covers the following
  seven days, the same swap is also priced over that matchup week (`next_week`: delta, starts, per day),
  with today's locks cleared. It is roster quality only, before that week's own streams (fresh adds).

## Trades (2026-11-07)

`courtside whatif --partner TEAM --give NAME --get NAME [--get NAME] [--drop NAME]` prices one exact trade
with the trade workbench (`workbench.evaluate`: V(after) − V(before) per team over its 4-week horizon,
playoff days weighted) on the saved workbench snapshot; run `courtside trades` first when the roster changed.
Each player shows two lenses:

- **Projection**: ESPN (public) and ours (private), the workbench's per-game values.
- **Form**: box-line FPTS/g, games and minutes in tags' recent window.

An uneven package's forced drop skips guarded holds
and autopilot hold pins and cuts a healthy player first: the workbench values an OUT player at 0 for the
whole horizon, so cutting one (even a starter out two days) looks free. That OUT-cut reading is printed
beside it; `--drop` names the cut. Owner only, read-only: trades have no execution path.

The display-only out-starter pager may call whatif to name a paid fill when add-path
has no step. This imports no execution path and does not loosen any paid-swap guard.

Trade mode also shows autopilot's corrected per-game value for every piece,
through `autopilot.planner_basis` and `ros_value` on saved roster entries with
the current shrink. The check labels the return above, below or at our price
based on return minus give.
Missing values produce unknown. A workbench/autopilot disagreement above 3/g
is printed per piece. This check is unproven, display only and gates nothing.
Partner values show before/after market-heat-v3 form with its inputs. Whatif
reapplies today's settled form to the saved workbench; the trade board receives
the term on its next scheduled capture.

Trade output pairs our four-week lineup gain with the partner's ESPN, Market
and private lineup gains in FPTS/week. It lists the exact modeled cuts and roster
limits for both sides. If the saved board checked the exact package on the same
capture, whatif prints the partner's playoff odds and their change in percentage
points. A modeled loss is marked unlikely.

Market context gives the partner's ESPN and perceived legal lineup gains, with
a brand premium flag where applicable. Consolidation prices the exact 1-for-1,
2-for-1 or 2-for-2 on matched one-add budgets. It shows both teams' four-week
points, March points and playoff and title odds separately from the standard
workbench. [Consolidation](trades.md#consolidation-consolidation-v1)

Whatif also prints [games-missed-v2.1](games-missed.md)
remaining-game shares and the availability-adjusted price when every piece can
be priced. It shows an unknown-history caveat alongside the plain price if
coverage is incomplete. March and injury sensitivities name adjustments that
erase a positive piece-price gain.

## Realized-production experiment (2026-11-12)

The [trade-value walk-forward study](trade-value-study.md) found no candidate
that cleared its overall and top-50 shipping bar. Trade mode retains the existing
autopilot our-price check; no `trade-value-v1` was promoted. Its availability
discount remains in that per-game price. Season-risk's further share scaling
remains a known follow-up, not a correction delivered by this experiment.


## Lead guard

[lead-guard-v1](lead-guard.md) adds a current-matchup odds check, an earliest safe date and
`courtside whatif --add NAME --when` (API `when=1`). A loss of at least 1.0 percentage point
blocks manual swap apply unless the owner gives `--allow-matchup-risk`; unknown fails closed.
The check uses matchup v2's saved basis with optional saved rest-risk probability scaling,
while the existing points columns retain the planner basis. The threshold is an unproven app rule.

## Next matchup and deep reserves (2026-11-14)

`courtside whatif --add 'Will Richard' --next-week` selects the drop with add-path's
keep-cost objective over the next matchup's seven dates, printing the same per-day
starts, points and slot reasons. It uses next-week's shared roster preparation:
a fresh acquisition allowance, confirmed pending next-day roster steps already in
Radar, pending claims assumed won, healthy IR releases and known waiver clearance.
The output names those assumptions. `--next-day` and `--when` remain current-matchup
questions and cannot be combined with `--next-week`. This is a conditional scenario,
not transaction approval; the current-matchup lead guard does not price next week.

An add missing from the saved pool triggers one bounded, read-only available-player
GET through the shared gateway (15-minute cache). Name matching must be unique;
rostered players are excluded by ESPN's available-player filter. The scenario card
is priced through the existing saved-history fallback and corrected planner basis,
and is not written back into Radar. An unknown price or infeasible forced path still
blocks rather than inventing a drop.

## Sanity block (sanity-v1, owner 2026-11-14)

Owner: "we should also make sure to sanity check the outputs of our model as we use it ... is waivers
something I can rely on and were we confident in who we are dropping and adding?" Every whatif (current
and `--next-week`, CLI and `--json` as `sanity`) ends with one line per side, and each `/api/plan` step
carries the same `sanity` object (`backend/courtside/sanity.py`, display only):

```
sanity add Kevin Huerter: fraud 0.11 (borrowed_role) · role bench, rotation, growing (teammate out) · news: nothing in 3 days · ESPN ACTIVE · free agent · not dropped by us in 30 days · no second nights · ESPN projection, autopilot-corrected → caution
sanity drop Jalen Green: fraud 0 · role starter, rotation, shrinking · news healthy · ESPN ACTIVE · no second nights · ESPN projection, autopilot-corrected → clean
```

- **blocked**, a hard rule: an add at or above fraud watch's `FRAUD_BLOCK` (the planners never add him;
  whatif still prices an add the owner names, on the corrected, discounted value), an owner-denied add,
  or a drop that is a guarded hold, hold pin or same-day add.
- **caution**, any soft flag: an add with fraud flags, a shrinking role (a growing one for the drop), a
  news-watch alert class or ESPN conflict, an add not ESPN ACTIVE, an add on waivers, a re-add of someone
  we dropped in the last 30 days (saved league activity), or a price that is ESPN's alone or the unproven
  recent-form fallback.
- Second nights in the window are listed, not flagged: rest-risk-v2 already prices them. A rostered
  player's fraud flags are information on the drop side. Missing evidence never blocks.

It changes no price, plan or guard; role-v1's full line still prints above it.

The add side carries a `form context` check ([decision](decisions/2026-11-29-form-context.md)): is his
recent form from the role and health he has now? Over his last 7 team games it is `caution` when he came off
the bench in his latest game after starting 3+ of the 5 before it, missed 2+ games, or has played at most 2
games since 2+ straight absences. An absence row for a game that tipped within 36 hours and has no collected
box line is left out, since box lines land the morning after. Example (11-29): Jaxson Hayes, bench behind a
returning Jusuf Nurkic after starting 4 of 5, is `caution`; Keegan Murray, 7 of 7 starts, is not.

Both sides also carry RotoWire's latest note when it is at most 4 days old (`player_notes.py`, ESPN's public
athlete overview through the read gateway, cached an hour; [decision](decisions/2026-11-29-whatif-notes.md)).
Keyword tags (`injury`, `availability`, `role`, `rest`) come from the headline and the story's sentences about
him, so a teammate's injury does not tag him; a tagged note makes an add `caution` and is information on a
drop. A tag means "read this note", not a verdict. Only whatif reads notes: the Plan API and next-week stay
local-only.

## Stacked moves (stack-v1, owner 2026-11-16)

Owner: "We should catch ourselves messing up with the stacking moves agreed." On 11-16 a Suggs-for-Gafford claim,
an SGA offer sending Zion and the planner's Cam Johnson-for-Turner step would together have left Bam (day-to-day)
as our only center; on 11-10 Draymond Green, a center, went for a one-day stream. Each move looked fine alone.

- Radar reads `mPendingTransactions` on its own (the shared cached league snapshot carries a fixed view set);
  `pending_moves.uncertain` saves `pending_offers`: our PENDING
  waiver claims and the trade offers we sent (our side accepted), with ids, names and incoming player cards. An
  offer another team sent us is left out until we accept it.
- whatif's headline stays on today's roster. When moves are pending it adds two lines: `pending, not yet landed:`
  and `if they land (stack-v1):` with the same move priced on the roster as if every pending move landed now
  (matchup points, starts, slots it empties). Incoming players the pool does not carry are priced on ESPN's
  projection and named; a move whose player already leaves or arrives in a pending move says so.
- sanity-v1 adds a `stack` check on the drop side: a drop that leaves PG, SG, SF, PF or C with one eligible player
  who is not OUT (IR excluded), or nobody, once pending moves land, is `caution`. It reaches whatif and every
  Plan step's sanity chips. Display only: no plan, price, guard or autopilot path reads it.
