# Paired MDSW3 experiment

## Compatibility audit at edf31c9

The **layout matches, but the floats differ**. Both the Rust exporter's v3 branch
(`suphx_net/export.rs:459-473`) and live inference (`suphx_net.rs:420-437`) call
`encode_obs_v3(state, seat, ...)`. The exporter writes little-endian halves for observations
and action floats. Live inference uses the original f32 arrays. For example, a one-set
hand at slot 277 gives 0.3333333432674408 live and 0.333251953125 after the shard round trip.
Five action codes are bytes. Do not claim cross-platform bit identity for rounding,
transcendentals, fusion sums or quantized predictions.

| Slots (inclusive) | Public or own-hand inputs in features_v3.rs |
| --- | --- |
| 0-255 | Entire v2 prefix via encode_obs_v2 |
| 256-265, 266-275 | Unseen playable properties, deficits covered in hand by color |
| 276-278 | Burst with flips, sets from hand, playable rent |
| 279-282 | Small bills, smallest own and leader bills, large bill |
| 283-298 | Clockwise no-JSN evidence, certainty, draw decay and threat, zero padding |
| 299-303 | Own and closest rival distance, race lead, deck life, protected steal probability |

The 32-byte MDSX3 header names 304/64/64. After each 48-byte record header,
`v2_dataset._windows` reads 608 bytes as 304 contiguous f16 values and the batch
widens them to f32. Full training keeps all 304, including the initially zero-weight
tail from slot 226. Ablations with features off mask that tail. Both fusion paths use
opponent boards at 94 with stride 28, max belief across hit seats and mean board.
Python sums then divides while Rust divides each board before adding. The MDSW3
first matrix has 304 columns. The training-only auxiliary and oracle heads stay out.
The tests check every slot after f16 conversion and actual Python int8 packing and
reading for all three sizes. Rust and WASM checks here are static.

The v3 tail uses public memory, hand sizes, revealed cards, table, pile sizes and
own hand. There is no dedicated per-seat **positive** known-JSN indicator in
283-298. Known JSN suppresses the negative evidence, which can resemble no evidence.
Consider testing such a flag in a future version. Burst counts a fresh three-play
turn, not immediate legal lethality. Neither observation warrants repurposing a slot
in existing files. No missing columns found in the full Python path.

## Browser sizing

`suphx_net.rs:109-110,341-405` checks both widths in 2..4096 inclusive and blocks
up to 64. It allocates residual layers from the header. Both scalar and wide trunks
iterate those layers (lines 466-513). Both proposed shapes fit without Rust changes.
The WASM-targeted code shares these shapes. No browser benchmark was run.

Two players, action width 192. Dense matrix MACs count one multiply and add each.
State includes the value, belief and query heads. Add the action cost once per
distinct encoded action. A value-only leaf instead uses the value column. Sparse
columns, panel padding, norms, activations, embeddings, memory traffic and search
make the ratios estimates of work, not measured latency.

| Trunk | Int8 file bytes | Value MACs | State MACs | MACs/action | FLOPs at 6 actions | vs live |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Live v1 384×4 | 1,726,748 | 1,352,064 | 1,560,960 | 104,544 | 4,376,448 | 1.00× |
| Small 384×4 | 1,828,124 | 1,370,496 | 1,579,392 | 114,528 | 4,533,120 | 1.04× |
| Large 512×6 | 4,017,564 | 3,432,960 | 3,727,872 | 114,528 | 8,830,080 | 2.02× |
| Teacher 640×6 | 6,024,732 | 5,315,200 | 5,712,512 | 114,528 | 12,799,360 | 2.92× |

`scale_audit.inference_cost` follows the export layer list. Count the 36-byte
header, one byte per base linear weight plus eight per output for scale and bias,
eight per norm channel and four per fusion scalar. The v1 reference omits 48 input
columns and all fusion. Each extra player adds h/2 + 8 bytes and h/2 MACs per state.
Use 512×6 by default. Under the proposed 4 MiB raw download cap, 640×6 is
teacher-only. If a stronger model misses budget, pre-register a fresh test of a
512×5 (3,480,988 bytes) or 384×4 student using the same split and `--teacher-ckpt`.

## Run after the rematch

Use the PC's Python environment from `projects/monopoly-deal` with PyTorch,
NumPy, zstandard, Boat, the GPU lane wrapper and the current fleet queue script.
Set `RIG_API`, `MD_BOAT_TEMPLATE`, `FLEET_QUEUE`, `MD_LIVE_V1` (actual deployed
weights), `MD_ARENA_LINUX` (Linux x86-64 binary), `MD_OUT` (dedicated directory
outside Git) and `WINNING_SEARCH`. The latter must be `gen2`, `gen3` or
`gen2+adaptive`. The last one requires the separate adaptive build for both
export and matches. The base revision rejects that engine. The runner checks for
the adaptive string as a sanity check only.

```sh
python -m python.suphx.cli paired-scale start --ruleset no_mercy --players 2 --search "$WINNING_SEARCH" --live "$MD_LIVE_V1" --binary "$MD_ARENA_LINUX" --fleet-queue "$FLEET_QUEUE" --out "$MD_OUT"
```

