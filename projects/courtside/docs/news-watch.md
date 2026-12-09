# News watch v1

`backend/courtside/news_watch.py`, version `news-watch-v1`. Owner, 2026-11-13: "you have to find things
like this proactively ... we have to know if he's truly indefinite and what that means and to leverage LLM
like opus or whatever for web searches to find relevant articles". The trigger was Dejounte Murray: ESPN's
feed said OUT, ankle, back Nov 20, while he had demanded a trade and was away from the team indefinitely.

**Unproven and display only.** No forecast, lineup, gate, autopilot or publish path reads a classification.
The only way news changes a price is the owner's no-timeline override (below), which the watch may suggest
but never sets.

## Who and when

- Players: our roster (Radar's saved `roster_review`) plus the get player of every
  [trade watch](trades.md#trade-watch-trade-watch-v1-owner-2026-11-13). Each carries the ESPN entry we
  hold: the fantasy status and the newest saved injury-feed report (status, type, return date, report date).
- Schedule: rides the pundit-watch job (`courtside pundits poll`, every 30 minutes, 07:00–23:00 Pacific).
  A sweep runs when the last one is 3 hours old; between sweeps, a classified player whose saved ESPN entry
  or official-report status (absence-v1's newest run) changed gets a targeted call, and so does a player
  absence-v1 or limbo-events just pushed.
- Manual: `courtside news --run [--player NAME ...]` runs now, any hour, ignoring the skips below;
  `courtside news` reads.

## Skipping redundant work

Owner, 2026-11-14: "raise the cost of the sweep and just avoid redundant work". One plan per job run; each
player is searched at most once in it, and targeted and swept players share the same batches. Skips, in order:

| Reason | Rule |
| --- | --- |
| `targeted_recent` | A targeted call classified him within the last hour (even if ESPN moved again; the next run catches it). |
| `fresh` | His newest classification is under 3 hours old and neither his ESPN entry nor his official-report status changed since. |
| `healthy_twice_daily` | Routine healthy: newest class healthy, no ESPN entry, no absence record or limbo event in 7 days, not a trade-watch target. Searched once from 07:00 and once from 15:00 Pacific. |

Everyone else (non-healthy class, an ESPN entry, an absence or limbo flag, a trade-watch target, never
classified) is searched every sweep. The sweep's `news_calls` row (`kind='sweep'`, `status='planned'`)
lists who was searched and the skipped ids by reason; `courtside news` prints the last sweep's counts
(`skipped: fresh 3, healthy (twice daily) 8`). Changed and ESPN-hurt players are batched first.

## Calls and caps

Terra for routine, Opus for alert tier. Owner, 2026-11-14: "Do not let the news sweep get [blocked]. Use an
OpenAI model instead to sweep if you want to be cheaper like Terra". Routine provider `COURTSIDE_NEWS_PROVIDER`,
default `codex`; `claude` is the rollback. Alert-tier players (below) start on Claude Opus.
Owner, 2026-11-16: failed or capped Opus searches retry once on Sol.

- **Codex (default):** `codex exec -m gpt-6.1-terra` (`NEWS_CODEX_MODEL`), `-c tools.web_search=true`,
  `-s read-only`, `--ephemeral`, `--ignore-user-config` (no MCP servers or plugins; auth still comes from
  `~/.codex`, which the CLI reads, never Courtside), `--ignore-rules`, apps, browser and computer use
  disabled, `-C` an empty temporary directory under `COURTSIDE_DATA_DIR/news/codex`, and
  `--output-schema` the strict JSON shape below. Up to 16 players per call (a whole sweep is one call).
  It runs on the owner's ChatGPT subscription: no dollar cost, so the cap is **150 calls per Pacific day**
  (`NEWS_CODEX_DAILY_CALLS`; normal use is about 45: six sweeps of one or two calls plus a targeted call
  per job run) and a **600 s timeout** per call. The cap is a runaway guard: past it no Codex call starts
  that day and nothing falls back.
- **Claude (alert tier, and the fallback):** alert-tier players, batched first in each run, and routine
  players retried once when their Codex call fails (non-zero exit, e.g. not logged in; timeout; no final
  message; malformed output), run on headless `claude -p` Opus (`NEWS_MODEL`),
  `--tools WebSearch` only, an empty private run directory, `--safe-mode`, `--strict-mcp-config`, no settings,
  `--max-turns 16` and `--json-schema`, in batches of 6. Caps: **$0.75 per call, $12.00 per Pacific day**
  (`NEWS_CALL_BUDGET_USD`, `NEWS_DAILY_BUDGET_USD`; raised from $6.00 on 2026-11-14), reserved before the
  call and settled after, as the judge does; a call past the day's remainder gets only the remainder.
- **Sol fallback:** `gpt-6.1-sol` (`NEWS_SOL_MODEL`) uses the same isolated Codex command and strict schema.
  A failed Opus call (exit, timeout, malformed output) or exhausted Claude dollar allowance retries that
  batch once on Sol. Routine searches follow Terra → Opus → Sol; alert searches follow Opus → Sol.
  Terra and Sol share the existing 150-call daily cap, and a failed Sol call stops. Call reservations and
  results record the actual model. A failed or capped Opus attempt is not repeated for confirmation in
  the same run; a later scheduled run can try Opus again.

## Alert tier and sticky alerts

Owner, 2026-11-14. At 22:18 Terra classified Dejounte Murray "out ≤7d, back 11-20 (reported), no ESPN conflict",
repeating ESPN's ankle date; Opus had found Shams's report at 20:08 (he asked for a trade and won't play until
traded: away from team, conflicts with ESPN). The owner: accuracy first, cap raised to $12/day, no redundant work.

A player is **alert tier** when any of these holds (`news_watch.tier`, reasons shown by `courtside news`):

| Reason | Rule |
| --- | --- |
| `alert` | A standing alert: his newest alert classification (out_extended, indefinite, away_from_team, suspended, season_ending, or `conflicts_espn` true) from any provider, not since downgraded by Opus. |
| `non_injury` | absence-v1's newest run gives him a non-injury absence. |
| `limbo` | A limbo-events-v1 event in the last 7 days. |
| `ir` | He sits in our IR slot (Radar's saved roster). |

Alert-tier players are searched by Claude Opus (WebSearch, the Claude caps above), in one batch per run
(more than 6 split); Terra keeps everyone else. The skip rules and freshness are the same for both tiers. A
capped Claude day hands alert-tier players to Sol, subject to the shared Codex call cap.

**Sticky alerts.** A player can't leave a standing alert on a non-Opus answer: a Codex (or any non-Opus) answer
with a non-alert class is not recorded as his class. It goes to `news_discarded` (append-only, with
`reason: non_opus_downgrade`, the alert it would have replaced and the full answer) and an Opus confirmation
call (`kind='confirm'`) runs for him in the same job run unless Opus already attempted him in it. Only an Opus
answer can downgrade, and only when one of its sources is published after the alert's newest dated source (or
on or after the alert's Pacific day when none is dated); otherwise it is discarded as `no_newer_source`.
`courtside news` lists the last 3 days of discards. An Opus answer after a discarded or legacy non-Opus
downgrade that repeats the alert does not push again.

Expected Opus spend (2026-11-14, tier = Murray only): about six sweeps plus one or two targeted calls a day of
one player each, measured at $0.08–0.09 for a one-player Opus call, so about **$0.60–0.90 a day**, well under
the $12.00 cap; each additional alert-tier player adds a few cents per call, not a call.

Every call row records `provider`, `model`, seconds and (Codex) token usage; every classification records
its provider and model. Codex stderr is never stored. Model calls start only from the CLI, and only
`news_watch.py`, `pundit_watch.py` and `scripts/nightly_report.py` name a model binary
(`tests/test_boundaries.py`).

Strict JSON per player, or the whole call is rejected (`invalid_output`, nothing frozen):

| Field | Values |
| --- | --- |
| `status_class` | healthy, day_to_day, out_short (≤7 days), out_extended (>7 days), indefinite, away_from_team (trade request, personal, holdout), suspended, season_ending |
| `expected_return` | YYYY-MM-DD or null; `return_basis` official, reported or none (none exactly when null) |
| `conflicts_espn` | true when reporting contradicts the ESPN entry we passed |
| `summary` | one paraphrased sentence, at most 40 words |
| `sources` | up to 5 `{url, outlet, published}`; required for every class except healthy |
| `confidence` | 0–1 that the class is right |

Calls, classifications, scores and pushes are append-only SQLite tables (`news_*`) under
`COURTSIDE_DATA_DIR`; the raw model output of a rejected call stays in its call row. `publish.py` loads none
of it (publish-privacy list).

## Push

One ntfy push (the out-starter path) when a player's newest classification enters the alert state (an
alert class: out_extended, indefinite, away_from_team, suspended, season_ending; or `conflicts_espn` true)
from outside it. Moving between alert states (away_from_team to indefinite, a conflict flipping while away)
does not push: that is Opus rewording one story. A player pushed in the last 7 days is not pushed again when
he re-enters (a one-sweep day-to-day read, then away again); the skip is logged as `repeat`. Turning
season_ending always pushes. Owner, 2026-11-26: Murray's trade request had pushed five times in three days.
It carries the name, the class and one short reason (ESPN's entry when it conflicts, else the paraphrase),
never values. A failed send retries while it is still the newest.

## Display

Eye test's `players[id].news` carries the newest classification from the last 3 days. Home's Risks and
the player sheet show it as one tag, `news: away from team`, with its outlets as links; the paraphrase,
confidence and return basis sit in the tag's title. An alert class or a conflict puts the player in Risks
even when ESPN lists him healthy (a conflict ranks first).

## Owner no-timeline override

`courtside policy --no-timeline PLAYER --until YYYY-MM-DD` (and `--clear-no-timeline PLAYER`). An owner rule
in the policy store, not autopilot's config, so readiness-v2 does not reset (`config_fingerprint` hashes
the config only; `autopilot_live.py` is unchanged). While set, `roster_policy.no_timeline_cards` marks his
planner cards:

- `market.scheduled_day` prices none of his games before `until`, whatever ESPN's status. His injury
  report's return date moves to `until` when ESPN's is earlier (ESPN's stays as `espn_return_date`), so the
  shared return plan and a free-lane IR placeholder both run to `until`.
- Applied in `autopilot.keep_cards` (paid planner, `planner_basis` for Radar's week plan and pickup rows,
  hold costs) and in whatif's planning context, which prints `unknown: NAME return (owner no-timeline ...)`.
  March days before `until` are neutral (unknown) in keep cost's March term.
- The free lane's return step reactivates only an ACTIVE player (`free_moves.return_decision`), so it never
  reactivates or drops for him while ESPN lists him OUT.
- Not changed: `forecast_model.availability()`, matchup and season forecasts, the lineup job, publish and
  trade gates. Trade whatif and the lane's fresh IR re-check read ESPN's date as before.

`courtside news` and the Plan tab list suggestions: our players the news calls an alert class with no
return date or one later than ESPN's, with the exact command (`until` is the reported return, else 14 days
out). The owner runs it or not.

## Limbo events

`backend/courtside/limbo_events.py`, version `limbo-events-v1`. Owner, 2026-11-14, with Murray in our IR
slot, ESPN OUT (ankle) and the no-timeline override set to 2026-11-27. The event plumbing a limbo player's
hold-or-drop question sits on; the hold-vs-drop model itself (`limbo.py`) is separate and reads nothing here
yet. **Display and push only; it authorizes nothing and never changes the owner's policy.**

| Event | Trigger | Push (once, out-starter path) |
| --- | --- | --- |
| `team_change` | One of our players or a trade watch's get player shows a new NBA team in a structured source: Radar's roster card, the saved league rosters, the injury feed or the newest official report (team name mapped to ESPN's id). Each source keeps its own append-only baseline (`limbo_teams`); the first sighting is a baseline, and two sources reporting the same move share one event (`team:ID:FROM:TO`). | `Dejounte Murray traded to PHX (was NOP).` plus, when an override is set, the `courtside policy --clear-no-timeline` command to consider. The player joins news-watch's targeted call in the same job run. |
| `trade_hint` | news-watch's newest summary says "traded to", "dealt to" or "acquired by" (not "to be traded" or "is traded"). The early hint before ESPN moves him. | None: shown only. |
| `ir_ineligible` | A player in our IR slot whom ESPN's fantasy status no longer lists OUT (free-moves' IR rule; DAY_TO_DAY never sits in IR), on a capture under 30 minutes old. One event per spell: OUT again, then cleared again, is a second event. | `NAME no longer IR-eligible (ESPN active), needs a roster decision.` When out-starter's IR-return push fires in the same run it carries this wording instead, so there is one message, not two. Eastern quiet hours (before 8 AM) defer it. |
| `override_expiry` | The day before a no-timeline override's `until` (Pacific), while news-watch's newest class is indefinite or away from team. | `NAME override ends tomorrow, still away.` A missed day lapses rather than pushing a stale "tomorrow". |

Team changes and override reminders ride the pundit-watch job after absence-v1 (07:00–23:00 Pacific, every
30 minutes); the IR event rides `courtside out-starter` (every 5 minutes). Events and push attempts are
append-only (`limbo_events`, `limbo_pushes`); a failed send retries for 7 days, then lapses. `publish.py`
loads none of it (publish-privacy list).

Display: eye test's `players[id].limbo` carries the last 7 days of events. Home's Risks and the player sheet
show one tag beside the news and absence tags (`IR: not eligible`, `traded: NOP → PHX`, `override ends 11/27`,
`trade reported`), the strongest leading and the rest in its title; any event puts the player in Risks, IR
eligibility first. Plan's "Override check" lists an override ending tomorrow and a team change under an
override, with the clear command. The owner runs it or not.

## Scoring

The first classification per player per Pacific day is frozen and graded after 14 days on saved box lines
(`breakout_games`): did he play within 7 and within 14 days, and did his first game back land within
±2 days of `expected_return`, paired against ESPN's return date from the same frozen entry. `courtside news`
shows the scorecard per class. It is evidence for the owner; nothing promotes from it.

## Learning loop

Owner, 2026-11-22: "yes to all three" ([strategy](strategy.md#graduation) step 4, `signal_gate.py`,
`news_signals.py`). The model also returns `minutes_limit`: a stated minutes restriction for his next games, else
null (never inferred from a return alone; answers to the older schema without it are still accepted). Two signals:

- `news-limit`: rows are minutes-trend pregame freezes of a player whose classification under 3 days old names a
  limit below the prediction, |actual − minutes_pred| against |actual − limit|. Gate 30 rows on 10 players over
  5 days; tripwire 15 rows over 21 days. While promoted it caps autopilot's predicted minutes.
- `news-returns`: rows are settled scores of a player who came back, days off (capped at 21) from ESPN's frozen
  return date minus days off from ours. Gate 25 rows on 15 players over 5 days; tripwire 12 rows over 30 days. While
  promoted the week planner uses our date in place of ESPN's for a player ESPN lists, from a classification under
  36 hours old classed out_short or out_extended with a dated basis.

Both count only from 2026-11-23 08:00 UTC. Sanity lines show a stated limit beside the news class.
