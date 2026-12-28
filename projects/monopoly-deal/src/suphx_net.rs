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

use crate::apex::{attack_targets, one_card_short, twin_key, ApexBot, MoveRatings, Phase, WORLDS};
use crate::bots::Bot;
use crate::cards::Ruleset;
use crate::coach::opponent_radar;
use crate::features::{encode_action, encode_obs, ACT_DIM, OBS_DIM};
use crate::rng::Rng;
use crate::state::{Action, GameState, PendingDecision, MAX_FLIPS_PER_TURN, MAX_PLAYERS};
use crate::suphx::{BELIEF_DIM, BELIEF_PER_OPP};
use std::sync::Arc;

#[cfg(not(target_arch = "wasm32"))]
pub mod experiments;
#[cfg(not(target_arch = "wasm32"))]
mod head_to_head;
#[cfg(not(target_arch = "wasm32"))]
mod mine;
mod probes;
pub(crate) use probes::{Concept, Probe};

const MAGIC: &[u8; 5] = b"MDSW1";
const VERSION: u8 = 1;
/// PyTorch's default `LayerNorm` epsilon.
const NORM_EPS: f32 = 1e-5;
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
            steps
                .chunks_exact(input)
                .zip(&scale)
                .flat_map(|(row, &s)| row.iter().map(move |&q| s * (q as i8) as f32))
                .collect()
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

/// Explicit lanes, because strict float order blocks auto-vectorization.
#[inline]
fn dot(a: &[f32], b: &[f32]) -> f32 {
    let mut lanes = [0.0f32; 8];
    let (ac, bc) = (a.chunks_exact(8), b.chunks_exact(8));
    let tail: f32 = ac.remainder().iter().zip(bc.remainder()).map(|(x, y)| x * y).sum();
    for (x, y) in ac.zip(bc) {
        for i in 0..8 {
            lanes[i] += x[i] * y[i];
        }
    }
    lanes.iter().sum::<f32>() + tail
}

/// The same number from eight positions. Reading each weight once for all of them is about twice as fast.
type Wide = [f32; 8];

fn dot_wide<const ROWS: usize>(rows: [&[f32]; ROWS], x: &[Wide]) -> [Wide; ROWS] {
    let mut out = [[0.0; 8]; ROWS];
    for (k, x) in x.iter().enumerate() {
        for (sum, row) in out.iter_mut().zip(&rows) {
            let w = row[k];
            sum.iter_mut().zip(x).for_each(|(s, x)| *s += w * x);
        }
    }
    out
}

struct Linear {
    input: usize,
    weight: Vec<f32>,
    bias: Vec<f32>,
}

impl Linear {
    fn run(&self, x: &[f32]) -> Vec<f32> {
        self.weight.chunks_exact(self.input).zip(&self.bias).map(|(row, b)| dot(row, x) + b).collect()
    }

    fn run_wide(&self, x: &[Wide]) -> Vec<Wide> {
        let mut out = Vec::with_capacity(self.bias.len());
        let blocks = self.weight.chunks_exact(4 * self.input);
        let rest = blocks.remainder().chunks_exact(self.input);
        for block in blocks {
            out.extend(dot_wide::<4>(std::array::from_fn(|r| &block[r * self.input..][..self.input]), x));
        }
        out.extend(rest.flat_map(|row| dot_wide([row], x)));
        for (sums, b) in out.iter_mut().zip(&self.bias) {
            sums.iter_mut().for_each(|s| *s += b);
        }
        out
    }
}

struct Norm {
    gain: Vec<f32>,
    bias: Vec<f32>,
}

impl Norm {
    fn run(&self, x: &mut [f32]) {
        let n = x.len() as f32;
        let mean = x.iter().sum::<f32>() / n;
        let variance = x.iter().map(|v| (v - mean) * (v - mean)).sum::<f32>() / n;
        let scale = 1.0 / (variance + NORM_EPS).sqrt();
        for ((v, g), b) in x.iter_mut().zip(&self.gain).zip(&self.bias) {
            *v = (*v - mean) * scale * g + b;
        }
    }

    fn run_wide(&self, x: &mut [Wide]) {
        let n = x.len() as f32;
        let (mut mean, mut scale) = ([0.0f32; 8], [0.0f32; 8]);
        x.iter().for_each(|row| mean.iter_mut().zip(row).for_each(|(m, v)| *m += v));
        mean.iter_mut().for_each(|m| *m /= n);
        x.iter().for_each(|row| (0..8).for_each(|i| scale[i] += (row[i] - mean[i]) * (row[i] - mean[i])));
        scale.iter_mut().for_each(|s| *s = 1.0 / (*s / n + NORM_EPS).sqrt());
        for ((row, g), b) in x.iter_mut().zip(&self.gain).zip(&self.bias) {
            (0..8).for_each(|i| row[i] = (row[i] - mean[i]) * scale[i] * g + b);
        }
    }
}

fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

fn silu(x: &mut [f32]) {
    x.iter_mut().for_each(|v| *v *= sigmoid(*v));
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

    fn run_wide(&self, x: &[Wide]) -> Vec<Wide> {
        let mut mid = self.0.run_wide(x);
        silu(mid.as_flattened_mut());
        self.1.run_wide(&mid)
    }
}

pub struct SuphxNet {
    pub ruleset: Ruleset,
    pub num_players: usize,
    pub quant: Quant,
    pub hidden: usize,
    pub blocks: usize,
    pub act_hidden: usize,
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
        if &head[..5] != MAGIC {
            return Err("not an MDSW1 file".into());
        }
        if head[5] != VERSION {
            return Err(format!("MDSW1 version {} is not supported", head[5]));
        }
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
        if (obs, act, belief) != (OBS_DIM, ACT_DIM, BELIEF_DIM) {
            return Err(format!("network reads {obs}/{act}/{belief} features, the encoders write {OBS_DIM}/{ACT_DIM}/{BELIEF_DIM}"));
        }
        if !(2..=MAX_WIDTH).contains(&h) || !(2..=MAX_WIDTH).contains(&d) || blocks > MAX_BLOCKS {
            return Err(format!("bad network shape: hidden {h}, blocks {blocks}, act_hidden {d}"));
        }

        r.quant = quant;
        let net = Self {
            ruleset,
            num_players,
            quant,
            hidden: h,
            blocks,
            act_hidden: d,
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
        let (obs, rows) = inputs(state, seat, legal);
        self.heads(self.trunk(&obs), &rows, None)
    }

    /// `seat`'s win odds in each state.
    pub(crate) fn win_probs(&self, states: &[GameState], seat: usize) -> Vec<f64> {
        let mut out = Vec::with_capacity(states.len());
        for group in states.chunks(8) {
            let mut x = [[0.0; 8]; OBS_DIM];
            for (i, state) in group.iter().enumerate() {
                let mut obs = [0.0; OBS_DIM];
                encode_obs(state, seat, &mut obs);
                x.iter_mut().zip(obs).for_each(|(row, v)| row[i] = v);
            }
            let logits = self.win_head.run_wide(&self.trunk_wide(&x));
            out.extend((0..group.len()).map(|i| {
                softmax(&logits.iter().map(|row| row[i]).collect::<Vec<_>>())[0] as f64
            }));
        }
        out
    }

