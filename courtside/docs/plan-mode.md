# Approved-plan execution

The owner can approve an exact week path for autopilot to execute one step at a time. Approval works
in `shadow` or `live` mode without the live-readiness gate. All transaction guards still apply.

## Approve, inspect and cancel

`courtside autopilot --approve-plan` gathers fresh data and prints dates, add/drop names and the total
matchup gain from the same add-path build used by scheduled runs. Preview runs collection against an
in-memory copy of the store, so it saves nothing and submits nothing.

`courtside autopilot --approve-plan --confirm` saves the freshly printed path as one approval per
account. This is an owner authorization of those exact swaps. `--account` selects the account.
The preference `approved_plan:{account_id}` records season, matchup, approval time, the plan capture's
time and scoring period, matchup end date, total gain and steps with pending/done/skipped status.

`courtside autopilot --status` shows the approval and step statuses for the connected account.
`courtside autopilot --cancel-plan` clears it. Mode off and the kill switch also expire approval;
resuming does not restore it. Approval expires after its matchup. A missed date becomes skipped;
a later step remains pending and must independently match the fresh first step.

## Each scheduled run

The free-move lane runs first. If it acts, the run ends without a plan swap. Otherwise autopilot
requires a pending step for today's Pacific scoring date, the current matchup, and an identical
add id and drop id in the fresh decision. A different add, different drop, extra step or no step
today submits nothing. There is no fallback to ordinary live execution while approval exists.

Every live guard applies, including hold lists and pins, rotating-spot protections, pundit/shop
holds, ACTIVE free agents, fraud blocks, owner denies, acquisition reserve, lock, daily cap,
no re-adds, no retries, no same-day drops and unresolved-transaction halts. Unlike ordinary shadow,
plan execution requires sufficient FA-bias history. An approval never changes projections or bars.

Matching steps reuse `_submit_live`, including the shared transaction lock, fresh counter and final
pre-POST gate. That gate also checks that approval has not changed or been cancelled. A step becomes
done only after the existing independent ESPN reread verifies the swap. Unknown outcomes halt
exactly as in ordinary live execution; there is no automatic retry.

A successful run journals `plan_swap`. Its intent counts toward the live daily cap and re-add bans,
and the run is excluded from shadow readiness. `autopilot_push.py` sends the verified add/drop names
once through its existing journal delivery. Changed or blocked runs journal `plan_step_changed`
(or the existing live failure status) and page once per Pacific day through the normal notifier,
with approved and fresh names only. Their journal pushes are suppressed to avoid duplicate pages.

A day with no approved step and no fresh step, or whose step already ran, pages nothing. With no approved step today and no fresh step, the run keeps its ordinary status (a planner `hold`), not `plan_step_changed` (2026-11-14). Errors and
halts keep their own pushes and the halt alert; an approved plan never mutes them.


## Keep-cost planning (owner, 2026-11-10)

Owner: “You want to price holds in terms of priority”, then “Go”.
[keep-cost-v1](keep-cost.md) splits absolute `never_drop` protections from
priced soft holds in add-path-v1.4 (hold-list holds absolute since holds-absolute-v1, 2026-11-22, so a fresh plan proposes no hold cut). Exact approved plan steps may drop soft holds;
unattended swaps retain every existing hold, rotating-spot and execution guard,
plus a per-matchup `--risk-budget POINTS` (default 0). Guarded holds, owner pins,
injury/IR, same-day adds and locks remain absolute. `holds` lists keep costs;
release opportunity costs are now shown only for owner pins.
