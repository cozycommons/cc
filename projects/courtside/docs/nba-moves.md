# NBA moves (nba-moves-v1)

Owner, 2026-11-26, after Kevin Porter Jr. signed with Orlando and two rivals added him first: "I MUST be able to
see that Orlando move. Think about it as I don't follow the NBA I can't even make corrections for moves I never knew
abotu".

## What we missed

| When (PT) | What | Where it was |
| --- | --- | --- |
| Wed 11-25 10:37 | ESPN fantasy news: "Porter is signing a two-year contract with the Magic" | ESPN's player news; Courtside read none |
| Wed 18:03 | Team 7 added him | league feed |
| Thu 12:54 | The league's free-agent pool first lists him on Orlando | free-agent snapshot |

## The rule

`backend/courtside/nba_moves.py`, first step of the pundit-watch job, every 30 minutes around the clock (it runs before the job's 07:00-23:00 window check), token-free,
through the shared read gateway's public ESPN bucket with no cookies:

1. ESPN's season player list (`view=players_wl`, one GET, about 640 KB, cached 10 minutes): every player's NBA team
   and last-news time. A changed NBA team is a move on its own.
2. A player's ESPN fantasy news only when his last-news time moved and he matters here (on a roster in this league,
   3%+ owned across ESPN, or his NBA team just changed): 30 reads a run, 200 a day, league players first. A player
   the cap skips keeps his old mark and is read next run.
3. A headline naming a transaction is a move: signed (incl. two-way, 10-day, agrees to), traded, waived, claimed,
   G League (assigned, recalled). Injury, box-score and role news are not.

Each move is saved once in `nba_moves` with from and to team, the headline and story, and shown with who has him in
this league (ours, a rival by team name, free agent, waivers) and ESPN ownership. A team flip within 3 days of a news
move updates that move instead of making a second one. The first runs backfill 72 hours of news without paging,
until one run reads its whole queue.

**Page** (ntfy, once per move): our player or a rival's (G League moves too), or a free agent or waiver player 3%+
owned. Names, teams, whose he is, ESPN ownership and ESPN's headline; never model values. High priority for our
players and signings.

## Surfaces

- League → The field: "NBA moves", 7 days, newest first, with a whatif command for free agents.
- `courtside moves` (read-only), `/api/field` `nba_moves`, and the top of `courtside field`.

## Boundaries

Display only: no planner, autopilot, forecast, gate, trade or publish path reads it. A page authorizes nothing; an
add still needs `courtside whatif` and the owner's yes, or autopilot's own guards. Autopilot sees a signing through
stream-worth-v1.2 (`--stream-worth since`) only once ESPN lists the player on his new team.