    fn trunk_wide(&self, obs: &[Wide]) -> Vec<Wide> {
        let mut x = self.input.run_wide(obs);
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

    fn trunk(&self, obs: &[f32; OBS_DIM]) -> Vec<f32> {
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

    fn heads(&self, mut x: Vec<f32>, acts: &[[f32; ACT_DIM]], mask: Option<Concept>) -> SuphxEval {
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
        let action_logits: Vec<f32> = acts
            .iter()
            .map(|act| {
                let key = self.act_proj.run(act);
                let mut joint = Vec::with_capacity(3 * query.len());
                joint.extend_from_slice(&query);
                joint.extend_from_slice(&key);
                joint.extend(query.iter().zip(&key).map(|(q, k)| q * k));
                self.scorer_norm.run(&mut joint);
                silu(&mut joint);
                self.scorer.run(&joint)[0]
            })
            .collect();
        SuphxEval {
            win_prob: seat_win_probs[0],
            seat_win_probs,
            belief_probs,
            action_probs: softmax(&action_logits),
            action_logits,
        }
    }
}

fn inputs(state: &GameState, seat: usize, legal: &[Action]) -> ([f32; OBS_DIM], Vec<[f32; ACT_DIM]>) {
    let mut obs = [0.0; OBS_DIM];
    encode_obs(state, seat, &mut obs);
    let rows = legal.iter().map(|&a| {
        let mut row = [0.0; ACT_DIM];
        encode_action(state, seat, a, &mut row);
        row
    }).collect();
    (obs, rows)
}

// ---------------------------------------------------------------------------
// DealFish: network and planner together
// ---------------------------------------------------------------------------

/// A line this likely to win now is played without asking the network.
const SURE_LETHAL: f64 = 0.70;
const CANDIDATES: usize = 4;
/// Moves whose score trails the leader's by more than this are not searched.
const WINDOW: f64 = 0.6;
/// A rival must beat the leader by this much, plus one standard error, plus a share of its score gap.
const MARGIN: f64 = 0.01;
const GAP_SHARE: f64 = 0.05;
/// A flip must add this much before a wild moves, and never more than `FLIP_LIMIT` times between plays.
const FLIP_GAIN: f64 = 0.02;
const FLIP_LIMIT: u8 = 4;
/// Share of the network's win odds in the blend with the planner's.
const NET_WIN_SHARE: f64 = 0.65;

/// What the reply search adds to the first champion. Each part can be measured on its own.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Upgrades {
    /// Players in a playout look for a win of their own at the start of a turn.
    pub lethal: bool,
    /// Two sets against two sets are played out for a second round.
    pub endgame: bool,
    /// Every close choice is played out for a second round.
    pub horizon: bool,
    /// Strong moves the planner ranked low join the search, which then halves the field.
    pub rescue: bool,
    /// Sampled hands match the network's read of who holds blockers and thefts.
    pub belief: bool,
    /// Payments are searched too.
    pub payments: bool,
}

impl Upgrades {
    pub(crate) const GEN0: Self = Self { lethal: false, endgame: false, horizon: false, rescue: false, belief: false, payments: false };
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
    calibration: (f64, f64),
    pub(crate) planner_wp: Vec<f64>,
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
        let new = pooled_policy(&self.twin, &softmax(&logits));
        let weight = DealFishBot::policy_weight(state, state.decision_player());
        let old_terms = policy_terms(self.neural_prob.as_ref().unwrap(), weight);
        let scores: Vec<_> = self.scores.iter().zip(old_terms).zip(policy_terms(&new, weight))
            .map(|((&score, old), new)| score + (new - old)).collect();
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
    pub(crate) up: Upgrades,
}

impl DealFishBot {
    pub fn new(label: impl Into<String>, net: Option<Arc<SuphxNet>>, apex: ApexBot) -> Self {
        Self { label: label.into(), net, apex, up: Upgrades::GEN0 }
    }

    /// Win-odds logit a move gains per nat of policy log-probability. The network beat ApexBot in No
    /// Mercy and from behind, and lost to it in the Classic race.
    fn policy_weight(state: &GameState, seat: usize) -> f64 {
        let base = if state.ruleset == Ruleset::NoMercy { 0.07 } else { 0.04 };
        base * if Phase::of(state, seat).behind { 1.5 } else { 1.0 }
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
            let delta = logit(net.win_probs(std::slice::from_ref(&next), me)[0]) - logit(eval.win_prob as f64);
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
            order.sort_by(|&a, &b| e.action_probs[b].total_cmp(&e.action_probs[a]));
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
            let odds: Vec<f64> = net.win_probs(&layouts, state.decision_player()).into_iter().map(logit).collect();
            for (lift, after) in lifts.iter_mut().zip(&odds[1..]) {
                *lift = (1.0 - NET_WIN_SHARE) * *lift + NET_WIN_SHARE * (after - odds[0]);
            }
        }
        let tired = MAX_FLIPS_PER_TURN - state.flips_left >= FLIP_LIMIT;
        for (&i, lift) in flips.iter().zip(lifts) {
            score[i] = score[top] + if tired || lift < FLIP_GAIN { lift.min(-0.02) } else { lift };
        }
    }

