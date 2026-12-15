# Check a recorded floor

Run from `projects/coach-client/studio` against an imported replay and its private map directory.

```sh
uv run --no-project --python 3.12 --with "numpy>=1.24,<2" --with "embreex>=2.17,<3" python -m geometry.fidelity "<recording>.json.gz" --geometry "<data>/geometry"
```

The audit compares collision support and drawn floor height at fixed controls and sampled player positions. `raw_candidates` counts suspected gaps before any verified repairs. `current_candidates` counts those remaining. `inspect` gives locations and round times to check in the viewer. Jumps and moving platforms can look like gaps, so inspect the reported frame before changing geometry.

For Bind, the viewer restores verified stair placements and two Hookah surfaces from the installed package. A changed scene or triangle range invalidates the corresponding repair. The audit exits with an error when no sampled cells have collision support or a fixed control fails.
