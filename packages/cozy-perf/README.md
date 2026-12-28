# @cozy/perf

One small library for how long things take to load, and what went wrong when they did not. It has no
dependencies and is at most 4096 bytes gzipped, which a test enforces. `schema.json` is the contract that the
browser code, the API (`projects/commons/backend/cozy_perf/`) and the [`cozy` CLI](../cozy-cli/README.md) share.

## Photo codes

`CZ-XXXX-XXXX` fits on a broken screen and in a photo of one. A page makes it with no network, from 40 bits:

| Bits | Holds |
| --- | --- |
| 3 | The stage the load was in |
| 4 | The error class |
| 28 | The first 7 hex characters of the trace |
| 5 | A checksum over GF(32) |

The alphabet is Crockford Base32, which has no `I`, `L`, `O` or `U`. Every one of the 8 places has its own weight
in the checksum, so any single wrong symbol and any swap of two symbols is caught. `suggestPhotoCodes` lists the valid
codes nearest to a misread one, lookalikes such as `8` and `B` first.

New stages and error classes do not fit: both lists are full. Renaming one changes what old codes mean.

## Loads

`createLoadTracker({ limits, onChange })` follows one load through `connect`, `auth`, `manifest`, `download`, `warm` and
`ready`. A percentage appears only when the total number of bytes is known. Otherwise it shows files done, or the
usual time if the page passes `expectedMs`. No number goes back.

A stage with no news is `slow` at half its limit and `stuck` at the limit, both with a photo code. Progress clears
that. `retry()` starts a new trace that names the old one as its parent.

`requestIdFor(trace, n)` makes the `X-Request-ID` value `cz-<trace>-<n>`, which the API writes into its slow request and
error logs.

## Events

`createPerfClient({ endpoint, app, build, getTicket })` sends events as `text/plain`, so there is no CORS preflight, in
beacons of at most 4096 bytes. The newest 20 that were not sent wait in `localStorage` for the next start, event or
`online`, for at most 24 hours. The ticket goes in the body, and never into the outbox.

`connect_ms`, `auth_ms`, `manifest_ms`, `download_ms` and `warm_ms` say how long a load spent in each stage. A
`fridge_thaw` event has `queue_ms`, `first_byte_ms` and `transfer_ms`. All are optional.

A failure can also carry `error_detail`, `stack`, `failed_asset`, `breadcrumbs` and `device`. Their lengths are in the schema,
and they are for failures only: a good load never has them. Whoever writes them takes out tickets, tokens, addresses, query
strings, emails and long ids first. The perf app does it again before it stores anything, and that copy is the one that
counts. `tests/scrub-vectors.json` holds the cases that all of them are tested with.

`x-enum` in `schema.json` names the list at the top of the file that a field's value comes from.

## Tests

`npm test` needs Node 24 and no install.
