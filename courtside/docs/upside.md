# Upside (upside-v1)

What a player's rest of season is likely to be, from what happened to players like him at the same point of earlier
seasons. Unproven, display only: no forecast, lineup, planner, autopilot, gate, trade or publish path reads it.
Protocol: [research/upside/protocol.json](../research/upside/protocol.json); results:
[results-2026-11-27.json](../research/upside/results-2026-11-27.json).

## Model

`backend/courtside/upside.py`, pure functions.

- **Features** at about 18 team games: season-to-date FPTS per game (`base`), minutes, last-5 minutes minus earlier
  games (`trend`), FPTS per minute, career year (first season in the box data, groups 1, 2, 3, 4-6, 7-10, 11+) and
  last season's FPTS per game when he played 20+ games (`prior`). Eligible: 10+ games, 15+ minutes, 10+ FPTS.
- **Center**: `(g × base + 10 × prior) / (g + 10)`, or `base` without a prior.
- **Analogs**: the 200 nearest earlier player-seasons in the same career-year group and prior status, on standardized
  base, trend, rate and base − prior. The forecast is the center plus their residuals: median, P10, P90, the share
  that gained 3+/g and the share that finished at or above a given level (such as replacement).

## Result (one pass, 2026-11-27)

| | Analogs | Blend | Verdict |
| --- | --- | --- | --- |
| Rest-of-season MAE, 2013-25 (3,193 rows) | 3.58 | 3.67 | −0.09 [−0.15, −0.04]; Holm .0503, **fail** by a hair |
| Brier for +3/g | .188 | .192 | Holm .11, **fail** |
| P10-P90 coverage (target 80%) | 79% (78% in 2020-25) | | **pass** |

The analogs' center is not reliably better than the blend. Their band is calibrated, so the usable output is the
spread and the probabilities, not a sharper median.

What history says about growth (2013-25, median rest of season minus season-to-date):

| Career year | Rows | Median | Up 3+ | Down 3+ |
| --- | --- | --- | --- | --- |
| 1 | 219 | +1.3 | 36% | 19% |
| 2 | 301 | +0.5 | 33% | 21% |
| 3 | 334 | +0.6 | 32% | 24% |
| 4-6 | 925 | +0.3 | 30% | 23% |
| 7-10 | 856 | +0.2 | 28% | 24% |
| 11+ | 560 | −0.1 | 24% | 24% |

Only rookies grow predictably. A rising last-5 minutes trend adds little beyond career year after year 1. About 30%
of every group gains 3+/g and about 23% loses 3+/g: most rest-of-season movement is not visible in box scores.

## Using it

Ask of a keep: what is his chance of finishing at or above replacement (keep cost's replacement level), and how wide
is his band? A hold case built on upside needs that chance, not a story.

`courtside upside [NAME ...] [--who ours|free|rivals|all] [--sort median|edge|replacement|up] [--json]`, read-only:

| Column | Meaning |
| --- | --- |
| yr, now, min, trend, last | career year, FPTS/g this season, minutes, last-5 minutes minus earlier, last season's FPTS/g |
| market | value-read's market price (ESPN's projection with market heat) |
| median, band | rest-of-season FPTS/g: analog median and P10-P90 |
| repl | chance of finishing at or above the autopilot hold list's replacement level |
| up3 | chance of gaining 3+/g over this season's average |
| edge | median − market + par, where par is the league's median (market − median); + means the market underrates him |

`thin` marks fewer than 50 analogs (no qualifying last season). The pool is the packaged
`backend/courtside/upside_pool.json`; rebuild it with `scripts/upside_pool.py` after new box data.

## Prospective test of the edge

The analog median has not been shown to beat the market price. Every read on 2026-11-27 is frozen in
[freeze-2026-11-27.json](../research/upside/freeze-2026-11-27.json) and judged on 2027-01-16 by
[protocol-prospective.json](../research/upside/protocol-prospective.json). Until then the edge column marks players
worth a closer look, not mispricings.

## Late risers (late-riser-v1, one pass 2026-11-27)

Owner: "I am looking for long term momentum not short term gains". Does a player score more per game in March (our
playoff weeks) than his average at about 18 team games? [Protocol](../research/upside/protocol-late.json),
[results](../research/upside/results-late-2026-11-27.json).

| Row (Holm over 3; each the worse of 2010-25 and 2020-25) | 2010-25 | 2020-25 | Verdict |
| --- | --- | --- | --- |
| L1 young (years 1-3) minus older | +1.42 [0.66, 2.18] | +1.47 [−0.02, 2.95] | Holm .079, **fail** |
| L2 bottom-10 team minus others | +0.70 [−0.02, 1.42] | +0.68 | Holm .23, **fail** |
| L3 young on a bottom-10 team minus young elsewhere | +1.50 [0.34, 2.67] | +1.31 | Holm .23, **fail** |

The pooled years support all three; the recent slice alone is too noisy to pass. March gain by group, 2010-25:

| Career year | Bottom-10 team | Other teams |
| --- | --- | --- |
| 1 | +4.6/g, 55% up 3+, +3.0 min (137) | +0.7, 36%, −0.1 min (95) |
| 2 | +2.0, 45%, +1.4 min (158) | +0.9, 38%, +0.4 min (172) |
| 3 | +0.8, 36% (135) | +1.1, 38% (238) |
| 4-6 | +0.9 (326) | +0.4 (672) |
| 7-10 | −0.3, −1.3 min (252) | +0.4 (665) |
| 11+ | −0.7, −1.4 min (121) | −0.4 (465) |

Rookies and second-year players on losing teams get more minutes by March; veterans on losing teams lose some.
Display only and unproven; the exposed 2026 season points the same way on L1 and L2.
