# Player card (player-card-v1)

One value and one verdict per player, with every other read as a reason. Built so that two surfaces, or two replies,
cannot give the same player different answers. Display only and unproven: no forecast, lineup, planner, autopilot or
gate reads it. `courtside move-list` obeys it.

## The card

- **Value**: autopilot's corrected FPTS per game (value-read's `ours`), the number that has beaten ESPN on real games.
- **Reasons**, never second answers: shooting luck (luck-neutral-v1), the market price against the luck-free value
  (value-read, par removed), career year on a bottom-10 NBA team (late-riser-v1), the upside-v1 80% range and chance
  of finishing above replacement, and guards (guarded holds, protected players, hold pins).

## Verdict rules (first match wins)

Our players:

1. **Drop candidate**: under 25% chance of finishing above replacement, unless a year 1-2 player on a losing team.
2. **Stream**: an autopilot rotating spot, or a market price (net of par) under replacement, so no one would trade
   for him. Keep until a better add appears; never "sold".
3. **Core**: our top 5 by value. A market premium only means a trade must return more; core players move only for a
   concrete sell reason of yours.
4. **Hold**: cold shooting (luck-free value 1.5/g or more above his value), a year 1-2 player on a losing team, or a
   market 1.5/g under his luck-free value. We never sell low.
5. **Shop**: hot shooting, a market 1.5/g past his luck-free value, or year 7+ on a losing team: listen to offers
   that return more by our values.
6. **Fair** otherwise.

Everyone else: hot shooting is **avoid**; cold shooting, a market price 1.5/g under the luck-free value, or a year
1-2 player on a losing team is **buy**; otherwise **fair**. A guard is named ("guarded: your call") and never changes
the verdict.

## Surfaces

- `courtside card [NAME ...] [--who ours|free|rivals|all] [--verdict V] [--json]`.
- `courtside move-list` skips any move that gives up a core or hold player and marks any move that takes an avoid.
- Replies name each player's verdict from the card; an analysis that disagrees is reported as a conflict with the
  card, not as a new answer.

NBA records come from the stats store's finished games; NBA teams from the newest minutes-trend capture.
