//! DealSuphx inference in plain Rust: the trained policy, win odds and hidden-hand reads, plus
//! `DealFishBot`, which joins them with ApexBot's planner.
//!
//! `python/suphx/export_weights.py` writes the files. The forward pass follows
//! `python/suphx/model.py` in eval mode: no dropout, no oracle input and no critic.
//!
//! # `MDSW1` files
//!
//! Little-endian, no padding between tensors. A 36-byte header:
//!
//! | offset | field | type |
//! | --- | --- | --- |
//! | 0 | magic `MDSW1` | `[u8; 5]` |
//! | 5 | version, 1 | `u8` |
//! | 6 | ruleset, 0 Classic, 1 No Mercy | `u8` |
//! | 7 | players | `u8` |
//! | 8 | quant, 0 `f32`, 1 `f16`, 2 `int8_per_row` | `u8` |
//! | 9 | zero | `[u8; 3]` |
//! | 12, 16, 20 | obs_dim, act_dim, belief_dim | `u32` |
//! | 24, 28, 32 | hidden `h`, blocks, act_hidden `d` | `u32` |
//!
//! Then the layers, each a weight followed by a bias. A linear layer `in -> out` has an
//! `[out, in]` row-major weight. A norm has a gain and a bias of its width.
//!
//! | part | layers |
//! | --- | --- |
//! | trunk | linear obs -> h, norm h |
//! | each block | norm h, linear h -> h, linear h -> h |
//! | trunk end | norm h |
//! | belief head | linear h -> h/2, linear h/2 -> belief |
//! | state projection | linear h + belief -> d, linear d -> d |
//! | action projection | linear act -> d, linear d -> d |
//! | scorer | norm 3d, linear 3d -> d/2, linear d/2 -> 1 |
//! | win head | linear h -> h/2, linear h/2 -> players |
//!
//! With `f32` and `f16` every number has that type. With `int8_per_row` a linear weight is `out`
//! `f32` scales, then `out * in` `i8` steps with `weight = scale[row] * step`. Biases and norms
//! stay `f32`.
//!
//! # `MDSW2` files
//!
//! The same header with magic `MDSW2` and version 2, the same layers, then what the action scorer adds to the
//! first action layer. These are always `f32`, and all zeros give the `MDSW1` network back:
//!
//! | tensor | shape |
//! | --- | --- |
//! | target projection, weight and bias | `[d, 16 + 28]`, `[d]` |
//! | color from, color to | `[11, d]` each |
//! | card bucket | `[32, d]` |
//! | flags, weight and bias | `[d, 8]`, `[d]` |
//!
//! The target projection reads the largest belief and the mean board over the opponents the action hits. These
//! networks see `features_v2.rs` instead of `features.rs`.
//!
//! `MDSW3` (version 3) keeps the fusion layers and extends the first linear layer to the 304 inputs
//! from `features_v3.rs`. Both fused formats are written by `python/suphx/v2_export.py`.

use crate::apex::{action_kind, attack_targets, one_card_short, twin_key, ApexBot, MoveRatings, Phase, Playouts, CERTAIN_WIN, WORLDS};
use crate::bots::Bot;
use crate::cards::{CardCategory, CardKind, Color, Ruleset};
use crate::cfr_subgame::{
    build_board_outcomes, evaluate_board_outcomes_batched, prior_from_read, BoardOutcome, ClassicJsnSubgame,
    DcfrConfig, RootAction, SubgameConfig,
};
use crate::coach::opponent_radar;
use crate::fast_rollout::FastRolloutNet;
use crate::features::{encode_action, encode_obs, ACT_DIM, OBS_DIM};
use crate::features_v2::{encode_action_codes, encode_obs_v2, CARD_BUCKETS, CODE_DIM, COLOR_CODES, FLAG_BITS};
use crate::features_v3::{encode_obs_v3, OBS_DIM_V3};
use crate::rng::Rng;
use crate::state::{Action, GameState, PendingDecision, PendingEffect, MAX_FLIPS_PER_TURN, MAX_PLAYERS};
use crate::suphx::{BELIEF_DIM, BELIEF_PER_OPP};
use std::sync::Arc;

mod adaptive;
#[cfg(not(target_arch = "wasm32"))]
pub mod experiments;
#[cfg(not(target_arch = "wasm32"))]
mod audit;
#[cfg(not(target_arch = "wasm32"))]
mod export;
#[cfg(not(target_arch = "wasm32"))]
mod head_to_head;
#[cfg(not(target_arch = "wasm32"))]
mod habits;
#[cfg(test)]
mod halving_tests;
mod kernels;
#[cfg(not(target_arch = "wasm32"))]
mod mine;
mod probes;
use kernels::{sigmoid, silu, Linear, Norm, HALF, LANES};
pub(crate) use probes::{Concept, Probe};

const MAGIC: &[u8; 5] = b"MDSW1";
const VERSION: u8 = 1;
const MAGIC_V2: &[u8; 5] = b"MDSW2";
const VERSION_V2: u8 = 2;
const MAGIC_V3: &[u8; 5] = b"MDSW3";
const VERSION_V3: u8 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ObsKind {
    V1,
    V2,
    V3,
}

/// Where `encode_obs` puts the opponents, and how much it says about each.
const OPPONENT_AT: usize = 94;
const OPPONENT_WIDTH: usize = 28;
/// Far above any trained size, so a corrupt header cannot ask for a huge allocation.
const MAX_WIDTH: usize = 4096;
const MAX_BLOCKS: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Quant {
    F32 = 0,
    F16 = 1,
    Int8PerRow = 2,
}

impl Quant {
    pub fn name(self) -> &'static str {
        match self {
            Quant::F32 => "fp32",
            Quant::F16 => "fp16",
            Quant::Int8PerRow => "int8",
        }
    }
}

fn f16_to_f32(bits: u16) -> f32 {
    let sign = (bits as u32 & 0x8000) << 16;
    let exponent = (bits >> 10) as u32 & 0x1F;
    let fraction = bits as u32 & 0x3FF;
    match exponent {
        // Subnormals and zero: `fraction` steps of 2^-24.
        0 => f32::from_bits(sign | (fraction as f32 / 16_777_216.0).to_bits()),
        31 => f32::from_bits(sign | 0x7F80_0000 | fraction << 13),
        _ => f32::from_bits(sign | (exponent + 112) << 23 | fraction << 13),
    }
}

#[cfg_attr(target_arch = "wasm32", allow(dead_code))]
fn f32_to_f16(x: f32) -> u16 {
    let bits = x.to_bits();
    let sign = (bits >> 16 & 0x8000) as u16;
    let exponent = (bits >> 23 & 0xFF) as i32 - 112;
    if exponent <= 0 {
        return sign | (x.abs() * 16_777_216.0).round() as u16;
    }
    sign | (((exponent as u32) << 10) + ((bits & 0x7F_FFFF) >> 13) + (bits >> 12 & 1)) as u16
}

struct Reader<'a> {
    bytes: &'a [u8],
    quant: Quant,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if n > self.bytes.len() {
            return Err("MDSW1 data is truncated".into());
        }
        let (head, rest) = self.bytes.split_at(n);
        self.bytes = rest;
        Ok(head)
    }

    fn f32s(&mut self, n: usize) -> Result<Vec<f32>, String> {
        let raw = self.take(4 * n)?;
        finite(raw.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect())
    }

    fn floats(&mut self, n: usize) -> Result<Vec<f32>, String> {
        if self.quant != Quant::F16 {
            return self.f32s(n);
        }
        let raw = self.take(2 * n)?;
        finite(raw.chunks_exact(2).map(|c| f16_to_f32(u16::from_le_bytes([c[0], c[1]]))).collect())
    }

    fn linear(&mut self, input: usize, output: usize) -> Result<Linear, String> {
        let weight = if self.quant == Quant::Int8PerRow {
            let scale = self.f32s(output)?;
            let steps = self.take(input * output)?;
            let rows = steps.chunks_exact(input).zip(&scale);
            finite(rows.flat_map(|(row, &s)| row.iter().map(move |&q| s * (q as i8) as f32)).collect())?
        } else {
            self.floats(input * output)?
        };
        Ok(Linear { input, weight, bias: self.floats(output)? })
    }

    fn norm(&mut self, width: usize) -> Result<Norm, String> {
        Ok(Norm { gain: self.floats(width)?, bias: self.floats(width)? })
    }
}

fn finite(values: Vec<f32>) -> Result<Vec<f32>, String> {
    if values.iter().all(|v| v.is_finite()) {
        Ok(values)
    } else {
        Err("MDSW1 data holds a number that is not finite".into())
    }
}

fn softmax(logits: &[f32]) -> Vec<f32> {
    let max = logits.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let mut out: Vec<f32> = logits.iter().map(|&l| (l - max).exp()).collect();
    let total: f32 = out.iter().sum();
    out.iter_mut().for_each(|p| *p /= total);
    out
}

/// Two linear layers with a SiLU between them.
struct Mlp(Linear, Linear);

impl Mlp {
    fn run(&self, x: &[f32]) -> Vec<f32> {
        let mut mid = self.0.run(x);
        silu(&mut mid);
        self.1.run(&mid)
    }

    fn run_wide<const L: usize>(&self, x: &[[f32; L]]) -> Vec<[f32; L]> {
        let mut mid = self.0.run_wide(x);
        silu(mid.as_flattened_mut());
        self.1.run_wide(&mid)
    }
}

/// What `MDSW2` adds to the first action layer.
struct Fusion {
    target: Linear,
    color_from: Vec<f32>,
    color_to: Vec<f32>,
    card: Vec<f32>,
    flags: Linear,
}

impl Fusion {
    fn read(r: &mut Reader, d: usize) -> Result<Self, String> {
        r.quant = Quant::F32;
        Ok(Self {
            target: r.linear(BELIEF_PER_OPP + OPPONENT_WIDTH, d)?,
            color_from: r.floats(COLOR_CODES * d)?,
            color_to: r.floats(COLOR_CODES * d)?,
            card: r.floats(CARD_BUCKETS * d)?,
            flags: r.linear(FLAG_BITS, d)?,
        })
    }

    fn add(
        &self,
        key: &mut [f32],
        obs: &[f32],
        belief: &[f32; BELIEF_DIM],
        rivals: usize,
        code: &[u8; CODE_DIM],
        mask: Option<Concept>,
    ) {
        let d = key.len();
        let [hits, from, to, card, flags] = *code;
        let hits = if mask == Some(Concept::Target) { 0 } else { hits & ((1 << rivals) - 1) };
        let count = hits.count_ones() as f32;
        let mut target = [0.0f32; BELIEF_PER_OPP + OPPONENT_WIDTH];
        let (hands, board) = target.split_at_mut(BELIEF_PER_OPP);
        for s in (0..rivals).filter(|s| hits >> s & 1 == 1) {
            hands.iter_mut().zip(&belief[s * BELIEF_PER_OPP..]).for_each(|(m, &p)| *m = m.max(p));
            board.iter_mut().zip(&obs[OPPONENT_AT + s * OPPONENT_WIDTH..]).for_each(|(m, &x)| *m += x / count);
        }
        self.target.add_to(&target, key);
        // Row zero is learned too. Withholding an embedding must skip the addition entirely.
        let mut add_row = |table: &[f32], at: u8| {
            key.iter_mut().zip(&table[at as usize * d..][..d]).for_each(|(k, v)| *k += v);
        };
        if mask != Some(Concept::Progress) {
            add_row(&self.color_from, from);
            add_row(&self.color_to, to);
        }
        if mask != Some(Concept::Kind) {
            add_row(&self.card, card);
        }
        let flags = flags & !mask.map_or(0, Concept::flags);
        let bits: [f32; FLAG_BITS] = std::array::from_fn(|b| (flags >> b & 1) as f32);
        self.flags.add_to(&bits, key);
    }
}

/// What a network reads at one decision.
#[derive(Clone)]
struct Inputs {
    obs: [f32; OBS_DIM_V3],
    acts: Vec<[f32; ACT_DIM]>,
    /// Empty for `MDSW1`.
    codes: Vec<[u8; CODE_DIM]>,
}

pub struct SuphxNet {
    pub version: u8,
    pub ruleset: Ruleset,
    pub num_players: usize,
    pub quant: Quant,
    pub hidden: usize,
    pub blocks: usize,
    pub act_hidden: usize,
    obs_kind: ObsKind,
    obs_dim: usize,
    input: Linear,
    input_norm: Norm,
    residual: Vec<(Norm, Mlp)>,
    trunk_norm: Norm,
    belief_head: Mlp,
    state_proj: Mlp,
    act_proj: Mlp,
    scorer_norm: Norm,
    scorer: Mlp,
    win_head: Mlp,
    fusion: Option<Fusion>,
}

/// What the network makes of one decision. Seats are relative: 0 decides, then clockwise.
#[derive(Clone, Debug, PartialEq)]
pub struct SuphxEval {
    pub win_prob: f32,
    pub seat_win_probs: Vec<f32>,
    /// `BELIEF_PER_OPP` odds per opponent, laid out as in `suphx::encode_belief_targets`. Zero for
    /// empty seats.
    pub belief_probs: [f32; BELIEF_DIM],
    pub action_logits: Vec<f32>,
    pub action_probs: Vec<f32>,
}

impl std::fmt::Debug for SuphxNet {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SuphxNet").field("ruleset", &self.ruleset)
            .field("players", &self.num_players).finish_non_exhaustive()
    }
}

