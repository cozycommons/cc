# Roster autopilot (autopilot-v1)

## Authorization

The owner, 2026-11-03, verbatim: "We need to automate the system and only build
ins are guards by finding hold candidates and making sure that we keep it
updated otherwise I don't want to be in the loop go."

Scope: this replaces the per-swap explicit yes **only** for `courtside autopilot`
in `live` mode, only for one-for-one free-agent swaps, and only under the guards
below. Free-moves-v1 has its own November 9 authorization and default-on switch
(see [Free-move authorization](#free-move-authorization)). The manual `courtside swap` path is unchanged. API routes, read workers,
scripts and publish still cannot import `espn.roster_swap`; the executor
`courtside/autopilot_live.py` is its only importer besides the CLI. Waivers and
trades keep no execution path. The build ships in `shadow`; going live is a later
explicit config flip by the owner.

## Modes, kill switch and owner commands

```sh
courtside autopilot                  # one scheduled run in the configured mode
courtside autopilot --status         # mode, halt, hold list, latest diff, today, unresolved swaps
courtside autopilot --readiness      # read-only go-live checks; exits 1 until ready
courtside autopilot --mode live      # the shadow→live flip (also: off, shadow)
courtside autopilot --halt --reason 'checking'   # writes the kill switch and journals a halt
courtside autopilot --resume         # owner clear: removes the kill switch, acknowledges swap events
courtside autopilot --pin-hold ID | --pin-droppable ID | --unpin ID
courtside autopilot --rotating-spots N   # rotating-spots-v1.3 (default 3); 0 restores the plain bar
courtside autopilot --deny ID --reason 'role is fake' [--until YYYY-MM-DD] | --undeny ID
```

**Denylist** (the owner, 2026-11-06). `--deny` adds an owner entry (id, reason, optional
inclusive Pacific `until`) to the local preference `autopilot_deny`, journaled as `deny`;
it never contacts ESPN and sits outside autopilot's config, so it does not reset readiness.
Autopilot's planner inputs, Radar's add-path-v1.2 and schedule-swap-v2.2 skip denied
adds. An entry lapses the Pacific day after `until`. `/api/radar` (`denylist`) and
`/api/watchdog` (`autopilot.denylist`) list the active entries as id, name, reason,
until and `source: owner`; Moves names them in one "Never add" line.

`autopilot.mode` defaults to `shadow`. `off` journals the run and makes no reads.
`shadow` runs the full decision path, including `swap`'s read-only preview
revalidation, and journals what it would do, with no write. A preview refusal is
journaled and notified as a halt live would raise; shadow itself does not halt.
`live` may submit. The kill switch is the file `$COURTSIDE_DATA_DIR/autopilot.kill`
(`~/.local/share/courtside/autopilot.kill`); while it exists a run makes no ESPN
reads at all. Create it with `--halt` or `touch`. An invalid config fails closed.

## Hold list (hold-list-v1), the guard

Recomputed every run from that run's fresh ESPN reads, before any decision.

- Value per game = ESPN season projection average (`forecast_model.SOURCE`, the
  live projection source) × the live fitted shrink × the shared ACTIVE play rate.
  The projection first takes the free-agent bias correction (free agents and our
  pickups from the last 28 days),
  then the minutes-trend factor (below), then the pundit adjustment (below); the
  shrink applies to the result.
- Replacement = mean value of the best `replacement_count` currently available
  ACTIVE free agents in the fresh top-100 pool, using the planner's own add
  eligibility (FREEAGENT, unowned, ACTIVE, positive projection, not drop-tier).
  Free-agent projections are first reduced by the realized FA bias below.
  Today's roster lock does not shrink this pool: after a FIRSTGAME lock every free
  agent is locked, and the bar values the rest of the season (2026-11-14, every run
  after the first tip ended `no_hold_list`). Execution still checks the lock.
- Bar = replacement × (1 + `hold_margin`). A rostered ACTIVE player at or above
  the bar is held.
- Injured players (any status other than ACTIVE) are valued at their return
  value: the same per-game value, with no return date assumed. If it clears the
  bar they are held and stay in IR, not on the drop list. Season-v1's assumed
  return after the matchup is not copied. The v1 planner never drops a non-ACTIVE
  player either way.
- Also held: owner policy `protected_players`, owner force-hold pins, players with
  no projection (unknown is held), and the existing draft-patience rule.
- Pundit holds: a current add, hold or buy take from a listed creator holds a
  rostered player below the bar until its `hold_until`, with the reason
  `pundit: <creator> <stance> <date>`. Pundit evidence only adds protection: every
  player held without pundit evidence stays held, whatever the adjustments do to
  his value or to the replacement level (`bar_without_pundit` records that bar).
- Shop holds ([below](#shop-before-drop)): a below-bar player with a big last
  game and bullish pundit evidence is held for the run, reason `shop: …`.
- A force-droppable pin overrides the computed hold, pundit holds, shop holds and draft
  patience, not policy protection (`courtside swap` refuses protected drops regardless).
- Rotating spots ([below](#rotating-spots)): the `rotating_spots` lowest-valued eligible
  players lose the bar hold, and only the bar hold.
- Each computation appends to `autopilot_hold_lists` (SQLite triggers block
  updates and deletes) with per-player value and reason and a diff of who entered
  or left. Fewer than `replacement_count` valued free agents, an invalid shrink,
  an empty roster or a failed read means no hold list and no action. A list not
  computed and saved by the current run is stale; the run does nothing.

Holds enter the planner as protections, are checked again by the guards, and are
passed to `swap` as protected players, so a held drop is refused three times.

## Rotating spots

rotating-spots-v1, owner-approved by the owner on 2026-11-06 ("yes, 2 rotating spots"),
now rotating-spots-v1.2 (the owner, 2026-11-06, "continue fixing": pass spots down).
A spot passes down only within the `rotating_spots + 3` lowest-valued rostered players; past
that it stays empty. v1.1 had no floor.
This deliberately loosens "never drop a hold", within a fixed bound.

rotating-spots-v1.3 (the owner, 2026-11-09): a spot also never passes to a player more than 3/game
above the hold bar (`ROTATING_BAR_SLACK`). Near-replacement players (20-22/g that day) still rotate; core starters (27+) never
do, and the slot stays empty until a cheap player is free.

Why: once free-agent projections carry the realized FA bias and minutes-trend-v1.1,
the replacement level drops to the point where all 14 rostered players clear the bar
(19.04 on 2026-11-06). The hold list then protects the whole roster. Autopilot,
add-path and the pickup ranking had nothing left to drop, and streaming for games
played stopped. Quentin Grimes plays only Sunday this weekend. Mikel Brown Jr. plays
Saturday and Sunday. That swap is worth about +10 on corrected values, but it could
not be planned.

Rule: each run, the `rotating_spots` (default 3, `--rotating-spots N`, 0 to 13, 0 is
the old guard) rostered players with the lowest corrected per-game value (`ros_value`,
the same number the bar uses) are rotating. Ties go to the lower player id. Spot 1 is
the lowest.

- Never rotating: owner policy protection, guarded holds (`courtside policy
  --guard-hold`), either owner pin, players acquired today (Pacific, the
  same-day cooldown's sources), IR, any non-ACTIVE player, unvalued players, cards
  already marked protected, and (v1.1) anyone a pundit, shop or draft-patience hold
  keeps this run. A skipped player passes his spot to the next-lowest eligible player,
  so up to N players are genuinely droppable.
- A rotating player who clears the bar loses only the bar hold. His reason reads
  `Rotating spot k of N: value X clears bar Y; droppable for streaming.` A rotating
  player below the bar was droppable already.
- Pundit, shop and draft-patience holds keep their full protection, with their own
  reason; v1.1 only stops them from using up a spot. The without-pundit pass skips the
  same pundit- and shop-held players and picks its rotating set on unadjusted values,
  so a player who rotates only because of a pundit downgrade keeps his hold.
- Every other guard is unchanged: `min_gain` that survives the 80% pool,
  `without_pundit`, `fa_bias`, `fraud_watch`, the reserve, the daily cap and the
  final gate. A rotating drop is priced the way every drop is: marginal credited
  starts and points to the matchup end, so streaming means games played.
- The hold-list row records `rotating` (version, spots, players in spot order, the
  droppable subset), and each player row records his `rotating` spot. The run journal
  lists the rotating players. The step's drop and the `drop_not_held` detail name the
  spot. The push is unchanged: guard and step names only.
- Radar's add-path-v1.2 and schedule-swap-v2.2 get the same rotation through
  `planner_basis`, with ESPN's acquisition times passed in for the cooldown. Moves
  tags rotating players "Rotating" in Who's out there. A plan card that drops one
  shows "Rotating spot k", and Do it labels the drop with its spot.

`rotating_spots` is in autopilot's config, so changing it resets readiness.

## Executor

Each run: fresh league and pool reads through the read gateway (`fresh_reads`,
no cache), Radar's as-of public injury feed (300 s gateway cache; a failure keeps
the default availability rule), pundit evidence, the hold list, halt reconciliation, then
add-path-v1 on Radar's card, return-date and acquisition-rule inputs. A parity
test runs one fixture through `radar.collect` and the executor's mirror and
requires identical planner inputs, because `radar.py` is byte-protected and
cannot share the builder. Only a step effective today can act. All guards are
evaluated and journaled; any failure means no action.

| Guard | Default | Why |
| --- | --- | --- |
| `drop_not_held` | hold list | The owner's only standing guard. |
| `same_day_cooldown` | Pacific date | Never drop a player acquired today, by autopilot or a manual add (ESPN acquisition time or any local journal), so a manual add is not undone the same day. Same-day acquisitions are also planner protections. |
| `one_for_one` | add and drop | The only transaction shape verified live; add-only/drop-only refused. |
| `add_free_agent` | ACTIVE FREEAGENT | No waivers; `swap` revalidates from a fresh read. |
| `acquisitions` | remaining ≥ 1 + reserve | Verified counter and add-path-v1's reserve rule; rechecked on the fresh pre-POST counter. |
| `fa_bias` | ≥ 30 games, ≥ 3 dates | Realized free-agent bias must be measurable; thin history fails closed in live. |
| `min_gain` | 5 expected credited pts | min(today's step held to matchup end, plan gain) vs no move. 15 was add-path-v1's only existing spending threshold (reserve release). Owner 2026-11-17 (`--min-gain 5`, after [autopilot-knobs-v2](experiments.md)): in the league sim +15 left streams on the table. |
| `without_pundit` | — | With every pundit adjustment zeroed on both sides (roster and add), the chosen step must still clear `min_gain` and its 80% pool value must stay > 0. Pundit evidence may block a swap or change which qualifying swap is chosen; it never authorizes one. |
| `fraud_watch` | fragility < 0.6 | [fraud-watch-v1](fraud-watch.md#autopilot): a fragile free agent is never added; below the block his value is discounted by 1 − 0.5 × fragility. Protection only; unavailable evidence never blocks. |
| `pool_x08` | > 0 | Planner's 80%-pool sensitivity and the step's own 80% value must stay positive; skipped or truncated means no action. |
| `lock_open` | open | Planner lock evidence; `swap` re-checks a fresh lock at submission. |
| `run_cap` | 1 per run | Structural; one transaction at most. |
| `daily_cap` | 2 per Pacific day | Adds are one shared matchup budget; the cap bounds a bad input to that many swaps a day, still one per run. Live intents count even if the outcome is unknown. Owner 2026-11-17 (`--daily-cap 2`, autopilot-knobs-v2). |
| `not_readded` | — | Never re-add a player autopilot dropped this matchup (also removed from the pool). |
| `not_recent_drop` | 14 days, hold bar | A player our team dropped in the last 14 days, by any route (manual swap, autopilot, plan step, claim), comes back only when his corrected value reaches the hold bar (the hold list would keep him); below it, or with no value or bar, he leaves the pool, Radar's plan and pickup rows (`readd_skipped`) and next week's plan. Owner 2026-11-21: our six re-adds netted +18.5 an add vs +36.6 for clean adds (mistakes-v1), then "I am okay re-adding a player if they're actually good. But I didn't like adding bums." The owner's named `whatif` always prices one. |
| `not_retried` | — | No second submission for an add already attempted this matchup. |
| `hold_list_fresh` | this run | Fail closed on a stale list. |

`replacement_count` 3: the mean of three sits below the single best free agent,
so more players are held, and one mis-projected free agent cannot raise the bar
alone. `hold_margin` 0.05: about one point per game at a typical replacement
level. A larger margin would expose more of the roster; 5% only lets players
within projection noise of free-agent level be streamed. add-path-v1 does not
price an incumbent's long-term cost, so the hold list errs toward holding.
Thresholds live in the `autopilot` preference; they are app rules, not fitted.

**Realized free-agent bias (fa-bias-v1).** Free-agent projections have run high.
Each run pairs every ACTIVE free agent in the saved pregame `free_agent_snapshots`
with that scoring date's settled `breakout_games` box score. The latest pregame
capture wins per game; post-tip captures and DNPs never count, since
availability is modelled separately. Over the trailing 28 days, the bias is mean
projection minus realized league-scored points, floored at 0. It is subtracted
from every free-agent projection (replacement level, planning, step scoring)
before the shared shrink, which then applies as usual. The 80% sensitivity guard
still applies on top. The correction deliberately stacks with the shared shrink
and the 80% sensitivity, so FA inputs end below realized. That is conservative
by design, and it was kept after the cross-check review. History is thin
below 30 paired games or 3 dates (the same floor as `injury_feed.MIN_SETTLED`).
Thin history fails closed in live (`fa_bias` guard). Shadow proceeds on
uncorrected inputs, records the gap and says live would refuse. This is an
autopilot-only correction, not a shared forecast assumption.

Our own pickups keep it (owner 2026-11-09): a player we added from free agency or waivers
(ESPN `ADD`) within the bias's 28-day window is corrected like a free agent. Adding a player
does not fix his projection; without this Zach Edey read 20.0/g on the wire and 23.5/g an hour
after we added him, and outranked a free agent who was better on one scale. Drafted and
traded-for players are unchanged (`recent_pickups`, `correct_pickups`).

<a id="fa-realized"></a>**Realized per-game shrink (fa-realized-v1, owner early promotion 2026-11-17: "Ok so let's
promote early sure").** After the bias, each free agent's (and recent pickup's) corrected value E is shrunk
toward his realized league FPTS per played game this season: `(sum + 10 × E) / (n + 10)`, n = settled played
games known at the run (DNPs excluded; availability is modelled separately). It is the in-season rule every
league-sim autopilot study assumed. Why: ESPN's season projection barely moves, and picking the maximum of it
selects overrated players (Scoot Henderson read 18.3/g while averaging 8.5/g over 13 games). In
[autopilot-fa-realized-v1](experiments.md) E's top three ran 9.1 FPTS per played game above realized and S10's
0.7; S10's top-3 picks gained +4.6 per team game but missed the Holm bar (p .032), and its top-1 pick was worse
(−2.7), so this is an owner promotion on evidence that did not pass. Drafted and traded-for players keep E.
`courtside autopilot --fa-realized off` restores E exactly. Runs journal `fa_realized` (version, status, k,
scope).

<a id="observed"></a>**What we see (observed-v1, owner early promotion 2026-11-21: "I don't have time for them to grow into
their ESPN average we should just see what we see", then "Are we all set and encoding this in the code!").** A player
with at least 3 settled played games in the last 15 days is valued halfway between his last 5 and his season FPTS per
played game, with no ESPN, FA-bias or minutes term: `((last-5 mean + season mean) / 2) / shrink` in projection units.
Free agents and our own players alike (the realized scopes above), so hot free agents are never compared with
ESPN-anchored holds. Fewer games keep fa-/roster-realized-v1. Halfway is role-growth-v1's result (growers kept about
half their hot stretch over two weeks); box-form v2 found last-5 form picks better streams (+2.2 per team game per
pick) but forecasts no better, so this is an owner promotion, not a passed test. form-rank-v1 (judge 2026-12-18) keeps
grading the same question blind. Fraud watch's discount and block still apply. Cards carry `value_basis`,
`observed_ppg`, `observed_games`. `courtside autopilot --observed off` restores the prior values exactly.

<a id="observed-cold"></a>**Cold slumps (observed-v1.1, owner 2026-11-26: "Ok go fix forward" after
[cold-slump-v1](experiments.md) passed).** Halfway read cold players 3.6 FPTS/played game low (dev 2020-25), while
a quarter-persistence value was +0.64 [0.50, 0.79] better on 14-day MAE, 2026 +0.46. In that study's domain (10+ played
games, 5+ before the recent games, their mean 20+, recent mean at most 80% of it) the value is
`earlier - 0.25 x (earlier - recent)` per played game; hot and other players keep observed-v1. Cards carry
`value_basis: observed-v1.1`; whatif's value chain says `observed cold`. Early-season cases (10-19 games) were a
wash against halfway (+0.30 [-0.03, 0.63]; season alone did better, not preregistered). `--observed v1` restores
halfway everywhere exactly; `--observed off` restores fa-/roster-realized-v1.

<a id="stream-worth"></a>**Stream worth (stream-worth-v1, owner 2026-11-21: "they need to show they're reasonably
healthy and have games that show the stream is worth it").** Two decision guards on unattended paid swaps:
`stream_healthy` (the add played at least 85% of his team's games on schedule dates in the last 15 days before today,
including the latest; no schedule or no team games fails closed) and `stream_starts` (at least 2 credited starts while
held in the plan's path). An exact approved plan step is the owner's yes and skips both. The planner still proposes
such steps (Plan shows them); autopilot refuses them. `courtside autopilot --stream-worth off` is the rollback.

**Playoff push (playoff-push-v1, owner 2026-11-22: "I am eager to get the win or a chance at it even if it requires a
lot of luck").** In a playoff matchup period (ESPN `matchupPeriodCount` regular periods have passed), autopilot decides
with 4 rotating spots and a minimum gain of 0. The 80% pool check still has to stay positive, and the daily cap and
every other guard are unchanged. `autopilot.playoff_cfg` builds it from the saved config; the journal records
`playoff_push`, and the pre-POST gate compares the saved config. Unknown settings keep the regular shape. Evidence:
title-playoff-aggression-v1 (league-sim look 13): title 7.00% → 7.42% (+0.42 ± 0.36 pp over 2020–25, 5 seasons up
and 1 even), 2026 reused +1.67 pp, playoffs and the regular season unchanged. One of four title candidates passed
(about a 1-in-6 chance by luck), and the arm moved spots and gain together. `--playoff-push off` is the rollback.

**stream-worth-v1.1 (owner 2026-11-22: "Follow the data 100% agreed").** The default is `health`: only
`stream_healthy` applies. In league-sim (stream-worth-sim-v1, look 10) the starts rule cost autopilot's shape 314
points a season (all 6 dev seasons, 95% t ±95; 2026 reused −157), −3.1 pp weekly wins and playoffs 34.8% → 28.0%: a
one-game stream late in a matchup fills a start that would sit empty. The health rule alone was unclear (−68 ± 120,
2026 +231) and stays as the owner's rule. `--stream-worth on` restores both guards, `off` neither.

**stream-worth-v1.2 `since` (owner 2026-11-26 after Kevin Porter Jr.: "No reason to have played 85% of games if we
find out that it's going to likely change").** The default since [2026-11-27](decisions/2026-11-27-autopilot-defaults.md); `--stream-worth health` is the exact
rollback. The health rule counts only his team's games since his situation changed. A
game is skipped when that date's first or last saved free-agent snapshot listed him on another NBA team or none
(he has joined since), or OUT/SUSPENSION while his card no longer is (he is back). A DNP while listed healthy or
day-to-day still counts. With every game skipped nothing counts against him and he passes; no NBA team or no
schedule still fails closed. A player missing from both snapshots that date (rostered, outside the saved pool)
counts as in v1.1. Replay: KPJ passes Thursday 2026-11-26 once ESPN lists him on Orlando (7 of 7 games skipped as
before his team); Wednesday ESPN still listed no team, so no rule could count him.

League-sim ([stream-since-v1](../research/league_sim/results-stream-since-v1.md), then
[v2](../research/league_sim/results-stream-since-v2.md)): v1 skipped injury-report Out games and treated anyone
whose missed games were all skipped as a returner, including players no box score had listed yet; it lost
(−224 ± 375 dev, 2026 −568 ± 167, playoffs 34% → 29%). Those players play within 7 days only 8-9% of the time; the
sim learns a club from his next listing, while live sees a club only after ESPN lists him on it. v2 admits a
returner only after his club has listed him: dev +445 ± 302 (6/6 seasons up, 95% t excludes 0, title 6.0% →
12.3%, playoffs 34% → 44%), 2026 reused −82 ± 140 (sign not kept). Dev was looked at before v2 (look 3), so this is
evidence for the owner's switch, not a clean pass. The sim's Out is the official report's (broader than ESPN's).

**Our own players (roster-realized-v1, owner 2026-11-17 "Go" after rostered-realized-v1 passed).** The same
shrink applies to every rostered card, so the hold bar, drops, keep costs and trade our-price (which reads
`planner_basis`) see Lillard at his production, not his name. `courtside autopilot --roster-realized off`
restores projection-only values; recent pickups then keep the free-agent shrink so the scale does not jump
after an add (owner 2026-11-09).

Order and scale (`apply_realized`, `realized_scope`): ESPN → minus fa-bias (free agents, recent pickups) →
× minutes trend → realized shrink → pundit term → fraud discount → × shared shrink. The shrink is taken in the
post-shrink space the tests scored, `(sum + 10 × V × shrink) / (n + 10)`, so realized points are never shrunk
twice. It reaches autopilot runs, the replacement level and hold bar, Radar's add path and pickup rows, whatif
(its value chain shows a `realized (n g)` step) and the guarded-hold warning. form-rank-v1's baseline reads these saved values: its freezes from
2026-11-18 compare heat5 against S10, before that against E, and are reported split at the switch.

Live submission rechecks the kill switch, halt and hold-list freshness, then
calls `swap(..., apply=True)` with player ids and fresh lock evidence and
rereads the roster independently. There is never a retry. `swap` holds a
transaction file lock (`$COURTSIDE_DATA_DIR/transactions.lock`) from
revalidation through the outcome record. Manual `courtside swap --apply` takes
the same lock, so only one submission is ever in flight. A busy lock ends the run
as `busy` with nothing submitted.

**Final pre-POST gate.** Inside `swap`, after its last network read and
immediately before the POST, one local gate compares everything against the
decision and aborts if anything changed:

- the kill switch and halt state, plus any new unresolved swap event (that one halts);
- a reread config that must still be `live` and unchanged, including pins;
- reread policy protections, and the hold-list version;
- reread pundit evidence for the add and the drop (as of the gate's clock): a
  digest of the evidence version and availability and each player's full row
  (take keys, stances, labels, components, adjustment, `hold_until`, `sell_flag`,
  override) must match the decision's, so a superseding take aborts too;
- the fresh roster's members, slots, health, locks and droppability;
- the drop's own eligibility: ACTIVE, not in IR, unlocked, droppable, not acquired today;
- the season, scoring period and matchup;
- the fresh counter against 1 + the planner's reserve (a short counter halts);
- last, a fresh clock read: open lock, at least 2 minutes before first tip, the
  same Pacific date, and neither player's game started.

Other changes end the run as `skip` with nothing submitted; the next run
re-plans. The intent is journaled only after the gate passes, so an aborted
attempt does not use the daily cap. A crash during the POST still leaves it.
Shadow applies the fresh counter, kill and halt checks to its `apply=False`
preview and never posts.

**Halts.** A dangling `submitting` intent, `unknown`, `verify_mismatch` (from
`swap` or the independent reread), a revalidation refusal or any guard
evaluation error halts autopilot. This includes unresolved manual CLI swaps.
Halted means no further transactions. The run still refreshes the hold list. A
halt alerts through the existing watchdog notification and the `autopilot`
watchdog check. It clears only when the owner runs `--resume` or when a later run's
fresh roster read proves every unresolved attempt's intended outcome (add
present, drop gone); the watchdog check then passes. Owner halts and guard errors
never clear automatically.

## Minutes trend

**minutes-trend-v1.1** (owner-promoted 2026-11-05, before minutes-trend-v1's
pre-registered gate; [minutes-trend.md](minutes-trend.md)). ESPN's projected minutes
lag real roles: on November 5 Oso Ighodaro was held at 22.68 against a 22.61 bar on
27.6 projected minutes while playing about 21. Each run multiplies every rostered and
free-agent projection by `predicted minutes / ESPN projected minutes`, where predicted
minutes is minutes-trend-v1's walk-forward ridge blend of last-5 played minutes and
ESPN's (`minutes_trend.fit`, `predicted_minutes`, box lines known at run start).
Order per card: ESPN projection → minus fa-bias-v1 (free agents only) → × minutes
factor → plus the pundit adjustment → × shrink × play rate or availability. That is
the order minutes-trend-v1 was scored in (bias off, then minutes, then shrink), so
the stack is what was measured, not a new combination. Players without box history
or ESPN projected minutes keep factor 1.

It reaches every autopilot value: hold-list values and the replacement level, the
add-path-v1 run, step scoring, the 80% pool check and `without_pundit` (which zeroes
only the pundit term). It may therefore move a player below the bar; pundit and owner
holds still only add protection.

- **Learning loop** (signal-gate-v1, owner 2026-11-22 "Auto, with a tripwire"; `signal_gate.py`). While
  `pundit-minutes` is promoted, each player's frozen pundit minutes shift, capped at ±2, is added to the predicted
  minutes before the factor; while `news-limit` is promoted, a minutes restriction news watch reported in the last
  3 days caps them. The run journal's minutes block counts both (`signals`). `--signal-off NAME` keeps a signal out
  whatever its gate says (`signals_off` in the config); `--signal-on NAME` undoes it. Until a gate passes nothing
  changes. The planner signals (`borrowed-role`, `news-returns`) enter Radar's week planner and whatif through
  `autopilot.apply_signals`, not this execution basis.
- **Tripwire.** Each run scores minutes-trend-v1's settled frozen rows from the
  trailing 7 ET days. With at least 100 rows and a positive mean paired gap against the
  baseline (the shadow's error is worse), status is `demoted` and every factor is 1.
  It re-arms on its own when the trailing gap is no longer positive.
- **Absence control** (owner fix, 2026-11-09). A team game after the player's last
  appearance counts as missed even when the player has no box row. Stored teammate
  boxes and the saved season calendar supply these games, using only evidence known
  at the capture and earlier ET dates. `games_missed > 0` after a played game marks a
  returner and applies the fitted return ratio. A returner's factor is also capped
  at 1: pre-absence minutes cannot establish a current role. This cap applies to
  rostered players and free agents, including the Plan/whatif/pickup paths through
  autopilot. New shadow freezes use the corrected absence features; existing frozen
  predictions, scores and training features remain as captured.
- **Borrowed-role control** (owner 2026-11-07, extended to our roster 2026-11-08,
  [playbook.md](playbook.md)). Any player flagged `borrowed_role` in fraud watch's fresh saved run
  keeps a factor of at most 1 unless the borrow lasts: every absent teammate whose minutes cover the
  gain may be out 14+ more days (ESPN's return date, a date pushed later twice, or a re-evaluation
  window in ESPN's comment; the flier rule's severity and timeline triggers are display only and not counted here (`PROMOTED`); playbook's flier rule, kept in `autopilot.py` and read from fraud watch's
  daily freeze evidence and the saved injury feed, owner 2026-11-08). A lasting borrow is the streaming
  edge (Aday Mara on Chet Holmgren's minutes); a short one is a streak (Paul Reed on Jalen Duren's). Ours
  are capped too, so an add is never measured against an incumbent's borrowed minutes (De'Andre
  Hunter was ×1.20 on Keegan Murray's minutes). This can lower a rostered value, and so loosen an
  unpinned hold; the owner accepted that. A missing or stale fraud run means no cap.
- **Rollback.** `courtside autopilot --minutes-trend off` (journaled config change;
  `on` restores it). A read failure means factor 1 and status `unavailable`.
- **Journal.** Each run records `minutes_trend` (version, status, reason, tripwire)
  and each hold-list row its `minutes_factor`.

## Pundit evidence

Each run calls `pundits.pundit_evidence` once, as of the run start, for every
rostered player and every planner candidate in the fresh top-100 pool. The
`injuries` input is the fresh ESPN status from the same reads; a player the run's
as-of injury feed lists as Out counts as OUT. The v1 policy in
[pundits.md](pundits.md#read-api-for-autopilot):

- A current add/hold/buy take holds a rostered player until `hold_until` (see the
  hold list above). Holds are versioned and diffed like every other hold.
- `adjustment` (shrunk and capped at ±1.5 FPTS per game by the read API) is one
  additive term on the projection, applied only by `autopilot.apply_pundit`. Order
  per card: ESPN projection → minus fa-bias-v1 (free agents only) → plus the
  pundit adjustment, floored at 0 → × the shared shrink × the play rate or
  availability. Hold-list values, the planner's candidate and incumbent means,
  step scoring and the 80% pool sensitivity all read that one projection, so the
  term is never added twice. It is not multiplied into any other correction.
- In v1, pundit evidence may block a swap (a hold, or a lower value) or change
  which already-qualifying swap is chosen, but it never authorizes one: the
  `without_pundit` guard recomputes the chosen step's gain and 80% value with
  every adjustment zeroed on both sides, and both must still pass. Follow-up:
  once a creator or mechanism has earned weight on its scorecard (n ≥ k, the
  shrinkage constant), the owner can choose to let it authorize.
- `sell_flag` is journaled only; it never triggers a drop.
- `injury_override` (OUT or INJURY_RESERVE) cancels both the hold and the adjustment.
- Missing pundit tables or a failed read: the run continues without pundit
  evidence and journals `pundit: unavailable` with the reason. Pundit holds add
  protection, so their absence never blocks a run. The final gate's digest
  includes availability: a read that fails only at the gate skips that run's
  swap, and the next run decides without pundit evidence.

Every run journals per-player pundit inputs under `pundit` (each player's ESPN
status input, adjustment, `hold_until`, `sell_flag`, override, and the take keys,
creators, stances, labels, publication times and contributions behind them).
Hold-list rows carry the same summary, and the step's add and drop record their
`pundit_adjustment`, in shadow and live alike.

## Shop before drop

**shop-v1** (the owner, 2026-11-06). Autopilot cannot trade, and keeps no trade
path. When a player it might drop has just had a big game and pundits are
bullish on him, he may be worth more in a trade than as a drop, so autopilot
holds him for that run and the push asks the owner to shop him. The owner's
condition: "not strictly necessary unless many pundits were calling him bold",
so a big game without pundit support does nothing.

A rostered player is shop-held when every condition holds:

- **Big last game.** His most recent box line known at run start
  (`minutes_trend.box_lines`, the store minutes-trend already reads) was a
  played game within the last 7 days, and its league-scored points are at
  least `SHOP_RATIO` 1.5 × his pre-pundit projection (ESPN season projection
  average × the minutes-trend factor, before the pundit term). A DNP since then
  means no trigger.
- **Bullish pundit evidence**, from `pundits.pundit_evidence` only: net
  `adjustment` > 0, at least one current add, stream, hold or buy take, and no
  injury override. Most such takes already make a pundit hold; shop-v1 covers
  the rest (stream takes and hold takes older than 7 days but not expired).
- He is below the bar and not otherwise held, and not pinned droppable (the pin
  wins).

The hold reason is `shop: <points> FPTS on <day> vs projection <x>; pundit
<creator> <stance> <date>; value <v> below bar <b>. Shop before dropping.` It is
versioned and diffed like every hold, enters the planner as a protection and
reaches `swap` as a protected player. The hold list records `shop` (version,
input status, ratio, held ids). The run row records `shop` as ids and names, and
`autopilot_push` appends "Shop before dropping: <names>." to that run's push:
names only, never the reason's points, projection or bar.

Protection only: shop-v1 adds holds and never removes one, never authorizes a
swap and never drops anyone. A box-store read failure records `unavailable` and
adds no holds; the run continues.

## Fraud watch

**fraud-watch-v1** (owner, 2026-11-06; [fraud-watch.md](fraud-watch.md#autopilot)). Each run reads the
newest saved fraud-watch run by SQL (no import; 18-hour freshness). Free agents at fragility ≥ 0.6 leave
the planner pool and the `fraud_watch` guard refuses them; below that their projection is multiplied by
1 − 0.5 × fragility after the pundit term and before the shrink. Rostered players are never discounted,
so it only lowers free-agent values and the bar: protection only, never a forced drop or an authorized
swap. The final gate aborts if the add's fraud row changed. The journal records `fraud_watch`; the push
names only the guard.

## Eye-test notes (display only)

Home's autopilot review (Risks) and hold list (Moves → Hold) show what minutes-trend-v1 and current pundit takes said about each step
and roster player, scored in Hindsight by call ([eye-test.md](eye-test.md#beside-autopilot)).
`eye_test.py` is display only; no guard, hold or value reads it.

## Go-live readiness (readiness-v2)

`courtside autopilot --readiness` is the gate before `courtside autopilot --mode
live`. It opens the store read-only, checks the kill-switch file, makes no ESPN
reads and no model calls, and changes nothing. It prints `ready` and one line per check, and exits 1 until every
check passes:

| Check | Passes when |
| --- | --- |
| `fa_bias` | The latest run's fa-bias-v1 status is `ok` (at least 30 paired games over 3 dates), the rule the live guard enforces. |
| `shadow_runs` | At least 6 shadow runs that computed a hold list, over at least 2 Pacific days, since the last change to `autopilot_live.py`, `espn/roster_swap.py` or the config; none with status `error`, `halted` or `no_hold_list` or a shadow preview refusal that live would halt on; no unresolved swap events. |
| `planner` | At least one of those runs evaluated the 80% pool sensitivity, so planner truncation is not blocking every run. |
| `injury_feed` | The latest run read the injury feed with status `ok`. |
| `hold_list` | The latest hold list was computed by the latest run, under 24 hours ago (the longest scheduled gap is about 16.5 hours). |
| `mode` | The configured mode is `shadow`. |
| `halt` | No kill-switch file and no active halt. |

Every run, killed runs included, records the sha256 of `autopilot_live.py` and
`espn/roster_swap.py` (`autopilot.code_fingerprint`) and of its config; both are local
reads, so a killed run still makes no ESPN reads. Only runs after the most recent change count. A change is a run whose
code or config hash differs from the current one or is missing or unknown, or a
journaled `autopilot` config change (mode or pins). A rollback from A to B and
back to A therefore counts only the runs after the last B run, even a killed one. Edits to any other
module, the planner, market and pundits included, do not reset the count (readiness-v2, owner 2026-11-10:
"This denylist thing is messing up our code", then "Ok start those"). Behaviour tests guard those modules;
readiness-v1 hashed autopilot_live.py's whole import closure, which development reset faster than six runs. The nightly brief adds the readiness line to its autopilot section
while the mode is `shadow`.

## Reporting, not approval

Each shadow decision to act and each live transaction sends a short local
notification: the players, the credited-start change, the expected credited
points through the matchup end, the 80% value, and the dropped player's
hold-list reason. Read errors are journaled by exception type only; cookies and
credentials never enter the journal. `/api/watchdog` carries an owner-only, read-only `autopilot`
block (mode, kill switch, halt, current hold list, latest diff, today's runs).
The nightly brief opens with the hold list, the latest change, the day's
autopilot summary and, in shadow, go-live readiness as a deterministic banner; it
is not model input.

**Review (autopilot-review-v1).** Home → Risks → Autopilot review, with the hold bar under Moves → Hold, reads the owner-only, read-only
`/api/autopilot` (`courtside/autopilot_review.py`): go-live readiness, a 14-day run log
with the guard that stopped each run, the hold bar (roster values against the bar, and
the approximate bar once the fa-bias-v1 estimate applies), fa-bias-v1 as each 07:40 run
knew it, add-path-v1's expected matchup gain and gain-by-adds curve, and a hindsight
score of every journaled step: the add's and the drop's raw points in settled games
through the matchup end (not credited starts; a player with no settled game is
unverified). The run log is descriptive. A same-day shadow swap shows its `courtside swap`
preview command only on the Moves row that is exactly that one-for-one swap; with no such row
it reads as text under Risks, without a command. Applying still needs the owner's yes. The module is display only;
nothing in the decision path reads it.

## Schedule and lineup ordering

`deploy/launchd/local.fantasy-lab-autopilot.plist` runs every 15 minutes from 07:40 through
19:25 Pacific (owner, 2026-11-13: "Agreed with all", docs/resilience.md decision 2), each 90 s
after its calendar minute, so it starts between two 5-minute auto-lineup runs. A verified free
move or swap sets today's lineup at once (`cli.lineup_after_move`); the next lineup run is the
fallback. The roster lock is the first tip of the scoring day, so later runs on early-tip days
do nothing. The daily caps, the one-swap-per-run cap and the approved plan's once-a-day page
count per day, not per run, so more runs do not mean more swaps or pages. The out-starter job
pushes a run only when its decision differs from the run before it (always for a verified move,
a new halt or a new error). Watchdog `EXPECTATIONS['autopilot']` alerts on halts always, and on a
missing run in each slot window after 20 minutes once the plist is installed. See
`deploy/launchd/README.md`.

## Forecast reach

No forecast math changes. Autopilot reads add-path-v1.2 (add-path-v1's engine, unchanged), the shared
`forecast_model` projection source, fitted shrink, ACTIVE play rate and
return-date availability rule. fa-bias-v1 adjusts only autopilot's own
free-agent inputs and stays out of `forecast_model.py` and every live forecast.
The pundit adjustment and the minutes-trend-v1.1 factor likewise reach only
autopilot's own cards: its hold-list values, its add-path-v1 run and its step
scoring. minutes-trend-v1's shadow freezes, scoring and gate are unchanged.

**Radar's planners on autopilot's basis** (the owner, 2026-11-06). Radar's add-path-v1.2
(`add_plan`, Moves "Your plan") and schedule-swap-v2.2 (`pickup_assessment`) rank on
the same per-card values through `autopilot.planner_basis`: `fa_bias` → `correct_pool`,
`minutes_read` → `apply_minutes` (factor 1 when `--minutes-trend off`, demoted or
unavailable), `pundit_read` → `apply_pundit`. Every player on
autopilot's hold list (computed fresh from those values, else the latest saved list) is
drop-protected, because autopilot never drops a held player (`drop_not_held`); an owner
droppable pin lifts it as in the hold list, and unheld [rotating spots](#rotating-spots) stay droppable. Each roster card carries `hold_list`
(hold, value, reason), `espn_projection` and `basis_projection`; each output carries
`basis` (fa_bias, minutes_trend, pundit, hold-list source, holds, denied). A failed read
falls back to ESPN values with `basis.source: espn`. Radar uses the same-day cooldown only
to keep today's acquisitions out of rotation while today's lock is open; after the lock every
planned drop is next-day, so a same-day add may take a rotating spot and appear as tonight's
next-day drop (owner, 2026-11-06). Autopilot's own `same_day_cooldown` guard is unchanged. Radar
ignores re-add history, so its plan can
still differ from autopilot's run. Not reached:
matchup v2, season v1 and v2, trade odds and workbench gates, schedule-swap-v1, the
legacy market, form-v1, the lineup job and public snapshots. Hold-list-v1 is a decision
rule, not a forecast, and adds no forecast assumption.

## Limits

Autopilot does not run the [trade-before-drop review](roster-swap.md#trade-before-drop-review)
or check pending offers; add-path-v1's `requires_trade_review` and
`requires_owner_yes` step labels are superseded by this authorization. The hold
list is the substitute: a player clearly above free-agent level is never
droppable, but a non-held player's trade value is not priced. Radar's guarded-hold list
([roster-swap.md](roster-swap.md#guarded-holds)) is separate and changes no run. Shadow decisions do not change the
roster, so later shadow runs can differ from what live would have done.

## Unverified live

No autopilot run has read or written live ESPN data; all tests use fakes. The
one-for-one swap shape was verified once through the CLI (Oct 23); autopilot
submits ids rather than names. Pundit evidence in autopilot has run only on
synthetic takes. Unverified: notification delivery, launchd timing
and sleep/wake ordering, real-pool planner runtime, same-day lineup eligibility
of an autopilot add, and the reconciliation auto-clear. Jobs (`/api/jobs`) does
not list autopilot; `jobs.py` was byte-protected when the list was built.

### Pool sensitivity computation

The 80% pool guard scores the selected add-path-v1 path again, with every
non-incumbent projection multiplied by 0.8. It retains the same dates, swaps,
lineup rules and incumbent baseline. It does not optimize a different path.
This can report less gain than the former second beam search, and therefore
can reject a swap that a reoptimized sensitivity would accept. Main-search
truncation does not prevent this fixed-path check. The replay has an independent
0.25 second allowance (at most seven daily lineup evaluations); an incomplete
or over-budget replay reports null and truncated, and the guard fails closed.
The main search retains its 2 second budget and 24/14 candidate bounds.

## Free-move authorization

Owner: The owner, 2026-11-09: "auto approve FREE moves".

- **Trigger:** a rostered player listed ESPN OUT (not DAY_TO_DAY) and IR-eligible, with the IR slot empty, on the current scoring period before its lock.
- **Move:** a lineup move to IR (already authorized), then one add with no drop. The add must be an ACTIVE free agent (FREEAGENT status, not on waivers) with a game today who fills a start the engine counts as otherwise empty. Never a re-add of a player we dropped, never owner-denied, never fraud-blocked.
- **Budget:** only while adds remaining after this one stay at or above add-path's reserve. Verify on the fresh counter right before the POST.
- **Limit:** one free add per OUT player per absence.
- **Return:** dropping only the lane's own placeholder to reactivate the returning player, under the rule in deliverable 1.
- **Safety:** the shared transaction lock and journal, halt on any unknown outcome, reread ESPN after every step.
- **Switch:** `courtside autopilot --free-moves on|off`, default on. Off is the rollback.
- **Never:** drop any other player, touch a hold or pin, or act after lock.


Delivery: `free-moves-v1` executes with `--free-moves on` (default), independently of
paid swaps' shadow/live mode; `--mode off` disables the entire job. Execution starts
2026-11-10 at 09:00 PT, after the coordinated manual task. Only the CLI and
`courtside/autopilot_live.py` may import `espn.roster_swap`; only `autopilot_live.py`
may call `EspnClient.post_lineup_transaction` for this lane. Pure planning stays in
`free_moves.py`. See [free-moves.md](free-moves.md) for lifecycle and reconciliation.

## Approved-plan authorization

An owner-approved exact week path can execute in shadow mode without readiness, while retaining every
live guard and the final pre-POST gate. Preview with `courtside autopilot --approve-plan`, save with
`--approve-plan --confirm`, inspect with `--status`, and revoke with `--cancel-plan`.
See [Approved-plan execution](plan-mode.md) for matching, expiry and journal behavior.

## Rest risk in daily plans

Owner-approved 2026-11-10: `courtside autopilot --rest-risk on|off`, default on, applies
saved rest-risk-v2 probabilities to each back-to-back date for roster and pool cards.
`--rest-risk off` restores constant day pricing and is the rollback. `--status` shows the
switch and saved run age. Code and config changes reset readiness. Missing or older-than-36-hour
runs have factor 1. Holds, per-game hold bars, guards and forecasts keep their existing rules.
See [rest-risk.md](rest-risk.md#decision-boundary) for the complete surface boundary.


## Keep-cost planning (owner, 2026-11-10)

Owner: “You want to price holds in terms of priority”, then “Go”.
[keep-cost-v1](keep-cost.md) splits absolute `never_drop` protections from
priced soft holds in add-path-v1.4. holds-absolute-v1 (owner 2026-11-22) makes hold-list holds without an
expiry this week absolute in autopilot's own plan and Radar's planner, so autopilot no longer picks a path that
cuts a hold and then refuses it (11-21 Tre Jones `drop_not_held`, 11-22 `risk_budget` runs) and Plan never shows
one. Exact approved plan steps may drop soft holds;
unattended swaps retain every existing hold, rotating-spot and execution guard,
plus a per-matchup `--risk-budget POINTS` (default 0). Guarded holds, owner pins,
injury/IR, same-day adds and locks remain absolute. `holds` lists keep costs;
release opportunity costs are now shown only for owner pins.

## Role trajectory in the planner (owner, 2026-11-15)

`courtside autopilot --role-trajectory on|off` (default on) switches role-price-v1
([role.md](role.md#role-price-v1-the-week-planner-reads-roles-owner-directed-2026-11-15)): a free agent's
borrowed role (teammate out, known return date) prices lower from that date, and the week path is chosen
with free agents at 80% of value and reported at full value. It reaches `planner_basis` (Radar's add path,
pickup rows), whatif, holds and next-week. The executor's own builds in `autopilot_live.py` do not pass this
basis, so paid and free-lane decisions are unchanged. The key is in the config fingerprint: readiness-v2's
clean-run count restarts at deploy and on every flip. Off reproduces prior plans exactly.
