---
name: cozy-commons
description: Use the Cozy Commons remote MCP connector to discover and enable projects, read trip balances, split expenses, record repayments, get and save Beli restaurants, find, book and cancel Resy tables, read Partiful events, read and manage an ESPN fantasy team, and publish or roll back Arcade game packages (verified admins), with confirmed previews.
---

# Cozy Commons connector

Connect to `https://api.cozycommons.dev/mcp` using Streamable HTTP and OAuth
(dynamic client registration + PKCE). Human setup: https://cozycommons.dev/connect.
Google sign-in and consent determine access; do not request pasted API keys.

Call `list_projects` first. Each project shows whether it is enabled for this
user, its tools and the exact `next_step`; follow it. Your tool list contains
only the enabled projects' tools. To use a project that is off, call
`enable_project(project_id)` (ask the user first if they did not ask for that
project). It returns the project's tools and any one-time link step. If the new
tools do not appear in your tool list, refresh it; if your client cannot, ask
the user to reconnect the connector. `disable_project` hides a project's tools
and keeps its data. Trips, Floor Planner, Beli, Resy, Partiful and ESPN are on this connector; other
projects may direct you elsewhere. Use `whoami` to check the signed-in identity.

## Workout

Enable the Workout project to read and manage activities, exercises, and active
sessions. Workout tools use the caller's Commons identity to reach their
account at `workout.cozycommons.dev`.

## Arcade (verified admins)

Publishing an Arcade package takes three steps, because the archive (about 30 MB)
does not fit in a tool argument:

1. `arcade_begin_upload(parts=1)` returns `upload_id` and a signed `upload_url`
   (or `parts` URLs when `parts > 1` for archives larger than 36 MB, sliced into
   `<=24 MB` chunks). PUT the package `.tar.gz` (or each ordered slice) there
   with `Content-Type: application/gzip` within two hours, for example
   `curl -sf -X PUT -H 'Content-Type: application/gzip' --data-binary @package.tar.gz "$URL"`.
2. `arcade_publish(upload_id, sha256, dry_run=true, parts=1)` validates it
   exactly as the admin upload control does and reports the version digest, its
   games, and whether it is new. Nothing is stored or activated.
3. After the user confirms, `arcade_publish(..., dry_run=false, parts=1)` stores
   it (automatically chunking archives >36 MB into content-addressed parts) and
   makes it the version new launches get. Running games keep their version.

`arcade_performance(game?, map_id?, days=7, only_mine=false, report_id?)` says why games were slow
for real players: causes ranked by time lost, maps, graphics cards, and whether the newest package
is slower than the last. `arcade_versions` lists published versions and the active one;
`arcade_activate(digest)` previews, and with `dry_run=false` performs, a
rollback; `arcade_prune(keep_recent=2, dry_run=true)` previews, and with
`dry_run=false` deletes, stale Storage blobs and unreferenced chunks while
preserving the active version, standalone Practice, live recipes, and recent
rollbacks; `arcade_publish_github(tag, sha256, asset_name?, repo?, dry_run=true)`
fetches and verifies a release archive directly from an allowlisted GitHub
repository (`cozycommons/arcade-games` by default) and stores only a ~250-byte
pointer in Storage so runtime loads pull on demand from GitHub instead of
keeping large binaries in Supabase. Build the archive with
`scripts/arcade-publish.py DIR --dry-run`'s deterministic packing (the same
files always give the same digest).

## Beli

Beli needs a one-time link. Until then every Beli tool returns the link step:
send the user to https://cozycommons.dev/account#beli, where they sign in to
Beli on the Cozy Commons page, then retry. Never ask for a Beli password or a
`ccb_` token in chat; no tool takes one. If the page says the account is
connected to another Commons user, the user must sign in as that user.

- `get_restaurant_recs(neighborhood, day?, time?, table_size, limit)`: `day` is
  `YYYY-MM-DD` or a lowercase weekday, `time` is 24-hour `HH:MM`.