impl SuphxNet {
    pub fn from_bytes(data: &[u8]) -> Result<Self, String> {
        let mut r = Reader { bytes: data, quant: Quant::F32 };
        let head = r.take(12)?;
        let (obs_kind, obs_dim, fused) = match (&head[..5], head[5]) {
            (m, VERSION) if m == MAGIC => (ObsKind::V1, OBS_DIM, false),
            (m, VERSION_V2) if m == MAGIC_V2 => (ObsKind::V2, OBS_DIM, true),
            (m, VERSION_V3) if m == MAGIC_V3 => (ObsKind::V3, OBS_DIM_V3, true),
            _ => return Err("unsupported MDSW magic or version".into()),
        };
        let version = head[5];
        let ruleset = match head[6] {
            0 => Ruleset::Classic,
            1 => Ruleset::NoMercy,
            other => return Err(format!("unknown ruleset {other}")),
        };
        let num_players = head[7] as usize;
        if !(2..=MAX_PLAYERS).contains(&num_players) {
            return Err(format!("{num_players} players are not supported"));
        }
        let quant = match head[8] {
            0 => Quant::F32,
            1 => Quant::F16,
            2 => Quant::Int8PerRow,
            other => return Err(format!("unknown quant {other}")),
        };
        let sizes: Vec<usize> = r
            .take(24)?
            .chunks_exact(4)
            .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]) as usize)
            .collect();
        let [obs, act, belief, h, blocks, d] = sizes[..] else { unreachable!("six header fields") };
        if (obs, act, belief) != (obs_dim, ACT_DIM, BELIEF_DIM) {
            return Err(format!("network reads {obs}/{act}/{belief} features, the encoders write {obs_dim}/{ACT_DIM}/{BELIEF_DIM}"));
        }
        if !(2..=MAX_WIDTH).contains(&h) || !(2..=MAX_WIDTH).contains(&d) || blocks > MAX_BLOCKS {
            return Err(format!("bad network shape: hidden {h}, blocks {blocks}, act_hidden {d}"));
        }

        r.quant = quant;
        let net = Self {
            version,
            ruleset,
            num_players,
            quant,
            hidden: h,
            blocks,
            act_hidden: d,
            obs_kind,
            obs_dim,
            input: r.linear(obs, h)?,
            input_norm: r.norm(h)?,
            residual: (0..blocks)
                .map(|_| Ok((r.norm(h)?, Mlp(r.linear(h, h)?, r.linear(h, h)?))))
                .collect::<Result<_, String>>()?,
            trunk_norm: r.norm(h)?,
            belief_head: Mlp(r.linear(h, h / 2)?, r.linear(h / 2, belief)?),
            state_proj: Mlp(r.linear(h + belief, d)?, r.linear(d, d)?),
            act_proj: Mlp(r.linear(act, d)?, r.linear(d, d)?),
            scorer_norm: r.norm(3 * d)?,
            scorer: Mlp(r.linear(3 * d, d / 2)?, r.linear(d / 2, 1)?),
            win_head: Mlp(r.linear(h, h / 2)?, r.linear(h / 2, num_players)?),
            fusion: fused.then(|| Fusion::read(&mut r, d)).transpose()?,
        };
        if !r.bytes.is_empty() {
            return Err(format!("{} bytes left over after the last layer", r.bytes.len()));
        }
        Ok(net)
    }

    pub fn fits(&self, state: &GameState) -> bool {
        self.ruleset == state.ruleset && self.num_players == state.num_players
    }

    /// Evaluates `seat`'s decision between `legal` moves from what `seat` can see.
    ///
    /// The network knows one table size, so check `fits` first.
    pub fn evaluate(&self, state: &GameState, seat: usize, legal: &[Action]) -> SuphxEval {
        let x = self.inputs(state, seat, legal);
        self.heads(self.trunk(&x.obs[..self.obs_dim]), &x, None)
    }

    fn encode(&self, state: &GameState, seat: usize, obs: &mut [f32; OBS_DIM_V3]) {
        match self.obs_kind {
            ObsKind::V1 => encode_obs(state, seat, obs.first_chunk_mut().unwrap()),
            ObsKind::V2 => encode_obs_v2(state, seat, obs.first_chunk_mut().unwrap()),
            ObsKind::V3 => encode_obs_v3(state, seat, obs),
        }
    }

    fn inputs(&self, state: &GameState, seat: usize, legal: &[Action]) -> Inputs {
        let mut obs = [0.0; OBS_DIM_V3];
        self.encode(state, seat, &mut obs);
        let row = |&a: &Action| {
            let mut row = [0.0; ACT_DIM];
            encode_action(state, seat, a, &mut row);
            row
        };
        let coded = if self.fusion.is_some() { legal } else { &[] };
        Inputs { obs, acts: legal.iter().map(row).collect(), codes: coded.iter().map(|&a| encode_action_codes(state, seat, a)).collect() }
    }

    /// `seat`'s win odds in each state.
    pub(crate) fn win_probs(&self, states: &[&GameState], seat: usize) -> Vec<f64> {
        self.seat_odds(states, seat).into_iter().map(|odds| odds[0] as f64).collect()
    }

    /// Everyone's win odds in each state, `seat` first and then clockwise.
    pub(crate) fn seat_odds(&self, states: &[&GameState], seat: usize) -> Vec<Vec<f32>> {
        // Lines that differ only in the order of their plays often end on the same table.
        let mut views: Vec<[f32; OBS_DIM_V3]> = Vec::with_capacity(states.len());
        let mut view_of = Vec::with_capacity(states.len());
        for state in states {
            let mut obs = [0.0; OBS_DIM_V3];
            self.encode(state, seat, &mut obs);
            view_of.push(views.iter().position(|view| view[..self.obs_dim] == obs[..self.obs_dim]).unwrap_or_else(|| {
                views.push(obs);
                views.len() - 1
            }));
        }
        let last = views.len() % LANES;
        let (whole, rest) = views.split_at(views.len() - if last <= HALF { last } else { 0 });
        let mut odds = self.odds_of::<LANES>(whole);
        odds.extend(self.odds_of::<HALF>(rest));
        view_of.into_iter().map(|i| odds[i].clone()).collect()
    }

    /// Everyone's win odds in each view, `L` views to a panel.
    fn odds_of<const L: usize>(&self, views: &[[f32; OBS_DIM_V3]]) -> Vec<Vec<f32>> {
        if views.is_empty() {
            return Vec::new();
        }
        let mut x = vec![[0.0; L]; views.len().div_ceil(L) * self.obs_dim];
        for (i, obs) in views.iter().enumerate() {
            let panel = &mut x[i / L * self.obs_dim..][..self.obs_dim];
            panel.iter_mut().zip(&obs[..self.obs_dim]).for_each(|(row, &v)| row[i % L] = v);
        }
        let logits = self.win_head.run_wide(&self.trunk_wide(&x));
        (0..views.len())
            .map(|i| {
                let mut one = [0.0; MAX_PLAYERS];
                let panel = &logits[i / L * self.num_players..][..self.num_players];
                one.iter_mut().zip(panel).for_each(|(v, row)| *v = row[i % L]);
                softmax(&one[..self.num_players])
            })
            .collect()
    }

    fn trunk_wide<const L: usize>(&self, obs: &[[f32; L]]) -> Vec<[f32; L]> {
        let mut x = self.input.run_sparse(obs);
        self.input_norm.run_wide(&mut x);
        silu(x.as_flattened_mut());
        for (norm, mlp) in &self.residual {
            let mut y = x.clone();
            norm.run_wide(&mut y);
            x.as_flattened_mut().iter_mut().zip(mlp.run_wide(&y).as_flattened()).for_each(|(a, b)| *a += b);
        }
        self.trunk_norm.run_wide(&mut x);
        x
    }

    /// `obs` may hold several positions one after another.
    fn trunk(&self, obs: &[f32]) -> Vec<f32> {
        let mut x = self.input.run(obs);
        self.input_norm.run(&mut x);
        silu(&mut x);
        for (norm, mlp) in &self.residual {
            let mut y = x.clone();
            norm.run(&mut y);
            x.iter_mut().zip(mlp.run(&y)).for_each(|(a, b)| *a += b);
        }
        self.trunk_norm.run(&mut x);
        x
    }

    fn heads(&self, mut x: Vec<f32>, inputs: &Inputs, mask: Option<Concept>) -> SuphxEval {
        let mut belief_probs = [0.0f32; BELIEF_DIM];
        let live = (self.num_players - 1) * BELIEF_PER_OPP;
        for (p, logit) in belief_probs[..live].iter_mut().zip(self.belief_head.run(&x)) {
            *p = sigmoid(logit);
        }
        let seat_win_probs = softmax(&self.win_head.run(&x));

        if let Some(group) = mask {
            group.mask_belief(&mut belief_probs);
        }
        x.extend_from_slice(&belief_probs);
        let query = self.state_proj.run(&x);
        // Copies of a card make moves the network cannot tell apart.
        let mut rows: Vec<usize> = Vec::with_capacity(inputs.acts.len());
        let row_of: Vec<usize> = (0..inputs.acts.len())
            .map(|i| {
                let same = |&k: &usize| inputs.acts[k] == inputs.acts[i] && inputs.codes.get(k) == inputs.codes.get(i);
                rows.iter().position(same).unwrap_or_else(|| {
                    rows.push(i);
                    rows.len() - 1
                })
            })
            .collect();
        let flat: Vec<f32> = rows.iter().flat_map(|&i| inputs.acts[i]).collect();
        let mut keys = self.act_proj.0.run(&flat);
        if let Some(fusion) = &self.fusion {
            for (key, &i) in keys.chunks_exact_mut(self.act_hidden).zip(&rows) {
                fusion.add(key, &inputs.obs[..self.obs_dim], &belief_probs, self.num_players - 1, &inputs.codes[i], mask);
            }
        }
        silu(&mut keys);
        let keys = self.act_proj.1.run(&keys);
        let mut joint = Vec::with_capacity(3 * keys.len());
        for key in keys.chunks_exact(query.len()) {
            joint.extend_from_slice(&query);
            joint.extend_from_slice(key);
            joint.extend(query.iter().zip(key).map(|(q, k)| q * k));
        }
        self.scorer_norm.run(&mut joint);
        silu(&mut joint);
        let scores = self.scorer.run(&joint);
        let action_logits: Vec<f32> = row_of.into_iter().map(|i| scores[i]).collect();
        SuphxEval {
            win_prob: seat_win_probs[0],
            seat_win_probs,
            belief_probs,
            action_probs: softmax(&action_logits),
            action_logits,
        }
    }
}

// ---------------------------------------------------------------------------
// DealFish: network and planner together
// ---------------------------------------------------------------------------

/// A line this likely to win now is played without asking the network.
const SURE_LETHAL: f64 = 0.70;
const CANDIDATES: usize = 4;
const HALVING_CANDIDATES: usize = 6;
const FINAL_WORLDS: usize = 24;
/// A flip must add this much before a wild moves, and never more than `FLIP_LIMIT` times between plays.
const FLIP_GAIN: f64 = 0.02;
const FLIP_LIMIT: u8 = 4;
/// Share of the network's win odds in the blend with the planner's.
const NET_WIN_SHARE: f64 = 0.65;

/// What a rival must show before it replaces the leader, in win chance.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Bar {
    pub margin: f64,
    /// Standard errors of the paired gain.
    pub errors: f64,
    /// Share of the score gap.
    pub gap: f64,
    /// Whether the gap counts as win chance rather than log-odds.
    pub in_odds: bool,
}

/// What a close race between two sets and two sets gets on top.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Endgame {
    Off,
    /// A second round, whose verdict alone counts.
    Replace,
    /// A second round that counts as much as the first. On its own it is over twice as noisy.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    Pool,
}

/// How the reply search works. Each part can be measured on its own.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Upgrades {
    pub endgame: Endgame,
    /// Pin the planner's leader and successively narrow its challengers on paired worlds.
    pub gumbel_halving: bool,
    /// Payments are searched too.
    pub payments: bool,
    pub bar: Bar,
    /// The bar when the player can pay off a debt chip. One round shows little of what that is worth.
    pub debt_bar: Bar,
    /// Score window for the planner's shortlist. Halving also admits policy favorites.
    pub window: f64,
    /// Worlds in one pass and in all. Between passes, moves that are clearly beaten drop out.
    pub worlds: (usize, usize),
    /// Standard errors a move must trail by to drop out.
    pub drop: f64,
    /// Opt-in Classic 2P depth-limited Predictive DCFR subgame re-solver for JSN/bomb/bait spots.
    pub(crate) cfr_subgame: bool,
    /// Rank-based root prior and progressive paired replies instead of the fixed search.
    pub adaptive_search: bool,
    /// Optional base policy weight override (preserves the x1.5 behind multiplier).
    pub(crate) policy_weight_override: Option<f64>,
    /// Opt-in No Mercy A4 rule: on last play with fresh flips and no debt settle, play Go Again over a non-winning quiet play.
    pub(crate) a4_go_again_guard: bool,
    /// Opt-in No Mercy J7 big-4 JSN guard: at 2 complete sets on jsn_count == 0, block DealBreaker, SuperSlyDeal, Repossession, or ToughLuck(Action).
    pub(crate) j7_big4_guard: bool,
}

/// Master switch for automatic No Mercy 2P `MDSW3` search upgrades (`pw=0.28`, `a4`, `j7big4`).
/// Swapping `no_mercy_2p.mdsw` back to `MDSW1` also reverts all three settings automatically.
pub const ENABLE_NM2_V3_UPGRADES: bool = true;

impl Upgrades {
    const WARY: Bar = Bar { margin: 0.01, errors: 1.0, gap: 0.05, in_odds: false };
    pub(crate) const GEN0: Self = Self {
        endgame: Endgame::Off,
        gumbel_halving: false,
        payments: false,
        bar: Self::WARY,
        debt_bar: Self::WARY,
        window: 0.6,
        worlds: (WORLDS, WORLDS),
        drop: 2.0,
        cfr_subgame: false,
        adaptive_search: false,
        policy_weight_override: None,
        a4_go_again_guard: false,
        j7_big4_guard: false,
    };
    pub(crate) const GEN1: Self = Self { endgame: Endgame::Replace, payments: true, ..Self::GEN0 };
    /// Without the standard error a real gain is no longer vetoed for being noisy. The gap weight comes from
    /// regressing long playouts on the score gap.
    pub(crate) const GEN2: Self = Self { bar: Self::FAIR, debt_bar: Self::FAIR, ..Self::GEN1 };
    /// Release search profile for No Mercy 2P `MDSW3` models only.
    pub(crate) const NM2_V3: Self = Self {
        policy_weight_override: Some(0.28),
        a4_go_again_guard: true,
        j7_big4_guard: true,
        ..Self::GEN2
    };
    const FAIR: Bar = Bar { margin: 0.0, errors: 0.0, gap: 0.38, in_odds: true };

    pub(crate) fn for_net(net: Option<&SuphxNet>) -> Self {
        if ENABLE_NM2_V3_UPGRADES
            && net.is_some_and(|n| n.ruleset == Ruleset::NoMercy && n.num_players == 2 && n.version == VERSION_V3)
        {
            Self::NM2_V3
        } else {
            Self::GEN2
        }
    }

    fn world_limit(self) -> usize {
        if self.gumbel_halving { FINAL_WORLDS } else { self.worlds.1 }
    }
}

/// What the search saw of each move it played out.
#[derive(Clone, Debug)]
pub(crate) struct Study {
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub picks: Vec<usize>,
    /// The owner's win chance per world. Entry `k` belongs to `picks[k]`.
    pub values: Vec<Vec<f64>>,
    /// How many worlds each pick has shared with the first one. Pooling a later round keeps only some of the values.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub shared: Vec<usize>,
    /// Everyone's win chances per world, owner first.
    seats: Vec<Vec<Vec<f32>>>,
    /// The search's verdict: each pick's gain over the first one, with its standard error. Both sides always saw
    /// the same worlds for the same number of rounds, which their plain means may not have.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub gains: Vec<(f64, f64)>,
}

impl Study {
    fn new(picks: Vec<usize>) -> Self {
        let n = picks.len();
        Self { picks, values: vec![Vec::new(); n], shared: vec![0; n], seats: vec![Vec::new(); n], gains: vec![(0.0, 0.0); n] }
    }

    fn add(&mut self, picks: &[usize], odds: Vec<Vec<Vec<f32>>>) {
        for (&k, worlds) in picks.iter().zip(odds) {
            self.values[k].extend(worlds.iter().map(|p| p[0] as f64));
            self.seats[k].extend(worlds);
        }
        let first = self.values[0].len();
        self.shared.iter_mut().zip(&self.values).for_each(|(n, v)| *n = v.len().min(first));
    }

    /// Keep the leader at index zero. Ranking by paired gain minus the calibrated gap
    /// is equivalent to ranking by mean Q plus the prior on this common prefix.
    fn halve(
        &mut self,
        games: &mut Playouts<'_>,
        net: Option<&SuphxNet>,
        rollout: Option<(&FastRolloutNet, f32)>,
        gaps: &[f64],
        share: f64,
    ) -> usize {
        let mut live: Vec<_> = (0..self.picks.len()).collect();
        let mut start = 0;
        for (end, keep) in [(4, 3), (12, 2), (FINAL_WORLDS, 2)] {
            self.add(&live, advance_playouts(games, net, rollout, &live, start..end));
            start = end;
            if live.len() > keep {
                let mut rank = [0.0; HALVING_CANDIDATES];
                for &k in &live[1..] {
                    rank[k] = self.gain(k, 0).0 - share * gaps[k];
                }
                live[1..].sort_by(|&a, &b| rank[b].total_cmp(&rank[a]));
                live.truncate(keep);
            }
        }
        live[1]
    }

    /// Averages pick `k` with what a later round made of it in the same worlds.
    fn pool(&mut self, k: usize, late: &Self, j: usize, halving: bool) {
        let n = late.values[j].len();
        self.values[k].truncate(n);
        for (x, y) in self.values[k].iter_mut().zip(&late.values[j]) {
            *x = if halving { 0.55 * *x + 0.45 * y } else { 0.5 * (*x + y) };
        }
        self.seats[k].truncate(n);
        let (early, late) = (self.seats[k].iter_mut().flatten(), late.seats[j].iter().flatten());
        for (x, y) in early.zip(late) {
            *x = if halving { 0.55 * *x + 0.45 * y } else { 0.5 * (*x + y) };
        }
    }

    /// Everyone's mean win chance after pick `k`, owner first.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    fn odds(&self, k: usize) -> Vec<f64> {
        let worlds = &self.seats[k];
        (0..worlds[0].len()).map(|i| worlds.iter().map(|p| p[i] as f64).sum::<f64>() / worlds.len() as f64).collect()
    }

    /// Gain of pick `a` over pick `b` in the worlds both have seen, with its standard error.
    fn gain(&self, a: usize, b: usize) -> (f64, f64) {
        let n = self.values[a].len().min(self.values[b].len());
        paired(&self.values[a][..n], &self.values[b][..n])
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Mode {
    /// Planner and policy blend alone.
    Baseline,
    /// DealFish as it shipped before the reply search.
    Previous,
    Search,
    /// `Search` thinking a layout through: a leading wild flip is taken without a second look.
    Roam,
}

/// Who stands behind an evaluation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    NeuralHybrid,
    Neural,
    Apex,
}

impl Source {
    pub fn name(self) -> &'static str {
        match self {
            Source::NeuralHybrid => "neural_hybrid",
            Source::Neural => "neural",
            Source::Apex => "apex",
        }
    }
}

/// Every legal move on one win-probability scale. All fields are indexed like the legal actions.
#[derive(Clone, Debug)]
pub struct Rating {
    pub source: Source,
    pub best: usize,
    /// Odds of winning if the best move is played.
    pub win_prob: f64,
    pub move_wp: Vec<f64>,
    /// The network's policy, with identical cards pooled.
    pub neural_prob: Option<Vec<f64>>,
    /// Whether the move was looked at closely enough to grade.
    pub deep: Vec<bool>,
    pub twin: Vec<usize>,
    /// First move of a line that may win this turn, and its odds.
    pub lethal: Option<(usize, f64)>,
    pub eval: Option<SuphxEval>,
    pub(crate) net: Option<Arc<SuphxNet>>,
    scores: Vec<f64>,
    adaptive_search: bool,
    policy_weight_override: Option<f64>,
    calibration: (f64, f64),
    pub(crate) planner_wp: Vec<f64>,
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(crate) study: Option<Study>,
}

fn is_flip(a: Action) -> bool {
    matches!(a, Action::FlipWild { .. })
}

/// Mean of `a - b` over the same worlds, with its standard error.
fn paired(a: &[f64], b: &[f64]) -> (f64, f64) {
    let n = a.len() as f64;
    let gaps: Vec<f64> = a.iter().zip(b).map(|(a, b)| a - b).collect();
    let mean = gaps.iter().sum::<f64>() / n;
    let spread: f64 = gaps.iter().map(|g| (g - mean).powi(2)).sum();
    (mean, (spread / (n * (n - 1.0))).sqrt())
}

fn logit(p: f64) -> f64 {
    let p = p.clamp(1e-4, 1.0 - 1e-4);
    (p / (1.0 - p)).ln()
}

pub(crate) fn from_logit(x: f64) -> f64 {
    1.0 / (1.0 + (-x).exp())
}

fn pooled_policy(twins: &[usize], probs: &[f32]) -> Vec<f64> {
    let mut pooled = vec![0.0; twins.len()];
    for (&t, &p) in twins.iter().zip(probs) {
        pooled[t] += p as f64;
    }
    twins.iter().map(|&t| pooled[t]).collect()
}

fn policy_terms(policy: &[f64], weight: f64) -> impl Iterator<Item = f64> + '_ {
    let top = policy.iter().copied().fold(1e-4, f64::max).ln();
    policy.iter().map(move |&p| weight * (p.max(1e-4).ln() - top))
}

