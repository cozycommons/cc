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

## Develop

```
npm install
npm run dev      # play locally
npm test         # simulation and input tests
npm run build    # production build in dist/
node scripts/botmatch.mjs 5   # CPU-vs-CPU balance run
```
