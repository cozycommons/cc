# Research and decision evidence

Every experiment, its result and which data it has looked at is in
[docs/experiments.md](../docs/experiments.md). Old data stays usable; a reused held-out
split is stamped with its look count in [looks.jsonl](looks.jsonl).

## November 15 schedule-context test

[Study](../docs/schedule-context.md), [fixed protocol](schedule_context/protocol.json),
and [aggregate results](schedule_context/results-2026-11-15.json): opponent strength,
rest and past blowout response did not usefully improve next-game production.
One pass, reused historical splits, no promotion or live consumer. Follow-up
[litmus results](schedule_context/results-followup-2026-11-15.json) support the
within-player starter-minutes pattern; a directional model finds a small FPTS
signal, still below the registered practical bar. No live adjustment.

## November 15 Hunter final-add retrospective

[Case report](../docs/hunter-retrospective.md) reconstructs the saved Saturday-night decision
before Sunday's hip absence, separately from lineup execution. The read-only runner is
`scripts/hunter_retrospective.py`; its [scope](hunter-retrospective/protocol.json) fixes one
relative-durability sensitivity. Detailed league results stay outside git. One already-seen
case is descriptive and promotes nothing.

## Opening-week evidence

The Today view displays [the opening-week journal](opening-week-2026-10-23.json).
The JSON is the single checked-in source for player takes, source links,
publication dates, clip timestamps, scenario assumptions and the pickup audit.
It is a dated snapshot, not input to the lineup optimizer or a live news feed.

## October 23 decision

The user approved adding Egor Demin and dropping Anfernee Simons. ESPN recorded
the swap at 13:38:13 UTC; the browser and independent league API verified the
result. Demin was already starting at G for Saturday October 24 and Sunday
October 25, so no extra lineup submissions were needed. The October 23 14:49
UTC reread confirmed Demin rostered, Simons absent, Podziemski in IR and McCain
retained. Two of six opening-matchup acquisitions were used; four remained then.
These are historical facts, not the current acquisition balance forever.

The Simons pickup occurred Wednesday October 21 at 10:49 PM Pacific. His 18
fantasy points Tuesday were before acquisition. His Thursday start contributed
minus two points. Demin's four Wednesday fantasy points also predated the pickup;
he had no Thursday game. Holding other decisions fixed, choosing Demin at that
same time changes the October 23 morning score from 372–384 to 374–384, not a
lead. An extra game is a chance to score, not guaranteed positive production.

Both players had Saturday/Sunday games. The approximately 13.3 projected weekend
point gain from switching to Demin was a season-projection quality estimate,
not an extra-game advantage or a calibrated win-probability improvement.

## Interpretation and guardrails

- A stream is temporary roster use for useful games. A hold means keeping a
  player through ordinary volatility. Neither label determines our transaction.
- As of 2026-11-01, Jared McCain may be dropped or traded for a worthwhile
  return; each exact transaction still requires explicit owner approval. Earlier
  dated snapshots describe the former fun hold, not current policy.
- Never keep a player ESPN lists ACTIVE or DAY_TO_DAY in IR. The Podziemski IR
  hold was removed on October 28 after it cost two games; IR holds now need an
  `until` date and lapse once the player is healthy with a game.
- ESPN accepted the approved one-for-one swap with Podziemski still in IR. The
  market model's conservative IR block is not proof ESPN will reject a swap.
- Approval applied only to Demin for Simons. Future roster transactions need a
  new exact proposal and explicit approval. No automated transaction path was added.
- The current matchup ends October 25. A standard seven-day matchup has seven
  new adds; unused adds do not roll over. The exact reset hour is unverified.

## Sources and retention

Coverage is six Small Guy TikToks, five opening-week fantasy YouTube episodes,
two film/background videos, an excluded older Small Guy video and linked injury
reports. This is not exhaustive sentiment. Multiple Josh Lloyd episodes or
Small Guy clips are repeated viewpoints, not independent consensus votes.

The extraction used platform captions and visual sampling. The rapid TikTok
list needs player frames because its captions mostly contain unnamed labels.
Caption errors in player names were resolved against the visible frames. No
independent speech-to-text transcription was run. Extraction confidence does
not establish predictive accuracy. Most episodes discuss box scores, not film.

