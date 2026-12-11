# Cozy Commons upstream ledger

Policy: AGENTS.md, "Cozy Commons upstream". Upstream is `cozycommons/cc`
(`~/repos/cozy-commons`). Layers tracked: `projects/commons/backend/espn/` and
`packages/design-system/cozy-wabi/` (tokens, spacing, data patterns, components). Wabi is the
source reference; its colors land only in `frontend/design/tokens.css`.

## Sync point

- Live-rotation summary review, 2026-11-15: fetched CC `cozy/main` (`6934dc68`);
  no `backend/espn/` commits after `d517fc8`. Checkpoint stands. Courtside adds
  explicit public-summary refresh and a 60-second live summary cache policy.

- Blocked-policy freeze review, 2026-11-13: fetched CC `origin/main` (`53ff961`); no `backend/espn/`
  commits after `d517fc8`, so the checkpoint stands. `run_lineup` now reconciles every caller freeze source
  (`CALLER_FREEZES`, adding `blocked_policy`), Courtside's own (docs/resilience.md decision 4).

- Lineup replan-around-locks review, 2026-11-13: fetched CC `origin/main` (`53ff961`); no `backend/espn/`
  commits after `d517fc8`, so the checkpoint stands. Courtside's `plan_lineup(fixed=...)` and
  `run_lineup(freeze=...)` change is its own (docs/resilience.md).

