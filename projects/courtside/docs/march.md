# March pricing (march-v1.1)

Owner, 2026-11-12: "I want us to start pricing very lightly the schedule for March. Keeping in mind
health probabilities and schedule of course and back to backs and whatnot", and agreed to "March
fields in trade whatif (March games, tank risk, partner odds change), display". Unproven, owner-chosen
app rule; ledger row (j) in [experiments](experiments.md).

Fantasy playoffs are Round 1 Mar 1–14 and the final Mar 15–28, 2027 (consolation ladder alike); the
trade deadline is Feb 19, 2027.

## v1.1 (owner, 2026-11-13)

Owner: "in general we should weight the march thing closer as the march arrives right?", "likelihood of
getting to playoffs would that affect how often people play?", "as the season progresses vs sandbagging
stuff?", then "ok let's make sure to iron that out in 1.1". Four changes, each an unproven app rule:

1. **Ramp.** `MARCH_WEIGHT` 0.10 is gone. `ramp()` is `WEIGHT_START` 0.05 on Nov 13 rising linearly to
   `WEIGHT_DEADLINE` 0.25 on the trade deadline (Feb 19, 2027), held after (about +0.002 a day).
2. **Roster chance** (keep cost only). The term × P(still rostered in March): 1 for every `never_drop`
   card (guarded holds, owner pins, OUT/IR, undroppable); 0 for a rotating spot or a rostered non-hold
   (a stream this matchup); else (value − replacement) / `ROSTER_SPAN` 10 FPTS/g, clamped to 0–1. At the
   streaming bar a player is a stream; 10/g above it he is a starter-level hold. No fit. Unknown value
   or replacement: 1. Trade whatif pieces carry 1: the check compares holding each piece.
3. **Hand-off.** Keep cost already prices its horizon (matchup end + `KEEP_HORIZON_DAYS`). Each card
   carries its per-day March edge; `keep_term()` counts only March days after that horizon, so a day is
   never priced twice, and the term is 0 once the horizon reaches Mar 28. Trade whatif has no such
   horizon and keeps the whole window.
4. **Tier mix** replaces the lottery-star ×0.67. Per round, mix = Σ_tier P(tier on Feb 19 | conference
   rank now) × ratio[tier][role], where ratio is FPTS per team game in the round over before Feb 19.
   The league-average March carries the league-wide round ratio (0.927 early, 0.907 late), so the edge
   prices a player's tier and role against the usual March fade, not the fade itself. Unknown rank or
   role: the league ratio (edge-neutral), marked unknown.

**Tiers and roles.** Tiers are the study's (rank 1–4 top, 5–6 mid, 7–10 bubble, 11–15 lottery). The
count table (`march_tiers.json`, built by `scripts/march_tier_table.py`, research copy
`research/march/tiers.json`) extends march-v1's lottery table to all four tiers with the same method
(2022–2026, rank ±1, checkpoints Nov 1 to Feb 15). Roles from saved box lines (5+ played): star = top 30
FPTS/g (march-v1's), starter = 24+ mpg and starts at least half the lines that carry ESPN's starter flag
(older saved lines lack it, then minutes alone), else bench (the study drops players under 12 mpg). Star
(follow-up, 2026-11-13) is top 30 league-wide by season per-game value: keep cost's corrected values, else
the saved workbench ESPN season projection scaled to them (median ratio); realized box lines only
without 30 values. A dozen realized games had ranked Durant and Mobley as starters.

**Windows did not map cleanly.** The study's `_mar` ratio is Mar 1–28 and `_late` is Mar 29 to season
end, so neither is a fantasy round (`_late` would have overstated round-2 tanking: lottery star 0.369
against 0.585 for Mar 15–28). The table script re-splits the same player-seasons into early (Mar 1–14)
and late (Mar 15–28). Reused data: playoff-path look 2.

| Ratio (95% team-season bootstrap) | n | early Mar 1–14 | late Mar 15–28 |
| --- | --- | --- | --- |
| top star / starter / bench | 53 / 157 / 241 | 0.93 (0.84–1.02) / 0.98 / 0.93 | 0.86 (0.77–0.96) / 1.00 / 0.94 |
| mid star / starter / bench | 27 / 80 / 132 | 0.97 (0.76–1.19) / 0.97 / 0.85 | 0.88 (0.70–1.07) / 0.98 / 0.98 |
| bubble star / starter / bench | 41 / 170 / 267 | 0.82 (0.66–0.96) / 0.99 / 0.95 | 0.84 (0.71–0.97) / 0.98 / 0.95 |
| lottery star / starter / bench | 27 / 221 / 357 | 0.74 (0.56–0.94) / 0.87 (0.80–0.93) / 1.09 (1.01–1.17) | 0.59 (0.40–0.81) / 0.79 (0.70–0.87) / 1.05 (0.98–1.11) |
| league | 1773 | 0.927 (0.909–0.946) | 0.907 (0.888–0.926) |

Every interval is in `march_tiers.json`. Mid and lottery stars rest on 27 player-seasons each.

**Display.** `courtside holds` and Plan's roster rows add the tier mix (early/late), the ramp weight and
the roster chance behind the keep term; trade whatif's header names the ramp weight and each piece's
line its tier mix, role and P(lottery). `whatif`'s repricing path now passes keep cards the same
durability and March inputs as `autopilot.planner_basis`; before, the holds view and whatif dropped
both after a rest-risk reprice.

**Switch.** `--march on|off` is unchanged and no config key changed, so readiness-v2 did not reset.

## Price (march-v1)

`march.py`, no new fit and no runtime network:

- **Games**: the team's Mar 1–28 games in the cached NBA schedule, also per H2H week (1–7, 8–14,
  15–21, 22–28). Schedule not cached: `unknown`, term 0.
