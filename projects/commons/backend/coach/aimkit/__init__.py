"""Game-agnostic aim analysis.

`model` is the only thing the engine reads: shots, head samples, hits and kills in metres,
seconds and degrees. `spray` turns them into per-bullet rows and per-player numbers. Each game
has a small adapter that converts its own data and keeps its unit and recoil quirks:

- `valorant`: Cozy Coach replay documents plus match metadata.
- `cs2`: Counter-Strike 2 demos (.dem) through demoparser2, which only `cs2.read_demo` imports;
  it also writes rounds for the 3D viewer and has a CLI (`python -m aimkit.cs2`).

Stdlib only, so the server can import it.
"""
