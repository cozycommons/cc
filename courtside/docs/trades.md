# Private trade finder

## Private scouting notes

`courtside scouting import /tmp/courtside-scouting.json` atomically upserts a
JSON **array** of per-player qualitative notes in the `scouting` preference of
the shared private SQLiteStore. Existing IDs are replaced; other notes remain.
`courtside scouting show` prints all saved notes keyed by string ESPN player ID.
These commands are offline and do not require a connected account.

Each note requires exactly these fields (unknown/missing fields are rejected):

```json
[{
  "player_id": 4594327,
  "name": "Keegan Murray",
  "researched_at": "2026-10-25T12:00:00Z",
  "verdict": "neutral",
  "role_change": "unclear",
  "injury_risk": "low",
  "summary": "Illustrative schema only; current role and health need verification.",
  "evidence": [{
    "source_type": "official",
    "title": "Illustrative source, not a research finding",
    "url": "https://www.nba.com/kings/",
    "published": null,
    "quote_or_paraphrase": "Record what an opened source actually establishes; label older context and uncertainty."
  }]
}]
```

Allowed verdicts: `supports_buy`, `supports_sell`, `neutral`, `contradicts`.
Buy/sell use **our** perspective; `contradicts` opposes the proposed get/give
direction. Role change: `structural`, `temporary`, `none`, `unclear`. Injury
risk: `none`, `low`, `elevated`, `high`; this is a research judgment, not a
medical assessment. Unverified health must be stated in the summary; `none`
must not be inferred from missing news. Evidence types: `youtube`, `tiktok`,
`news`, `official`. Empty evidence is allowed for explicitly unverified notes.

IDs must be positive integers; names are limited to 120 characters, summaries
to 240, evidence titles to 240, paraphrases to 200, URLs to 2,048. Text must be
nonblank and contain no control characters. URLs require HTTPS, a hostname,
valid port, no embedded credentials, whitespace or backslashes. Publication
dates are strict `YYYY-MM-DD` or null; research timestamps require an ISO
datetime with seconds and timezone. Imports reject duplicate JSON keys/player
IDs, exceedances of 1,000 notes, 20 evidence items per note or 2 MB per file.
The whole file validates before any write; failure retains the previous store.

`show` and `GET /api/trades` add `stale: true` to each note older than seven
days; exactly seven days is still fresh. Notes are retained. Trade-report
freshness remains independently 24 hours. The API's `scouting` map contains
only IDs present in saved `player_lenses`, `estimated`, or give/get pieces in
`trades`, `flagged_trades`, `edge_trades`. No saved report returns an empty map;
the existing single-account/season guard still applies. The map is joined on
read, so research can be updated without regenerating trades. Restart a server
running older code to expose the new field; importing alone does not change it.

Notes do not alter model values, rankings, pitches, or transaction authority.
They remain owner-only and are excluded from every publish mode, including
when accidentally embedded in publish source data. Keep collected notes in
the private data directory or `/tmp`, outside version control.

`courtside trades` generates and saves a private scenario report for **our team
only**, identified by the connected account's SWID ownership. It prints the
report as JSON. No trade, add, drop, claim, waiver or lineup execution is exposed.
Owner-configured protected players and policy IR holds are excluded from our
outgoing pieces. As of 2026-11-01, McCain has no unconditional protection and
may be offered for a worthwhile return, subject to exact owner approval. Current IR and OUT players cannot be pieces.

```sh
courtside trades                       # four weeks, 2,000 confirmation trials
courtside trades --weeks 2 --trials 2000 --seed 71
```

Generation is CLI-only. `GET /api/trades` (also HEAD) reads the saved report;
there is no POST, request-triggered calculation or background trade refresh.
Reports become stale after 24 hours. Generation failures leave the previous
report intact; the CLI exits nonzero with a generic JSON error so ESPN details
cannot leak. Successful CLI output and API responses contain no cookies, SWID,
account ID, league ID or raw ESPN payload.

The preference key is `trades:{account_id}:{season}` in the existing private
SQLiteStore. A season/account change cannot serve the previous account/season's
report. This is a competitive tool for the owner, never a league-facing feature.
The local server remains loopback-only. Do not forward this route to a public
host. `publish.py` only exports allowlisted fields and does not read this report;
trade fields are omitted even if mistakenly embedded in its source data.

## Calculation and limitations

- One league fetch includes mSettings, mTeam, mRoster, mMatchupScore and
  mScoreboard. The season module supplies the real NBA schedule, reusing its
  daily SQLite schedule cache. There are no per-candidate ESPN calls.
- The search starts **the day after ESPN's scoring date**, for up to 28 dates
  (clipped to the fantasy season calendar). Four weeks means 28 dates, not
  necessarily four complete fantasy matchups. Points/week equals the sum of
  optimal daily lineup points divided by days/7.
- `season.weekly_expectations` and the existing lineup planner use this league's
  scoring, starting-slot counts and player eligibility. Current IR occupants
  and OUT/INJURY_RESERVE players stay excluded from the four-week search values
  and trade pieces. DTD players retain their projections. Season confirmation
  instead uses the **full roster and ordinary season availability assumption**:
  IR/OUT are excluded this matchup and assumed available afterwards. This
  includes hypothetical future availability of held IR players; policy holds
  remain protected from trades and no actual IR activation occurs. No return
  dates, new injuries or future roster transactions are inferred.
- Both post-swap rosters must respect ESPN position caps. Non-IR OUT players
  still occupy roster positions for this check; IR occupants do not.
- ESPN current-season projected averages take priority; daily splits cannot
  override them. As in the existing season model, a player missing a season
  average can use an explicitly listed recent-average fallback. These players
  remain in lineup valuations but cannot be traded. No usable value blocks
  generation instead of silently treating the player as zero.
- All eligible 1-for-1 swaps are scored. For 2-for-2 swaps, discard bundles whose
  raw scheduled values differ by over 30% of the larger bundle's value. Rank
  the remainder using additive incoming/outgoing marginal lineup effects,
  preferring estimates where both gains clear the floor, then our estimated
  gain. Evaluate at most 250 doubles per partner exactly. This bounded search
  can miss pair synergy; it is not an exhaustive optimum.
