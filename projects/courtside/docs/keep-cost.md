# keep-cost-v1 / keep-cost-v2

## holds-absolute-v1 (owner, 2026-11-22)

Owner: "Follow the data 100% agreed", after [planner-rules-v1](../research/league_sim/results-planner-rules-v1.md)
(look 9): the priced-hold planner (any non-starter droppable when week gain minus keep cost clears the minimum) lost
1,147 points a season to autopilot's shape (3 rotating spots, holds never cut; ±372, all 6 dev seasons; 2026 reused
+818; title 1.8% → 7.8%). A hold's durability-scaled keep cost can round to 0 (Lillard, 29.78 × 0.84 < 25.47) and
make him the cheapest cut. `autopilot.keep_cards(holds_absolute=True)` adds `hold list` to `never_drop_reasons` for a
hold-list hold with no `drop_after` this week. Autopilot's plan and `planner_basis` (Plan, Home, pickup rows) pass it;
whatif and `holds` keep pricing holds so an owner's exact cut stays measurable. Keep costs still price every other
drop, and `--risk-budget` is unchanged. The sim's planner is a greedy daily model, so the size of the gap is
uncertain; its sign held in every season.

## march-v1 term (owner, 2026-11-12)

Keep cost adds `MARCH_WEIGHT` (0.10) of each card's March schedule edge, floored at 0 overall
([march.md](march.md)). `courtside autopilot --march off` removes it and prices keep-cost-v2 exactly.

## keep-cost-v2: durability (owner, 2026-11-12)

