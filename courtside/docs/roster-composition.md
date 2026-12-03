# Roster composition: Opus 5.5 review and shadow build

The owner requested Opus 5.5's judgment on 2026-11-01. Its recommendation is to
keep the lineup job and add an acquisition-path planner. Shadow acquisition
models share a daily scorer and the existing lineup job uses the same legal-slot
matching engine; this build does not migrate the live lineup job or equate its
forecast basis with the shadow model. A player's scheduled game is worth its full
expected production
only when it fills an otherwise empty starter slot. On a congested date, its
value is the improvement over the displaced player. Raw game counts and per-game
averages alone cannot decide between a permanent scorer and a flexible spot.

The seven-add allowance is one shared matchup budget, not seven adds per roster
slot and not a target to spend automatically. Multi-game holds can provide more
useful starts per add. A second flexible spot competes for those same adds, so its
value must be measured jointly. Protecting an unused add for an injury can have
value too; the current reserve threshold is an app rule, not an empirical fit.

## Evidence and limits

The [dated research note](../research/composition-review-2026-11-01.json) preserves
Opus's exploratory one-matchup audit. Some games were live and its no-move replay
was retrospective. No frozen pregame acquisition plan exists for that matchup.
The available free-agent snapshots also begin Nov 1. This is enough to motivate
better evidence collection, not to establish season-long streaming value or an
optimal number of flexible spots. Subgroup projection bias and matchup win odds
remain unvalidated; no new probability or subgroup correction is introduced.

## Shared daily scorer

`market.day_lineup(players, slates, counts, now, index, shrink=..., as_of=...)`
returns daily points, starter IDs, credited-start count, empty starter slots and
bench games. These are projected legal starts, not realized ESPN credits.
It uses existing `scheduled_day`, `_match_scheduled` and shared availability
assumptions in `forecast_model.py`. `market.evaluate` retains its previous output
and numerical behavior by selecting the existing fields from that daily result.

The lineup job continues to choose starters for an actual roster. It does not
receive or execute acquisition plans. The shadow acquisition planner scores the
full roster on each date, so permanent players, positional eligibility and
congestion constrain any prospective stream's value.

## add-path-v1

Radar saves private `add_plan` decision support. It does not replace existing
schedule-swap-v1/v2 results, change their ranking, or change trade credit.

- One to seven complete, consecutive dates, from today through the verified
  current matchup end. No assumed budget reset or silent clipping of a longer
  matchup. Missing calendar, counter, projections, schedule, point-scoring format
  or legal roster capacity produces a blocked diagnostic.
- Zero, one and two flexible slots; incumbent subsets come from the three lowest
  practical legal drops. Existing configured protections, patient holds, healthy
  IR rules and drop eligibility remain. Injured-streamer exits are deferred.
- The frozen observed top-100 ownership-sorted pool supplies ACTIVE, FREEAGENT,
  unowned candidates. Search shortlists up to 24 for one slot and 14 for two,
  ranked by their best contiguous residence of marginal legal points. This keeps
  late-week specialists from paying for incumbent games before acquisition.
  Under a time cut, ranking visits candidates in observed ownership order.
- Every new holder costs one add from actual remaining matchup acquisitions.
  Hold transitions remain available. Every intermediate roster must meet position
  caps, and no player dropped inside a path can be reacquired in that path.
- A slot has one holder per scoring date. Today requires verified open roster
  timing and unlocked players; otherwise the earliest prospective change is
  tomorrow. Future steps depend on availability, health and lock rechecks.
- add-path-v1.5 caches the legal daily transition graph and searches each adds-used
  count with an admissible suffix bound. The bound relaxes no-readds; actual paths
  never do. Histories retain holders, adds used and dropped ids. Equal final daily
  states merge only when future legality and prefix constraints are equivalent.
  The 6,000-node allowance counts candidate ranking and history-state expansions,
  not cached suffix-DP work. There is no beam or wall-clock cutoff. `truncated`
  stays true whenever any declared subset/count search is unfinished; an
  untruncated result is exact within the existing ranked-target/drop limits.
  See [runtime and convergence evidence](add-path-search.md). Changed plans are
  changed assumptions, not a demonstrated fantasy-results improvement.
- The best complete paths form an adds-used curve. At least three usable scoring dates
  from the earliest effective date remaining triggers the provisional rule to keep one add unless its incremental
  value is at least 15 points. At expiry, positive incremental points can justify
  spending it. Ties favor fewer adds; spending all seven is never required.
