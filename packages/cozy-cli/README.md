# cozy

`cozy perf` turns a photo of a broken screen into evidence, a command that repeats it, and proof that a fix worked.
It needs Node 24 and no install:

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

Pass `--api <url>` or set `COZY_PERF_URL`. The token of a Commons admin comes from `COZY_PERF_TOKEN` or from the file
named by `--token-file` or `COZY_PERF_TOKEN_FILE`. It is never an argument, because other programs can read those.

[`cc-perf-ingest`](../../infra/apps/perf-ingest/README.md) has the perf inbox and answers under `/v1`. Its token is the read key, in
`COZY_PERF_KEY`. Issues there have ids such as `PERF-12`. They have no owner yet, so `--mine` is refused.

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
is never printed, passed as an argument, or left in an error. The run's loads count in the load reports like any other
player's.

## Tests

`npm test` needs Node 24 and no install. The live tests also need Chrome, and are skipped without it.