impl Rating {
    pub(crate) fn masked_wp(&self, state: &GameState, indices: &[usize], masked: &SuphxEval) -> Vec<f64> {
        let mut logits = self.eval.as_ref().unwrap().action_logits.clone();
        for (i, v) in logits.iter_mut().enumerate() {
            if let Some(j) = indices.iter().position(|&t| t == self.twin[i]).filter(|_| v.is_finite()) {
                *v = masked.action_logits[j];
            }
        }
        let weight = DealFishBot::policy_weight_with(state, state.decision_player(), self.policy_weight_override);
        let scores: Vec<_> = if self.adaptive_search {
            let old = adaptive::rank_terms(&self.twin, &self.eval.as_ref().unwrap().action_logits, weight);
            let new = adaptive::rank_terms(&self.twin, &logits, weight);
            self.scores.iter().zip(old).zip(new).map(|((&s, old), new)| s + (new - old)).collect()
        } else {
            let new = pooled_policy(&self.twin, &softmax(&logits));
            let old_terms = policy_terms(self.neural_prob.as_ref().unwrap(), weight);
            self.scores.iter().zip(old_terms).zip(policy_terms(&new, weight))
                .map(|((&score, old), new)| score + (new - old)).collect()
        };
        let best = (0..scores.len()).filter(|&i| self.deep[i] && self.twin[i] == i)
            .map(|i| scores[i]).fold(f64::NEG_INFINITY, f64::max);
        let anchor = NET_WIN_SHARE * logit(masked.win_prob as f64) + (1.0 - NET_WIN_SHARE) * best;
        let (slope, bias) = self.calibration;
        indices.iter().map(|&i| from_logit(slope * (anchor + scores[i] - best) + bias).clamp(0.001, 0.999)).collect()
    }
}

/// ApexBot's planner and exact lethal check, steered by a DealSuphx network when one is loaded.
pub struct DealFishBot {
    pub label: String,
    pub net: Option<Arc<SuphxNet>>,
    pub apex: ApexBot,
    pub fast_rollout: Option<Arc<FastRolloutNet>>,
    pub(crate) rollout_temp: f32,
    pub(crate) up: Upgrades,
}

impl DealFishBot {
    pub fn new(label: impl Into<String>, net: Option<Arc<SuphxNet>>, apex: ApexBot) -> Self {
        let up = Upgrades::for_net(net.as_deref());
        Self {
            label: label.into(),
            net,
            apex,
            fast_rollout: None,
            rollout_temp: 0.0,
            up,
        }
    }

    /// Attaches an optional distilled `MDFR1` fast rollout policy and sampling temperature (`0.0` = greedy).
    pub fn with_fast_rollout(
        mut self,
        fast_rollout: impl Into<Option<Arc<FastRolloutNet>>>,
        rollout_temp: f32,
    ) -> Self {
        self.set_fast_rollout(fast_rollout.into(), rollout_temp);
        self
    }

    /// Updates the optional distilled `MDFR1` fast rollout policy and sampling temperature.
    pub fn set_fast_rollout(&mut self, fast_rollout: Option<Arc<FastRolloutNet>>, rollout_temp: f32) {
        self.fast_rollout = fast_rollout;
        self.rollout_temp = if rollout_temp.is_finite() && rollout_temp >= 0.0 {
            rollout_temp
        } else {
            0.0
        };
    }

    /// Overrides the base policy weight (preserving the x1.5 behind multiplier). `None` keeps the default.
    pub fn with_policy_weight_override(mut self, base: Option<f64>) -> Self {
        self.up.policy_weight_override = base.filter(|w| w.is_finite() && *w >= 0.0);
        self
    }

    /// Enables or disables the opt-in No Mercy A4 Go Again guard.
    pub fn with_a4_go_again_guard(mut self, enabled: bool) -> Self {
        self.up.a4_go_again_guard = enabled;
        self
    }

    /// Enables or disables the opt-in No Mercy J7 big-4 JSN guard.
    pub fn with_j7_big4_guard(mut self, enabled: bool) -> Self {
        self.up.j7_big4_guard = enabled;
        self
    }

    /// Win-odds logit a move gains per nat of policy log-probability. The network beat ApexBot in No
    /// Mercy and from behind, and lost to it in the Classic race.
    fn policy_weight_with(state: &GameState, seat: usize, override_base: Option<f64>) -> f64 {
        let base = override_base.unwrap_or_else(|| if state.ruleset == Ruleset::NoMercy { 0.07 } else { 0.04 });
        base * if Phase::of(state, seat).behind { 1.5 } else { 1.0 }
    }

    #[cfg(test)]
    fn policy_weight(state: &GameState, seat: usize) -> f64 {
        Self::policy_weight_with(state, seat, None)
    }

    fn policy_weight_for(&self, state: &GameState, seat: usize) -> f64 {
        Self::policy_weight_with(state, seat, self.up.policy_weight_override)
    }

    fn tactics(&self, s: &GameState, legal: &[Action], apex: &MoveRatings, eval: &SuphxEval, score: &mut [f64]) {
        if !matches!(s.decision, PendingDecision::MainTurn | PendingDecision::DebtCardPlay { .. }) {
            return;
        }
        let me = s.decision_player();
        let mine = &s.players[me];
        let phase = Phase::of(s, me);
        if !phase.behind || s.flips_left < MAX_FLIPS_PER_TURN || s.plays_left == 0 {
            return;
        }

        let reads = opponent_radar(s, me, Some(eval));
        let peak = |f: fn(&crate::coach::OpponentRead) -> f64| reads.iter().map(f).fold(0.0, f64::max);
        let danger = peak(|r| r.steal_bomb);
        let breaker = peak(|r| r.deal_breaker);
        let pressure = peak(|r| r.tempo_bomb + 0.5 * r.wild);
        let shield = mine.has_jsn(&s.catalog);
        let weight = 0.35;
        let mut order = Vec::new();
        for (i, &a) in legal.iter().enumerate() {
            if !apex.deep[i] || apex.twin[i] != i || apex.utility[i].abs() >= 0.9999 { continue; }
            if matches!(a, Action::FlipWild { .. }) { continue; }
            let risk = match a {
                Action::PlayPassGo { .. } if s.plays_left > 1 => -0.3,
                Action::PlayGoAgain { .. } if s.plays_left == 1 => -0.3,
                _ if crate::coach::empties_hand(s, a) => -0.22,
                Action::BankCard { .. } if mine.bank_value(&s.catalog) < 6 => -0.06 * pressure,
                Action::PlayProperty { color, .. } => {
                    let mut f = [0.0; ACT_DIM];
                    encode_action(s, me, a, &mut f);
                    let exposure = if f[35] > 0.0 { breaker } else if mine.is_complete_set(color, &s.catalog) {
                        0.0
                    } else { danger };
                    exposure * 0.025
                }
                _ => {
                    let hits = attack_targets(s, a);
                    let counter = shield && s.plays_left > 1;
                    let block = reads.iter().filter(|r| hits[r.seat])
                        .map(|r| if counter { r.two_plus_jsn } else { r.jsn })
                        .fold(0.0, f64::max);
                    block * if s.plays_left == 1 { 0.18 } else { 0.09 }
                }
            };
            score[i] -= weight * risk;
            order.push(i);
        }
        order.sort_by(|&i, &j| score[j].total_cmp(&score[i]));
        let Some(&first) = order.first() else { return; };
        let cutoff = score[first] - 0.6;
        let mut rng = Rng::from_seed(s.turn_number as u64 * 31 + s.plays_left as u64);
        let world = crate::search_pro::Belief::with_memory(s, me, true).sample_world(s, &mut rng);
        let net = self.net.as_ref().unwrap();
        let value = if s.ruleset == Ruleset::Classic { 0.14 } else { 0.23 };
        for &i in order.iter().take(3) {
            if score[i] < cutoff || legal[i] == Action::EndTurn { continue; }
            let mut next = world.clone();
            next.step(legal[i]);
            if next.is_terminal() || next.decision_player() != me { continue; }
            let delta = logit(net.win_probs(&[&next], me)[0]) - logit(eval.win_prob as f64);
            score[i] += weight * value * delta.clamp(-1.0, 1.0);
        }
    }

    /// Rates the plays as if no wild could move. Flips are free and come by the dozen, so rated together
    /// they crowd the real plays out of the planner's and the network's attention.
    fn rate_apart(&self, state: &GameState, legal: &[Action], focus: &[Action]) -> (MoveRatings, Option<SuphxEval>) {
        let mut still = state.clone();
        still.flips_left = 0;
        let plays: Vec<usize> = (0..legal.len()).filter(|&i| !is_flip(legal[i])).collect();
        let acts: Vec<Action> = plays.iter().map(|&i| legal[i]).collect();
        let (bare, eval) = self.look(&still, &acts, focus);
        let mut all = self.apex.rate_moves(state, legal, focus);
        for (k, &i) in plays.iter().enumerate() {
            (all.utility[i], all.deep[i], all.twin[i]) = (bare.utility[k], bare.deep[k], plays[bare.twin[k]]);
        }
        let odds = |l: &Option<(Action, f64)>| l.map_or(0.0, |(_, p)| p);
        if odds(&bare.lethal) >= odds(&all.lethal) {
            all.lethal = bare.lethal;
        }
        let eval = eval.map(|mut e| {
            let mut logits = vec![f32::NEG_INFINITY; legal.len()];
            plays.iter().zip(&e.action_logits).for_each(|(&i, &v)| logits[i] = v);
            e.action_probs = softmax(&logits);
            e.action_logits = logits;
            e
        });
        (all, eval)
    }

    /// Both raters' view of `legal`, with the network's favorites always looked at closely.
    fn look(&self, state: &GameState, legal: &[Action], focus: &[Action]) -> (MoveRatings, Option<SuphxEval>) {
        let eval = self.net.as_ref().filter(|n| n.fits(state)).map(|n| n.evaluate(state, state.decision_player(), legal));
        let mut focus = focus.to_vec();
        if let Some(e) = &eval {
            let mut order: Vec<usize> = (0..legal.len()).collect();
            if self.up.adaptive_search {
                order.sort_by(|&a, &b| e.action_logits[b].total_cmp(&e.action_logits[a]));
                focus.push(Action::EndTurn);
                if let Some(&i) = order.iter().find(|&&i| adaptive::tactical(legal[i])) {
                    focus.push(legal[i]);
                }
            } else {
                order.sort_by(|&a, &b| e.action_probs[b].total_cmp(&e.action_probs[a]));
            }
            focus.extend(order.iter().take(3).map(|&i| legal[i]));
        }
        (self.apex.rate_moves(state, legal, &focus), eval)
    }

    /// Scores each flip by how much its layout adds to the best play. A flip can be undone, so without this a
    /// wild goes back and forth until no flips are left.
    fn judge_flips(&self, state: &GameState, legal: &[Action], apex: &MoveRatings, score: &mut [f64], neural: bool) {
        let plays = (0..legal.len()).filter(|&i| apex.deep[i] && !is_flip(legal[i]));
        let Some(top) = plays.max_by(|&a, &b| score[a].total_cmp(&score[b])) else { return };
        let flips: Vec<usize> = (0..legal.len()).filter(|&i| is_flip(legal[i])).collect();
        let bar = self.apex.win_logit(state, apex.utility[top]);
        let mut lifts: Vec<f64> = flips.iter().map(|&i| self.apex.win_logit(state, apex.utility[i]) - bar).collect();
        if let Some(net) = self.net.as_deref().filter(|_| neural) {
            let mut still = state.clone();
            still.flips_left = 0;
            let mut layouts = vec![still.clone()];
            layouts.extend(flips.iter().map(|&i| {
                let mut next = state.clone();
                next.step(legal[i]);
                next.flips_left = 0;
                next
            }));
            let odds: Vec<f64> = net.win_probs(&layouts.iter().collect::<Vec<_>>(), state.decision_player()).into_iter().map(logit).collect();
            for (lift, after) in lifts.iter_mut().zip(&odds[1..]) {
                *lift = (1.0 - NET_WIN_SHARE) * *lift + NET_WIN_SHARE * (after - odds[0]);
            }
        }
        let tired = MAX_FLIPS_PER_TURN - state.flips_left >= FLIP_LIMIT;
        for (&i, lift) in flips.iter().zip(lifts) {
            score[i] = score[top] + if tired || lift < FLIP_GAIN { lift.min(-0.02) } else { lift };
        }
    }

    /// Whether the next round may decide the game: you and a rival hold two sets, or someone is a card from winning.
    fn tight_race(state: &GameState, me: usize) -> bool {
        let sets = |p: usize| state.players[p].complete_sets_count(&state.catalog);
        let rivals = (0..state.num_players).filter(|&o| o != me);
        (sets(me) >= 2 && rivals.clone().any(|o| sets(o) >= 2))
            || (0..state.num_players).any(|p| sets(p) >= 2 && one_card_short(&state.players[p], &state.catalog))
    }

    /// Plays `best` and its closest rivals out in the same sampled worlds and returns the move to play.
    /// Only a clear lead replaces `best`.
    fn search(
        &self,
        state: &GameState,
        legal: &[Action],
        apex: &MoveRatings,
        best: usize,
        score: &mut [f64],
        policy: Option<&[f64]>,
        question_flips: bool,
    ) -> (usize, Option<Study>) {
        // Without a network the planner judges the playouts, and it needs the cautious bar.
        let up = if policy.is_some() { self.up } else { Upgrades::GEN1 };
        if legal.len() < 2 {
            return (best, None);
        }
        let flip = is_flip(legal[best]);
        if (flip && !question_flips) || (!up.payments && matches!(state.decision, PendingDecision::PayDebt { .. })) {
            return (best, None);
        }
        if up.adaptive_search {
            return self.adaptive_replies(state, legal, apex, best, score);
        }
        let close = |&i: &usize| {
            i != best && apex.deep[i] && apex.twin[i] == i && !is_flip(legal[i]) && score[i] > score[best] - up.window
        };
        let mut picks: Vec<usize> = (0..legal.len()).filter(close).collect();
        // A flip always has to beat the best real play, however far ahead it looks.
        if picks.is_empty() && flip {
            let plays = (0..legal.len()).filter(|&i| apex.deep[i] && apex.twin[i] == i && !is_flip(legal[i]));
            picks.extend(plays.max_by(|&a, &b| score[a].total_cmp(&score[b])));
        }
        picks.sort_by(|&a, &b| score[b].total_cmp(&score[a]));
        picks.truncate(CANDIDATES - 1);
        picks.insert(0, best);
        if let Some(policy) = policy.filter(|_| up.gumbel_halving) {
            // Apex's twin representatives already use twin_key. Rank the pooled policy
            // before removing overlaps so a shared favorite consumes one of its three slots.
            let mut favorites: Vec<_> = (0..legal.len())
                .filter(|&i| apex.deep[i] && apex.twin[i] == i && !is_flip(legal[i]))
                .collect();
            favorites.sort_by(|&a, &b| policy[b].total_cmp(&policy[a]));
            for i in favorites.into_iter().take(3) {
                if picks.len() < HALVING_CANDIDATES && !picks.contains(&i) {
                    picks.push(i);
                }
            }
        }
        if picks.len() < 2 {
            return (best, None);
        }
        let base = score[best];
        let p = from_logit(base).clamp(0.05, 0.95);
        let slope = p * (1.0 - p);
        let gaps: Vec<f64> = picks.iter().map(|&i| base - score[i]).collect();
        let settles = legal.iter().any(|a| matches!(a, Action::SettleDebt { .. }));
        let bar = if settles { up.debt_bar } else { up.bar };
        let share = bar.gap * if bar.in_odds { slope } else { 1.0 };
        let lead = |(gain, error): (f64, f64), k: usize| gain - bar.margin - share * gaps[k] - bar.errors * error;

        let net = self.net.as_deref().filter(|_| policy.is_some());
        let rollout = self.fast_rollout.as_deref().map(|fr| (fr, self.rollout_temp));
        let most = up.world_limit();
        let mut games = self.apex.playouts(state, legal, &picks, most);
        let mut study = Study::new(picks.clone());
        let mut finalists = 1..picks.len();
        if up.gumbel_halving {
            let k = study.halve(&mut games, net, rollout, &gaps, share);
            finalists = k..k + 1;
        } else {
            let mut live: Vec<usize> = (0..picks.len()).collect();
            let mut dealt = 0;
            while dealt < most && live.len() > 1 {
                let span = dealt..(dealt + up.worlds.0).min(most);
                dealt = span.end;
                study.add(&live, advance_playouts(&mut games, net, rollout, &live, span));
                if dealt < most {
                    let ahead = |a: usize, b: usize| {
                        let (gain, error) = study.gain(a, b);
                        gain - share * (gaps[a] - gaps[b]) > up.drop * error.max(0.01)
                    };
                    live = live.iter().copied().filter(|&b| !live.iter().any(|&a| ahead(a, b))).collect();
                }
            }
        }
        // Save the early paired comparisons before pooling changes the leader's values.
        let mut gains: Vec<(f64, f64)> = (0..picks.len()).map(|k| study.gain(k, 0)).collect();
        let close = up.gumbel_halving && gains[finalists.start].0.abs() < 0.04;
        if close || ((up.gumbel_halving || up.endgame != Endgame::Off) && Self::tight_race(state, state.decision_player())) {
            let k = finalists.clone().max_by(|&a, &b| lead(gains[a], a).total_cmp(&lead(gains[b], b))).unwrap();
            let both = study.values[0].len().min(study.values[k].len());
            let mut late = Study::new(vec![picks[0], picks[k]]);
            late.add(&[0, 1], advance_playouts(&mut games, net, rollout, &[0, k], 0..both));
            gains[k] = if up.gumbel_halving || up.endgame == Endgame::Pool {
                study.pool(0, &late, 0, up.gumbel_halving);
                study.pool(k, &late, 1, up.gumbel_halving);
                study.gain(k, 0)
            } else {
                late.gain(1, 0)
            };
            finalists = k..k + 1;
        }
        study.gains = gains.clone();
        let mut winner = (0, 0.0);
        for k in finalists {
            let sure = lead(gains[k], k);
            if sure > winner.1 {
                winner = (k, sure);
            }
        }
        let winner = picks[winner.0];
        for k in 1..picks.len() {
            score[picks[k]] = base + 0.5 * (gains[k].0 / slope - gaps[k]);
        }
        let rest = picks.iter().filter(|&&i| i != winner).map(|&i| score[i]).fold(f64::NEG_INFINITY, f64::max);
        score[winner] = score[winner].max(rest + 0.01);
        (winner, Some(study))
    }

