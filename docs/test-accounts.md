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

## Local agent setup (one press for the admin)

1. The agent asks for what it needs and sends the admin the link that is printed:
   ```bash
   python3 scripts/cozy-tester.py --ask "Battlefront 1" --ask "Battlefront 2" --share openbf
   ```
   `--share` takes a game or app of the admin's Fridge, such as `openbf`,
   `halo-ce` or `sprout`. The script waits for the answer, so run it in the
   background. If it is stopped, the same command goes on with the same link.
2. The admin opens the link, compares the short code and presses **Approve**.
   That makes the accounts, shares the named libraries read-only and hands the
   keys to the waiting script. Nobody copies anything.
3. The script saves each key in `~/.config/cozy-commons/testers/` (mode 0600).
   Asking again for the same name on that computer uses the saved key.
4. Agents mint fresh 5-minute single-use browser sign-in links on demand:
   ```bash
   python3 scripts/cozy-tester.py --account "Battlefront 1" --target commons --next /arcade
   ```
   Or a short-lived bearer token for API verification:
   ```bash
   python3 scripts/cozy-tester.py --account "Battlefront 1" --mode token --out /tmp/tester-token.txt
   ```

A request and its keys live only in the API's memory, for 30 minutes from the
request or its approval, or until the API restarts. Only the script that asked
can read them. Creating an account by hand at
`https://cozycommons.dev/admin?section=testers` still works; save that key with
`chmod 600` as `~/.config/cozy-commons/tester.key` and leave out `--account`.