- Require **our gain > 1 FPTS/week and partner gain >= 1 FPTS/week** using
  unrounded values. Retain five per partner and twenty overall, ranked by
  **our gain**, then their gain, then stable IDs. Reported gains have three
  decimal places. Ranking never uses the smaller actual gain.
- Candidates are checked in ranked order with the season module's **balanced** mode, until three are confirmed or fifteen have been checked,
  and 2,000 seeded trials. Baseline and swapped scenarios use identical random
  draws. Both teams' changed rosters affect every future date. Completed form,
  standings, today's expected production and live scores remain fixed. The
  baseline form is reused for every swap; no hypothetical forecasts, historical
  form, pregame baselines or trend history are persisted. The underlying season
  model may label missing pregame form benchmarks as retrospective estimates;
  these are not historical forecasts.
- `confirmed` is true only when **both playoff percentages strictly rise**.
  If partner odds fall, retain the trade in `flagged_trades`, outside the ranked
  acceptable `trades`. Equal partner odds are acceptable but do not confirm a
  trade. An unchanged or lower *our* playoff percentage also prevents
  confirmation; the points-positive scenario stays visible and flagged by
  `confirmation_status`. Checking stops after three confirmations or fifteen
  checks; unchecked trades remain explicitly `not_run`.
- Odds and all improvements are **uncalibrated scenarios**, not acceptance
  probabilities or evidence of an edge. With 2,000 trials, small odds changes
  can be Monte Carlo noise. Confirmation baseline odds match the ordinary
  season model given identical inputs, trial count and seed. The saved report
  normally runs 10,000 trials versus 2,000 here, and may have older roster/live
  inputs, so its percentages can differ. Permanently removing current IR/OUT
  from confirmation previously depressed injury-heavy teams' odds to zero;
  that modelling artifact is fixed, without imposing an artificial odds floor.

## JSON contract (`trades-v1`)

Top-level fields in a generated report:

| Field | Type / meaning |
| --- | --- |
| `version`, `private` | `"trades-v1"`, `true` |
| `generated_at` | UTC ISO timestamp |
| `season`, `our_team_id` | integer season and fantasy team ID |
| `horizon` | `{description, start, end, weeks}`; dates are ISO; weeks can be fractional at season end |
| `trades` | acceptable candidates, sorted by our gain descending |
| `flagged_trades` | checked candidates with lower partner playoff odds; same trade shape |
| `partners` | all other teams' private context, ordered by current standing |
| `estimated` | players valued via fallback: `{id, name, pos, value, source}`; never trade pieces |
| `search` | `{by_partner, pair_limit, per_team_limit, overall_limit, our_gain_min_exclusive, partner_gain_floor, runtime_seconds}` |
| `confirmation` | `{trials, seed, mode: "balanced", checked, confirmed}` |
| `assumptions` | factual model/search limitations as strings |
| `stale` | API-only boolean: report older than 24 hours |

`search.by_partner` maps string team IDs to `{singles, doubles, positive}`.
`positive` counts exact evaluations passing the points floors before result
limits. `runtime_seconds` measures calculation, not the initial league/schedule
fetch. API with no saved report returns
`{private: true, trades: [], flagged_trades: [], partners: [], stale: true}`;
no uniquely connected account returns `{}`.

Each trade has this shape (type illustration, not a historical trade):

```typescript
{
  partner_team_id: number,
  partner_team_name: string,
  give: Array<{id: number, name: string, pos: string}>,
  get: Array<{id: number, name: string, pos: string}>,
  our_gain: number,              // projected FPTS/week over horizon
  their_gain: number,
  our_playoff_before: number | null,    // percentages, not fractions
  our_playoff_after: number | null,
  their_playoff_before: number | null,
  their_playoff_after: number | null,
  confirmed: boolean,
  confirmation_status: "not_run" | "both_odds_rise" |
                       "partner_odds_lower" | "both_odds_did_not_rise",
  acceptance: {
    partner_gain: number,
    gain_size: "small" | "moderate" | "large",
    weakest_slot: string,
    weakest_slot_before: number, // FPTS per instance of that slot per week
    weakest_slot_after: number,  // same slot, not the new minimum
    weakest_slot_improves: boolean,
    partner_playoff_not_lower: boolean | null,
    acceptable: boolean
  },
  why: string                   // factual lineup/schedule comparison only
}
```

`pos` joins eligible base positions (e.g. `"PG/SG"`); each bundle has one or two
players. All four per-trade playoff fields are null until checked. `confirmed`
is false for unchecked trades; `acceptance.acceptable` then means only that the
points floors passed. Gain size is small below 5, moderate from 5 to below 15,
large at 15+ FPTS/week. It is a descriptive bin, not a predicted response.

Partner context:

```typescript
{
  id: number, name: string,
  standing: number, // win percentage (ties = half win), points-for, team ID
  record: {wins: number, losses: number, ties: number},
  playoff_pct: number, // same private baseline used for confirmations
  surplus: string[], need: string[],
  positions: Array<{
    pos: string, slots: number, eligible_players: number,
    points_per_slot_week: number,
    empty_starts: number, benched_eligible_games: number
  }>
}
```

Need ranks unfilled legal starts; surplus ranks eligible scheduled player-games
benched by the optimum. For each position, compare each team's count per slot
with the league median for that position, **including our team**. Keep at most
the top two positions by excess per slot (ties alphabetically), requiring the
excess to be at least **one game per slot per horizon week and 20% of that
median**, whichever is larger. Either list can be empty; ordinary league-wide
vacancies do not automatically imply a need. Raw counts remain unchanged in
`positions`. Dividing by configured slot count prevents multiple UTIL seats
from dominating the ranking. These are positional/schedule indicators, not
claims about a manager's intent. A multi-position player can count toward
multiple slots. Flex/UTIL slots also appear when configured. The weakest starting slot has the lowest projected
points per slot instance per week, including vacancies. `why` reports measured
starter-game and weakest-slot changes; no injury stories or history are invented.

