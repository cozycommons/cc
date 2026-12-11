# Free agent watch (fa-watch-v1)

Owner, 2026-11-26, after Kevin Porter Jr. went to Team 7 and then Team 2: "Evaluate and fix all of
these issues we should NOT be losing even observability on things like this."

## What went wrong (Pacific time)

| When | What | What Courtside saw |
| --- | --- | --- |
| 11-06 to 11-25 | KPJ unsigned on the wire, ESPN team 0, ESPN projection 33.1 | Nothing to do: no team, no games |
| Wed 10:37 | ESPN news: two-year minimum with Orlando | ESPN still listed no NBA team |
| Wed 11:35 | ESPN-wide ownership +2.0 today | free-agent snapshot only; no rule read it |
| Wed 14:15 | League Winner Sports (YouTube): add | saved at 14:22; Pundits tab only |
| Wed 18:03 | Team 7 added him | feed |
| Thu 12:52 | Team 7 dropped him after 19 h | feed, 2 minutes later |
| Thu 14:47 | Team 2 added him, a plain add | feed |

Why no planner or page reached the owner:

- Autopilot, Radar's plan and pickup rows require stream-worth-v1.1's health filter (85% of his team's recent
  games, including the latest). A player with no games fails it by construction.
- Claim watch covers waivers only; news watch covers our roster and trade-watch targets; the stash board covers
  OUT and away players; the gap board needs a last five.
- A player dropped within a day of his add goes straight to free agency here, not waivers: all seven such drops
  this season (Braun, Sharpe, Traore, KPJ, and three re-adds by the same team) were plain adds afterward; the one
  drop after 86 hours (Wiggins) was a waiver claim.

On our values he was worth a look: as a free agent 25.7/g (ESPN 33.1 on our scale, free-agent bias -3.4), just
under the 26.0 hold bar but 2.5 above Kuzma, our weakest droppable player.

## The rule

`backend/courtside/fa_watch.py`, run by the out-starter job (every 5 minutes) from saved local reads only:
the newest free-agent snapshot (about every 15 minutes), league activity, Radar's autopilot basis and hold bar,
the trade board's `our_prices` and pundit takes.

A row is a free agent (not waivers: claim watch owns those) or a player a rival dropped in the last 24 hours and
nobody has re-added, who is not OUT and not owner-denied. Value: Radar's autopilot basis, else `our_prices`, else
ESPN's projection on the same scale (labeled, no free-agent bias).

- **Events push once:** a surge (ESPN-wide ownership up 2+ points today) or a rival's drop, when the value beats
  our weakest droppable player (lowest corrected value on our roster, excluding guarded holds, autopilot's pinned
  holds and OUT/IR players). A surge pushes again only after 7 days; each drop pushes once.
- **Quiet rows** (no event) show at the hold bar and never push.
- Pushes carry names, teams, ownership, the rival's move and creators' stance words; never model values. One
  player taps through to ESPN's add page (no drop preselected).

Replay on the real 11-25/26 snapshots and feed (today's bar and weakest player): pages Wed 11:35 PT, 6.5 hours
before Team 7, and Thu 12:54 PT, 1 h 53 min before Team 2. Since 11-12 the event bar would have paged
eight players (De'Andre Hunter, Rui Hachimura, Ja'Kobe Walter, Jordan Poole, Kelly Oubre Jr., KPJ, Brayden
Burries, Jaxson Hayes), about four a week.

## Surfaces

- League → The field: the "Free agent watch" card, each row against our weakest droppable player, with event
  chips, creators' stance words and the whatif command.
- `courtside field` prints the watch first; `/api/field` carries it as `fa_watch`.
- The out-starter run result names what it pushed (`fa_watch`).

## Boundaries

Unproven app rules, display only. No planner, autopilot, forecast, lineup, gate, trade or publish path reads it.
A row authorizes nothing: run `courtside whatif --add NAME` first; an add needs the owner's yes. Autopilot's
stream-worth guard is a separate owner switch: `--stream-worth since` (stream-worth-v1.2, [docs/autopilot.md](autopilot.md))
counts only games since a player joined his team or came off OUT, which passes KPJ once ESPN lists him on Orlando.
