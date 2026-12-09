# Value read (value-read-v1)

Owner, 2026-11-26, after a hand-joined sell-high table: "That table is the awesome stuff I want native to any
player I want to look up both on my team and the market on my UI".

For any saved player (our roster, the Radar pool, rivals' rosters), the market price against our value, and
what explains the gap. Unproven app rules, display only: no forecast, lineup, planner, autopilot, gate, trade
or publish path reads it.

## Numbers

| Field | Source |
| --- | --- |
| market | `perceived_ppg` (ESPN's projection with market-heat-v3), from Radar's cards or the trade board's lenses |
| ours | autopilot's corrected per-game value: Radar's `basis_values` (our roster, the pool), else the trade board's `our_prices` (every rostered player, the trade whatif our-price basis) |
| over | market − ours − par; par is the median gap over our roster (ESPN rates every player above us) |
| luck | luck-neutral-v1's value minus the shipped one: observed-v1.1 on luck-neutral lines ([luck](luck.md)) |
| minutes | last-five window minutes against the player's earlier games (box lines) |

Without an autopilot basis in Radar's capture (an ESPN fallback) there is no read.

## The read

1. A gap under 1.5/g past par is a **fair price**.
2. Last-five minutes 15% or more off the earlier games, in the gap's direction (down for a high market, up
   for a low one), read **minutes down / up, check why**: the gap may be a role change, an injury or a
   borrowed role. Look at `courtside role NAME` before acting.
3. Luck in the gap's direction of at least 1.5/g or half the gap explains it: **mostly shooting luck** when
   under 1.5/g remains, else **part shooting luck**.
4. Anything else is a **real gap**. No recent games (OUT) is **luck unknown**.

Shooting luck carried 5% into the next two weeks on 2020–25 boxes, so a gap it explains is mostly noise in
our value, not in the market's. A market-high real gap on our player is a reason on his [card](player-card.md); on a rival's
player it is a price to avoid paying.

## Surfaces

- `courtside value-read [NAME ...] [--who ours|free|rivals|all] [--json]`, read-only (default: our roster).
- `/api/value-read` (snapshot route, refreshed with each Radar capture).
- The player sheet's "Value read" section: one axis with ours (dot), ours without shooting luck (ring),
  market (tick) and season (dashed), the chip, and the numbers.
- League's "Value read" card: Ours, Free agents and Rivals tabs with a name search, biggest gap first on one
  shared axis; a row opens the player sheet.

Rival rows need a trade-board capture after 2026-11-26 (`our_prices` was added then).
