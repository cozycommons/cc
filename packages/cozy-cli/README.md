# cozy

The CLI needs Node 24. Run it from this checkout with `node packages/cozy-cli/bin/cozy.mjs`
or use the `cozy` executable on your PATH.

## Sign in

```sh
cozy auth login --name "Build machine" --scope arcade:stage,perf:read
cozy auth status
cozy auth keys
cozy auth revoke <id>
cozy auth logout
```

Compare the code in the terminal with the one on the account page before approving.
Use `--no-browser` to open the printed link on another device. The code expires after
ten minutes. The terminal keeps the polling secret and receives the key once.
Every current scope requires a confirmed Commons admin account.

| Scope | Access |
| --- | --- |
| `arcade:stage` | List builds, validate a release and stage a preview |
| `arcade:release` | All staging actions plus publish, promote, roll back and prune |
| `perf:read` | Read Commons Arcade load telemetry |

Omitting `--scope` requests all three. A key can list the account's keys, but can
revoke only itself. Use the account page to revoke another key. Keys remain valid until revoked or expired and lose access
when the owner loses the admin role. Use **CLI & Automation Keys** on `/account`
to revoke a lost key. Logging in again replaces the local credential. Revoke old
keys separately. `logout` requests revocation and removes the local copy even if the
server is unavailable. If revocation fails, check your account page.
Use `logout --local-only` to skip the revocation request.

On macOS the token goes into Keychain under `dev.cozycommons.cozy-cli`. The CLI keeps
the API and key metadata in `~/.config/cozy/credentials.json`. If Keychain cannot
save the key, the same file holds the token, as it does on Linux and Windows.
POSIX permissions are `0700` for the directory and `0600` for the file.

## Arcade

```sh
cozy arcade status
cozy arcade versions
cozy arcade stage --tag stage-1 --base-gh-release v1
cozy arcade publish --tag v2
cozy arcade rollback <digest> --dry-run
cozy arcade prune --keep 2 --dry-run
cozy arcade cd --dry-run
```

Stage and publish use the sibling Arcade SDK, Python 3, its build tools and
GitHub CLI access. Both accept `--tag` and `--base-gh-release`. Omit the tag for
a UTC timestamp. Staging tags must begin with `stage-`. Both commands check
permissions, source and tag availability before building. Existing release tags
are refused. **With `--dry-run`, the build runs locally and the temporary
archive is discarded.** No release is uploaded and the live catalog stays unchanged.

Staging uploads a prerelease and stores a small pointer to the verified archive.
Open the printed `/arcade?v=<digest>` link as an admin. Exit preview returns to the
active catalog. Publishing requires clean `origin/main` and validates the exact
archive digest before activation. `--allow-non-main` explicitly allows a prerelease.
Publish and CD compare the validated game list with the live build before activation.
Repeat `--allow-drop <id>` for each game you intend to remove. Automatic pruning
keeps the previous live build available for rollback.

Use `rollback` with a stored digest to promote a candidate or restore an earlier build.
Prune removes old objects while preserving the active build and protected versions.
Both commands accept `--dry-run`.

`cd` runs the sibling main delivery script with `--via-cozy-cli` when available.
CD requires `--no-activate` for uploads so the CLI can validate the digest and
check for missing games before activation. The script records the upload before API
activation, so check `status` if activation fails. `--force` requests an immediate
release, `--seed` records the current main revision, and `--dry-run` only plans CD.

## Performance


`cozy perf` turns a photo of a broken screen into evidence, a command that repeats it, and proof that a fix worked.
Decode a photo code without installing dependencies.

```sh
node packages/cozy-cli/bin/cozy.mjs perf code CZ-CJF7-A8W5
```

