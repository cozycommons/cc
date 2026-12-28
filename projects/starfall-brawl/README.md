# Starfall Brawl

A two-player platform fighter for the couch: percent damage, knockback that grows with it, stocks, ledges and blast zones. Four original fighters, three stages, hardware WebGL (three.js), no asset files.

## Controls

| Action | Switch controller | Keyboard P1 | Keyboard P2 |
| --- | --- | --- | --- |
| Move / crouch / drop through | Left stick or D-pad | `WASD` | Arrows |
| Jump (hold for full hop, tap for short hop; again in the air) | `X` / `Y`, or flick the stick up | `Space` or `W` | `Right Shift` or `Up` |
| Attack: jab, tilts, dash attack, aerials | `A` (+ direction) | `F` | `K` |
| Smash attack (hold to charge) | Right stick, or flick the stick + `A` | `T` + direction | `P` + direction |
| Special: neutral, side, up (recovery), down | `B` + direction | `G` | `L` |
| Shield; + flick to roll or spot dodge; in the air, air dodge | `ZL` / `ZR` | `H` | `;` |
| Grab, then a direction to throw (attack to pummel) | `L` / `R`, or shield + `A` | `R` | `O` |
| Pause | `+` | `Enter` | |

Pair the Switch Pro Controllers or Joy-Cons with the computer over Bluetooth (or plug in by USB), then press any button so the browser sees them. The first controller is P1, the second P2. On the fighter screen, P2's shield button (or `C`) switches P2 to a CPU opponent. Backquote shows frame time and input latency.

## How it stays responsive

- The simulation runs at a fixed 60 Hz, separate from rendering, and is deterministic.
- Controllers are polled in the same frame the simulation reads them, so a press is at most one frame old.
- Every button press is buffered for 7 frames: an input made slightly early during landing lag, hitstun or another move comes out on the first possible frame.
- Jump squat is 3 frames for every fighter; releasing jump inside it gives a short hop.
- Hits freeze both fighters for a few frames (hitstop) in proportion to damage; inputs keep buffering during it.
- Aerials have landing lag that is skipped if the move has finished (auto-cancel).
- No post-processing passes and a low-latency canvas, so a frame is on screen as soon as it is drawn.

## Accounts and match stats

Starfall Brawl is a public [Cozy App](../../docs/apps/COZY-APP.md) at `https://starfall-brawl.cozycommons.dev`.
Anyone can play without an account. The game runs entirely in the browser and plays the same offline.

Players who sign in from the menu also save each finished match. The page sends the two fighters, the winner,
the CPU level, the stage and the length once. If that fails, the menu says the last match was not saved and
play goes on. These are results the browser reports, so treat the stats as casual.

The length is simulated time, like the match timer on screen: it leaves out the countdown, pauses and the short
freeze on every hit, so it is a little less than real time.

Each report names the account the page was opened for. If another tab has since changed accounts, the Worker
answers 409, the match is dropped, and the page checks again who is signed in.

| Route | Access | What it does |
| --- | --- | --- |
| `GET /health` | Anyone | Checks the Worker |
| `GET /api/starfall/health` | Anyone | Returns the signed-in user ID and role, or `null` and `public` |
| `GET /api/starfall/stats` | Anyone | Matches played, appearances and wins per fighter, and the latest 20 matches |
| `POST /api/starfall/matches` | Signed-in players | Records one match, up to 30 per player in 10 minutes and 1 KiB each |

One SQLite Durable Object (`StarfallDO`) keeps the latest 500 matches and running totals per fighter. A CPU
opponent counts as an appearance for its fighter. Matches are stored without a user ID. The rate limit keeps
user IDs in a separate table and clears expired ones when the next match is recorded.

## Develop

```
npm ci --ignore-scripts
npm run dev            # play locally, without the API
npm test               # simulation, input, account and Worker tests
npm run deploy:check   # typecheck, all tests and the production build in dist/
npm run build          # production build and a Wrangler dry run
node scripts/botmatch.mjs 5   # CPU-vs-CPU balance run
```

Merging to `main` deploys the Worker. The [edge manifest](../../infra/apps/edge/apps.json) registers the app, and
the [edge Worker config](../../infra/apps/edge/wrangler.jsonc) supplies its domain and service binding.
`Cozy Commons Apps Pilot` in Coolify must also deploy the same revision: on startup it reads the manifest and
registers the app as public at `apps.cozycommons.dev`. The deployment workflow waits for that before it deploys
the edge Worker, so the domain does not work until then. See [Apps hosting](../../docs/apps/HOSTING.md).
three.js and the game are static assets, so they do not count toward the Worker size limit.
