# Test accounts & read-only sharing

Verified Commons admins can create isolated test accounts at
`https://cozycommons.dev/admin?section=testers` so agents and test runners can
exercise Sprout, Fridge, Arcade, and other Cozy Apps without anyone signing in
with a personal Google account.

## Security model

- **Separate identity:** Every test account gets its own `auth.users` UUID and
  synthetic `@testers.cozycommons.invalid` address. It can never authenticate as
  a real person.
- **Hard privilege ceiling:** Test accounts are excluded from
  `public.commons_accounts`, rejected by `require_admin`, and blocked by
  `require_live_user` (so they cannot become admins, claim project email
  invites, manage third-party linked accounts, approve Fridge/Coach devices, or
  manage grants).
- **Read-only sharing:** Owners grant specific Fridge libraries (Sprout courses,
  games, videos, Kids packs) via `fridge_library_grants`, either directly on the
  Test accounts page or in [Fridge Sharing](https://cozycommons.dev/fridge?view=sharing).
  Test accounts can read and stream granted libraries, never mutate or delete
  the owner's files.
- **Revocable credentials:** Agent keys (`cct_...`) are stored only as SHA-256
  hashes and shown once on creation or rotation. Browser sign-in links carry a
  5-minute, single-use opaque code in the URL fragment (`#code=...`) bound to
  one exact target host. Deleting a test account immediately revokes its keys,
  sign-in codes, Fridge grants, and Auth user. If the owning admin is ever
  demoted, the database RPCs immediately reject exchanges and sign-in redemptions.

## Local agent setup (no manual Google sign-in)

1. Open `https://cozycommons.dev/admin?section=testers` and create a test
   account (for example, `Sprout QA`).
2. Save the shown `cct_...` key once in a private local file (never commit it or
   paste it in chat):
   ```bash
   mkdir -p ~/.config/cozy-commons && chmod 700 ~/.config/cozy-commons
   umask 077 && cat > ~/.config/cozy-commons/tester.key
   # paste key, press Enter, then Ctrl-D
   ```
3. Toggle on read-only access for **Sprout** (or any other Fridge library) on
   the test account card or in `/fridge?view=sharing`.
4. Agents can now mint fresh 5-minute single-use browser sign-in links on demand:
   ```bash
   python3 scripts/cozy-tester.py --target sprout
   python3 scripts/cozy-tester.py --target commons --next /fridge
   ```
   Or mint a short-lived bearer token for API verification:
   ```bash
   python3 scripts/cozy-tester.py --mode token --out /tmp/tester-token.txt
   ```
