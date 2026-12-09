# League Winner Sports: method research

Observed November 4, 2026 (Pacific). Recommendation: **adopt as shadow only**.
The role/rate decomposition is useful for explanation, but the tested rate term
adds no demonstrated forecasting value over minutes-trend-v1. This is a
Courtside proxy inspired by the method, not a reconstruction of undisclosed
League Winner code. No live forecast, autopilot, ranking or gate reads it.

## Caption evidence

Seven basketball videos were read in full using public English caption
tracks: five recent episodes and two preseason explanations of the ranking basis.
No login, cookies, audio or video download was used. All descriptions,
metadata and captions remain private under
`$COURTSIDE_DATA_DIR/research/league-winner-method/`.

| Video | Method evidence, paraphrased |
| --- | --- |
| [Real or Fake? 12 Hot Starts](https://www.youtube.com/watch?v=mRnk-Y4H4GE), Nov 4 UTC | 1:00 minutes falling while conversion rises; 1:58 stable shooting with a larger job; 4:31 temporary injury-created volume; 6:14 plausible improvement below the current rank; 8:49 remove an outlier game; 9:09 distinguish production from durability. |
| [Dominate Week 3](https://www.youtube.com/watch?v=DvPQulUbEcY), Nov 2 UTC | 2:05 sustained minutes and a floor across games; 4:12 light-night starts; 5:58 injury hold versus trade; 7:23 avoid buying one outlier; 8:25 teammate-dependent opportunity. |
| [November Streaming Cheat Sheet](https://www.youtube.com/watch?v=kzF36zTC8Xs), Oct 31 UTC | 2:28 daily versus weekly lineup value; 3:45 light-night concentration; 7:00 onward quality before schedule in trades, schedule for marginal roster spots. |
| [Rookie Rankings After Two Weeks](https://www.youtube.com/watch?v=ocV6WxW4dFg), Oct 31 UTC | 0:40 small-sample warning; minutes before backup production; format-specific rankings; 6:30 foul-out sensitivity; 8:23 non-shooting contributions. |
| [Panic Meter](https://www.youtube.com/watch?v=GhEPPh4_LLs), Oct 30 UTC | 1:21 prior shooting history; 2:16 tiny FT sample; 3:07 lost attempts; 5:12 coach/rotation change; 6:03 minutes and attempts both falling; 8:49 a player-specific minutes checkpoint. |
| [Nine Analysts: Points Top 30](https://www.youtube.com/watch?v=3nUIU-H6BCE), Oct 4 UTC | Consensus is the arithmetic average of nine analyst ranks; the channel's own stat projections and ESPN ranks/ADP are separate. It values the stat line using the league's scoring and discusses projected games separately. |
| [Nine-Category Top 30](https://www.youtube.com/watch?v=efH_TzA8s8w), Oct 5 UTC | Eight analyst boards supply category consensus; turnovers count negatively. Analyst disagreement identifies names to examine, not a confidence interval or demonstrated mispricing. |

Dates are publication dates from platform metadata, not dates the underlying
stats were measured. The channel mixes football and basketball. The expanded
archive inventories all uploads and Shorts; only these seven basketball videos
support this method synthesis. Caption collection coverage is recorded in the
private manifest, not inferred from the existence of a video title. An injury
video (`4Bv1nGCS7d4`) had no manual English track in the initial pass.

The expanded pass attempted all **395** uploads listed on November 5 at 04:20
UTC: 51 full videos and 344 Shorts. It saved captions for all 51 full videos
and 267 Shorts, **318 total**, dated October 4–November 4 among saved metadata.
YouTube then rate-limited the remaining **77 Shorts**. Their dates and captions
are unresolved, so this is not a claim of complete season or late-prior-season
coverage. The channel has no public streams tab. No failed request was retried.
`coverage-manifest.json` records each ID, status, available publication date,
caption path and SHA-256; `remaining-caption-urls.txt` is the exact unfinished
set. All files are private, with the research directory mode 0700 and files 0600.

## Reasoning and thresholds

1. Establish points versus nine-category scoring, league depth, and daily versus
   weekly lineups. Compare current per-game rank with preseason projection or
   consensus; those are not necessarily ESPN's projection. The preseason points
   consensus averages nine boards, the category consensus eight; its own stat
   projections are separate from that average and from ESPN rankings/ADP.
2. Split production change into opportunity (minutes, starts, shot attempts,
   ball-handling and assists) and conversion (FG%, 3P%, FT%, attempts). Compare
   percentages with a prior expectation and inspect the denominator.
3. Ask whether the role survives teammates returning, coaching decisions and
   foul trouble. A larger role with ordinary shooting supports sustainability;
   flat/falling minutes with exceptional shooting suggests regression.
4. Check non-shooting contributions and outlier dependence. Rebounds, assists,
   steals, blocks and turnovers explain scoring-format differences. The show
   also acknowledges unsustainable steals; these stats are not noise-free.
5. Give a level- and horizon-specific verdict, then a separate action. A player
   can be improved but overranked, or productive but worth selling for durability.
   Schedule is a tiebreaker between similar players, not permission to cut quality.

No universal real/fake cutoff, numerical likelihood, regression coefficient,
minimum sample, confidence interval or validated fit was disclosed. Examples
include treating nine FT attempts as uninformative, checking whether a particular
guard returns to 30 minutes, and treating roughly 45–51% three-point shooting
as suspect in context. These are examples, **not reusable numerical thresholds**.
The show calls nights with at most six NBA games light in its November guide.
TS%, formal USG%, per-36 normalization, shot-location models and opponent-adjusted
efficiency were not established as inputs in the seven reviewed videos. Its use
of “usage” is often shots or offensive responsibility. AI scripting is the
owner's source characterization; captions do not verify how its models are fit.

## Mapping to Courtside

| Method component | Already covered | Gap or limit |
| --- | --- | --- |
| Minutes and role changes | minutes-trend-v1 last-five minutes, returner correction; breakout role/shots | Coach intent, future rotation and causal teammate effects are not measured by a trailing mean. |
| Conversion versus volume | Box lines contain makes/attempts; existing edge study tests FG/3P luck, FT rate and shot share | A frozen projected shooting profile is missing from the replay panel. Do not label its total rate residual “shooting luck.” |
| Per-minute production | Box lines and league scoring allow per-36 FPTS; new diagnostic reports it | This normalization is our proxy, not a claimed channel formula. |
| Formal usage, shot profile, TS% | nbastats ESPN shots and SportsDataverse advanced/tracking snapshots; TS% derivable from boxes | NBA/ESPN identity joins and as-of coverage need validation. Current cumulative parquet cannot be backdated. No new stats.nba.com probe or bulk data fetch was made. |
| Durability and teammate return | Shared availability rule, archived injury feed, return dates | Availability concerns whether a player plays; teammate return changing another player's minutes is a different hypothesis. |
| Schedule opportunity | Legal-slot day planner, displacement, locks and shared acquisition budget | Raw game count and light-night count do not equal credited starts. No change needed to this principle. |
| Format and trade context | League scoring, separate matchup/4w/ROS paths, trade-before-drop review | Nine-cat rank assertions cannot be graded as points-league forecasts. No implied transaction permission. |
| Analyst-rank aggregation | Pundit viewpoints and pool-control scoring | No timestamped individual analyst-board panel. Average rank and disagreement are not calibrated player means or independent evidence. |

## Fixed proxy and walk-forward test

`hot-start-v1` holds the existing minutes forecast fixed and blends the last five
played games' FPTS/minute toward the corrected ESPN rate. Recent weight is
`n / (n + 10)`, with at least two games. Ten prior games is a fixed exploratory
choice made before this run, not a channel threshold or fitted value. No tuning
grid or promotion rule exists. The residual includes every scoring component,
not only shooting. Availability is unchanged; the target is points if playing.
ESPN's calibration applies to its projected rate, not to realized recent points.
The shadow has no independent prospective freeze archive yet; the displayed
value is reconstructed from frozen inputs. A prospective study must freeze its
version and output before outcomes arrive.

`scripts/hot_start_study.py` opens SQLite read-only. Earliest pregame captures
supply ESPN baselines. Features use only prior-date boxes observed by each
capture; minutes fits use only already-settled outcomes. Shrink and FA bias are
also as of capture. Replay inherits minutes-trend-v1's November 3 empirical
prior, so replay on October is exploratory, not an untouched prospective test.
The display uses actual frozen minutes rows and the same observation cutoff.
Neither TEST nor `heldout-2026.json` is read, even indirectly via a parameter
loader. Season parameters come only from saved season replay payloads.

Paired mean absolute error difference (shadow minus comparator), FPTS/game;
negative favors shadow. Intervals are 95% t intervals clustered by ET game day.
Results from the November 4 run, Oct 24–Nov 4 played games:

| Comparator | Rows / days | Difference [95% CI] |
| --- | ---: | --- |
| Raw captured ESPN projection | 982 / 11 | −1.20 [−1.56, −0.84] |
| minutes-trend-v1 replay | 982 / 11 | 0.00 [−0.12, +0.12] |
| Frozen minutes-trend-v1, shared capture cutoff | 17 / 1 | −0.62; CI unavailable |
| season-v2.1 4w conditional player mean | 60 / 1 | +0.05; CI unavailable |
| season-v2.1 ROS conditional player mean | 60 / 1 | +0.22; CI unavailable |

Later-half replay (702 rows, six days): −1.16 [−1.63, −0.68] against ESPN,
−0.01 [−0.19, +0.17] against minutes trend. The ESPN gain bundles the existing
minutes correction, shared shrink and FA bias; it is **not evidence that League
Winner's added method beats ESPN**. Season comparisons evaluate saved conditional
player means on the same next-game outcomes, not 4w/ROS team wins, availability,
lineup selection or calibrated season odds. One day cannot supply a day-clustered
interval. Small-cluster intervals and repeated-player dependence limit inference.

Private outputs: `walk-forward.json` (aggregates and existing pundit scorecard).
Run with the repository's Python:

```sh
.venv/bin/python -I scripts/hot_start_study.py --out "$COURTSIDE_DATA_DIR/research/league-winner-method/walk-forward.json"
```

## Prospective creator evidence

The November 4 real/fake episode cannot have a completed seven-day window on
November 4. Calls must retain publication time, scoring format, claimed level,
mechanism and action separately. “Fake at rank 15 but real at 50” is not a drop
call. Category-only verdicts must not enter a points-league accuracy claim.
Use `pundits.append_take`, `settle`, `scorecard` and `pundit_evidence` with frozen
publication-time baselines and pool controls. Do not manufacture an earlier
forecast or treat already-seen games as prospective evidence. The channel-ingestion
thread owns live takes; research must not seed a duplicate set into autopilot.

The ingestion path supplied 162 takes across 11 uploads. Its six settled
seven-day windows include five players with observed outcomes. Their stance-signed
effect versus ESPN is +2.78 FPTS/game [−10.43, +15.99]; after the role signal
and pool control it is +4.11 [−8.22, +16.43] (95%, clustered by player).
These are older player calls, not matured November 4 real/fake verdicts, and do
not establish an edge. The older set also includes a nine-category Dunn call,
so the aggregate is a diagnostic of the existing ingestion path, not a clean
points-league benchmark. Missing windows are unscored, not misses or zero effect.
Creator accuracy and the proxy's walk-forward error answer different questions.

Caption-to-take audit found two identity errors in the example's extracted
takes: the 0:48 Camara discussion became Tosan Evbuomwan, and the 4:18 Lendeborg
discussion became Jakob Poeltl. The former is unresolved; the latter resolved
to the wrong player. The manual English track gives the correct names.
The extraction also codes category-specific recommendations into a shared stance
list without a scoring-format field. Therefore those 12 takes are not a clean
real/fake benchmark. Preserve the original audit, correct identities and retain
format/level/action separately before scoring that subset. No research correction
was written into live pundit evidence or autopilot. See the private
`prospective-audit.json` for row-level provenance and exclusion reasons.

## Handoff for the Fable statistical-design agent

The orchestrator will launch Fable; this research does not. Preserve TEST and
`heldout-2026.json` unopened. The numbers above are the baseline for design,
not permission to tune repeatedly against these same outcomes.

| Testable hypothesis | Existing model it could harden | Design requirement |
| --- | --- | --- |
| Recent shooting conversion adds no signal once minutes/attempts and prior efficiency are controlled | minutes-trend-v1; season-v2.1 form means | Pre-register attempt-based shrink, an incremental comparator, and later dates. Separate volume from percentages, rather than the proxy's all-stat rate. |
| A role change persists only while specific teammates remain absent | minutes-trend-v1; v3_minutes shadow | Freeze injury/rotation context before tip; evaluate return transitions and credited starts, not a contemporaneous correlation. |
| Early-season form needs different shrink by component and sample size | season-v2.1 form; stopped v3 shadows | New pre-registered study required to restart stopped tuning. No fresh TEST look. Compare common horizons and player overlap. |
| Outlier removal and per-minute rates distinguish stable roles from box-score spikes | minutes-trend-v1 and display-only role/rate proxy | Compare robust summaries on future captures; account for fouls, blowouts and DNP selection. No threshold chosen from observed winners. |
| Durability forecasts and conditional production should be evaluated separately | availability; season-v2.1 | Score missed games and return dates independently; do not punish a conditional points forecast for a DNP. |
| Light-night scheduling matters only through marginal credited starts | existing add-path/day-lineup models | Hold roster, budget, horizon and legal-slot matching fixed. The channel adds an explanation, not an established new coefficient. |
| Analyst disagreement identifies projection misses beyond the existing baseline | season-v2.1; pundit evidence | Needs archived board-level ranks from before the game, scoring-format alignment and correlated-source controls. No such panel was established here. |

Data: `$COURTSIDE_DATA_DIR/courtside.sqlite3` holds `breakout_games`, earliest
`lab_forecasts`/`breakout_forecasts`, immutable `minutes_trend_forecasts`,
`season_replays` and pundit tables. `nba-stats/stats.sqlite3` and
`nba-stats/dataverse/` hold research shots and advanced/tracking snapshots;
their capture dates constrain use. `research/league-winner-method/` holds the
full channel inventory, caption collection log, metadata, VTT tracks, coverage
manifest and walk-forward aggregates. The corpus includes football: filter by
sport before deriving basketball hypotheses. Read the coverage manifest before
claiming complete caption access; a failed public track is a coverage gap.

**Unfinished collection:** 77 rate-limited Shorts remain. After the platform
cooldown, resume only `remaining-caption-urls.txt` using public captions, with
request pacing; regenerate the manifest before declaring the corpus complete.
No retry or background continuation is scheduled. No stats.nba.com request,
login or media download is needed. Collection was token-free; this research
launched no extraction-model calls.