| Command | Answers |
| --- | --- |
| `code <CZ-…>` | What a [photo code](../cozy-perf/README.md#photo-codes) means, offline. A misread one gets suggestions. With an API, the loads it came from |
| `inbox [--mine] [--severity low\|medium\|high\|critical]` | What needs attention, worst first |
| `show <id>` | One issue's evidence, last good and first bad build, and `X-Request-ID` values to look up in the logs |
| `repro <code\|id> [--run]` | The command that repeats it, with the same page, game, cache and viewport |
| `slo [--dist <build>]` | The [Kids speed run](../../projects/commons/web/e2e/arcade-kids-slo.mjs) on a local build |
| `slo --live [url] [--game <id>] [--cache cold\|warm] [--viewport 1024x768]` | One signed-in load of the real Kids page, checked for time, errors and a game that opens |
| `tail [--limit <n>]` | The newest events |
| `bench [args…]` | The game bench in an `arcade-games` checkout next to this one, with its own arguments |
| `verify <id> --sha <sha>` | Whether loads on that build are free of the issue |
| `pager` | Check configuration and open pages. `--test` sends a real notification. Add `--via relay` to skip direct delivery |
| `archive --day <YYYY-MM-DD> [--out <file.ndjson.gz>] [--freeze]` | One finished UTC day of events in a file, and with `--freeze` in Cozy Fridge as table `perf_events` |
| `query "<SQL>"` | `fridge query` over archived events |

## For agents

`--json` prints one JSON document on stdout, always with `command`, `verdict` and `exit_code`. Progress goes to
stderr. Nothing prompts.

| Exit | Verdict | Means |
| --- | --- | --- |
| 0 | `PASS` | Answered, or the check passed |
| 1 | `FAIL` | A check ran and failed. Only `slo`, `verify`, `bench` and `repro --run` give this |
| 2 | `INVALID` | Wrong use, a code that is not one, or a bench result that cannot be trusted |
| 3 | `INCONCLUSIVE` | No answer: a server or tool is missing, or there are too few loads. Not a pass |
| 4 | `AUTH_ERROR` | The key or token is missing or was refused |

`verify` passes only with 30 finished loads on the build, none stuck or failed, and p99 within the limit.

## Which API

Use `--api <url>` to select an API. Login defaults to `https://api.cozycommons.dev`.
Saved keys are sent only to their original API. HTTP is restricted to loopback.
Perf also accepts `COZY_PERF_URL`. Without an explicit API, `perf code` and
`perf repro` work offline if the saved login is unreadable or lacks `perf:read`.

The first available credential wins, in this order.

1. `--token-file`, `COZY_TOKEN_FILE`, `COZY_PERF_TOKEN_FILE`
2. `COZY_TOKEN`, `COZY_PERF_TOKEN`, `COZY_PERF_KEY`. For perf commands, the two
   perf variables take priority over `COZY_TOKEN`.
3. The saved login

Pass a file path or use an environment variable. Raw token flags are unsupported.

[`cc-perf-ingest`](../../infra/apps/perf-ingest/README.md) has the perf inbox and answers under `/v1`. Its token is the read key, in
`COZY_PERF_KEY`. Issues there have ids such as `PERF-12`. They have no owner yet, so `--mine` is refused.

Use `cozy perf pager` with the ingest read key. For `cozy perf pager --test`, pass a separate admin key
with `--token-file`. The ingest Worker requires the `PERF_PAGER_ADMIN_KEY` secret (at least 32 characters).
Without it the test route returns HTTP 503. The default test tries ntfy first and immediately uses the signed
relay on transient errors if configured. Tests leave incident history and SLOs untouched.
Use `--json` for the delivery channel, error codes and configuration flags.

The Commons API has no inbox, so `cozy perf` reads its load reports at
`GET /arcade/telemetry/load` instead. Issues there have ids such as `stuck:bath-time`, `slow:bath-time` and
`reload:bath-time`, and no owner, so `--mine` is inconclusive.

## The nightly archive

The inbox keeps events for 14 days. `archive --day <yesterday> --freeze` moves one day into Cozy Fridge. Run it once a day, after
midnight UTC, on a computer that has `fridge` and the read key. It writes nothing unless every event of the day
arrived, and freezing the same day twice changes nothing. A missed day can be archived for as long as the inbox has it.

## The live run

`slo --live` opens the page as the [test account](../../docs/test-accounts.md), with `scripts/cozy-tester.py` and this
computer's key. The single-use sign-in link goes from a private file straight into a new Chrome profile, and both are deleted. It
is never printed, passed as an argument, or left in an error. The run reads the page's load reports and stops
them in Chrome, so its loads do not count as a player's.

## Tests

`npm test` needs Node 24 and no install. The live tests also need Chrome, and are skipped without it.
