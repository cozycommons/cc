# Pullable ESPN fork

Keep a real Git fork on a separate, private `vendor/espn` branch, with its tree
rooted at CC's ESPN directory. Prepare upstream merges in isolated worktrees and
apply only the reviewed result to Courtside as normal small commits. This keeps
vendor ancestry out of main's rebase merges. A native subtree merge into main
would put vendor commits into the PR's rebase history. A package/submodule would
replace adapted code instead of merging it; whole-repository merges would pull
in unrelated CC applications.

CC's source fork point is `c4c2c4c`, subtree split `0e16d3d`. The reviewed
checkpoint is CC `271030b`, split `da0f763`. The bootstrap fork commit has that
split as its parent and the committed Courtside ESPN tree, retaining local
adaptations and deleting CC-only modules. The ledger still distinguishes review
from delivery: a pending guard port remains pending even when ancestry exists.

## Pulling

On a clean Courtside feature worktree:

```sh
python3 scripts/pull_espn_upstream.py --worktree ~/worktrees/courtside/espn-pull-next
```

The script fetches `cozy/main`, produces its deterministic ESPN-only subtree
split, and seeds a private fork branch from Courtside's current committed ESPN
tree. Git prepares an uncommitted normal three-way merge in the new worktree.
Courtside-only files survive. CC-only modules remain deleted, including new
modules, until explicitly reviewed for adaptation. Shared-file conflicts remain
unresolved. The script prints the seed SHA; it never pushes, updates the ledger,
resolves shared conflicts or changes the Courtside checkout.

Review every new upstream commit and merge conflict, update the ledger, and run
proportional tests plus read-only real-data smoke. After committing the resolved
fork merge, prepare the exact patch from the printed seed to that merge:

```sh
git -C ~/worktrees/courtside/espn-pull-next diff --binary SEED_SHA HEAD > /tmp/espn-pull.patch
git apply --check --directory=backend/espn /tmp/espn-pull.patch
git apply --directory=backend/espn /tmp/espn-pull.patch
```

Inspect that patch before applying it. Courtside's checkout must still match the
seeded source; `git apply --check` rejects drift. Credit upstream authors/PRs in
normal Courtside commits and run its guard checks. After delivery, advance the
local `vendor/espn` ref to the reviewed fork merge and update `espn-fork.json`'s
upstream and split checkpoints. Record the fork SHA in the ledger. Never advance
readiness or transaction authorization merely because Git merged successfully.

The shared conflict surface is four heavily adapted files: `espn_client.py`,
`lineup.py`, `scoreboard.py`, `__init__.py`. Deleted framework modules can cause
modify/delete conflicts; the script retains their deletion. This provides real
merge bases and incremental pulls at the cost of an explicit reviewed-patch
step into main. It does not promise conflict-free pulls.

## Privacy and rollback

The `cozy` remote has an upstream HTTPS fetch URL and an unusable `no-push://`
push URL; the script reinstates the restriction. No export or subtree push is
provided. The fork includes private swap/guard code and must never be pushed to
CC. Contributions use separate CC worktrees and the owner-approved exact diffs.
The push URL is a convenience guard, not permission to publish by another route.
Only the private Courtside `origin` may hold the vendor fork if it is backed up.

Abort a prepared merge in its isolated worktree with `git merge --abort`.
Removing that task worktree/ref and the local `cozy` remote disables the workflow;
Courtside main and runtime data are unchanged. Tests with real synthetic Git
repositories prove clean merges, shared-file conflicts, local-only preservation,
CC-only deletion and complete abort.