Owner: "Ok promoted", after the [walk-forward](games-missed-walkforward.md) (ledger row (h),
[experiments](experiments.md)). Keep cost becomes
`max(0, corrected value × durability − replacement) × games`, where durability is
`games_missed.relative_factor(risk)` for the player's games-missed-v2.1 risk: share of team games
played / horizon-v1's league long-run rate (0.773). The relative factor is deliberate: the
walk-forward found shares 5–10 points optimistic for nearly everyone, so the level error mostly
cancels in a relative price (the worst decile's extra tail error does not).

- `autopilot.durability_read` reads the packaged history plus saved box lines from SQLite, no network.
  `keep_cards` puts `keep_durability` (`factor`, `share`, `status`) on roster and pool cards alike,
  so a fragile free agent's terminal keep credit is scaled the same way as a fragile incumbent's.
- Missing history, or a history read that fails, is factor 1.0 flagged `unknown`; it never blocks.
- `keep_components.durability` carries the factor into `courtside holds` (share bar and ×factor),
  whatif's keep-cost line and Plan (the existing plays bar shows the share).
- Rollback: `courtside autopilot --durability off` (default on). Off puts no factor on any card and
  prices exactly as keep-cost-v1. The config key changes the autopilot config fingerprint, so
  readiness-v2's clean-run count restarted at promotion, as row (h) expected.
- Hold-list membership, guarded holds, pins, execution guards, forecasts, lineup and publish are
  unchanged; only keep prices move.
- Tripwire, not gate: the prospective test (row (g), `courtside durability --forward-test`).
  If its registered verdict fails, turn durability off.
- The pile-up line is a floor ("at least N%"): in the walk-forward real late-season pile-ups ran
  ~58% vs 26% predicted. Display only; no correction factor.

## keep-cost-v1

Owner, 2026-11-10: “You want to price holds in terms of priority”, then “Go”.
The week planner is add-path-v1.5 ([search evidence](add-path-search.md)). Its objective is matchup gain minus incumbent
keep cost spent plus keep cost of newly added players still on the final roster.
An intermediate streamer earns no terminal keep credit and spends no incumbent cost.

Keep cost is `max(0, corrected value - replacement level) × games` in the seven
calendar days after matchup end (`KEEP_HORIZON_DAYS`). Each priced card carries
value, replacement, games and the inclusive horizon. Replacement is the existing
hold-list replacement level. Missing horizon coverage or replacement blocks planning.
Pundit adjustments already enter corrected value; no additional price is added.
This is a stated opportunity-cost assumption, not a validated forecast improvement.

`never_drop` covers owner guarded holds and hold pins, OUT/IR players and ESPN
undroppable players. DAY_TO_DAY alone does not lock a player. Same-day acquisitions
and roster/lineup locks live in `drop_locked_today`; they expire for later scoring
dates. Cards retain explicit reasons for both kinds of restriction. Other holds
remain visible but become prices in week planning. The three cheapest eligible players enter the bounded search.
The planner explores at most 6,000 counted candidate/transition nodes, apportioned
across subsets and scoring dates so early-day permutations cannot consume the
later-day allowance; truncation remains explicit. Elapsed time is diagnostic only.
A saved Radar swap path is also a candidate, revalidated against current cards,
dates, locks, ownership, acquisition budget, health and protections. Its net is
a lower bound when feasible, even when the search truncates. It grants no execution
authority and cannot bypass a live guard. Captured step values are replaced by the
current cards before scoring.
The selected path's low case replays pool values at 80%, without reoptimization.

Radar calls `autopilot.planner_basis`; saved-plan consumers rebuild older versions
from captured corrected values. This reaches Home, Plan, whatif, holds, next-week
and exact owner plan approvals. It changes no matchup/season forecast or lineup job.
The closure gains no modules; radar.py and ESPN code remain unchanged.

Unattended shadow/live execution keeps the hold list, rotating spots, pundit/shop
holds and every existing execution guard. It also requires path keep cost spent
plus previously committed cost this matchup to fit `autopilot --risk-budget POINTS`
(default **0**). Live intents count even if their outcome is unresolved; shadow
spending is tracked separately. Approval of exact ids/date bypasses only the soft
hold and risk-budget checks. Absolute protections, fresh state, acquisition reserve,
minimum gain, 80% sensitivity and final pre-POST gate still apply.

`courtside holds` lists the roster by keep cost, with locked rows marked and all
components. Pin-release opportunity cost remains owner-only and display-only.
Plan headings show gain, low case and keep cost spent; whatif shows both sides'
keep costs. Private prices never enter notification text.

Run `PYTHONPATH=backend python scripts/keep_cost_replay.py --db BACKUP` offline.
It opens SQLite read-only, pairs saved plans with prior hold lists, reports first-step
changes and uses the existing complete-settled-game scorer where scoring inputs exist.
Historical add-path archives lack the complete roster, pool, rules and calendar
needed for an exact replay. They are explicitly unavailable, not synthesized from
future snapshots. New captures retain `replay_inputs` for reproducible comparisons.
Replay evidence does not promote a model or authorize a transaction.


For a side-by-side comparison, run:

```sh
PYTHONPATH=backend python scripts/keep_cost_replay.py --db BACKUP --compare-radar --json
```

The comparison loads the frozen production v1.3 engine in
`scripts/fixtures/add_path_v13.py` outside the runtime package, rebuilds both
engines on every retained full-input capture and the latest reconstructable Radar
snapshot, and checks repeatability and the feasible v1.3 net floor. SQLite opens
read-only. The v1.3 reference retains its original wall-clock limit; v1.4 remains
deterministic. Historical archives without inputs remain unavailable.

## One drop objective

`add_path.build(first=...)` constrains the first add id, drop id, effective date,
or an empty-start fill. A list constrains an ordered prefix for pickup pairs.
Required targets and legal forced drops remain in the bounded candidate search.
An infeasible constraint blocks rather than falling back to an unrelated path;
a feasible negative path remains visible. The objective and acquisition reserve
are unchanged.

Whatif, paid empty-start fills and pickup rows use this search. Paid fills require
a positive path net and a first step effective today that credits an extra start.
Notifications contain names and total matchup net only. Pickup rows retain their
historical immediate-roster gain/day fields and store `net`, `keep_cost_spent`
and `path` beside them; ranking uses `net`.

Autopilot selects the week planner's first step and uses the same planner with
one acquisition to price its conservative standalone minimum-gain and 80% guards.
Those guards, protections and execution permissions remain unchanged. The planner
version gate reads `add_path.VERSION`. IR activation/stash diagnostics explicitly
allow the named incoming injured card into the hypothetical search, retaining its
availability; this grants no free-agent or execution eligibility.

## Role price and steady starters (owner, 2026-11-15)

role-price-v1 ([role.md](role.md#role-price-v1-the-week-planner-reads-roles-owner-directed-2026-11-15))
counts a free agent's keep-horizon games after a covering teammate's return at the borrowed factor
(`keep_components.role`); nothing else in keep cost changes, and `--role-trajectory off` prices as before.

Why a steady starter can price near zero: keep cost is value above the hold list's replacement level
(the top three ACTIVE free agents' corrected values) times next-week games. On the 2026-11-15 capture the
level was 20.03/g (Kevin Porter Jr. 24.7, Kyle Kuzma 18.4, Bilal Coulibaly 17.0); Myles Turner's corrected
value was 20.93 (keep 5.4 over 4 games after durability and March) and Jalen Green's 18.30 (below the level:
keep 0). Their role labels (Turner steady, Green shrinking by role-v1) do not enter the
price, and should not twice: minutes-trend already scales their values. The price is only as good as the
replacement level, which is what the next week's wire can actually supply.
