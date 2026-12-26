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
- **Read-only sharing:** A new test account can read every Fridge library its
  owner has published. `commons_share_fridge_with_test_account` adds the missing
  `fridge_library_grants` when the account is created and at each key exchange or
  sign-in link, so it also gets what the owner publishes later. Its key therefore
  reads the owner's whole Fridge: keep it private.
  To limit an account, turn off **Read everything in my Fridge** on the Test
  accounts page. Taking any library away there or in
  [Fridge Sharing](https://cozycommons.dev/fridge?view=sharing) turns it off too, and
  nothing is added after that. Accounts from before migration 0125 start with it off.
  Test accounts can read and stream granted libraries, never mutate or delete
  the owner's files.
- **Arcade games:** For the emulator save vault only, a test account's `roms`
  libraries include the ones its owner shares with it. Its saves are its own, so
  testing never changes the owner's.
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
3. Agents can now mint fresh 5-minute single-use browser sign-in links on demand:
   ```bash
   python3 scripts/cozy-tester.py --target sprout
   python3 scripts/cozy-tester.py --target commons --next /fridge
   ```
   Or mint a short-lived bearer token for API verification:
   ```bash
   python3 scripts/cozy-tester.py --mode token --out /tmp/tester-token.txt
   ```
