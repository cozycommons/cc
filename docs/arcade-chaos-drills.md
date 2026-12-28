# Arcade chaos drills

`scripts/arcade-chaos-drill.mjs` breaks Cozy Arcade Kids on purpose in real browsers. It proves two things: the child gets a
way back, and we get enough evidence to fix the cause. It costs nothing and sends nothing off the computer.

```bash
# From the repository root. Node 24, Chrome, and an npm ci in projects/commons/web for the build.
node scripts/arcade-chaos-drill.mjs --build
node scripts/arcade-chaos-drill.mjs --build --engine webkit --drill 1,4 --shots /tmp/chaos-shots --json
node --test scripts/test_arcade_chaos_drill.mjs
```

`--build` builds into a temporary folder and removes it. `--dist <dir>` tests a build that is already there, for any API and
sign-in address. The build must have a `VITE_PERF_INGEST_URL`: without one the bundler removes the code that reports
failures, so the script refuses such a build instead of passing it.

## The drills

| # | What breaks | What must be true |
| --- | --- | --- |
| 1 | The network goes, then a game is tapped. The tab closes and opens again later | Failure screen with **Try again** and a QR code. The report waits on the device, arrives on the next visit, and the code read from the QR picture finds it |
| 2 | A script error, a WebAssembly trap and a lost WebGL context, each during play | The same screen each time, a report with the error, the stack and the steps before it, and **Try again** opens the game |
| 3 | The browser's page process dies during play | The next visit reports one `killed` load with `oom_or_kill:` and `play_ms`. A page that is left the normal way reports none |
| 4 | The Kids chunk answers 404 until the page loads again, as during a release | One reload by itself, no failure screen, no empty page, and a `retry` in Perf without a photo code |
| 5 | The package and the launch ticket each answer 502 once | The load that got the 502 asks exactly once more, the game opens, and neither the child nor Perf sees a failure |
| 6 | A crash whose message, stack and console lines hold a token, a ticket, an email, an IP address and a user name | None of them in the game's message, on the wire, in Perf, in the QR code, on the screen or in storage |

Every drill also fails if an event breaks the Perf contract, if a sign-in token or launch ticket is sent with a report, or if
the page asks the made-up API for something it does not know.

## What is real

- **The app** is the built one, with the Kids page policy from its own `nginx.conf`. Only its service addresses are replaced.
- **Perf** is the code that runs in production: the Worker in `infra/apps/perf-ingest` and the object in `projects/perf`, on
  SQLite in memory. Tickets are signed and checked. Alarms never ring, so no drill can page anyone.
- **The game** is made up, but its loading screen, crash handling and performance script are the files in `game_web/`, and
  its page has the policy from `routes.py`. The markup around them is a copy of `screen` in `game_loading.py`.
- **The API** is made up. It answers only what the Kids page asks for.

Perf cleans what it receives, which would hide a page that leaks. So drill 6 looks at the bytes of each request before Perf
has read them.

## Limits

- **WebKit** is the engine of every browser on an iPad, but this is not Safari on an iPad. It needs Playwright, in one of the
  places that `arcade-browser-canary.mjs` looks or in `COZY_PLAYWRIGHT`. Without it the run says `not covered` and ends as
  `partial`, never as `ok`.
- **Drill 3 in WebKit** cannot kill the page process. It closes the tab and puts the note back that a crash would have left
  (`how: "note kept"`). Chromium really crashes (`how: "renderer crash"`).
- **Lost graphics** has no stack, because no code of the game runs when it happens.
- CI does not run the drills. Run them after a change to `KidsArcade.jsx`, `src/perf/`, `chunkRecovery.js`, `boot.js`,
  `cozy-load.js` or the Perf contract.
