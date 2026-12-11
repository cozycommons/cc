# Private pickup decision support: schedule-swap-v2.2

**v2.2** (the owner, 2026-11-06): autopilot's unheld [rotating spots](autopilot.md#rotating-spots)
arrive droppable, so the practical drop pool can hold them while every other hold-list
player stays protected. Rows carry the drop's card with its `rotating` spot. Search unchanged.

**v2.1** (the owner, 2026-11-06): Radar passes every roster and pool card on autopilot's
corrected per-game basis (FA bias, minutes-trend-v1.1, pundit term), with autopilot's
hold list as drop protection and owner-denied adds removed
([autopilot.md](autopilot.md#forecast-reach)). The baseline is rescored on those
values instead of copied from schedule-swap-v1; `basis` records which values were used.
The search below is unchanged.

`/api/radar` adds `pickup_assessment` alongside the unchanged `market`
(schedule-swap-v1) and `future_watch` fields. Home's Moves list (This matchup) uses
this shadow assessment when present and falls back for older captures. Shadow
failures omit `pickup_assessment`, log only the exception type, and preserve
the normal Radar refresh and schedule-swap-v1 UI fallback. Shadow
means changed assumptions, not an improvement: promotion requires beating
schedule-swap-v1 on saved results. The short swing log is not a training input.

Each row has `adds`, `drops`, acquisition cost, seven-day `gain`,
`matchup_gain` through the verified matchup end, `after_matchup_gain`,
`depth_value`, `depth_change`, and an optional paired win-chance assessment.
Remaining matchup acquisitions are explicit; unknown counts or calendars block
search, and zero/one remaining acquisitions prohibit pairs. With a reset inside
the window, rank by current-matchup points first, then seven-day points. Later
points remain visible because next week's acquisitions can usually buy them
later. None of these rows authorize a transaction.

Search first scores singles against schedule-swap-v1's practical drop pool:
the three lowest projected legal drops after protections, patient holds, health,
IR, and locks. It keeps the top eight distinct adds by the same ranking used for
results. It then evaluates at most 28 add pairs against three drop pairs, using
`market.evaluate` for every legal final roster. Position limits apply to both
the final roster and at least one intermediate acquisition order. ACTIVE,
FREEAGENT, unowned adds and all existing eligibility filters are shared with
schedule-swap-v1. The shortlist is a bounded search, not exhaustive optimization.
Initial singleton scoring costs at most three evaluations per captured pool
player; pair search adds at most 84. Twelve final candidates get depth values.

Depth uses 256 seeded availability trials over the captured seven days.
`market.scheduled_day` supplies exactly the same locks, IR exclusions, slots,
projection shrink and shared `forecast_model.play_probability` as `evaluate`.
For each draw, compare the lineup fixed on expected value to a legal lineup
re-solved using available players' projected values. Both use `_match_scheduled`
and `_starting_instances` through that shared preparation. Player/date random
streams preserve common random numbers across different rosters and input order.
Repeated availability masks reuse a legal matching. The baseline reports fixed
and adaptive sampled points, their mean difference (`depth_value`), and its Monte
Carlo standard error. Candidate depth change is the paired mean difference from
that baseline. Sampled fixed points can differ from deterministic expected points.

This is an idealized availability-information value, assuming availability is
known before each tip and independent draws per player/game. Late information
may prevent realizing it. It includes no performance draws or transaction timing
optimization. Depth is displayed separately and is never added to schedule points
or win chance. The roster's entire seven-day window is used for depth.

The existing paired matchup v2 comparison machinery assesses at most five
shadow rows, 2,000 trials each, in the displayed ranking. A pair is one comparison
of both incoming/outgoing sets, with common randomness; later-only gains do not
receive a current-matchup win estimate. Rows outside budget explicitly say so.
Schedule-swap-v1 retains its existing separate five-row assessment for API
compatibility. Radar reports total added shadow computation as `runtime_ms`,
including its paired comparisons; there are no worker model calls.

Forecast reach:

- Reaches schedule-swap-v2 pickup decision support and its hypothetical matchup
  v2 win-chance deltas, shown privately in Radar/Home.
- Does not change schedule-swap-v1 or future_watch numerical behavior: shared
  eligibility and daily lineup preparation were extracted without assumption changes.
- Does not change live matchup v2 forecasts or saved pregame forecasts: it only
  calls existing comparison functions on copies of captured rosters.
- Does not change season v1 expected wins, playoff/title odds or trade odds built
  on them. Those retain the documented OUT-return exception; it is not copied here.
- Does not reach publishing, transaction execution, waivers, or trades. No
  `publish.py` changes or `espn.roster_swap` imports; exact adds/drops still need
  the owner's explicit yes through the existing owner-only path.

Verification uses synthetic players and schedules, fakes and isolated SQLite.
For a real-sized runtime audit, replay local Radar/simulation/today API captures
with the cached season schedule; do not check runtime data or credentials into
source control. Record capture timestamps and distinguish replay results from
a deployed Radar refresh.

## Runs after the capture is saved (2026-11-18)

On 2026-11-18 this ranking took 8.5 minutes per Radar run (111 planner searches over 83 rosters), and
it ran inside the capture. Each saved snapshot was then older than out-starter's 30-minute stale bar
by the time the next one landed, so bench audit paged "lineup coverage stale" about every 15 minutes.
Radar now works in this order:

1. Save the capture (roster, pool, market, add plan). It carries the last run's `pickup_assessment`,
   marked `carried_from`, only when the day and roster ids are unchanged.
2. Run this ranking under `radar.PICKUP_BUDGET_SECONDS` (600). Past the budget no new planner search
   starts. Rows ranked so far are kept, and `truncated` says where it stopped.
3. Write the rows into that same capture, stamped `as_of`, unless a newer capture has replaced it.

Radar's cadence counts from each run's start (60 s minimum gap), so a slow run no longer stretches
the time between saves. `tests/test_radar.py` replays the worst jitter with an 11-minute ranking and
keeps the oldest readable snapshot under 25 minutes. The stale bar is unchanged.

## NBA depth-chart role evidence (nba-depth-role-v1)

The Radar collector attaches `role_context` after every numerical assessment and
ranking. It uses public ESPN NBA depth charts and the public injury feed, without
credentials or model calls. Only teams represented in the captured pickup window's
slates are requested. Depth attempts (including failures) are cached in SQLite once
per team, season and Eastern calendar day. Injuries refresh on the next Radar
collection after 30 minutes; failed refreshes become unavailable rather than
retaining a healthy-looking old designation. Concurrent collectors reserve attempts
before fetching. GET `/api/radar` only reads saved data and never fetches role feeds.

Depth entries accept ESPN's explicit `slot` or `rank`, with athlete IDs parsed
from references; injury IDs also accept ESPN player links. No feed URLs are followed.
Malformed positions, absent athletes and unavailable feeds remain `unknown`.
Injury text is untrusted, bounded plain text, never instructions or rendered HTML.
The annotation copies positional rank and all players ahead, including explicit
out/doubtful facts, report time, shortComment and ESPN's estimated return date.

Each scheduled game has independent evidence. An explicit weekday in shortComment
is matched to the nearest date within three days of the report in Eastern time.
Conflicting weekdays, missing dates and unsupported game dates remain unknown.
An estimated return is only `may_return`, never an assumed healthy return. An
undated ongoing report may describe the collection day before its estimated return;
it is not extended over the whole pickup window. An athlete absent from a valid
injury list is `unlisted`, not declared healthy. The summary describes the next
unfinished game; all other dates remain in `games`.

- `opening`: a player directly ahead at a shared depth-chart position is reported
  out for that game. No observed minutes gain is required.
- `role_dependent`: recent observed minutes meet the five-minute policy threshold
  (at least two games, at least 20 minutes and at least five above the prior),
  and a directly preceding player is questionable, day-to-day,
  probable or may return. This flags uncertainty, without inferring minutes.
- `stable`: the available evidence meets neither signal. It is not proof of role
  security or a claim that an unlisted teammate is healthy.
- `unknown`: depth, athlete, injury coverage or the relevant game date is unavailable.

With at least four cached played games, the comparison uses the latest two versus
the preceding up to three; `minutes_evidence` saves the observed means, counts and
dates. LaRavia's 18/15/19 followed by 35/28 therefore shows a workload step even
though his 29.2-minute preseason projection already assumed a large role. With
less history, it falls back to the existing cached recent mean versus projected
minutes prior. These windows and thresholds are app policy, not inferred minutes
or a new forecast assumption. DNPs are excluded from observed workload means.

Streams details show rank and teammate facts with the game date and fetch times
in the tooltip. Pair rows show each incoming player's concise context. Only
`opening` and `role_dependent` get small row flags. The copy labels this as
evidence only, with no projection boost.

`pickup_role_rows` is a private additive archive, keyed by account, season,
capture time, surface and incoming/outgoing IDs. New `pickup-role-row-v2` payloads
save identities, ranking gains/deltas/tier and rest-risk/injury-opening tie-breaker
flags, daily gains, assessment numbers, complete
`role_context`, candidate-team dated event IDs/states, scoring weights and forecast
versions. Full player cards (including raw minutes history and market inputs), depth
detail, decision prose, whole slates, baseline and model blocks are omitted. The
role context retains summarized minutes evidence, teammate reports, sources and
fetch times; no evidence needed for later role/outcome scoring is removed.

Only content changes versus the latest account/season/surface/row-key record append
a row; capture time alone does not. Old rows remain immutable in their original
format, so future readers must support both formats. Later evaluation can join
player/event outcomes; this change does not score or promote the signal.
Feed/archive errors preserve Radar and label role evidence unavailable.

Forecast reach of **nba-depth-role-v1**:

- Reaches only private Radar/Streams annotations and the additive pickup archive,
  for schedule-swap-v1, schedule-swap-v2 singles/pairs, and future_watch.
- Does not change schedule-swap-v1 or schedule-swap-v2 points, rankings, depth
  values or hypothetical matchup v2 win-chance deltas: annotation occurs after
  those calculations and never enters scoring or availability inputs.
- Does not reach live or saved matchup v2 forecasts, season v1 expected wins,
  playoff/title odds or trade odds. No shared forecast assumptions change, and
  season v1's OUT-return exception is not copied into this evidence signal.
- Does not reach `publish.py`, transactions, waivers or trades, and imports no
  `espn.roster_swap`. No execution authority changes.

This is evidence for a future baseline comparison on saved outcomes, not a
validated improvement or a numerical projection boost.
