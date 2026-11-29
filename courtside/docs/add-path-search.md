# add-path-v1.5 search, 2026-11-13

The search now caches a legal daily transition graph, then solves each adds-used
stratum by branch and bound. A cached exact-count suffix DP permits readds only
inside its optimistic bound. Actual paths retain dropped history and enforce all
existing legality, prefix, free-lane, keep-cost and reserve rules. Equivalent
same-day acquisition orders merge after their intermediate rosters are checked;
constrained prefixes keep order. Beam pruning is removed.

An untruncated answer exhausts or safely bounds the declared space: the existing
three practical drops, one/two flexible slots and 24/14 ranked targets. The
6,000-node limit now counts ranking and history-state expansions, while suffix DP
is separately finite over dates, holders and remaining adds. It is not a time
limit. `truncated` remains true on unfinished searches, including the seven-day
default below. Free-move execution still refuses that result. No execution file,
transaction guard, or autopilot configuration changed.

These are changed assumptions, not prospective evidence of better roster results.
All saved availability, values, target limits and reserve pricing remain as before.

## Offline replay

The private fixture is `/tmp/courtside-search/cases.pkl`, captured through a
`SQLiteStore` subclass with only `backtest.read_only_db()` and no store initializer.
A spy deep-copied `add_path.build` arguments during `whatif._load` and the Plan page.
The next-week seven-day capture supplies the same starting roster/pool for all
three cases: truncate slates to 3/5/7 days, set through to the final slate, and set
verified remaining budgets to 2/4/7. This differs from the owner's earlier live
snapshot. No real fixture is committed. Pickles must be trusted local captures.

```
PYTHONPATH=backend ~/repos/courtside/.venv/bin/python scripts/benchmark_add_path.py /tmp/courtside-search/cases.pkl
PYTHONPATH=backend ~/repos/courtside/.venv/bin/python scripts/benchmark_add_path.py /tmp/courtside-search/cases.pkl --reference /tmp/courtside-search/old.py --budgets 6000 60000 300000
```

The runner isolates `COURTSIDE_DATA_DIR` in a fresh temp directory and opens no
store or network. The reference is the pre-change source copied before editing.

| Days/adds | v1.4 gain / truncated / seconds (6k) | v1.5 gain / truncated / seconds (6k) | v1.5 at 120k |
| --- | --- | --- | --- |
| 3/2 | 44.72 / yes / 0.198 | 44.72 / no / 0.656 | 44.72 / no / 0.786s |
| 5/4 | 61.20 / yes / 0.258 | 79.80 / no / 2.422 | 79.80 / no / 2.381s |
| 7/7 | 41.82 / yes / 0.274 | 82.43 / yes / 2.278 | 82.43 / no / 4.884s |

All default first steps are Henderson for Gafford. The seven-day gain has a 0%
gap against the completed 20× budget answer. v1.4 at 300k found 79.80 on five days
and 64.57 on seven days (Wiggins for Gafford), both still truncated.

## Caller workloads

Read-only stores, fresh Python processes, temp runtime directory, same saved
Radar snapshot; measured wall time includes the surrounding planning and display
work. These are function-level CLI-equivalent paths, excluding process startup.

| Workload | Before | After |
| --- | --- | --- |
| `whatif.run(store, add='Andrew Wiggins')` | 4.199s | 4.375s |
| `next_week.page(store)` (Plan page, including next week's plan and holds) | 9.819s | 11.642s |
| Radar planning replay: `market.swap_scenarios` + `assess_pickups` + `add_path.build` | 3.055s | 3.387s |

Actual `radar.collect` is skipped because it writes snapshots and uses collectors.
Its offline market/pickup/add-path workload is replayed separately on the captured
inputs. No transaction commands or scheduled jobs were run. Paid-swap autopilot
was not run for timing because it journals and may execute free moves.

Verification also compared 40 seeded small cases (two slots, four targets, three
days, three adds, varied schedules and keep costs) against v1.4 with a million
nodes and a non-pruning beam: all completed and their selected net values agreed.
