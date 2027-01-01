# Test accounts

A test account is a separate person that agents sign in as, so nobody has to use
their own Google account to try an app. Verified Commons admins manage them at
`https://cozycommons.dev/admin?section=testers`.

## Connect an agent

### Fungible tester pool (recommended)

1. The agent runs this and sends the owner the link and code it prints:
   ```bash
   python3 scripts/cozy-tester.py connect --pool
   ```
2. The owner opens the link on any device, checks the code and taps **Allow**.
3. The pool key is saved on the agent's computer (`~/.config/cozy-commons/tester-pool.key`,
   mode 0600). It is never printed or shown to the owner.

With one pool key, the agent can create, reuse, list, delete and sign into up to 20
isolated test accounts without asking the owner again. If `--account` is omitted, the
server picks the next unused Cozy persona name (such as `Crispy Mango`, `Sleepy Otter`,
`Turbo Pancake`).

```bash
python3 scripts/cozy-tester.py --account "Crispy Mango" --target commons --next /arcade
python3 scripts/cozy-tester.py --roster 4 --mode token
python3 scripts/cozy-tester.py pool list
python3 scripts/cozy-tester.py pool delete <account-id>
```

### Single or fixed accounts

To bind a computer to one account or a fixed list of up to 20 accounts instead of a pool:

```bash
python3 scripts/cozy-tester.py connect
python3 scripts/cozy-tester.py connect --count 4
python3 scripts/cozy-tester.py connect --account "Player 1" --account "Player 2"
python3 scripts/cozy-tester.py --account "Player 1" --target commons --next /arcade
```

The link lasts an hour and works once. `--count N` picks `N` fun Cozy persona names
(1 to 20) in one link. A name the owner already has is reused, and a new name makes a
new account, so asking again never makes a second set. Single-account keys are saved
under `~/.config/cozy-commons/tester.key` or `~/.config/cozy-commons/testers/`. If no
per-account key exists for `--account`, the CLI automatically uses `tester-pool.key`.
`--name` sets what the computer is called, and `--replace` saves a new key over the
old one. The old key works until the owner disconnects it.

## Sign in

Sign in as often as needed. Each link lasts 5 minutes and works once:

```bash
python3 scripts/cozy-tester.py --target sprout
python3 scripts/cozy-tester.py --target commons --next /fridge
python3 scripts/cozy-tester.py --mode token --out /tmp/tester-token.txt
```

## Test Sprout's first visit

`POST /api/sprout/test/reset` empties the signed-in test account's own Sprout data and gives up
its family seats. The Apps manager marks a test account from `app_metadata.commons_test_account`
in Supabase's live answer, and the edge passes that mark to the app as
`X-Commons-App-Test-Account`. Everyone else, admins and agents included, gets a 403. To
reset and time first and return visits, run `npm run cold-load` in `projects/sprout`.

## What it can open

**All my Fridge files** is on for new test accounts. It gives read-only access to
all the owner's Fridge libraries, including ones published later. Turn it off to choose
libraries one by one, there or in [Fridge Sharing](https://cozycommons.dev/fridge?view=sharing).
While it is on, single libraries cannot be taken away, and both sharing pages say so.
Test accounts made before this setting existed have it off.

## Security model

- **Separate identity:** every test account has its own `auth.users` row and a
  synthetic `@testers.cozycommons.invalid` address. It cannot sign in as a real person.
- **Hard privilege ceiling:** test accounts are left out of `public.commons_accounts`
  and refused by `require_admin`, `current_user_live`, and default `require_live_user`
  on every credential, OAuth, admin, vault, and share-link route. They cannot become
  admins, manage connected accounts, approve devices or share files. The only exception
  is three live-verified Arcade token routes, `POST /arcade/web-profiles/{game_id}/token`,
  `POST /arcade/bo1/fridge/token`, and `POST /arcade/mw2/fridge/token`
  (`current_user_live_arcade` / `require_live_user(..., allow_test_accounts=True)`),
  which mint short-lived signed tokens scoped to the test account's Arcade gameplay and
  read-only BO1/MW2 Fridge streams.
- **Read-only:** `commons_test_accounts.opens_everything` and `fridge_library_grants`
  only let an account read and stream. They reach the owner's own libraries, never
  libraries other people shared with the owner.
- **Connecting:** the agent keeps a secret that never appears in the link. The link
  only names the request. A signed-in admin must allow it, and the key goes to
  whoever holds the secret, once. If the owner stops being an admin before then,
  no key is issued.
- **Easy to stop:** each computer has its own key (`cct_` for an account, `cctp_` for a
  tester pool), stored as a SHA-256 hash. Pool endpoints check live admin status on every
  request and have the exact same privilege ceiling as individual test accounts (up to 20
  isolated synthetic accounts, read-only Fridge access, never admin or real-user access).
  Disconnecting a computer or pool stops its new sign-ins immediately. A session it
  already opened lasts until it ends on its own, so delete the test account to stop
  new sign-ins and revoke its Supabase session, keys, links, shares and Auth user.
  Any already-issued short-lived signed Arcade tokens (`wp.` / `bo1f.` / `mw2f.`) expire
  naturally without granting access to non-Arcade data. Demoting the owner revokes
  all their test accounts and pool keys immediately.
