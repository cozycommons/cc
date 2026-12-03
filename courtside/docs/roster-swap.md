# Owner-only free-agent transactions

`courtside swap` previews by default. After approving the exact players, repeat
with `--apply` to submit. This is an interactive CLI or explicit Python operation;
never wire it into a server, another scheduled job, or public snapshot. Waiver
claims have their own owner CLI ([below](#waiver-claims)); trades are unsupported. No
credentials are included in results or audit events.

**Autopilot exception (the owner, 2026-11-03).** The `courtside autopilot` job is the
one scheduled caller: in `live` mode it may submit one-for-one free-agent swaps
without a per-swap yes, only under its guards (hold list, ACTIVE free agents,
acquisitions and reserve, minimum gain with the 80% sensitivity, open lock, one
per run and per day, no re-adds or retries, halt on any unresolved outcome). Its
default is `shadow`. Scope, thresholds and halts: [autopilot](autopilot.md). This
CLI path and its explicit-yes rule are unchanged.

```sh
courtside swap --add 'Player Full Name' --drop 'Roster Full Name'
courtside swap --add 'Player Full Name'  # requires an open healthy roster spot
courtside swap --drop 'Roster Full Name'
courtside swap-history                 # read-only local audit events
```

## After the lock: next-day mode

`courtside swap --add NAME --drop NAME --next-day` is the owner's explicit mode for
after today's roster lock. The preview adds `effective`: the next scoring period, its
date and the note that today's roster stays as it is, so the dropped player's games
today still count and the added player scores from tomorrow. `--apply` adds the same
explicit yes, transaction lock, revalidation, acquisition checks and `swap_events`
journal as a same-day swap, and refuses unless:

- today's lock is `locked` (before the lock, use the same-day swap), and
- the current matchup's last day is known, from ESPN's daily calendar or the simulation's
  verified dated calendar. When the next day starts another matchup (Sunday night), an add
  also needs ESPN's counter for that matchup to show room (`next_matchup_room`: a verified
  count under its limit, a first add always fitting); an unreadable counter still refuses.
  Owner 2026-11-22: "let's not be blocked by our own
  guard, this is how we lose moves". The current matchup's counter is checked as for any add, and
- the lock's date, the Pacific date of the fresh read and, when ESPN dates them, the
  period's games all name the same day. The Pacific date is checked again just before
  the POST, so a run that crosses midnight is refused instead of targeting the wrong day.

What is verified and what is not: Cozy Commons recorded ESPN executing a FREEAGENT
move sent after the lock with the current `scoringPeriodId` and applying it from the
next period (`roster_edits.py`, 2026-10-30, edit `baefb882`). Next-day mode sends that
same body. A next-period `scoringPeriodId` has never been tried and is not used.
Courtside has not run it live. Because the move lands next period, the reread confirms
it on the next period's roster. A second read of today's roster records
`today_unchanged` (add absent, drop still present). If ESPN changed today's roster too,
the outcome is `verify_mismatch`, not `ok`: the move contradicts the next-day contract
and needs a look. First live use needs the owner's yes on the exact swap.
Autopilot never sets next-day mode and still requires an open lock.

**Tonight, for tomorrow (2026-11-06).** Overnight is when free agents go (Coulibaly, 9:59 PM).
After today's lock, Moves' Do it shows add-path's step for tomorrow as "Tonight, for tomorrow"
(status, Open in ESPN, Copy command with `--next-day`), and `courtside out-starter` sends one ntfy
push per day naming it ("Tomorrow: add X, drop Y", names only; `tomorrow_push.py`). ESPN's
rosterfix page takes its scoring period from the league's `status.transactionScoringPeriod`, not
the URL (read from ESPN's `rosterfix.js` bundle, 2026-11-06), and its confirmation reads "…added,
Effective {date}" when that period is not today, so the same add/drop link files the move for
tomorrow. Neither has been run live after a lock. Neither authorizes a move.

**Pending next-day swaps (2026-11-12).** Until midnight ESPN's current-period roster still lists the
dropped player, so Radar planned on it. Radar now overlays every journaled swap whose latest row is `ok`,
effective in a later scoring period, for our account (`pending_moves.py`): one read-only ESPN roster
read of the effective period supplies the incoming card (he has left the free-agent pool), and the
overlay applies only when that read shows the add on our roster and the drop gone. The incoming card
holds the spot from its effective date; the dropped player's card (`replaces`) holds it before then, so
his games today still count. `roster_review` and every planner fed from it (add-path, pickup rows,
whatif, next-week) see tomorrow's roster; `pending_next_day` lists the overlays, and roster watch
undoes them before comparing with ESPN. Unknown, failed, mismatched or still-submitting swaps never
overlay. The push and Do it stay silent for a date that already has a confirmed next-day swap (one
paid move a night) or whose drop is gone. A move filed through the ESPN link is not journaled and is
not overlaid. Autopilot plans from its own fresh reads, not this snapshot, acts only before the lock,
and the next morning `plan_swap` refuses a drop that is no longer on ESPN's roster before any POST.

## Waiver claims

Owner authorization, 2026-11-06: a claim on a player in ESPN's WAIVERS state. Owner CLI only
(`backend/espn/waiver_claim.py`; the CLI is its only importer, and the transaction boundary in
`tests/test_boundaries.py` keeps it out of the server, jobs, publish and autopilot). Autopilot never files claims. Each `--apply` needs
The owner's explicit yes on the exact claim (add and drop).

```sh
courtside waiver --add 'Naji Marshall' --drop 'Quentin Grimes'          # preview, read-only
courtside waiver --add 'Naji Marshall' --drop 'Quentin Grimes' --apply  # file the claim
courtside waiver --list                                                 # our pending claims
courtside waiver --cancel CLAIM_ID [--apply]                            # cancel one, preview first
```

The preview names the player, ESPN's clear time (`waiverProcessDate` plus the league's process
hour, as Radar's waiver clock), our priority (`waiverRank`), the drop, the league's waiver rules,
the matchup acquisition allowance and our pending claims. It refuses: a name that does not match
exactly one player; a player who is a free agent (use `courtside swap`), not on waivers or not
ACTIVE; FAAB leagues (bids are unsupported); a team ESPN has transaction-locked; missing
pending-transaction coverage; an exact duplicate pending claim; no drop without a verified open
non-IR spot; a used-up allowance; and any protected player as the drop. A guarded hold
or autopilot hold pin (`courtside autopilot --pin-hold`) is refused as the drop unless
the owner passes `--allow-held-drop`; the override is journaled. A player ESPN lists injured (OUT, DTD) is refused unless the owner
passes `--allow-injured` (owner 2026-11-15); he lands on the bench like any add and the
override is journaled. A used-up allowance is refused unless the owner passes `--next-matchup` (2026-11-15): the
claim processes after ESPN's rollover, and ESPN, not this tool, enforces the next matchup's count. There is no roster-lock check: a
claim processes when waivers run, not now. Apply additionally requires a verified allowance. The
add counts when the claim processes; an earlier claim or swap can use the allowance first, and a
claim processing in the next matchup is checked against this one's counter (unverified).

Apply holds the transaction lock shared with swaps and autopilot, revalidates everything on a
fresh read, journals an intent in `swap_events` (`kind: waiver_claim`), POSTs, then rereads
`mPendingTransactions`. `pending` means our pending WAIVER claim with that add and drop is there;
otherwise `verify_mismatch`; a network or ESPN error is `unknown`. Like swaps, an intent without a
pending outcome halts autopilot until resolved (`courtside autopilot --resume` after checking
ESPN). Cancel works the same way and records `cancelled` once the claim leaves the pending list.

Request shapes, copied from ESPN's own web app (fantasy.espn.com bundle: `addPlayers` and
`cancelWaiverClaim`, read 2026-11-06), POSTed to the same transactions endpoint as swaps:

```json
{"isLeagueManager": false, "teamId": 3, "type": "WAIVER", "memberId": "{SWID}",
 "scoringPeriodId": 18, "executionType": "EXECUTE", "bidAmount": null,
 "items": [{"playerId": {ADD_ID}, "type": "ADD", "toTeamId": 3},
           {"playerId": {DROP_ID}, "type": "DROP", "fromTeamId": 3}]}
{"isLeagueManager": false, "teamId": 3, "type": "WAIVER", "memberId": "{SWID}",
 "scoringPeriodId": 18, "executionType": "CANCEL", "relatedTransactionId": "<claim id>"}
```

`scoringPeriodId` is the league's `status.latestScoringPeriod`, as ESPN's app sends it. Cozy
Commons' unverified WAIVER body differs (`bidAmount: 0`, no `executionType`, items with team 0);
Courtside follows ESPN's app. **Verified live:** the read-only preview and `--list` against league
100001 (2026-11-06: Naji Marshall WAIVERS, clears 2026-11-07 16:00Z, priority 3, no pending
claims). **Not verified live:** ESPN's acceptance of either POST, its response, and the shape of a
pending WAIVER row in `mPendingTransactions` (parsed as `id`, `type`, `teamId`, `status`, `items`,
`bidAmount`, `processDate`). Tests use fakes. The first live claim needs the owner's yes, then a
`--list` to confirm it.

Moves' Copy command shows `courtside waiver --add … --drop …` for a step that adds a WAIVERS
player (display only, preview command, never `--apply`).

### Claim watch (claim-watch-v1, owner 2026-11-21)

Every planner prices a waiver player only after he clears, so the engine never proposed a claim while rivals took
six players uncontested. Radar's capture now saves
`claim_watch`: healthy waiver players whose corrected per-game value (autopilot's planner basis, after fraud and
re-add filters) reaches the hold bar. `courtside waiver --watch` prints it with clear times and our priority; the
out-starter job pushes each player once per waiver period, names and clear time only. Display only: a claim still
needs the owner's yes on the exact `courtside waiver --add --drop`, after the whatif.

## Guarded holds

A guarded hold is an owner
roster preference in local policy `guarded_holds`, set with
`courtside policy --guard-hold ID` and cleared with `--unguard-hold ID` (local
only, no ESPN). Radar marks a guarded player protected for every drop search, so
add-path-v1 (`add_plan`), schedule-swap-v2 (`pickup_assessment`), the legacy
market, recent drops and stream odds never use him as a drop. Trades are
unaffected: he can still be offered, and the trade-before-drop review still applies.

Instead, Radar's `guarded_holds` compares each guarded player with the best single
legal free-agent add on autopilot's own per-game values: FA bias off the free agent,
minutes-trend-v1.1 (when autopilot's switch is on and not demoted), then
`ros_value`. At +10 per game or more, Moves shows one "Consider: <add> over
<player>, +X/game" line; at +15 it is marked strong. The warning is never a plan
step, never feeds autopilot or streaming odds, and authorizes nothing: a drop still
needs the owner's explicit yes on the exact swap. Autopilot keeps its own owner pin
(`courtside autopilot --pin-hold`). The guarded list changes one thing in autopilot runs:
a guarded player never takes a [rotating spot](autopilot.md#rotating-spots).

## Trade-before-drop review

Required owner decision process, added 2026-11-01. A player can be droppable
while still having trade value. Before recommending an exact drop, compare all
three paths: hold the player, trade the player, or use the spot for a pickup or
stream. This is an agent review requirement; the CLI does not automatically
search the trade market or enforce this checklist.

1. **Verify the situation read-only.** Refresh ESPN ownership and all pending
   proposals involving the player, including outgoing proposals. State the check
   time, sender/recipient, give/get direction, manager and current player owners.
   `/api/trades` incoming offers cover only incoming proposals, so an empty list
   alone cannot establish that there are no outgoing proposals. Cross-check fresh
   ESPN pending transactions. A pasted offer for a player no longer owned is a
   hypothetical, not an executable offer. Read `/api/radar` and `/api/trades`,
   check their timestamps and distinguish saved analysis from a fresh ESPN read.
   If verification fails or coverage is incomplete, say unknown; do not claim no
   offers exist. Check plausible returns on actual partner rosters even if no
   proposal is pending; distinguish a possible target from willingness to trade.
2. **Check health and role for both sides.** Use ESPN's current injury report and
   today's relevant news for the outgoing player and each proposed return or
   pickup. Absence from the injury list is unlisted, not a guarantee of health.
   Check injured teammates' return news, recent minutes, starts, usage and
   production in this league's scoring. Do not extend an injury replacement's
   temporary workload indefinitely. Separate confirmed availability and return
   dates from estimates; a coach's possible minutes limit is not a verified cap.
3. **Compare what the roster can use.** Show rest-of-season role separately from
   current-matchup value and the next few weeks. Count legal starter games against
   the owner's actual current roster, congestion and positional limits. Compare
   the incoming player with the pickup and the roster spot's continuing streaming
   value, not just the outgoing player's average. Include displaced starts, games
   lost while waiting, adds used/remaining and reset timing, waiver status and
   processing days, forced drops and IR return conflicts. If receiving a player
   without sending one, name the exact required drop or verify an open slot.
4. **Check whether a trade can finish in time.** Verify offer expiry, processing
   and review delays, roster locks and the first useful game. Unknown processing
   time is uncertainty, not an assumed same-day trade. If shopping has a plausible
   payoff, give a concrete Pacific-time cutoff before the relevant deadline and
   a fallback pickup/drop proposal. With no worthwhile plausible return or no
   time to complete a deal, recommend the stream rather than waiting indefinitely.
   Shopping means suggesting a target; contacting a manager or submitting a
   proposal requires explicit owner instruction.
5. **Explain the value and uncertainty.** State what the other manager gains and
   whether injury/role news could explain the offer; motives remain inference
   unless verified. Use actual fantasy production and minutes with sample sizes;
   in retrospective audits count only games after acquisition and only credited
   starter production. Separate per-game production from credited roster points,
   and live scores from finals. Use current backtest evidence and the named
   forecast surface/version. Do not apply another shrink to an already adjusted
   forecast, treat an unproven subgroup bias as a rule, or present uncalibrated
   win odds as established. Keep private model values out of shared pitches.
6. **Give one decision for approval.** Recommend trade, shop until the stated
   cutoff, or drop; give the exact proposed players, any counter, why this path
   beats the alternatives and what would change the decision. If essential facts
   remain unverified, make the recommendation conditional and name the missing
   check. No add, drop, waiver, trade or lineup action is authorized by this
   checklist; roster transactions still require the owner's explicit yes to the
   exact transaction, except autopilot swaps under [its guards](autopilot.md).
   Existing lineup authorization is governed separately in `AGENTS.md`.

## Transaction validation

Names use an exact, case-insensitive, whitespace-trimmed match, with no fuzzy
selection. Free-agent lookup pages the available pool (including waivers so they
can be explicitly refused); unmatched and ambiguous names are refused. Roster
names resolve only against your team. Existing `--add-id ID --add-name NAME
--drop-id ID --drop-name NAME` calls retain their behavior. Each side can use
names or its id/name pair; do not supply both forms for one side.

Adds require an ACTIVE free agent and ESPN's current matchup acquisition total
and allowance. Exhausted allowances are refused even in preview. Missing totals
or allowance allow preview but refuse apply. Per-scoring-period (scaled) allowances use the daily rate times verified matchup
days from ESPN’s scoring calendar or the matching season/matchup simulation
calendar used by radar. Matchup IDs alone cannot verify days; missing calendar
evidence still refuses apply. Unlimited/unknown negative limits also fail closed.
Drop-only moves do not consume acquisitions. Every apply requires an open roster
lock, and protected players cannot be dropped. Healthy adds cannot fill IR spots.
ESPN remains authoritative for position limits and transaction acceptance.

Python callers provide an authenticated `EspnClient`, account and policy:

```python
from espn.roster_swap import swap

preview = swap(client, account, policy, add="Player Full Name", drop="Roster Full Name")
# Only after explicit approval of these exact players:
result = swap(client, account, policy, add="Player Full Name", drop="Roster Full Name",
              apply=True, store=store)
```

`swap` fetches lock evidence unless a `lock` evidence dict is supplied. Apply
runs only when the lock is `open` or `no_games`: a strictly parsed, empty
scoreboard under the `FIRSTGAME_SCORINGPERIOD` lock rule. Malformed scoreboards,
games without tip times and unknown lock rules stay `unverified`. Autopilot still
requires `open`. Apply
takes a transaction file lock shared with autopilot; a second concurrent
submission is refused with `TransactionBusy`. An optional `before_submit(plan,
league)` callback runs on apply only, after every revalidation read (receiving
that fresh league read) and immediately before the intent and POST. Raising
`SwapRefused` aborts with no submission event; autopilot runs its final gate
there. `store` is
an existing `SQLiteStore`; omitted stores use the normal local data directory.
No write occurs without `apply=True`. Each call revalidates the current roster,
player and allowance. There is no automatic retry of submissions.

The SQLite `swap_events` journal appends an intent before submission and an outcome
after ESPN's response and roster reread. Events include time, attempt ID, players,
ESPN status and roster verification, scoped by account. Updates/deletes are blocked
by SQLite triggers. An intent without an outcome (process crash), or `unknown`
(network/verification error), must be investigated before any manual retry.
`verify_mismatch` means ESPN's reread did not show the requested result; it is not
permission to retry. Preview/refusal creates no submission event. Exception text,
response bodies, cookies and credentials are never journaled.

Add-only payloads retain FREEAGENT/EXECUTE. Drop-only uses ROSTER/EXECUTE with
one DROP item naming only `fromTeamId`, matching ESPN's web app below. The previous
FREEAGENT drop-only body failed with 409 even with both team ids and an open
same-day lock. The corrected body has fake transport tests; live acceptance and
after-lock timing remain unverified. Autopilot refuses both one-sided shapes.
Implementation verification makes no live roster writes.

### Drop-only wire evidence

Read-only inspection on 2026-11-09 of ESPN's public
[basketball team page](https://fantasy.espn.com/basketball/team?leagueId=1&teamId=1)
and its [main bundle](https://cdn1.espn.net/kona/682a2a3dc437-1.523/_next/static/commons/main-91ffe50e908ae1a41c45.js)
(minified line 1; offsets below are zero-based character offsets):

Bundle SHA-256: `f63136f827f4c69634b7f52859da9cb3025ab6187590ddabb99c4dfd854cb6c6`.

- Offset 839400, `dropPlayers`: creates a transaction with `type:o["v"]`, then
  pushes items from `r["d"]` with the dropping team's id. It does not call `addPlayers`.
- Offset 685760, constants module 43: `const y="ROSTER";t["v"]=y;`.
- Module 1964 near offset 4926500: export `d` maps players through
  `i({playerId:e.id,type:"DROP",fromTeamId:t})`. Serializer `i` emits only
  supplied, truthy team ids, so there is no `toTeamId` on a standalone drop.
- Offset 835457, `createTransaction`: uses `league.status.latestScoringPeriod`
  unless a transaction-period override is supplied; `dropPlayers` supplies none.
- Offset 4927565, transaction constructor: defaults execution type to `EXECUTE`.
  Its `get()` serializes member, scoring period, team, type, items and the boolean
  league-manager flag. No waiver fields are added for ROSTER.

The resulting owner request (placeholder ids, current scoring period) is:

```json
{"isLeagueManager": false, "memberId": "{MEMBER_ID}", "scoringPeriodId": 21,
 "teamId": 3, "type": "ROSTER", "executionType": "EXECUTE",
 "items": [{"playerId": 123456, "type": "DROP", "fromTeamId": 3}]}
```

Cozy Commons `backend/espn/espn_client.py:689-750` at `d517fc8` still uses
FREEAGENT for standalone drops, so it is not evidence for a working drop-only
type. Paired add/drop and add-only Courtside bodies remain unchanged.
