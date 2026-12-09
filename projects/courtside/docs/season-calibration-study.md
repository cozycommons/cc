# Season calibration study pipeline (TUNE)

Research-only candidate development on the private Sleeper 2025 TUNE split.
Scoring math and the frozen verdict rule live in `season_calibration.py` and
[the decision rule](season-calibration-decision-rule.md). This pipeline stores
draws, adapts them to that row contract and tabulates. **No results, fitted
values or private paths belong in git, PRs or logs.**

## Draw store

`season_calibration_draws.py` writes one gzip file per league forecast origin:
a JSON header line, then float64 blocks. For every arm it keeps

- each future regular-season matchup's trial-aligned margin draws (a − b) and
  the actual margin, or null when either side is unknown;
- each team's trial-aligned ROS win samples, its validity and actual ROS wins;
- each team-week's draw mean, SD and signed point error (mean − actual).

Files are created atomically and exclusively, mode 600, with a payload SHA-256.
`score` rescores a stored arm exactly like `season_replay.score_horizon`; the
private runner refuses to checkpoint an origin unless every row matches.

## Runs

The private runner sits beside `tune_replay.py` and reuses its world, seed,
trials and native simulations. Arms are season-v1, native season-v2 and a 2×2
ablation on v2 means: replacement pool on/off × the frozen synthetic 2024–25
variance scale on/off. Scale arms rescale the native draws; no TUNE parameter
is fitted. The spec is frozen before any performance computation. Origins
checkpoint individually, so `--resume` continues a run with an unchanged spec.
Before aggregating, the v1, v2 and challenger rows and every origin audit must
equal the earlier baseline checkpoints byte for byte after JSON parsing.

`season_calibration_study.py` streams stored origins into per-row
probabilities, team-week errors and ROS PIT/coverage, then reports per horizon
and arm: Murphy decomposition, a calibrated-outcome reliability reference, log
loss, reliability curves, ROS PIT deciles and fractional 80% coverage, and
signed points bias. Phase 1 runs every 2×2 effect, the scale interaction and
each v2-means arm against season-v1 and native v2 through
`paired_difference_interval`. The study driver freezes its spec, the decision
rule hash and code hashes before scoring. The cross-fitted dispersion step runs
only under the frozen trigger in `dispersion_trigger`.

Step 3 freezes its own spec before fitting. `cross_fit_scale` supplies
out-of-fold probabilities; `crossfit_teams` scores ROS PIT/coverage with each
league's held-out fold scale and the phase-0 uniforms. Candidate definitions
are frozen before any all-TUNE refit. `refit_scale` runs `cross_fit_scale`
with a sentinel league in an otherwise empty fold, so the refit uses the
module's exact grid, bands, objective and tie-break; a test checks it against
a brute-force grid search. Frozen candidates record code, runner, input and
decision-rule hashes; their private parameters stay beside them, outside git.

## Boundaries

Reached: these private research files only. Unreached: season-v1 and the live
season-v2 shadow, trade odds and gates, matchup forecasts, lineups, Radar,
pickups, jobs, launchd, the server, `publish.py` and the public snapshot. TEST
stays sealed with zero looks; neither its archive, keychain secret nor
`heldout-2026.json` is an input. TUNE results are diagnostics for candidate
development, not a verdict, promotion credit or transaction authority.
