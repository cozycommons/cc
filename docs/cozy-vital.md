# VITAL Brooklyn occupancy

[VITAL Brooklyn](https://vital.cozycommons.dev) shows the live headcount at
221 N 14th St, the typical count for the current hour, and the quietest
remaining hour today. The live count covers the whole building, including the
roof, patio, and classes. The Commons home links to the app, and the old
`/vital` and `/vital/` links redirect there with their query strings.

## Runtime and API

The [standalone Cozy App](../projects/vital/README.md) lives in
`projects/vital/`. The shared `cc-app-edge` Worker routes
`vital.cozycommons.dev` to the private VITAL Worker. Workers Static Assets
serves the React dashboard.

A singleton SQLite Durable Object, `VitalAppDO`, shares a 60-second cache of
the Safespace count, backs off for 30 seconds after a failed fetch, and records
successful refreshes. The bundled weekly baseline stays available during a
feed outage.

| Route | Response |
| --- | --- |
| `GET /api/vital/now` | `people`, `at` (timestamp with New York offset), and `typical` for that weekday and hour. Returns 503 while the live feed is unavailable. |
| `GET /api/vital/week` | `from`, `to`, `samples`, and the bundled `hours[day][hour]` medians from `projects/vital/src/week.json`. Monday is day 0 and missing medians are `null`. |

Both routes also accept `HEAD`.

## Record counts and rebuild the baseline

Run these commands from `projects/vital/`.

```sh
python3 -m scripts.recorder --interval 60
python3 -m scripts.busy --scrape /path/to/community-occupancy.csv --write
```

`projects/vital/scripts/recorder.py` appends Unix timestamps and counts to
`occupancy.csv` in `$COZY_VITAL_DATA` or `~/.local/share/cozy-vital`. Use
`--once` for a single poll or `--out` for a different directory. Failed polls
leave gaps in the CSV.

`projects/vital/scripts/busy.py` reports median occupancy by New York weekday
and hour. It defaults to the last 365 days and requires five samples per cell.
Use `--data-dir` to read a custom recorder directory, and optionally pass
`--scrape` to include the
[community occupancy history](https://github.com/dhoogs/brooklyn_vital_occupancy).
`--write` updates `src/week.json`. Rebuild and commit that file to publish a
refreshed baseline.

## Agent access and local verification

The dashboard registers the WebMCP `snapshot`, `query`, and `act` tools when
the browser exposes `document.modelContext`. On the Commons Remote MCP
connector, sign in with read access and call `enable_project("vital")` to use
`vital_now` and `vital_week`. The `vital_mcp` provider reads the same public
API through the Apps edge using the verified Commons bearer.

From the repository root, run `node scripts/verify-cozy-app.mjs vital` for the
isolated outage fixture. Add `--state seeded` to verify the live-count view
with a deterministic feed.