Confirmation is available during the regular season only. Once playoff
participation is settled, generation stops rather than inventing new playoff
qualification probabilities.

## Private edge lens (`trade-role-v1`)

The report additionally saves `edge_trades` (up to 15, ranked by
`our_private_gain - priced_in_penalty`, then `edge`, with `edge = our_private_gain - our_public_gain`;
ranking by edge alone would reward giving away public value for a sliver of private gain)
and `player_lenses` for **every rostered player in the league**, including IR/OUT occupants. The existing `trades`/`flagged_trades`
contract and their public projection calculations remain available. No frontend
change or transaction method is included. These are private owner scenarios;
even the public-facts-only pitches are never put in league-facing exports.

### Role estimate and shrinkage

Public value is the existing current-season ESPN projected FPTS/game. The
existing, labeled recent-average fallback remains available when a season
projection is missing; fallback players still cannot be trade pieces. An
unvalued unavailable player has null values, never an invented zero. An
unvalued active player still blocks generation.

Private value reuses `breakouts.estimate`: the latest **three observed final
regular-season games within 14 days**, including confirmed DNP zeros. Missing
box scores are not DNPs. Minutes and 2-point, 3-point and free-throw attempts
are blended with a three-game ESPN role prior; projected shooting efficiency
and non-shooting production per minute stay fixed. Made-shot hot streaks do
not raise this estimate. Missing shooting inputs explicitly use minutes only;
missing minutes/role priors retain the baseline.

