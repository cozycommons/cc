# Stash board (stash-board-v1)

Owner, 2026-11-14: "use this to tackle and see if any injured players or people who want to be traded are worth
picking up, if they're on a roster and people may want to drop them but our statistics say they're good".

`backend/courtside/stash_board.py`, `courtside stash`. **Unproven, display only.** No forecast, lineup, autopilot,
gate, trade or publish path reads it (publish-privacy list in `tests/test_boundaries.py`). Nothing on it
authorizes a move: adds and drops still need the owner's explicit yes on the exact transaction (AGENTS.md).
Preregistered in [research/stash/protocol.json](../research/stash/protocol.json) before the first freeze.

## What it reads (saved data only)

| Piece | Source |
| --- | --- |
| Universe | ESPN status OUT / INJURY_RESERVE / SUSPENSION on the latest season replay's rival rosters and Radar's free agents and waivers, overridden by the newest ESPN injury-feed snapshot; news-watch classes; absence-v1 records; the official report's Personal Reasons / Not With Team. Our players are excluded |
| Days out | his last saved box line, else the first snapshot of his current unbroken Out streak in the injury-feed archive (a floor: the archive starts late October); unknown otherwise, never assumed 0 |
| Return curve, away / trade request | limbo-v1.1's similar curve, with limbo-llm-weights-v1's saved anonymized weights when complete and stable, else the hand kernel (the row says which); other away spells use limbo's pooled `away` curve |
| Return curve, injury | absence-v1's pooled games-missed distribution (n 7,798; no diagnosis groups, since that prior failed its bar), conditioned on games already missed; past its 30-game cap the curve is unknown |
| Reported return | news-watch's expected return, else ESPN's provisional date, shown beside the curve |
| Value after return | injured players with 10+ played games this season: **returner-v1** (`returner.py`, owner 2026-11-15) from his own box lines: an exit game (last game under 0.6 × his usual minutes) keeps counting, season FPTS per minute × last-5 minutes; otherwise season average × the return ratio for the expected absence (0.97 / 0.94 / 0.93 / 0.86 for ≤5 / 6–10 / 11–20 / 21+ team games), times the active play rate so it sits on the replacement level's basis. Others: free agents and waivers take autopilot's corrected value (whatif's planning context), rostered the trade workbench's private value. Times games-missed-v2.1's durability factor; plus march-v1.1's weighted term (trade whatif's `march_pieces`) times P(back by March 1) |
| Our cost | C: a bench spot at autopilot's replacement level through season end (limbo's C). Our IR slot count and occupant from Radar. Stash-now rows also run `courtside whatif --add NAME --drop D --next-week`, with D the engine's drop (see below) |
| Market | rival-spots-v1's predicted next drop; bottom three of his roster by ESPN projection (manager-revealed-preference-v1: rivals keep by projection); market-heat-v3's perceived value |

H is limbo's keep value: expected points back through season end at the value after return. Edge = H − C. When a
reported return exists the row also prices "back exactly then" and ranks on the more conservative of the two
edges, so an optimistic pooled curve never outranks a reported months-long absence.

**The whatif drop.** This matchup's adds are usually spent with add-path's reserve held, so whatif's own best-drop
search finds no path ("No feasible path for the required first step"). The board uses next week's fresh budget and
picks the drop by the engine: every droppable roster player (guarded holds, pins and patient holds excluded) is
probed against the first add, and the lowest add-path keep cost wins, ties by value against the hold bar.

## Returner value and the IR route (owner 2026-11-15)

"If we are healthy enough to get curry back I wouldn't mind it we should figure out the model for what is better
unbiased and then we should figure out the wire stuff." Curry read 20.8/g: ESPN's 43 minus the free-agent bias,
then minutes-trend and fraud watch reading a 6-minute injury exit as a shrinking role. His league FPTS this season
are 44.2/g. [returner-value-v1](../research/returner/protocol.json) (box history 2004–2025, reused split) asked what
predicts a rotation player's first 10 games back. Keeping the exit game in recent minutes was the unbiased choice
(bias −0.2 dev, −0.4 confirm; dropping it overrated by +3.4), and players return below their season average, more
the longer they sat. returner-v1 is that rule; it moves only the board's value (display only), not autopilot.

The IR route: when an injured row's reported return falls after our IR slot opens (now if a slot is free, else the
holder's news-watch or ESPN return date; `our_ir`), `ir_path` prices a bench spot only until the slot opens and from
his return, and separately the add made the day it opens. Away and suspended players get no IR route.

Wire watch: a stash-now player on waivers whose edge clears our cost, now or by the IR route, gets a watch; the
out-starter step pushes once when he clears to free agency (no claim needed) or is claimed.

## Lanes

The buy-low lane was removed with the buy/sell tags ([decision](decisions/2026-11-27-retire-buy-sell-tags.md)).

- **Stash now**: free agents and waivers, top 5 by edge, each with its whatif.
- **Drop watch**: rostered players a rival may drop (likely or possible). The daily freeze adds a watch for each one
  whose edge clears our cost; the out-starter job pushes once, names only, when he reaches free agency or waivers.

Each lane lists its top 5 whatever the sign, flagged **clears** or **below** our cost. Plan shows the newest freeze
as a "Stash board" card: per row a bar for H with a mark at C, P(back) at 14/30/60 days, the reported date and the
market read. The card rechecks the freeze against newer saved data (`stash_board.current`, owner 2026-11-16: "The
website still had Steph", claimed an hour after the 00:09 freeze): a wire row the saved league activity shows added
since the freeze leaves the lanes and is named "Off the wire since this morning: Name → Team"; a row Radar now lists
on waivers or free agency says so. A row with no positive evidence stays as frozen (Radar's pool is a top slice). Plan's long-term card keeps its own "IR stash" list (free agents for our IR slot on the planner's
value); the board is wider (rival rosters, the bench-spot cost and drop watches).

## Evidence

The out-starter job freezes one board per Pacific day (`stash_board_freezes`, append-only).
`courtside stash --score` grades first appearances per (player, lane) at 30 and 60 days: his fantasy points after
the freeze against the replacement level × his team's games × 0.97. The bar (protocol): the stash-now top 5's
60-day mean edge > 0 with the 95% player-bootstrap lower bound > 0, judged at 20 distinct players. A historical
replay was not run: this league's free-agent snapshots start 2026-11-01 and no 2024–26 ownership history exists.

## Limits

- News-watch's targeted call cannot be extended to board candidates through its public function: `news_watch.run`
  only searches our roster and trade-watch targets (`also` joins only those), so board rows carry news classes only
  where news-watch already has one. Extending it means changing news-watch's subjects, which another agent owns.
- Rostered rivals' values are the workbench's private values, not autopilot-corrected (autopilot corrects free
  agents only).
- The pooled injury curve ignores diagnosis; a reported date is the only injury-specific input.
- Days out from the Out streak are a floor.