Only `start` launches work. It writes an exclusive `design.json` before Boat,
verifies the downloaded manifest, then locks `protocol.json` before GPU training.
The design includes the arena and live weights hashes. The protocol adds all shard
hashes, indices by game split, exact command arrays, effective trainer settings,
and the win rule. Reuse the command and directory on admission refusal or
interruption. An abandoned `.active` file requires checking the recorded PID and
any remaining VMs before clearing it. Keep checkpoints, logs and shelf files.

The default export is ten 6,000-game ranges starting at 1,000,000 under fresh
seed 20261230. The weighted opponent strata are 40% mirror, 10% Apex, 15% rush,
10% fortress, 15% predator and 10% noisy. Teacher search labels all seats. Two
simultaneous forks, one hour TTL each, zero replacement retries. Rig admits
each fork. The directory ledger conservatively charges each attempted TTL through
24 hours after expiry. Rig controls other jobs. Actual throughput is unmeasured.
Each shard has 3,240 seconds of game generation time after margins. If a shard
cannot finish, recalibrate shard size and TTL before a fresh design. Do not run
multiple designs against the same daily allowance.

For existing shards, `prepare` only locks local data. Their provenance must be
verified separately because MDSX3 does not encode the search or opponent mix.

```sh
python -m python.suphx.cli paired-scale prepare --ruleset no_mercy --players 2 --search "$WINNING_SEARCH" --live "$MD_LIVE_V1" --data-shards "$SHARDS"/*.mdsx3.zst --out "$MD_OUT"
```

Both arms train from scratch. Using v1 as an initializer would inherit its width.
The split uses ShardDataset.split with seed 0 and validation fraction 0.1. It
hashes each game ID with SplitMix64, holding out scores below 0.1. If either side
is empty it moves the extreme game. Each side's digest covers sorted unique
little-endian u32 IDs. Resume rechecks compressed and unpacked hashes, settings
and architecture. Each 20-minute lane starts with admission, bid and claim.
The trainer has 18 minutes to save, then the wrapper releases the bid. It requests
another slot only for a time-limited pause. A refusal stops the run. CPU scorecard
evaluation uses the exported int8 files.

## Selection and match evidence

The opt-in selector minimizes clean Brier + 0.002 × searched KL + 0.001 ×
regret in percentage points + 0.02 × clean ECE across both stages. The coefficients
are fixed hypotheses, not a fitted win predictor. A 0.1 KL reduction offsets
0.0002 Brier. Missing metrics disqualify a checkpoint. The default keeps the
original value, joint and two-stage logic. Inspect regret coverage because only
searched picks are rated. The mean top-two logit gap excludes forced twin groups.
Temperature minimizes searched KL after dividing pooled logits by 0.5, 1, 2, 4
or 8. Values above one indicate the policy would benefit from softening against
these labels. Neither diagnostic tunes the search on match deals.

Run the two argument arrays in `protocol.json` under `commands.vs_live` and
`commands.direct` with the matching native arena. Both use seeds 790000 through
792047 and rotate seats. The first also runs v1 at the new search if it changed.
For the same browser, device and move suite, record measured p95 move milliseconds
in a timing file using this schema. Fill in the hashes from the protocol and
scorecard and replace all three nulls with actual measurements.

```json
{
  "protocol_sha256": "<protocol sha256>",
  "weights_sha256": {"live": "<sha256>", "small": "<sha256>", "large": "<sha256>"},
  "browser_p95_ms": {"live": null, "small": null, "large": null}
}
```

```sh
python -m python.suphx.cli paired-scale collect --protocol "$MD_OUT/protocol.json" --timing "$MD_OUT/timing.json" --out "$MD_OUT/h2h.json"
python -m python.suphx.cli paired-scale evaluate --protocol "$MD_OUT/protocol.json" --scorecard "$MD_OUT/scorecard.json" --h2h "$MD_OUT/h2h.json" --out "$MD_OUT"
```

The H2H JSON adds a `deals` array to timing. Each entry contains the seed and
fractional seat-rotated edges `small`, `large`, `direct` and, when applicable,
`search_only`. The arena CSV has no base identity or hashes. Keep the exact
commands and original CSVs together. The evaluator checks seed coverage, weight
files and evidence identities. It cannot authenticate the source of manual timing
or CSV files.

For each of two candidates against live, require mean deal edge minus 2.2414
times its sample standard error strictly above zero (Bonferroni 97.5% two-sided).
Also require at least 60,000 games, 2,048 deals, raw int8 size at most 4 MiB and
browser p95 at most live p95 by default. The last two budgets can be set before
locking. Never count seats as independent samples. If both pass, prefer Small
unless the paired difference in live edges clears a two-sided 95% lower bound
of zero. Direct Large vs Small is a separate descriptive matchup. The additive
decomposition is search-only + Small at fixed search minus v1 at that search +
Large minus Small against the common live opponent. Small also changes the training
recipe, so this cannot isolate inputs alone. One immutable `shelf_record.json`
and its `report.md` cover both arms, including the losing arm and retry criteria.
