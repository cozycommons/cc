# Tape

[Tape](https://cozycommons.dev/tape) is a film room for VALORANT, CS:GO and CS2. Cozy Commons supplies accounts, hosting, access checks and sharing. The Tape interface and playback controls live in [the viewer](../projects/commons/web/src/coach). The old `/coach` links and API names remain valid.

## Watch a recording

Open [Public replays](https://cozycommons.dev/tape/public) to browse players with or without a Commons account. When signed in, **My Tape** returns to your own recordings. **Share Profile** copies a link to your public library for the selected game. **Share** on a recording copies a direct link to it. Use **Share** in the player to include the current round, time and study view.

Start with the question above the recording. Choose **Match view** for the full round, **Study** for a duel, or **Sandbox** to try a throw on an installed VALORANT map. A missing map is identified in the library. The Maps tab links to the latest recording on each installed map.

Study opens the first tracked duel when the recording supplies fight locations. A link with a round or clip opens that exact selection. Watch the approach before comparing aim, movement, utility and the opponent’s view. When a flash was thrown elsewhere in the round, Utility offers that throw separately.

Amber shows the recorded approach or throw. Green shows an alternative. The movement ghost stops half a metre earlier along the same path. It illustrates a different stopping point. Its guide line alone cannot establish visibility. A flash preview can use the release in the recording to calibrate a throw of the same type. A different throw remains a simulation. A warning interval estimates what could be seen, never what somebody actually noticed.

## How the pieces fit

| Component | What it owns |
| --- | --- |
| [Commons web](../projects/commons/web/src/coach) | Replay and map selection, profiles, notes, access-aware links and the film room |
| [Player](../projects/commons/web/src/coach/engine) | The timeline, round slicing, camera, study views, 3D scene loading, utility visualization and Source adapter |
| [Commons API](../projects/commons/backend/coach) | Recording permissions, analysis, map packages, placement checks, flash simulation and comparison |
| [Local tools](../projects/coach-client) | Demo conversion, a read-only Source node and the Tape Client app for private analysis |
| [Local web build](../projects/commons/web/tape-local) | Mounts the same player against local endpoints. The Source naming controls live here. |

The cloud player requests only the selected recording and permitted package through `coachBridge.js`. It can also read Source rounds from a configured local node. The Tape Client uses a same-origin adapter and builds the same React and Three.js viewer with `npm --prefix projects/commons/web run build:tape-local`. It imports the public Python analysis code directly. The [Source round contract](../projects/coach-client/app/replay-round.md) includes the existing embed commands, asset identifiers and coordinate system.

## What stays private

The repository holds the viewer, exporters, simulator, analysis code and tests. Game archives, extracted maps, models, archive keys, private recordings and personal profiles stay outside Git. Importing a recording locally does not publish it. The read-only node serves Source assets and the player. The Tape Client also has write routes, so run it locally. Use [the setup guide](../projects/coach-client/README.md) for exact commands.

Map packages and recordings have independent versions. The Bind viewer checks scene and collision data before restoring missing cover. Its derived display metadata uses a separate cache key so the original package stays unchanged. [Floor checks](../projects/coach-client/app/geometry/FIDELITY.md) compare geometry with samples from a recording.

## What to verify next

- Check more recorded throws against the predicted flight, particularly unusual bounces. Keep the miss distance visible when the model is uncertain.
- Check new map versions against the same floor controls and recorded paths before carrying a repair forward.
- Compare recorded and simulated views with real clips on a phone. Watch for a throw that leaves the screen, a confusing pause or a lesson that starts without its setup.
