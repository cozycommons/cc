# Free moves (the owner, 2026-11-09)

## Permutations and pager flow

The free route preserves every incumbent. The placeholder earns only legal credited starts before
reactivation. Reactivation drops that placeholder, so its later starts are not counted as gains.
Paid swaps keep every existing guard and require their separate authorization.

| Situation | Engine plan | Automatic execution contract | Push |
| --- | --- | --- | --- |
| Active roster full, OUT and IR eligible, IR empty | Move OUT player to IR; add best ACTIVE FREEAGENT playing today who fills an empty legal start; no drop | Current scoring period, before lock, fresh budget/reserve check | Done: Zion → IR, added X (fills SF today). Back Wed: X will be dropped to reactivate him. |
| Healthy IR occupant, another OUT | Swap occupant and OUT player; no acquisition | Pure lineup move, preview and reread | Activate X; Zion → IR. No add needed. |
| OUT IR occupant, another OUT | IR occupied; retain paid planner | No free add | Free move blocked: IR is occupied. Paid fill needs a drop. |
| DAY_TO_DAY | Never place in IR | None in free lane | Free move blocked: DAY_TO_DAY is not eligible for this lane. |
| Several OUT, one IR slot | Rank finite return dates by days out, then value, then id; unknown return requires review | At most one add per OUT player per absence | Names chosen player and return date, or unknown-return blocker |
| No healthy available player playing today | No free fill | None | Free move blocked: no healthy free agent fills an empty start today. |
| No adds / reserve reached / unverified counter | No add | None | Free move blocked: no adds remaining / acquisition reserve / counter unverified. |
| After lock | Conditional next-day IR route; never submit future-period IR | Morning job re-plans in current period | Free move blocked: roster locked; recheck tomorrow morning. |
| Return day, healthy IR player has a game | Drop only recorded placeholder and reactivate | Same move lifecycle, shared lock and rereads; before lock | Done: dropped X, reactivated Zion. |
| Placeholder outranks weakest unheld player, is held/pinned, or was added today | Retain incumbent and placeholder pending owner's call | No automatic drop | Zion needs activation today; keep X or drop X? Owner decision required. |
| Pending waiver / same-day acquisition | Fresh roster and counter determine capacity; pending claim is never edited; same-day acquisition is never dropped | Abort if claim changes roster between decision and submission | Free move blocked: roster changed; re-plan. |
| Position limit or no eligible empty slot | Reject candidate using legal-slot matching and roster position limits | None for rejected candidate | Free move blocked: no healthy free agent fills an empty legal start today. |

## Owner authorization (verbatim definition)

Owner: The owner, 2026-11-09: "auto approve FREE moves".

- **Trigger:** a rostered player listed ESPN OUT (not DAY_TO_DAY) and IR-eligible, with the IR slot empty, on the current scoring period before its lock.
- **Move:** a lineup move to IR (already authorized), then one add with no drop. The add must be an ACTIVE free agent (FREEAGENT status, not on waivers) with a game today who fills a start the engine counts as otherwise empty. Never a re-add of a player we dropped, never owner-denied, never fraud-blocked.
- **Budget:** only while adds remaining after this one stay at or above add-path's reserve. Verify on the fresh counter right before the POST.
- **Limit:** one free add per OUT player per absence.
- **Return:** dropping only the lane's own placeholder to reactivate the returning player, under the rule in deliverable 1.
- **Safety:** the shared transaction lock and journal, halt on any unknown outcome, reread ESPN after every step.
- **Switch:** `courtside autopilot --free-moves on|off`, default on. Off is the rollback.
- **Never:** drop any other player, touch a hold or pin, or act after lock.

## Delivery status

The free lane executes with `autopilot --free-moves on` (default), even when paid swaps
are shadow. `--free-moves off` rolls back the lane; `--mode off` disables the whole job.
A coordination gate prevents execution before 2026-11-10 09:00 PT. No transaction was
run during implementation. No pending waiver is edited.

`autopilot_live.py` alone owns the lane's transaction calls: `transaction_lock`,
`_run_swap` (the lock-held implementation behind `swap`) and
`EspnClient.post_lineup_transaction`. The CLI retains its existing roster-swap import.
No module or dependency was added to the execution closure.

The shared lock spans IR placement, verified reread, add-only and verified reread.
Return cleanup drops only the recorded placeholder, verifies, then activates to the
newly empty bench spot and verifies again. Each POST rechecks the open lock, period,
config, protections, roster and fresh counter/reserve. Lifecycle phases are committed
in `free_move_absences:<account>` and appended to `swap_events`; a crash, refusal or
unknown outcome leaves an unfinished phase and halts instead of retrying. Inspect
ESPN, the swap journal and the absence preference before owner reconciliation.
Resuming autopilot alone does not clear an unfinished absence.

An occupied IR slot never causes another fill. A manual placeholder is adopted only
when one verified add-only journal event follows a verified IR lineup run on the same
Pacific day and both players remain rostered. Without that evidence the IR player is an
ordinary stash, not this lane's absence: the lane steps aside, the paid path runs under its
own guards, and the out-starter job pages his return (owner 2026-11-09; before this an
unrecognized IR player stopped every run with an owner page).
The Tuesday Zion/Wiggins owner CLI sequence meets this evidence contract if verified.
A closed absence can be reused only after a fresh healthy observation outside IR.

## Escalation (the owner, 2026-11-09)

The five-minute out-starter job pages immediately when the hole, injury evidence or proposed action
changes. An unresolved hole repeats every 30 minutes above two hours to lock, every 15 minutes
in the last two hours and every five minutes in the last 30 minutes. At ten minutes it sends a
last call. Priority is high, then urgent in the last 30 minutes. Each repeat keeps the ESPN link,
preview command and minutes left. A resolved hole closes once with Done; a deadline closes once
with Lock passed, start lost. Stale snapshots are unknown, not resolution. Eastern quiet hours
are midnight to 8 AM, except a lock before 8 AM. No private gains, bars or journal reasons enter pushes.