    /// Plays out one move alone, for its value.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(crate) fn study_alone(&self, state: &GameState, legal: &[Action], pick: usize) -> Study {
        let worlds = self.up.world_limit();
        let rollout = self.fast_rollout.as_deref().map(|fr| (fr, self.rollout_temp));
        let mut study = Study::new(vec![pick]);
        let mut games = self.apex.playouts(state, legal, &[pick], worlds);
        study.add(&[0], advance_playouts(&mut games, self.net.as_deref(), rollout, &[0], 0..worlds));
        study
    }

    /// Classic 2P depth-limited Predictive DCFR subgame re-solver for JSN/bomb/bait tactics.
    /// Uses strictly public board info and `me`'s own hand; returns the twin-canonicalized legal
    /// action index recommended by DCFR, or `None` to fall back cleanly to normal DealFishBot.
    fn cfr_subgame_pick(
        &self,
        state: &GameState,
        legal: &[Action],
        apex: &MoveRatings,
        eval: &SuphxEval,
        stale: &[bool],
        score: &[f64],
        best: usize,
    ) -> Option<usize> {
        if !self.up.cfr_subgame
            || state.ruleset != Ruleset::Classic
            || state.num_players != 2
            || !matches!(state.decision, PendingDecision::MainTurn)
            || state.plays_left == 0
            || legal.len() < 2
        {
            return None;
        }
        let net = self.net.as_deref().filter(|n| n.fits(state))?;
        let me = state.decision_player();
        if me != state.active_player || me >= state.num_players {
            return None;
        }
        let opp = 1 - me;

        let a_jsn = state.players[me]
            .hand
            .iter()
            .filter(|&&id| state.catalog[id as usize].kind == CardKind::JustSayNo)
            .count();
        if a_jsn >= 3 {
            return None;
        }

        let reads = opponent_radar(state, me, Some(eval));
        let read = reads.into_iter().find(|r| r.seat == opp)?;
        if !read.jsn.is_finite() || read.jsn <= 0.01 {
            return None;
        }

        let move_score = |i: usize| score[apex.twin[i]];
        let best_by_score = |indices: &mut dyn Iterator<Item = usize>| -> Option<usize> {
            let mut chosen: Option<(usize, f64)> = None;
            for i in indices {
                let s = move_score(i);
                if chosen.is_none_or(|(_, best_s)| s > best_s) {
                    chosen = Some((i, s));
                }
            }
            chosen.map(|(i, _)| i)
        };

        let mut deal_breakers = (0..legal.len())
            .filter(|&i| !stale[i] && matches!(legal[i], Action::PlayDealBreaker { .. }));
        let bomb_idx = best_by_score(&mut deal_breakers).or_else(|| {
            let mut steals = (0..legal.len())
                .filter(|&i| !stale[i] && is_cfr_steal_bomb(state, me, legal[i]));
            best_by_score(&mut steals)
        })?;
        let bomb_action = legal[bomb_idx];
        let bomb_hand_idx = cfr_action_hand_idx(bomb_action)?;

        let bait_idx = if state.plays_left >= 2 {
            let mut baits = (0..legal.len()).filter(|&i| {
                !stale[i]
                    && is_cfr_one_play_bait(legal[i])
                    && cfr_action_hand_idx(legal[i]) != Some(bomb_hand_idx)
                    && apex.twin[i] != apex.twin[bomb_idx]
            });
            best_by_score(&mut baits)
        } else {
            None
        };
        let bait_action = bait_idx.map(|i| legal[i]);

        let leaves = build_board_outcomes(state, me, bomb_action, bait_action);
        if leaves.is_empty() {
            return None;
        }
        let outcomes: Vec<BoardOutcome> = leaves.iter().map(|(o, _)| *o).collect();
        let wps = evaluate_board_outcomes_batched(net, &leaves, me);

        let cfg = SubgameConfig {
            a_jsn: a_jsn as u8,
            plays_left: state.plays_left.min(3),
            has_bait: bait_action.is_some(),
            prior: prior_from_read(&read, a_jsn as u8),
        };
        let sg = ClassicJsnSubgame::from_board_values(cfg, &outcomes, &wps, 0.04).ok()?;
        let sol = sg.solve_dcfr(DcfrConfig::default());

        let bomb_rep = apex.twin[bomb_idx];
        let bait_rep = bait_idx.map(|i| apex.twin[i]);
        let is_hold_candidate = |i: usize| {
            apex.twin[i] == i && !stale[i] && !is_flip(legal[i]) && i != bomb_rep && Some(i) != bait_rep
        };
        let mut deep_holds = (0..legal.len()).filter(|&i| apex.deep[i] && is_hold_candidate(i));
        let hold_rep = best_by_score(&mut deep_holds).or_else(|| {
            let mut any_holds = (0..legal.len()).filter(|&i| is_hold_candidate(i));
            best_by_score(&mut any_holds)
        });

        let active: [(RootAction, f64, Option<usize>); 3] = [
            (RootAction::FireBombNow, sol.root_strategy[RootAction::FireBombNow as usize], Some(bomb_rep)),
            (RootAction::FireBaitFirst, sol.root_strategy[RootAction::FireBaitFirst as usize], bait_rep),
            (RootAction::Hold, sol.root_strategy[RootAction::Hold as usize], hold_rep),
        ];
        let mut max_prob = f64::NEG_INFINITY;
        for &(act, p, _) in &active {
            if act == RootAction::FireBaitFirst && bait_idx.is_none() {
                continue;
            }
            if !p.is_finite() {
                return None;
            }
            if p > max_prob {
                max_prob = p;
            }
        }
        if !max_prob.is_finite() {
            return None;
        }
        const TIE_EPS: f64 = 1e-12;
        for &(act, p, target) in &active {
            if act == RootAction::FireBaitFirst && bait_idx.is_none() {
                continue;
            }
            if (max_prob - p) <= TIE_EPS && target == Some(best) {
                return Some(best);
            }
        }
        let mut picked: Option<(f64, Option<usize>)> = None;
        for &(act, p, target) in &active {
            if act == RootAction::FireBaitFirst && bait_idx.is_none() {
                continue;
            }
            if picked.is_none_or(|(best_p, _)| p > best_p) {
                picked = Some((p, target));
            }
        }
        let chosen = picked.and_then(|(_, target)| target)?;
        (chosen < legal.len()).then_some(chosen)
    }

    /// Rates `legal` for the player deciding. Moves in `focus` are always looked at closely.
    pub fn rate(&self, state: &GameState, legal: &[Action], focus: &[Action]) -> Rating {
        self.rate_inner(state, legal, focus, Mode::Search)
    }

    /// Lets the wilds move freely in thought until a real play leads, then returns the move that heads straight
    /// for that layout, or that play once the wilds stand right.
    fn roam(&self, state: &GameState, legal: &[Action], stale: &[bool], score: &[f64]) -> Option<usize> {
        let me = state.decision_player();
        let mut s = state.clone();
        let mut play = None;
        while s.winner.is_none() && play.is_none() && s.active_player == me && matches!(s.decision, PendingDecision::MainTurn) {
            s.flip_trail.clear();
            let options = s.legal_actions();
            let a = options[self.rate_inner(&s, &options, &[], Mode::Roam).best];
            match is_flip(a) {
                true => s.step(a),
                false => play = Some(twin_key(&s, a)),
            }
        }
        let open = || (0..legal.len()).filter(|&i| !stale[i]);
        let ahead = |&i: &usize| match legal[i] {
            Action::FlipWild { from_color, card_idx, to_color } => {
                let id = state.players[me].sets[from_color.idx()][card_idx as usize];
                s.players[me].sets[to_color.idx()].contains(&id)
            }
            _ => false,
        };
        let moved = s.layout_key(me) != state.layout_key(me);
        let flip = open().filter(|i| moved && ahead(i)).max_by(|&a, &b| score[a].total_cmp(&score[b]));
        flip.or_else(|| open().find(|&i| Some(twin_key(state, legal[i])) == play))
    }

    fn rate_inner(&self, state: &GameState, legal: &[Action], focus: &[Action], mode: Mode) -> Rating {
        let baseline = mode == Mode::Baseline;
        let seat = state.decision_player();
        let stale: Vec<bool> = legal.iter().map(|&a| mode == Mode::Search && state.retraces(a)).collect();
        let mut focus = focus.to_vec();
        if mode == Mode::Search && legal.iter().any(|&a| is_flip(a)) {
            focus.push(Action::EndTurn);
        }
        let focus = &focus[..];
        let flips = mode == Mode::Search
            && (state.ruleset, state.num_players) == (Ruleset::Classic, 2)
            && legal.iter().any(|&a| is_flip(a))
            && state.winning_flip().is_none();
        let (mut apex, eval) = match flips {
            true => self.rate_apart(state, legal, focus),
            false => self.look(state, legal, focus),
        };

        let mut score: Vec<f64> = apex.utility.iter().map(|&u| self.apex.win_logit(state, u)).collect();
        let neural_prob = eval.as_ref().map(|e| pooled_policy(&apex.twin, &e.action_probs));
        if let Some(e) = eval.as_ref().filter(|_| self.up.adaptive_search) {
            let terms = adaptive::rank_terms(&apex.twin, &e.action_logits, self.policy_weight_for(state, seat));
            for (s, term) in score.iter_mut().zip(terms) {
                *s += term;
            }
        } else if let Some(policy) = &neural_prob {
            let terms = policy_terms(policy, self.policy_weight_for(state, seat));
            for (s, term) in score.iter_mut().zip(terms) {
                *s += term;
            }
        }

        if flips {
            self.judge_flips(state, legal, &apex, &mut score, eval.is_some());
        }
        let lethal = apex
            .lethal
            .filter(|&(a, _)| !(flips && is_flip(a)))
            .and_then(|(a, p)| Some((apex.twin[legal.iter().position(|&b| b == a)?], p)));
        // A line this good is played without asking the network. Moving a wild back takes a certain win.
        let sure = lethal.filter(|&(i, p)| p >= if stale[i] { CERTAIN_WIN } else { SURE_LETHAL });
        let leader = |scores: &[f64]| {
            let mut best = 0;
            for i in 1..legal.len() {
                if apex.deep[i] && apex.twin[i] == i && !stale[i] && (!apex.deep[best] || scores[i] > scores[best] + 1e-9) {
                    best = i;
                }
            }
            best
        };
        let mut best = leader(&score);
        if let Some(e) = eval.as_ref().filter(|_| mode == Mode::Previous && legal.len() > 1
            && sure.is_none()) {
            let mut adjusted = score.clone();
            self.tactics(state, legal, &apex, e, &mut adjusted);
            let next = leader(&adjusted);
            let preserve_race = state.ruleset == Ruleset::Classic && state.num_players == 2;
            if !preserve_race || next == best {
                best = next;
                score = adjusted;
            }
        }
        // Pinning a wild after one move cost No Mercy 2P over a point, so there the bot looks further first.
        let roams = mode == Mode::Search
            && (state.ruleset, state.num_players) == (Ruleset::NoMercy, 2)
            && (0..legal.len())
                .filter(|&i| apex.deep[i] && apex.twin[i] == i)
                .max_by(|&a, &b| score[a].total_cmp(&score[b]))
                .is_some_and(|i| is_flip(legal[i]));
        if let Some(i) = roams.then(|| self.roam(state, legal, &stale, &score)).flatten() {
            best = apex.twin[i];
            apex.deep[best] = true;
            let rest = (0..legal.len()).filter(|&j| j != best).map(|j| score[j]).fold(f64::NEG_INFINITY, f64::max);
            score[best] = score[best].max(rest + 0.01);
        }
        let mut study = None;
        // A hypothetical wild layout can lead to another search at the actual root. Spend
        // the adaptive reply budget only there, where the study indexes the real legal moves.
        let search = if self.up.adaptive_search && eval.is_some() {
            mode == Mode::Search
        } else {
            let settled_play = roams && !is_flip(legal[best]);
            matches!(mode, Mode::Search | Mode::Roam) && !settled_play
        };
        if search && sure.is_none() && apex.utility.get(best).is_some_and(|u| u.abs() < CERTAIN_WIN) {
            (best, study) = self.search(state, legal, &apex, best, &mut score, neural_prob.as_deref(), mode == Mode::Search);
        }
        if let Some((i, p)) = sure {
            score[i] = score[i].max(score[best] + 0.01).max(logit(p));
            best = i;
        }
        let has_certain_win = apex.lethal.is_some_and(|(_, p)| p >= 0.999)
            || apex.utility.get(best).is_some_and(|&u| u >= CERTAIN_WIN);
        if mode == Mode::Search && self.up.cfr_subgame && !has_certain_win {
            if let Some(eval_ref) = eval.as_ref() {
                if let Some(cfr_best) = self.cfr_subgame_pick(state, legal, &apex, eval_ref, &stale, &score, best) {
                    if cfr_best != best {
                        let rest = (0..legal.len())
                            .filter(|&j| j != cfr_best)
                            .map(|j| score[j])
                            .fold(f64::NEG_INFINITY, f64::max);
                        score[cfr_best] = score[cfr_best].max(rest + 0.01);
                        best = cfr_best;
                        if study.as_ref().is_some_and(|s| !s.picks.contains(&cfr_best)) {
                            study = None;
                        }
                    }
                    apex.deep[best] = true;
                }
            }
        }
        if mode == Mode::Search
            && self.up.a4_go_again_guard
            && state.ruleset == Ruleset::NoMercy
            && matches!(state.decision, PendingDecision::MainTurn)
            && !legal.iter().any(|a| matches!(a, Action::SettleDebt { .. }))
            && state.plays_left == 1
            && state.flips_left == MAX_FLIPS_PER_TURN
            && sure.is_none()
            && apex.utility.get(best).is_some_and(|u| u.abs() < CERTAIN_WIN)
            && is_a4_quiet_play(state, legal[best])
        {
            let mut after = state.clone();
            after.step(legal[best]);
            if after.winner != Some(seat) {
                if let Some(ga) = (0..legal.len())
                    .filter(|&i| matches!(legal[i], Action::PlayGoAgain { .. }) && apex.twin[i] == i && !stale[i])
                    .max_by(|&a, &b| score[a].total_cmp(&score[b]))
                {
                    if ga != best {
                        let rest = (0..legal.len())
                            .filter(|&j| j != ga)
                            .map(|j| score[j])
                            .fold(f64::NEG_INFINITY, f64::max);
                        score[ga] = score[ga].max(rest + 0.01);
                        best = ga;
                        if study.as_ref().is_some_and(|s| !s.picks.contains(&ga)) {
                            study = None;
                        }
                    }
                    apex.deep[best] = true;
                }
            }
        }
        if mode == Mode::Search
            && self.up.j7_big4_guard
            && state.ruleset == Ruleset::NoMercy
            && state.players[seat].complete_sets_count(&state.catalog) == 2
        {
            if let PendingDecision::RespondJsn { defender, jsn_count: 0, ref effect, .. } = state.decision {
                if defender == seat
                    && matches!(
                        effect,
                        PendingEffect::DealBreaker { .. }
                            | PendingEffect::SuperSlyDeal { .. }
                            | PendingEffect::Repossession
                            | PendingEffect::ToughLuck { category: CardCategory::Action }
                    )
                {
                    if let Some(jsn) = (0..legal.len())
                        .filter(|&i| matches!(legal[i], Action::PlayJsn { .. }) && apex.twin[i] == i)
                        .max_by(|&a, &b| score[a].total_cmp(&score[b]))
                    {
                        if jsn != best {
                            let rest = (0..legal.len())
                                .filter(|&j| j != jsn)
                                .map(|j| score[j])
                                .fold(f64::NEG_INFINITY, f64::max);
                            score[jsn] = score[jsn].max(rest + 0.01);
                            best = jsn;
                            if study.as_ref().is_some_and(|s| !s.picks.contains(&jsn)) {
                                study = None;
                            }
                        }
                        apex.deep[best] = true;
                    }
                }
            }
        }
        // Only a finished game is certain, and then the planner knows better than the network.
        let settled = apex.utility.get(best).is_some_and(|u| u.abs() >= CERTAIN_WIN)
            || sure.is_some_and(|(i, _)| i == best);
        let planner = score.get(best).copied().unwrap_or(0.0);
        let (slope, bias) = if baseline || eval.is_none() || settled {
            (1.0, 0.0)
        } else {
            calibration(state.ruleset, state.num_players, mode)
        };
        let position = match &eval {
            Some(e) if !settled => {
                NET_WIN_SHARE * logit(e.win_prob as f64) + (1.0 - NET_WIN_SHARE) * planner
            }
            _ => planner,
        };
        let odds = |s: f64| from_logit(slope * (position + s - planner) + bias).clamp(0.001, 0.999);
        Rating {
            source: match (&eval, legal.len()) {
                (None, _) => Source::Apex,
                (Some(_), 0 | 1) => Source::Neural,
                (Some(_), _) => Source::NeuralHybrid,
            },
            best,
            win_prob: odds(planner),
            move_wp: apex.twin.iter().map(|&t| odds(score[t].min(planner))).collect(),
            neural_prob,
            deep: apex.deep,
            twin: apex.twin,
            lethal,
            net: self.net.clone().filter(|_| eval.is_some() && !settled),
            scores: score,
            adaptive_search: self.up.adaptive_search,
            policy_weight_override: self.up.policy_weight_override,
            calibration: (slope, bias),
            study,
            planner_wp: apex.utility.iter().map(|&u| from_logit(self.apex.win_logit(state, u))).collect(),
            eval,
        }
    }
}

