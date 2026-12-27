# Cozy Trips

Cozy Commons project at `/trips`, with its authenticated API under `/trips`.

## Integration plan and delivery — 2026-10-23

Status: core shipped and hosted acceptance passed, 2026-10-23; the demonstrated
document-cache follow-up is also deployed and verified. Deliver the core functionality,
complete end-to-end verification, database migrations, and a PR with passing CI
for the existing release path. Track live feature/test status in
[`cozy-trips-tests.md`](cozy-trips-tests.md). The implementation uses the normal
Commons frontend/backend and hosted Supabase. A captured Splitwise trip reconciles
exactly in both local and hosted Supabase. Shared account/profile reuse passes
real local Auth/API and browser checks. Actual Commons Google OAuth, canonical
Dice identity, hosted source reconciliation and core mutations pass; see the hosted record.
This plan supersedes the prototype's completion claim below.

### Outcome and stopping point

Matt and the friends on one existing Splitwise trip can open Cozy Trips from
Cozy Commons, use the existing Commons login, recognize their profiles, and see
the trip's actual expenses and balances. They can add or edit an expense and
record an outside repayment. An agent can operate the same labeled controls or
authenticated API. Stop when that one trip reconciles and the acceptance checks
below pass; further features stay parked.

Cozy Trips belongs to the `cozycommons/cc` monorepo, its normal React app at
`/trips`, shared FastAPI backend, and existing Supabase identity system. Use the
normal Commons build and release path. The local checkout's directory name does
not define a separate product, repository, deployment, or account system.

### Immediate delivery unit: one imported trip in Commons

1. **Establish the real source and a reconciliation target.** Inspect the
   existing authorized Splitwise session and look for an available export before
   asking Matt for data. Prior account work references `NITEHARTS 26`; verify its
   current contents and suitability rather than importing old conversation
   totals. Capture one trip read-only using an export, supplemented by visible
   account data if needed. Record members, currencies, expenses, payer amounts,
   individual shares, repayments, available source IDs, and current net balances.
   Keep raw personal data and identity mappings in ignored local storage. Commit
   only synthetic fixtures. Dismiss optional Pro prompts; stop at a genuine
   paid-feature restriction without subscribing or bypassing it.

2. **Integrate with the existing Commons session and profiles.** Use the shared
   Supabase singleton, Google login, canonical `auth.users.id`, and normal backend
   authentication. Preserve the requested trip or invitation through login and
   reload. Resolve display name/avatar from an existing Dice profile when
   available, then authenticated display metadata, with a guest label for an
   unclaimed trip member. Profile reads expose only needed display fields to
   authorized users. Do not create Dice game records as a side effect of opening
   Trips. Explicitly map Splitwise member IDs to known Commons user IDs; matching
   names alone never links accounts or grants access. Friends without Commons
   accounts remain distinct trip members and can claim their place by invitation.

3. **Import with a preview and exact accounting.** Show the source trip, people
   mapping, expenses, repayments, and any unsupported records before saving.
   Preserve available source IDs and import provenance. Re-importing the same
   snapshot adds nothing; distinct identical-looking expenses remain distinct.
   If an export omits stable IDs, retain a snapshot manifest and row identities
   rather than silently merging rows by description or amount. Validate and save
   the import atomically. Keep integer minor-unit accounting and revision checks.
   Retain the existing ledger structure unless the observed source requires a
   small extension, such as multiple payers. Do not silently approximate splits,
   currencies, settlements, or missing history. Require exact per-person net
   balance reconciliation for each currency before declaring the import complete.

4. **Fit the existing Commons interface.** Use the shared Commons navigation and
   `/design` components, spacing, typography, controls, dialogs, and avatar
   conventions. Compare the actual Commons and Dice screens before changing the
   Trips layout. Make the trip ledger and add-expense action the primary content;
   reduce the prototype's oversized introduction and decorative postcard. Reuse
   components where they fit, with mobile access and stable accessible names for
   computer use. Avoid a platform-wide design or profile-system rewrite.

5. **Verify the complete trip workflow.** Run focused import, identity,
   authorization, accounting, and conflict checks, plus the normal frontend
   build. Through computer use, enter Trips from Commons, authenticate, open the
   imported trip, inspect participants and balances, edit an expense, reload,
   record and undo a repayment, and return to Commons/Dice with the session
   intact. Use a local working copy for changes to imported financial records;
   preserve the captured source snapshot. Verify the same route on desktop and
   phone through the private Tailscale preview. Leave a concise reconciliation
   report and record which checks used synthetic versus actual accounts.

