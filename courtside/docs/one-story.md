# One story

Home answers one question in order: **what is my lineup like today, what are my risks, and
where can I do better?** Today, then Risks, then one ranked list of Moves. League, matchup
detail, Settings and About stay as context; none of them repeats a decision Home makes.
Brief: [handoff/one-story.md](handoff/one-story.md).

## Story

1. **Today.** Watchdog alerts first, then the matchup hero (score, win odds, projected
   totals) and the lineup. ESPN's today feed owns who is on the roster, each slot and each
   status; radar only adds evidence. The lineup engine's changes lead as sentences ("Start X
   instead of Y", net pregame gain, Locked); a plan locked for today, or one whose changes gain no
   points, folds to one Suggested changes row, and the slot shuffles behind the sentences read in All slots. Then
   who starts now, who sits with a game and who has no game or is out, each with headshot,
   team, game clock and today's points as a bar (solid scored, light projected; — with no
   game or when out), with status, starts and locks as one line beside the Lineup heading. Not playing today folds to
   one strip of headshots with surnames; a tap opens that player's sheet. The week strip follows ([week-grid.js](../frontend/week-grid.js) `weekView`): one column per matchup day with credited starts against the starting slots as ten stacked cells (open starts green: what a stream can fill; gray once the day passed), both sides' points that day (solid scored, light expected) and the net, and a Plan row where add-path's steps land (◐ on a back-to-back second night) that jumps to Moves' step. A tap on a day lists its starters with points, the open starts and who sits. Players follow, sorted by games left then value: ● starts, ○ plays but sits, – no game, OUT and IR muted. The full slot table (engine target,
   v2 per game, minutes) opens from the All slots row. Once the hero scrolls under the pinned
   header, the header shows the scores and odds; a tap returns to Today.
   Each side's odds carry "N% with streams" beside them, and the hero opens With streams,
   estimate: our matching current add-path plan versus the opponent’s trailing acquisition
   habits, each line with adds left (cap − used) so a fractional habit count never reads as
   a budget, net gain samples and unknown coverage
   ([streaming-forecast.md](streaming-forecast.md)). Baseline odds and their trend retain the
   current-roster basis. League cards show the same estimate under their odds bar.
2. **Risks.** The odds trend with its swing markers, each roster player
   with an injury, return date, healthy-IR conflict, possible injury exit or a falling
   minutes trend, and autopilot as one plain row (what it may do · checks passing) that opens its mode, readiness,
   FA bias and review in a sheet.