- **Durability**: games-missed-v2.1's relative factor, the same one keep-cost-v2 uses.
- **Back-to-backs**: each second night × (1 − P(sit 2nd)) / (1 − P(sit other)) from the latest saved
  rest-risk-v2 run (the player's own rows); everyone else gets that run's mean ratio as the prior,
  or b2b-study-v1's 0.927 with no saved run. The saved run's month offset is November's, not March's.
- **Tank** (v1; v1.1 replaces it with the tier mix): stars (top 30 by season FPTS per played game in saved box lines, 5+ games, the study's
  definition) × (1 − P(lottery) × 0.33), from playoff-path-study-v1's lottery-star ×0.67. P(lottery)
  was a count table, march-lottery-v1 (now the lottery column of `march_tiers.json`; then built by `scripts/march_lottery_table.py`, research
  copy `research/march/lottery-by-rank.json`, both superseded): share of 2022–2026 team-seasons in conference rank
  11–15 on Feb 19, by conference rank on the latest checkpoint (1st/15th, Nov–Feb), ranks pooled ±1
  (about 30 team-seasons each). Current ranks come from settled games in the nba-stats store. Missing
  standings or star ranks: tank `unknown`, factor 1.
- **Edge** = per-game value × (effective March games − a league-average March: mean team games with
  the prior b2b discount, durability 1, no tank). `MARCH_WEIGHT = 0.10` of the edge was the term (v1.1: the ramp weight).

## Where it enters

- **Keep cost** (keep-cost-v2 + march-v1): `max(0, keep cost + term)`, roster and pool cards alike
  (`keep_march`, `keep_components.march`). Reaches week plans, pickup rows, whatif and autopilot's
  keep-cost path exactly as durability does.
- **Trade whatif**: each piece's March games by week, expected points, factors and edge, plus
  `term ÷ team games left through Mar 28` per game added to the durability-adjusted our-price check.
  A plain-positive check that turns nonpositive only with March reads `no: March schedule`. The trade
  board's verdict does not take the term. The partner's private season odds change shows only when the
  saved board checked this exact package; otherwise it says unknown.
- **Display**: `courtside holds` and Plan's roster rows show a March bar (effective games against the
  league-average line, games per week, expected points, keep term).

Forecasts (matchup, season), lineup, publish, acceptance gates and every autopilot execution guard
are unchanged. Hold-list membership is unchanged.

## Switch

`courtside autopilot --march on|off`, default on. Off puts no `keep_march` on any card and no term
in the trade check, reproducing keep-cost-v2 and the injury-adjusted check exactly. The key is in
autopilot's config, so adding it reset readiness-v2's clean-run count (owner direction).

## Scoring plan

Prospective: after Mar 28, 2027, grade each saved March expectation (expected points, effective
games, edge) against realized fantasy points Mar 1–28 from settled box lines; compare against
games × value with no factors. Evidence for the owner; it promotes or removes nothing on its own.