### Acceptance evidence

- Commons opens `/trips` through its normal navigation and build; `/dice` keeps
  working. The interface uses existing Commons components and conventions.
- Existing Commons Google login opens the intended Trips destination. The same
  canonical user ID and appropriate existing profile appear across projects;
  session persistence and sign-out work across navigation and reload.
- The captured source and imported trip have matching members, expense and
  repayment counts, and exact per-person net balances for every included
  currency. Every excluded or unsupported record is explained; unresolved
  differences prevent acceptance. Re-importing the same snapshot changes no
  records or balances.
- A second member can claim the intended place without duplicating a person or
  changing their historical shares. An unrelated account cannot read or mutate
  the trip, including through the Data API.
- Add/edit and repayment/undo persist and update balances correctly. Concurrent
  changes produce a reviewable conflict. Native labels and API errors support
  agent operation without a second permission or credential system.
- Desktop and phone computer-use evidence covers the workflow above. A working
  synthetic local preview is recorded as local evidence only.

### Environment boundary

Develop, migrate, and exercise database writes against loopback Supabase, using
the repository's existing guards. Do not reset shared services or weaken those
guards. Use the normal Commons application composition for integration checks;
retain the isolated Trips harness only as a regression fixture where useful.

The user explicitly approved the hosted audit, merge, rollout and import on
2026-10-23 after reviewing the PR's target, migration changes and rollback plan.
The normal release applied Trips migrations 1/2 and real Google SSO succeeded at
the existing Commons origin. The guarded local harness remains loopback-only.
Future production-connected work still follows `AGENTS.md`; creating a plan alone
does not authorize it. Local test users never substitute for actual SSO evidence.

### Outside this slice

Continuous Splitwise synchronization, all-account migration, exchange-rate
conversion, payment processing, receipt OCR, notifications, a new global profile
platform, separate agent credentials, and a separate Trips deployment.

### Recorded next workflow: draft purchases and receipt matching

Requested 2026-10-23 for later delivery. Any trip member, including through their
personal agent using that member's trip permissions, can create a placeholder
purchase before the receipt is available. It can contain free text, rough
calculations, and who picked up which items. For example: at Safeway, one person
picked up two Gatorades while four friends bought protein shakes.

Other members or their agents can enrich that same entry with trip metadata and
later link the matching receipt and receipt items to the original purchase
context. This is the "join": match the receipt evidence to an existing draft,
then review people, amounts, and the split before confirming the expense.
Preserve the original notes while matching. Draft estimates do not affect
balances; confirming the expense posts its validated amounts. Repeating a receipt
match or confirmation must not create a duplicate bill.

This direction remains parked for a separate increment after the completed core
release. It does not add receipt OCR or a new agent credential platform to the
current implementation slice.