    /// The strongest neural favorite, attack on a rival's sets, refill and build that `picks` leaves out.
    fn rescue(&self, state: &GameState, legal: &[Action], twin: &[usize], neural: &[f64], score: &[f64], picks: &mut Vec<usize>) {
        const LIMIT: usize = 6;
        const REACH: f64 = 2.0;
        let floor = score[picks[0]] - REACH;
        let me = state.decision_player();
        let rich: Vec<bool> = state.players.iter().map(|ps| ps.complete_sets_count(&state.catalog) > 0).collect();
        let breaks = |a: Action| {
            let steals = matches!(
                a,
                Action::PlayDealBreaker { .. }
                    | Action::PlaySuperSlyDeal { .. }
                    | Action::PlayMarketCrash { .. }
                    | Action::PlayRepossession { .. }
            );
            steals && attack_targets(state, a).iter().zip(&rich).enumerate().any(|(o, (hit, rich))| o != me && *hit && *rich)
        };
        let refills = |a: Action| {
            matches!(a, Action::PlayPassGo { .. } | Action::PlayGoAgain { .. }) || crate::coach::empties_hand(state, a)
        };
        let builds = |a: Action| {
            matches!(
                a,
                Action::PlayProperty { .. } | Action::PlayHouse { .. } | Action::PlayHotel { .. } | Action::PlayShack { .. }
            )
        };
        let best = |picks: &[usize], value: &[f64], wanted: &dyn Fn(usize) -> bool| {
            (0..legal.len())
                .filter(|&i| twin[i] == i && !is_flip(legal[i]) && !picks.contains(&i) && wanted(i))
                .max_by(|&a, &b| value[a].total_cmp(&value[b]))
        };
        picks.extend(best(picks, neural, &|i| neural[i] >= 0.1));
        for wanted in [&breaks as &dyn Fn(Action) -> bool, &refills, &builds] {
            if picks.len() < LIMIT {
                picks.extend(best(picks, score, &|i| score[i] > floor && wanted(legal[i])));
            }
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
        apex: &mut MoveRatings,
        best: usize,
        score: &mut [f64],
        neural: Option<(&SuphxEval, &[f64])>,
        question_flips: bool,
    ) -> usize {
        let flip = is_flip(legal[best]);
        if (flip && !question_flips) || (!self.up.payments && matches!(state.decision, PendingDecision::PayDebt { .. })) {
            return best;
        }
        let close = |&i: &usize| {
            i != best && apex.deep[i] && apex.twin[i] == i && !is_flip(legal[i]) && score[i] > score[best] - WINDOW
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
        if let Some((_, policy)) = neural.filter(|_| self.up.rescue) {
            self.rescue(state, legal, &apex.twin, policy, score, &mut picks);
            picks.iter().for_each(|&i| apex.deep[i] = true);
        }
        if picks.len() < 2 {
            return best;
        }
        let net = self.net.as_deref().filter(|_| neural.is_some());
        let games = self.apex.playouts(state, legal, &picks, self.up, neural.map(|(e, _)| &e.belief_probs));
        let all: Vec<usize> = (0..picks.len()).collect();
        let mut values = games.values(net, &all, 0..if self.up.rescue { WORLDS / 2 } else { WORLDS }, 1);

        let base = score[best];
        let gap = |k: usize| base - score[picks[k]];
        let lead = |(gain, error): (f64, f64), k: usize| gain - MARGIN - GAP_SHARE * gap(k) - error;
        let mut gains: Vec<(f64, f64)> = values.iter().map(|v| paired(v, &values[0])).collect();
        let mut finalists = 1..picks.len();
        let tight = self.up.horizon || (self.up.endgame && Self::tight_race(state, state.decision_player()));
        if self.up.rescue || tight {
            let k = finalists.clone().max_by(|&a, &b| lead(gains[a], a).total_cmp(&lead(gains[b], b))).unwrap();
            finalists = k..k + 1;
            let pair = if tight {
                games.values(net, &[0, k], 0..WORLDS, 2)
            } else {
                let more = games.values(net, &[0, k], WORLDS / 2..WORLDS, 1);
                [0, k].iter().zip(more).map(|(&j, more)| {
                    values[j].extend(more);
                    values[j].clone()
                }).collect()
            };
            gains[k] = paired(&pair[1], &pair[0]);
        }
        let mut winner = (best, 0.0);
        for k in finalists {
            let sure = lead(gains[k], k);
            if sure > winner.1 {
                winner = (picks[k], sure);
            }
        }
        let winner = winner.0;
        let p = from_logit(base).clamp(0.05, 0.95);
        let shifted: Vec<f64> = (1..picks.len()).map(|k| base + 0.5 * (gains[k].0 / (p * (1.0 - p)) - gap(k))).collect();
        picks[1..].iter().zip(shifted).for_each(|(&i, s)| score[i] = s);
        let rest = picks.iter().filter(|&&i| i != winner).map(|&i| score[i]).fold(f64::NEG_INFINITY, f64::max);
        score[winner] = score[winner].max(rest + 0.01);
        winner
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
        if let Some(policy) = &neural_prob {
            let terms = policy_terms(policy, Self::policy_weight(state, seat));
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
            && !lethal.is_some_and(|(_, p)| p >= SURE_LETHAL)) {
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
        let settled_play = roams && !is_flip(legal[best]);
        if matches!(mode, Mode::Search | Mode::Roam) && !settled_play && !lethal.is_some_and(|(_, p)| p >= SURE_LETHAL) && apex.utility[best].abs() < 0.9999 {
            best = self.search(state, legal, &mut apex, best, &mut score, eval.as_ref().zip(neural_prob.as_deref()), mode == Mode::Search);
        }
        if let Some((i, p)) = lethal.filter(|&(_, p)| p >= SURE_LETHAL) {
            score[i] = score[i].max(score[best] + 0.01).max(logit(p));
            best = i;
        }
        // Only a finished game is certain, and then the planner knows better than the network.
        let settled = apex.utility.get(best).is_some_and(|u| u.abs() >= 0.9999)
            || lethal.is_some_and(|(_, p)| p >= SURE_LETHAL);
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
            calibration: (slope, bias),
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

/// Slope and offset for the odds shown, fitted on development seeds from 620000 against Apex. They never change the move.
fn calibration(ruleset: Ruleset, players: usize, mode: Mode) -> (f64, f64) {
    match (ruleset, players, mode) {
        (Ruleset::Classic, 2, Mode::Previous) => (0.75, 0.0),
        (Ruleset::Classic, 4, Mode::Previous) => (0.75, 0.75),
        (Ruleset::NoMercy, 4, Mode::Previous) => (0.5, 0.0),
        (Ruleset::Classic, 2, _) => (1.0, 0.25),
        (Ruleset::Classic, 4, _) => (1.0, 1.0),
        (Ruleset::NoMercy, 2 | 4, _) => (1.0, 0.5),
        (_, 3, _) => (1.25, 0.75),
        _ => (1.0, 0.0),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::cards::CardKind;

    fn f32_to_f16(x: f32) -> u16 {
        let bits = x.to_bits();
        let sign = (bits >> 16 & 0x8000) as u16;
        let exponent = (bits >> 23 & 0xFF) as i32 - 112;
        if exponent <= 0 {
            return sign | (x.abs() * 16_777_216.0).round() as u16;
        }
        sign | (((exponent as u32) << 10) + ((bits & 0x7F_FFFF) >> 13) + (bits >> 12 & 1)) as u16
    }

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
        let (h, blocks, d) = (24, 2, 16);
        let mut w = Writer { out: MAGIC.to_vec(), quant, rng: Rng::from_seed(seed) };
        w.out.extend([VERSION, ruleset as u8, players as u8, quant as u8, 0, 0, 0]);
        for size in [OBS_DIM, ACT_DIM, BELIEF_DIM, h, blocks, d] {
            w.out.extend((size as u32).to_le_bytes());
        }
        w.linear(OBS_DIM, h);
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

    fn fish(ruleset: Ruleset, players: usize) -> DealFishBot {
        let net = SuphxNet::from_bytes(&synthetic_model(ruleset, players, Quant::F32, 3)).unwrap();
        DealFishBot::new("fish", Some(Arc::new(net)), ApexBot::new("apex", 0))
    }

    const EVERY_UPGRADE: Upgrades = Upgrades { lethal: true, endgame: true, horizon: true, rescue: true, belief: true, payments: true };

    #[test]
    fn hidden_cards_never_change_the_network_or_the_hybrid() {
        let tables = [(Ruleset::Classic, 3), (Ruleset::NoMercy, 2), (Ruleset::NoMercy, 4)];
        let engines = [DealFishBot::new("", None, ApexBot::new("", 0)).up, EVERY_UPGRADE];
        for ((ruleset, players), up) in tables.into_iter().flat_map(|t| engines.map(|up| (t, up))) {
            let mut bot = fish(ruleset, players);
            bot.up = up;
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
        let bot = fish(Ruleset::Classic, 2);
        let mut changed = false;
        for seed in 1..=10 {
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
            assert_eq!(new.best, old.best);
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
    fn rescued_moves_join_behind_the_leader_and_never_flip_wilds() {
        let mut rescued = 0;
        for (ruleset, players) in [(Ruleset::Classic, 2), (Ruleset::NoMercy, 4)] {
            let bot = fish(ruleset, players);
            walk(ruleset, players, 120, |s, legal, _| {
                let r = bot.rate(s, legal, &[]);
                let mut picks = vec![r.best];
                bot.rescue(s, legal, &r.twin, r.neural_prob.as_ref().unwrap(), &r.scores, &mut picks);
                assert!(picks[0] == r.best && picks.len() <= 5);
                rescued += picks.len() - 1;
                for (k, &i) in picks.iter().enumerate().skip(1) {
                    assert!(r.twin[i] == i && !is_flip(legal[i]) && !picks[..k].contains(&i));
                }
            });
        }
        assert!(rescued > 20);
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
}
