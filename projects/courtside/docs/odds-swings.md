# Private odds swings

Courtside attributes consecutive saved scenario-v2 refreshes when the rounded win
chance changes by at least 5 percentage points. It never collects from ESPN or
executes a transaction. Only the existing capture path and a local backfill write
these analytics. Public exports continue to use their existing allowlist.

- **Availability:** a saved probability/status change. For a player removed from
  `days`, the corresponding `inputs` must establish availability crossing zero.
  Ordinary `.97 → 1` live-game gates do not count as news.
- **Move:** a player/team/direction match to an add, drop, departing trade, or
  lineup action occurring strictly after the previous refresh and through the
  new refresh. Lineup actions explain that scoring date only; roster changes
  can affect later saved dates. Confirmed local swap audit events also count.
- **Scoring:** changes to the saved live scores, including corrections.
- **Clock / projection:** remaining projection changes, including residual mean
  refreshes. This label does not claim every residual was caused by elapsed time.
- **Lineup or availability:** membership changed without enough evidence to tell.
  Finished games and already near-zero remaining values are decay, not news.
  New captures save per-player game state; old ambiguous departures stay explicit.

Contributions are expected fantasy points **by side**, not additive probability
attribution. A player's forecast value is `mean * p_play` for each saved date.
Availability changes among retained players are separated from residual mean
changes. The primary cause is the largest absolute cause/side point total. A gap
longer than 15 minutes is marked **bundled**; several events may have happened.
No injury explanation or causal news narrative is generated.

## Decision estimates

Matched move entries are undone in the *after* forecast with its saved scores,
clock, means, availability, variance, trials and seed. `paired_delta` uses common
random numbers. Positive win-chance gain favors us, including opponent mistakes.
The label is **Uncalibrated estimate**. The estimate uses frozen selections; it
does not optimize a hypothetical replacement lineup. If a removed live player's
remaining value is missing, the estimate is blocked instead of reusing an old
full-game mean. Multiple matched moves in a refresh are estimated together.

## Storage and backfill

```sh
.venv/bin/courtside swings-backfill
```

Run this once after deploying to populate old replays, and again after delayed
Radar evidence arrives. It uses only the selected `COURTSIDE_DATA_DIR` database.
It streams the replay archive, never alters source tables/rows, and writes only
`simulation_swings`. Evidence fingerprints make reruns idempotent. New evidence
appends a revision; API reads select the latest revision of each swing. The normal
capture path reads only its two adjacent replays. API reads parse compact swing
rows, never the replay archive.

`GET /api/simulation` includes optional current-matchup `swings`.
`GET /api/swings` is the current account's season log. The frontend caps news/move
markers at four per chart, requiring at least 10 percentage points and selecting
the largest odds changes first. Filled dots mark availability; hollow dots mark
moves. Tapping a dot shows its change in the chart caption. All
swings remain in the tap-open list; League holds the season log. Odds polylines
use display-only time-bucket thinning (24 buckets compact, 48 full size), always
retaining marked swing captures and both endpoints. There is no smoothing; saved
data and scrubbing retain every capture. Day labels that overlap the previous
visible label are omitted.

Historical verification uses a query-only connection to the real database and
an in-memory copy of only replay/activity/swap evidence. Tests use synthetic
replays and isolated SQLite; no credentials, ESPN, or LaunchAgents are needed.

## Annotation UI verification

Light appearance, production frontend with read-only GETs proxied to the real
local API on port 4178 (2026-11-01). This week's 31 swings include five news/move
changes of at least 10 pp; the chart shows +29, -19, -16 and -14, while +13 remains
in All swings. Dots measure 7px (10px selected), with 44px targets ranked by swing
magnitude. Selecting a dot leaves the list closed; scrubbing or tapping elsewhere
restores the normal caption. The follow-up check retains all 396 captures for
scrubbing while drawing 36 selected points, including all four marker vertices.
At 375px Wednesday is omitted to keep the labels apart; at 1280px all six day
labels fit.

