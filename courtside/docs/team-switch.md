# After a player switches NBA teams

Courtside blends recent and season scoring across teams. A player moving into a different rotation can carry old-team minutes in both terms. At his third new-team appearance, this board shows how much his minutes have changed and what those minutes would be worth at his season scoring rate.

From the repository root, with the local clean box archive and DuckDB installed, run:

```sh
PYTHONPATH=backend:. ~/repos/courtside/.venv/bin/python -m research.team_switch.board --season 2027
```

Add `--as-of YYYY-MM-DD` to see switches through a date. Each row stays fixed at appearance three. The two team numbers are ESPN NBA team IDs. The old minutes column covers the immediately preceding stint. The new minutes column covers three appearances, and FP/min covers the season through the third appearance. The last two columns compare the observed-v1.1 scoring value with the shadow estimate in FPTS per played game.

The board covers within-season switches with ten or more old-team appearances averaging at least 15 FPTS, and three new-team appearances inside 15 days. A different team in consecutive played boxes establishes a switch. That can include a signing or call-up. The board has no transaction feed, health forecast or next-game start projection.

## Historical check

| Regular seasons (end year) | Scored / eligible switches | Reduction in mean absolute error, FPTS per played game (95% interval) |
|---|---:|---:|
| 2020–25, equal weight per season | 158 / 171 | +0.71 (+0.07 to +1.36) |
| 2026, previously exposed | 20 / 27 | +0.43 (−1.36 to +2.16) |

Both estimates compare the same players over the next five appearances on the new team within 28 days. Twenty switches lacked that follow-up, including seven in 2026. The six-season interval measures variation across seasons. The 2026 interval resamples players. The candidate beat the baseline in five of six development seasons and met the registered confirmation criterion of a positive 2026 point estimate.

The historical improvement warrants freezing this comparison on future switches. Per-appearance accuracy does not establish more credited starts, fantasy points or matchup wins. The result is unproven and display only. [Protocol](../research/team_switch/protocol.json) · [Aggregate results by season](../research/team_switch/results.json)