SportsEthos was uploaded late Thursday but discusses Wednesday results and
previews Thursday; do not treat it as reacting to Thursday's poor performances.
Daniel Li's film is preseason context. The August Small Guy YouTube video is
not current opening-week opinion. No creator explicitly endorsed our exact swap.

Original downloaded videos, captions, contact sheets and transcript exports are
retained privately outside git at
`~/.local/share/courtside/research/2026-10-23/`.
The checked-in JSON contains paraphrased findings and source references, not
full copyrighted transcripts, video files, cookies or browser account data.
The private archive also retains two earlier modeling-video transcript exports;
those are not counted as current player-sentiment sources.
TikTok ingestion remains a research proof, not a production scraping pipeline.

For updates, add a new dated snapshot rather than rewriting historical outcomes.
Keep observation times separate from publication times, actuals separate from
projections, and free-agent availability separate from creator recommendations.
Run `cd frontend && npm test && npm run build` after changing the journal or UI.

## October 28 Small Guy framework

[Small Guy decision framework](small-guy-2026-10-28.json) records ten process
observations, paraphrased from the supplied October 28 caption/frame research.
Observation and recording dates are separate from each video's publication date.
It preserves source URLs without copying transcripts or updating the October 23
journal. Creator opinions are one viewpoint, not live availability or forecasts.

The app uses workload, shot attempts, last-season role evidence, draft patience,
schedule fit and rest flags to label decisions add/stream/hold/drop. Numerical
thresholds are app policy choices. An injury opening needs an observed role gain;
it does not assume a return date. Category leagues do not receive points-ranked
swap recommendations. `scripts/creator_research.py` lists creator sources across
all dated snapshots, including Small Guy.

## October 29 role security

[Small Guy role-security principle](small-guy-role-security-2026-10-29.json) is a
paraphrased preseason draft principle observed October 29, published October 14
Pacific (October 15 UTC). It is general process evidence, not a current player
endorsement. The exact passage timestamp is unspecified. Private captions/video
at `/tmp/opus-tt-ZPLDF2fhp/` are not checked in. Shared evidence panels distinguish
the dated creator principle from the existing App rule that infers injury openings
from observed minutes and injured positional teammates. No creator opinion enters
values or rankings. Run `cd frontend && npm test && npm run build` after updates.

Trade/workbench teammate context is limited to rostered league players; Radar
also checks its observed free-agent pool. A missing injury-opening chip is not
proof of a secure role. This annotation does not establish causation or a return date.

## November 1 roster composition review

[Opus 5.5 composition review](composition-review-2026-11-01.json) preserves the
reviewer's exploratory stream audit before the current-matchup display rolls off.
The approximate no-move comparison and still-live results are provisional, not
frozen forecasts or established slot value. Use final `stream-audit` evidence
for later audits. The [build design](../docs/roster-composition.md) separates the
lineup job, acquisition paths, and deferred long-term trade composition.

## November 3 pundit seed

[Pundit seed](pundit-seed-2026-11-03.json) re-codes 27 opening-week takes from
listed creators (Small Guy; Locked On Fantasy Basketball) as structured takes
with a stance, horizon, mechanisms and extraction confidence. Publication times
and URLs come from the opening-week snapshot. Reasons repeat its paraphrases.
Rapid-list labels carry no stated reason (`other:unstated`). Pickup labels are
coded add at 0.5 confidence because add versus stream was not recorded. Pass
calls, unclear stances and unlisted creators are omitted. `courtside pundits
poll` imports the seed once into the private take store. Scores use only games
after each publication time, so the seed is prospective evidence, not hindsight.
See [docs/pundits.md](../docs/pundits.md).

## November 5 free-agent form replay

[Free-agent form replay](free-agent-form-2026-11-05.md) compares as-of form-v1,
saved ESPN season projections and a fixed blend, with
[aggregate evidence](free-agent-form-2026-11-05.json). It separates missing
projections, repeated outcomes, raw pool ranks and a full saved-radar planner
replay. Four capture days and one-day matchup targets are thin retrospective
evidence. The proposed prospective gate promotes nothing.

## November 12 historical box-score validation

