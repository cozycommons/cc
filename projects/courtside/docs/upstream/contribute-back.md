# ESPN contribute-back proposals

The owner approved publishing the four small generic fixes on 2026-11-04. Their
public PRs use the exact prepared diffs, titles, descriptions and destinations.
All four merged on 2026-11-05. The two unpublished proposals were rebuilt on CC main on 2026-11-28, with a third (standalone drops) added.

- **Add a durable, policy-free ESPN GET gateway** (with refresh reads): merged as [CC #244](https://github.com/cozycommons/cc/pull/244) on 2026-11-07 with owner approval; the owner waived CC's adversarial review.
- **Keep incumbents starting when a locked replacement cannot move**: [CC #234](https://github.com/cozycommons/cc/pull/234), merged 2026-11-05. [Exact diff](/Users/you/worktrees/cozy-commons/espn-preserve-locked-starts/.local-review/upstream.diff); [publication brief](/Users/you/worktrees/cozy-commons/espn-preserve-locked-starts/.local-review/proposal.md).
- **Scrub provider failures before ESPN errors reach logs or callers**: [CC #235](https://github.com/cozycommons/cc/pull/235), merged 2026-11-05. [Exact diff](/Users/you/worktrees/cozy-commons/espn-failure-scrubbing/.local-review/upstream.diff); [publication brief](/Users/you/worktrees/cozy-commons/espn-failure-scrubbing/.local-review/proposal.md).
- **Preserve full league settings when roster views truncate them**: [CC #232](https://github.com/cozycommons/cc/pull/232), merged 2026-11-05. [Exact diff](/Users/you/worktrees/cozy-commons/espn-full-settings/.local-review/upstream.diff); [publication brief](/Users/you/worktrees/cozy-commons/espn-full-settings/.local-review/proposal.md).
- **Normalize ESPN acquisition counters and game-day add caps**: unpublished, awaiting approval. Branch `contribute/espn-acquisition-counter-v2` in `~/worktrees/cozy-commons/espn-acquisition-counter-v2`, rebuilt from current Courtside on 2026-11-28 (the 11-04 diff predates the game-day fix).
- **Paginated read-only activity, available-player and waiver feeds**: unpublished, awaiting approval. Branch `contribute/espn-read-feeds` in `~/worktrees/cozy-commons/espn-read-feeds`.
- **Send standalone drops as ROSTER, the way ESPN's web app does**: unpublished, awaiting approval. Branch `contribute/espn-drop-roster-body` in `~/worktrees/cozy-commons/espn-drop-roster-body`; also lets CC's reconcile match the ROSTER transaction ESPN records.
- **Read trend snapshots from bounded league-kona responses**: [CC #233](https://github.com/cozycommons/cc/pull/233), merged 2026-11-05. [Exact diff](/Users/you/worktrees/cozy-commons/espn-bounded-league-snapshot/.local-review/upstream.diff); [publication brief](/Users/you/worktrees/cozy-commons/espn-bounded-league-snapshot/.local-review/proposal.md).

The 80% schedule-overlap gate already exists in CC. The gateway and counter
proposals are standalone primitives; caller integration is not enabled. None of
the contributions contains forecasts, autopilot code, policy defaults, private
model values, league records or credentials. The pending Courtside roster-swap
closure port and proposed halt-clearing guard fix remain unapproved and unchanged.
