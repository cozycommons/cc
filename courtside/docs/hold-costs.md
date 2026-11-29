# Hold costs (hold-cost-v1)

`courtside holds` lists the roster by corrected value, hold strength, saved reasons,
expiry, matchup cost and the first step of the released plan. `--json` includes
released gain, adds used, every released step and the value margin above the hold bar.
This is private, unproven display only. A hold cost authorizes nothing.

## Pricing and strength

Strength runs from guarded, pin, value, shop, pundit to cooldown. Multiple reasons
remain visible; the strongest determines the tier. Guarded players are never priced.
For each held player among the lowest six roster values, the display runs the existing
`add_path.build` on copies of the saved Radar inputs assembled by `whatif.context`.
Only that player's protection, patience hold and drop expiry are cleared. Other
holds, the acquisition budget, pool, horizon, legal slots and capture time stay fixed.
Cost is the released plan's gain minus the saved plan's gain, floored at zero. A
release the planner does not use costs zero. Blocked plans remain unpriced.
The bounded search can truncate; JSON retains that diagnostic. This is a matchup
opportunity estimate, not the long-term price of losing a player.

`/api/plan` returns positive `hold_costs`, highest first. Moves shows up to three under
This week. The computation exceeded five seconds on the production backup, so it
runs lazily in a separate in-memory key, scoped to the database path and Radar
`as_of`. `hold_costs_status` is pending, ready or blocked. The next normal page poll
picks up completion; the main Plan cache does not hide the result. The CLI computes
synchronously. No ESPN requests, persistent writes or notifications are added.

When CLI `whatif` prices an unheld drop, it names a positive-cost held alternative.
“Cheapest to release” means weakest strength tier, then smallest cost within that tier.
The line is context for the owner's decision, not a drop recommendation.

## Saved evidence limitation

The 2026-11-10 Radar capture does **not** retain planner `hold_list` and `drop_after`
on `roster_review`. The display recovers those exact fields from saved selected-step
and pickup-candidate drop cards where available, and uses `whatif.live_flags` for current protections.
It never uses an older hold-list table or recomputes holds. A current cooldown
with no saved protection to clear is a zero-cost no-op. A missing reason is
explicitly unknown; a held player below the value bar with no known reason has an
`unknown` tier. Missing expiries cannot be recovered and remain unknown. Consequently,
prices with incomplete saved hold metadata are provisional. Complete reasons and
expiry parity for every roster card require a future Radar persistence change;
Radar is byte-pinned for this delivery.

On the read-only production backup captured at `2026-11-10T15:30:25.459702+00:00`,
the saved plan gains +38.09. Draymond Green's saved step carries his pundit reason
(until November 12) and exact expiry. Releasing him yields +68.62, a +30.53 cost,
starting with Scoot Henderson on November 10. The handoff's earlier +29.5 baseline
was superseded by a saved plan that already allows Draymond's later release.

## Boundaries

Only CLI and `next_week.py` import `hold_costs.py`. No autopilot, guard, forecast,
lineup or push path imports it. Tests check that boundary, a real synthetic planner
release, absolute guarded protection, unused release cost, and Plan text formatting.


## Keep-cost planning (owner, 2026-11-10)

Owner: “You want to price holds in terms of priority”, then “Go”.
[keep-cost-v1](keep-cost.md) splits absolute `never_drop` protections from
priced soft holds in add-path-v1.4. Exact approved plan steps may drop soft holds;
unattended swaps retain every existing hold, rotating-spot and execution guard,
plus a per-matchup `--risk-budget POINTS` (default 0). Guarded holds, owner pins,
injury/IR, same-day adds and locks remain absolute. `holds` lists keep costs;
release opportunity costs are now shown only for owner pins.
