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