- `save_restaurant(name, idempotency_key, city?, dry_run)`: preview with
  `dry_run=true`, show the matched place, and commit with the same key after
  the user confirms. `ambiguous` returns candidates and saves nothing: ask the
  user, then preview the refined name. `already_bookmarked` and `already_ranked`
  mean no change was needed.

## Resy

Resy books real tables and can charge a deposit and a cancellation fee to the
user's card. Link once like Beli: send the user to
https://cozycommons.dev/account#resy to sign in to Resy there, then retry. Never
ask for a Resy password or a `ccr_` token in chat; no tool takes one.

- `find_resy_tables(date, query or venue_id, party_size, time?)`: open slots with
  their `slot_token` and listed fees in cents.
- `list_resy_reservations(scope)`: the user's reservations and their
  `reservation_id`.
- `book_resy_table(venue_id, date, idempotency_key, slot_token or desired_time,
  party_size, payment_method_id?, dry_run)` and
  `cancel_resy_reservation(reservation_id, idempotency_key, dry_run)`: always
  preview first. Show the user the preview's `summary` word for word, including
  the deposit, cancellation fee, deadline, policy and card, and get an explicit
  yes. Then call again with the same arguments, `dry_run=false` and the
  preview's `terms_id`. If the terms changed, nothing happened; show the new
  summary and ask again. If two slots share a time, ask which one and pass its
  `slot_token`.
- If a booking or cancellation says it may have gone through, or is not
  confirmed yet, call again with the same `idempotency_key` and the same
  arguments, later if asked. Never switch to a new key and never book the same
  table another way: the retry checks Resy and never sends twice. If it stays
  unconfirmed, ask the user to check the Resy app.

## Partiful

Partiful is read-only. Link once like Beli: send the user to
https://cozycommons.dev/account#partiful, where they enter their phone number
and the code Partiful texts them, then retry. Never ask for the code or a
`ccp_` token in chat; no tool takes one.

- `get_partiful_events(scope?, start?, end?)`: the user's events. `scope` is
  `all` (default), `hosted`, `rsvps` or `invited`; `start`/`end` are inclusive
  `YYYY-MM-DD` bounds on the event date. Each event has its `id` and the user's
  own `rsvp_status`.
- `get_partiful_events(event_id)`: one event's details. Pass the ID alone.
  Guest lists are never returned. "Event not found" means the user's Partiful
  session cannot see it; list events to find the right ID.
- If Partiful rejects the stored session, the user onboards again and relinks.

## ESPN

ESPN fantasy basketball. Link once like Beli: send the user to
https://cozycommons.dev/account#espn to sign in to ESPN there (or paste their
espn_s2/SWID cookies there), then retry. Never ask for an ESPN password, cookies
or a `cce_` token in chat; no tool takes one.

