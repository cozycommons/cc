# Tape Architecture (Canonical Monorepo)

**Tape** (`/tape`, with `/coach` maintained as a permanent backwards-compatible alias) is Cozy Commons' open-book 3D FPS film room, flash-physics simulator, and multi-game replay engine inside `cozycommons/cc`.

## Core Principles

1. **Single Canonical Monorepo (`cozycommons/cc`)** — One 3D replay core (`projects/commons/web/src/coach/engine/`), one Cozy Wabi Dark Espresso 3D studio, one observer HUD (`#gotv` 5v5 roster + tactical minimap), and per-game adapters (`valorant.js`, `cs2-viewer.js`, `csgo-models.js`, `source-camera.js`).
2. **Build in Public, Zero Copyrighted Assets in Git** — All engine code, shaders, IK solvers, UI, and tests live publicly in `cozycommons/cc`. Game binaries, `.vpk`/`.pak` files, extracted `.glb` maps, and player models never enter the repository.
3. **Hybrid Serving (VPS Open Book + Local / Tailnet Node)**:
   - **VPS Open Book (`https://cozycommons.dev/tape`)**: Lightweight VALORANT replays, Cozy Commons person profiles (`?player=Matt%20Ho`), multi-account POV locking, Fight Study, Flash Lab, and direct share links — zero sign-in wall for friends.
   - **Local / Tailnet Node (`projects/coach-client/tape_local.py`)**: Heavy CS:GO / CS2 baked-lightmap BSP `.glb` maps, 3D skyboxes, rigged GLB player/weapon skeletons, multi-level radars, and local `viewer-rounds/*.json` stream directly from the user's PC or Tailnet box into the exact same Tape 3D viewer via `coachBridge.js`.

## Data Flow

```text
Browser (https://cozycommons.dev/tape)
  ├── VALORANT (VPS Open Book)
  │     └── coachBridge.js -> api.cozycommons.dev/coach/* + Cache API SSD cache
  └── CS:GO / CS2 (Local / Tailnet Node)
        └── coachBridge.js -> http://127.0.0.1:8765 (or Tailnet) /api/{viewer-rounds,csgo-maps,cs2-maps,csgo-models,csgo-radar}
```

## Key Engine Modules (`projects/commons/web/src/coach/engine/`)

| Module | Role |
|---|---|
| `replay-core.js` | Shared Three.js WebGL playback engine, camera rig, POV/observer controls, timeline, and rendering loop |
| `observer-hud.js` | Shared 5v5 `#gotv` broadcast roster (`1–0` hotkeys), kill feed, spike/bomb status, and multi-level 2D radar |
| `coachBridge.js` | Unified fetch bridge routing VALORANT calls to Cozy Commons API and CS:GO/CS2 calls to a configured Local/Tailnet node |
| `valorant.js` / `valorant-map.js` | VALORANT replay adapter, per-map sky palettes, volumetric utility & combat VFX |
| `cs2-viewer.js` | Source/CS:GO/CS2 adapter: BSP baked lightmaps, 3D skybox (`biden:sky-world`), surface detail maps, and Source grenade/C4 effects |
| `csgo-models.js` | Rigged GLB player/weapon loader with `SkeletonUtils.clone`, 2-bone IK limbs, and first-person `mergeArms` |
| `source-camera.js` | Source engine camera coordinate & 4:3 horizontal FOV converter |
| `fight-study.js` / `flash-lab.js` | Focused duel breakdown and 3D bounce/blind flash physics studio |