Current state: [PR #85](https://github.com/cozycommons/cc/pull/85) merged and
deployed as `efbaf35`; all five PR and main CI jobs passed. Real Google/profile,
hosted import/repeat/field reconciliation, privacy and synthetic mutation checks
pass. [PR #86](https://github.com/cozycommons/cc/pull/86) merged as `05854ed` after
all five PR checks passed. Its frontend webhook rollout and hosted cache/navigation
checks passed, and all five merged-main CI jobs passed in run `39934493875`.
Backend remains on `efbaf35`; both containers are healthy. This goal's core
delivery and acceptance work is complete.
Branch `fix/trips-document-cache` records the final verification. Raw account
data stays ignored. The later draft-purchase workflow remains parked.

## Prototype scope (historical)

Friends share a trip ledger: add named members, invite each friend to claim their
place using the existing Supabase login, add/edit/delete expenses, split equally
among selected people or by exact amounts, see balances and suggested repayments,
and record or undo repayments. A trip uses one currency with two decimal places.
Use the existing Commons tokens and shared sign-in session. All members can manage
expenses; the trip creator manages member invitations. Recorded repayments do
not initiate payments.

No exchange rates, receipt OCR, payment processing, notifications, or separate
agent credential system in this increment. The UI uses native labeled controls;
the same authenticated HTTP API is documented by FastAPI OpenAPI.

## Implementation decisions

- Cozy Trips is the `/trips` feature in `cozycommons/cc`; develop it in the
  existing monorepo checkout. This machine currently uses
  `/home/matthewho/repo/cozy-trips` in WSL. That path is a local environment
  detail, not a separate Trips repository or a WSL-only product requirement.
- One JSON ledger per small trip in Supabase Postgres, atomically updated with a
  revision check. Concurrent edits return 409 rather than overwrite each other.
- Integer minor units for all money; deterministic remainder distribution and
  zero-sum balances. Server validates every participant and exact split.
- RLS permits members to read only their trips. Client writes are revoked;
  authenticated API commands authorize membership before using the server client.
- Invitations use one-use random secrets hashed at rest, sent in link fragments.
- Use a dedicated local Supabase project and ports; never reset the shared stack.
- Local synthetic sign-ins use real Supabase sessions and exist only in the local
  development entry point. Production continues to use shared Google sign-in.
- Trips and Dice use the same Supabase singleton, canonical user UUID, and normal
  shared backend. Existing Dice names/avatars are resolved only for linked trip
  members. Source names remain in the ledger; opening Trips never creates a Dice
  profile or links accounts by matching names/emails.

## Run locally

Requirements: Node 22, Python 3.12, Docker, and `psql`. Follow the repository's
supported development tooling. The commands below are Bash examples; this
machine currently runs them in WSL. Native Windows tools can be used where
supported; a complete native Windows setup has not been verified here. Install
the repository's locked dependencies and a backend virtual environment, then:

```bash
cd /path/to/cc  # the existing cozycommons/cc checkout
projects/commons/backend/.venv/bin/python scripts/trips-dev.py setup
projects/commons/backend/.venv/bin/python scripts/trips-dev.py run
```

`setup` starts the dedicated `cozy-trips-local` Supabase project, applies all
normal release migration families, and creates missing synthetic Matt/Alex/Jamie
users plus Matt's explicit sandbox Dice profile. The preview runs `main.app`,
including the normal Commons, Dice and Trips APIs. It preserves existing ledger
data and never resets another project's stack. Keys are
read from CLI status into process memory, not committed or written to dotenv.
The Docker network publishes only to 127.0.0.1, and the runner verifies that.

- UI: `http://localhost:8815/trips`
- API/OpenAPI: `http://localhost:8011/docs`
- Supabase API/database: loopback ports 55321/55322
- Private phone preview: `https://<host>:8451/trips`, where `<host>` is a tailnet name
  allowed by both `projects/commons/web/vite.trips.config.js` and
  `infra/supabase/trips-local.toml`

Use the local account buttons to exercise actual Supabase sessions. Google OAuth
continues to use the existing shared client in the normal app; it is deliberately
not offered by the isolated local demo, whose OAuth provider is not configured.
The local config cannot build in production mode. The normal production build
does not contain synthetic account credentials or demo controls.

For production-bundle acceptance against the same local database, first sign in
using the development controls, stop only this runner, then run:

```bash
projects/commons/backend/.venv/bin/python scripts/trips-dev.py run --built
```

This builds the normal production app and serves it through the same local
proxies. The existing session persists, but synthetic sign-in controls are absent;
the local Google provider remains unconfigured. Restart without `--built` to
restore development controls. A browser filter blocks the raw `/src/dice/App.jsx`
development module on the verification machine; the built Dice route loads and
was used to verify canonical identity and cross-project sign-out.

The phone preview uses Windows Tailscale Serve on the existing tailnet, port
8451, proxying the WSL frontend at port 8815. Other Serve routes were compared
before/after and preserved. The preview server must remain running. To remove
only this forwarding later, use `tailscale serve --https=8451 off` on its host.

## Agent API

In plain language, an agent can read who owes whom and add or edit an expense
through the same labeled forms you use, or through the API below. It acts with
the signed-in person's existing trip permissions. There is no separate agent
mode or extra access. Clear field labels, explicit save actions, validation
errors and revision conflicts make its actions inspectable. A repayment records
a payment that already happened; it does not send money.

Use `Authorization: Bearer <existing Supabase access token>`. All endpoints below
are relative to the backend `/trips` prefix. The UI uses these same commands.

| Endpoint | Operation |
| --- | --- |
| GET /me | Caller's display profile plus `venmo_username` / `venmo_confirmed` and `is_admin` |
| PUT /me | Set or clear (`null`/empty) the caller's own `venmo_username` |
| GET /groups | List the caller's trips |
| POST /imports/preview | Validate a Splitwise snapshot and preview the reconciled trip |
| POST /imports | Atomically save that snapshot, or reopen the identical existing import |
| POST /groups | Create: UUID id, name, currency, display_name |
| GET /groups/{id} | Full trip, integer balances, suggested transfers, revision |
| PUT /groups/{id} | Creator renames the trip: name, revision |
| DELETE /groups/{id} | Creator deletes the trip and its ledger for everyone: revision |
| POST /groups/{id}/members | Creator adds a named person; returns a one-use invite |
| PUT /groups/{id}/members/{member} | Creator renames someone who hasn't joined: name, revision |
| DELETE /groups/{id}/members/{member} | Creator removes someone on no expense or payment: revision |
| POST /groups/{id}/members/{member}/invite | Creator rotates that person's invite |
| PUT /groups/{id}/members/{member}/venmo | Creator sets/clears a username for someone who hasn't joined |
| POST /groups/{id}/invite-preview | Before joining: trip name, inviter, the invited place's name and balance, or `already_member` |
| POST /groups/{id}/members/{member}/link | Admin creator links an unlinked person to an existing account (`user_id`) |
| POST /groups/{id}/members/{member}/unlink | Admin creator undoes a link (`user_id` it expects); returns a fresh invite |
| GET /admin/groups/{id}/link-suggestions | Admin creator reviews name-match suggestions; read-only, `no-store` |
| POST /groups/{id}/join | Claim an invitation with invite_token |
| POST /groups/{id}/expenses | Create an expense |
| PUT /groups/{id}/expenses/{expense} | Edit an expense |
| DELETE /groups/{id}/expenses/{expense} | Remove an expense |
| POST /groups/{id}/expenses/{expense}/restore | Bring back the most recently deleted version of an expense |
| POST /groups/{id}/repayments | Record an outside repayment |
| DELETE /groups/{id}/repayments/{repayment} | Undo a repayment record |

Linking is an explicit, one-person-at-a-time confirmation, for example after
reviewing an imported trip. Only a Cozy Commons admin (the verified emails Dice
already trusts) who also created the trip can link, unlink or see suggestions; an
ordinary creator could otherwise enrol any account and read its profile and Venmo
username. A link gives that account full trip membership, exactly as if they had
accepted an invitation: they can read and edit the ledger, the place's pending
invitation stops working, and Pay/Request switch to the account's own Venmo
username. Linking refuses an already-linked place, an account already on the
trip, and an ID with no account.

Unlinking corrects a wrong link: the account loses access, the place keeps its
name and history, and a fresh one-use invite lets the right person claim it. The
creator's own place can't be unlinked, and unlinking names the account it expects
to remove, so a stale review can't revoke a corrected link. Both actions appear in
activity and in an untrimmed `account_links` audit (actor, member, account, time)
kept in the trip row. The app's trip responses omit it, but members can read their
whole row through the Data API, so it holds only account IDs, never names or emails.

Suggestions compare unlinked members with account and Dice display names (case,
accents, nicknames, last initials) and return candidates with their Venmo
usernames. They flag ambiguous matches, scores below 0.9, and any lone first name,
even an exact one. A name match is never proof: the People tab's **Link people to
accounts** review spells out the access and Venmo change before each link. The
endpoint returns no emails or other metadata, is never cached, and writes nothing.
Candidates also carry their avatar for recognition, but only the normalized name and
Venmo username count as telling two accounts apart: when another eligible account,
shown or not, shares both, the candidate is flagged `lookalike` and can't be linked;
send that person an invite link instead. The link endpoint enforces the same rules
and refuses any account that isn't a scored candidate for that person (422).
A link confirms against the revision its suggestions were built from, so a trip
changed in the meantime returns 409 and the review refreshes.
An agent may prepare the review; the admin confirms each link.

Every mutation to an existing trip except joining includes the `revision` the
caller last reviewed. Edits, deletes and trip/people changes require the current
revision: 409 means reload and review; never blindly retry or overwrite another
edit. Adding an expense or repayment, or restoring a deleted expense, doesn't
depend on the rest of the ledger, so the server accepts it against an older
revision and adds it on top of whatever was saved since. Expense/repayment IDs are client-generated UUIDs. Resending
an identical create (same ID and the same resulting record) returns the trip
without saving twice; the same ID with different details returns 409. Date fields
use YYYY-MM-DD.

Expense input: id, revision, description, amount_minor, paid_by (member UUID),
split_mode (`equal`, `exact` or `shares`), participants (member UUIDs), shares,
date, category, notes. For `exact`, shares maps each participant to nonnegative
integer minor units that sum to the amount. For `shares`, it maps each
participant to an integer weight 1–1000; the saved expense keeps `weights` and
integer `shares`, with leftover pennies going to the largest remainders, then
member order. Equal splits distribute remainder pennies in member order.
Repayment input: id, revision, from_member, to_member, amount_minor, date, notes.
Positive balances mean owed; negative balances mean owing.

### Settlement contract

Every public trip includes `transfers` and `settlement: 'fewest' | 'greedy'`.
Transfers keep the shape `{from_member, to_member, amount_minor}`. All amounts
are integer minor units; every suggested payment goes from a net debtor to a
net creditor. Applying the suggestions clears all balances, and the total paid
equals the sum of positive balances (the least money that can change hands).

With at most **16 nonzero balances**, `settlement` is `fewest`: an exact
O(n · 2^n) subset DP maximizes the number of disjoint zero-sum groups. The minimum
payment count is n minus that group count. Each group is settled directly from
debtors to creditors, without intermediary hops. Zero balances do not count
toward the limit; an already square trip returns no transfers and `fewest`.

Above 16 nonzero balances, `settlement` is `greedy`: the existing member-order
matching still minimizes money moved, with no fewest-payments guarantee.
Suggestions are deterministic in trip member order (the balance map's insertion
order). DP ties select the earliest member as the final element of a subset;
within each recovered group greedy matching follows member order, and displayed
transfers are ordered by debtor, then creditor. The UI claims fewest payments
only when `settlement === 'fewest'`; missing mode fields retain the previous
wording for compatibility.

Activity entries carry `kind`, `item_id` and `amount_minor` when they refer to an
expense or repayment. A `delete_expense` entry also keeps the deleted expense so it
can be restored; the restored expense keeps its original ID, creator and splits.

Prefilled, unsaved expense (UI): `/trips/{id}?add=expense&description=Dinner&amount=42.50&paid_by={member}&participants={member},{member}&category=food`
opens the form for review. Sections are addressable with `?tab=expenses|balances|people|activity`.

### Venmo

Trip members carry `venmo_username`, `venmo_confirmed` and `venmo_source`
(`account` for people who joined, `trip` for a username the creator entered for
someone who hasn't joined, else null). Account usernames live in Supabase Auth
`user_metadata.venmo_username`; a self-save writes `venmo_username_provenance`
with `source: self` and `owner_confirmed: true`. Anything else, including the
seeded values, remains unconfirmed until a self-save. None of this is proof of Venmo account
ownership or used for authorization. Joining a trip drops the creator-entered
username in favour of the account's own.

When a linked member opens a trip with an unconfirmed account handle (or no
handle), they first see **Confirm your Venmo**. A tappable Venmo card shows the
public display name, photo (or initials), and handle, and opens
`https://venmo.com/u/{handle}`. **Change handle** opens a debounced live preview;
**Save handle** saves edits, while **Yes, that's me** confirms the initial card.
Both save through `PUT /me` and store
the existing per-user `owner_confirmed` flag. Confirmation applies across trips
and devices, including after signing in again. A previous self-save already
counts as confirmation; creators never confirm someone else's handle. Cancel
returns to the trip list without recording confirmation.

From a suggested payment, the debtor gets Pay and the creditor gets Request.
The UI prepares `https://venmo.com/{username}?txn=pay|charge&amount=12.34&note=…`,
shows recipient, amount and note with copy buttons, and opens Venmo in a new tab.
Query values use `encodeURIComponent`: spaces in notes are `%20`, and literal
plus signs are `%2B`. Do not use form-style `+` encoding for spaces: the native
Venmo app displays those plus signs literally.
Venmo redirects that link to `account.venmo.com/payment-link` with the same
recipient, amount, note and action (checked 2026-10-23, desktop and phone user
agents). The person confirms in Venmo. Opening the link never writes to the trip.
Recording the payment is a separate explicit action whose ID is fixed per dialog,
so retries cannot record twice. Venmo is offered only for USD trips. Without a
username the dialog keeps the copyable amount/note and asks the creator (or the
person) to add one.

### Splitwise snapshot contract

Both import commands accept `{snapshot, own_member_id}`. `snapshot` uses format
`cozy-trips-splitwise-v1`: source group ID, name, currency, capture time, members
with stable source IDs, expenses with source IDs/payer/exact integer shares/date,
repayments, and every member's expected net balance. The API schema is documented
by FastAPI OpenAPI. The selected source member is linked to the authenticated
caller. Other people stay unclaimed until they accept an invitation; names alone
do not grant account access.

The preview validates the whole snapshot and exact ending balances before any
write. Saving uses one row insert. Stable IDs and a content digest make retries
and concurrent identical imports safe. A changed source snapshot or owner
mapping returns 409 for review, preserving the current ledger. Reopening an
identical import preserves subsequent Trips edits and source IDs.

For the browser-captured all-time printable summary, the local conversion tool
accepts rendered headings/tables, visible expense IDs, and an explicit member-ID
map. It cross-checks each person's paid/share amounts, group ending balances,
and group UI dates against the printable view's UTC day. It never queries
Splitwise's hidden state or sends changes to Splitwise.

```bash
PYTHONPATH=projects/commons/backend projects/commons/backend/.venv/bin/python -m trips.splitwise \
  .trips-dev/private/splitwise-printable.json \
  --expense-ids .trips-dev/private/splitwise-expense-ids.json \
  --member-ids .trips-dev/private/splitwise-member-ids.json \
  --currency USD --output .trips-dev/private/splitwise-snapshot.json
```

Select that snapshot under **Import from Splitwise**, choose your person, review
all balances, and save. The printable adapter requires complete all-time
expense history with one payer per expense and unambiguous source IDs. It stops
on incomplete/unsupported payment rows, multiple payers, refunds, or ambiguous
descriptions. The canonical snapshot API supports separately captured repayments.
Raw source files and local copies of personal trips remain ignored and are never
committed as fixtures.

## Compact UI follow-up — 2026-10-23

The user requested a cleaner existing interface comparable to Dice, keeping the
Commons palette. The follow-up removes decorative slogans, large serif hero
headings, duplicated companion summaries and the footer. Trip cards become
compact rows. The trip opens directly into a smaller title/summary and expense
list, with a plain balances panel and the same labeled forms and commands.
Mobile expense views omit the duplicate balance panel; the Balances tab retains
it. Expense, invitation and repayment permissions and accounting are unchanged.

Two known synthetic local acceptance ledgers were removed after a private backup;
the imported source copy was compared before/after and preserved. Test fixtures
and the guarded local account harness remain available for regression checks.
The empty hosted release-check ledger was also backed up and removed under the
user's cleanup request. Whole-row equality guarded the delete and the real
imported row's fingerprint remained unchanged. No application name filter was
added to conceal test data.

Read-only inspection of the connected Splitwise dashboard and All expenses view
found one visible group and the same 14 source entries, with no additional group
or non-group expenses shown. Broader import needs the intended account/source
and scope clarified. Do not manufacture trips to populate the list.

Venmo direction agreed: an optional username on the person's existing Commons
identity and a prepared person/amount/note request from balances, reviewed in
Venmo before submission. Record the actual repayment separately.

On 2026-10-23 the user supplied and confirmed six username mappings and explicitly
requested the seed. They were saved on those existing Supabase Auth accounts as
`user_metadata.venmo_username`. `venmo_username_provenance` contains `source`
(`matt_provided`), `provided_by_user_id`, `provided_at`, and `owner_confirmed`
(`false`). These fields are display data, never authorization or proof of Venmo
account ownership. No Dice profile is created or repurposed. The raw mappings
remain private and ignored; the complete pre-update metadata and verified
receipt are backed up with mode 0600 on the hosted server. Fresh Admin API reads
confirmed every username/provenance value and preservation of all other metadata,
app permissions and login identities. Dice display profiles and the complete
imported trip row remained unchanged. No schema migration is needed for this
metadata-only seed. Profile editing, trip display and Pay/Request composition
are not implemented yet; consume these same fields in that next increment.

The compact UI shipped through [PR #87](https://github.com/cozycommons/cc/pull/87)
as `2494643` after all five PR checks passed. The frontend webhook rollout and
hosted account/list/ledger, cache and health checks passed. The unchanged backend
remains on `efbaf35`. Final release evidence is in `cozy-trips-tests.md`.

## Verification and handoff

2026-10-22: implemented locally on `feat/cozy-trips`; no remote push or production
database change. Uses the shared design tokens, buttons, typography and shelf
link. Dice loads lazily so entering Trips does not load Dice's full module graph.
No additional model provider was configured; Claude was unavailable in the shells.

Focused verification:

- 19 frontend checks: routing/shared provider, penny input, and accessible form
  labels plus exact-split error/draft preservation.
- 18 backend checks passed, including real local Supabase sessions, persistence,
  one-use invitations, member authorization, direct Data API RLS, denied browser
  writes, malformed money, concurrent-write conflict, edits, deletes, repayments,
  undo, shared migration-runner wiring and the existing shared startup guards.
  One pre-existing full Dice/Commons DB
  integration check is skipped because that separate test database is not owned.
- Supabase security advisors: no issues. Production Vite build passes; synthetic
  demo account credentials are excluded from the production output.
- Computer use in Chrome through the private URL: create Cabin weekend, add Alex
  and Jamie, split $120.01 equally with the extra penny assigned correctly, add
  a $90 exact split, reject an incorrect split while keeping its draft, edit the
  cabin to $150, reload and retain the $240 ledger and $70 balance, sign out and
  claim Alex's invitation, edit as Alex, record Jamie's $70 repayment, and verify
  all three balances become zero. Removal confirmation/cancellation also checked;
  destructive command behavior is verified by the real API tests.
- Desktop and 390x844 phone layouts inspected. Page and dialog have no horizontal
  overflow; expense cancellation leaves the persisted ledger unchanged.

The synthetic Cabin weekend remains available to explore with Matt or Alex.
The local server and dedicated Supabase instance are left running for the user.
Live Google OAuth and a production rollout remain outside this local delivery.

### Preview lifetime repair (2026-10-23)

The first preview stopped when its temporary command session ended, leaving
Tailscale returning HTTP 502. The host now runs the preview through the enabled
per-user `cozy-trips-preview.service`. It starts the existing idempotent local
setup and runtime commands with Node 22, independently of agent command sessions,
and restarts the owned preview if it exits. The host's existing user lingering
setting was already enabled and was not changed. The database and Tailscale
forwarding were preserved. The host must remain awake and on the tailnet.

In this WSL host, inspect it with `systemctl --user status cozy-trips-preview`;
logs are in `journalctl --user-unit cozy-trips-preview`. The service configuration
lives in the host's user configuration, not in the shared application code.

Main changed files: `projects/commons/backend/trips/`, `projects/commons/web/src/trips/`, the shared backend
and frontend route wiring, the Commons shelf, the shared migration runner,
`scripts/trips-dev.py`, and `infra/supabase/trips-local.toml`. Focused tests live beside
the frontend and in `projects/commons/backend/tests/test_trips.py`.

The synthetic Cabin weekend remains a regression fixture. The proposed
integration plan above defines the next delivery; this historical prototype
handoff does not establish that Cozy Trips is ready for actual Commons users.

### Public Venmo previews

`GET /trips/venmo/profile?handle=…` requires a signed-in Cozy user and returns a
small public profile projection, or `{found:false}` on failure. It parses
Venmo's unofficial public `__NEXT_DATA__` user first, then Open Graph tags.
Only HTTPS images on `pics-v3.venmo.com` are accepted. Redirects and cookies
are disabled; responses have a size limit and a short fetch budget.

The bounded process-local cache lasts 24 hours for hits and five minutes for
misses; uncached lookups are limited to 30 per user per minute per worker. No
profile data is persisted. The same card appears in person and Pay/Request
sheets. Missing/inactive profiles retain the public profile link.

390px synthetic confirmation screenshots: [before](images/venmo/before-390.png),
[after](images/venmo/after-390.png). Parser and endpoint tests use saved synthetic
HTML and a mock transport; they never contact Venmo.