impl Bot for DealFishBot {
    fn name(&self) -> &str {
        &self.label
    }

    fn choose_action(&self, state: &GameState, legal: &[Action], rng: &mut Rng) -> Action {
        if legal.len() == 1 {
            return legal[0];
        }
        if self.net.as_ref().is_some_and(|n| n.fits(state)) {
            return legal[self.rate(state, legal, &[]).best];
        }
        self.apex.decide(state, legal, rng).action
    }
}

#[inline]
fn advance_playouts(
    games: &mut Playouts<'_>,
    net: Option<&SuphxNet>,
    rollout: Option<(&FastRolloutNet, f32)>,
    picks: &[usize],
    span: std::ops::Range<usize>,
) -> Vec<Vec<Vec<f32>>> {
    match rollout {
        Some(r) => games.advance_with_rollout(net, Some(r), picks, span),
        None => games.advance(net, picks, span),
    }
}

fn is_a4_quiet_play(state: &GameState, action: Action) -> bool {
    if is_flip(action) || attack_targets(state, action).into_iter().any(|h| h) {
        return false;
    }
    !matches!(
        action_kind(state, action),
        Some(
            CardKind::Repossession
                | CardKind::MarketCrash
                | CardKind::SuperSlyDeal
                | CardKind::DealBreaker
                | CardKind::Yoink
                | CardKind::UnfairTrade
                | CardKind::TaxCollector
                | CardKind::Heist
                | CardKind::ToughLuck
                | CardKind::GoAgain
        )
    )
}

fn cfr_action_hand_idx(action: Action) -> Option<u8> {
    match action {
        Action::PlayDealBreaker { hand_idx, .. }
        | Action::PlaySlyDeal { hand_idx, .. }
        | Action::PlayForcedDeal { hand_idx, .. }
        | Action::PlayDebtCollector { hand_idx, .. }
        | Action::PlayBirthday { hand_idx }
        | Action::PlayRent { hand_idx, .. } => Some(hand_idx),
        _ => None,
    }
}

fn is_cfr_one_play_bait(action: Action) -> bool {
    matches!(
        action,
        Action::PlaySlyDeal { .. }
            | Action::PlayForcedDeal { .. }
            | Action::PlayDebtCollector { .. }
            | Action::PlayBirthday { .. }
            | Action::PlayRent { double_count: 0, .. }
    )
}

fn is_cfr_steal_bomb(state: &GameState, me: usize, action: Action) -> bool {
    let cat = &state.catalog;
    let my_ps = &state.players[me];
    match action {
        Action::PlaySlyDeal { target, color, card_idx, .. } => {
            let opp_sets = &state.players[target as usize].sets[color.idx()];
            let Some(&stolen_id) = opp_sets.get(card_idx as usize) else {
                return false;
            };
            if opp_sets.len() >= 2 {
                return true;
            }
            let stolen_kind = cat[stolen_id as usize].kind;
            Color::ALL.into_iter().any(|c| {
                stolen_kind.can_sit_on_color(c)
                    && !my_ps.is_complete_set(c, cat)
                    && my_ps.sets[c.idx()].len() + 1 >= c.set_size()
                    && (!stolen_kind.is_rainbow_wild() || my_ps.has_non_rainbow_in(c, cat))
            })
        }
        Action::PlayForcedDeal { my_color, my_card_idx, target, target_color, target_card_idx, .. } => {
            let opp_sets = &state.players[target as usize].sets[target_color.idx()];
            let Some(&stolen_id) = opp_sets.get(target_card_idx as usize) else {
                return false;
            };
            if opp_sets.len() >= 2 && my_color != target_color {
                return true;
            }
            let stolen_kind = cat[stolen_id as usize].kind;
            Color::ALL.into_iter().any(|c| {
                if !stolen_kind.can_sit_on_color(c) || my_ps.is_complete_set(c, cat) {
                    return false;
                }
                let remaining = my_ps.sets[c.idx()].len().saturating_sub(usize::from(c == my_color));
                if remaining + 1 < c.set_size() {
                    return false;
                }
                !stolen_kind.is_rainbow_wild()
                    || my_ps.sets[c.idx()]
                        .iter()
                        .enumerate()
                        .any(|(idx, &id)| {
                            !(c == my_color && idx == my_card_idx as usize)
                                && !cat[id as usize].kind.is_rainbow_wild()
                        })
            })
        }
        _ => false,
    }
}

