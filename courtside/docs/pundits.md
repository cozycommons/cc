# Pundit takes

Selected creators' player calls become structured takes with publication and
observation times. Creator weights use settled results and owner priors. Each
take records the cited mechanism and whether our stats already showed it.

Code: `backend/courtside/pundits.py` (storage, labels, scores, read API; no
network) and `backend/courtside/pundit_watch.py` (detection and extraction).

## Sources

Defaults live in `pundits.DEFAULT_SOURCES`. A private override list at
`$COURTSIDE_DATA_DIR/pundit-sources.json` uses the same shape and can add
sources. Small Guy's TikTok is always included.

| Source | Detection | Extraction input |
| --- | --- | --- |
| Small Guy, TikTok `@small_guy_32` | `yt-dlp --flat-playlist` on the public profile | Video, captions, and frame contact sheets (vision) |
| Hoop Snacks, TikTok `@hoop.snacks` | `yt-dlp --flat-playlist` on the public profile | Captions and description; video frames only when no captions |
| The Fantasy Snob, TikTok `@thefantasysnob` | `yt-dlp --flat-playlist` on the public profile | Captions and description; video frames only when no captions |
| Small Guy, YouTube (secondary) | Channel RSS | RSS title and description; captions if YouTube serves them |
| Locked On Fantasy Basketball (Josh Lloyd) | Channel RSS | RSS title and description; captions if YouTube serves them |
| League Winner Sports (AI-scripted, aggregator) | Channel RSS | RSS title and description; captions if YouTube serves them |
| League Winner Sports, TikTok `@leaguewinnernba` (same viewpoint) | `yt-dlp --flat-playlist` on the public profile | Captions and description; video frames only when no captions |

Episodes from one show count as one viewpoint. Hoop Snacks is his own viewpoint,
separate from Small Guy and Locked On (owner, 2026-11-06).
Owner, 2026-11-06: take Hoop Snacks with a grain of salt. His source is `"listed": false`, so his
takes are extracted and scored but never become pundit holds or autopilot's pundit term; only his
scorecard can argue for listing him later.
The Fantasy Snob (owner, 2026-11-19: "new pundit") joins on the same terms. His source is
`"listed": false`, caption-first, with comment replies off. The display scorecard filters his
category-only calls using the same rule as the listed creators.