- Read with `get_fantasy_league(view)` (`league` gives `your_team_id`; `team`
  defaults to the user's own team), `get_fantasy_trends(kind)` and
  `get_fantasy_activity(kind, proposal_id?)`.
- Every change is two steps. `propose_fantasy_change(kind, ...)` validates a
  lineup, roster edit or trade and sends nothing; it returns a `proposal_id` and
  a `summary`. Show the user the summary. `approve_fantasy_change(kind,
  proposal_id, idempotency_key)` previews again (`dry_run=true`); only after the
  user explicitly approves that exact change, call it with `dry_run=false`.
  Approving is real: players are added and dropped (a waiver target becomes a
  claim), a trade offer reaches the other manager, a lineup moves players.
- Proposals expire after 30 minutes; propose again for a fresh one. Use one key
  per approval.
- If an approval may have gone through or is not confirmed, call again with the
  same `idempotency_key` and arguments, later if asked. Never switch keys for
  the same proposal and never re-propose the same edit or trade to get around
  it: the retry rereads ESPN and never submits twice. If an edit or trade stays
  unconfirmed, ask the user to check the ESPN app. Only an unconfirmed lineup
  may be proposed again (its message says so): a new run plans from ESPN's
  current lineup.
- If ESPN rejects the stored cookies, the user onboards again and relinks.

## Rules

- Call `get_trip_overview()` to find a trip, then
  `get_trip_overview(trip_id=...)` for exact trip/member IDs and currency.
  Never guess IDs or silently resolve ambiguous names. Use returned IDs verbatim.
- Amounts are integer cents in the trip's currency; no currency conversion.
  Payer amounts must sum to `total_cents`. List participants exactly once.
- Always call writes with `dry_run=true` first. Show the user the returned
  per-person preview (payers, shares and resulting balances), then wait for their
  explicit confirmation. Commit the same arguments with `dry_run=false`.
  A changed split needs another preview and confirmation.
- Generate one unique `idempotency_key` per intended write; use the same key for
  preview, commit and retries. Never generate a fresh key merely because a call
  timed out. New intended writes require new keys; keys are per project and
  cover all trips and write kinds for the signed-in user.
- Read error messages: they name the fix. Use suggested exact IDs only after
  resolving ambiguity with the user. After a repeated revision conflict, reread
  the trip and review a fresh preview before retrying.
- "Not enabled" errors name the fix: call `enable_project` as stated.
- Permission errors mean the user must reconnect and approve the named scope
  (`commons:read` / `commons:edit`). A connection approved before these scopes
  works only for Trips and Floor Planner; for other projects the error asks the
  user to reconnect once. Do not retry with guessed credentials or another
  endpoint.
- `record_repayment` records money already paid. Venmo settlement links do not
  send money; do not claim a payment happened from opening a link.

## Worked examples

These are templates: replace `TRIP_UUID`, `A_ID`, `B_ID`, `C_ID` with exact IDs
returned by overview. Replace each example key with a newly generated UUID for
that intended operation. Confirm receipt total, currency, payer and participants
with the user when unclear.

**Even receipt:** A paid $60 USD for A, B and C. Call `add_expense`:

```json
{"trip_id":"TRIP_UUID","description":"Dinner receipt","total_cents":6000,"payers":[{"member_id":"A_ID","amount_cents":6000}],"member_ids":["A_ID","B_ID","C_ID"],"split_mode":"even","idempotency_key":"EVEN_WRITE_UUID","dry_run":true}
```

Show the returned preview: each share is 2000 cents. After confirmation, repeat
with the same key and arguments, changing only `dry_run` to `false`.

**Percent receipt:** For a separate $60 receipt paid by A, A takes 50%, B 30%,
C 20%. Use the same shape with a new key, `split_mode: "percent"` and
`parts: {"A_ID":5000,"B_ID":3000,"C_ID":2000}`. Parts are positive integer
basis points totaling 10000, not percentages or cents. Preview shares are 3000,
1800 and 1200 cents. Show actual returned results before confirming/committing.

**Exact receipt:** For another $60 receipt paid by A, use a new key,
`split_mode: "exact"` and `parts: {"A_ID":2500,"B_ID":2000,"C_ID":1500}`.
Parts are nonnegative integer cents totaling 6000. Preview, show each person's
share and resulting balance, confirm, then commit with that same key.
Even remainder pennies follow trip member order; percent rounding uses largest
remainders with ties in trip member order. Trust the returned preview.

**Venmo repayment:** The user says B already Venmoed A $20 USD. Verify the trip,
identities, direction and that the payment occurred, then call:

```json
{"trip_id":"TRIP_UUID","from_member_id":"B_ID","to_member_id":"A_ID","amount_cents":2000,"idempotency_key":"REPAYMENT_WRITE_UUID","dry_run":true}
```

Show the returned per-person balance changes. On confirmation, call
`record_repayment` again with the same arguments and key, `dry_run=false`.
This records the repayment; it does not initiate a Venmo payment.
