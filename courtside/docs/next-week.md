# Next-week plan (next-week-v1)

`courtside next-week` runs the add-path planner (add-path-v1.3) over the next matchup week
from Radar's saved snapshot: autopilot's corrected values, whatif's slate rebuild from the cached
schedule, and a fresh budget of ESPN's rate times next week's game days.

## Contested targets and backups (stream-backups-v1)

The Plan tab shows up to two alternative paths for each week's first proposed cut.
The first removes the primary target for the whole horizon; the second also removes
the first backup. Both retain the exact cut and effective date, shared add budget,
current values and protections. Only free agents qualify as backups. Later steps
remain conditional, and the displayed gain belongs to the whole replacement path.
Every alternative needs fresh checks and an exact owner yes; none is an automatic
substitution or a recommendation to make the primary cut.

These display-only searches each have a 1,500-node budget, at most two per horizon.
An incomplete search is labeled partial, including when it finds no positive path.
It is never evidence that holding is best. The existing first-future-target stress
result is exposed beside them; missing or truncated evidence stays unknown.
Existing snipe-v1 ownership-interest labels and recent rival activity appear here
as unproven evidence, without changing rankings, values, permissions or execution.

Named-add whatif failures now identify known candidate exclusions (including the
existing drop-tier role/minutes rule) instead of calling every failure “no legal
drop.” Exhausted required-step searches report incomplete evaluation.

## Planning assumptions

- **A healthy player left in IR** (owner 2026-11-08, after Keegan Murray stopped the planner) is planned as
  dropped and named (`released`); the Plan tab leads with that drop and Moves prices activating him instead.
- **Drops** follow today's protections: hold list, guarded holds and hold pins. The planner streams
  only through spots autopilot would rotate. "droppable for streams: none" means the hold list holds
  every player, so the plan is hold by construction, not because the wire is empty.
- **Our pending waiver claim** (swap journal, ESPN PENDING, processing still ahead) is assumed to win
  and is named on the first line.
- **Waiver-wire players** count as free agents next week only when Radar's waiver clock clears them
  before the week opens (Pacific). A later or unknown clearance leaves them out, named on "on waivers
  past the week's open".
