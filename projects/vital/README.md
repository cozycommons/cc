# VITAL Brooklyn

A Cozy App for current and typical occupancy at VITAL Brooklyn. The Worker serves the React dashboard and its same-origin API. A singleton SQLite Durable Object shares a 60-second live cache, backs off for 30 seconds after upstream errors, and records successful refreshes. The bundled weekly baseline stays available during an outage.

## Local development

Run from `projects/vital` with Node 24 or newer.

```sh
npm ci
npm run deploy:check
npm run dev -- --config wrangler.verify.jsonc --var VERIFY_FEED_MODE:seeded
```

The verification Worker uses `seeded` for a deterministic count of 191 and `empty` for a deterministic outage. Plain `npm run dev` uses the real Safespace feed. The app registers the WebMCP `snapshot`, `query`, and `act` tools when the browser provides `document.modelContext`.

## API

| Route | Response |
| --- | --- |
| `GET /health` | Worker health |
| `GET /api/vital/now` | Current count, New York timestamp, and typical count for that hour, or 503 during an outage |
| `GET /api/vital/week` | Weekly baseline with 24 hourly medians for each day, Monday first |

All three routes also accept `HEAD`.

## Baseline and CSV tools

Run from `projects/vital` using Python 3.9 or newer.

```sh
python3 -m scripts.recorder --interval 60
python3 -m scripts.busy --scrape /path/to/occupancy.csv
python3 -m scripts.busy --scrape /path/to/occupancy.csv --write
python3 -m unittest scripts.test_busy
```

The recorder writes `occupancy.csv` in `$COZY_VITAL_DATA` or `~/.local/share/cozy-vital`. Use `--out` on the recorder and `--data-dir` on `busy` to share a different CSV directory. With `--write`, `busy` writes to `src/week.json` unless given an explicit JSON path with `--out`. By default it uses the most recent 365 days and requires five samples per New York weekday and hour.
