# Move list (move-list-v1)

The week's candidate moves ranked by how much each changes our playoff odds, with title odds beside. One objective
([decision](decisions/2026-11-27-objective-playoff-odds.md)); display only. Nothing here submits to ESPN: adds and
drops still need the owner's yes and `courtside swap`, and trades are offered by the owner in ESPN.

## Commands

```sh
courtside move-list                      # read-only ESPN reads, price every candidate, save and print (about 2 min)
courtside move-list --saved              # the last saved list, no reads
courtside move-list --trials 500         # quicker, noisier
courtside move-list --log sent "Turner for Acuff to a rival's"   # record a move you acted on: sent, made, passed
courtside move-list --settle 3 declined                        # how it ended: accepted, declined, countered, expired
courtside move-list --history                                  # the log
```

## How a move is priced

- **Engine**: `trades.SeasonConfirmation`, the season simulation the trade board confirms with: season-v2.1 when it
  can run (before the day's first tip), else season-v1, named in the header. The two baselines differ by many
  points, so compare moves within one list, and run it before the first tip. Our private values for every player,
  free agents included (`trade_lenses.build_lenses`). Every candidate reuses the same per-team random draws, so the
  gap between two moves is not draw noise; only the changed teams are redrawn.
- **Adds**: each of the 12 best free agents and waiver players by our private value (not OUT or suspended) for each
  of our 4 lowest-valued droppable players. Guarded holds, protected players, hold pins and IR are never offered.
- **Trades**: the saved trade board's ideas (`courtside trades`), best our-gain first, 12 at most, with the partner's
  ESPN weekly gain beside. A negative partner gain is marked "likely no": our trade rule wants the partner not to
  lose on ESPN's numbers.
- **Player cards**: a move that gives up or drops a player whose [card](player-card.md) verdict is core or hold is
  not listed; the footer names them. A player we would get whose card says avoid is marked.
- **Flags**: "title down" marks a move that raises playoff odds but lowers title odds.

The baseline is on our values, so it differs from the season page's headline (ESPN projections, balanced form).
At 4,000 trials a change under about half a point is within the noise of a rare event; read the ranking, not the
decimals.

## Log

`move_log` is append-only: each action (sent, made, passed) is a row, and its ending is a new row pointing at it.
It is the league's only acceptance evidence; the trade acceptance estimate stays uncalibrated until it has rows.