- **A waiver step is not a sure add** (owner 2026-11-14). Every one falls after the player's claim period
  (above), so it is an ordinary add only if no team claims him first, never a claim of ours (fixed
  2026-11-16: the note had said "lands only after waivers clear" for a step days after he cleared). It is
  marked `conditional` with `waiver`: the league's process (type, days, hour, `waiverHours`) and our
  priority from Radar's saved waiver clock, and a note such as "on waivers until Tue 8:00 AM PT, a free
  agent after only if no team claims him; a claim from us before then ranks 9 of 12, behind 8 teams". The
  Plan tab's chip reads "off waivers, uncertain". The plan is run once more on free agents only:
  `gain_free_agents_only` is that plan's gain, and each such step's `if_claim_fails` (a rival's claim)
  lists its steps on the same date. No claim probability is modelled and nothing files a claim.
- **Fraud watch** (owner 2026-11-14, after the plan added Jordan Poole at fragility 0.654): the same
  rule as autopilot (`autopilot.fraud_blocks`, block at `FRAUD_BLOCK` 0.6, discount below, missing
  evidence never blocks). A blocked free agent is never planned or listed under Pick up now;
  `fraud_skipped` names the best few with their reason. Before this, Radar's saved values omitted
  blocked players and the rebuild priced them on ESPN's undiscounted projection.
- Output: each day's credited starts out of the starter slots, before and after the plan, each step
  (date, add, drop, marginal points) and the plan gain with the pool at 80%. On the Plan tab each step
  (this week's too) carries whatif's [sanity block](whatif.md#sanity-block-sanity-v1-owner-2026-11-14):
  one verdict chip per side, its checks on hover.
- Each step carries a one-line why (owner 2026-11-15): days held, starts credited, the add's and drop's
  role labels (role-v1, or role-v1.1 under 10 played games), the drop's keep cost and flags (off waivers,
  only if no team claims him, borrowed role with the teammate's return, fragility, no ESPN projection). With
  `autopilot --role-trajectory on` the path is chosen with free agents at 80% and gains are shown at full
  value ([role-price-v1](role.md#role-price-v1-the-week-planner-reads-roles-owner-directed-2026-11-15)).

## Saved every capture, scored after

The out-starter job (every five minutes) saves one plan per new Radar capture in the append-only
`next_week_plans` table. `courtside next-week --score` takes, for each finished week, the last plan
saved before that week's first Pacific day and puts it beside stream-audit-v1: adds used, planned
adds acquired (player only, any day, any drop: not adherence to the plan), credited starts and gross
points after each add. A week with unknown credited results stays open. Gross points are not a gain
over holding; this is a descriptive record, not a backtest of the strategy. Plans start 2026-11-07, so the first
scored week is 2026-11-09 to 11-15. No earlier week can be replayed: Radar keeps only its latest
snapshot.

Display only and unproven. No autopilot, forecast, lineup or trade path reads `next_week.py`,
and a plan authorizes nothing: every add still needs the
owner's yes.

## Scenarios

`--rotate NAME` (repeatable) lifts a player off the hold list for that run only, to price a looser
hold rule before the owner changes one. Guarded holds and hold pins never lift. A lifted player the
planner still cannot drop is named with the reason (it drops only ACTIVE players, the three lowest
first). "search truncated" means the bounded beam ran out of time, so a flat result there is not
proof that rotating him gains nothing.

`--for NAME` (owner 2026-11-25: "who's good for next week specifically") ranks every eligible free agent
in place of that one rostered player by next week's legal-lineup delta (`whatif.next_week`, roster quality
before that week's own streams), with starts gained, the days won and lost and the rest-of-season per-game
difference. Plan pickups' eligibility; fraud-blocked adds are named, not ranked. Display only; follow it with
`whatif --add --drop --next-week` for role, sanity and the week path.

## Plan tab

[Hold costs](hold-costs.md) adds the private, unproven cost of releasing one hold under This week. It authorizes nothing.

The Plan tab (owner 2026-11-08, `/api/plan`, `next_week.page`) sits between Home and League. Its Moves card lists this week's
saved add path (`this_week`, Radar's steps, the ones Home acts on) above next week's steps, every row dated
(owner 2026-11-10: a bare "Tue" read as today). It shows, for
next week: one column per day of starter cells (ours on today's roster, the plan's extra starts, empty), with
a day of six or more empty starts marked as a stream window; the planner's steps and whatif's IR moves
(activate, stash) as one move list; then the long term (owner 2026-11-08, after the first version ranked
season-long absences by per-game value):

- **Roster shape**: core holds, the stream spots autopilot may rotate (players off the hold list) and the IR
  slot, marked wasted while its player is healthy; our roster on one per-game scale against the hold bar.
  Healthy IR shows `· 23 pts lost` when stored evidence has positive uncredited production since the
  latest OUT spell. `injury_feed_snapshots` establishes the first non-OUT observation (including leaving
  the feed); `lineup_days` proves our historical IR assignments and daily points. The latest final
  `credited_day_snapshots` supplies corrected scores, counted once per player/day. Today's locked Radar
  IR assignment fills a missing archived slot only for today, after that player's tipoff. Other unknown
  slots or scores are omitted, not treated as zero. With no injury history no cost is shown; without a
  prior OUT observation coverage starts at the first saved non-OUT feed. Where a tipoff is archived it
  must follow clearance; settled lineup-only days have day-level health timing. This is observed IR
  production, not marginal points after starter displacement, and incomplete history can undercount.
- **Pick up now**: free agents with a team who play within 14 days, ranked by rest-of-season points, autopilot's
  per-game value times the team's games from the day they can play. After FIRSTGAME's first tip, including a clock crossing since Radar's capture, today's games are
  excluded using whatif's effective date. Waiver players start no earlier than their Pacific clear day;
  unknown clearance leaves them out. An undated OUT player is left out.
- **IR stash**: the two best free agents out longer, priced from their return date, with their playoff games
  (the trade workbench's playoff dates). Each needs our one IR slot.
- **Wire watch** (wire-watch-v1, `wire_watch.py`, unproven): rival players in their team's bottom three by
  season average, the number managers see, whose trade-workbench private value beats our weakest droppable
  player's. Season-replay rosters 2026-11-03..08 had such players dropped within 7 days on 31% of team-days
  against 4.4% for the rest; players out long were held (0 of 30), so they are not listed. The out-starter job
  freezes the list once per Pacific day with every rival player as control, and the card shows the flagged
  drop rate against the rest once freezes are 7 days old. Counts are player-days, not independent players.

A blocked planner still shows the grid on today's roster. The page is recomputed only when Radar's capture or
the swap journal changes, or today’s roster lock passes. Display only; every move needs the owner's yes, and no forecast, lineup, trade gate
or autopilot path imports `wire_watch.py`.

Current-day IR routes are shadow-only in add-path-v1.3; see [free moves](free-moves.md).
Future IR transactions are never submitted. Paid planning and its guards are unchanged.

`courtside whatif --add NAME --next-week` uses the same preparation and fresh
budget to force that add and choose its drop with keep costs, showing daily starts
and slot reasons. Both paths clear today's capture lock flags (including
`drop_locked_today`) for the future matchup. Confirmed pending roster steps remain
in Radar's roster, and pending waiver assumptions are printed.

waiver-whatif-v1 (owner 2026-11-22, "We should fix that gap", after claim watch named Neemias Queta and whatif
refused him): a waiver player named with `--add` is priced as a free agent from the day he clears, in this
matchup when he clears before it ends and with `--next-week` otherwise (a plain run says which). The engine picks
the drop as for any add. Whether a rival claims him first stays unknown: sanity marks the add "a claim, not a sure
add". Planners still skip waiver players until they clear; only the owner's named add is priced.
