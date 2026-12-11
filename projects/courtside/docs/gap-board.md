# Gap board (gap-board-v1)

Owner, 2026-11-21, after a wire-level flag compared our pickups with Andrew Wiggins at ESPN's 32/g while
he scored about 20 off the bench: "We need to be second guessing the numbers harder ... find
opportunities where the numbers don't follow the real behavior. This is the part where pundits are
going to be 100% helpful here."

`courtside gap` (read-only) lists every active player whose last five settled games sit 6+ FPTS a
game from ESPN's season projection, grouped by what we could do about it: free agents ESPN undersells
or oversells, rivals running hot or cold, and ours. Each row shows
the cause we can see:

- **Minutes** from role-v1's saved freeze: now against before. `minutes up/down` when they moved 3+ in
  the gap's direction, `same minutes, hot/cold` when they did not (mostly shooting, expect it to fade).
- **Borrowed role**: role-v1 says he is covering a teammate; the teammate's ESPN return date is shown.
- **Pundits**: up to two usable points-league takes from the last 14 days, paraphrased.

The pundit-watch job freezes the board once a day after role (`gap_runs`, append-only).
`courtside gap --score` reads the scorecard: how much of each gap players kept over the next 14 days,
pundit-explained against unexplained and minutes-backed against flat
([protocol](../research/gap/protocol.json), judge 2027-01-15).

Unproven and display only. No forecast, lineup, planner, autopilot, gate, trade or publish path reads
it. Before any add from it, run `courtside whatif` and quote the role lines; a borrowed role ends on
the return date shown.
