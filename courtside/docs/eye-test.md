# Eye test (eye-test-v1)

Signals that have not earned decision use stay visible beside the players they describe,
instead of being dropped. They are display only: no forecast, lineup, autopilot, trade,
Radar ranking or publish path reads them. `backend/courtside/eye_test.py` is read-only and
feeds the server's display only.

## What it shows

`GET /api/eye-test` (loopback, private) returns per player id:

- `minutes_trend`: the next frozen `minutes-trend-v1` row that has not tipped. It holds
  predicted minutes, ESPN's projected minutes and expected FPTS if playing, next to the
  corrected baseline it is scored against. Rows exist only for games 0–24 hours away.
- `line`: the latest pregame snapshot for that game from the NBA stats store: total,
  opening total and the spread's size. The stored spread is the home line and the
  pregame row does not carry the home team, so only `|spread|` is shown. Totals stand in
  for pace and the spread's size for blowout minutes risk. Both are labels, not inputs.
- `takes`: current pundit takes (usable, resolved, unexpired, not superseded by the
  same creator) with stance, `ahead`/`confirming` label and paraphrased reason.
Hot-start-v1 and minutes-context-v1 were removed after failing their tests ([decision](decisions/2026-11-27-prune-failed-shadows.md)).

Lineup and move details on Home show these under **Eye test, not in decisions**. A
minutes-trend estimate at least 2 FPTS below the baseline is listed under Risks; in the
free-agent pool ▲/▼ marks one 2 FPTS above or below and “ marks a current take. The Season card shows the v3 shadow arms' playoff odds in a collapsed
**Season v3 shadows (eye test)** table. About → Track record shows the season-v2.1
prospective record, pooled across code versions when churn split it.

## Beside autopilot

`/api/autopilot` carries an `eye_test` block from `eye_test.autopilot`, computed after the
fact from autopilot's journal. Autopilot never reads it, and `autopilot.py` is unchanged.

- Each journaled step (shadow swap or guard-stopped) gets a call, using only what was known at
  the run: minutes-trend rows frozen by then and takes current then. **caution** means some
  signal favours the drop over the add (add ▼, drop ▲, a sell/drop take on the add, an
  add/hold/buy take on the drop). **agrees** means signals only favour the add. **quiet** means none.
- Hindsight groups settled steps by call: add won, mean raw-point delta. This is how we learn
  whether the eye test would have saved or cost points. It is descriptive, with no gate or weight.
- The hold bar marks ▲/▼/“ on roster players with a current signal.

Home: hold-bar marks under Moves → Hold, a line in each run's details, an `eye` chip on Hindsight
rows and the per-call record under it.

## Where tuning stops (owner, 2026-11-03: "declare bankruptcy on tuning models when it makes sense")

| Signal | Tuning status | Why | What stays |
| --- | --- | --- | --- |
| Season v3 arms (`v3_offset_bands`, `v3_x1`) | Stopped. No promotion from our prospective data. | Their TUNE gains over season-v2.1 are a small fraction of v2.1's gain over season-v1 and took thousands of rows across many leagues to resolve; our league yields 60–114 pairings a season. | Saved each capture, shown in the Season shadows table, `shadow_gates` stay descriptive. |
| Season v3 minutes arm (`v3_minutes`) | Not tuned further. Prospective shadow only (owner, 2026-11-04). | The climb accepted it on TUNE, then its TEST look failed at 4w ([season-v3-climb.md](season-v3-climb.md)); a promotion would need its prospective record under `shadow_gates`. | Saved each capture on the live basis, shown in the Season shadows table. |
| Season dispersion | Stopped for this season. | The next real season gain is in the means (minutes trend). A mean change needs a dispersion re-check, not more scale search. | season-v2.1 as promoted. |
| Pundit weights | Stays on the owner priors. Learned weights will not be decision-grade this season unless coverage grows. | Too few scored takes per creator; intervals far wider than the plausible effect. | Scorecard keeps settling; takes shown on Roster. |
| Betting lines | No model. One pre-registered test in the edge-study rerun. | No measured edge yet; pregame coverage is thin. | Shown per player. |
| Depth-chart role, starter flag | No model. Starter rate and the `opening` label go into the rerun. | Unmeasured. | Radar chips as before. |
| minutes-trend-v1 | **Not bankrupt.** Its gate is reachable (about Nov 25). | Replay gap −0.87 FPTS/game [−1.17, −0.57], n 1,141. | Shadow freezes and its gate, unchanged. |

A stopped signal can restart only as a new pre-registered study with its own test; the
eye test grants no decision use and no promotion credit.