[Backtesting protocol and primer](../docs/backtesting.md) defines the offline experiment
standard. [The dated report](backtest/summary-2026-11-12.md) tests form, star bias and
minutes-jump persistence across eras; its JSON contains source hashes and all 620
adjusted contrasts. A mixed-season source correction is disclosed. Historical evidence
and conditional played-game means authorize no runtime change or transaction.

## November 13–14 absences, news and limbo

Dejounte Murray went OUT "ankle" while he was really away from the Pelicans after a trade request.
These four pieces came out of that. Each one has its math in code, its raw data on disk and a command
that rebuilds it.

| Question | Code (math) | Evidence (checked in) | Rebuild | Doc |
|---|---|---|---|---|
| How long does an absence last, by diagnosis? (failed its bar; prior hidden) | `backend/courtside/absence.py`, `absence_prior.json` | [absence/](absence/) `protocol.json`, `results.json` | `scripts/absence_study.py --prior-only` | [absence.md](../docs/absence.md) |
| When to stop holding a player away with no timeline | `backend/courtside/limbo.py`, `limbo_model.json` | [limbo/](limbo/) `protocol*.json`, `results*.json` | `scripts/limbo_study.py --v11` (about 7 s; byte-identical rebuild checked 2026-11-14) | [limbo.md](../docs/limbo.md) |
| The 36 historical holdout and trade-request cases | read by `limbo.py` | [limbo/cases.json](limbo/cases.json): sources, dates, games, initiator, age, salary, team, injury | add a case with sources, then rerun the line above | [limbo.md](../docs/limbo.md) case table |
| Whether limbo-v1.1's verdict depends on its kernel (729 weightings) and each case against Murray | read by `limbo.py` live; checked-in study for 11-14 | [limbo/sensitivity-v1.json](limbo/sensitivity-v1.json), [protocol](limbo/protocol-sensitivity-v1.json) | `scripts/limbo_study.py --sensitivity` (about 0.4 s; byte-identical rerun checked 2026-11-14) | [limbo.md](../docs/limbo.md#kernel-sensitivity-limbo-sensitivity-v1-owner-2026-11-14) |
| LLM rubric weights for the limbo cases (scores, rationales, agreement, walk-forward) | `limbo_llm.py` writes, `limbo.py` reads `limbo_llm_scores` | [limbo/llm-weights-v1.json](limbo/llm-weights-v1.json), [rubric-v1.md](limbo/rubric-v1.md), situations in `backend/courtside/limbo_situations.json` | calls: `courtside limbo --score-similarity --study`; export from the cache: `scripts/limbo_study.py --llm` (byte-identical rerun checked 2026-11-14) | [limbo.md](../docs/limbo.md#llm-rubric-weights-limbo-llm-weights-v1-owner-2026-11-14) |
| Stash board: injured or away players worth a spot, daily freezes and their 30/60-day grades | `backend/courtside/stash_board.py` | SQLite `stash_board_freezes`; [stash/protocol.json](stash/protocol.json) | `courtside stash` (read), `--capture` (the out-starter step), `--score` | [stash.md](../docs/stash.md) |
| What the news says vs ESPN's date | `backend/courtside/news_watch.py` | SQLite `news_*` tables (private, `COURTSIDE_DATA_DIR`) | `courtside news --run` | [news-watch.md](../docs/news-watch.md) |
| Traded, IR-ineligible and override-ending pushes | `backend/courtside/limbo_events.py` | SQLite `limbo_events`, `limbo_pushes` | runs in pundit-watch and out-starter | [news-watch.md](../docs/news-watch.md#limbo-events) |

**Raw inputs (private, not in git):**
- **Official NBA injury reports:** `COURTSIDE_DATA_DIR/nba-stats/dataverse/injury_report_*.parquet` (daily) and the clean layer's `injury_intervals` ([data-inventory](../docs/data-inventory.md)).
- **Box games:** the clean layer, 2002 onward.

Query either with `duckdb`.

**Looks:** `--reuse` runs are stamped in [looks.jsonl](looks.jsonl). The v1.1 rerun touches no held-out split.

**Read on screen:** `courtside limbo`, `courtside news` and `courtside injuries`.
