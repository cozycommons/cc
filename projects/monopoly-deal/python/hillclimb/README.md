# Hill climb and strategy tests

Tunes the bot's weights for six formats (Classic and No Mercy, 2 to 4 players), then plays the
results against each other to answer questions a player would ask. It needs Python 3.12 or newer, no
packages, and a release build of `md-arena`.

Run everything from `projects/monopoly-deal`:

```sh
cargo build --release

# Check every stage with a few deals. Results mean nothing, only that it runs.
python3.12 -m python.hillclimb.cli all --smoke --bin target/release/md-arena --workdir ~/md-hillclimb

# The full run
python3.12 -m python.hillclimb.cli all --bin target/release/md-arena --workdir ~/md-hillclimb --threads 4
```

Rerun the same command to continue after a crash, a reboot or a time limit. Keep the workdir outside
the repository, since it holds logs and a copy of the binary.

The full run plays about 27 million games. Earlier runs on 4 threads played 300 to 500 games a
second, which would make it 15 to 25 hours. `--formats` picks a part of it, and `--passes 1` cuts the
climb in half.

## Stages

| Stage | What it does |
| --- | --- |
| `ideas` | Tests each bug fix, structural weight and named archetype alone against the shipped weights, then stacks the winners one at a time |
| `climb` | Climbs three lineages: `unconstrained`, `play_down` and `wait_ambush`, then picks the best |
| `salvage` | Tunes the 11 behind, ahead and opening weights of that best bot |
| `suite` | Plays the final bots through every strategy test |
| `all` | Runs the four stages above, one format at a time, and refreshes the report after each |
| `report` | Rebuilds `summary.json`, `report.md` and `dashboard.html` from the logs |
| `status` | Prints progress per format |

`status` and `report` do not need `--bin` and never start the binary.

## When a change is kept

1. It must gain more than 1.5 standard errors against the current bot.
2. It must do so again on new deals, twice as many.
3. After every three kept changes, and after each pass, the bot must not have lost ground against a
   frozen pool: the untuned bot, the stage 1 bot and the starting point of the opposite style.
   If it has, the climb goes back to the last bot that passed.
4. The finished bot must beat its own starting point on deals the climb never used. Otherwise the
   starting point is kept.

"From behind" means a rival has two full sets and the player has fewer. The comeback gain lets the
new weights take over at the turn that first happens. The salvage stage also accepts a change that wins more games from behind, as long as the overall
gain is not negative in either test.

Each lineage gets the same number of games, give or take one move, and the same list of moves. `play_down` and
`wait_ambush` have limits on their weights (`LINEAGE_LIMITS` in `profiles.py`) so neither can turn
into the other. Bug fixes from stage 1 go to all three. The `format` job in the suite reports cards
held at end of turn for each style, which shows whether they still play differently.

In the matrix, `unconstrained` is the final bot after the salvage stage. The four archetypes there
are hand-set, not climbed, but do get the same bug fixes.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--formats` | `all` | Such as `classic2,no_mercy3`. The order given is the order run |
| `--threads` | 4 | Passed to the binary |
| `--budget` | 40 | Plays the planner may consider per decision |
| `--passes` | 2 | Climb budget, in passes over every weight |
| `--time-limit` | none | Seconds before stopping with exit code 75. Allow at least 1200, since a stopped command starts over |
| `--booking-file` | `~/.t3/AIR-BOOKED` | See below |
| `--new-binary` | off | Continue a workdir after rebuilding the binary |

To run in slices:

```sh
until python3.12 -m python.hillclimb.cli all --bin target/release/md-arena \
  --workdir ~/md-hillclimb --time-limit 6600; do [ $? -eq 75 ] || break; done
```

The first run copies the binary into the workdir, so a rebuild cannot change results halfway. Use a
new workdir after a change to the rules or the bot, because old and new results do not mix.

## Sharing the machine

While the booking file says the machine is taken, nothing starts, and a running command is stopped
within about a second and started over later. Windows count from five minutes before they begin.
These lines are understood:

```text
2026-01-01T03:13Z 2026-01-01T04:45Z
someone 03:13Z to 04:45Z
busy until 04:45Z
```

A clock time without a date means the first such window still open when the file was last changed.
Any other text counts as booked until the line is removed.

## Checking the harness without the binary

`fake_study.py` answers the same commands with made-up numbers, which tests the Python side alone:

```sh
python3.12 -m python.hillclimb.cli all --smoke --bin python/hillclimb/fake_study.py --workdir /tmp/hillclimb-fake
```