realized-mean-v1 (owner 2026-11-17): after the role shrink below, the board's private value shrinks once
more toward the player's realized FPTS per played game this season, `(sum + 10 × private) / (n + 10)`
(`trade_lenses.build_lenses`; the lens shows `role_ppg` and `realized_games`). `COURTSIDE_REALIZED_MEAN=off`
restores the role-only lens. See [forecast-v2](forecast-v2.md#realized-mean-realized-mean-v1).

An additional six-game prior shrinks this already-blended role estimate `R`
toward public baseline `B`, using sample size `n` (0–3):

```
role_weight = n / (6 + n)
private_ppg = max(0, B + role_weight * (R - B))
```

The underlying role model already has `n/(3+n)` workload weight. For the
minutes-only case, the combined weight on raw recent workload is therefore
`n²/((3+n)(6+n))`: **10% with two observations and 16.7% with three**.
A fourth observed game rolls the three-game window forward; it does not
increase confidence. Most weight stays on the baseline. Values and role-model
intermediates use the existing two-decimal precision. Six is a conservative,
fixed modeling choice, not a fitted or validated calibration parameter.

Per-player shape:

```typescript
{
  id: number, name: string, team_id: number,
  public_ppg: number | null, private_ppg: number | null,
  public_source: string, // season_projection_average, labeled fallback, or none
  recent_games: number, recent_minutes: number | null,
  projected_minutes: number | null,
  role_weight: number, // extra shrinkage weight; zero without a usable prior
  model_kind: "minutes + shots" | "minutes only" | "baseline only",
  evidence: string // e.g. "23.7 min last 3 vs 13.6 projected"
}
```

History reuses account/season-scoped `breakout_games` and `breakout_events`.
CLI capture reads the same public final-game index and box-score parser as
Breakouts, caches the event index for an hour, and requests at most **20
uncached finals with six concurrent reads**. Shared cache writes happen on the
calling thread. There are no per-player or per-candidate requests and no
available-player pool fetch. Failed or incomplete public feeds leave coverage
counts and baseline fallbacks; exception details never enter output. Cached
observation timestamps must precede the report capture time. `generate` itself
is offline and only consumes existing observations. No historical pregame
forecasts are created or backfilled. Cache observations are descriptive inputs,
not evidence that a role shift was predictable before those games.

### Public market heat (`market-heat-v3`)

Recent minutes and attempts are visible box-score facts. Our shrunk role
interpretation is private, but disagreement with ESPN projections alone does
not imply the market has missed it. The additional perceived-value lens uses
public roster fields plus settled box-line form. The heat component uses:

- `playerPoolEntry.player.ownership.percentOwned`, `percentChange`,
  `percentStarted` (percentChange is percentage points this week).
- `playerPoolEntry.ratings['0'].positionalRanking` and `totalRanking`.
- Actual current-season games played: `player.stats` with `statSourceId=0`,
  `statSplitTypeId=0`, matching `seasonId`, and `stats['42']`. Previous-season
  games and the three-game private role window are never used for confidence.

Verified on 164 live rostered players on October 25, 2026: Lendeborg was
64.16% owned, +5.42 points this week, #3 at position (#21 overall); Murray
was -2.62 and #39; Peterson was -1.51 and #41. These are dated observations,
not permanent inputs or calibration targets.

Normalize over **every rostered player**, including IR/OUT, using population
standard deviations. Compare ranks within each default-position cohort with
usable public values and positional ratings: rank ESPN projected FPTS/game
descending and ESPN positionalRanking ascending, then calculate
`rank_gap = (projection_rank - market_rank) / (cohort_size - 1)`.
Ranks use average ties. Positive means the player ranks better in the market
than in projections. Re-ranking the ESPN ratings among those same rostered
peers avoids comparing ESPN's full player universe to roster-only projections.
When positionalRanking is absent, use totalRanking across all rostered peers
with usable values and total ratings. A cohort smaller than two has no rank
signal; an existing positional rank never gets silently replaced by total rank.

```
change_z = z(percentChange among players with percentOwned < 90)
rank_z = z(rank_gap)
rank_weight = min(1, games_played / 10)  # 0 without actual games or rank evidence
component_weight = has_eligible_ownership_change + rank_weight
heat = (change_z + rank_weight * rank_z) / max(1, component_weight)
support = component_weight / 2
adjustment = 0.10 * support * clamp(heat / 2, -1, +1)
market_ppg = public_ppg * (1 + adjustment)
form_weight = min(0.5, n / (n + 5))
perceived_ppg = market_ppg + form_weight * (form_ppg - market_ppg)
```

Form is the mean league-scored FPTS over the last five played games within 15 days,
known by the capture time. Trade capture reads saved public `breakout_games` by SQL,
not tag, fraud-watch or minutes-trend model outputs. Missing form leaves `market_ppg`
unchanged. The blend is symmetric, unvalidated and an App rule; the 10% bound
applies to heat before form. Lenses retain `market_ppg`, `form_ppg`, `form_games`
and `form_weight`. Both the partner gain gate and acceptance-v1 consume the
resulting `perceived_ppg`. Public/private values and forecasts stay unchanged.

Each heat component is standardized over available observations. Ownership change
is **zero** when percentOwned is missing or >=90; those players do not influence
ownership normalization. Missing/constant components produce zero contributions. Support counts rank weight only when rank evidence
exists. Invalid/nonfinite inputs become null. The component mean uses a
denominator floor of one, so a lone rank component with weight 0.2 stays at 20% strength rather than being divided
by 0.2 and restored to full strength. Valid ownership momentum keeps its full
weight while short-sample ranks get less influence. There is no final
league-wide normalization that could inflate early-season noise. Heat is in
standardized component units; its league-wide standard deviation need not be one.

The perceived-value bound shrinks with the same evidence support. A 100% owned
player with two actual games has rank weight 0.2, support 0.1 and at most a
±1% adjustment; the small damped heat normally yields much less than that.
At zero games the rank component is neutral. With one available full-confidence
component the maximum bound is ±5%; ±10% requires both. These fixed weights
and bounds are **not fitted market prices or acceptance probabilities**.
No extra network calls are needed. Missing public production stays null.
Labeled fallback production receives the adjustment for lineup valuation and
remains ineligible as a trade piece. No injury availability assumptions change.

Each `player_lenses` entry additionally includes:

```typescript
{
  market_inputs: {games_played: number | null, percent_owned: number | null, percent_change: number | null,
                 percent_started: number | null, positional_ranking: number | null,
                 total_ranking: number | null},
  rank_basis: "position" | "overall" | null,
  projection_rank: number | null, market_rank: number | null, rank_cohort_size: number,
  rank_heat_gap: number | null, ownership_change_z: number, rank_gap_z: number,
  rank_weight: number, market_support: number,
  heat_score: number, market_adjustment: number, perceived_ppg: number | null,
  market: "unnoticed" | "priced_in" | "sell_high" | "neutral",
  market_evidence: string // "owned 64% · +5.4 this week · #3 at position"
}
```

Tags apply in this order: `priced_in` for heat strictly above +1.5;
`unnoticed` for **private minus public >=1 FPTS/game** with heat <=0;
`sell_high` for positive heat and private <=public, supported by either
**percentOwned <90 and percentChange >0**, or **at least ten actual games,
a positive rank gap and rank_z >=1**; otherwise `neutral`. Cold rankings alone
never imply an unnoticed role signal. Tiny private differences cannot qualify.
Tags describe model disagreements, not instructions to sell IR/OUT/protected
players. The hottest names retain the priced-in warning even if role is flat/down.

A trade's `priced_in` flag is true if **any incoming player** exceeds +1.5 heat.
The separate `priced_in_penalty` (FPTS/week) sums each such incoming player's
`max(0, private_ppg - public_ppg) * scheduled_games / horizon_weeks`. This is an
upper bound on that player's positive role contribution before lineup limits;
it removes already-public positive role uplift from the ranking score. A hot
buy with no positive role uplift adds no penalty, but remains tagged. The
reported **edge always equals our private gain minus our raw ESPN public gain**;
perceived-value discounts never count as private signal. No public/private
production or reported gains are changed by this ranking penalty.

### Edge search, confirmation and pitch

Search uses all legal 1-for-1s and bounded 2-for-2s, with all three lenses
using best legal daily lineups. Doubles retain the 30% public scheduled-value
filter and 250-per-partner budget. The shortlist prioritizes estimated our
private gain >1, partner public gain >=0, and partner perceived gain >=1;
then private-minus-public edge less the same priced-in penalty. The baseline
finder still shortlists on public gains. Neither double search is exhaustive.

An edge candidate requires **partner raw ESPN public gain >=0 FPTS/week**,
**partner perceived gain >=1 FPTS/week**, and **our private gain >1 FPTS/week**,
tested **before rounding**. Negative partner public gain always disqualifies
an edge trade, regardless of perceived gain. Our public gain may be negative.
`edge = our_private_gain - our_public_gain`. No additional positive-edge floor
is imposed. Keep the best 15 by `edge - priced_in_penalty`, then our private
gain, partner perceived gain and stable IDs. All gains and penalties are
FPTS/week over the same horizon, reported to three decimals; rounding can
cause small subtraction differences.

The top eight run `season.py` balanced confirmation (default **2,000 trials,
seed 71**) with identical random draws in each before/after comparison. The
private baseline uses private values for the whole league; both traded rosters
change after the swap. Public historical form parameters, completed weeks,
today's expected production and live points stay fixed across lenses and
swaps. Only future-date production and lineup choices change. As with ordinary
confirmation, full rosters, including IR/OUT, return after the current matchup;
policy IR holds remain protected pieces and no activation actually occurs.
Season/form/history reports are never rewritten by counterfactual scenarios.

`edge_confirmed` means **our private playoff percentage strictly rose and the
partner public and perceived points floors hold and neither saved partner playoff check falls**.
Public and private odds remain visible for both teams. Unchecked candidates have
null odds, `edge_confirmed: false` and `confirmation_status: "not_run"`.
Checked status is `"private_odds_rise"` or `"private_odds_did_not_rise"`.
All odds are percentages and **uncalibrated scenarios**, not promises or
acceptance probabilities. Early-season samples, the fixed prior, selection
bias, incomplete/stale observations, unmodeled news and role reversals can
erase an apparent edge; small trial changes can be Monte Carlo noise.

### Edge trade JSON

```typescript
{
  partner_team_id: number, partner_team_name: string,
  give: Array<{id: number, name: string, pos: string}>,
  get: Array<{id: number, name: string, pos: string}>,
  our_public_gain: number, our_private_gain: number,
  partner_public_gain: number, partner_private_gain: number,
  our_perceived_gain: number, partner_perceived_gain: number,
  edge: number, priced_in: boolean, priced_in_penalty: number,
  public_odds: {our_before: number, our_after: number,
                partner_before: number, partner_after: number} | null,
  private_odds: {our_before: number, our_after: number,
                 partner_before: number, partner_after: number} | null,
  edge_confirmed: boolean, confirmation_status: string,
  pitch_facts: {
    partner_public_gain: number,
    filled_need_positions: string[],
    starter_games_before: number, starter_games_after: number,
    starter_games_change: number,
    schedule_start: string, schedule_end: string,
    incoming_players: Array<{id: number, name: string, pos: string, public_ppg: number,
      market_inputs: object, market_evidence: string}> // public field allowlist above
  },
  pitch: string,
  private_rationale: Array<{
    direction: "give" | "get", id: number, name: string,
    public_ppg: number, private_ppg: number, gap_ppg: number, evidence: string,
    perceived_ppg: number, heat_score: number, market_evidence: string,
    market: "unnoticed" | "priced_in" | "sell_high" | "neutral"
  }>
}
```

`give` and `get` always use our perspective. Pitch incoming players use the
**partner's perspective** (`give`). `pitch_facts` is an explicit allowlist of
public facts: partner ESPN gain, relative needs whose public projected points
improve **and** empty starts decrease, counted starter-games before/after over
the next **14 dates** (clipped at fantasy season end), and incoming ESPN
averages, and the incoming players' allowlisted public ownership/ranking fields
and evidence strings. Pitches can cite a received player's rising ownership;
they never claim private role shifts or inferred manager beliefs. The two-week schedule window is independent of `--weeks` search
length. A relative need list can be empty; pitches never invent one. For
public gain below 5 FPTS/week, pitches lead with measured need, extra
counted starter-games or eligible rising-ownership facts when available;
otherwise incoming public projections lead. Negative projection changes
are never pitched as benefits. Starter-game counts remain explicit even
when unchanged or lower. No role evidence,
private values, odds or inferred manager intentions enter a pitch.
`private_rationale` lists all pieces, largest absolute private/public gap first,
with actual observed role evidence, public market evidence and market tags;
it makes no causal injury/news claim.

Additional metadata: `edge_model` contains role/market model versions, market
adjustment bound, saturation and priced-in thresholds, the role/additional
prior and window sizes, roster coverage and public-history fetch coverage;
`search.edge_by_partner` contains exact-search counts, `search.edge_limit` is
15, and `confirmation.edge_checked` / `edge_confirmed` summarize the checks.
`search.runtime_seconds` includes modeling, both searches and confirmation,
but excludes initial league/schedule/history reads. The October 25 v2
validation replay on one captured live league took **85.38 seconds wall**
(85.365 seconds calculation), with 164 players, 15 edge results, zero priced-in
buys and eight dual-lens checks (2,000 trials, seed 71). Nine league-wide
players retained priced-in tags, including Lendeborg at +1.63 heat; zero
players met both the >=1 private FPTS/game uplift and nonpositive heat
requirements for unnoticed. The initial diagnostic live capture took 80.89
seconds including ESPN reads; the final replay reused that same captured
league, schedule and final-game history without another network read.
The earlier v1 market-heat CLI run took **86.35 seconds wall time** (85.702 seconds calculation) with a
warm shared cache, 164 rostered players, 15 results and eight dual-lens edge
checks, using 2,000 trials. The preceding projection-only edge finder took
56.03 seconds wall time. Cold or slow
network reads can take longer. The history budget bounds requests, not network
latency. The no-saved-report API response now also includes empty
`edge_trades` and `player_lenses` lists. Publish allowlist regression tests
reject these fields and private signal sentinels even when embedded in source
simulation data.

## Incoming offers (2026-10-29)

Verified against the connected basketball league using GET `view=mPendingTransactions`:
`pendingTransactions` contained one `TRADE_PROPOSAL` with `status=PENDING`,
`teamId` as proposer, and `items` with `playerId`, `fromTeamId`, `toTeamId`.
`mTransactions2` returned processed waiver records, not that pending proposal.
No ESPN write was made. Expired offers are excluded even if ESPN retains pending status.

Radar's existing jittered five-minute collector reads proposals. Changed offers
and new or expired role freezes trigger a re-evaluation. Otherwise, unchanged
offers reuse their evaluation for up to a day.
`/api/trades` exposes incoming offers separately from generated ideas, private and
public weekly starter-value changes, playoff odds, freshness and read errors.
The nightly brief opens with offers; watchdog alerts use one identity per offer.
Offers involving owner-configured protected players receive a decline verdict. Verdicts never execute a trade.

For both sides of an incoming offer, role-price-v1 scales private four-week starter
value from the teammate's saved return date using the established-to-current minutes
ratio, with a 0.5 floor. The Trades row names the teammate and date or marks missing
and stale role evidence as unpriced. Season playoff odds remain a separate gate on
the verdict.

On 2026-11-22 the shared gateway returned a league object for `mPendingTransactions`
with the pending list omitted. Home labels the coverage unknown. An explicit empty
list supports a zero count. Expired offer checks also show unknown.

## Daily ideas

The server starts a daily trade worker with a jittered initial delay. Its last
attempt is persisted per account/season, so restarts and failures do not repeat
expensive searches. The newest manual generation also postpones the next run.
Failures retain previous ideas with an error and stale flag; retry is the next
daily interval. No PR CI or external scheduler is required.

Both ordinary and private-edge searches reject incoming players with at least
two recent observations averaging below 20 minutes or 65% of their projected
minutes. During the first 21 scoring days, a drafted player's private decline
cannot trigger a sell before four observations for rounds 1–3, three for rounds
4–8, or two for later picks. These conservative thresholds implement the supplied
October 28 Small Guy research; the dated snapshot follows separately. Missing
role or draft evidence does not invent a role loss or draft cost. McCain is evaluated under the same role and draft-patience rules as other players.

## Send-out ideas (2-for-1 and 2-for-2)

The owner-only saved report and `GET /api/trades` include `send_out_trades`.
Each row has `shape`, `give`/`get` from our perspective, `our_public_gain`,
`our_private_gain`, `partner_public_gain`, `partner_private_gain`,
`partner_perceived_gain`, `stream_slot`, `partner_drop`, and a public-facts-only
`pitch`. These are short-horizon ideas with `confirmation_status: not_run`,
not playoff-odds confirmations or executed proposals. Publish exports exclude them.
Older saved reports have no new rows until regeneration.

For 2-for-1, the partner drops their lowest public scheduled-value player among
remaining non-IR roster entries explicitly marked `droppable: true`. The cut
ranking uses healthy public scheduled value. OUT players occupy a roster spot
and can be a cut. Trade pieces come from the active roster. If none is known droppable, reject the offer. All partner lenses and position
caps apply **after** that drop. Their public gain must be nonnegative and their
perceived gain at least 1 FPTS/week; our private gain must exceed 1 before rounding.
Owner-configured protected players, active IR holds, patient draft holds, current IR/OUT,
fallback pieces and thin-minute incoming players retain the existing protections.

One extra league-scoped availability read fetches up to 1,000 free-agent/waiver
entries sorted by ESPN ownership. The best
season-projected per-game free agent in that observed pool must be explicitly
`FREEAGENT`, `onTeamId: 0`, and `ACTIVE`, with an NBA team actually scheduled
in the horizon; waivers, unsigned players with no scheduled team, and unknown
health fail closed.
Credit that **same player** for at most the first seven dates, using one acquisition.
Later weeks receive no replacement credit. This is an App rule, not a forecast of future availability. Insert them into our after-trade roster only if position limits allow,
and credit the difference between legal daily lineup totals with and without
them. This never exceeds their counted production and subtracts any displaced
starter production. Missing usable free-agent evidence gives zero credit.
It uses at most one acquisition, leaving the seven-add matchup allowance available
for actual decisions; it does not predict future availability or assume a new best
free agent every day. The pool is bounded, so “best” means best observed, not a
claim that every ESPN player was retrieved.

`stream_slot` reports the observed player, public `ppg`, marginal weekly public
and private values, actual counted `starter_games` for that player, additional
team `extra_starter_games`, and the plain-English assumption. Values are
FPTS/week; games are counts within that bounded seven-date window. Full lineups can
make the marginal credit zero. The identical public replacement projection is
used for all lenses, while displaced roster production differs by lens.
For 2-for-2, `stream_slot` and `partner_drop` are both null.

Both shapes retain the 30% raw scheduled-value gap filter and a separate
250-candidate budget per partner/shape. The existing doubles heuristic prioritizes estimated mutual gain, then our private
gain less the priced-in penalty, partner perceived gain, raw gap and stable IDs
for exact evaluations. The final send-out list keeps up to 20 of each shape, ranked
by our private gain then public gain; shape budgets prevent doubles hiding all
consolidations. This additional search is bounded, not exhaustive. The existing
ordinary and edge rankings and confirmations remain intact.

`search.send_out_by_partner` gives sequential gate counts keyed by team and shape:
possible, thin_minutes, raw_gap, budget, no_drop, caps, our_gain, partner_public,
partner_perceived, accepted, and final_limit (accepted rows hidden by the final
shape budget). Exclusion counts plus accepted sum to possible.
`final_limit`, `star_premium` (long-shot estimate) and `acceptance_unknown`
are diagnostics within the accepted count. The Trades page exposes these counts.
The existing searches additionally expose `double_gates` under
`search.by_partner` and `search.edge_by_partner`, including their original
marginal priority, gain gates, and combined final per-team/overall cuts. This
makes it possible to distinguish genuine lack of improving doubles from a
search budget or final ranking hiding them without relaxing deliberate gates.

## Partner market context (acceptance-v1)

Rows with lineup prices show how the package changes the partner's ESPN and
perceived points per week, followed by a brand premium flag when applicable.
The exact what-if uses the matched-budget lineup when available. These are
projections of legal starts. The league has zero completed trades in the saved
evidence, so acceptance remains uncalibrated.

Legacy comparisons retain their original piece prices for compatibility with
the descriptive move shapes that lack lineup estimates. Those prices subtract
the 20th-percentile rostered perceived points per game and apply a name premium
of `1 + exp(-(rank-1)/12)`. The formula can give a package with more usable
starts a low ratio when the incoming players are close to replacement and the
outgoing player is farther above it. The lineup-priced board displays neither
the legacy ratio nor its acceptance dots. Search eligibility comes from lineup
gains and roster constraints.

## Owner trade workbench

Each trade row in Home's Moves list opens a manual 1–3 player package workbench preloaded with that package, role charts,
scoring decomposition and a league value map. Owner-configured protected players are disabled and
rejected server-side; McCain is eligible by default. Current IR/OUT occupants and missing-projection pieces
remain unavailable under the existing short-horizon valuation assumptions.

`courtside trades` (and the existing daily collector) now saves an additional
owner-only `workbench:<account>:<season>` snapshot. Older reports need one fresh
generation before the workbench appears. `GET /api/trade-workbench` exposes only
allowlisted display fields. With `partner`, comma-separated `give` and `get`
query parameters it evaluates legal daily lineups from that saved snapshot;
HTTP evaluation makes no ESPN requests and never changes a roster or proposal.
The publish exporter does not read this preference or expose the route.

All three roster-value lenses use the same dates, slots and roster adjustments.
Uneven trades force the receiving team to drop its lowest public scheduled-value
remaining explicitly droppable players, one per excess piece. Owner-configured protected players on our roster cannot be
forced drops; McCain has no special exemption. Current OUT occupants have zero short-horizon scheduled value.
The UI labels any unavailable forced drop with injury status and its zero horizon
value, for both teams. The fixed drop rule does not optimize positional fit.
Center and other ESPN position caps include unavailable non-IR occupants and
are checked after drops. Any failed cap prevents the acceptance gate from passing.
The team losing players has freed spots; only our observed best ACTIVE free agent
is credited for at most the first seven dates, with one acquisition, even if
two spots open. Partner replacement value is zero because their future pickup is
not observed. Marginal legal lineup credit includes displaced starter production. A replacement
with zero marginal credit under every lens is not added to the after-roster.
This follows send-out idea assumptions and never assumes a daily free-agent rotation.

Custom packages show the points gate, not an acceptance probability. Odds appear
only for an exactly matching package and capture already confirmed in saved ideas;
other packages explicitly show `not_run`. No expensive season simulation runs on
an HTTP request. All odds remain uncalibrated scenarios. Counts by week start
tomorrow, include fantasy playoff weeks from the existing ESPN-settings calendar,
and exclude today and completed games. The existing calendar does not model
merged All-Star weeks; schedules describe NBA games, not promised starter games.

Role charts show up to 14 cached games within the existing 14-day observation
window. A low-minute game below half the positive-minute median (median at least
15) is labeled a possible injury exit only when the player is listed injured at
capture. This does not establish an injury date or cause and never changes values.
Projected components use the league scoring settings and require every scored
stat; missing inputs are labeled unavailable. Points and the additional shooting,
FT and three-point bonuses are separated to avoid double counting. Steals and
blocks are highlighted as volatile; component totals that differ from ESPN's
applied projection are disclosed. Market proxy values use the existing bounded
market-heat heuristic; ownership change is shown in the map tooltip. Creator
opinions never enter this analysis. Evidence panels and additional sensitivity
scenarios remain future work.

After deploying and building in the live checkout, the owner restarts the app using
the normal existing service procedure, then generates one fresh `courtside trades`
report or waits for the daily worker. Development does not modify live launchd
services or restart the server.

## Acceptance gate and throw-ins (2026-11-11)

The trade board uses acceptance-v1 as market context (owner, 2026-11-21).
Uneven packages use the same lineup floors as before. The market ratio uses
the replacement level, star premium, and manager adjustments described above.

`2-for-2-drop` names the lower-perceived incoming player as `our_drop`, with
`shape_label` “2-for-2, drop X”. It evaluates our roster after that cut and the
same bounded-stream-v1 credit used by 2-for-1: one observed streamer, one add,
at most seven dates, marginal legal starts, unchanged horizon and budget.
The partner keeps both outgoing players. The retained piece is the partner’s highest-perceived eligible player; the
throw-in must be at or below acceptance-v1’s roster replacement level and explicitly
droppable. Both the received package and retained roster must satisfy position
caps. Guarded holds and owner hold pins cannot be outgoing pieces or throw-in cuts.
The 30% raw-gap filter and 250-candidate budget apply separately to each shape;
existing partner/target limits still apply. Search is bounded and may miss offers.

### Package comparison (2026-11-21)

Rows show our Courtside FPTS/week and the partner's ESPN and Market FPTS/week.
Details include their private lineup gain, both teams' exact modeled cuts and
roster-limit checks, saved odds, and the terms of any credited add. Uneven
scenarios assume the receiving roster has to make room for the extra player.

The API exposes `our_roster_legal`, `partner_roster_legal`, and
`partner_playoff_loss` with its basis and magnitude in percentage points.
A checked row that costs the partner playoff odds is labeled unlikely. The
market estimate remains visible alongside the loss when the two signals disagree.

`our_price_gain` is the difference in corrected per-game piece prices.
`injury_price_gain` applies games-missed-v2.1 when every piece can be priced.
`price_caveats` lists missing history, incoming day-to-day status, and a price
gain erased by injury history. `price_disagreement` calls out conflicting
directions across lineup, corrected price, and market evidence. The per-game
price is a separate check from the FPTS/week lineup calculation.

## Consolidation (consolidation-v1)

Find a trade → Consolidation shows private, unproven 2-for-1 and 2-for-2
scenarios. Trade whatif also prices the exact package, including a 1-for-1.
The first 28 dates start tomorrow and use unweighted legal starts. Courtside,
ESPN and perceived gains are available for both teams. The Courtside comparison
continues through the final fantasy playoff date in March.

Each team's before and after roster independently gets the same option to add
the one saved ACTIVE free agent from bounded-stream-v1 for up to seven dates.
It takes a vacant active roster spot, must clear position limits and contributes
only starts above the existing lineup after displacement. The comparison
assumes one add is available to each manager. The observed free agent supports
each side's sensitivity independently. A required cut comes from explicitly
droppable priced incumbents and minimizes lost ESPN lineup points through March
among legal cuts. Non-IR players who are OUT keep their active roster spot and
use the shared availability rule for returns. The standard search uses active
trade pieces. An exact what-if can also price a projected OUT target in an
active spot. IR activations use the separate recovery lens below.

The search scores all eligible 2-for-1s without a raw value-gap filter. For
each partner, it shortlists up to 250 regular and 25 long-shot 2-for-2s by
additive individual legal-lineup gains. Both shapes require positive four-week
Courtside gain for us and non-negative ESPN gain for the partner. Within each
lane, packages that add starts at a measured partner need lead, followed by
non-negative partner perceived gain and our Courtside gain. The cap is five
headline rows and three long shots, with one row per return package per partner.
The saved `consolidation.filtered` counts each filter's removals by partner and
shape. The headline cap and duplicate removals appear in `display_removed`.

A target is flagged as a brand star if his ESPN projected points per game rank
among the top 24 rostered players or his ESPN ownership is at least 99.8%.
Brand-star packages appear as long shots unless every flagged target has a
concrete sell reason. Reasons are OUT status for an exact price, a bottom-three
partner, or a borrowed role with a teammate due back within 14 days in the
fresh saved role evidence.

Owner, 2026-11-21: "Why do we send our dirt (free agent pickups) for their draft
picks". Partners read a pickup as a player they could have added themselves, and
no trade has completed here. Each package lists what we send with how we got him
(ESPN's acquisition type and date, with round and pick for a player the team drafted)
beside the best ACTIVE free agent in the market view (market-heat-v3: ESPN blended toward
his last five settled games), marked wire-level when that free agent is at least as high
on the same view. ESPN alone misled here on the first day: Andrew Wiggins topped the pool
at 32 while scoring about 20 off the bench. The bounded-stream counterfactual keeps its
preregistered ESPN choice. A
"Draft capital" sets the rounds we send against the rounds we get, because managers
here also rate players by where they went in the draft (owner, same day). A
separate lane, "With a drafted piece", keeps up to five packages in the same order
whose outgoing side includes at least one drafted or traded-for player, under the
same filters and our-odds check. Managers also trade on sell high and buy low
(owner, same day): each piece carries its saved sell-high-v1 / buy-low-v1 tags
(newest `tag_runs` row within 36 hours of the capture), a "Market read" line gives
the partner's four-week gain on recent form (market-heat-v3 perceived points), and
"They win on recent form" keeps up to five packages where that gain is not
negative. The headline lane, its freeze and the protocol
are unchanged. Unproven context, not an acceptance price.

Playoff and title odds use a matching same-day pregame season-v2.1 replay with
the same league roster membership. Consolidation applies each week's change in
expected legal points to common score draws and reruns seeding and the playoff
bracket. Banked results and draw dispersion are fixed, so the odds measure
sensitivity to the lineup changes. Missing matching evidence leaves the odds
blank. The existing trade confirmations and headline season forecast keep
their original bases.

The existing trade capture retains the first paper comparison each ISO week
through the 2027 trade deadline in `consolidation_freezes`. The freeze includes
the headline and 1-for-1 control, or an empty arm, with the legal rosters,
schedule and pool evidence needed for the March 28 prospective read.
[Protocol](../research/consolidation/protocol-v1.json)

## Recovery pricing (trade-return-v1)

Find a trade → Injury and away returns shows the expected fantasy points each
absent player contributes in legal starts on his current roster. Custom trade and
`courtside whatif --partner ... --give ... --get ...` accept projected OUT and IR
players in the recovery lens and show both teams' roster deltas. The workbench
shows its standard comparison alongside it for eligible packages. Recovery pricing
is unproven and display only.

The paired scenarios use the saved NBA schedule and the workbench's private played-game
means. Each injury draw picks one return game conditional on elapsed team games missed.
The production ramp applies over the first five played games, with a 97% play rate after
the return game. An ESPN date and a supported historical curve receive equal weight.
That blend has yet to be tested against dated forecasts. Standing IR holds delay
activation. Trade requests and other nonmedical absences use the saved limbo-v1.1
curves and assume the player's current NBA schedule.

Incoming eligible OUT players can use a vacant IR slot. At activation the engine checks
both active roster capacity and position caps. It names a cut when needed and chooses
among eligible cuts by the remaining points in legal starts. Cut percentages are shares
of all 64 paired draws. The four weekly columns start tomorrow and use seven calendar
days each. March totals include those weeks. The lens assumes fixed rosters after the
shown cuts, with no future adds or trades. Player rows are credited production. Package
rows are roster deltas after displacement and cuts.

The first historical holdout look used reused 2024–26 box scores and official injury
reports. Weekly FPTS mean absolute error was 40.40 versus 60.55 for the undated branch
of `availability()`, a gap of −20.14 [−23.33, −16.74] over 904 spells and 293 players.
Historical ESPN dates were unavailable. The existing trade capture freezes both
predictions for the first comparable observation per absence. The February 28, 2027
judge reads same-team complete windows and reports dated and undated cohorts separately.
The grader is `~/repos/courtside/.venv/bin/python -I scripts/trade_return_study.py --grade`.
[Protocol](../research/trade-return/protocol-v1.json)
[Results](../research/trade-return/results-v1.json)

## Absence-shape experiment, 2026-11-12

The four fixed games-missed-v3 candidates failed the promotion gate. The trade
price comparison, season-risk API, whatif lines and daily freezes retain games-missed-v2.1.
The [28-season study](games-missed.md#absence-shape-experiment-2026-11-12)
finds optimistic poor-history prices and follow-up risk after long absences,
but establishes no replacement pricing rule or clinical re-injury probability.

## Trade watch (`trade-watch-v1`, owner 2026-11-13)

Owner: "how do we get mobley though? ... can we add that to our thing to remember and keep an eye on as a
monitor". One exact package, held until the player we want is back on normal minutes:

- `courtside trades --watch --partner NAME --give NAME --get NAME` adds a watch, `--watches` lists them and
  `--unwatch ID` removes one. No capture runs; names resolve against the latest saved league rosters.
- Every out-starter run (5 minutes) re-reads saved data only: the latest season-replay rosters (membership and
  ESPN injury status, captured about every six hours) and breakout box lines (minutes). No ESPN reads.
- Status, first match wins: `gone` (get player off the partner's roster, or give player off ours);
  `waiting: injured` (get player OUT/DTD, fewer than 2 games since his absence, or our give player OUT);
  `waiting: minutes` (mean minutes since the absence under 90% of his mean before it); otherwise `ready`.
- The absence is the later of his last DNP box line and the last saved roster that listed him injured;
  "before" is every game he played earlier, his season to date rather than a recent window.
- On `ready` or `gone` (and when the workbench snapshot changes while ready) the trade whatif reruns on saved
  data and its package comparison is kept for display. One ntfy push per status change: names and status only.
- Plan shows each watch: status chip, games back, a minutes-ratio bar against the 90% line and the whatif
  comparison when ready. App rule, unproven thresholds. It authorizes nothing; there is no trade execution path,
  and no forecast, lineup, autopilot, trade gate or publish path reads it.