Caption mishearings resolve approximately: when no exact or normalized name matches, the one index
name clearly closest to the heard name (similarity ≥ 0.75, at least 0.05 ahead of the next; a lone
surname needs 0.85) resolves with `resolution: approximate`, `heard_as` and `similarity` ("Khalil
Ware" → Kel'el Ware, "Chris Dunn" → Kris Dunn, "Schroeder" → Dennis Schröder). Near ties stay
unresolved. Takes stored before this rule keep their original resolution (append-only).

### Caption-first TikTok (2026-11-06)

Hoop Snacks talks to camera and says every name aloud; his videos carry TikTok's
English auto-captions (`eng-US` VTT) and few on-screen stats. His source sets
`"frames": "fallback"`: extraction first fetches captions and `info.json` with
`--skip-download`, and sends captions alone when they parse to text. With no
captions it downloads the video and sends frame sheets as for Small Guy. Small
Guy keeps the default `"frames": "always"`, because his rapid lists name players
only on screen. Example:
[7704851018256878878](https://www.tiktok.com/@hoop.snacks/video/7704851018256878878)
("Five droppable fantasy basketball players as of November 5"). Scoring clusters by player, and
the creator weight is per show, not per episode.

### AI-scripted source policy (2026-11-04)

League Winner Sports is its own viewpoint, with `ai_scripted: true` and
`aggregator: true` in the source config. The owner identified its scripting as AI.
The public channel page resolves `@LeagueWinnerSports` to
`UCibPeOZ1XZl2ok73dauJXFw`; the example is
[mRnk-Y4H4GE](https://www.youtube.com/watch?v=mRnk-Y4H4GE).
Every take surface labels it **AI-scripted** and **Aggregator**.

Pick: an aggregator flag, with the existing shared prior unchanged and no source
boost. The flag records the possibility that the channel restates consensus or
rankings; it is not a finding of copying. AI scripting alone establishes neither
accuracy nor independence, so an arbitrary lower prior would add an untested
assumption. Creator weight still comes only through `pundit_evidence` and its
prospective, player-clustered scorecard beyond the frozen role signal and pool
control. The flag changes no weights, holds, guards or live forecasts. Multiple
uploads remain one creator viewpoint.

Pacing: one RSS request per channel and one profile listing per run, every 30
minutes from 07:00 to 23:00 Pacific, with up to 90 seconds of random delay.
There are no logins, no account cookies and no browser profiles. Every yt-dlp
call passes `--ignore-config --no-cookies --no-cookies-from-browser`, so a user
or system config file cannot add a login. On 2026-11-03
the TikTok listing and downloads worked live without cookies. YouTube caption
downloads returned HTTP 429, so YouTube items fell back to the RSS description,
which carries Locked On's key takeaways and chapter list.

A failed poll is recorded in `pundit_polls` as a coverage gap. It stores only an
error code, never response text. Listing and extraction coverage are tracked
separately. The watchdog raises `pundit-coverage` in three cases:

- four consecutive listing misses for a source;
- no poll in three hours between 08:00 and 23:00;
- a source's newest finished item failed extraction after its retries, for
  example a download that keeps failing while the listing works. A later
  successful extraction clears this case.

That check runs only when the launchd template is installed.

## Extraction: the only model cost

Each new item published within 48 hours gets one headless `claude -p` call:

- Primary model: `claude-sonnet-5-5` (`PUNDIT_MODEL`). Owner, 2026-11-15:
  fall back to **gpt-6.1-sol** when Claude is out of tokens. A zero-cost refusal
  or missing structured output uses Sol in the same claimed item, rather than
  waiting for Claude's quota reset. An explicit provider-limit response with a
  known partial cost can also fall back if the reservation has enough left.
  Unknown costs retain the reservation and do not start another provider.
- Isolation: no tools (`--tools ""`), `--no-chrome`, `--strict-mcp-config`,
  `--safe-mode` and `--setting-sources ""`. The call runs in an empty private
  directory with no repository access, and the output is JSON-schema
  constrained.
- Vision: only TikTok items carry images, and caption-first sources only when
  captions are missing. Up to 36 frames are tiled into at
  most three 4×3 contact sheets, because rapid lists show names only on screen.
- Caps: `--max-budget-usd 0.25` per item (`PUNDIT_ITEM_BUDGET_USD`). No new call
  starts when today's Pacific spend plus the call's allowance would exceed
  $10.00 (`PUNDIT_DAILY_BUDGET_USD`; raised from $1.00 by the owner, 2026-11-05).
- Reservation: before any download, one `BEGIN IMMEDIATE` transaction claims
  the item, checks the item and daily caps, and records the allowance as spent.
  Concurrent runs serialize on that claim, and an item already in flight is
  skipped. When the call reports its cost, an outcome row adjusts the spend to
  the actual cost. A timeout, a missing result or a crash leaves the full
  reservation counted. A media failure refunds it, because no call was made.
- The [judge](judge.md) rides the same poll after extraction, with its own $10.00
  daily cap; a judge failure never fails the poll.
- Retries: a failed item is retried once, with only what remains of its $0.25
  cap, rounded down to whole cents. With less than $0.02 left, or after a call
  of unknown cost, it is not retried.
- A completed client call with **no structured output and known zero cost** does
  not spend a billed model attempt. Sol is tried first. If both clients cannot
  start and report known zero cost, the outcome is `client_unavailable`: the poll
  stops extraction for every source and defers the queue for 30 minutes. Listing/detection still runs,
  and the coverage alert remains visible. The next scheduled poll can retry within
  the existing age window and item/day spending caps. Paid failures and unknown
  costs retain the original two-attempt and reservation behavior.
- Legacy `model_error: success` entries with recorded zero actual cost are read
  as this deferred state without rewriting the append-only journal. Other legacy
  failures keep their existing retry counts. Missing schema output is reported as
  `missing-structured-output`; recognized limit messages use `provider-limit`.
  A process's `success` subtype alone does not establish successful extraction.
- Sol runs with subscription-only ChatGPT login, a 120-second deadline, an empty
  ephemeral read-only working directory, ignored user config/rules, disabled
  shell, web search, apps/browser/computer-use and image-file tools. Frame sheets
  are native image inputs. Its response uses the same extraction schema and
  validation, including comment replies' separate prompt and schema. See
  [Codex non-interactive output](https://learn.chatgpt.com/docs/non-interactive-mode).
  Provider/model, primary failure and token usage are journaled. Since subscription
  usage is not a dollar invoice, the entire existing item reservation is counted
  conservatively against the item/day allowance; `cost_usd` stays unknown and
  `accounted_cost_usd` records that allowance. No paid API fallback is enabled.

The client must supply `structured_output`; the parser never treats free-form text
as extracted takes. Claude's [programmatic-output documentation](https://code.claude.com/docs/en/headless#get-structured-output)
notes that a completed result may lack this field. The November 15 incident had
four zero-cost/no-output attempts across two League Winner Sports items. The local
quota tool also reported Claude's weekly allowance exhausted; the old journal did
not retain the underlying response, so that cause is consistent with the evidence,
not independently proven for those four calls. Those items are recoverable without rewriting their history. The Sol fallback can
process them within the existing caps, rather than waiting for Claude to recover
or silently marking them done.


Measured on 2026-11-03: a 112-second TikTok with three sheets and captions cost
$0.043–0.048. Locked On items cost $0.024 for an 85-minute episode description
and $0.005–0.013 per short. Typical volume is one or two Small Guy clips and
about seven Locked On items a day, roughly $0.15–0.25 a day. A full episode
transcript, if captions become available, is capped at 60k characters, about
$0.08.

Output validation: stance must be one of add, stream, hold, buy, sell or drop.
Horizon is either 1–30 days or ROS. Reasons are capped at 30 words and
240 characters, and quote marks are stripped. A reason that shares any
eight-word run with the captions or description is withheld. Unknown mechanisms
become `other(+label)`.

Raw video, captions, descriptions and contact sheets stay under
`$COURTSIDE_DATA_DIR/pundits/media/`. Git holds code and the paraphrased seed
only.

## Comment replies (2026-11-05)

Small Guy answers viewers' roster questions in his comment sections ("traded
Wagner for two guards?" answered with "I would have kept him"). Each creator
reply, with the viewer comment it answers, is one more item from the same
creator viewpoint. Code: `backend/courtside/pundit_comments.py`; `courtside
pundits poll` runs it after the video poll, so the launchd job needs no change.

- Sources: every Small Guy source by default; any source may set
  `"comments": true` or `false` in `pundit-sources.json`. Hoop Snacks is off
  (owner default, 2026-11-06).
- TikTok: the public comment list endpoint
  (`/api/comment/list/?aweme_id=…`), anonymously, with the job's own user
  agent, up to four pages of 50, 1.5 s apart. Each thread embeds one preview
  reply. On 2026-11-05 the creator's reply was that preview in every thread
  where he replied (16 threads checked through the per-thread reply endpoint,
  none hidden), so no per-thread requests are made. A creator reply that is not
  the preview would be missed. Creator replies match the profile handle or
  TikTok's `Creator` label; their times are exact. yt-dlp 2026.10.26 has no
  TikTok comment extractor, which is why yt-dlp returned zero comments; a
  login was never the blocker.
- YouTube: `yt-dlp --skip-download --write-comments --extractor-args
  "youtube:max_comments=400,all,100,20" -J`, with the usual
  `--ignore-config --no-cookies --no-cookies-from-browser`. Uploader replies
  carry `author_is_uploader` and a `parent` id. Comment times are approximate
  ("3 days ago"). Small Guy's channel has posted nothing since 2026-08-26, so
  this path is idle for now.
- No logins or cookies. There is no `tiktok_cookies` option: the anonymous
  endpoint works, so a logged-in path has no current use. Adding one would be
  the owner's decision, because this repository's polling rule is no logins and
  no account cookies.
- Cadence: a video is re-checked every 2 hours while it is under 3 days old or
  produced a new reply in the last 3 days, daily while quiet, and never after
  14 days. At most three videos per run.
- Publication time: the reply's exact time on TikTok, else the time the
  comment listing returned (read after the fetch, never the poll's start). An approximate YouTube time therefore never places a take before
  games its author had seen. Replies older than 48 hours (`--max-age-hours`) at
  first sight are stored as `skipped_old` and never extracted; without a reply
  time, only a video inside that window vouches for a fresh reply.
- Extraction: one text-only call per reply through `pundit_watch.run_model`,
  with a comment prompt and a schema that adds `question`, a paraphrase of the
  viewer's question. Isolation flags, model, claims, retries and attempt rows
  are the video path's. Takes come only from what the creator said; the viewer
  comment identifies players and the move. Reasons and the question are
  withheld if they share six words in a row with either comment.
- Caps: a reply reserves $0.05 of the $0.25 item cap; one measured call cost
  $0.0144. Replies share the $10.00 Pacific day but stop once the day's spend
  plus the reservation would pass the daily cap minus $0.30 ($9.70). `--max-budget-usd` can overshoot by a
  turn, so that $0.05 margin lets the last reply cost twice its allowance (7x the
  measured cost) and videos still keep a $0.25 reserve. At
  most 12 replies per run. Measured volume on 2026-11-05 was 5 to 37 creator
  replies per TikTok, roughly $0.30–0.50 a day at that rate.
- Takes: kind `comment_reply`, origin `comment_reply`, linked to the reply
  (YouTube `&lc=` link; TikTok video URL). Scoring, labels, supersession and
  `pundit_evidence` treat them like any take from the creator, so a later reply
  supersedes an earlier video take on the same player.
- Storage: `pundit_comments` (reply and viewer text, private) and
  `pundit_comment_polls` (counts and error codes only), both append-only.
  Poll output never prints comment text.
- Surface: the eye test lists them as "Small Guy comment reply" with the
  paraphrased question ("asked: …"). Settings and the nightly brief show them
  as ordinary takes.

## Storage

These private SQLite tables are append-only, enforced by UPDATE and DELETE
triggers: `pundit_items`, `pundit_polls`, `pundit_attempts` (status and cost),
`pundit_takes` and `pundit_take_scores`.

A take records the creator, item URL, publication time, observation time, video
timestamp, stance, horizon, paraphrased reason, mechanisms and extraction
confidence. The player resolves to an ESPN id only by an exact or normalized
name match (case, punctuation, accents, Jr./III) against local captures, and the
match must be unique. Ambiguous or unknown names stay unresolved; same-surname
candidates are listed for owner review. A later take from the same creator
supersedes an earlier one for the same player. Supersession is computed on
read, so no row is updated. Takes with extraction confidence below 0.5 are
stored for audit but never scored or weighted.

## Mechanism taxonomy

| Id | Our existing stat | Proposed stat and data source |
| --- | --- | --- |
| `role_minutes` | Recent vs projected minutes (breakout-role-v1) | Starter flag and minutes after a rotation change; lineup announcements, box scores |
| `usage_shots` | Recent vs prior FGA | Attempt share over three games; box scores |
| `teammate_injury` | ESPN injury feed | On/off per-minute FPTS with the teammate out; box scores and injury feed |
| `own_health` | ESPN injury feed and status | Return and minutes-restriction history; injury feed, team reports |
| `schedule_volume` | Cached NBA schedule | Credited starts after displacement; `market.day_lineup` |
| `shooting_efficiency_luck` | Role model's prior percentages | Shooting vs prior, regressed by attempts; box scores |
| `coach_rotation_quote` | Minutes already moved | Coded coach quotes; beat-reporter text feed |
| `matchup` | None | Opponent FPTS allowed by position; box scores |
| `skill_film` | None | Per-36 production and usage trend as a proxy |
| `other(+label)` | None; `other:unstated` uses the overall role signal | Defined per label |

## Ahead or confirming

At publication time, each mechanism is labeled `confirming` if our own data
already showed it, or `ahead` if the eye test saw something our stats did not.
Only data captured at or before publication counts. The rules are mechanical
and directional: sell and drop takes look for the signal moving down.

- `role_minutes`, `coach_rotation_quote`: the latest role capture within four
  days has at least two recent games, and minutes have moved 3 or more in the
  stance direction.
- `usage_shots`: at least two recent games, and FGA has moved 2 or more.
- `shooting_efficiency_luck`: confirming when the role capture is minutes plus
  shots, because that signal already ignores conversion spikes.
- `teammate_injury`: an injury-feed snapshot from the previous two days lists
  the named teammate as Out. With no teammate named, any same-team player listed
  Out counts.
- `own_health`: the feed lists the player, or ESPN status is not ACTIVE.
- `schedule_volume`: a schedule captured at or before publication covers the
  date. A schedule captured later gives `no_coverage`.
- `other:unstated`: the role signal (opportunity minus baseline) has moved 2 or
  more FPTS per game, the existing watch threshold.
- `matchup`, `skill_film`, `other:<label>`: ahead with basis `no_stat`.

Basis records why: `stat_checked`, `no_stat`, or `no_coverage` (we had no
capture). A take is `ahead` if any of its mechanisms is ahead.

## Creator scorecard (token-free)

At publication, the take freezes the player's latest breakout-role-v1 capture
within four days. That capture supplies the ESPN projection baseline, the role
signal and the league scoring. Players rostered elsewhere fall back to the
season-v1 roster projection; that path has a baseline but no role signal. Each
7- and 14-day window settles once, a day after it ends. Settlement uses only
data available at that cutoff (window end plus one day): the take's box scores
observed by then and pool-control actuals settled by then. A late or historical
settlement therefore scores the same as one run on time. Only games strictly
after publication count, and each game is scored with the frozen league
scoring.

The report headlines `pool_relative_effect` in fantasy points (FPTS) per game.
It subtracts the same-window mean projection miss of the existing breakout-role
pool from the take player's projection miss, then multiplies by stance direction.
The pool requires at least 10 settled game forecasts and excludes the take's
player. The report also gives the signed projection-only result
(`directional_effect`), the raw projection miss (`effect`), and the original
role-adjusted result (`directional_excess`). The latter subtracts the player's
frozen role signal and the pool's miss versus its role signals, and remains the
basis of the legacy evidence weights and mechanism backlog. Direction is +1 for
add, stream, hold and buy, and −1 for sell and drop. Intervals are 95% intervals
clustered by player (CR1, t with G−1 degrees of freedom).

`courtside pundits report` retries unresolved names using the saved player index.
Display recovery maps “Deuce McBride” to Miles McBride and “Jacobi Walker” to
Ja’Kobe Walter. Walter's 28.6 FPTS/game on the saved pre-take lines matches the
take's description. [McBride's NBA bio](https://www.nba.com/player/1630540/bio)

The report recovers a missing baseline from as-of breakout-role or season-v1 data, then
uses the most recent pre-publication Radar pool within four days when that pool
has an ESPN projection for the player and as-of league scoring is available.
Recovered scores use the existing game and control cutoffs. Recovery takes place
on read, and original take and score rows stay append-only. The
`score_coverage` field reports gaps before and after filtering and recovery,
plus the number of recovered baselines and settled 7-day comparisons.

The display filter checks the stated reason and extracted mechanism labels for
explicit category-league arguments, including punts, percentage drag, category
specialists and nine-cat rank. Counting stats or a shooting split alone can
still support a points-league take. Explicit points-league reasoning keeps a
mixed take unless the take explicitly favors categories over points. Filtered
takes stay visible with a label and count. They contribute zero rows to the
display scorecard, mechanism backlog, playbook lead and sentiment. The stored
v1 scores and `pundit_evidence` continue to use their original inputs and
eligibility rules.

## Minutes grade (pundit-inputs-v1)

Owner, 2026-11-22: "Inputs not always just output". The creator scorecard grades takes on points, which
miss by about 12 a game, so a month of takes leaves every interval near ±5. pundit-inputs-v1 grades a take
on the input it names. A call (one per creator, player and Pacific day; hold excluded) that cites
`role_minutes`, `coach_rotation_quote`, `teammate_injury` or `usage_shots` is scored on minutes per played
game over the next 7 days minus his last 5, minus the same change for every other box-tracked player in the
same last-5 and jump cell at the same instant, signed by stance. Research only: `research/pundit_inputs/run.py`
reads copies of `pundit_takes` and `breakout_games`; nothing in the app reads it.

First look (history, 261 calls on 142 players, Oct 21 – Nov 14, exploratory): calls citing an injured
teammate beat matched players by +1.65 minutes and usage calls by +1.46 (both pass); role calls +0.73
(significant, under the +1.0 bar). The edge is in up calls; sell and drop calls were wrong on minutes. The
same calls' points were not better (−0.5 to −1.5, intervals across zero) and shots per minute did not move,
so creators spot minutes that stick, not production beyond them. The clean test is prospective: calls from
2026-11-23 through 2027-01-07, judged once on 2027-01-15 ([protocol](../research/pundit_inputs/protocol.json)).

Age (pundit-inputs-decay-v1, owner 2026-11-22: "A week can be a long time in the world of basketball"):
graded from the box lines known at each age, an up call adds about +1.2 minutes over matched players in its
first 4 days and nothing distinguishable after (+0.2 at 4–7 days, +0.5 at 7–14, intervals across zero). Role
calls are spent by day 4, injured-teammate calls by about a week. Against the publication-time baseline the
edge persists to 14 days, so the call was right but box lines catch up. The live pundit term above keeps a take
at full weight for up to 14 days; changing that is the owner's call. History looks 2–3, reused.

## Pundit minutes (pundit-minutes-v1)

Owner, 2026-11-22: "how do we get LLMs to incrementally update our scoring as we go? I am not satisfied with just
pulling the data if it's not being well utilized", then "let's build this in a way that we can make something of it
immediately". `backend/courtside/pundit_minutes.py` closes the loop the minutes grade above opened:

1. **Extract (LLM).** The extractor writes takes with mechanisms and the named injured teammate, and from
   2026-11-22 a take's stated `claims`: `expected_minutes`, `starting`, `role_until` (stated values only).
2. **Grade (token-free).** Every directional call (one per creator, player and Pacific day; hold excluded; seed rows
   and confidence under 0.5 skipped) cites role, teammate-injury or usage. In bands 0–2, 2–4 and 4–7 days, each from
   the Pacific midnight after publication, his played minutes are compared with his last 5 known at the band's start,
   minus the same change for other box-tracked players in his last-5 and jump cell (5 controls, else the last-5
   bucket). The baseline at the band's start is pundit-inputs-decay-v1's rebased method: a stale take counts only for
   what box lines have not shown yet. The anchor at midnight lets controls share one computation per day.
3. **Learn (nightly, no LLM).** Per (group, band, direction): edge = sum / (n + 20), so 20 calls of evidence halve a
   raw mean; per creator, (creator sum + 20 × group edge) / (creator n + 20). Edges below zero count as zero: a call
   never moves minutes against its own direction (sell and drop calls were wrong-way on minutes). The pundit-watch job
   relearns from the last 75 days and freezes one run per ET day in `pundit_minutes_runs`.
4. **Apply.** A player's live shift is his strongest up call's edge at its current age minus his strongest down
   call's, newest call per creator, under 7 days old, capped at ±3 minutes. Calls are graded one at a time, so
   agreement between creators is not summed; whether it adds is untested. For each named teammate, ESPN's injury feed
   gives his status and return date (same team, exact name or a near last name, so a misheard "Halliburton" still
   matches), or, for a player we know who is off the report, "back". An unknown name is skipped.

Surfaces: sanity-v1's `pundits` check (whatif and Plan steps; caution when an add's borrowed role ends within 14
days or the teammate is back, or a drop's minutes are called up by a minute or more), the Pundits tab's read rows
(`min +2.4 · till Haliburton 12-13`, with the full line inside) and `courtside pundit-minutes` (weights by group,
band and creator, live shifts, scorecard). The scorecard grades every frozen non-zero shift on the next 4 days'
played minutes: MAE of last 5 vs last 5 + shift.

**Core path** (owner 2026-11-22: "statistical edge is always a component and bring it back into the core model",
then "Auto, with a tripwire"; [strategy](strategy.md#graduation) step 4). The shift enters autopilot's
minutes-trend predicted minutes, capped at ±2, only while an edge gate says promoted. The gate scores the core
model's own pregame freezes (`minutes_trend_forecasts`) for shifted players: |actual − minutes_pred| against
|actual − (minutes_pred + shift)|, from 2026-11-23 08:00 UTC (prospective) or the last flip. Promote: at least 150
rows on 40 players over 10 days and a player-clustered 95% lower bound of the gain above 0. Tripwire: over the
trailing 14 days, 60+ rows and a mean gain below 0 demotes it. The pundit-watch job settles the gate after each
daily freeze; flips are appended to `signal_promotions` and pushed once. The gate, tripwire, flips and owner
switch (`courtside autopilot --signal-off pundit-minutes`) are shared by every learning-loop signal in
`signal_gate.py`.

**Borrowed roles** (`borrowed-role`, same gate; owner 2026-11-22 "yes to all three"). A live call naming an injured
teammate who is still out with an ESPN return date marks a borrowed role, even when role-v1 calls the rise
"rotation" (Oubre and Haliburton, 2026-11-22). While promoted, the week planner prices it like role-price-v1: from
that date at prior / current minutes, floored at half (`pundit_minutes.borrowed_prices`, `autopilot.apply_signals`).
Rows: once the named teammate has played again, the player's minutes in up to 5 games after that, against current
minutes (no price) and current × factor (priced); one row per player and teammate. Gate 25 rows on 20 players over
5 days; tripwire 10 rows over 30 days.

**Weekly miss review** (miss-review-v1, `miss_review.py`). Once per ISO week the pundit-watch job sends Opus the 15
worst and 10 best graded calls of the last 21 days (reason, mechanisms, stated claims, band, signed minutes) and the
learned edges. It returns up to five hypotheses (new claim, extraction fix, mechanism split or source weight), each
with what to extract, how to grade it on an input and the call ids it rests on; one citing nothing is dropped. ≤ $0.75
per call, two calls a week at most. Proposals only: a hypothesis becomes a weight only as its own signal with a gate.

**In the UI.** The Pundits tab's "Learning loop" card lists every signal: state (Testing, In the model, Switched off,
Owner off), what it changes, a bar of its least-filled gate requirement, its gain as a 95% range around zero, the
tripwire when promoted, and the latest miss review behind a tap. The weights keep relearning nightly whether or not it is promoted. No other forecast, lineup, gate or
publish path reads it.

Core replay (`research/pundit_inputs/core_replay.py`, rule rebuilt each morning, 405 minutes-trend freezes on 124
players, Nov 4 – 21, reused): called players played +0.52 minutes [−0.07, +1.11] over the core forecast, the capped
shift averaged +1.15, gain +0.01 [−0.15, +0.17]. It would not pass today. First run 2026-11-22: role up calls +1.42 / +0.66 / +0.18 minutes by band, teammate +1.81 / +1.11 / +0.70,
usage +1.95 / +0.50 / +0.62; every down cell but two thin 4–7 day ones learned zero.

The scorecard compares three 4-day minutes forecasts: the plain last 5, the matched baseline (last 5 plus the mean
change of players in the same cell over the last 30 settled days) and the baseline plus the shift. Replay
(`research/pundit_inputs/replay.py`, the rule rebuilt each morning Oct 28 – Nov 17 from what was known then; history
split, reused): 611 player-days on 115 players. Called players beat the matched baseline by +0.81 minutes on average
(their last 5 by +0.23), but the shift averaged +1.29, so it overshoots: MAE last 5 3.95, baseline 4.04, shifted
4.06 (gain −0.02 [−0.23, 0.19]). A first replay that put the shift on the plain last 5 was worse (3.95 → 4.10), which is why the baseline carries the fall-back. The direction is right and the size is not yet; the shift stays shadow and is not
rescaled on this data. The prospective scorecard decides.

## Pundit sentiment

`pundit-sentiment-v1` shows recent creator attention in trade detail, the
workbench, player sheets and `courtside playbook` (including `--json`). Over five
days, each creator's newest usable points-relevant call contributes once per
player. Add, stream and buy count as hype, sell and drop count as selling, and
hold clears an older call. Each contribution halves every 2.5 days. Unlisted
creators count as reach and carry their own flags. The trade display uses the
weighted balance to suggest possible partner pricing pressure. Prices,
acceptance estimates and gates use their existing inputs.

The protocol tests whether adding sentiment to ownership momentum improves
top-10 hits on three-day rival adds and increases in the rostered player's
perceived-price gap. Each endpoint needs at least 12 complete origins, 20
distinct positive players, at least +10 percentage points over ownership change
alone and a paired 95% lower bound above zero. First grading is January 16, 2027.
Radar already retains pool snapshots and league activity. The rostered endpoint
needs manual copies of the private `/api/trades` JSON around the registered
origins because the latest trade snapshot overwrites the prior one. Keep the
saved `generated_at` and `player_lenses` under `COURTSIDE_DATA_DIR`. Research
capture and scoring are manual. Display reads saved rows and requires zero
additional scheduled jobs or model calls.
[Protocol](../research/pundit-sentiment/protocol-v1.json) · [Look record](experiments.md#pundit-sentiment-v1)

## Hypothesis backlog

`courtside pundits backlog`, the API and the panel list each mechanism with
times cited, times `ahead` (split by basis), the evidence for ahead takes (7-day
stance-signed excess: n, mean, interval), and the existing and proposed stats.
Statuses:

- untested: no scored ahead takes yet.
- collecting: fewer than 20 players.
- supported: at least 20 players and the interval's lower bound is above 0.
- not supported: at least 20 players and the lower bound is 0 or below.

A supported mechanism earns a stat build, not decision use. The new stat gets
the usual walk-forward test on saved pregame data before it can affect anything.

## Read API for autopilot

```python
from courtside.pundits import pundit_evidence
pundit_evidence(store, player_ids, as_of=None, *, injuries=None, sources=None) -> dict
```

The call is read-only: no writes, network or model calls. It is walk-forward
per take: each take's weight uses only scores settled before that take was
published, so a take never feeds its own weight and its weight stays fixed for
the take's life. It returns
`players[id]` with the current takes, per-take components, `adjustment` (FPTS
per game), `hold_until`, `sell_flag` and `injury_override`. It also returns
`params` and the suggested `policy`.

Per current take from a listed creator (not superseded, not expired, confidence
at least 0.5):

```
prior      = 0.5 if label == 'ahead' else 0.1                    # FPTS/game
creator    = (n_c * e_c + 20 * prior) / (n_c + 20)
mechanism  = mean over cited mechanisms m of
             (n_m * e_m + 20 * prior_m) / (n_m + 20)            # by mechanism and its label
estimate   = (creator + mechanism) / 2
adjustment = clamp(sum(direction * estimate), -1.5, +1.5)
```

Here n is the number of distinct scored players and e is the mean stance-signed
7-day excess. With no evidence, an ahead take moves a player 0.5 FPTS per game
and a confirming take 0.1. The prior fades as n grows: this is the n/(n+k) ×
effect form plus k/(n+k) × prior. Takes expire after their stated horizon in
days (at most 14), or after 14 days for ROS.

v1 policy, adopted by autopilot ([autopilot.md](autopilot.md#pundit-evidence)):

1. A current add, hold or buy take from a listed creator holds a rostered player
   for up to 7 days (`hold_until`).
2. Takes nudge pickup ranking only within the cap. They may block a swap or
   change which already-qualifying swap is chosen, but never authorize one: the
   chosen swap must still clear the gain bar and the 80% pool with every
   adjustment zeroed. Follow-up: once a creator or mechanism has earned weight on
   its scorecard (n ≥ k), the owner can choose to let it authorize.
3. A sell or drop take never triggers a drop on its own.
4. ESPN injury status always wins. Pass `injuries={id: status}`; OUT and
   INJURY_RESERVE void the hold and the adjustment.
5. Shop before drop (shop-v1, owner 2026-11-06): net bullish evidence
   (`adjustment` > 0 from a current add/stream/hold/buy take) plus a most-recent
   game of at least 1.5× the player's projection holds him for that run
   ([autopilot.md](autopilot.md#shop-before-drop)). Evidence alone or a big game
   alone does nothing; this only adds protection.

## Forecast reach

None. This module changes no input to `forecast_model.py`, matchup v2,
season v1/v2, the lineup job, trade gates or `market.day_lineup`. Autopilot is
the only reader of `pundit_evidence`: its holds and its one additive term on
autopilot's own projections are described in [autopilot.md](autopilot.md#pundit-evidence).

## Surfaces

- Settings → Pundit takes: recent takes, coverage gaps, today's spend, the
  scorecard, the backlog and the weights. It is read-only.
- `GET /api/pundits`: the same report, on loopback. It is not part of publish.
- Pundits tab (pundit-read-v1, owner 2026-11-22: "too many words ... not proper aggregation or synthesizing"):
  leads with one row per player across every creator's newest take in the feed's 4 days, grouped by
  our roster, opponent, available and other teams. Each row is a stance bar counted by distinct creator
  (add/buy/stream, hold, sell/drop), a verdict (Add, Stream, Hold, Sell, Drop or Split) and our corrected
  value when the rankings rows carry it; tapping a row shows who said what, linked. Below it, "Who to
  trust" is one row per creator on the 7-day pool-relative score, then rankings and the full video list
  behind one row. Pure view code (`frontend/pundit-feed-view.js:punditRead`); display only.
- Lineup and move details on Home (via `/api/eye-test`, [eye-test.md](eye-test.md)): each
  player's current takes, display only. Weights stay on the owner priors this season.
- Nightly brief: a deterministic "Pundit takes" section appended after the model
  text, so it adds no model cost. It lists the last 24 hours of takes with
  rostered players first, plus gaps and the 7-day scorecard.
- CLI: `courtside pundits poll|score|report|backlog|seed|evidence`.

TikTok (owner, 2026-11-26: "We can ingest him even though he's an AI tik toker"): `league-winner-tiktok` is the
same League Winner Sports viewpoint, listed like its YouTube channel, with the same AI-scripted and aggregator
labels. Its TikToks mirror the YouTube Shorts seconds apart (two sampled 2026-11-26: identical descriptions, 7 and
31 s later), about 11 a day, so it is a second feed when YouTube rate-limits captions (HTTP 429 on both sampled
Shorts), not a second opinion: duplicates resolve as the same creator's newer take. Lowest priority (7), so the
shared $10/day budget reaches every other creator first. Method (see
[research/league-winner-method.md](research/league-winner-method.md)): ESPN boxes, roster percentages and draft
prices, its own last-10-game ranks against a nine-analyst preseason consensus, format- and depth-specific calls
(10/12/16 teams, points vs nine-cat, ownership cutoffs), role before hot shooting, and temporary adds with a stated
expiry. Its KPJ "add" (YouTube, 2026-11-25 14:15 PT) was saved at 14:22; nothing surfaced it as a pickup until
fa-watch-v1 ([docs/fa-watch.md](fa-watch.md)).

The research seed (`research/pundit-seed-2026-11-03.json`) re-codes 27
opening-week takes with known publication times, from listed creators only.
`poll` imports it once.

## League Winner Sports backfill

The 2026-11-04 backfill uses the normal `pundit_watch.poll` extraction path,
with a one-run public listing limit of ten, then the eleventh upload to exercise
settlement, and a 14-day age window. Scheduled
polling retains its 48-hour age window and shared RSS-first, public yt-dlp
fallback. League Winner Sports' RSS returned HTTP 404 too; no separate feed fix
was added. Public English VTT captions worked for `mRnk-Y4H4GE`, with no media
download, login or cookies. Football uploads return no NBA takes under the
existing extraction prompt. The $0.25/item and $10.00/Pacific-day limits apply
unchanged. Takes without a saved pre-publication baseline or a completed scoring
window remain unscored; backfilling does not invent historical evidence.

Measured result: 11 uploads completed, 162 takes and 108 resolved player IDs.
The example yielded 12 timestamped takes (11 resolved). All 11 uploads supplied
English captions; the three football uploads yielded zero NBA takes. Source
extraction cost was **$0.575440**, with a maximum item cost of **$0.083575**.
Total Pacific-day spend, including other sources, was **$0.6753** after the
backfill. The second real poll ingested the older upload `HsbEqDB4AZA` and
settled **six 7-day take windows** through the existing prospective scorer:
five had observed games and scored outcomes; one had no games.
Raw captions, takes and score details remain private under `COURTSIDE_DATA_DIR`.


2026-11-12 coverage repair: breakout collection previously modeled only free
agents and our roster. It now also freezes rival-roster role estimates through
the same estimator and pregame guard, without pickup searches or extra network
reads. This supplies the existing publication-time role join for future takes,
including shooting_efficiency_luck. Historical append-only labels remain frozen;
135 no_coverage labels are not retroactively made stat-checked.