- Drop-only fix review, 2026-11-09: fetched CC `origin/main`, still `d517fc8`;
  no new `backend/espn/` commits since the checkpoint below. CC's standalone
  drops still use FREEAGENT; ESPN's own `dropPlayers` uses ROSTER instead
  ([bundle evidence](roster-swap.md#drop-only-wire-evidence)).

- Split: Courtside `105f276` (2026-10-20) imported the standalone app.
- Last reviewed upstream SHA (`backend/espn/`): **`d517fc8`** (reviewed 2026-11-08 for the drop-only body: one
  `backend/espn/` commit after `6e46109`, `7bbc199c`, the read gateway Courtside contributed (CC #244): not
  applicable, Courtside's own. CC's `post_roster_transaction` item shape, both team ids on every item, is ported.)
  Before that, `6e46109` (reviewed 2026-11-06 for waiver claims: one
  `backend/espn/` commit after `cf5b924`, verdict below; CC's `post_roster_transaction` WAIVER body is the
  prior art, but Courtside copies ESPN's own app body instead, docs/roster-swap.md#waiver-claims).
  Before that, `cf5b924` was reviewed again 2026-11-06 for the hard
  refresh: CC `main` is still `cf5b924`, no `backend/espn/` commits since. Earlier 2026-11-06 for the free-agent
  cache TTL: four `backend/espn/` commits after `da0c305`, verdicts below; none touch read TTLs).
  Before that, `da0c305` was reviewed 2026-11-05 for the game-day add cap (eight commits after `599edce`).
  Before that, `599edce` was reviewed twice on 2026-11-05, the second time for next-day swaps.
  CC's `roster_edits.py` is the prior art for after-lock FREEAGENT moves (current period sent,
  effective next period, reread both periods); Courtside's next-day mode follows it. No `backend/espn/` commits
  occurred after the prior `271030b7583b18719afb051c1fb4ace078876909`
  checkpoint; this roster-polling change reuses its existing read client.
  The prior catch-up's 46 verdicts through `15cce6a` are adopted, with 11
  subsequent commits reviewed on 2026-11-04. Total: **57**, including five
  merges and `c4c2c4c` (#68), dated October 20 Pacific. The original 56 count
  excluded that split-point commit because of Git's date boundary.
- Last reviewed upstream SHA, `design/cozy-wabi/`: **`576fb96`** (reviewed
  2026-11-04; no Wabi or SiteHeader commits after `15cce6a`, whose last Wabi
  commit is `1bb4488`).
- Review completeness is separate from delivery: four ports/equivalents are on
  main; the two roster-write rows below describe one prepared port that is
  **pending owner approval and absent from this PR/main**.
  The original
  `t3/espn-upstream-sync` head `c43940e` is adopted and rebased onto current main;
  the #175 port from #105 is already on main.

## Verdicts

One row per upstream commit reviewed. Verdict is `ported` (with the Courtside
commit), `not applicable` (why), or `courtside better` (why).

| Upstream | Author | Subject | Verdict |
|---|---|---|---|
| `c4c2c4c` | warnerktsang | Fix ESPN lineup no-date resolution + healthy-to-IR planner bug (#68) | courtside better: no-date scoreboard resolution and OUT-only IR placement already exist; Courtside also lapses healthy IR holds. Covered by test_espn_lineup and test_espn_scoreboard. |
| `cb6ac03` | warnerktsang | espn: conflicts only for scheduled sitters; PPG-ranked sitter detail + permutation matrix (#89) | courtside better: scheduled-only sitter conflicts and deterministic matching already exist; Courtside keeps its season-projection ranking and legal off-day placement. CC-only lowest-starter display fields have no consumer here. |
| `fca5571` | the owner Ho | Add token-authenticated public predictions upload API (#100) | not applicable: CC public prediction upload API and hosted snapshot validation; Courtside publishes through its own private-to-public export boundary. |
| `6d730a3` | the owner Ho | Richer public fantasy pages: logos, players, daily bars, season race (#104) | not applicable: hosted public prediction schema and public fantasy pages, not the ESPN client. |
| `fbf9006` | the owner Ho | Fantasy: phone layout, Dice team links, and plain odds explanations (#103) | not applicable: Dice profile/team claims and public snapshot fallback; Courtside has no Dice accounts or claims service. |
| `9103921` | warnerktsang | espn: per-player lock handling for lineup writes + roster-cap planner legality (#111) | ported (equivalent): Courtside 52a9dac (#74) already implements player locks, roster-cap legality and bounded retries, preserving IR-first writes. |
| `40e662c` | warnerktsang | espn: exclude moves into slots a locked player is staying in (#112) | ported (equivalent): Courtside 52a9dac (#74), _reconcile_lock_exclusions, excludes inbound moves and cascades when a locked player retains a slot. |
| `264374e` | warnerktsang | espn: name the staying blocker for cascade lock skips (#113) | ported (equivalent): Courtside 52a9dac (#74) names the locked or collateral staying blocker; test_reconcile_lock_exclusions_cascade_names_staying_blocker covers it. |
| `e70748d` | the owner Ho | Fantasy: real hourly odds trends and an up-front caveat (#115) | not applicable: public prediction odds timestamps and validation; no matching ESPN read/write code changed. |
| `7adc585` | the owner Ho | Fantasy: replace filler text with this week's outperformers (#117) | not applicable: public prediction acquired-player metadata and outperformer presentation. |
| `fb51bdd` | warnerktsang | espn: login-based onboarding (Disney login front door) (#119) | not applicable: Disney-login web onboarding. Courtside retains its local encrypted-cookie onboarding. |
| `ecb9563` | the owner Ho | Add ESPN player and claimed-team links to fantasy (#124) | not applicable: Dice team claims and public profile links; no such service here. |
| `17f32d1` | the owner Ho | Add season league settings and fantasy admin portal (#127) | not applicable: public fantasy admin portal and Dice claims authorization. |
| `e804710` | the owner Ho | Keep fantasy predictions available and share the site header (#129) | not applicable: compression middleware for CC public prediction responses; no Courtside ESPN consumer. |
| `81b4efc` | the owner Ho | Keep embedded team logos out of prediction loads (#130) | not applicable: hosted public prediction logo extraction and response shaping. |
| `c090246` | the owner Ho | Stream Fantasy matchups and retry stalled downloads (#134) | not applicable: hosted public prediction streaming and download caching; no ESPN transport changed. |
| `6072326` | warnerktsang | ESPN: outcome logging for login onboarding (#140) | not applicable: Disney-login onboarding outcome logs; Courtside has no login front door. |
| `a6a010e` | warnerktsang | ESPN: self-service account deletion (DELETE /espn/account) (#148) | not applicable: multi-tenant HTTP account-deletion route. Courtside account ownership/storage is local. |
| `8c72d4e` | warnerktsang | ESPN: GET /espn/waivers — waiver-wire report (FA form, pocket picks, drop candidates) (#168) | not applicable: new CC /espn/waivers product report. Courtside uses its own Radar, breakout and credited-start pickup analysis. |
| `0983fe4` | warnerktsang | ESPN waivers: derive the current period when ESPN omits currentScoringPeriod (#169) | not applicable: CC waiver-report period derivation only. Courtside lineup already has dated-games and scoreboard resolution; no waivers.py exists here. |
| `d8ccbd0` | warnerktsang | ESPN: server-side lineup scheduler + automation on at onboarding (#170) | not applicable: multi-account Supabase scheduler and onboarding defaults. Courtside uses local jobs and launchd; no scheduler port or launchd changes. |
| `97aaf54` | warnerktsang | ESPN waivers: derive the current period from the scoreboard when the payload has no schedule (#171) | not applicable: CC waiver-report scoreboard derivation. Courtside lineup already has the gated scoreboard anchor; projection-source acceptance stays unchanged. |
| `1b5ce67` | warnerktsang | TEMP: kona shape probe notes in waivers report (#172) | not applicable: temporary waiver-report shape probes, removed upstream by #175; do not add their extra reads. |
| `b66a26b` | warnerktsang | TEMP: probe league-scoped kona shape (#173) | not applicable: temporary league-kona probe reads, removed by #175. |
| `5905867` | warnerktsang | TEMP: probe3 league-kona filter + stat distributions (#174) | not applicable: temporary filter/stat-distribution probe reads, removed by #175. |
| `24c7a63` | warnerktsang | Waivers: source pool + day form from league-scoped kona (fix empty report) (#175) | ported: `13ba7d1` (Courtside #105, merged), warnerktsang, upstream #175; league-scoped period kona. |
| `0a6c3d1` | warnerktsang | ESPN: approval-gated roster edits (add/drop) (#176) | courtside better: existing owner CLI/autopilot transaction boundary, append-only intent/outcome journal, verified acquisition allowance, shared file lock and no retry; do not add CC server/MCP approval paths. Owner-CLI waiver claims (2026-11-06) use ESPN's app body, not this one. |
| `0045e5f` | warnerktsang | ESPN: surface league acquisition/waiver settings in league read (#177) | not applicable: response shaping in absent CC logic.py. Courtside already reads raw acquisitionSettings through acquisition_limits and roster_swap, with verified matchup counters and scaled allowances. |
| `def5077` | warnerktsang | ESPN: surface per-team waiver priority rank in league/standings/team reads (#178) | not applicable: waiver-rank output in absent CC league/standings/team serializers; waiver execution remains unsupported. |
| `f13fd82` | warnerktsang | ESPN waivers: scoreboard-derived games_next_7d (redo of #179) (#180) | not applicable: games_next_7d on the absent CC waiver report. Courtside market/planners already use scoreboard-backed dates and legal credited starts. |
| `86c2da4` | warnerktsang | ESPN: approval-gated trade proposals (propose → approve) (#181) | not applicable: trade proposals and their approval/write endpoints are explicitly out of scope; Courtside has no trade execution path. |
| `86ba4b9` | warnerktsang | ESPN: fix rotated pro-team labels 26/27/28 (UTA/WAS/TOR), single-source the map (#182) | not applicable: PRO_TEAM_ABBR map used by CC waivers. Courtside scoreboard consumes canonical numeric IDs and has no such label map. |
| `7902ef9` | warnerktsang | espn: fix roster-edit outcome classification (redo) (#187) | ported (local only, pending owner approval, absent from main): `27aaaf3` / rebased `a69b458` adapts response type/status classification to roster_swap; pending, waiver and error acknowledgments cannot report success. Waiver execution and next-period locked submissions remain unsupported. |
| `54bf01b` | the owner Ho | Honor ESPN onboarding automation opt-out atomically | not applicable: atomic opt-out on CC Supabase account creation; Courtside has no multi-account web scheduler/onboarding flag. |
| `03ef131` | the owner Ho | Preserve onboarding defaults and cover league selection opt-out | not applicable: CC login onboarding default and league-selection response tests; no matching local account API. |
| `5da0587` | the owner Ho | Keep ESPN lineup retries legal and scheduler passes period-specific | courtside better: 52a9dac (#74) already reconciles full-plan occupancy after each 409, preserves completed IR batches and rechecks gain before retry. Gateway supplies shared cooldown/pacing; CC scheduler dedupe has no local counterpart. Kona delegation is covered by PR #105, not this port. |
| `530ce1a` | the owner Ho | fix(espn): reconcile ambiguous roster and trade writes safely | ported (local only, pending owner approval, absent from main): `27aaaf3` / rebased `a69b458`, upstream #192, adapts one-read ambiguous-write reconciliation and full expected-roster evidence to roster_swap. No retry, auth/rejection propagation and unresolved halts remain. CC trade/approval tables, transaction-history matching and next-period reads are inapplicable to the current locked-out write scope. |
| `209f87f` | the owner Ho | Merge remote-tracking branch 'origin/main' into fix/espn-lineup-scheduler-safety | not applicable: merge of CC onboarding opt-out changes (54bf01b/03ef131); no additional applicable client behavior. |
| `ccdac12` | the owner Ho | Serialize ESPN approval claims across roster edits and trades | courtside better: transaction_lock already serializes every manual/autopilot submission through revalidation and outcome journaling. CC cross-table roster/trade approval claims are absent here. |
| `6a403d4` | the owner Ho | Merge remote-tracking branch 'origin/main' into fix/espn-write-outcome-safety | not applicable: merge of the already-reviewed onboarding and #190 lineage into #192; no independent client fix beyond those rows. |
| `edb4fa8` | the owner Ho | M4 PR 2: Read and write the Commons profile (0088) (#206) | not applicable: shared Commons profiles in Dice team claims; no Courtside profile service. |
| `e979f8a` | the owner Ho | espn: share pacing, 429 cooldown and an opt-in read cache per account | courtside better: 17b2839 gateway already persists credential-scoped caching, coalescing, pacing, 429 cooldowns, daily budgets and fresh-read overrides across processes. Keep it instead of CC process-local ReadCache/RequestCooldown. |
| `d4fe131` | the owner Ho | espn: read-only league views and waiver report use the read cache | courtside better: 17b2839 routes reads through the persistent gateway; static settings, current and historical league reads already have explicit policies. CC logic.py/waivers.py and their day-stat cache consumers are absent. |
| `b4131f9` | the owner Ho | espn: share public scoreboard bodies across runs for 5 minutes | courtside better: 17b2839 public_json already shares scoreboard bodies through the persistent gateway with schedule/live/final-aware TTLs and coalescing across runs/processes. |
| `7ee7587` | the owner Ho | espn: keep yesterday's waiver stats on the short cache age; cover coalescing races | not applicable: CC waiver day-stat caching only. No CC waiver-stat collector exists here; retain Courtside existing historical/final validation and gateway policies. |
| `88eb97d` | the owner Ho | Put ESPN on the shared OAuth connector at /mcp (M3e) (#208) | not applicable: hosted Commons OAuth/MCP connector, multi-tenant ownership and approval capabilities; Courtside stays local and has no server write routes. |

| `54ae8b9` | the owner Ho | Support rotating third-party credential keys | not applicable: Shared third-party credential-key rotation helper for hosted accounts. Courtside has its own local Fernet key and no multi-key service configuration. |
| `2c79cfd` | the owner Ho | Connect ESPN from the account page by MyDisney login or cookies | not applicable: Commons account-page login/cookie linking and owner RPCs. Courtside has one local account store. |
| `70d1e19` | the owner Ho | Send agents to the account page instead of asking for a cce_ token | not applicable: MCP account-page guidance; no token-taking or hosted agent tools here. |
| `db573a7` | the owner Ho | Remove the link_*_account token tools from /mcp | not applicable: Removal of CC link-token MCP tools, which Courtside never exposes. |
| `ff8d040` | the owner Ho | Let a proven ESPN claim beat an unproven one | not applicable: Hosted proven/unproven ownership and account takeover. No Commons users or claim RPCs in Courtside. |
| `7504771` | the owner Ho | Merge branch 'connect-partiful-web' into drop-token-link-tools | not applicable: Integration merge with no unique combined ESPN diff; OAuth/account changes judged in their own rows. |
| `50c69ea` | the owner Ho | Let a legacy ESPN user claim their row with its cce_ token on /account | not applicable: Legacy cce_ token claim on Commons account page; no such public token or route here. |
| `98a0871` | the owner Ho | Commit an ESPN proven claim in one transaction | not applicable: Atomic Supabase ownership/cookie/token claim RPC; local account does not have competing Commons owners. |
| `58d849a` | the owner Ho | Merge branch 'connect-partiful-web' into drop-token-link-tools | not applicable: Integration retains both legacy token linking and atomic claim helpers; both hosted-account paths are covered separately. |
| `a9edfd4` | the owner Ho | Never re-acquire a detached ESPN row; order the claim's locks (0093) | not applicable: Prevent detached hosted owner-row reacquisition and order SQL locks. No owner-linking RPC in Courtside. |
| `c792c8e` | the owner Ho | Merge branch 'connect-partiful-web' into drop-token-link-tools | not applicable: Integration preserves legacy token linking alongside the detached-row fix; both hosted-account paths are covered separately. |
| `bcd2371` | the owner Ho | Preserve full league settings when roster views truncate them | not applicable: Courtside's own change, contributed back as CC #232. |
| `0a56583` | the owner Ho | Keep incumbents starting when a locked replacement cannot move | not applicable: Courtside's own change, contributed back as CC #234. |
| `42b0930` | the owner Ho | Scrub provider failures before ESPN errors reach logs or callers | not applicable: Courtside's own job-boundary scrubbing, contributed back as CC #235. |
| `b8b1928` | the owner Ho | fix(espn): retain lock markers in scrubbed write failures | not applicable: fixes CC's 160-character scrub cutting lock markers; Courtside's client keeps its raw 200-character excerpt and scrubs at the job boundary. |
| `5b247ab` | the owner Ho | Keep tool-argument values out of MCP errors and FastMCP logs | not applicable: `mcp_server.py` is CC's hosted MCP server; Courtside has none. |
| `d0c8671`, `da0c305`, `5b0726b` | the owner Ho | Merges of #232 and #229 | not applicable: merge commits with no change beyond the rows above. |
| `a3d48c4`, `a3d8a6e` (#233) | the owner Ho | Read trend snapshots from bounded league-kona responses | courtside better: Courtside's own contribution (CC #233) landing upstream; `_fetch_league_players` already has it. |
| `9a5a0c1` | the owner Ho | fix(espn): preserve league player limits on the wire | ported (equivalent): Courtside's `_fetch_league_players` never stripped `limit`; the filter goes on the wire unchanged. |
| `6213989` | the owner Ho | Serve the street tiles from the API and draw map images for agents | not applicable: touches CC's `public_compression.py` for map tiles; Courtside has no such module. |
| `9614274` | the owner Ho | Forecast arrival odds, plan trips, serve live stations, record status | not applicable: adds Cozy Bikes' `/bikes/live` to CC's gzip middleware; Courtside has no such route. |
| `db9608c` (#125) | the owner Ho | Fix mobile padding and spacing in Trips and Fantasy | ported ("Port Wabi spacing and primitives to Home"): `spacing.css` copied as `frontend/design/spacing.css` with `--cs-` names; page gutter, safe areas and 44px taps. Its Trips and Fantasy CSS is CC-only. |
| `f6f8e16` | the owner Ho | Replace the site wordmark with a sleepy pixel mascot | not applicable: exempts CC's mascot from reduced motion; Courtside has no mascot. |
| `c63264d` (#150) | Jason Keung | Improve the design system with reusable data interactions | ported (same commit): DataRow rhythm on Moves, Risks and swing rows. SegmentedControl, ComparisonBar and Skeleton not applicable: Home has no view filter, OddsBar is its comparison bar, and loading stays a text marker. |
| `1bb4488` (#151) | Jason Keung | Add a private analytics dashboard and shared telemetry | not applicable: moves Wabi buttons from mono caps to sentence-case sans; Courtside buttons already use the system sans in sentence case. |
| `components.css` at `15cce6a` (from `5eaa398`, `3e49186`) | jasonkeung | Wabi section heading, badge, notice, accordion, tabs | ported (same commit): compact section heading, outline badge as one pill, error notice tint, ruled accordion rows. Serif type, tilted cards, paper shadows and asymmetric radii not ported: Courtside stays light and minimal. Tabs not applicable: Home has none. |
| `tokens.css` at `15cce6a` (from `3e49186`) | jasonkeung | Wabi material tokens | not applicable: Courtside keeps its own palette (nine colors, tested); the notice tints derive from `--cs-danger`. |
| `SiteHeader.css` at `15cce6a` (#210; header from `872b7f6`, `c9cf2b8`) | the owner Ho | Shared site header | ported ("Make the header one compact row"): one-row bar on a hairline, 18/16px wordmark at weight 600 and -.02em, quiet 44px round icon buttons, end slot pushed right. Nav links take the Wabi navbar underline (`components.css` `.cc-navbar__links`, jasonkeung). Courtside better on height: upstream's 64/56px min-height and its 72px `.cc-navbar` give way to the 44px tap row. Mascot, product sticker, back button and account menu not applicable. |
| `SiteHeader.css` at `15cce6a` (header) | the owner Ho | Shared site header | courtside better (2026-11-04, owner): the port above is replaced. No wordmark; a pill segmented Home/League control (Wabi's `SegmentedControl` from `c63264d` was not ported; this is Courtside's own) and a ⋯ that opens Settings and About in a sheet; Updated moves into the first card head. Chosen by a header council over two alternatives (control inside the Today card, bottom tab bar). Revised 2026-11-04 (owner): the header pins again, the pill becomes plain text tabs on the hairline, a small ball mark leads, and Home's score folds into the header instead of a separate phone bar. |
| `components.css` at `15cce6a` (accordion) | jasonkeung | Wabi ruled accordion rows | courtside better (2026-11-04, owner): section-level ▶ disclosures become SheetRows (title, contents line, count, chevron) that open the shared bottom sheet (Wabi's `cc-dialog`, as the player sheet). Move, swing and evidence rows inside a list still use the ported ruled accordion. |
| `components.css` at `15cce6a` (badge) | jasonkeung | Wabi outline badge | courtside better (2026-11-04, owner) for the forecast version only: `v2` drops its outline pill and reads as muted text after Updated in the card head. Chips and role flags keep the badge. |

## Prior catch-up evidence (historical, pending port)

The following evidence belongs to the earlier unapproved runtime branch before
#105 merged. It is retained for provenance, not a claim about the foundation PR.

- `5da0587` (#190, the owner Ho) needs no additional lineup port: strict
  cascade, repeated-409, completed-IR-batch and pre-retry-gain cases already
  live in `tests/test_lineup_correctness.py` and `tests/test_auto_lineup.py`.
- `7902ef9` (#187, warnerktsang) and `530ce1a` (#192, the owner Ho) are adapted
  in `backend/espn/roster_swap.py`. Only positive evidence from one fresh
  current-roster snapshot can resolve an ambiguous response. Expected
  unaffected players must remain; absent/partial evidence never proves failure
  or permits a retry. See `docs/roster-swap.md`.
- The import closure still has 61 files. Fingerprint before:
  `14409e1aeb873d36`; after: `2e995c4231ccd3e0`. The only closure source touched
  here is `backend/espn/roster_swap.py`; readiness restarts under the new hash.
  Focused roster, lock/retry, auto-lineup and gateway tests: **179 passed**.
  Full `.venv/bin/python -m pytest -q`: **1,683 passed, 1 failed** in 94.95 s.
  The sole failure is
  `test_fingerprint_closure_and_import_direction_unchanged_from_branch_base`,
  correctly rejecting the unapproved `espn/roster_swap.py` edit.
  `APPROVED_CLOSURE_EDITS` and protected hashes are unchanged. This is an
  unapproved local port, not a release-ready PR.
- No ESPN writes or launchd changes. The live command was
  `courtside lineup --dry-run --future-days 0`, on this branch without #105.
  It returned `status=error`, `moves=0`: no scoring period near anchor 16
  matched the 2026-11-04 scoreboard. All seven candidate periods
  (16, 15, 17, 14, 18, 13, 19) reported `scoreboard_count=28`,
  `projected_count=0`, `overlap=0`, `p_source=none`, and
  `kona_error: ESPN read: Decoded response exceeds size limit`.
  Thus this smoke cannot establish projection availability on the corrected
  league route. The schedule gate and its accepted projection sources are
  unchanged. Gateway daily requests were 671 before and 687 after the smoke,
  under its 4,000-request budget (the counter is shared with other jobs).

## Private fork bootstrap

`vendor/espn` is a real private fork whose parent is CC's ESPN-only split at
`271030b`. The isolated fork workflow has passed two synthetic Git integration
checks and a real bootstrap smoke: it fetched `cozy/main`, reproduced split
`da0f7638e7aac34de108f5617d7492758dc0c652`, created an isolated fork worktree,
and correctly reported that the reviewed snapshot is already contained.
Courtside's checkout and runtime were unchanged. The upstream remote is fetch-only
with a blocked push URL. See [pull workflow and trade-offs](upstream/espn-fork.md).

## Remaining owner decisions

The adopted roster-swap port remains on `mh/espn-upstream-sync-adopted` pending
The owner's approval. It is excluded from the foundation PR. The separable CLI
nonzero-exit fix ships with the foundation. No closure allowlist has been relaxed.
`autopilot.py:outcome_verified` is unchanged. Proposed follow-up: retain
`expected_roster_ids` when loading journal attempts and require those ids, add
present and drop absent in one fresh roster snapshot before clearing a halt.
Missing expected-roster evidence should remain unresolved. This is an owner
call because it changes a guard, not an authorization to implement it.

The season `/seasons/{y}/players?view=kona_player_info` ignores filters and
returns about 27 MB; league-kona honors `filterIds` but rejects `limit` (read-only
probe, 2026-11-04). CC `logic.build_snapshot` still calls the season getter;
its bounded league-source replacement is a contribute-back candidate.

## Contributed back

| Courtside | Upstream PR | Subject | Status |
|---|---|---|---|
| Live summary freshness | not published | Public JSON refresh option and live box-summary TTL of 60 seconds, completed boxes 1 hour | candidate: generic read policy only; no private rotation heuristic or league data |
| ESPN sync | [CC #244](https://github.com/cozycommons/cc/pull/244) | [Add a durable, policy-free ESPN GET gateway with refresh reads](upstream/contribute-back.md) | merged 2026-11-07 with owner approval (adversarial review waived by the owner); no CC caller adopts it yet |
| ESPN sync | [CC #234](https://github.com/cozycommons/cc/pull/234) | [Keep incumbents starting when a locked replacement cannot move](upstream/contribute-back.md) | merged 2026-11-05 with owner approval |
| ESPN sync | [CC #235](https://github.com/cozycommons/cc/pull/235) | [Scrub provider failures before ESPN errors reach logs or callers](upstream/contribute-back.md) | merged 2026-11-05 with owner approval |
| ESPN sync | [CC #232](https://github.com/cozycommons/cc/pull/232) | [Preserve full league settings when roster views truncate them](upstream/contribute-back.md) | merged 2026-11-05 with owner approval |
| ESPN sync | not published | [Normalize ESPN acquisition counters with evidence for omitted zero](upstream/contribute-back.md) | candidate: rebuilt 2026-11-28 on CC `aed44616` from current Courtside, game-day cap included (branch `contribute/espn-acquisition-counter-v2`); awaiting approval |
| ESPN sync | not published | [Expose paginated read-only ESPN activity and available-player feeds](upstream/contribute-back.md) | candidate: rebuilt 2026-11-28 on CC `aed44616`, with the waiver-transactions read added (branch `contribute/espn-read-feeds`); awaiting approval |
| ESPN sync | [CC #233](https://github.com/cozycommons/cc/pull/233) | [Read trend snapshots from bounded league-kona responses](upstream/contribute-back.md) | merged 2026-11-05 with owner approval |
| Pending roster-write port | not published | Complete-roster reconciliation and owner/autopilot transaction boundary | not generic: private guards, excluded pending owner approval |
| Lineup freeze sources | not published | `run_lineup(freeze=...)` reconciles a caller's `blocked_policy` source like a lock (`CALLER_FREEZES`) | not generic: rests on Courtside's own `freeze`/`fixed` replan (2026-11-13) and its IR policy gate, which CC does not have |
| Next-day swaps | not published | `courtside swap --next-day`: after-lock FREEAGENT move confirmed on the next period | not generic: CC already rereads both periods in `roster_edits._reconcile`; the CLI mode and its refusals are Courtside's owner path |
| Game-day add cap | not published | Scaled acquisition cap counts only scoring periods with NBA games; unverified game days fail closed | candidate: folded into the acquisition-counter rebuild (2026-11-28); the caller supplies the game-day calendar |
| Free-agent cache TTL | not published | Available-player pages cached 15 minutes, not 45 | not generic: a Courtside freshness choice for add decisions; CC sets its own TTLs |
| Waiver claims | not published | `courtside waiver`: WAIVER claim and cancel bodies from ESPN's own app (`executionType` EXECUTE/CANCEL, `bidAmount` null, `latestScoringPeriod`) | candidate (body shape only, after the first live claim verifies it): CC's `post_roster_transaction` WAIVER body omits `executionType`, sends `bidAmount: 0` and has no cancel. The CLI, guards and journal are not generic |
| Claim journal priority | not published | The waiver claim journal records our waiver rank at submission (rolling waivers: a win sends us last) | not generic: Courtside's journal |
| Next-day drop-only | not published | `courtside swap --next-day` with no add skips the next-matchup acquisition check: a drop uses no add | not generic: Courtside's after-lock guard |
| Hard refresh | [CC #244](https://github.com/cozycommons/cc/pull/244) | Gateway `refresh` reads: reread and store expiring entries, keep permanent ones, never critical | merged 2026-11-07 with the gateway |
| Free-agent item ends | not published | FREEAGENT items name both ends (`fromTeamId`/`toTeamId` 0 for the pool), ported from CC's `post_roster_transaction`; a lone drop without them got a 409 | not generic: CC already sends this shape |
| Drop-only transaction type | not published | Standalone drops use ESPN web app's ROSTER/EXECUTE with DROP/fromTeamId only; paired and add-only bodies unchanged ([evidence](roster-swap.md#drop-only-wire-evidence)) | candidate: live on 2026-11-09 (the FREEAGENT body failed three times, ROSTER executed; mTransactions2 reports it as ROSTER/EXECUTED). Rebuilt 2026-11-28 on CC `aed44616` with CC's reconcile matching ROSTER (branch `contribute/espn-drop-roster-body`); awaiting approval |
| Replan around locks | not published | `plan_lineup(fixed=...)` plans the roster around locked or caller-frozen players; `run_lineup` keeps that plan only when it credits more starts than lock exclusion, so a locked bench player's target start goes to the next eligible player (docs/resilience.md) | candidate: generic lineup fix; no upstream publication authorized |

Auto-preview freshness review, 2026-11-13: fetched `cozy/main` at `53ff9616`;
`git log d517fc8..cozy/main -- backend/espn/` is empty. No new ESPN commits
to port. The CLI now enters the existing fresh-read context before previewing,
so a cached no-op cannot suppress the live read. No `backend/espn/` changes.

| Courtside | Upstream PR | Subject | Status |
|---|---|---|---|
| Auto-preview freshness | not published | Fresh context includes the auto-lineup preview | not generic: Courtside CLI gate; existing ESPN gateway unchanged |
| Official injury report bucket | not published | `nba-official` host bucket and `nba_official_bytes` in `espn/reads.py` (absence-v1) | not generic: a Courtside research/display read of official.nba.com, not ESPN plumbing |

Deep-reserve review, 2026-11-14: fetched CC `origin/main` at `6934dc68`;
`git log d517fc8..origin/main -- backend/espn/` remains empty. The wider Radar
request and named whatif use existing ESPN client methods without changing
`backend/espn/`. No upstream publication.

Bench-overflow review, 2026-11-14: fetched CC `origin/main` at `6934dc68`;
`git log d517fc8..origin/main -- backend/espn/` is still empty. No new ESPN commits to port.

Start-values review, 2026-11-14: fetched CC `origin/main`, still `6934dc68`;
`git log d517fc8..origin/main -- backend/espn/` is empty. No new ESPN commits to port.

| Courtside | Upstream PR | Subject | Status |
|---|---|---|---|
| Lineup start values | not published | `plan_lineup(values=)` / `run_lineup(values=)`: a caller-injected {player: (value, source)} ranking replaces ESPN's projection; unvalued players keep ESPN's, labeled `espn_fallback:` | candidate: the injection hook is generic; Courtside's valuation (`courtside/lineup_values.py`, matchup v2 inputs) is not generic and stays here. No upstream publication authorized |
| Lineup long shots | not published | `plan_lineup(values=)`: an OUT player with a game and a positive caller value may take a start no scheduled player can use, matched after every scheduled player (never unseats one), never from IR, only while the active roster fits | not generic: depends on caller P(play) values; stays here. No upstream publication authorized |
| Bench keeps what it holds | not published | `plan_lineup` sizes the bench at max(BE count, current BE occupancy): ESPN held four on a three-seat bench (2026-11-14), so no false `no_legal_slot` jam and no zero-gain parking of off-day bench players in open starts; growing the bench past both is still a jam | candidate: generic lineup fix; no upstream publication authorized |

Read-traffic review, 2026-11-15: fetched `cozy/main`;
`git log d517fc8..cozy/main -- backend/espn/` remains empty. No new ESPN commits to port.

| Courtside | Upstream PR | Subject | Status |
|---|---|---|---|
| Soft shared read target | not published | Optional daily-budget enforcement (generic default remains hard) and rolling shared request counters | candidate: generic gateway option and metrics; Courtside's soft-target policy and pager stay here. No upstream publication authorized |

Waiver-report review, 2026-11-17: fetched CC `origin/main` at `5807a1fb`;
`git log d517fc8..origin/main -- backend/espn/` is empty. No new ESPN commits to port.

| Courtside | Upstream PR | Subject | Status |
|---|---|---|---|
| Waiver transactions read | not published | `EspnClient.get_waiver_transactions(period)`: `mTransactions2` with a WAIVER/WAIVER_ERROR filter returns every processed claim, losing bids included | candidate: generic read-only ESPN plumbing; Courtside's waiver-report-v1 replay stays here. No upstream publication authorized |

Basketball Monster read policy review, 2026-11-22: fetched CC `origin/main`
at `1b476cd4`. No commits touch `backend/espn/` after the last checked
snapshot, `5807a1fb`. The existing upstream verdicts through `d517fc8` still apply.

| Courtside | Upstream PR | Subject | Status |
|---|---|---|---|
| Pundit rankings | not published | Separate daily budget for the public Basketball Monster ranking page | not generic: Courtside display-source policy |