3. **Moves.** A visual story leads (`moves-view.js`, `MoveStory.jsx`): **Who's out there** puts add-path's
   pool, schedule-swap's adds and breakout risers beside our three weakest players on one per-game scale
   (autopilot's ros_value from radar `basis_values`; dot the value, bar ±1 SD of the last 10 games), sorted
   by the high end, with tags (riser, fragile from fraud-watch-v1, ESPN overrates by 8+/game, denied,
   rotating for autopilot's rotating spots, guarded, held). **Ways to spend your adds** shows up to three cards against holding: hold, the plan, and
   the best priced alternatives (add-path's curve, schedule-swap's other swaps), or with none priced the best
   one-for-one on the shared scale per game; one points bar, adds as dots, starts gained per day as dots,
   flags (a drop from a rotating spot reads "Rotating spot k") and win change. **Do it** is today's one step (lock in the viewer's time, status, Open in ESPN,
   Copy command) or Hold, with the guarded-hold and denylist lines. After today's lock it becomes
   **Tonight, for tomorrow**: tomorrow's plan step, due before tomorrow's first tip, with the
   `--next-day` command ([roster-swap.md](roster-swap.md#after-the-lock-next-day-mode)). Second nights of
   a back-to-back show as ◐ on plan days and a B2B tag in the pool, marked, not priced
   ([back-to-back.md](back-to-back.md)). The **player axes strip**
   (`axes-view.js`: Value, Minutes, Games, Form, Health, Fragile, Pundits, fixed scales) shows in pool rows,
   the player sheet and both sides of trade rows; a tap shows the source number. Display only.
   **Your plan** follows: add-path-v1's remaining steps this matchup (day,
   drop and add with headshots, team and games from that day, the step's gain), with adds left
   and its shadow "needs your yes" label. A step opens its own sheet: both players' health,
   ESPN and Courtside projections, last five box lines, the eye test's minutes trend and pundit
   takes, and each day's games plus the whole plan's credited starts and points over holding.
   It restates the planner; it authorizes nothing.
   Then one list, measured against holding: each section says its gain is over keeping the
   roster, and the hold list is always the Players we keep row at the foot. With no swap (after the
   add lock, or none beats holding) This matchup hides; a feed failure still reports. Each horizon
   leads with one recommendation: its best row (and every pending offer) shows, and the rest of the
   same ranking opens in a sheet (Other pickups, More trade ideas), so no ranking or selection changes.
   **This matchup** (Pickups this week) restates the story's Ways alternatives, so it opens from the
   collapsed Other estimates row; today's empty start stays in the story under Do it. It holds stream
   swaps (pickup planner, credited points through the matchup end, win-chance change), each row naming
   its own drops, never a held or guarded player; before the lock, an OUT player whose start the bench
   cannot cover heads it with add-path-v1's fill and its preview command, and the row that is
   exactly that swap reads "Fills today's empty start" (the same hole `courtside out-starter` pushes); each opens with the add and drop games on the week grid's dots. form-v1 rows
   ([free-agent-form.md](free-agent-form.md)) join it by the same key, read "form-v1, unproven" and
   carry no win change; every add shows `proj · form` and, when rising, its snipe-v1 chip. **Next 4 weeks** (Trade ideas) ranks pending offers and the
   trade board together by our Courtside pts/week (them: ESPN pts/week, the edge floors), with ideas
   whose saved odds check is flat or down ("No odds gain") below every other row;
   an offer replaces the board row for the same package and carries a pending badge. Board
   rows with the same partner and players back are one row: the best leads, the others open
   under it. Each row is two lines: what we get, then gate or pending chips, who we give and the
   partner by manager first name. Horizons
   are never added: rows rank inside their horizon, and the soonest horizon comes first
   because its adds expire first. Expanding a row shows its evidence: health and role,
   eye-test lines (minutes trend, betting line, current pundit takes), player value v1
   shadow, recent-drop and autopilot notes, playoff odds, pitch, and for trades the
   workbench preloaded with that package.

The pool (Free agents: free agents, waivers, recent drops), the hold list (Players we keep) and
trade search (Find a trade) are rows at the foot of Moves: they are where candidates come from, not a second ranking.

**Chrome and rows.** One pinned header row on paper, its hairline shown once the page scrolls: a
small ball mark (home), Home and League as text tabs underlined on the hairline, Home's folded
score, and a quiet ⋯ that opens Settings and About in a sheet. No second pinned bar. Updated sits in the first card
head beside the forecast version. A section's extras never hide behind a ▶ disclosure: a
SheetRow names what it opens (title, one line of contents, a count, a chevron) and opens a
sheet, the same sheet the player sheet uses. Move and swing rows still expand in place.

**Since you last looked** opens Home, above Today: one line of points, odds, health changes,
autopilot's submitted swaps and other adds against the last complete load this browser saw
(localStorage). It hides on a first visit or when nothing moved.

**Player sheet.** Any player on Home (lineup, Risks, Moves rows, hold list, pool, trade
details) opens one sheet instead of an inline detail row. A verdict leads it
(`player-verdict.js`): one word and up to three reasons, restated from a decision Home already
made, with a link to that row. Precedence: a This matchup row (Stream add, Drop candidate), Moves'
first Next 4 weeks row (Trade chip; a later trade row is a reason, not the verdict), injury
(Injured, return date), today's applicable lineup engine change or bench (Start or Sit today),
then autopilot's hold list (Core hold at 1.25× the bar or pinned, Hold, Drop candidate). Free
agents read Stream add, No projection add (ESPN-projection planner only; form-v1 rows are separate), Watch (waivers, or autopilot's step with no Moves row)
or No move once adds close; other teams' players read Trade target or No move. Drop, stream and trade verdicts say they are the model's view, not an order;
eye-test lines only fill spare reasons; a feed that failed reads Unknown. Then last-10 FPTS and minutes from
settled box scores (`/api/eye-test` `recent_fpts`, facts, not eye test), injury status and
return date, next games, and eye-test lines under their own label. Role, tier and
projections sit behind a disclosure. A bottom sheet on phones, a right panel from 900px.

## Inventory

Every capability survives unless its row says why not. "Before" is where it lived on main
at 36951fb.

| Before | Capability | After | Notes |
| --- | --- | --- | --- |
| Header nav: Home, League, Roster, Trades | Four destinations | Home, League | Roster and Trades merged into Home's story. Old `#/roster`, `#/trades`, `#/radar` links open Home. |
| Header ⓘ / ⚙ | About, Settings | Header ⋯ → sheet with Settings and About | The wordmark is gone; Updated moved to the first card head. |
| `#/kit` (Kit.jsx) | Design kit with synthetic fixtures | Unchanged | |
| WatchdogAlerts (banner on every page) | Persisted alerts, ack state, fix command | Unchanged: the first card on every page, so on Home it opens Today | AGENTS.md "red dashboard banner" contract. |
| Home: Hero (MatchupDetail) | Score, win %, projected totals, odds bar, forecast read, freshness | Today | Adds a link to our own matchup detail. |
| Home: Daily | Yesterday/Today per-player actual vs expected, zeros, IR conflict text | Matchup detail (own matchup) | Same component, already rendered there. Today's per-player points now show in the lineup. |
| Home: Charts → Trend + SwingList | Odds over time, swing markers, all swings | Risks: odds trend | The matchup's odds risk and what moved it. Matchup detail keeps its own copy for every pairing. |
| Home: Charts → Score, Days | Cumulative score path, daily bars | Matchup detail (own matchup) | Same component, already rendered there. |
| Home: Streams | Planner swaps, Δ win, pts now/later, depth, adds left, lock, role flags, legacy fallback | Moves → This matchup | Same selection (`streamRows`), same blocked/legacy labels; adds and lock move to the Moves head. |
| `/api/today` (served, unused since 15a53ae) | ESPN roster, slots, status, lineup engine target and its projection source, locks, live points | Today: lineup | Owns lineup membership, slots and health. The read budget already assumes an always-visible today feed (docs/espn-reads.md). Without it the lineup falls back to the radar capture under a Blocked label. |
| Roster → Mine | Roster table: games this/next week, Courtside v2 pts, minutes spark, flags, row details | Today: lineup | Row details (health, role, tier, lenses, back-to-back, eye test) and games this week and next moved into the player sheet. v2 uses today's ESPN status. Flags move to Risks as text. |
| Roster → Mine: flags (IR!, ⚑, ↗, ▲▼, “) | Healthy IR, possible exits, injury opening, minutes trend, pundit take | Risks (IR, exits, minutes ▼, injuries); player sheet (opening, takes) | One place lists what threatens the lineup. |
| Roster → Free agents | FA table, search, top 12 / all | Moves → Pool | Raw pool, not a ranking. |
| Roster → Free agents: PlayerValue swap ideas | Planner swaps reordered by the player value v1 shadow | Moves → stream row evidence | A second ordering of the same swaps; each row shows its own shadow delta instead. |
| Roster → Blunders | Recently dropped players beating our worst slot, role security, availability, paired check, claim plan | Pool → Recent drops (provenance: who dropped them, when, availability, role, health); Moves rows that add the player note its provenance | The check and claim plan are one exact swap (add the player, drop our worst), so they attach only to the Moves row that is that same swap; a pair row sharing the add shows provenance only. With no such row Moves proposes no swap for it. |
| Roster → Waivers | Waiver players, clear times, priority, next process | Moves → Pool → Waivers | Claims have no execution path here; watch only. |
| Roster → Autopilot: head stats | Mode, ready, adds, FA bias | Risks: autopilot summary (mode, ready, FA bias) | Adds show once on Home, in the Moves head from ESPN's counter. |
| Roster → Autopilot: hold list | Held / pundit / return / droppable against the bar | Moves → Players we keep | The hold list is the hold decision. The 0 / 0 pp Hold baseline row is gone; each section says its gain is over keeping the roster. |
| Roster → Autopilot: readiness, runs, run log, FA bias, planner, curve, hindsight, eye-test calls | Autopilot audit, same-day swap preview command | Risks: autopilot review (collapsed); the command moves to Moves | The run log is descriptive. Today's step and its preview command attach only to the Moves row that is exactly that swap; with no such row the step reads as text under Risks, with no command. |
| Roster: PlayerValue scorecard | player value v1 prospective/replay record | About | Model validation belongs with the other track records. |
| Trades → Offers | Incoming offers, verdict, counter, three lenses, odds, matchup/ROS effect | Moves → Next 4 weeks, ranked with the board by our gain per week | Same basis as the board (incoming.py prices offers with its LineupValue). Pending badge; the same package shows once, and the offer row keeps that board row's evidence and workbench. Every offer row opens a preloaded workbench. A failed check reads "Offers ?" with a Blocked line. |
| Trades → Trades board (`tradeRows`) | Edges and send-outs, deduped, partner/target caps, gate | Moves → Next 4 weeks | Same selection (odds-checked edges keep reserved places, same caps). Displayed in our private-gain order, per the owner's trade-basis rule (2026-11-04); on main the reserved edges led even when a send-out gained more. |
| `trades` field (ESPN-ranked list) | ESPN-gain packages | Not rendered | Unrendered on main too. It ranks on ESPN gain and includes private losers, so it stays off the page. |
| Trades → SendOutTrade details | Give/get with evidence, three lenses, gate reason, their drop, freed-slot streamer, odds, pitch | Trade row details | Freed-slot credit is labeled: bounded-stream-v1 credits one streamer, so 2- and 3-for-1s are undercounted. No model change. |
| Trades → Playoffs ×2 details | Playoff weighting windows, dates in horizon | Moves → Trade search | |
| Trades → TradeExplore | Partners, flags, sell high, drivers, search counts | Moves → Trade search | Context and diagnostics, not a ranking. |
| Trades → PlayerValue trade ideas | Board reordered by the shadow | Trade row evidence | Same reason as swap ideas. |
| Trades → TradeWorkbench (Custom) | 1–3 player package builder, fit, odds, weighting | Trade or offer row → Try a variant | Preloaded with the row's partner and pieces; any partner or piece can still change. When Next 4 weeks has no trade or offer row, a blank one appears under Trade search. |
| Evidence (scouting) | App rule, market evidence, creator/fact research per player | Trade row details, workbench | Unchanged. |
| League: matchups grid, SeasonRace, Season swings, Activity, Tendencies | League context, season odds, v3 shadows, swing log, transactions, manager inference | Unchanged in content; laid out for 390px | Not a decision Home makes. Our pairing reads us first in our color; card sparklines live in matchup detail. The season card leads with record, playoff and title odds; the forecast name, fallback note, weighting and full table open in a sheet. Tendencies keeps adds a week, style and positions; totals, last move and signals sit in the name's title. |
| Matchup detail | Hero, Daily, Trend, Score, Days for any pairing | Unchanged | Our own matchup is one tap from the Today hero. |
| Settings: league, adds, Jobs, roster event, Pundits | Settings, read-only job runs, pundit pipeline and scorecard | Unchanged | Pundit takes per player show in move details and the player sheet through the eye test. |
| About | Model notes, track record | Unchanged, plus player value v1 scorecard; copy updated for the new layout | |

## Rules this layout keeps

- Display only. No new route, POST, ESPN write or model change. `/api/simulation` carries a
  read-only `schedule` (pro team ids per matchup day, from the cached season schedule), merged in
  `server.py` so `simulation.py` stays out of the change. The autopilot import
  closure is untouched (`autopilot.code_fingerprint()` 14409e1aeb873d36, 61 files).
- Gains stay on their own basis and horizon: stream credited points this matchup, trade
  private pts/week over the trade horizon, playoff odds as rest of season. Nothing sums them.
- Eye-test lines, pundit takes and player value v1 stay labeled as not in decisions.