Return-day owner calls use the same cadence. When the guarded planner has no step, the pager
uses display-only whatif to price a legal paid fill, excluding owner protections and naming the
long-term cost in plain words. Exact private values stay in Courtside. A protected roster is not permission to select a cut.

## Incident log

| Evidence supplied by owner | Permutation | Replay constraint |
| --- | --- | --- |
| Nov 6, Johnson OUT, 3 empty, 22:09Z | IR occupied by OUT Murray; paid path | Archived plan/pool lack full corrected roster and clock |
| Nov 7, Johnson OUT, 4 empty, 08:04Z | IR occupied by OUT Murray; paid path | Same; first push was overnight ET |
| Nov 8, nobody OUT, 4 empty | Paid fill for empty starts | No full historical Radar capture retained |
| Nov 9 morning, nobody OUT, 2–3 empty | Paid fill for empty starts | No full historical Radar capture retained |
| Nov 9, Zion OUT, 3 empty, 21:52Z | IR empty; free IR-plus-add | No full historical Radar capture retained |

The archives retain add-path outputs, free-agent projections and season replays, but not the full
Radar roster with corrected card values, eligibility, locks and acquisition timing at these five
incident times. Recovered starts and points are unknown; the replay tool refuses to invent them.

## Tuesday sanity check and fallback

A read-only conditional run on the saved 2026-11-10T03:59Z cards, rebuilt for Tuesday
08:05 PT with cleared stale lock flags, selected Andrew Wiggins for Zion's open IR route.
The engine credited 20.95 points on Tuesday and no placeholder points on/after Zion's
11/11 return date. This is conditional planning, not fresh ESPN verification, and did
not simulate a winning Green/Edey claim. The claim remains untouched.

The coordinated 08:15 PT manual task precedes the executor's 09:00 PT start.
The executor adopts its verified journal evidence or steps aside; it never repeats the fill.
The planner's separate IR-occupant/OUT lineup exchange remains a manual proposal.

## Whole-matchup paths and expiring protection

Owner, 2026-11-09: all moves are judged in the context of the week. The IR slot and
stream slot now compete inside add-path's bounded path search on one acquisition
budget. The lane executes only the first step, only if that step is free and current.
`plan.path_steps` is the complete ordered path; `plan.steps` retains the paired-swap
projection for existing consumers, and `plan.free_steps` names the free opening.

Return-day paths either release the lane's holder or propose releasing a legal stream
holder to retain it. The latter always needs an owner decision. Reactivation compares
whole-matchup paths too; automatic cleanup still drops only its own placeholder, and
only if the documented protection/rank rules permit it. Replacing a placeholder in a
separate paid swap does not authorize cleanup of another player; missing lineage pages.

Only protection expiry already present in captured evidence is forecast. `drop_after`
marks a conditional stream slot; the planned drop cannot precede expiry or cross that
date's first tip. Execution recomputes current protections. Pins, guarded holds and shop
holds never disappear merely because a pundit hold expired. Stream status overrides none
of them. Edey's captured hold expires Tuesday 2026-11-10 at 08:22 PT. Gafford's remains
protected through November 15 (13:17 PT); its expiry is after that day's first tip in the
saved calendar, so it supplies no stream capacity in this path.

## Saved-snapshot replay, 2026-11-10T04:07:42Z

Radar previously fell back to a stale hold list because today's roster-lock flags
excluded the free agents used to compute its replacement bar. Next-day hold computation
now ignores those pool flags; execution cards retain them. Fresh values alone still
leave 13 holds. Conditional expiry gives Edey's slot to the week search after 08:22 PT.

Replaying the saved cards, cached raw ESPN inputs, seven cached scoreboards and as-of
local evidence produced the following bounded estimates, with no main-search truncation (the without-top-target sensitivity exhausted its budget):

| Path | Matchup gain | Tuesday free fill |
| --- | ---: | --- |
| Original saved plan | 0.00 | None |
| Whole-week selected path | +65.58 | Scoot Henderson |
| Force greedy Wiggins first, then optimize the week | +59.71 | Andrew Wiggins (+20.95 Tuesday alone) |

Selected conditional sequence: Tuesday Zion → IR / Scoot add-only; after 08:22 Tuesday,
Kuzma for Edey; Thursday Oso for Kuzma; Saturday Wiggins for Oso; Sunday Monk for Wiggins.
Scoot is released on Zion's Wednesday return. Five adds share the six remaining, with
one left unused. Starting with Wiggins loses the option to acquire him on Saturday under
the no-re-add rule. Nothing here authorizes a paid swap or changes the pending waiver.
Future health, availability and the waiver outcome can change the path; re-plan daily.

The separate 08:15 PT manual task still names Wiggins; this implementation does not edit
that task or execute it. From 09:00 PT the executor adopts its verified result or steps aside.

Pages may state the owner-requested total `+N this matchup`; per-game values, bars and
arbitrary journal reasons remain private. A missing week estimate is reported as unknown.

## Lineup after a free move (2026-11-13)

The lane leaves its add on the bench. `courtside autopilot` (`cli.autopilot_run`) therefore applies
today's lineup immediately after any `free_move_ok` or verified swap (`courtside swap --apply` does the same for a same-day swap) and reports it as `lineup` beside the run. On
2026-11-13 a fill verified 20 minutes before the lock; the next scheduled auto-lineup run fell inside its
15-minute tip margin and the placeholder's start was lost. A lineup failure leaves the verified move standing.