/// Slope and offset for the odds shown, fitted on development seeds from 620000 with Gen 2A in every seat. `Previous`
/// keeps its fit against Apex. They never change the move.
fn calibration(ruleset: Ruleset, players: usize, mode: Mode) -> (f64, f64) {
    match (ruleset, players, mode) {
        (Ruleset::Classic, 2, Mode::Previous) => (0.75, 0.0),
        (Ruleset::Classic, 4, Mode::Previous) => (0.75, 0.75),
        (Ruleset::NoMercy, 4, Mode::Previous) => (0.5, 0.0),
        (Ruleset::NoMercy, 2, Mode::Previous) => (1.0, 0.5),
        (_, 3, Mode::Previous) => (1.25, 0.75),
        (Ruleset::Classic, 2, _) => (0.95, 0.0),
        (Ruleset::Classic, 3, _) => (1.2, 0.2),
        (Ruleset::Classic, 4, _) => (1.0, 0.4),
        (Ruleset::NoMercy, 2, _) => (1.2, -0.05),
        (Ruleset::NoMercy, 3, _) => (1.2, 0.1),
        (Ruleset::NoMercy, 4, _) => (0.95, -0.05),
        _ => (1.0, 0.0),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::puzzles::Board;
    use crate::state::Flip;

    struct Writer {
        out: Vec<u8>,
        quant: Quant,
        rng: Rng,
    }

    impl Writer {
        fn floats(&mut self, values: &[f32]) {
            for v in values {
                match self.quant {
                    Quant::F16 => self.out.extend(f32_to_f16(*v).to_le_bytes()),
                    _ => self.out.extend(v.to_le_bytes()),
                }
            }
        }

        fn random(&mut self, n: usize, center: f32, spread: f32) -> Vec<f32> {
            (0..n).map(|_| center + spread * self.rng.next_normal() as f32).collect()
        }

        fn linear(&mut self, input: usize, output: usize) {
            let weight = self.random(input * output, 0.0, 1.0 / (input as f32).sqrt());
            if self.quant == Quant::Int8PerRow {
                let peak = |row: &[f32]| row.iter().fold(0.0f32, |m, w| m.max(w.abs())) / 127.0;
                let scales: Vec<f32> = weight.chunks(input).map(peak).collect();
                self.floats(&scales);
                for (row, s) in weight.chunks(input).zip(&scales) {
                    self.out.extend(row.iter().map(|w| (w / s).round() as i8 as u8));
                }
            } else {
                self.floats(&weight);
            }
            let bias = self.random(output, 0.0, 0.1);
            self.floats(&bias);
        }

        fn norm(&mut self, width: usize) {
            let gain = self.random(width, 1.0, 0.1);
            self.floats(&gain);
            let bias = self.random(width, 0.0, 0.1);
            self.floats(&bias);
        }
    }

    /// A small random network. The same seed gives the same weights in every `quant`, up to rounding.
    pub(crate) fn synthetic_model(ruleset: Ruleset, players: usize, quant: Quant, seed: u64) -> Vec<u8> {
        synthetic(ruleset, players, quant, seed, 16, ObsKind::V1, 0.0)
    }

    /// The same network with `fusion` layers of the given spread behind it.
    pub(crate) fn synthetic_v2(ruleset: Ruleset, players: usize, quant: Quant, seed: u64, spread: f32) -> Vec<u8> {
        synthetic_v2_with_width(ruleset, players, quant, seed, spread, 16)
    }

    pub(super) fn synthetic_v2_with_width(ruleset: Ruleset, players: usize, quant: Quant, seed: u64, spread: f32, d: usize) -> Vec<u8> {
        synthetic(ruleset, players, quant, seed, d, ObsKind::V2, spread)
    }

    pub(super) fn synthetic_v3(ruleset: Ruleset, players: usize, quant: Quant, seed: u64) -> Vec<u8> {
        synthetic(ruleset, players, quant, seed, 16, ObsKind::V3, 0.3)
    }

    fn synthetic(ruleset: Ruleset, players: usize, quant: Quant, seed: u64, d: usize, kind: ObsKind, spread: f32) -> Vec<u8> {
        let (h, blocks) = (24, 2);
        let (magic, version, obs) = match kind {
            ObsKind::V1 => (MAGIC, VERSION, OBS_DIM),
            ObsKind::V2 => (MAGIC_V2, VERSION_V2, OBS_DIM),
            ObsKind::V3 => (MAGIC_V3, VERSION_V3, OBS_DIM_V3),
        };
        let mut w = Writer { out: magic.to_vec(), quant, rng: Rng::from_seed(seed) };
        w.out.extend([version, ruleset as u8, players as u8, quant as u8, 0, 0, 0]);
        for size in [obs, ACT_DIM, BELIEF_DIM, h, blocks, d] {
            w.out.extend((size as u32).to_le_bytes());
        }
        w.linear(obs, h);
        w.norm(h);
        for _ in 0..blocks {
            w.norm(h);
            w.linear(h, h);
            w.linear(h, h);
        }
        w.norm(h);
        w.linear(h, h / 2);
        w.linear(h / 2, BELIEF_DIM);
        w.linear(h + BELIEF_DIM, d);
        w.linear(d, d);
        w.linear(ACT_DIM, d);
        w.linear(d, d);
        w.norm(3 * d);
        w.linear(3 * d, d / 2);
        w.linear(d / 2, 1);
        w.linear(h, h / 2);
        w.linear(h / 2, players);
        if kind != ObsKind::V1 {
            w.quant = Quant::F32;
            let extra = w.random(d * (44 + 1 + 11 + 11 + 32 + 8 + 1), 0.0, spread);
            w.floats(&extra);
        }
        w.out
    }

    /// Visits every decision with a choice in a game of random moves.
    fn walk(ruleset: Ruleset, players: usize, steps: usize, mut visit: impl FnMut(&GameState, &[Action], &mut Rng)) {
        let mut s = GameState::new(ruleset, players, 11);
        let mut rng = Rng::from_seed(12);
        for _ in 0..steps {
            let legal = s.legal_actions();
            if legal.is_empty() {
                return;
            }
            if legal.len() > 1 {
                visit(&s, &legal, &mut rng);
            }
            s.step(legal[rng.gen_range(legal.len())]);
        }
    }

    #[test]
    fn fixed_search_reproduces_gen2_and_gen3_scores_bit_for_bit() {
        let mut bot = fish(Ruleset::NoMercy, 2);
        for halving in [false, true] {
            bot.up.gumbel_halving = halving;
            assert!(!bot.up.adaptive_search);
            for (seed, expected) in [(3, 6), (29, 16), (97, 1)] {
                let s = GameState::new(Ruleset::NoMercy, 2, seed);
                let legal = s.legal_actions();
                let r = bot.rate(&s, &legal, &[]);
                assert_eq!(r.best, expected);
                // Rebuild the fixed root and score update independently of the adaptive path.
                // This avoids baking platform-specific SIMD and libm bits into the test.
                let (apex, eval) = bot.look(&s, &legal, &[]);
                let policy = pooled_policy(&apex.twin, &eval.unwrap().action_probs);
                let terms = policy_terms(&policy, DealFishBot::policy_weight(&s, s.decision_player()));
                let mut scores: Vec<_> = apex.utility.iter().zip(terms)
                    .map(|(&u, term)| bot.apex.win_logit(&s, u) + term).collect();
                let study = r.study.unwrap();
                assert_eq!(study.shared[0], if halving { 24 } else { 16 });
                let base = scores[study.picks[0]];
                let p = from_logit(base).clamp(0.05, 0.95);
                for (k, &i) in study.picks.iter().enumerate().skip(1) {
                    scores[i] = base + 0.5 * (study.gains[k].0 / (p * (1.0 - p)) - (base - scores[i]));
                }
                let rest = study.picks.iter().filter(|&&i| i != expected).map(|&i| scores[i]).fold(f64::NEG_INFINITY, f64::max);
                scores[expected] = scores[expected].max(rest + 0.01);
                assert!(scores.iter().zip(r.scores).all(|(a, b)| a.to_bits() == b.to_bits()));
            }
        }
    }

    #[test]
    fn adaptive_sharp_policy_cannot_starve_debt_replies() {
        use CardKind::Money;
        let s = Board::new(Ruleset::NoMercy, 2).hand(0, &[Money(1), Money(2)]).owing(1).hidden(1, 4).done();
        let legal = s.legal_actions();
        assert_eq!(legal.len(), 2);
        for bytes in [
            synthetic_model(s.ruleset, 2, Quant::F32, 3),
            synthetic_v2(s.ruleset, 2, Quant::F32, 3, 0.3),
            synthetic_v3(s.ruleset, 2, Quant::F32, 3),
        ] {
            let mut reference = None;
            for scale in [1.0, 2.0, 5.0] {
                let mut net = SuphxNet::from_bytes(&bytes).unwrap();
                let logits = net.evaluate(&s, 0, &legal).action_logits;
                // Align the policy with the cheaper gift. Only the policy projection changes.
                let factor = scale * 4.8 / (logits[0] - logits[1]);
                assert!(factor.is_finite());
                for x in net.scorer.1.weight.iter_mut().chain(&mut net.scorer.1.bias) {
                    *x *= factor;
                }
                let mut bot = DealFishBot::new("test", Some(Arc::new(net)), ApexBot::new("", 0));
                bot.up = Upgrades::GEN2;
                let fixed = bot.rate(&s, &legal, &[]);
                assert_eq!(fixed.study.is_some(), scale == 1.0, "{scale} {:?}", fixed.scores);
                bot.up.adaptive_search = true;
                let r = bot.rate(&s, &legal, &[]);
                let study = r.study.unwrap();
                assert_eq!(study.picks.len(), 2);
                assert!(study.shared[0] >= 10);
                let signature = (r.best, r.scores, r.move_wp, study.picks, study.shared, study.gains, study.values);
                assert_eq!(reference.get_or_insert_with(|| signature.clone()), &signature);
            }
        }
    }

    #[test]
    fn adaptive_allocation_tracks_stakes_and_paired_uncertainty() {
        use CardKind::Money;
        let mut bot = fish(Ruleset::NoMercy, 2);
        bot.up.adaptive_search = true;
        // Constant leaf odds make the two real replies indistinguishable in every sampled world.
        Arc::get_mut(bot.net.as_mut().unwrap()).unwrap().win_head.1.weight.fill(0.0);
        let board = || Board::new(Ruleset::NoMercy, 2).hand(0, &[Money(1)]).hidden(1, 2);
        let low = board().done();
        let high = board().props(1, Color::Brown, 2).done();
        let worlds = |s: &GameState, gap: f64| {
            let legal = s.legal_actions();
            assert_eq!(legal.len(), 2);
            let mut apex = bot.apex.rate_moves(s, &legal, &[]);
            apex.utility = vec![gap, 0.0];
            let (_, study) = bot.search(s, &legal, &apex, 0, &mut [gap, 0.0], Some(&[0.5; 2]), true);
            study.map_or(0, |s| s.shared[0])
        };
        assert_eq!(worlds(&low, 0.9), 0);
        assert_eq!(worlds(&high, 0.9), 4);
        assert_eq!(worlds(&low, 0.0), 4);
        assert_eq!(worlds(&high, 0.0), 28);

        // A four-way tie uses all 64 runs, reducing the last batch to fit the budget.
        let s = Board::new(Ruleset::NoMercy, 2).props(1, Color::Brown, 2)
            .hand(0, &[Money(1), Money(2), Money(3)]).hidden(1, 2).done();
        let legal = s.legal_actions();
        let mut apex = bot.apex.rate_moves(&s, &legal, &[]);
        apex.utility.fill(0.0);
        let (_, study) = bot.search(&s, &legal, &apex, 0, &mut [0.0; 4], Some(&[0.25; 4]), true);
        assert_eq!(study.unwrap().shared, [25, 25, 10, 4]);

        // The same average gain is inconclusive when it swings across worlds, decisive when paired.
        let mut study = Study::new(vec![0, 1, 2]);
        study.values = vec![vec![0.25, 0.75, 0.25, 0.75], vec![0.85, 0.35, 0.85, 0.35], vec![0.0; 4]];
        let mut live = vec![0, 1, 2];
        let pooled = [0.0, 0.072, -0.36];
        assert_eq!(adaptive::narrow(&study, &mut live, &pooled), 1);
        assert_eq!(live, [1, 0]);
        study.values[1] = vec![0.35, 0.85, 0.35, 0.85];
        assert_eq!(adaptive::narrow(&study, &mut live, &pooled), 1);
        assert_eq!(live, [1]);
    }

    #[test]
    fn adaptive_study_preserves_coach_and_export_pairs() {
        let mut bot = fish(Ruleset::NoMercy, 2);
        bot.up.adaptive_search = true;
        let s = GameState::new(Ruleset::NoMercy, 2, 29);
        let legal = s.legal_actions();
        let r = bot.rate(&s, &legal, &[]);
        let study = r.study.as_ref().unwrap();
        assert!(bot.rate_inner(&s, &legal, &[], Mode::Roam).study.is_none());
        let other = s.determinize(0, &mut Rng::from_seed(99));
        let replay = bot.rate(&other, &legal, &[]);
        assert_eq!((r.best, &r.scores), (replay.best, &replay.scores));
        assert_eq!(study.values, replay.study.unwrap().values);
        let report = crate::coach::CoachReport::new(&s, &legal, &r, &["A".into(), "B".into()]);
        assert_eq!(report.top_moves[0].action_idx, r.best);
        assert!(report.top_moves.iter().all(|m| m.win_prob.is_finite() && m.delta_wp.is_finite()));
        assert!(study.picks.contains(&r.best) && (2..=4).contains(&study.picks.len()));
        assert!(study.shared.iter().sum::<usize>() <= 64);
        assert_eq!(study.gains[0], (0.0, 0.0));
        assert!(r.move_wp.iter().all(|p| (0.0..=1.0).contains(p)));
        let intact = bot.net.as_ref().unwrap().evaluate(&s, 0, &legal);
        let wp = r.masked_wp(&s, &(0..legal.len()).collect::<Vec<_>>(), &intact);
        for (k, &i) in study.picks.iter().enumerate() {
            assert_eq!(r.twin[i], i);
            assert!(r.deep[i] && !study.picks[..k].contains(&i));
            assert!((r.move_wp[i] - wp[i]).abs() < 1e-9);
            assert_eq!(study.shared[k], study.values[k].len());
            assert!((4..=28).contains(&study.shared[k]));
            assert_eq!(study.gains[k], study.gain(k, 0));
            assert!(study.gains[k].0.is_finite() && study.gains[k].1.is_finite());
            assert!(study.values[k].iter().all(|p| (0.0..=1.0).contains(p)));
            assert!((study.odds(k).iter().sum::<f64>() - 1.0).abs() < 1e-5);
        }
    }

    #[test]
    fn adaptive_handles_empty_forced_tied_twins_hold_and_flip() {
        use CardKind::{DualWild, Money};
        use Color::{Brown, LightBlue};
        let mut bot = fish(Ruleset::Classic, 2);
        bot.up.adaptive_search = true;
        let s = Board::new(Ruleset::Classic, 2)
            .group(0, Brown, &[DualWild(LightBlue, Brown)])
            .hand(0, &[Money(1), Money(1)]).hidden(1, 3).done();
        let legal = s.legal_actions();
        assert_eq!(legal[0], Action::EndTurn);
        assert!(is_flip(legal[1]));
        for n in [0, 1] {
            let r = bot.rate(&s, &legal[..n], &[]);
            assert!(r.study.is_none() && r.win_prob.is_finite());
        }
        let (mut apex, _) = bot.rate_apart(&s, &legal, &[]);
        assert_eq!(apex.twin, [0, 1, 2, 2]);
        assert_eq!(adaptive::rank_terms(&apex.twin, &[1.0; 4], 0.07), [0.0; 4]);
        apex.utility.fill(0.0);
        let search = |best, flips| bot.search(&s, &legal, &apex, best, &mut [0.0; 4], Some(&[0.25; 4]), flips).1;
        assert_eq!(search(2, true).unwrap().picks, [2, 0]);
        assert_eq!(search(1, true).unwrap().picks, [1, 0, 2]);
        assert!(search(1, false).is_none());
    }

    #[test]
    fn half_floats_decode_exactly() {
        for (bits, value) in [
            (0x0000, 0.0),
            (0x3C00, 1.0),
            (0xC000, -2.0),
            (0x7BFF, 65504.0),
            (0x0400, 6.103_515_6e-5),
            (0x0001, 5.960_464_5e-8),
            (0x8001, -5.960_464_5e-8),
            (0x3555, 0.333_251_95),
        ] {
            assert_eq!(f16_to_f32(bits), value, "{bits:#06x}");
        }
        assert!(f16_to_f32(0x7C00).is_infinite() && f16_to_f32(0x7E00).is_nan());
        for bits in (0..0x7C00).chain(0x8000..0xFC00) {
            assert_eq!(f32_to_f16(f16_to_f32(bits)), bits);
        }
    }

    #[test]
    fn every_quant_loads_and_agrees() {
        for (ruleset, players) in [(Ruleset::Classic, 2), (Ruleset::NoMercy, 4)] {
            let load = |quant| {
                let net = SuphxNet::from_bytes(&synthetic_model(ruleset, players, quant, 5)).unwrap();
                assert_eq!((net.ruleset, net.num_players, net.quant), (ruleset, players, quant));
                assert_eq!((net.hidden, net.blocks, net.act_hidden), (24, 2, 16));
                net
            };
            let (full, half, int8) = (load(Quant::F32), load(Quant::F16), load(Quant::Int8PerRow));
            walk(ruleset, players, 120, |s, legal, _| {
                let seat = s.decision_player();
                let want = full.evaluate(s, seat, legal);
                assert_eq!(want.seat_win_probs.len(), players);
                assert_eq!(want.win_prob, want.seat_win_probs[0]);
                assert_eq!(want.action_logits.len(), legal.len());
                let sums = [want.seat_win_probs.iter().sum::<f32>(), want.action_probs.iter().sum::<f32>()];
                assert!(sums.iter().all(|t| (t - 1.0).abs() < 1e-5), "{sums:?}");
                assert!(want.action_logits.iter().all(|v| v.is_finite()));
                let (live, empty) = want.belief_probs.split_at((players - 1) * BELIEF_PER_OPP);
                assert!(live.iter().all(|p| *p > 0.0 && *p < 1.0) && empty.iter().all(|p| *p == 0.0));
                for (net, tolerance) in [(&half, 0.005), (&int8, 0.08)] {
                    let got = net.evaluate(s, seat, legal);
                    let pairs = want.action_logits.iter().zip(&got.action_logits);
                    let pairs = pairs.chain(want.seat_win_probs.iter().zip(&got.seat_win_probs));
                    for (a, b) in pairs.chain(want.belief_probs.iter().zip(&got.belief_probs)) {
                        assert!((a - b).abs() < tolerance, "{:?}: {a} against {b}", net.quant);
                    }
                }
            });
        }
    }

    #[test]
    fn mdsw3_reads_the_full_observation_in_single_and_batched_views() {
        let states: Vec<_> = (0..LANES + 3).map(|i| GameState::new(Ruleset::NoMercy, 4, i as u64)).collect();
        let mut views: Vec<_> = states.iter().collect();
        views.push(&states[0]);
        for quant in [Quant::F32, Quant::F16, Quant::Int8PerRow] {
            let bytes = synthetic_v3(Ruleset::NoMercy, 4, quant, 9);
            let net = SuphxNet::from_bytes(&bytes).unwrap();
            assert_eq!((net.obs_dim, net.obs_kind), (304, ObsKind::V3));
            assert!(net.fusion.is_some());
            let odds = net.seat_odds(&views, 0);
            assert_eq!(odds.len(), views.len());
            assert_eq!(odds.first(), odds.last());
            for (state, row) in views.iter().zip(odds) {
                let legal = state.legal_actions();
                let eval = net.evaluate(state, 0, &legal);
                let mut obs = [0.0; OBS_DIM_V3];
                encode_obs_v3(state, 0, &mut obs);
                let inputs = net.inputs(state, 0, &legal);
                assert_eq!(inputs.obs, obs);
                assert_eq!(eval, net.heads(net.trunk(&obs), &inputs, None));
                assert_eq!(eval.action_logits.len(), legal.len());
                assert_eq!(row.len(), 4);
                assert!(row.iter().zip(eval.seat_win_probs).all(|(a, b)| (a - b).abs() < 1e-5));
            }
        }
    }

    #[test]
    fn fused_headers_must_match_the_version_and_input_width() {
        // Keep each payload valid for its declared width, so length checks alone cannot catch this.
        let mut v2 = synthetic_v2(Ruleset::Classic, 2, Quant::F32, 9, 0.3);
        let mut v3 = synthetic_v3(Ruleset::Classic, 2, Quant::F32, 9);
        v2[..5].swap_with_slice(&mut v3[..5]);
        assert!(SuphxNet::from_bytes(&v2).is_err());
        assert!(SuphxNet::from_bytes(&v3).is_err());
        std::mem::swap(&mut v2[5], &mut v3[5]);
        assert!(SuphxNet::from_bytes(&v2).is_err());
        assert!(SuphxNet::from_bytes(&v3).is_err());
    }

    #[test]
    fn legacy_networks_match_the_original_256_input_path_bit_for_bit() {
        let ruleset = Ruleset::Classic;
        let v1 = synthetic_model(ruleset, 2, Quant::Int8PerRow, 17);
        let v2 = synthetic_v2(ruleset, 2, Quant::Int8PerRow, 17, 0.3);
        for (bytes, fused) in [(v1, false), (v2, true)] {
            let net = SuphxNet::from_bytes(&bytes).unwrap();
            assert_eq!(net.obs_dim, OBS_DIM);
            assert_eq!(net.fusion.is_some(), fused);
            walk(ruleset, 2, 40, |s, legal, _| {
                let seat = s.decision_player();
                let mut obs = [0.0; OBS_DIM];
                if fused {
                    encode_obs_v2(s, seat, &mut obs);
                } else {
                    encode_obs(s, seat, &mut obs);
                }
                let inputs = net.inputs(s, seat, legal);
                assert_eq!(inputs.obs[..OBS_DIM], obs);
                let expected = net.heads(net.trunk(&obs), &inputs, None);
                let actual = net.evaluate(s, seat, legal);
                assert_eq!(actual, expected);
                assert!(actual.action_logits.iter().zip(expected.action_logits).all(|(a, b)| a.to_bits() == b.to_bits()));
            });
        }
    }

    #[test]
    fn empty_fusion_layers_change_no_move_and_filled_ones_do() {
        for (ruleset, players) in [(Ruleset::Classic, 2), (Ruleset::NoMercy, 4)] {
            for quant in [Quant::F32, Quant::Int8PerRow] {
                let load = |bytes: Vec<u8>| SuphxNet::from_bytes(&bytes).unwrap();
                let old = load(synthetic_model(ruleset, players, quant, 5));
                let mut empty = load(synthetic_v2(ruleset, players, quant, 5, 0.0));
                let mut full = load(synthetic_v2(ruleset, players, quant, 5, 0.3));
                // A trained first layer reads the new slots. Here it must not, to compare with version 1.
                for net in [&mut empty, &mut full] {
                    net.input.weight.chunks_mut(OBS_DIM).for_each(|row| row[226..].fill(0.0));
                }
                let mut moved = 0;
                walk(ruleset, players, 60, |s, legal, _| {
                    let seat = s.decision_player();
                    let (a, b, c) = (old.evaluate(s, seat, legal), empty.evaluate(s, seat, legal), full.evaluate(s, seat, legal));
                    assert_eq!(a, b);
                    assert_eq!(a.seat_win_probs, c.seat_win_probs);
                    moved += (a.action_logits != c.action_logits) as u32;
                });
                assert!(moved > 50, "{moved}");
            }
        }
        let good = synthetic_v2(Ruleset::Classic, 2, Quant::Int8PerRow, 1, 0.1);
        assert!(SuphxNet::from_bytes(&good[..good.len() - 1]).is_err());
        assert!(SuphxNet::from_bytes(&[&good[..], &[0]].concat()).is_err());
        assert!(SuphxNet::from_bytes(&[MAGIC.as_slice(), &good[5..]].concat()).is_err());
    }

    #[test]
    fn moves_score_the_same_alone_and_together() {
        for (ruleset, players) in [(Ruleset::Classic, 4), (Ruleset::NoMercy, 2)] {
            for model in [synthetic_model(ruleset, players, Quant::F32, 5), synthetic_v2(ruleset, players, Quant::F32, 5, 0.3)] {
                let net = SuphxNet::from_bytes(&model).unwrap();
                walk(ruleset, players, 60, |s, legal, _| {
                    let seat = s.decision_player();
                    let alone = |&a: &Action| net.evaluate(s, seat, &[a]).action_logits[0];
                    assert_eq!(net.evaluate(s, seat, legal).action_logits, legal.iter().map(alone).collect::<Vec<_>>());
                });
            }
        }
    }

    #[test]
    fn int8_weights_that_overflow_are_refused() {
        let good = synthetic_model(Ruleset::NoMercy, 2, Quant::Int8PerRow, 1);
        for (scale, loads) in [(0.01, true), (f32::MAX, false), (f32::NAN, false)] {
            let mut model = good.clone();
            model[36..40].copy_from_slice(&f32::to_le_bytes(scale));
            assert_eq!(SuphxNet::from_bytes(&model).is_ok(), loads, "{scale}");
        }
    }

    #[test]
    fn a_gamble_never_moves_a_wild_back() {
        use crate::cards::Color::*;
        // Super Sly Deal may take the last Light Blue card, unless it is blocked.
        let mut s = Board::new(Ruleset::NoMercy, 2)
            .group(0, Orange, &[CardKind::Property(Orange), CardKind::Property(Orange), CardKind::Property(Orange), CardKind::DualWild(Pink, Orange)])
            .props(0, Railroad, 3)
            .props(0, LightBlue, 2)
            .group(0, DarkBlue, &[CardKind::Property(DarkBlue), CardKind::DualWild(Green, DarkBlue)])
            .props(0, Pink, 1)
            .group(1, LightBlue, &[CardKind::Property(LightBlue), CardKind::DualWild(LightBlue, Brown)])
            .hand(0, &[CardKind::SuperSlyDeal])
            .hidden(1, 2)
            .done();
        let legal = s.legal_actions();
        let apex = ApexBot::new("apex", 0);
        let lethal = |s: &GameState| apex.rate_moves(s, &legal, &[]).lethal.unwrap();
        let (flip, p) = lethal(&s);
        assert!(is_flip(flip) && (SURE_LETHAL..CERTAIN_WIN).contains(&p), "{flip:?} {p}");
        let choices = |s: &GameState| {
            let fish = [fish(Ruleset::NoMercy, 2), DealFishBot::new("fish", None, ApexBot::new("apex", 0))];
            let [a, b] = fish.map(|bot| legal[bot.rate(s, &legal, &[]).best]);
            [apex.decide(s, &legal, &mut Rng::from_seed(1)).action, a, b]
        };
        assert_eq!(choices(&s), [flip; 3]);
        // Now the wild has been there before.
        let mut there = s.clone();
        there.step(flip);
        s.flip_trail.push(Flip { left: there.layout_key(0), sets: 4, placed: 0 });
        assert!(s.retraces(flip) && lethal(&s) == (flip, p));
        assert!(choices(&s).iter().all(|&a| a != flip && !s.retraces(a)), "{:?}", choices(&s));
    }

    #[test]
    fn damaged_files_are_refused() {
        let good = synthetic_model(Ruleset::NoMercy, 2, Quant::F16, 1);
        let refused = |change: &dyn Fn(&mut Vec<u8>)| {
            let mut bad = good.clone();
            change(&mut bad);
            SuphxNet::from_bytes(&bad).err().expect("a damaged file must not load")
        };
        refused(&|b| b[0] = b'X');
        refused(&|b| b[5] = 9);
        refused(&|b| b[6] = 2);
        refused(&|b| b[7] = 9);
        refused(&|b| b[8] = 3);
        refused(&|b| b[12] = 1);
        refused(&|b| b[24..28].copy_from_slice(&u32::MAX.to_le_bytes()));
        refused(&|b| b[28..32].copy_from_slice(&u32::MAX.to_le_bytes()));
        refused(&|b| b.push(0));
        refused(&|b| b[36..38].copy_from_slice(&0x7E00u16.to_le_bytes()));
        for len in [0, 4, 11, 35, 36, good.len() / 2, good.len() - 1] {
            refused(&|b| b.truncate(len));
        }
    }

    pub(super) fn fish(ruleset: Ruleset, players: usize) -> DealFishBot {
        let net = SuphxNet::from_bytes(&synthetic_model(ruleset, players, Quant::F32, 3)).unwrap();
        DealFishBot::new("fish", Some(Arc::new(net)), ApexBot::new("apex", 0))
    }

    #[test]
    fn hidden_cards_never_change_the_network_or_the_hybrid() {
        for (ruleset, players) in [(Ruleset::Classic, 3), (Ruleset::NoMercy, 2), (Ruleset::NoMercy, 4)] {
            let bot = fish(ruleset, players);
            let net = bot.net.clone().unwrap();
            let mut moved = 0;
            walk(ruleset, players, 60, |s, legal, rng| {
                let seat = s.decision_player();
                let other = s.determinize(seat, rng);
                moved += (0..players).any(|p| p != seat && s.players[p].hand != other.players[p].hand) as u32;
                // Bit-identical, not merely close.
                assert_eq!(net.evaluate(s, seat, legal), net.evaluate(&other, seat, legal));
                let (a, b) = (bot.rate(s, legal, &[]), bot.rate(&other, legal, &[]));
                assert_eq!((a.best, a.move_wp, a.lethal), (b.best, b.move_wp, b.lethal));
            });
            assert!(moved > 10, "{ruleset:?} {players}p: {moved}");
        }
    }

    #[test]
    fn the_hybrid_rates_on_one_scale_and_plays_legally() {
        for (ruleset, players) in [(Ruleset::Classic, 2), (Ruleset::NoMercy, 3)] {
            let bot = fish(ruleset, players);
            walk(ruleset, players, 80, |s, legal, rng| {
                let r = bot.rate(s, legal, &[]);
                assert_eq!(r.source, Source::NeuralHybrid);
                assert!(r.deep[r.best]);
                assert_eq!(r.move_wp[r.best], r.win_prob);
                assert!(r.move_wp.iter().all(|p| *p > 0.0 && *p <= r.win_prob));
                let policy = r.neural_prob.as_ref().unwrap();
                assert!((0..legal.len()).all(|i| policy[i] >= r.eval.as_ref().unwrap().action_probs[i] as f64 - 1e-6));
                assert_eq!(bot.choose_action(s, legal, rng), legal[r.best]);
            });
        }
    }

    #[test]
    fn a_sure_win_beats_the_network() {
        for quant_seed in 0..6 {
            let mut s = GameState::new(Ruleset::Classic, 2, 1);
            s.draw_pile.extend(s.players.iter_mut().flat_map(|p| std::mem::take(&mut p.hand)));
            let mut place = |zone: usize, kind: CardKind| {
                let at = s.draw_pile.iter().position(|&id| s.catalog[id as usize].kind == kind).unwrap();
                let id = s.draw_pile.remove(at);
                match kind {
                    CardKind::Property(c) if zone == 0 => s.players[0].sets[c.idx()].push(id),
                    _ => s.players[0].hand.push(id),
                }
            };
            use crate::cards::Color::*;
            for c in [Brown, Brown, Utility, Utility, DarkBlue] {
                place(0, CardKind::Property(c));
            }
            place(1, CardKind::Money(5));
            place(1, CardKind::Property(DarkBlue));
            let net = synthetic_model(Ruleset::Classic, 2, Quant::F32, quant_seed);
            let net = Arc::new(SuphxNet::from_bytes(&net).unwrap());
            let bot = DealFishBot::new("fish", Some(net), ApexBot::new("apex", 0));
            let r = bot.rate(&s, &s.legal_actions(), &[]);
            assert_eq!(s.legal_actions()[r.best], Action::PlayProperty { hand_idx: 1, color: DarkBlue });
            assert!(r.win_prob > 0.99);
            let report = crate::coach::CoachReport::new(&s, &s.legal_actions(), &r, &["A".into(), "B".into()]);
            assert_eq!(report.top_moves[0].risk_tags, ["Exact Lethal"]);
            assert_eq!(report.top_moves[0].risk_level, "low");
        }
    }

    #[test]
    fn lookahead_changes_scores_and_unmasked_heads_reproduce_move_odds() {
        let mut bot = fish(Ruleset::Classic, 2);
        let mut changed = false;
        for (seed, up) in (1..=10).flat_map(|seed| [(seed, Upgrades::GEN1), (seed, Upgrades::GEN2)]) {
            bot.up = up;
            let mut state = GameState::new(Ruleset::Classic, 2, seed);
            for color in [crate::cards::Color::Brown, crate::cards::Color::Utility] {
                for ps in &mut state.players {
                    let mut keep = Vec::new();
                    for id in ps.hand.drain(..) {
                        if state.catalog[id as usize].kind == CardKind::Property(color) {
                            state.draw_pile.push(id);
                        } else {
                            keep.push(id);
                        }
                    }
                    ps.hand = keep;
                }
                state.draw_pile.retain(|&id| {
                    if state.catalog[id as usize].kind != CardKind::Property(color) { return true; }
                    state.players[1].sets[color.idx()].push(id);
                    false
                });
            }
            let legal = state.legal_actions();
            let old = bot.rate_inner(&state, &legal, &[], Mode::Baseline);
            let new = bot.rate(&state, &legal, &[]);
            assert!(up == Upgrades::GEN2 || new.best == old.best);
            changed |= new.scores != old.scores;
            let indices: Vec<_> = (0..legal.len()).filter(|&i| new.deep[i] && new.twin[i] == i).take(2).collect();
            let acts: Vec<_> = indices.iter().map(|&i| legal[i]).collect();
            let intact = bot.net.as_ref().unwrap().evaluate(&state, 0, &acts);
            let wp = new.masked_wp(&state, &indices, &intact);
            for (&i, value) in indices.iter().zip(wp) {
                assert!((new.move_wp[i] - value).abs() < 1e-9);
            }
        }
        assert!(changed);
    }

    #[test]
    fn hidden_cards_never_change_a_tight_race_or_a_payment() {
        use crate::cards::Color::*;
        let bot = fish(Ruleset::Classic, 2);
        let mut rng = Rng::from_seed(3);
        let (mut moved, mut searched) = (0, 0);
        for seed in 1..=12 {
            let mut s = GameState::new(Ruleset::Classic, 2, seed);
            for (p, colors) in [(0, [Brown, Utility]), (1, [DarkBlue, LightBlue])] {
                for color in colors {
                    for zone in 0..3 {
                        let from = if zone < 2 { &mut s.players[zone].hand } else { &mut s.draw_pile };
                        let (cards, rest) = from.iter().partition(|&&id| s.catalog[id as usize].kind == CardKind::Property(color));
                        *from = rest;
                        let cards: Vec<u16> = cards;
                        cards.into_iter().for_each(|id| s.players[p].sets[color.idx()].push(id));
                    }
                }
            }
            assert!(DealFishBot::tight_race(&s, 0));
            let mut bill = s.clone();
            let bank: Vec<u16> = bill.draw_pile.drain(..4).collect();
            bill.players[0].bank = bank;
            bill.decision = PendingDecision::PayDebt { payer: 0, creditor: 1, amount: 3, paid: 0 };
            for s in [s, bill] {
                let legal = s.legal_actions();
                let other = s.determinize(0, &mut rng);
                moved += (s.players[1].hand != other.players[1].hand) as u32;
                let (a, b) = (bot.rate(&s, &legal, &[]), bot.rate(&other, &legal, &[]));
                assert_eq!((a.best, &a.move_wp), (b.best, &b.move_wp));
                let mut old = fish(Ruleset::Classic, 2);
                old.up = Upgrades::GEN0;
                searched += (old.rate(&s, &legal, &[]).move_wp != a.move_wp) as u32;
            }
        }
        assert!(moved > 20 && searched > 5, "{moved} {searched}");
    }

    #[test]
    fn playouts_do_not_depend_on_how_the_worlds_are_split() {
        let bot = fish(Ruleset::NoMercy, 3);
        let s = GameState::new(Ruleset::NoMercy, 3, 4);
        let legal = s.legal_actions();
        let picks = [0, legal.len() - 1];
        let net = bot.net.as_deref();
        let mut whole = bot.apex.playouts(&s, &legal, &picks, 6);
        let mut parts = bot.apex.playouts(&s, &legal, &picks, 2);
        for _round in 0..2 {
            let all = whole.advance(net, &[0, 1], 0..6);
            let mut first = parts.advance(net, &[0, 1], 0..2);
            parts.extend_worlds(&s, 6);
            let rest = parts.advance(net, &[0, 1], 2..6);
            first.iter_mut().zip(rest).for_each(|(a, b)| a.extend(b));
            assert_eq!(first, all);
            for odds in all.iter().flatten() {
                assert!(odds.len() == 3 && (odds.iter().sum::<f32>() - 1.0).abs() < 1e-5);
            }
        }
    }

    #[test]
    fn a_study_compares_moves_in_the_worlds_both_have_seen() {
        let odds = |values: &[f32]| values.iter().map(|&p| vec![p, 1.0 - p]).collect::<Vec<_>>();
        let mut early = Study::new(vec![7, 3]);
        early.add(&[0, 1], vec![odds(&[0.5, 0.25]), odds(&[0.75, 0.25])]);
        early.add(&[0], vec![odds(&[0.0, 0.25])]);
        assert_eq!((early.values[0].len(), early.odds(0)), (4, vec![0.25, 0.75]));
        assert_eq!(early.gain(1, 0).0, 0.125);
        let mut late = Study::new(vec![7, 3]);
        late.add(&[0, 1], vec![odds(&[0.0, 0.25]), odds(&[1.0, 1.0])]);
        early.pool(0, &late, 0, false);
        early.pool(1, &late, 1, false);
        assert_eq!((&early.values[0], &early.values[1]), (&vec![0.25, 0.25], &vec![0.875, 0.625]));
        assert_eq!((early.gain(1, 0).0, early.odds(0)), (0.5, vec![0.25, 0.75]));

        // Pooling a round of two worlds leaves the third pick's four alone.
        let mut early = Study::new(vec![7, 3, 5]);
        early.add(&[0, 1, 2], vec![odds(&[0.5; 2]); 3]);
        early.add(&[0, 2], vec![odds(&[0.5; 2]); 2]);
        early.pool(0, &late, 0, false);
        early.pool(1, &late, 1, false);
        assert_eq!((early.values[0].len(), early.shared), (2, vec![4, 2, 4]));
    }

    #[test]
    fn every_format_with_a_network_has_fitted_odds() {
        for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
            for players in 2..=4 {
                assert_ne!(calibration(ruleset, players, Mode::Search), (1.0, 0.0), "{ruleset:?} {players}p");
            }
        }
    }

    #[test]
    fn a_network_for_another_table_is_ignored() {
        let bot = fish(Ruleset::NoMercy, 2);
        let s = GameState::new(Ruleset::NoMercy, 3, 1);
        let r = bot.rate(&s, &s.legal_actions(), &[]);
        assert_eq!((r.source, r.eval, r.neural_prob), (Source::Apex, None, None));
    }

    #[test]
    fn cfr_subgame_triggers_is_infoset_safe_and_handles_edge_cases() {
        use crate::cards::Color::*;
        let bits = |xs: &[f64]| xs.iter().map(|x| x.to_bits()).collect::<Vec<_>>();

        // Classic 2P board with Deal Breaker + 1-play Bait (DebtCollector) vs hidden opponent hand.
        let s = Board::new(Ruleset::Classic, 2)
            .props(0, Brown, 2)
            .props(0, DarkBlue, 1)
            .props(1, Utility, 2)
            .props(1, Red, 2)
            .hand(0, &[CardKind::DealBreaker, CardKind::DebtCollector, CardKind::Money(3), CardKind::Money(1)])
            .hidden(1, 5)
            .done();
        let legal = s.legal_actions();
        let mut bot = fish(Ruleset::Classic, 2);
        bot.up.cfr_subgame = true;

        let (apex, eval) = bot.look(&s, &legal, &[]);
        let eval = eval.expect("compatible net");
        let stale = vec![false; legal.len()];
        let score: Vec<f64> = apex.utility.iter().map(|&u| bot.apex.win_logit(&s, u)).collect();
        let picked = bot.cfr_subgame_pick(&s, &legal, &apex, &eval, &stale, &score, 0);
        assert!(picked.is_some(), "DCFR should trigger on Classic 2P Deal Breaker + Bait spot");
        assert!(picked.unwrap() < legal.len());

        let r1 = bot.rate(&s, &legal, &[]);
        let r2 = bot.rate(&s, &legal, &[]);
        assert_eq!((r1.best, r1.win_prob.to_bits()), (r2.best, r2.win_prob.to_bits()));
        assert!(r1.deep[r1.best]);
        assert_eq!(r1.move_wp[r1.best], r1.win_prob);
        assert!(r1.move_wp.iter().all(|p| *p > 0.0 && *p <= r1.win_prob));

        // Information-set safety: shuffling opponent's hidden hand (including JSN count changes)
        // must leave DCFR decisions and scores 100% bit-identical.
        let mut rng = Rng::from_seed(42);
        let mut shuffled = 0;
        for _ in 0..8 {
            let other = s.determinize(0, &mut rng);
            if other.players[1].hand != s.players[1].hand {
                shuffled += 1;
            }
            let r_other = bot.rate(&other, &legal, &[]);
            assert_eq!(r1.best, r_other.best);
            assert_eq!(r1.win_prob.to_bits(), r_other.win_prob.to_bits());
            assert_eq!(bits(&r1.scores), bits(&r_other.scores));
            assert_eq!(bits(&r1.move_wp), bits(&r_other.move_wp));
        }
        assert!(shuffled >= 4, "expected opponent hidden hand to vary across determinizations");

        // Secondary steal bomb (SlyDeal completing a set) + 1-play Rent bait check.
        let s_steal = Board::new(Ruleset::Classic, 2)
            .props(0, Brown, 1)
            .props(1, Brown, 1)
            .props(1, Red, 2)
            .hand(0, &[CardKind::SlyDeal, CardKind::ItsMyBirthday, CardKind::Money(2)])
            .hidden(1, 5)
            .done();
        let steal_legal = s_steal.legal_actions();
        let (steal_apex, steal_eval) = bot.look(&s_steal, &steal_legal, &[]);
        let steal_score: Vec<f64> = steal_apex.utility.iter().map(|&u| bot.apex.win_logit(&s_steal, u)).collect();
        let steal_pick = bot.cfr_subgame_pick(
            &s_steal,
            &steal_legal,
            &steal_apex,
            steal_eval.as_ref().unwrap(),
            &vec![false; steal_legal.len()],
            &steal_score,
            0,
        );
        assert!(steal_pick.is_some(), "DCFR should trigger on set-completing SlyDeal bomb");
        assert!(is_cfr_one_play_bait(Action::PlayRent { hand_idx: 0, color: Brown, target: None, double_count: 0 }));
        assert!(!is_cfr_one_play_bait(Action::PlayRent { hand_idx: 0, color: Brown, target: None, double_count: 1 }));
        assert!(!is_cfr_one_play_bait(Action::PlayRent { hand_idx: 0, color: Brown, target: None, double_count: 2 }));

        // Confirmed certain win (playing 2nd DarkBlue for 3rd complete set) must NEVER be overridden.
        let s_win = Board::new(Ruleset::Classic, 2)
            .props(0, Brown, 2)
            .props(0, Utility, 2)
            .props(0, DarkBlue, 1)
            .props(1, LightBlue, 3)
            .hand(0, &[CardKind::Property(DarkBlue), CardKind::DealBreaker, CardKind::DebtCollector])
            .hidden(1, 5)
            .done();
        let win_legal = s_win.legal_actions();
        let r_win = bot.rate(&s_win, &win_legal, &[]);
        assert_eq!(win_legal[r_win.best], Action::PlayProperty { hand_idx: 0, color: DarkBlue });
        assert!(r_win.win_prob > 0.99);

        // Edge cases must fall back cleanly without panicking and stay bit-identical to cfr_subgame = false.
        // 1) plays_left == 0
        let mut s_zero = s.clone();
        s_zero.plays_left = 0;
        let z_legal = s_zero.legal_actions();
        let mut plain = fish(Ruleset::Classic, 2);
        plain.up.cfr_subgame = false;
        assert_eq!(bot.rate(&s_zero, &z_legal, &[]).best, plain.rate(&s_zero, &z_legal, &[]).best);

        // 2) a_jsn == 3
        let s_three_jsn = Board::new(Ruleset::Classic, 2)
            .props(0, Brown, 2)
            .props(1, Utility, 2)
            .hand(
                0,
                &[
                    CardKind::DealBreaker,
                    CardKind::JustSayNo,
                    CardKind::JustSayNo,
                    CardKind::JustSayNo,
                    CardKind::DebtCollector,
                ],
            )
            .hidden(1, 5)
            .done();
        let j_legal = s_three_jsn.legal_actions();
        let r_cfr = bot.rate(&s_three_jsn, &j_legal, &[]);
        let r_plain = plain.rate(&s_three_jsn, &j_legal, &[]);
        assert_eq!(r_cfr.best, r_plain.best);
        assert_eq!(r_cfr.win_prob.to_bits(), r_plain.win_prob.to_bits());

        // 3) No Mercy 2P, Classic 3P, Classic 4P
        for (ruleset, players) in [(Ruleset::NoMercy, 2), (Ruleset::Classic, 3), (Ruleset::Classic, 4)] {
            let state = GameState::new(ruleset, players, 7);
            let acts = state.legal_actions();
            let mut cfr_bot = fish(ruleset, players);
            cfr_bot.up.cfr_subgame = true;
            let base_bot = fish(ruleset, players);
            let a = cfr_bot.rate(&state, &acts, &[]);
            let b = base_bot.rate(&state, &acts, &[]);
            assert_eq!(a.best, b.best);
            assert_eq!(a.win_prob.to_bits(), b.win_prob.to_bits());
            assert_eq!(bits(&a.scores), bits(&b.scores));
        }
    }

    #[test]
    fn fast_rollout_none_is_bit_identical_and_some_runs_cleanly() {
        use crate::fast_rollout::FastRolloutQuant;
        let bits = |xs: &[f64]| xs.iter().map(|x| x.to_bits()).collect::<Vec<_>>();

        for halving in [false, true] {
            let s = GameState::new(Ruleset::Classic, 2, 19);
            let legal = s.legal_actions();
            let mut base = fish(Ruleset::Classic, 2);
            base.up.gumbel_halving = halving;
            let explicit_none = fish(Ruleset::Classic, 2).with_fast_rollout(None, 0.0);
            let mut explicit_none = explicit_none;
            explicit_none.up.gumbel_halving = halving;
            let a = base.rate(&s, &legal, &[]);
            let b = explicit_none.rate(&s, &legal, &[]);
            assert_eq!(a.best, b.best);
            assert_eq!(a.win_prob.to_bits(), b.win_prob.to_bits());
            assert_eq!(bits(&a.scores), bits(&b.scores));
            assert_eq!(bits(&a.move_wp), bits(&b.move_wp));

            let fr = Arc::new(FastRolloutNet::test_random(7, Ruleset::Classic, 2, FastRolloutQuant::Fp32, 8, 8));
            for temp in [0.0f32, 0.5f32] {
                let mut with_fr = fish(Ruleset::Classic, 2).with_fast_rollout(fr.clone(), temp);
                with_fr.up.gumbel_halving = halving;
                let r = with_fr.rate(&s, &legal, &[]);
                assert!(r.best < legal.len() && r.deep[r.best]);
                assert!(r.win_prob.is_finite() && r.scores.iter().all(|v| v.is_finite()));
                assert_eq!(r.move_wp[r.best], r.win_prob);
                let solo = with_fr.study_alone(&s, &legal, r.best);
                assert_eq!(solo.values[0].len(), with_fr.up.world_limit());

                // Information-set safety with fast rollout attached.
                let other = s.determinize(s.decision_player(), &mut Rng::from_seed(99));
                let r_other = with_fr.rate(&other, &legal, &[]);
                assert_eq!(r.best, r_other.best);
                assert_eq!(r.win_prob.to_bits(), r_other.win_prob.to_bits());
                assert_eq!(bits(&r.scores), bits(&r_other.scores));
            }
        }
    }

    #[test]
    fn pw_override_and_a4_guard_default_off_and_trigger_only_when_enabled() {
        use crate::cards::Color::*;
        let bits = |xs: &[f64]| xs.iter().map(|x| x.to_bits()).collect::<Vec<_>>();

        assert_eq!(Upgrades::GEN0.policy_weight_override, None);
        assert_eq!(Upgrades::GEN1.policy_weight_override, None);
        assert_eq!(Upgrades::GEN2.policy_weight_override, None);
        assert!(!Upgrades::GEN0.a4_go_again_guard);
        assert!(!Upgrades::GEN1.a4_go_again_guard);
        assert!(!Upgrades::GEN2.a4_go_again_guard);
        assert!(!Upgrades::GEN0.j7_big4_guard);
        assert!(!Upgrades::GEN1.j7_big4_guard);
        assert!(!Upgrades::GEN2.j7_big4_guard);

        // Policy weight override matches default bit-for-bit when set to 0.07 in No Mercy,
        // and preserves the x1.5 behind multiplier when overridden.
        let s_ahead = GameState::new(Ruleset::NoMercy, 2, 11);
        let s_behind = Board::new(Ruleset::NoMercy, 2)
            .props(1, Brown, 2)
            .props(1, Utility, 2)
            .hand(0, &[CardKind::Money(1), CardKind::Money(2), CardKind::GoAgain])
            .hidden(1, 3)
            .done();
        assert!(!Phase::of(&s_ahead, 0).behind);
        assert!(Phase::of(&s_behind, 0).behind);

        let base = fish(Ruleset::NoMercy, 2);
        let same_pw = fish(Ruleset::NoMercy, 2).with_policy_weight_override(Some(0.07));
        let high_pw = fish(Ruleset::NoMercy, 2).with_policy_weight_override(Some(0.28));
        assert!((high_pw.policy_weight_for(&s_ahead, 0) - 0.28).abs() < 1e-12);
        assert!((high_pw.policy_weight_for(&s_behind, 0) - 0.42).abs() < 1e-12);

        for s in [&s_ahead, &s_behind] {
            let legal = s.legal_actions();
            let a = base.rate(s, &legal, &[]);
            let b = same_pw.rate(s, &legal, &[]);
            assert_eq!(a.best, b.best);
            assert_eq!(a.win_prob.to_bits(), b.win_prob.to_bits());
            assert_eq!(bits(&a.scores), bits(&b.scores));
            assert_eq!(bits(&a.move_wp), bits(&b.move_wp));

            let c = high_pw.rate(s, &legal, &[]);
            let indices: Vec<_> = (0..legal.len()).filter(|&i| c.deep[i] && c.twin[i] == i).collect();
            let acts: Vec<_> = indices.iter().map(|&i| legal[i]).collect();
            let intact = high_pw.net.as_ref().unwrap().evaluate(s, 0, &acts);
            let wp = c.masked_wp(s, &indices, &intact);
            for (&i, v) in indices.iter().zip(wp) {
                assert!((c.move_wp[i] - v).abs() < 1e-9);
            }
        }

        // A4 guard triggers on No Mercy last play with fresh flips when quiet play leads,
        // never triggers when off or when plays_left != 1 or when winning immediately.
        let mut s_a4 = Board::new(Ruleset::NoMercy, 2)
            .props(0, Brown, 1)
            .hand(0, &[CardKind::Property(Brown), CardKind::GoAgain])
            .hidden(1, 4)
            .done();
        s_a4.plays_left = 1;
        let legal_a4 = s_a4.legal_actions();
        let ga_idx = legal_a4.iter().position(|a| matches!(a, Action::PlayGoAgain { .. })).unwrap();
        let mut net = SuphxNet::from_bytes(&synthetic_model(Ruleset::NoMercy, 2, Quant::F32, 3)).unwrap();
        net.scorer.1.weight.fill(0.0);
        net.scorer.1.bias.fill(0.0);
        let net = Arc::new(net);
        let off = DealFishBot::new("off", Some(net.clone()), ApexBot::new("apex", 0));
        let on = DealFishBot::new("on", Some(net.clone()), ApexBot::new("apex", 0)).with_a4_go_again_guard(true);

        let r_off = off.rate(&s_a4, &legal_a4, &[]);
        let r_on = on.rate(&s_a4, &legal_a4, &[]);
        assert!(is_a4_quiet_play(&s_a4, legal_a4[r_off.best]) || r_off.best == ga_idx);
        assert_eq!(legal_a4[r_on.best], legal_a4[ga_idx]);
        assert!(r_on.deep[r_on.best] && r_on.move_wp[r_on.best] == r_on.win_prob);
        assert!(r_on.move_wp.iter().all(|p| *p > 0.0 && *p <= r_on.win_prob));

        // Information-set safety of A4 guard.
        let other_a4 = s_a4.determinize(0, &mut Rng::from_seed(77));
        let r_other = on.rate(&other_a4, &legal_a4, &[]);
        assert_eq!((r_on.best, r_on.win_prob.to_bits()), (r_other.best, r_other.win_prob.to_bits()));
        assert_eq!(bits(&r_on.scores), bits(&r_other.scores));

        // Does NOT trigger when plays_left == 2 or flips_left < MAX_FLIPS_PER_TURN.
        let mut s_two = s_a4.clone();
        s_two.plays_left = 2;
        assert_eq!(on.rate(&s_two, &s_two.legal_actions(), &[]).best, off.rate(&s_two, &s_two.legal_actions(), &[]).best);
        let mut s_flipped = s_a4.clone();
        s_flipped.flips_left = MAX_FLIPS_PER_TURN - 1;
        assert_eq!(on.rate(&s_flipped, &legal_a4, &[]).best, r_off.best);

        // Does NOT override an immediate winning quiet play.
        let mut s_win = Board::new(Ruleset::NoMercy, 2)
            .props(0, Brown, 2)
            .props(0, Utility, 2)
            .props(0, DarkBlue, 1)
            .hand(0, &[CardKind::Property(DarkBlue), CardKind::GoAgain])
            .hidden(1, 3)
            .done();
        s_win.plays_left = 1;
        let win_legal = s_win.legal_actions();
        let r_win = on.rate(&s_win, &win_legal, &[]);
        assert_eq!(win_legal[r_win.best], Action::PlayProperty { hand_idx: 0, color: DarkBlue });

        // Quiet-play classifier matches alpha_forks.py on attack/non-quiet vs quiet actions.
        let s_mix = Board::new(Ruleset::NoMercy, 2)
            .props(1, Brown, 2)
            .hand(0, &[CardKind::Money(1), CardKind::DealBreaker, CardKind::GoAgain, CardKind::ToughLuck])
            .hidden(1, 3)
            .done();
        assert!(is_a4_quiet_play(&s_mix, Action::BankCard { hand_idx: 0 }));
        assert!(is_a4_quiet_play(&s_mix, Action::EndTurn));
        assert!(!is_a4_quiet_play(&s_mix, Action::BankCard { hand_idx: 1 }));
        assert!(!is_a4_quiet_play(&s_mix, Action::PlayDealBreaker { hand_idx: 1, target: 1, color: Brown }));
        assert!(!is_a4_quiet_play(&s_mix, Action::PlayGoAgain { hand_idx: 2 }));
        assert!(!is_a4_quiet_play(&s_mix, Action::BankCard { hand_idx: 2 }));
        assert!(!is_a4_quiet_play(&s_mix, Action::BankCard { hand_idx: 3 }));
    }

    #[test]
    fn j7_big4_guard_triggers_only_on_exact_locked_condition() {
        use crate::cards::Color::*;
        let bits = |xs: &[f64]| xs.iter().map(|x| x.to_bits()).collect::<Vec<_>>();

        let make_state = |ruleset: Ruleset, sets: usize, jsn_count: u8, defender: usize, effect: PendingEffect| {
            let mut b = Board::new(ruleset, 2)
                .hand(0, &[CardKind::JustSayNo, CardKind::Money(2)])
                .hidden(1, 4);
            if sets >= 1 {
                b = b.props(0, Brown, 2);
            }
            if sets >= 2 {
                b = b.props(0, Utility, 2);
            }
            let mut s = b.done();
            s.active_player = if defender == 0 { 1 } else { 0 };
            s.decision = PendingDecision::RespondJsn {
                attacker: 1 - defender,
                defender,
                whose_turn: 0,
                jsn_count,
                passed: 0,
                effect,
            };
            s
        };

        // Construct a network that strongly favors AcceptEffect on a given JSN decision.
        let accept_biased_bots = |s: &GameState| -> (DealFishBot, DealFishBot) {
            let legal = s.legal_actions();
            let acc_idx = legal.iter().position(|a| matches!(a, Action::AcceptEffect)).unwrap();
            let jsn_idx = legal.iter().position(|a| matches!(a, Action::PlayJsn { .. })).unwrap();
            let mut net = SuphxNet::from_bytes(&synthetic_model(s.ruleset, 2, Quant::F32, 13)).unwrap();
            let logits = net.evaluate(s, 0, &legal).action_logits;
            if logits[acc_idx] <= logits[jsn_idx] {
                for w in &mut net.scorer.1.weight {
                    *w = -*w;
                }
            }
            for w in net.scorer.1.weight.iter_mut().chain(&mut net.scorer.1.bias) {
                *w *= 20.0;
            }
            let net = Arc::new(net);
            let off = DealFishBot::new("off", Some(net.clone()), ApexBot::new("apex", 0))
                .with_policy_weight_override(Some(5.0))
                .with_j7_big4_guard(false);
            let on = DealFishBot::new("on", Some(net), ApexBot::new("apex", 0))
                .with_policy_weight_override(Some(5.0))
                .with_j7_big4_guard(true);
            (off, on)
        };

        // Exact 4 locked threats MUST be blocked when guard is enabled at 2 sets, jsn_count=0, NoMercy.
        let locked_big4 = [
            PendingEffect::DealBreaker { color: Brown },
            PendingEffect::SuperSlyDeal { color: Utility },
            PendingEffect::Repossession,
            PendingEffect::ToughLuck { category: CardCategory::Action },
        ];
        for effect in locked_big4 {
            let s = make_state(Ruleset::NoMercy, 2, 0, 0, effect.clone());
            assert_eq!(s.players[0].complete_sets_count(&s.catalog), 2);
            let legal = s.legal_actions();
            let (off, on) = accept_biased_bots(&s);
            let r_off = off.rate(&s, &legal, &[]);
            assert!(matches!(legal[r_off.best], Action::AcceptEffect), "precondition failed for {effect:?}");
            let r_on = on.rate(&s, &legal, &[]);
            assert!(matches!(legal[r_on.best], Action::PlayJsn { .. }), "guard did not block {effect:?}");
            assert!(r_on.deep[r_on.best] && r_on.move_wp[r_on.best] == r_on.win_prob);
            assert!(r_on.move_wp.iter().all(|p| *p > 0.0 && *p <= r_on.win_prob));

            // Information-set safety.
            let other = s.determinize(0, &mut Rng::from_seed(55));
            let r_other = on.rate(&other, &legal, &[]);
            assert_eq!((r_on.best, r_on.win_prob.to_bits()), (r_other.best, r_other.win_prob.to_bits()));
            assert_eq!(bits(&r_on.scores), bits(&r_other.scores));
        }

        // Untouched effects at 2 sets, jsn_count=0, NoMercy MUST remain bit-identical to guard-off.
        let untouched = [
            PendingEffect::MarketCrash,
            PendingEffect::Heist,
            PendingEffect::TaxCollector,
            PendingEffect::UnfairTrade,
            PendingEffect::ForcedDebt,
            PendingEffect::ChargeRent { amount: 8 },
            PendingEffect::Yoink { amount: 4 },
            PendingEffect::ToughLuck { category: CardCategory::Money },
            PendingEffect::ToughLuck { category: CardCategory::Property },
        ];
        for effect in untouched {
            let s = make_state(Ruleset::NoMercy, 2, 0, 0, effect.clone());
            let legal = s.legal_actions();
            let (off, on) = accept_biased_bots(&s);
            let r_off = off.rate(&s, &legal, &[]);
            let r_on = on.rate(&s, &legal, &[]);
            assert_eq!(r_off.best, r_on.best, "unexpected trigger on {effect:?}");
            assert_eq!(r_off.win_prob.to_bits(), r_on.win_prob.to_bits(), "{effect:?}");
            assert_eq!(bits(&r_off.scores), bits(&r_on.scores), "{effect:?}");
            assert_eq!(bits(&r_off.move_wp), bits(&r_on.move_wp), "{effect:?}");
        }

        // Must NEVER trigger on jsn_count > 0, defender != seat, < 2 complete sets, or Classic ruleset.
        let excluded_states = [
            ("jsn_count=1", make_state(Ruleset::NoMercy, 2, 1, 0, PendingEffect::DealBreaker { color: Brown })),
            ("jsn_count=2", make_state(Ruleset::NoMercy, 2, 2, 0, PendingEffect::DealBreaker { color: Brown })),
            ("attacker_counter", make_state(Ruleset::NoMercy, 2, 1, 1, PendingEffect::DealBreaker { color: Brown })),
            ("sets=1", make_state(Ruleset::NoMercy, 1, 0, 0, PendingEffect::DealBreaker { color: Brown })),
            ("sets=0", make_state(Ruleset::NoMercy, 0, 0, 0, PendingEffect::Repossession)),
            ("classic_2p", make_state(Ruleset::Classic, 2, 0, 0, PendingEffect::DealBreaker { color: Brown })),
        ];
        for (label, s) in excluded_states {
            let legal = s.legal_actions();
            let (off, on) = accept_biased_bots(&s);
            let r_off = off.rate(&s, &legal, &[]);
            let r_on = on.rate(&s, &legal, &[]);
            assert_eq!(r_off.best, r_on.best, "unexpected trigger on {label}");
            assert_eq!(r_off.win_prob.to_bits(), r_on.win_prob.to_bits(), "{label}");
            assert_eq!(bits(&r_off.scores), bits(&r_on.scores), "{label}");
            assert_eq!(bits(&r_off.move_wp), bits(&r_on.move_wp), "{label}");
        }
    }

    #[test]
    fn release_upgrades_activate_only_for_nomercy_2p_v3_and_other_modes_are_bit_identical() {
        let bits = |xs: &[f64]| xs.iter().map(|x| x.to_bits()).collect::<Vec<_>>();

        // None -> GEN2.
        assert_eq!(Upgrades::for_net(None), Upgrades::GEN2);
        assert_eq!(DealFishBot::new("none", None, ApexBot::new("apex", 0)).up, Upgrades::GEN2);

        // Classic 2P/3P/4P (v1/v2/v3), No Mercy 3P/4P (v1/v2/v3), and No Mercy 2P (v1/v2) -> 100% GEN2 bit-identical.
        let non_nm2_v3_tables = [
            (Ruleset::Classic, 2, 1u8),
            (Ruleset::Classic, 2, 2u8),
            (Ruleset::Classic, 2, 3u8),
            (Ruleset::Classic, 3, 1u8),
            (Ruleset::Classic, 3, 3u8),
            (Ruleset::Classic, 4, 1u8),
            (Ruleset::Classic, 4, 3u8),
            (Ruleset::NoMercy, 3, 1u8),
            (Ruleset::NoMercy, 3, 3u8),
            (Ruleset::NoMercy, 4, 1u8),
            (Ruleset::NoMercy, 4, 3u8),
            (Ruleset::NoMercy, 2, 1u8),
            (Ruleset::NoMercy, 2, 2u8),
        ];
        for (ruleset, players, ver) in non_nm2_v3_tables {
            let bytes = match ver {
                1 => synthetic_model(ruleset, players, Quant::F32, 7),
                2 => synthetic_v2(ruleset, players, Quant::F32, 7, 0.2),
                3 => synthetic_v3(ruleset, players, Quant::F32, 7),
                _ => unreachable!(),
            };
            let net = Arc::new(SuphxNet::from_bytes(&bytes).unwrap());
            assert_eq!(net.version, ver);
            assert_eq!(Upgrades::for_net(Some(&net)), Upgrades::GEN2, "{ruleset:?} {players}p v{ver}");

            let bot = DealFishBot::new("auto", Some(net.clone()), ApexBot::new("apex", 0));
            assert_eq!(bot.up, Upgrades::GEN2, "{ruleset:?} {players}p v{ver}");
            let mut explicit_gen2 = DealFishBot::new("gen2", Some(net), ApexBot::new("apex", 0));
            explicit_gen2.up = Upgrades::GEN2;

            let s = GameState::new(ruleset, players, 19);
            let legal = s.legal_actions();
            let a = bot.rate(&s, &legal, &[]);
            let b = explicit_gen2.rate(&s, &legal, &[]);
            assert_eq!(a.best, b.best);
            assert_eq!(a.win_prob.to_bits(), b.win_prob.to_bits());
            assert_eq!(bits(&a.scores), bits(&b.scores));
            assert_eq!(bits(&a.move_wp), bits(&b.move_wp));
        }

        // No Mercy 2P v3 -> Upgrades::NM2_V3 when ENABLE_NM2_V3_UPGRADES is true.
        let nm2_v3 = Arc::new(SuphxNet::from_bytes(&synthetic_v3(Ruleset::NoMercy, 2, Quant::F32, 7)).unwrap());
        assert_eq!(nm2_v3.version, 3);
        let expected = if ENABLE_NM2_V3_UPGRADES { Upgrades::NM2_V3 } else { Upgrades::GEN2 };
        assert_eq!(Upgrades::for_net(Some(&nm2_v3)), expected);
        assert_eq!(Upgrades::NM2_V3.policy_weight_override, Some(0.28));
        assert!(Upgrades::NM2_V3.a4_go_again_guard);
        assert!(Upgrades::NM2_V3.j7_big4_guard);
        let auto_bot = DealFishBot::new("auto", Some(nm2_v3.clone()), ApexBot::new("apex", 0));
        assert_eq!(auto_bot.up, expected);
    }
}