- Sensitivities remove the first conditional target (none for today-only plans) and reduce only pool means to 80%, without
  changing core-roster means or adding a second forecast shrink. A skipped
  sensitivity is unknown, not zero. These local shadow scenarios are not forecast
  assumptions promoted into `forecast_model.py`. Main-search and sensitivity
  truncation are separate. Full-budget early-week searches can exhaust the node
  allowance and omit the conditional-target sensitivity. The 80% pool check
  replays the selected path completely,
  without reoptimizing its swaps or dates. It can report lower gain than a second
  search; an incomplete replay remains unknown and fails the autopilot guard.

Output includes budget and lock evidence, baseline daily roster starts, flex/add
curves, dated add/drop steps and reserve decision, sensitivity coverage, runtime
and truncation. Incumbent cuts require the trade-before-drop review; their
long-term opportunity cost remains unpriced. Only an eligible step for today can
be reviewed for immediate action, and every exact transaction still needs the
owner's explicit yes. Later steps are conditional scouting, not a queued order.

Radar failure omits the planner block and preserves existing assessments. Plans
are frozen in private append-only `add_path_plans`, hash-deduplicated without
runtime/capture timestamps. Normal collection makes no additional network reads
for this planner and no worker model calls.

## Final credited-day archive and stream-audit

Simulation saves allowlisted final player-day evidence privately in append-only
`credited_day_snapshots` before the current-matchup performance display rolls
forward. A final day and final player game are required; unknown actuals remain
unknown. A confirmed credited DNP is a zero, not a missing observation. Bench and
IR games never contribute to credited production. Later corrections append a
snapshot, and the audit selects the latest evidence rather than double-counting.
No private projection values are copied into the credited-results archive.

`courtside stream-audit --matchup 2` reads SQLite in read-only mode and makes no
ESPN requests. It reports observed acquisitions, final credited starts and
points after acquisition, DNP zeros, per-acquisition results and missing coverage,
including unknown credited games attributed to their acquisition where timing is known.
A pickup gets credit only when the recorded acquisition predates the tipoff;
points before pickup, after a drop, and acquisitions before the matchup do not
become that matchup's stream production. It scopes production to the owner.

Frozen plan and no-move daily starter IDs can be scored against available final
outcomes. Missing outcomes make the total unknown, and hypothetical lineups are
labelled unless the actual credited lineup matched. Late captures cannot become
pregame evidence. Without complete historical rosters/outcomes, the audit does
not invent a no-move counterfactual. Forecast-versus-realized evidence is private
and does not automatically calibrate the planner or publish a model improvement.

## Deliberate follow-ups

1. Add a rolling four-week composition function `V(roster, shared_budget)` and
   compare `V(after, B) - V(before, B)` for trades. Both sides must get the same
   ability to stream. This replaces asymmetric after-only credit in shadow;
   summing a generic stream bonus onto trade value would double-count flexibility.
2. Validate cached schedules before treating thin calendar weeks as real. Keep
   current-matchup points, next-weeks opportunity and rest-of-season role/durability
   separate. Never extrapolate today's free-agent pool unchanged for a season.
3. Collect pool-survival and realized acquisition evidence across matchups, then
   evaluate uncertainty, reserve value, injured-streamer exits, waiver-clearing
   candidates and verified resets. Until then no inferred waiver-clear rules,
   future pool ownership or return dates are treated as facts.
4. Add an outcome source for hypothetical pool players and dropped incumbents;
   the current roster-only archive cannot settle most unadopted plans. Select one
   pregame capture per date for aggregate evaluation rather than counting each
   repeated capture as an independent result. Keep shadow captures for at least
   eight settled matchups and compare paired
   credited outcomes with both no-move and schedule-swap-v2. Report missing
   coverage and forecast/realized ratios. Captures alone do not establish a win.
   A promotion needs independent review and evidence; it can change ranking, never
   transaction authority. A private Home display follows clean captures later.

Forecast reach: this build reaches only private Radar shadow planning and audit.
The shared scorer extraction preserves existing schedule-swap-v1/v2 numbers.
It does not reach matchup v2 probabilities, season v1, trade odds/workbench gates,
public snapshots, or lineup-job behavior. Season v1's assumed OUT-player return is
not copied. Long-term composition and season-v2 integration remain future work.

Additional limits: season means and the ownership-sorted pool can miss sudden role
changes and low-owned streamers. Outside the reserve rule, any positive gain can
reach a today-action proposal; there is no fitted minimum transaction edge. Trade
review and exact owner approval remain necessary. Truncated paths and full player
cards can change the evidence hash or use extra storage. The archive can only
retain a final day seen before the matchup rolls over; late stat corrections
after rollover need a future historical backfill source.
