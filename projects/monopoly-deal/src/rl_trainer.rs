//! Pure-Rust training stack: sparse actor-critic PPO with a PFSP league, a gated linear policy
//! trained by antithetic OpenAI-ES, and `StrategyGenome` co-evolution against a hall of fame.
//!
//! Every trainer is deterministic for a given seed, independent of `num_threads`.

use crate::arena::play_game;
use crate::bots::{eval_state, Bot, GenomeBot, GreedyBot, MlpPolicyBot, StrategyGenome, TurnBeamBot};
use crate::cards::Ruleset;
use crate::features::{encode_action, encode_obs, ACT_DIM, OBS_DIM};
use crate::rng::Rng;
use crate::search_pro::GrandmasterBot;
use crate::state::{Action, GameState, PendingDecision};
use std::io;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;

const IN_DIM: usize = OBS_DIM + ACT_DIM;
const LETHAL_FEATURE: usize = 36;
pub(crate) const MAX_GAME_STEPS: u32 = 4000;
/// Gradients are summed over fixed-size shards so float rounding does not depend on thread count.
pub(crate) const GRAD_SHARD: usize = 64;
const VALIDATION_STREAM: u64 = 0x5641_4C49;
const HELDOUT_STREAM: u64 = 0x4845_4C44;

const _: () = assert!(OBS_DIM <= 256 && ACT_DIM <= 256, "sparse indices are u8");

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

pub(crate) fn mix_seed(seed: u64, stream: u64, index: u64) -> u64 {
    Rng::from_seed(
        seed ^ stream.wrapping_mul(0x9E37_79B9_7F4A_7C15)
            ^ index.wrapping_mul(0xD1B5_4A32_D192_ED03).rotate_left(23),
    )
    .next_u64()
}

/// Runs `f(0..n)` over a shared work queue and returns results in index order.
pub(crate) fn parallel_map<T: Send>(n: usize, threads: usize, f: impl Fn(usize) -> T + Sync) -> Vec<T> {
    let threads = threads.clamp(1, n.max(1));
    if threads == 1 {
        return (0..n).map(f).collect();
    }
    let next = AtomicUsize::new(0);
    let mut out: Vec<(usize, T)> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..threads)
            .map(|_| {
                s.spawn(|| {
                    let mut local = Vec::new();
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        if i >= n {
                            return local;
                        }
                        local.push((i, f(i)));
                    }
                })
            })
            .collect();
        handles.into_iter().flat_map(|h| h.join().unwrap()).collect()
    });
    out.sort_unstable_by_key(|&(i, _)| i);
    out.into_iter().map(|(_, t)| t).collect()
}

pub(crate) fn cosine(start: f64, end: f64, progress: f64) -> f64 {
    let p = progress.clamp(0.0, 1.0);
    end + 0.5 * (start - end) * (1.0 + (std::f64::consts::PI * p).cos())
}

#[inline]
pub(crate) fn axpy(out: &mut [f32], k: f32, x: &[f32]) {
    for (o, &v) in out.iter_mut().zip(x) {
        *o += k * v;
    }
}

/// `sum(w * max(z, 0))` with explicit lanes, because strict float order blocks auto-vectorization.
#[inline]
fn relu_dot(w: &[f32], z: &[f32]) -> f32 {
    let mut acc = [0.0f32; 8];
    let (wc, zc) = (w.chunks_exact(8), z.chunks_exact(8));
    let tail: f32 = wc
        .remainder()
        .iter()
        .zip(zc.remainder())
        .map(|(&a, &b)| a * b.max(0.0))
        .sum();
    for (a, b) in wc.zip(zc) {
        for i in 0..8 {
            acc[i] += a[i] * b[i].max(0.0);
        }
    }
    acc.iter().sum::<f32>() + tail
}

pub(crate) fn invalid(msg: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg.into())
}

/// Writes through a sibling temp file so an interrupted run never leaves a torn checkpoint.
fn atomic_write(path: &Path, write: impl FnOnce(&Path) -> io::Result<()>) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    write(&tmp)?;
    std::fs::rename(&tmp, path)
}

pub(crate) fn write_bytes(path: &Path, bytes: &[u8]) -> io::Result<()> {
    atomic_write(path, |tmp| std::fs::write(tmp, bytes))
}

pub(crate) fn json_num(x: f64) -> String {
    if x.is_finite() {
        format!("{x}")
    } else {
        "null".into()
    }
}

pub(crate) fn json_round(x: f64) -> String {
    json_num((x * 1e5).round() / 1e5)
}

pub(crate) fn json_str(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub(crate) fn json_scores(scores: &[(String, f64)]) -> String {
    let rows: Vec<String> = scores
        .iter()
        .map(|(n, s)| format!("{}: {}", json_str(n), json_round(*s)))
        .collect();
    format!("{{{}}}", rows.join(", "))
}

pub(crate) fn json_rows(rows: &[String]) -> String {
    if rows.is_empty() {
        return "[]".into();
    }
    format!("[\n    {}\n  ]", rows.join(",\n    "))
}

pub(crate) fn mean_score(scores: &[(String, f64)]) -> f64 {
    scores.iter().map(|(_, s)| s).sum::<f64>() / scores.len().max(1) as f64
}

struct ByteReader<'a> {
    bytes: &'a [u8],
}

impl<'a> ByteReader<'a> {
    fn take(&mut self, n: usize) -> io::Result<&'a [u8]> {
        if n > self.bytes.len() {
            return Err(invalid("truncated checkpoint"));
        }
        let (head, rest) = self.bytes.split_at(n);
        self.bytes = rest;
        Ok(head)
    }

    fn u64(&mut self) -> io::Result<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }

    fn len(&mut self) -> io::Result<usize> {
        Ok(self.u64()? as usize)
    }

    fn f64(&mut self) -> io::Result<f64> {
        Ok(f64::from_bits(self.u64()?))
    }

    fn f32s(&mut self) -> io::Result<Vec<f32>> {
        let n = self.len()?;
        let raw = self.take(n.checked_mul(4).ok_or_else(|| invalid("bad length"))?)?;
        Ok(raw
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes(c.try_into().unwrap()))
            .collect())
    }

    fn string(&mut self) -> io::Result<String> {
        let n = self.len()?;
        String::from_utf8(self.take(n)?.to_vec()).map_err(|_| invalid("bad utf-8"))
    }

    fn finish(self) -> io::Result<()> {
        if self.bytes.is_empty() {
            Ok(())
        } else {
            Err(invalid("trailing bytes in checkpoint"))
        }
    }
}

fn put_u64(out: &mut Vec<u8>, v: u64) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn put_f64(out: &mut Vec<u8>, v: f64) {
    put_u64(out, v.to_bits());
}

fn put_f32s(out: &mut Vec<u8>, v: &[f32]) {
    put_u64(out, v.len() as u64);
    for x in v {
        out.extend_from_slice(&x.to_le_bytes());
    }
}

fn put_string(out: &mut Vec<u8>, s: &str) {
    put_u64(out, s.len() as u64);
    out.extend_from_slice(s.as_bytes());
}

// ---------------------------------------------------------------------------
// AdamW
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct AdamW {
    m: Vec<f32>,
    v: Vec<f32>,
    t: u64,
    beta1: f32,
    beta2: f32,
    eps: f32,
    pub weight_decay: f32,
}

impl AdamW {
    pub fn new(dim: usize, weight_decay: f32) -> Self {
        Self {
            m: vec![0.0; dim],
            v: vec![0.0; dim],
            t: 0,
            beta1: 0.9,
            beta2: 0.999,
            eps: 1e-6,
            weight_decay,
        }
    }

    /// One descent step; decoupled weight decay applies only to the `decayed` ranges.
    pub fn step(&mut self, params: &mut [f32], grad: &[f32], lr: f32, decayed: &[Range<usize>]) {
        assert_eq!(params.len(), self.m.len());
        assert_eq!(grad.len(), self.m.len());
        self.t += 1;
        let shrink = 1.0 - lr * self.weight_decay;
        for r in decayed {
            params[r.clone()].iter_mut().for_each(|p| *p *= shrink);
        }
        let (b1, b2, eps) = (self.beta1, self.beta2, self.eps);
        let c1 = (1.0 - (b1 as f64).powf(self.t as f64)) as f32;
        let c2 = (1.0 - (b2 as f64).powf(self.t as f64)) as f32;
        for (((p, &g), m), v) in params.iter_mut().zip(grad).zip(&mut self.m).zip(&mut self.v) {
            *m = b1 * *m + (1.0 - b1) * g;
            *v = b2 * *v + (1.0 - b2) * g * g;
            *p -= lr * (*m / c1) / ((*v / c2).sqrt() + eps);
        }
    }
}

/// Scales `grad` to at most `max_norm` and returns the norm before clipping.
pub fn clip_grad_norm(grad: &mut [f32], max_norm: f64) -> f64 {
    let norm = grad.iter().map(|&g| (g as f64).powi(2)).sum::<f64>().sqrt();
    if norm > max_norm {
        let k = (max_norm / norm) as f32;
        grad.iter_mut().for_each(|g| *g *= k);
    }
    norm
}

// ---------------------------------------------------------------------------
// Sparse decision storage
// ---------------------------------------------------------------------------

/// CSR-style store of observation and action rows. Both are mostly zeros, so this cuts rollout
/// memory and the first-layer cost of the forward and backward passes.
#[derive(Clone, Debug)]
pub(crate) struct SparseStore {
    idx: Vec<u8>,
    val: Vec<f32>,
    ends: Vec<u32>,
}

impl Default for SparseStore {
    fn default() -> Self {
        Self {
            idx: Vec::new(),
            val: Vec::new(),
            ends: vec![0],
        }
    }
}

pub(crate) enum Encoded {
    Lethal(usize),
    /// Row index of the observation; action `i` is stored at row `obs_row + 1 + i`.
    Rows(usize),
}

impl SparseStore {
    pub(crate) fn rows(&self) -> usize {
        self.ends.len() - 1
    }

    pub(crate) fn push_dense(&mut self, dense: &[f32]) {
        for (i, &v) in dense.iter().enumerate() {
            if v != 0.0 {
                self.idx.push(i as u8);
                self.val.push(v);
            }
        }
        self.ends.push(self.idx.len() as u32);
    }

    fn truncate(&mut self, rows: usize) {
        self.ends.truncate(rows + 1);
        let n = self.ends[rows] as usize;
        self.idx.truncate(n);
        self.val.truncate(n);
    }

    #[inline]
    pub(crate) fn row(&self, r: usize) -> impl Iterator<Item = (usize, f32)> + '_ {
        let span = self.ends[r] as usize..self.ends[r + 1] as usize;
        self.idx[span.clone()]
            .iter()
            .zip(&self.val[span])
            .map(|(&i, &v)| (i as usize, v))
    }

    /// Stores a decision, or reports the forced winning play that `MlpPolicyBot` always takes.
    pub(crate) fn encode(&mut self, state: &GameState, player: usize, legal: &[Action]) -> Encoded {
        let obs_row = self.rows();
        let mut obs = [0.0f32; OBS_DIM];
        encode_obs(state, player, &mut obs);
        self.push_dense(&obs);
        let mut act = [0.0f32; ACT_DIM];
        for (i, &a) in legal.iter().enumerate() {
            encode_action(state, player, a, &mut act);
            if act[LETHAL_FEATURE] > 0.5 {
                self.truncate(obs_row);
                return Encoded::Lethal(i);
            }
            self.push_dense(&act);
        }
        Encoded::Rows(obs_row)
    }
}

// ---------------------------------------------------------------------------
// PolicyValueMlp
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Layout {
    pub(crate) h: usize,
    pub(crate) hc: usize,
}

impl Layout {
    pub(crate) fn a_b1(self) -> usize {
        IN_DIM * self.h
    }
    pub(crate) fn a_w2(self) -> usize {
        self.a_b1() + self.h
    }
    pub(crate) fn a_b2(self) -> usize {
        self.a_w2() + self.h
    }
    pub(crate) fn c_w1(self) -> usize {
        self.a_b2() + 1
    }
    pub(crate) fn c_b1(self) -> usize {
        self.c_w1() + OBS_DIM * self.hc
    }
    pub(crate) fn c_w2(self) -> usize {
        self.c_b1() + self.hc
    }
    pub(crate) fn c_b2(self) -> usize {
        self.c_w2() + self.hc
    }
    pub(crate) fn len(self) -> usize {
        self.c_b2() + 1
    }
    pub(crate) fn decayed(self) -> [Range<usize>; 4] {
        [
            0..self.a_b1(),
            self.a_w2()..self.a_b2(),
            self.c_w1()..self.c_b1(),
            self.c_w2()..self.c_b2(),
        ]
    }
}

/// `MDN1`-compatible ReLU actor over `(obs, action)` plus a separate ReLU value critic over `obs`.
///
/// Parameters live in one flat vector. First-layer weights are input-major, the transpose of
/// `MlpPolicyBot::w1`, so each nonzero input is one contiguous vector add.
#[derive(Clone, Debug, PartialEq)]
pub struct PolicyValueMlp {
    pub(crate) layout: Layout,
    pub(crate) params: Vec<f32>,
}

#[derive(Default)]
pub(crate) struct Scratch {
    pub(crate) h_obs: Vec<f32>,
    pub(crate) z: Vec<f32>,
    pub(crate) logits: Vec<f32>,
    pub(crate) log_probs: Vec<f32>,
    pub(crate) delta: Vec<f32>,
    pub(crate) obs_delta: Vec<f32>,
    pub(crate) z_critic: Vec<f32>,
}

impl PolicyValueMlp {
    pub fn new_random(hidden: usize, critic_hidden: usize, rng: &mut Rng) -> Self {
        assert!(hidden > 0 && critic_hidden > 0);
        let l = Layout {
            h: hidden,
            hc: critic_hidden,
        };
        let mut params = vec![0.0f32; l.len()];
        let mut fill = |r: Range<usize>, scale: f64| {
            for p in &mut params[r] {
                *p = (rng.next_normal() * scale) as f32;
            }
        };
        // Small output layers start the policy near uniform and the critic near zero.
        fill(0..l.a_b1(), (2.0 / IN_DIM as f64).sqrt());
        fill(l.a_w2()..l.a_b2(), 0.1 * (2.0 / hidden as f64).sqrt());
        fill(l.c_w1()..l.c_b1(), (2.0 / OBS_DIM as f64).sqrt());
        fill(l.c_w2()..l.c_b2(), 0.1 * (2.0 / critic_hidden as f64).sqrt());
        Self { layout: l, params }
    }

    pub fn hidden(&self) -> usize {
        self.layout.h
    }

    pub fn critic_hidden(&self) -> usize {
        self.layout.hc
    }

    pub fn params(&self) -> &[f32] {
        &self.params
    }

    /// Exports the actor. Weights are copied bit for bit, only transposed.
    pub fn to_bot(&self, label: impl Into<String>) -> MlpPolicyBot {
        let l = self.layout;
        let mut w1 = vec![0.0f32; l.h * IN_DIM];
        for i in 0..IN_DIM {
            for h in 0..l.h {
                w1[h * IN_DIM + i] = self.params[i * l.h + h];
            }
        }
        MlpPolicyBot {
            label: label.into(),
            hidden: l.h,
            w1,
            b1: self.params[l.a_b1()..l.a_w2()].to_vec(),
            w2: self.params[l.a_w2()..l.a_b2()].to_vec(),
            b2: self.params[l.a_b2()],
        }
    }

    /// Imports an actor. `MDN1` carries no critic, so the critic starts from a fresh init.
    pub fn from_bot(bot: &MlpPolicyBot, critic_hidden: usize, rng: &mut Rng) -> Self {
        let mut net = Self::new_random(bot.hidden, critic_hidden, rng);
        let l = net.layout;
        for i in 0..IN_DIM {
            for h in 0..l.h {
                net.params[i * l.h + h] = bot.w1[h * IN_DIM + i];
            }
        }
        net.params[l.a_b1()..l.a_w2()].copy_from_slice(&bot.b1);
        net.params[l.a_w2()..l.a_b2()].copy_from_slice(&bot.w2);
        net.params[l.a_b2()] = bot.b2;
        net
    }

    pub fn save_mdn1(&self, path: &Path) -> io::Result<()> {
        let bot = self.to_bot("mdn1");
        atomic_write(path, |tmp| bot.save_bin(tmp))
    }

    pub fn load_mdn1(path: &Path, critic_hidden: usize, rng: &mut Rng) -> io::Result<Self> {
        let bot = MlpPolicyBot::load_bin("mdn1", path)?;
        if bot.hidden == 0 {
            return Err(invalid("MDN1 checkpoint has zero hidden units"));
        }
        Ok(Self::from_bot(&bot, critic_hidden, rng))
    }

    /// Fills `s.z` (pre-activations) and `s.logits` for `n` actions after `obs_row`.
    pub(crate) fn forward_actor(&self, store: &SparseStore, obs_row: usize, n: usize, s: &mut Scratch) {
        let l = self.layout;
        let p = &self.params;
        s.h_obs.clear();
        s.h_obs.extend_from_slice(&p[l.a_b1()..l.a_w2()]);
        for (i, v) in store.row(obs_row) {
            axpy(&mut s.h_obs, v, &p[i * l.h..(i + 1) * l.h]);
        }
        s.z.clear();
        s.logits.clear();
        for a in 0..n {
            s.z.extend_from_slice(&s.h_obs);
            let z = &mut s.z[a * l.h..];
            for (j, v) in store.row(obs_row + 1 + a) {
                let i = OBS_DIM + j;
                axpy(z, v, &p[i * l.h..(i + 1) * l.h]);
            }
            s.logits
                .push(p[l.a_b2()] + relu_dot(&p[l.a_w2()..l.a_b2()], z));
        }
    }

    pub(crate) fn forward_critic(&self, store: &SparseStore, obs_row: usize, s: &mut Scratch) -> f32 {
        let l = self.layout;
        let p = &self.params;
        s.z_critic.clear();
        s.z_critic.extend_from_slice(&p[l.c_b1()..l.c_w2()]);
        for (i, v) in store.row(obs_row) {
            let o = l.c_w1() + i * l.hc;
            axpy(&mut s.z_critic, v, &p[o..o + l.hc]);
        }
        p[l.c_b2()] + relu_dot(&p[l.c_w2()..l.c_b2()], &s.z_critic)
    }

    /// Critic estimate of the (shaped, during annealing) return for `player`.
    pub fn value(&self, state: &GameState, player: usize) -> f32 {
        let mut obs = [0.0f32; OBS_DIM];
        encode_obs(state, player, &mut obs);
        let mut store = SparseStore::default();
        store.push_dense(&obs);
        self.forward_critic(&store, 0, &mut Scratch::default())
    }

    fn select(&self, state: &GameState, legal: &[Action], pick: impl FnOnce(&mut Scratch) -> usize) -> Action {
        if legal.len() == 1 {
            return legal[0];
        }
        let mut store = SparseStore::default();
        match store.encode(state, state.decision_player(), legal) {
            Encoded::Lethal(i) => legal[i],
            Encoded::Rows(row) => {
                let mut s = Scratch::default();
                self.forward_actor(&store, row, legal.len(), &mut s);
                legal[pick(&mut s)]
            }
        }
    }
}

/// Greedy play, matching the exported `MlpPolicyBot` up to float summation order.
impl Bot for PolicyValueMlp {
    fn name(&self) -> &str {
        "policy_value_mlp"
    }

    fn choose_action(&self, state: &GameState, legal: &[Action], _rng: &mut Rng) -> Action {
        self.select(state, legal, |s| argmax(&s.logits))
    }
}

/// League snapshot that samples its policy, so opponents stay diverse.
struct SampledPolicy {
    label: String,
    net: PolicyValueMlp,
}

impl Bot for SampledPolicy {
    fn name(&self) -> &str {
        &self.label
    }

    fn choose_action(&self, state: &GameState, legal: &[Action], rng: &mut Rng) -> Action {
        self.net.select(state, legal, |s| sample_logits(s, rng))
    }
}

pub(crate) fn argmax(xs: &[f32]) -> usize {
    let mut best = 0;
    for (i, &x) in xs.iter().enumerate() {
        if x > xs[best] {
            best = i;
        }
    }
    best
}

pub(crate) fn log_softmax(logits: &[f32], out: &mut Vec<f32>) {
    let max = logits.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let log_z = max + logits.iter().map(|&l| (l - max).exp()).sum::<f32>().ln();
    out.clear();
    out.extend(logits.iter().map(|&l| l - log_z));
}

fn sample_logits(s: &mut Scratch, rng: &mut Rng) -> usize {
    log_softmax(&s.logits, &mut s.log_probs);
    let mut u = rng.next_f32();
    for (i, &lp) in s.log_probs.iter().enumerate() {
        u -= lp.exp();
        if u < 0.0 {
            return i;
        }
    }
    argmax(&s.log_probs)
}

// ---------------------------------------------------------------------------
// PFSP league and evaluation
// ---------------------------------------------------------------------------

/// `GreedyBot` plus the five hand-designed archetypes.
pub fn fixed_opponents() -> Vec<(String, Arc<dyn Bot>)> {
    let mut out: Vec<(String, Arc<dyn Bot>)> = vec![("greedy".into(), Arc::new(GreedyBot))];
    for (name, g) in [
        ("balanced", StrategyGenome::balanced()),
        ("rush_builder", StrategyGenome::rush_builder()),
        ("fortress_banker", StrategyGenome::fortress_banker()),
        ("no_mercy_predator", StrategyGenome::no_mercy_predator()),
        ("stealth_ambush", StrategyGenome::stealth_ambush()),
    ] {
        out.push((name.into(), Arc::new(GenomeBot::new(name, g))));
    }
    out
}

/// Fast `GrandmasterBot` configured for PFSP training and validation.
pub fn fast_grandmaster() -> GrandmasterBot {
    GrandmasterBot {
        label: "grandmaster_fast".into(),
        root_width: 6,
        plan_budget: 120,
        lethal_budget: 80,
        use_public_memory: true,
    }
}

/// Fixed archetypes, optionally augmented with `TurnBeamBot(beam=3)` and a fast `GrandmasterBot`.
pub fn training_opponents(ruleset: Ruleset, strong_pool: bool) -> Vec<(String, Arc<dyn Bot>)> {
    let mut out = fixed_opponents();
    if strong_pool {
        let beam_genome = match ruleset {
            Ruleset::NoMercy => StrategyGenome::no_mercy_predator(),
            Ruleset::Classic => StrategyGenome::balanced(),
        };
        out.push((
            "turn_beam_3".into(),
            Arc::new(TurnBeamBot::new("turn_beam_3", beam_genome, 3)),
        ));
        out.push(("grandmaster_fast".into(), Arc::new(fast_grandmaster())));
    }
    out
}

fn validation_score(scores: &[(String, f64)], strong_pool: bool) -> f64 {
    if !strong_pool {
        return mean_score(scores);
    }
    let (mut num, mut den) = (0.0, 0.0);
    for (name, s) in scores {
        let w = match name.as_str() {
            "grandmaster_fast" => 3.0,
            "turn_beam_3" => 2.0,
            _ => 1.0,
        };
        num += w * s;
        den += w;
    }
    num / den.max(1.0)
}

struct LeagueEntry {
    name: String,
    bot: Arc<dyn Bot>,
    /// Trainable parameters for snapshots, `None` for fixed opponents.
    params: Option<Vec<f32>>,
    weight_mult: f64,
    wins: f64,
    games: f64,
}

struct League {
    entries: Vec<LeagueEntry>,
    power: f64,
    max_snapshots: usize,
}

impl League {
    fn new(power: f64, max_snapshots: usize) -> Self {
        Self::new_with_opponents(fixed_opponents(), power, max_snapshots)
    }

    fn new_with_opponents(
        opponents: Vec<(String, Arc<dyn Bot>)>,
        power: f64,
        max_snapshots: usize,
    ) -> Self {
        let entries = opponents
            .into_iter()
            .map(|(name, bot)| {
                let weight_mult = match name.as_str() {
                    "grandmaster_fast" => 2.5,
                    "turn_beam_3" => 2.0,
                    _ => 1.0,
                };
                LeagueEntry {
                    name,
                    bot,
                    params: None,
                    weight_mult,
                    wins: 0.0,
                    games: 0.0,
                }
            })
            .collect();
        Self {
            entries,
            power,
            max_snapshots,
        }
    }

    /// Learner win rate against entry `i`, smoothed toward 0.5.
    fn win_rate(&self, i: usize) -> f64 {
        (self.entries[i].wins + 1.0) / (self.entries[i].games + 2.0)
    }

    /// PFSP "hard" weighting `(1 - p)^power`; the floor keeps beaten opponents in rotation.
    fn sample(&self, rng: &mut Rng) -> usize {
        let weights: Vec<f64> = (0..self.entries.len())
            .map(|i| {
                self.entries[i].weight_mult * (0.05 + (1.0 - self.win_rate(i)).powf(self.power))
            })
            .collect();
        let mut u = rng.next_f64() * weights.iter().sum::<f64>();
        for (i, w) in weights.iter().enumerate() {
            u -= w;
            if u < 0.0 {
                return i;
            }
        }
        weights.len() - 1
    }

    fn decay(&mut self) {
        for e in &mut self.entries {
            e.wins *= 0.9;
            e.games *= 0.9;
        }
    }

    /// Credits a learner win against the whole table, but a loss only to the seat that won.
    fn record(&mut self, seats: &[Option<usize>], winner: Option<usize>) {
        let learner_won = winner.map(|w| seats[w].is_none());
        for (seat, entry) in seats.iter().enumerate() {
            let Some(i) = *entry else { continue };
            let score = match learner_won {
                None => 0.5,
                Some(true) => 1.0,
                Some(false) if winner == Some(seat) => 0.0,
                Some(false) => continue,
            };
            self.entries[i].wins += score;
            self.entries[i].games += 1.0;
        }
    }

    /// Adds a snapshot, evicting the older snapshot the learner already beats most often.
    fn add_snapshot(&mut self, name: String, bot: Arc<dyn Bot>, params: Vec<f32>) {
        if self.max_snapshots == 0 {
            return;
        }
        let snaps: Vec<usize> = (0..self.entries.len())
            .filter(|&i| self.entries[i].params.is_some())
            .collect();
        if snaps.len() >= self.max_snapshots {
            let easiest = snaps
                .into_iter()
                .max_by(|&a, &b| self.win_rate(a).total_cmp(&self.win_rate(b)))
                .unwrap();
            self.entries.remove(easiest);
        }
        self.entries.push(LeagueEntry {
            name,
            bot,
            params: Some(params),
            weight_mult: 1.0,
            wins: 0.0,
            games: 0.0,
        });
    }

    fn json(&self) -> String {
        let rows: Vec<String> = (0..self.entries.len())
            .map(|i| {
                format!(
                    "{{\"name\": {}, \"learner_win_rate\": {}, \"weighted_games\": {}}}",
                    json_str(&self.entries[i].name),
                    json_round(self.win_rate(i)),
                    json_round(self.entries[i].games)
                )
            })
            .collect();
        json_rows(&rows)
    }
}

/// Win rate of `bot` against a table of each opponent in `pool`. A draw scores `1 / num_players`.
/// Each deal is replayed with `bot` in every seat, so `games` rounds up to a full rotation.
pub fn evaluate_vs_pool(
    ruleset: Ruleset,
    num_players: usize,
    bot: &dyn Bot,
    pool: &[(String, Arc<dyn Bot>)],
    games: usize,
    seed: u64,
    num_threads: usize,
) -> Vec<(String, f64)> {
    let per = games.max(1).div_ceil(num_players) * num_players;
    let scores = parallel_map(pool.len() * per, num_threads, |job| {
        let (o, g) = (job / per, job % per);
        let seat = g % num_players;
        let mut table: Vec<&dyn Bot> = vec![pool[o].1.as_ref(); num_players];
        table[seat] = bot;
        let deal = mix_seed(seed, o as u64, (g / num_players) as u64);
        match_score(play_game(ruleset, &table, deal).winner, seat, num_players)
    });
    pool.iter()
        .zip(scores.chunks(per))
        .map(|((name, _), s)| (name.clone(), s.iter().sum::<f64>() / per as f64))
        .collect()
}

/// Win rate of `bot` against a table of each fixed opponent. A draw scores `1 / num_players`.
/// Each deal is replayed with `bot` in every seat, so `games` rounds up to a full rotation.
pub fn evaluate_vs_fixed(
    ruleset: Ruleset,
    num_players: usize,
    bot: &dyn Bot,
    games: usize,
    seed: u64,
    num_threads: usize,
) -> Vec<(String, f64)> {
    let pool = fixed_opponents();
    evaluate_vs_pool(ruleset, num_players, bot, &pool, games, seed, num_threads)
}

fn match_score(winner: Option<usize>, seat: usize, num_players: usize) -> f64 {
    match winner {
        Some(w) if w == seat => 1.0,
        Some(_) => 0.0,
        None => 1.0 / num_players as f64,
    }
}

// ---------------------------------------------------------------------------
// PPO rollouts
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct PpoConfig {
    pub ruleset: Ruleset,
    pub num_players: usize,
    pub iterations: usize,
    pub episodes_per_iter: usize,
    pub hidden: usize,
    pub critic_hidden: usize,
    pub epochs: usize,
    pub minibatch: usize,
    pub lr: f64,
    pub lr_min: f64,
    pub weight_decay: f64,
    pub max_grad_norm: f64,
    pub clip: f64,
    /// Stops the epoch loop once mean approximate KL exceeds 1.5x this value.
    pub target_kl: f64,
    /// 1.0 makes the unshaped objective exactly the expected terminal outcome.
    pub gamma: f64,
    pub gae_lambda: f64,
    pub entropy_start: f64,
    pub entropy_end: f64,
    pub shaping: f64,
    /// Fraction of training after which shaping is exactly zero.
    pub shaping_anneal_frac: f64,
    /// Fraction of games where the current policy plays, and learns from, every seat.
    pub self_play_frac: f64,
    pub pfsp_power: f64,
    pub snapshot_every: usize,
    pub max_snapshots: usize,
    pub eval_every: usize,
    /// Games per fixed opponent at each evaluation.
    pub eval_games: usize,
    pub checkpoint_every: usize,
    pub num_threads: usize,
    pub seed: u64,
    /// Optional `MDN1` actor to start from; its width overrides `hidden`.
    pub init_actor: Option<PathBuf>,
    /// Include `TurnBeamBot(beam=3)` and fast `GrandmasterBot` in the PFSP and eval pools.
    pub strong_pool: bool,
    /// Number of initial iterations that update only the critic (useful when warm-starting).
    pub critic_warmup_iters: usize,
    /// Continue from `<tag>_trainer.bin` when it exists.
    pub resume: bool,
    pub out_dir: PathBuf,
    pub tag: String,
}

impl PpoConfig {
    pub fn new(ruleset: Ruleset, num_players: usize, out_dir: impl Into<PathBuf>) -> Self {
        Self {
            ruleset,
            num_players,
            iterations: 300,
            episodes_per_iter: 256,
            hidden: 128,
            critic_hidden: 128,
            epochs: 4,
            minibatch: 512,
            lr: 3e-4,
            lr_min: 2e-5,
            weight_decay: 1e-4,
            max_grad_norm: 0.5,
            clip: 0.2,
            target_kl: 0.02,
            gamma: 1.0,
            gae_lambda: 0.95,
            entropy_start: 0.02,
            entropy_end: 0.002,
            shaping: 0.3,
            shaping_anneal_frac: 0.7,
            self_play_frac: 0.4,
            pfsp_power: 2.0,
            snapshot_every: 10,
            max_snapshots: 12,
            eval_every: 10,
            eval_games: 60,
            checkpoint_every: 5,
            num_threads: 4,
            seed: 42,
            init_actor: None,
            strong_pool: false,
            critic_warmup_iters: 0,
            resume: true,
            out_dir: out_dir.into(),
            tag: format!("ppo_{}_{}p", ruleset.name(), num_players),
        }
    }

    fn validate(&self) -> io::Result<()> {
        let ok = (2..=crate::state::MAX_PLAYERS).contains(&self.num_players)
            && self.episodes_per_iter > 0
            && self.hidden > 0
            && self.critic_hidden > 0
            && self.minibatch > 0
            && self.shaping_anneal_frac > 0.0;
        if ok {
            Ok(())
        } else {
            Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid PpoConfig"))
        }
    }

    fn path(&self, suffix: &str) -> PathBuf {
        self.out_dir.join(format!("{}_{suffix}", self.tag))
    }
}

#[derive(Clone, Debug)]
struct Decision {
    obs_row: u32,
    n_actions: u32,
    chosen: u32,
    seat: u8,
    log_prob: f32,
    value: f32,
    phi: f32,
    advantage: f32,
    ret: f32,
}

#[derive(Default)]
struct Episode {
    store: SparseStore,
    decisions: Vec<Decision>,
    winner: Option<usize>,
    turns: u32,
    env_steps: u32,
}

/// `None` seats are played by the learner, `Some(i)` by league entry `i`.
struct GamePlan {
    seats: Vec<Option<usize>>,
    seed: u64,
}

fn play_training_game(
    net: &PolicyValueMlp,
    league: &League,
    plan: &GamePlan,
    cfg: &PpoConfig,
    shaping: f64,
) -> Episode {
    let mut state = GameState::new(cfg.ruleset, cfg.num_players, plan.seed);
    let mut rngs: Vec<Rng> = (0..cfg.num_players)
        .map(|s| Rng::from_seed(mix_seed(plan.seed, 1, s as u64)))
        .collect();
    let mut ep = Episode::default();
    let mut scratch = Scratch::default();
    while !state.is_terminal() && ep.env_steps < MAX_GAME_STEPS {
        let legal = state.legal_actions();
        if legal.is_empty() {
            break;
        }
        ep.env_steps += 1;
        let p = state.decision_player();
        let action = if legal.len() == 1 {
            legal[0]
        } else if let Some(o) = plan.seats[p] {
            league.entries[o].bot.choose_action(&state, &legal, &mut rngs[p])
        } else {
            match ep.store.encode(&state, p, &legal) {
                Encoded::Lethal(i) => legal[i],
                Encoded::Rows(row) => {
                    net.forward_actor(&ep.store, row, legal.len(), &mut scratch);
                    let chosen = sample_logits(&mut scratch, &mut rngs[p]);
                    ep.decisions.push(Decision {
                        obs_row: row as u32,
                        n_actions: legal.len() as u32,
                        chosen: chosen as u32,
                        seat: p as u8,
                        log_prob: scratch.log_probs[chosen],
                        value: net.forward_critic(&ep.store, row, &mut scratch),
                        phi: eval_state(&state, p) as f32,
                        advantage: 0.0,
                        ret: 0.0,
                    });
                    legal[chosen]
                }
            }
        };
        state.step(action);
    }
    ep.winner = state.winner;
    ep.turns = state.turn_number;
    compute_gae(&mut ep.decisions, ep.winner, cfg.gamma, cfg.gae_lambda, shaping);
    ep
}

/// Per-seat GAE over `shaping * (gamma * phi(s') - phi(s))` plus the terminal +1/-1/0 outcome.
/// The terminal potential is zero, which keeps the shaping policy-invariant.
fn compute_gae(ds: &mut [Decision], winner: Option<usize>, gamma: f64, lambda: f64, shaping: f64) {
    #[derive(Clone, Copy)]
    struct Next {
        value: f64,
        phi: f64,
        gae: f64,
    }
    let mut next: [Option<Next>; crate::state::MAX_PLAYERS] = [None; crate::state::MAX_PLAYERS];
    for d in ds.iter_mut().rev() {
        let seat = d.seat as usize;
        let (value, phi) = (d.value as f64, d.phi as f64);
        let (outcome, n) = match next[seat] {
            Some(n) => (0.0, n),
            None => (
                winner.map_or(0.0, |w| if w == seat { 1.0 } else { -1.0 }),
                Next {
                    value: 0.0,
                    phi: 0.0,
                    gae: 0.0,
                },
            ),
        };
        let reward = outcome + shaping * (gamma * n.phi - phi);
        let gae = reward + gamma * n.value - value + gamma * lambda * n.gae;
        d.advantage = gae as f32;
        d.ret = (gae + value) as f32;
        next[seat] = Some(Next { value, phi, gae });
    }
}

// ---------------------------------------------------------------------------
// PPO loss and backpropagation
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default)]
struct LossStats {
    policy: f64,
    value: f64,
    entropy: f64,
    kl: f64,
    clipped: f64,
    samples: f64,
}

impl LossStats {
    fn add(&mut self, o: &LossStats) {
        self.policy += o.policy;
        self.value += o.value;
        self.entropy += o.entropy;
        self.kl += o.kl;
        self.clipped += o.clipped;
        self.samples += o.samples;
    }

    fn mean(&self, total: f64) -> f64 {
        total / self.samples.max(1.0)
    }
}

/// Accumulates one sample's gradient of
/// `-min(r*A, clip(r)*A) - entropy_coef*H + 0.5*(V - ret)^2`, scaled by `scale`.
#[allow(clippy::too_many_arguments)]
fn accumulate_sample(
    net: &PolicyValueMlp,
    store: &SparseStore,
    d: &Decision,
    clip: f32,
    entropy_coef: f32,
    scale: f32,
    s: &mut Scratch,
    grad: &mut [f32],
    stats: &mut LossStats,
) {
    let l = net.layout;
    let (row, n, chosen) = (d.obs_row as usize, d.n_actions as usize, d.chosen as usize);

    net.forward_actor(store, row, n, s);
    log_softmax(&s.logits, &mut s.log_probs);
    let entropy = -s.log_probs.iter().map(|&lp| lp.exp() * lp).sum::<f32>();
    let log_ratio = (s.log_probs[chosen] - d.log_prob).clamp(-20.0, 20.0);
    let ratio = log_ratio.exp();
    let unclipped = ratio * d.advantage;
    let clipped = ratio.clamp(1.0 - clip, 1.0 + clip) * d.advantage;
    let d_logp = if unclipped <= clipped { -unclipped } else { 0.0 };

    stats.policy -= unclipped.min(clipped) as f64;
    stats.entropy += entropy as f64;
    stats.kl += (ratio - 1.0 - log_ratio) as f64;
    stats.clipped += ((ratio - 1.0).abs() > clip) as u32 as f64;
    stats.samples += 1.0;

    let w2 = &net.params[l.a_w2()..l.a_b2()];
    s.obs_delta.clear();
    s.obs_delta.resize(l.h, 0.0);
    s.delta.resize(l.h, 0.0);
    for a in 0..n {
        let lp = s.log_probs[a];
        let prob = lp.exp();
        let onehot = (a == chosen) as u32 as f32;
        let d_logit =
            scale * (d_logp * (onehot - prob) + entropy_coef * prob * (lp + entropy));
        let z = &s.z[a * l.h..(a + 1) * l.h];
        for ((g, &z), (dl, &w)) in grad[l.a_w2()..l.a_b2()]
            .iter_mut()
            .zip(z)
            .zip(s.delta.iter_mut().zip(w2))
        {
            *g += d_logit * z.max(0.0);
            *dl = if z > 0.0 { d_logit * w } else { 0.0 };
        }
        grad[l.a_b2()] += d_logit;
        for (j, v) in store.row(row + 1 + a) {
            let i = OBS_DIM + j;
            axpy(&mut grad[i * l.h..(i + 1) * l.h], v, &s.delta);
        }
        axpy(&mut s.obs_delta, 1.0, &s.delta);
    }
    for (i, v) in store.row(row) {
        axpy(&mut grad[i * l.h..(i + 1) * l.h], v, &s.obs_delta);
    }
    axpy(&mut grad[l.a_b1()..l.a_w2()], 1.0, &s.obs_delta);

    let err = net.forward_critic(store, row, s) - d.ret;
    stats.value += 0.5 * (err as f64).powi(2);
    let d_v = scale * err;
    let w2 = &net.params[l.c_w2()..l.c_b2()];
    s.delta.resize(l.hc, 0.0);
    for ((g, &z), (dl, &w)) in grad[l.c_w2()..l.c_b2()]
        .iter_mut()
        .zip(&s.z_critic)
        .zip(s.delta.iter_mut().zip(w2))
    {
        *g += d_v * z.max(0.0);
        *dl = if z > 0.0 { d_v * w } else { 0.0 };
    }
    grad[l.c_b2()] += d_v;
    for (i, v) in store.row(row) {
        let o = l.c_w1() + i * l.hc;
        axpy(&mut grad[o..o + l.hc], v, &s.delta);
    }
    axpy(&mut grad[l.c_b1()..l.c_w2()], 1.0, &s.delta);
}

/// Mean gradient over `batch`, a list of `(episode, decision)` indices.
fn minibatch_grad(
    net: &PolicyValueMlp,
    episodes: &[Episode],
    batch: &[(u32, u32)],
    clip: f32,
    entropy_coef: f32,
    threads: usize,
) -> (Vec<f32>, LossStats) {
    let scale = 1.0 / batch.len().max(1) as f32;
    let shards = parallel_map(batch.len().div_ceil(GRAD_SHARD), threads, |i| {
        let end = ((i + 1) * GRAD_SHARD).min(batch.len());
        let mut grad = vec![0.0f32; net.params.len()];
        let mut stats = LossStats::default();
        let mut scratch = Scratch::default();
        for &(e, d) in &batch[i * GRAD_SHARD..end] {
            let ep = &episodes[e as usize];
            accumulate_sample(
                net,
                &ep.store,
                &ep.decisions[d as usize],
                clip,
                entropy_coef,
                scale,
                &mut scratch,
                &mut grad,
                &mut stats,
            );
        }
        (grad, stats)
    });
    let mut grad = vec![0.0f32; net.params.len()];
    let mut stats = LossStats::default();
    for (g, s) in &shards {
        axpy(&mut grad, 1.0, g);
        stats.add(s);
    }
    (grad, stats)
}

/// Normalizes advantages across the whole batch and returns the critic's explained variance.
fn normalize_advantages(episodes: &mut [Episode]) -> f64 {
    let moments = |f: &dyn Fn(&Decision) -> f64, eps: &[Episode]| -> (f64, f64) {
        let (mut n, mut sum, mut sq) = (0.0, 0.0, 0.0);
        for x in eps.iter().flat_map(|e| &e.decisions).map(f) {
            n += 1.0;
            sum += x;
            sq += x * x;
        }
        let n = f64::max(n, 1.0);
        let mean = sum / n;
        (mean, (sq / n - mean * mean).max(0.0))
    };
    let (_, ret_var) = moments(&|d| d.ret as f64, episodes);
    let (mean, var) = moments(&|d| d.advantage as f64, episodes);
    let std = var.sqrt().max(1e-6);
    for d in episodes.iter_mut().flat_map(|e| &mut e.decisions) {
        d.advantage = ((d.advantage as f64 - mean) / std) as f32;
    }
    if ret_var > 1e-9 {
        1.0 - var / ret_var
    } else {
        0.0
    }
}

struct UpdateReport {
    loss: LossStats,
    actor_grad_norm: f64,
    critic_grad_norm: f64,
    epochs_run: usize,
}

fn ppo_update(
    net: &mut PolicyValueMlp,
    opt: &mut AdamW,
    episodes: &[Episode],
    cfg: &PpoConfig,
    lr: f64,
    entropy_coef: f64,
    freeze_actor: bool,
    rng: &mut Rng,
) -> io::Result<UpdateReport> {
    let mut order: Vec<(u32, u32)> = episodes
        .iter()
        .enumerate()
        .flat_map(|(e, ep)| (0..ep.decisions.len()).map(move |d| (e as u32, d as u32)))
        .collect();
    let actor_len = net.layout.c_w1();
    let decayed = net.layout.decayed();
    let active_decayed: &[Range<usize>] = if freeze_actor { &decayed[2..] } else { &decayed };
    let mut report = UpdateReport {
        loss: LossStats::default(),
        actor_grad_norm: 0.0,
        critic_grad_norm: 0.0,
        epochs_run: 0,
    };
    let mut batches = 0.0f64;
    for _ in 0..cfg.epochs {
        rng.shuffle(&mut order);
        let mut epoch = LossStats::default();
        for batch in order.chunks(cfg.minibatch) {
            let (mut grad, stats) = minibatch_grad(
                net,
                episodes,
                batch,
                cfg.clip as f32,
                entropy_coef as f32,
                cfg.num_threads,
            );
            // Clip separately so a large value error cannot shrink the policy step.
            let (actor, critic) = grad.split_at_mut(actor_len);
            let actor_norm = if freeze_actor {
                actor.fill(0.0);
                0.0
            } else {
                clip_grad_norm(actor, cfg.max_grad_norm)
            };
            let critic_norm = clip_grad_norm(critic, cfg.max_grad_norm);
            if !(actor_norm.is_finite() && critic_norm.is_finite()) {
                return Err(invalid("non-finite PPO gradient"));
            }
            opt.step(&mut net.params, &grad, lr as f32, active_decayed);
            report.actor_grad_norm += actor_norm;
            report.critic_grad_norm += critic_norm;
            batches += 1.0;
            epoch.add(&stats);
        }
        report.epochs_run += 1;
        report.loss = epoch;
        if !freeze_actor && epoch.mean(epoch.kl) > 1.5 * cfg.target_kl {
            break;
        }
    }
    report.actor_grad_norm /= batches.max(1.0);
    report.critic_grad_norm /= batches.max(1.0);
    Ok(report)
}

// ---------------------------------------------------------------------------
// PPO trainer
// ---------------------------------------------------------------------------

struct PpoState {
    net: PolicyValueMlp,
    opt: AdamW,
    league: League,
    iteration: usize,
    best: PolicyValueMlp,
    best_score: f64,
    /// One JSON object per iteration.
    history: Vec<String>,
}

const TRAINER_MAGIC: &[u8; 4] = b"MDT1";

impl PpoState {
    fn fresh(cfg: &PpoConfig) -> io::Result<Self> {
        let mut rng = Rng::from_seed(mix_seed(cfg.seed, 0, u64::MAX));
        let net = match &cfg.init_actor {
            Some(p) => PolicyValueMlp::load_mdn1(p, cfg.critic_hidden, &mut rng)?,
            None => PolicyValueMlp::new_random(cfg.hidden, cfg.critic_hidden, &mut rng),
        };
        let mut league = League::new_with_opponents(
            training_opponents(cfg.ruleset, cfg.strong_pool),
            cfg.pfsp_power,
            cfg.max_snapshots,
        );
        if cfg.init_actor.is_some() {
            add_net_snapshot(&mut league, "init_actor".into(), &net);
        }
        Ok(Self {
            opt: AdamW::new(net.params.len(), cfg.weight_decay as f32),
            league,
            iteration: 0,
            best: net.clone(),
            best_score: f64::NEG_INFINITY,
            history: Vec::new(),
            net,
        })
    }

    fn save(&self, cfg: &PpoConfig) -> io::Result<()> {
        let mut out = TRAINER_MAGIC.to_vec();
        for v in [
            cfg.ruleset as u64,
            cfg.num_players as u64,
            self.net.layout.h as u64,
            self.net.layout.hc as u64,
            self.iteration as u64,
            self.opt.t,
        ] {
            put_u64(&mut out, v);
        }
        put_f64(&mut out, self.best_score);
        for v in [&self.net.params, &self.best.params, &self.opt.m, &self.opt.v] {
            put_f32s(&mut out, v);
        }
        put_u64(&mut out, self.league.entries.len() as u64);
        for e in &self.league.entries {
            put_string(&mut out, &e.name);
            put_f64(&mut out, e.wins);
            put_f64(&mut out, e.games);
            put_f32s(&mut out, e.params.as_deref().unwrap_or(&[]));
        }
        put_u64(&mut out, self.history.len() as u64);
        for row in &self.history {
            put_string(&mut out, row);
        }
        write_bytes(&cfg.path("trainer.bin"), &out)
    }

    fn load(cfg: &PpoConfig, path: &Path) -> io::Result<Self> {
        let bytes = std::fs::read(path)?;
        let mut r = ByteReader { bytes: &bytes };
        if r.take(4)? != TRAINER_MAGIC {
            return Err(invalid("invalid MDT1 trainer header"));
        }
        if r.u64()? != cfg.ruleset as u64 || r.u64()? != cfg.num_players as u64 {
            return Err(invalid(format!(
                "{} was trained on a different ruleset or player count",
                path.display()
            )));
        }
        let layout = Layout {
            h: r.len()?,
            hc: r.len()?,
        };
        if cfg.init_actor.is_none() && layout.h != cfg.hidden || layout.hc != cfg.critic_hidden {
            return Err(invalid(format!(
                "{} has hidden sizes {}/{}, config wants {}/{}",
                path.display(),
                layout.h,
                layout.hc,
                cfg.hidden,
                cfg.critic_hidden
            )));
        }
        let iteration = r.len()?;
        let t = r.u64()?;
        let best_score = r.f64()?;
        let sized = |v: Vec<f32>| {
            if v.len() == layout.len() {
                Ok(v)
            } else {
                Err(invalid("parameter count mismatch"))
            }
        };
        let net = PolicyValueMlp {
            layout,
            params: sized(r.f32s()?)?,
        };
        let best = PolicyValueMlp {
            layout,
            params: sized(r.f32s()?)?,
        };
        let mut opt = AdamW::new(layout.len(), cfg.weight_decay as f32);
        opt.t = t;
        opt.m = sized(r.f32s()?)?;
        opt.v = sized(r.f32s()?)?;
        let mut league = League::new_with_opponents(
            training_opponents(cfg.ruleset, cfg.strong_pool),
            cfg.pfsp_power,
            cfg.max_snapshots,
        );
        for _ in 0..r.u64()? {
            let name = r.string()?;
            let (wins, games) = (r.f64()?, r.f64()?);
            let params = r.f32s()?;
            if !params.is_empty() {
                let net = PolicyValueMlp {
                    layout,
                    params: sized(params)?,
                };
                add_net_snapshot(&mut league, name.clone(), &net);
            }
            if let Some(e) = league.entries.iter_mut().find(|e| e.name == name) {
                e.wins = wins;
                e.games = games;
            }
        }
        let history = (0..r.u64()?).map(|_| r.string()).collect::<io::Result<_>>()?;
        r.finish()?;
        Ok(Self {
            net,
            opt,
            league,
            iteration,
            best,
            best_score,
            history,
        })
    }
}

fn add_net_snapshot(league: &mut League, name: String, net: &PolicyValueMlp) {
    let bot = Arc::new(SampledPolicy {
        label: name.clone(),
        net: net.clone(),
    });
    league.add_snapshot(name, bot, net.params.clone());
}

#[derive(Clone, Debug)]
pub struct PpoOutcome {
    /// Highest mean validation win rate against the fixed opponents.
    pub best: PolicyValueMlp,
    pub latest: PolicyValueMlp,
    /// Selected as a maximum over evaluations, so it is biased upward. Quote the held-out scores.
    pub best_validation_score: f64,
    pub best_heldout: Vec<(String, f64)>,
    pub latest_heldout: Vec<(String, f64)>,
    /// One JSON object per iteration.
    pub history: Vec<String>,
}

fn write_ppo_history(
    cfg: &PpoConfig,
    st: &PpoState,
    heldout: Option<(&[(String, f64)], &[(String, f64)])>,
) -> io::Result<()> {
    let heldout = heldout.map_or("null".into(), |(best, latest)| {
        format!(
            "{{\"best\": {}, \"latest\": {}}}",
            json_scores(best),
            json_scores(latest)
        )
    });
    let text = format!(
        "{{\n  \"ruleset\": {},\n  \"num_players\": {},\n  \"hidden\": {},\n  \"seed\": {},\n  \
         \"iteration\": {},\n  \"iterations\": {},\n  \"best_validation_score\": {},\n  \
         \"heldout_win_rates\": {},\n  \"league\": {},\n  \"history\": {}\n}}\n",
        json_str(cfg.ruleset.name()),
        cfg.num_players,
        st.net.layout.h,
        cfg.seed,
        st.iteration,
        cfg.iterations,
        json_round(st.best_score),
        heldout,
        st.league.json(),
        json_rows(&st.history),
    );
    write_bytes(&cfg.path("history.json"), text.as_bytes())
}

/// Trains an actor-critic by PPO against a PFSP league.
///
/// Writes `<tag>_latest.mdn1`, `<tag>_best.mdn1`, `<tag>_history.json`, and the full resumable
/// state `<tag>_trainer.bin` (critic, optimizer, league, best weights) into `out_dir`.
pub fn train_ppo_rust(cfg: &PpoConfig) -> io::Result<PpoOutcome> {
    cfg.validate()?;
    let eval_pool = training_opponents(cfg.ruleset, cfg.strong_pool);
    let state_path = cfg.path("trainer.bin");
    let mut st = if cfg.resume && state_path.exists() {
        PpoState::load(cfg, &state_path)?
    } else {
        PpoState::fresh(cfg)?
    };

    if st.iteration == 0 && cfg.init_actor.is_some() {
        let init_scores = evaluate_vs_pool(
            cfg.ruleset,
            cfg.num_players,
            &st.net,
            &eval_pool,
            cfg.eval_games,
            mix_seed(cfg.seed, VALIDATION_STREAM, 0),
            cfg.num_threads,
        );
        st.best_score = validation_score(&init_scores, cfg.strong_pool);
        st.best = st.net.clone();
        st.best.save_mdn1(&cfg.path("best.mdn1"))?;
        eprintln!(
            "[PPO {}] init_baseline score={:.4} eval={}",
            cfg.tag,
            st.best_score,
            json_scores(&init_scores)
        );
    }

    while st.iteration < cfg.iterations {
        let started = Instant::now();
        let it = st.iteration;
        let progress = it as f64 / cfg.iterations as f64;
        let lr = cosine(cfg.lr, cfg.lr_min, progress);
        let entropy_coef = cosine(cfg.entropy_start, cfg.entropy_end, progress);
        let shaping = cosine(cfg.shaping, 0.0, progress / cfg.shaping_anneal_frac);
        let freeze_actor = it < cfg.critic_warmup_iters;
        let mut rng = Rng::from_seed(mix_seed(cfg.seed, 1, it as u64));

        let plans: Vec<GamePlan> = (0..cfg.episodes_per_iter)
            .map(|g| {
                let mut seats = vec![None; cfg.num_players];
                if rng.next_f64() >= cfg.self_play_frac {
                    let learner = g % cfg.num_players;
                    for (s, seat) in seats.iter_mut().enumerate() {
                        if s != learner {
                            *seat = Some(st.league.sample(&mut rng));
                        }
                    }
                }
                GamePlan {
                    seats,
                    seed: rng.next_u64(),
                }
            })
            .collect();
        let mut episodes = parallel_map(plans.len(), cfg.num_threads, |g| {
            play_training_game(&st.net, &st.league, &plans[g], cfg, shaping)
        });
        let rollout_secs = started.elapsed().as_secs_f64();

        st.league.decay();
        let (mut league_games, mut league_score) = (0usize, 0.0f64);
        for (plan, ep) in plans.iter().zip(&episodes) {
            st.league.record(&plan.seats, ep.winner);
            if plan.seats.iter().any(|s| s.is_some()) {
                let learner = plan.seats.iter().position(|s| s.is_none()).unwrap();
                league_games += 1;
                league_score += match_score(ep.winner, learner, cfg.num_players);
            }
        }
        let env_steps: u64 = episodes.iter().map(|e| e.env_steps as u64).sum();
        let turns: u64 = episodes.iter().map(|e| e.turns as u64).sum();
        let explained_var = normalize_advantages(&mut episodes);
        let up = ppo_update(
            &mut st.net,
            &mut st.opt,
            &episodes,
            cfg,
            lr,
            entropy_coef,
            freeze_actor,
            &mut rng,
        )?;
        drop(episodes);
        st.iteration += 1;
        let last = st.iteration == cfg.iterations;

        if st.iteration % cfg.snapshot_every.max(1) == 0 {
            let name = format!("snapshot_{}", st.iteration);
            add_net_snapshot(&mut st.league, name, &st.net);
        }
        let mut eval_json = "null".to_string();
        if last || st.iteration % cfg.eval_every.max(1) == 0 {
            let scores = evaluate_vs_pool(
                cfg.ruleset,
                cfg.num_players,
                &st.net,
                &eval_pool,
                cfg.eval_games,
                mix_seed(cfg.seed, VALIDATION_STREAM, 0),
                cfg.num_threads,
            );
            eval_json = json_scores(&scores);
            let score = validation_score(&scores, cfg.strong_pool);
            if score > st.best_score {
                st.best_score = score;
                st.best = st.net.clone();
                st.best.save_mdn1(&cfg.path("best.mdn1"))?;
            }
        }
        let l = &up.loss;
        let row = format!(
            "{{\"iter\": {}, \"env_steps\": {}, \"decisions\": {}, \"env_steps_per_sec\": {}, \
             \"avg_turns\": {}, \"league_win_rate\": {}, \"policy_loss\": {}, \"value_loss\": {}, \
             \"entropy\": {}, \"approx_kl\": {}, \"clip_frac\": {}, \"explained_var\": {}, \
             \"actor_grad_norm\": {}, \"critic_grad_norm\": {}, \"epochs\": {}, \"lr\": {}, \
             \"entropy_coef\": {}, \"shaping\": {}, \"secs\": {}, \"eval\": {}}}",
            st.iteration,
            env_steps,
            l.samples,
            (env_steps as f64 / rollout_secs.max(1e-9)).round(),
            json_round(turns as f64 / cfg.episodes_per_iter as f64),
            if league_games > 0 {
                json_round(league_score / league_games as f64)
            } else {
                "null".into()
            },
            json_round(l.mean(l.policy)),
            json_round(l.mean(l.value)),
            json_round(l.mean(l.entropy)),
            json_round(l.mean(l.kl)),
            json_round(l.mean(l.clipped)),
            json_round(explained_var),
            json_round(up.actor_grad_norm),
            json_round(up.critic_grad_norm),
            up.epochs_run,
            json_num(lr),
            json_round(entropy_coef),
            json_round(shaping),
            json_round(started.elapsed().as_secs_f64()),
            eval_json,
        );
        eprintln!("[PPO {}] {row}", cfg.tag);
        st.history.push(row);

        if last || st.iteration % cfg.checkpoint_every.max(1) == 0 {
            st.net.save_mdn1(&cfg.path("latest.mdn1"))?;
            write_ppo_history(cfg, &st, None)?;
            st.save(cfg)?;
        }
    }

    let heldout = |net: &PolicyValueMlp| {
        evaluate_vs_pool(
            cfg.ruleset,
            cfg.num_players,
            net,
            &eval_pool,
            cfg.eval_games,
            mix_seed(cfg.seed, HELDOUT_STREAM, 0),
            cfg.num_threads,
        )
    };
    let (best_heldout, latest_heldout) = (heldout(&st.best), heldout(&st.net));
    write_ppo_history(cfg, &st, Some((&best_heldout, &latest_heldout)))?;
    Ok(PpoOutcome {
        best: st.best,
        latest: st.net,
        best_validation_score: st.best_score,
        best_heldout,
        latest_heldout,
        history: st.history,
    })
}

// ---------------------------------------------------------------------------
// Gated linear policy
// ---------------------------------------------------------------------------

/// Names for `encode_action` slots, in order.
pub const ACTION_FEATURE_NAMES: [&str; ACT_DIM] = [
    "is_end_turn",
    "is_bank_card",
    "is_play_property",
    "is_flip_wild",
    "is_pass_go",
    "is_go_again",
    "is_house",
    "is_hotel",
    "is_shack",
    "is_rent",
    "is_debt_collector",
    "is_birthday",
    "is_sly_deal",
    "is_forced_deal",
    "is_deal_breaker",
    "is_yoink",
    "is_forced_debt",
    "is_heist",
    "is_unfair_trade",
    "is_tax_collector",
    "is_market_crash",
    "is_super_sly_deal",
    "is_repossession",
    "is_tough_luck",
    "is_settle_debt",
    "is_accept_effect",
    "is_just_say_no",
    "is_pay_bank",
    "is_pay_property",
    "is_pay_building",
    "is_pick_market_crash",
    "is_keep_tax_bank",
    "is_keep_repossession",
    "is_assign_to_player",
    "is_discard",
    "sets_gained",
    "immediate_win",
    "target_sets_broken",
    "target_complete_sets",
    "target_is_leader",
    "target_bank_value",
    "expected_cash_gain",
    "card_bank_value",
    "is_wild_card",
    "set_progress_after",
    "set_size_inverse",
    "inflicts_debt_chip",
    "debt_gift_danger",
    "payment_overpay",
    "payment_breaks_complete_set",
    "payment_breaks_partial_set",
    "response_severity",
    "response_stakes",
    "card_keep_value",
    "banks_action_card",
    "target_hand_size",
    "multi_target_count",
    "rent_total_expected",
    "color_rent_max",
    "tough_luck_property",
    "tough_luck_action",
    "tough_luck_money",
    "plays_left_after",
    "bank_safety_ratio",
];

pub const GATE_NAMES: [&str; NUM_GATES] = [
    "my_sets",
    "opp_max_sets",
    "bank_depth",
    "holding_jsn",
    "debt_owed",
    "last_play",
    "response_severity",
    "response_stakes",
];
pub const NUM_GATES: usize = 8;
pub const LINEAR_DIM: usize = ACT_DIM * (1 + NUM_GATES);

const SEVERITY_FEATURE: usize = 51;
const STAKES_FEATURE: usize = 52;

/// Decision-level gates. `AcceptEffect` and `PlayJsn` share identical threat features, so a
/// linear score can only weigh a threat if its severity gates the action-type weights.
fn state_gates(state: &GameState, player: usize, first_action: &[f32; ACT_DIM]) -> [f32; NUM_GATES] {
    let cat = &state.catalog;
    let ps = &state.players[player];
    let opp_sets = (0..state.num_players)
        .filter(|&o| o != player)
        .map(|o| state.players[o].complete_sets_count(cat))
        .max()
        .unwrap_or(0);
    let main_turn = matches!(state.decision, PendingDecision::MainTurn);
    [
        ps.complete_sets_count(cat) as f32 / 3.0,
        opp_sets as f32 / 3.0,
        (ps.bank_value(cat) as f32 / 15.0).min(1.0),
        ps.has_jsn(cat) as u32 as f32,
        ps.debt_owed_to.len() as f32 / 3.0,
        (main_turn && state.plays_left <= 1) as u32 as f32,
        first_action[SEVERITY_FEATURE],
        first_action[STAKES_FEATURE],
    ]
}

/// Scores `f(a) . (w0 + sum_g gate_g(s) * w_g)`: 64 base weights plus state-gated interactions.
#[derive(Clone, Debug, PartialEq)]
pub struct LinearPolicyBot {
    pub label: String,
    /// `[ACT_DIM]` base weights, then one `[ACT_DIM]` block per gate in `GATE_NAMES` order.
    pub weights: Vec<f32>,
}

#[derive(Clone, Debug)]
pub struct FeatureImportance {
    pub feature: usize,
    /// Mean over decisions of the spread this feature adds between legal actions' scores.
    pub importance: f64,
}

impl LinearPolicyBot {
    pub fn new(label: impl Into<String>, weights: Vec<f32>) -> Self {
        assert_eq!(weights.len(), LINEAR_DIM);
        Self {
            label: label.into(),
            weights,
        }
    }

    /// Hand-set starting point that approximates `GreedyBot`'s rules on a unit scale.
    pub fn greedy_prior(label: impl Into<String>) -> Self {
        let mut w = vec![0.0f32; LINEAR_DIM];
        for (i, v) in [
            (1, 0.8),
            (2, 1.0),
            (3, -0.1),
            (4, 1.3),
            (5, 0.2),
            (6, 1.0),
            (7, 1.0),
            (8, 1.0),
            (9, 0.7),
            (10, 0.6),
            (11, 0.6),
            (12, 1.2),
            (13, 0.55),
            (14, 2.2),
            (15, 0.6),
            (16, 0.8),
            (17, 0.8),
            (19, 0.8),
            (20, 1.5),
            (21, 1.9),
            (22, 1.8),
            (23, 0.9),
            (26, -1.4),
            (27, 0.8),
            (28, -0.4),
            (29, 0.3),
            (35, 1.4),
            (37, 0.7),
            (41, 1.1),
            (47, -1.6),
            (48, -0.4),
            (49, -1.6),
            (50, -0.6),
            (53, -0.7),
            (54, -0.6),
        ] {
            w[i] = v;
        }
        let gated = |gate: usize, feature: usize| ACT_DIM * (1 + gate) + feature;
        w[gated(5, 5)] = 1.0;
        w[gated(7, 26)] = 2.4;
        Self::new(label, w)
    }

    fn effective_weights(&self, gates: &[f32; NUM_GATES]) -> [f32; ACT_DIM] {
        let mut eff: [f32; ACT_DIM] = self.weights[..ACT_DIM].try_into().unwrap();
        for (g, &v) in gates.iter().enumerate() {
            if v != 0.0 {
                axpy(&mut eff, v, &self.weights[ACT_DIM * (g + 1)..ACT_DIM * (g + 2)]);
            }
        }
        eff
    }

    /// Action features and gated weights, or the index of a forced winning play.
    fn decision(
        &self,
        state: &GameState,
        legal: &[Action],
    ) -> Result<(Vec<[f32; ACT_DIM]>, [f32; ACT_DIM]), usize> {
        let p = state.decision_player();
        let mut feats = vec![[0.0f32; ACT_DIM]; legal.len()];
        for (i, (f, &a)) in feats.iter_mut().zip(legal).enumerate() {
            encode_action(state, p, a, f);
            if f[LETHAL_FEATURE] > 0.5 {
                return Err(i);
            }
        }
        let eff = self.effective_weights(&state_gates(state, p, &feats[0]));
        Ok((feats, eff))
    }

    /// Magic `MDL1`, gate count and action width as u32, then little-endian f32 weights.
    pub fn save_bin(&self, path: &Path) -> io::Result<()> {
        let mut out = b"MDL1".to_vec();
        out.extend_from_slice(&(NUM_GATES as u32).to_le_bytes());
        out.extend_from_slice(&(ACT_DIM as u32).to_le_bytes());
        for w in &self.weights {
            out.extend_from_slice(&w.to_le_bytes());
        }
        write_bytes(path, &out)
    }

    pub fn load_bin(label: impl Into<String>, path: &Path) -> io::Result<Self> {
        let bytes = std::fs::read(path)?;
        let mut header = b"MDL1".to_vec();
        header.extend_from_slice(&(NUM_GATES as u32).to_le_bytes());
        header.extend_from_slice(&(ACT_DIM as u32).to_le_bytes());
        if bytes.len() != header.len() + LINEAR_DIM * 4 || !bytes.starts_with(&header) {
            return Err(invalid("invalid MDL1 header or size"));
        }
        let weights = bytes[header.len()..]
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes(c.try_into().unwrap()))
            .collect();
        Ok(Self::new(label, weights))
    }

    /// Ranks features by how much they separate legal actions in self-play. Raw weights mislead
    /// here: a feature that is equal across all legal actions never affects the choice.
    pub fn feature_importance(
        &self,
        ruleset: Ruleset,
        num_players: usize,
        games: usize,
        seed: u64,
        num_threads: usize,
    ) -> Vec<FeatureImportance> {
        let parts = parallel_map(games, num_threads, |g| {
            let deal = mix_seed(seed, 2, g as u64);
            let mut state = GameState::new(ruleset, num_players, deal);
            let mut spread = [0.0f64; ACT_DIM];
            let (mut decisions, mut steps) = (0u64, 0u32);
            while !state.is_terminal() && steps < MAX_GAME_STEPS {
                steps += 1;
                let legal = state.legal_actions();
                let action = match legal.len() {
                    0 => break,
                    1 => legal[0],
                    n => match self.decision(&state, &legal) {
                        Err(i) => legal[i],
                        Ok((feats, eff)) => {
                            decisions += 1;
                            for (j, s) in spread.iter_mut().enumerate() {
                                let mean = feats.iter().map(|f| f[j] as f64).sum::<f64>() / n as f64;
                                let var = feats
                                    .iter()
                                    .map(|f| (f[j] as f64 - mean).powi(2))
                                    .sum::<f64>()
                                    / n as f64;
                                *s += var.sqrt() * (eff[j] as f64).abs();
                            }
                            legal[best_linear(&feats, &eff)]
                        }
                    },
                };
                state.step(action);
            }
            (spread, decisions)
        });
        let total = parts.iter().map(|p| p.1).sum::<u64>().max(1) as f64;
        let mut out: Vec<FeatureImportance> = (0..ACT_DIM)
            .map(|j| FeatureImportance {
                feature: j,
                importance: parts.iter().map(|p| p.0[j]).sum::<f64>() / total,
            })
            .collect();
        out.sort_by(|a, b| b.importance.total_cmp(&a.importance));
        out
    }

    /// Writes the `top_k` features with their base and gated weights.
    pub fn save_importance_json(
        &self,
        path: &Path,
        ruleset: Ruleset,
        num_players: usize,
        ranked: &[FeatureImportance],
        top_k: usize,
    ) -> io::Result<()> {
        let rows: Vec<String> = ranked
            .iter()
            .take(top_k)
            .map(|fi| {
                let gates: Vec<String> = GATE_NAMES
                    .iter()
                    .enumerate()
                    .map(|(g, name)| {
                        let w = self.weights[ACT_DIM * (g + 1) + fi.feature];
                        format!("{}: {}", json_str(name), json_round(w as f64))
                    })
                    .collect();
                format!(
                    "{{\"feature\": {}, \"importance\": {}, \"weight\": {}, \"gate_weights\": {{{}}}}}",
                    json_str(ACTION_FEATURE_NAMES[fi.feature]),
                    json_round(fi.importance),
                    json_round(self.weights[fi.feature] as f64),
                    gates.join(", ")
                )
            })
            .collect();
        let text = format!(
            "{{\n  \"ruleset\": {},\n  \"num_players\": {num_players},\n  \"top_features\": {}\n}}\n",
            json_str(ruleset.name()),
            json_rows(&rows)
        );
        write_bytes(path, text.as_bytes())
    }
}

fn best_linear(feats: &[[f32; ACT_DIM]], eff: &[f32; ACT_DIM]) -> usize {
    let scores: Vec<f32> = feats
        .iter()
        .map(|f| f.iter().zip(eff).map(|(a, b)| a * b).sum())
        .collect();
    argmax(&scores)
}

impl Bot for LinearPolicyBot {
    fn name(&self) -> &str {
        &self.label
    }

    fn choose_action(&self, state: &GameState, legal: &[Action], _rng: &mut Rng) -> Action {
        if legal.len() == 1 {
            return legal[0];
        }
        match self.decision(state, legal) {
            Err(i) => legal[i],
            Ok((feats, eff)) => legal[best_linear(&feats, &eff)],
        }
    }
}

// ---------------------------------------------------------------------------
// Antithetic OpenAI-ES core
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct EsConfig {
    pub ruleset: Ruleset,
    pub num_players: usize,
    pub generations: usize,
    /// Rounded up to an even number of antithetic candidates.
    pub population: usize,
    pub games_per_eval: usize,
    pub sigma: f64,
    pub lr: f64,
    pub lr_min: f64,
    pub weight_decay: f64,
    /// Fraction of deals played against the league instead of a mirror of the current mean.
    pub league_frac: f64,
    pub pfsp_power: f64,
    pub hall_of_fame_every: usize,
    pub hall_of_fame_size: usize,
    pub eval_every: usize,
    pub eval_games: usize,
    pub checkpoint_every: usize,
    pub num_threads: usize,
    pub seed: u64,
    pub out_dir: PathBuf,
    pub tag: String,
}

impl EsConfig {
    /// Defaults for `train_linear_es`.
    pub fn linear(ruleset: Ruleset, num_players: usize, out_dir: impl Into<PathBuf>) -> Self {
        Self {
            ruleset,
            num_players,
            generations: 200,
            population: 64,
            games_per_eval: 64,
            sigma: 0.1,
            lr: 0.03,
            lr_min: 0.005,
            weight_decay: 0.01,
            league_frac: 0.8,
            pfsp_power: 2.0,
            hall_of_fame_every: 10,
            hall_of_fame_size: 10,
            eval_every: 5,
            eval_games: 60,
            checkpoint_every: 5,
            num_threads: 4,
            seed: 42,
            out_dir: out_dir.into(),
            tag: format!("linear_{}_{}p", ruleset.name(), num_players),
        }
    }

    /// Defaults for `train_genome_league_es`. Sigma and lr are relative to each gene's scale.
    pub fn genome(ruleset: Ruleset, num_players: usize, out_dir: impl Into<PathBuf>) -> Self {
        Self {
            generations: 60,
            population: 32,
            sigma: 0.15,
            lr: 0.05,
            lr_min: 0.01,
            weight_decay: 0.0,
            hall_of_fame_every: 5,
            tag: format!("genome_{}_{}p", ruleset.name(), num_players),
            ..Self::linear(ruleset, num_players, out_dir)
        }
    }

    fn validate(&self) -> io::Result<()> {
        let ok = (2..=crate::state::MAX_PLAYERS).contains(&self.num_players)
            && self.population > 0
            && self.games_per_eval > 0
            && self.sigma > 0.0;
        if ok {
            Ok(())
        } else {
            Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid EsConfig"))
        }
    }

    fn path(&self, suffix: &str) -> PathBuf {
        self.out_dir.join(format!("{}_{suffix}", self.tag))
    }
}

#[derive(Clone, Debug)]
pub struct EsOutcome<P> {
    pub best: P,
    pub latest: P,
    /// Selected as a maximum over evaluations, so it is biased upward. Quote the held-out scores.
    pub best_validation_score: f64,
    pub best_heldout: Vec<(String, f64)>,
    pub history: Vec<String>,
}

/// Ranks mapped to `[-0.5, 0.5]`; tied scores share their average rank.
fn centered_ranks(xs: &[f64]) -> Vec<f64> {
    let mut order: Vec<usize> = (0..xs.len()).collect();
    order.sort_by(|&a, &b| xs[a].total_cmp(&xs[b]));
    let mut out = vec![0.0; xs.len()];
    let denom = xs.len().saturating_sub(1).max(1) as f64;
    let mut i = 0;
    while i < order.len() {
        let mut j = i;
        while j + 1 < order.len() && xs[order[j + 1]] == xs[order[i]] {
            j += 1;
        }
        for &k in &order[i..=j] {
            out[k] = (i + j) as f64 / 2.0 / denom - 0.5;
        }
        i = j + 1;
    }
    out
}

struct EsCheckpoint<'a> {
    generation: usize,
    latest: &'a [f32],
    best: &'a [f32],
    best_score: f64,
    league: &'a League,
    history: &'a [String],
    best_heldout: Option<&'a [(String, f64)]>,
}

impl EsCheckpoint<'_> {
    /// Fields shared by both trainers' JSON logs, without the enclosing braces.
    fn json_fields(&self, cfg: &EsConfig) -> String {
        format!(
            "  \"ruleset\": {},\n  \"num_players\": {},\n  \"seed\": {},\n  \"generation\": {},\n  \
             \"generations\": {},\n  \"best_validation_score\": {},\n  \"best_heldout_win_rates\": {},\n  \
             \"league\": {},\n  \"history\": {}",
            json_str(cfg.ruleset.name()),
            cfg.num_players,
            cfg.seed,
            self.generation,
            cfg.generations,
            json_round(self.best_score),
            self.best_heldout.map_or("null".into(), json_scores),
            self.league.json(),
            json_rows(self.history),
        )
    }
}

/// Maximizes win rate over `theta`. All candidates in a generation share the same deals, seats,
/// and opponents, so fitness differences come from the perturbation rather than card luck.
fn run_es<B: Bot + 'static>(
    cfg: &EsConfig,
    mut theta: Vec<f32>,
    make_bot: impl Fn(&[f32], &str) -> B,
    project: impl Fn(&mut [f32]),
    mut checkpoint: impl FnMut(&EsCheckpoint) -> io::Result<()>,
) -> io::Result<EsOutcome<Vec<f32>>> {
    cfg.validate()?;
    let dim = theta.len();
    let n = cfg.num_players;
    let half = cfg.population.div_ceil(2);
    let games = cfg.games_per_eval.div_ceil(n) * n;
    let mut opt = AdamW::new(dim, cfg.weight_decay as f32);
    let mut league = League::new(cfg.pfsp_power, cfg.hall_of_fame_size);
    league.add_snapshot(
        "gen_0".into(),
        Arc::new(make_bot(&theta, "gen_0")),
        theta.clone(),
    );
    let mut best = theta.clone();
    let mut best_score = f64::NEG_INFINITY;
    let mut history = Vec::new();
    let evaluate = |theta: &[f32], stream: u64| {
        evaluate_vs_fixed(
            cfg.ruleset,
            n,
            &make_bot(theta, "candidate"),
            cfg.eval_games,
            mix_seed(cfg.seed, stream, 0),
            cfg.num_threads,
        )
    };

    for gen in 0..cfg.generations {
        let started = Instant::now();
        let lr = cosine(cfg.lr, cfg.lr_min, gen as f64 / cfg.generations as f64);
        let mut rng = Rng::from_seed(mix_seed(cfg.seed, 3, gen as u64));
        let noise: Vec<Vec<f32>> = (0..half)
            .map(|_| (0..dim).map(|_| rng.next_normal() as f32).collect())
            .collect();
        let candidates: Vec<B> = (0..half * 2)
            .map(|c| {
                let sign = if c % 2 == 0 { 1.0 } else { -1.0 };
                let mut x = theta.clone();
                axpy(&mut x, sign * cfg.sigma as f32, &noise[c / 2]);
                make_bot(&x, "candidate")
            })
            .collect();
        let mean_bot = make_bot(&theta, "mean");

        // One table per deal; the candidate rotates through every seat of it.
        let tables: Vec<(u64, Vec<Option<usize>>)> = (0..games / n)
            .map(|_| {
                let vs_league = rng.next_f64() < cfg.league_frac;
                let opponents = (1..n)
                    .map(|_| vs_league.then(|| league.sample(&mut rng)))
                    .collect();
                (rng.next_u64(), opponents)
            })
            .collect();
        let winners = parallel_map(candidates.len() * games, cfg.num_threads, |job| {
            let (c, g) = (job / games, job % games);
            let (deal, opponents) = &tables[g / n];
            let mut seats: Vec<&dyn Bot> = opponents
                .iter()
                .map(|o| match o {
                    Some(i) => league.entries[*i].bot.as_ref(),
                    None => &mean_bot as &dyn Bot,
                })
                .collect();
            seats.insert(g % n, &candidates[c]);
            play_game(cfg.ruleset, &seats, *deal).winner
        });
        let fitness: Vec<f64> = winners
            .chunks(games)
            .map(|ws| {
                let total: f64 = ws
                    .iter()
                    .enumerate()
                    .map(|(g, &w)| match_score(w, g % n, n))
                    .sum();
                total / games as f64
            })
            .collect();

        league.decay();
        for (job, &winner) in winners.iter().enumerate() {
            let g = job % games;
            let opponents = &tables[g / n].1;
            if opponents.iter().all(|o| o.is_some()) {
                let mut seats = opponents.clone();
                seats.insert(g % n, None);
                league.record(&seats, winner);
            }
        }

        let ranks = centered_ranks(&fitness);
        let mut descent = vec![0.0f32; dim];
        for (k, eps) in noise.iter().enumerate() {
            let advantage = (ranks[2 * k] - ranks[2 * k + 1]) / (2.0 * half as f64 * cfg.sigma);
            axpy(&mut descent, -advantage as f32, eps);
        }
        opt.step(&mut theta, &descent, lr as f32, &[0..dim]);
        project(&mut theta);
        if theta.iter().any(|x| !x.is_finite()) {
            return Err(invalid("non-finite ES parameters"));
        }

        let done = gen + 1;
        let last = done == cfg.generations;
        if done % cfg.hall_of_fame_every.max(1) == 0 {
            let name = format!("gen_{done}");
            let bot = Arc::new(make_bot(&theta, &name));
            league.add_snapshot(name, bot, theta.clone());
        }
        let mut eval_json = "null".to_string();
        if last || done % cfg.eval_every.max(1) == 0 {
            let scores = evaluate(&theta, VALIDATION_STREAM);
            eval_json = json_scores(&scores);
            if mean_score(&scores) > best_score {
                best_score = mean_score(&scores);
                best.clone_from(&theta);
            }
        }
        let row = format!(
            "{{\"generation\": {done}, \"mean_fitness\": {}, \"max_fitness\": {}, \"lr\": {}, \
             \"games\": {}, \"secs\": {}, \"eval\": {eval_json}}}",
            json_round(fitness.iter().sum::<f64>() / fitness.len() as f64),
            json_round(fitness.iter().copied().fold(0.0, f64::max)),
            json_num(lr),
            winners.len(),
            json_round(started.elapsed().as_secs_f64()),
        );
        eprintln!("[ES {}] {row}", cfg.tag);
        history.push(row);
        if last || done % cfg.checkpoint_every.max(1) == 0 {
            checkpoint(&EsCheckpoint {
                generation: done,
                latest: &theta,
                best: &best,
                best_score,
                league: &league,
                history: &history,
                best_heldout: None,
            })?;
        }
    }

    let best_heldout = evaluate(&best, HELDOUT_STREAM);
    checkpoint(&EsCheckpoint {
        generation: cfg.generations,
        latest: &theta,
        best: &best,
        best_score,
        league: &league,
        history: &history,
        best_heldout: Some(&best_heldout),
    })?;
    Ok(EsOutcome {
        best,
        latest: theta,
        best_validation_score: best_score,
        best_heldout,
        history,
    })
}

/// Trains a `LinearPolicyBot` from `init` (default: `greedy_prior`).
///
/// Writes `<tag>_latest.mdl1`, `<tag>_best.mdl1`, `<tag>_history.json`, and, for the best
/// weights, `<tag>_importance.json`.
pub fn train_linear_es(
    cfg: &EsConfig,
    init: Option<&LinearPolicyBot>,
) -> io::Result<EsOutcome<LinearPolicyBot>> {
    let theta = match init {
        Some(b) => b.weights.clone(),
        None => LinearPolicyBot::greedy_prior("init").weights,
    };
    let make = |x: &[f32], label: &str| LinearPolicyBot::new(label, x.to_vec());
    let out = run_es(cfg, theta, make, |_| {}, |ck| {
        make(ck.latest, "latest").save_bin(&cfg.path("latest.mdl1"))?;
        make(ck.best, "best").save_bin(&cfg.path("best.mdl1"))?;
        let text = format!("{{\n{}\n}}\n", ck.json_fields(cfg));
        write_bytes(&cfg.path("history.json"), text.as_bytes())
    })?;
    let best = make(&out.best, &format!("{}_best", cfg.tag));
    let ranked = best.feature_importance(
        cfg.ruleset,
        cfg.num_players,
        cfg.eval_games,
        mix_seed(cfg.seed, HELDOUT_STREAM, 1),
        cfg.num_threads,
    );
    best.save_importance_json(
        &cfg.path("importance.json"),
        cfg.ruleset,
        cfg.num_players,
        &ranked,
        20,
    )?;
    Ok(EsOutcome {
        best,
        latest: make(&out.latest, &format!("{}_latest", cfg.tag)),
        best_validation_score: out.best_validation_score,
        best_heldout: out.best_heldout,
        history: out.history,
    })
}

// ---------------------------------------------------------------------------
// StrategyGenome co-evolution
// ---------------------------------------------------------------------------

/// Names for `StrategyGenome::to_vec` entries, in order.
pub const GENOME_FIELD_NAMES: [&str; 24] = [
    "w_complete_set",
    "w_near_complete",
    "w_partial_prop",
    "w_two_card_color_bonus",
    "w_bank_value",
    "w_bank_cap",
    "w_hand_size",
    "w_jsn_in_hand",
    "w_attack_in_hand",
    "w_building_bonus",
    "w_debt_owed_penalty",
    "w_debt_held_bonus",
    "w_opp_complete_penalty",
    "w_opp_two_sets_alarm",
    "w_opp_bank_penalty",
    "w_stealth_hold_set",
    "w_wild_in_hand",
    "w_high_rent_potential",
    "jsn_defense_threshold",
    "jsn_counter_threshold",
    "bank_action_reluctance",
    "tough_luck_prop_bias",
    "tough_luck_action_bias",
    "go_again_last_play_bonus",
];

fn genome_json(g: &StrategyGenome) -> String {
    let rows: Vec<String> = GENOME_FIELD_NAMES
        .iter()
        .zip(g.to_vec())
        .map(|(n, v)| format!("{}: {}", json_str(n), json_num(v)))
        .collect();
    format!("{{{}}}", rows.join(", "))
}

/// Reads one genome (`"best"` or `"latest"`) from a `<tag>_genome.json` checkpoint.
pub fn load_genome_json(path: &Path, which: &str) -> io::Result<StrategyGenome> {
    let text = std::fs::read_to_string(path)?;
    let key = format!("\"{which}\": {{");
    let start = text
        .find(&key)
        .ok_or_else(|| invalid(format!("no genome {which:?} in {}", path.display())))?
        + key.len();
    let body = text[start..]
        .split('}')
        .next()
        .ok_or_else(|| invalid("unterminated genome object"))?;
    let values = GENOME_FIELD_NAMES
        .iter()
        .map(|name| {
            body.split(',')
                .filter_map(|pair| pair.split_once(':'))
                .find(|(k, _)| k.trim().trim_matches('"') == *name)
                .and_then(|(_, v)| v.trim().parse::<f64>().ok())
                .ok_or_else(|| invalid(format!("missing genome field {name}")))
        })
        .collect::<io::Result<Vec<f64>>>()?;
    Ok(StrategyGenome::from_vec(&values))
}

/// Co-evolves a `StrategyGenome` against the fixed archetypes and a growing hall of fame.
///
/// Writes `<tag>_genome.json` every `checkpoint_every` generations. Pass a genome from
/// `load_genome_json` as `init` to continue an earlier run.
pub fn train_genome_league_es(
    cfg: &EsConfig,
    init: Option<&StrategyGenome>,
) -> io::Result<EsOutcome<StrategyGenome>> {
    let origin = init
        .cloned()
        .unwrap_or_else(|| match cfg.ruleset {
            Ruleset::Classic => StrategyGenome::balanced(),
            Ruleset::NoMercy => StrategyGenome::no_mercy_predator(),
        })
        .to_vec();
    // Genes span 0.4 to 44, so ES searches offsets from `origin` in units of each gene's size.
    let scale: Vec<f64> = origin.iter().map(|g| g.abs().max(0.5)).collect();
    let decode = |x: &[f32]| -> StrategyGenome {
        let genes: Vec<f64> = (0..origin.len())
            .map(|i| origin[i] + scale[i] * x[i] as f64)
            .collect();
        StrategyGenome::from_vec(&genes)
    };
    // `from_vec` clamps some genes; pull theta back so it cannot drift past a clamp.
    let project = |x: &mut [f32]| {
        for (i, g) in decode(x).to_vec().into_iter().enumerate() {
            x[i] = ((g - origin[i]) / scale[i]) as f32;
        }
    };
    let out = run_es(
        cfg,
        vec![0.0; origin.len()],
        |x, label| GenomeBot::new(label, decode(x)),
        project,
        |ck| {
            let hall: Vec<String> = ck
                .league
                .entries
                .iter()
                .filter_map(|e| Some((e, e.params.as_ref()?)))
                .map(|(e, p)| {
                    format!(
                        "{{\"name\": {}, \"genome\": {}}}",
                        json_str(&e.name),
                        genome_json(&decode(p))
                    )
                })
                .collect();
            let text = format!(
                "{{\n  \"best\": {},\n  \"latest\": {},\n  \"hall_of_fame\": {},\n{}\n}}\n",
                genome_json(&decode(ck.best)),
                genome_json(&decode(ck.latest)),
                json_rows(&hall),
                ck.json_fields(cfg)
            );
            write_bytes(&cfg.path("genome.json"), text.as_bytes())
        },
    )?;
    Ok(EsOutcome {
        best: decode(&out.best),
        latest: decode(&out.latest),
        best_validation_score: out.best_validation_score,
        best_heldout: out.best_heldout,
        history: out.history,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("md_rl_{}_{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn tiny_ppo(ruleset: Ruleset, dir: &TempDir) -> PpoConfig {
        PpoConfig {
            iterations: 2,
            episodes_per_iter: 4,
            hidden: 12,
            critic_hidden: 9,
            epochs: 2,
            minibatch: 128,
            snapshot_every: 1,
            eval_every: 1,
            eval_games: 2,
            checkpoint_every: 1,
            num_threads: 2,
            ..PpoConfig::new(ruleset, 2, &dir.0)
        }
    }

    fn tiny_es(cfg: EsConfig) -> EsConfig {
        EsConfig {
            generations: 2,
            population: 4,
            games_per_eval: 2,
            hall_of_fame_every: 1,
            eval_games: 2,
            num_threads: 2,
            ..cfg
        }
    }

    fn bits(xs: &[f32]) -> Vec<u32> {
        xs.iter().map(|x| x.to_bits()).collect()
    }

    fn self_play_episode(net: &PolicyValueMlp, ruleset: Ruleset, seed: u64) -> Episode {
        let cfg = PpoConfig::new(ruleset, 2, "unused");
        let plan = GamePlan {
            seats: vec![None; 2],
            seed,
        };
        play_training_game(net, &League::new(2.0, 4), &plan, &cfg, 0.3)
    }

    #[test]
    fn backprop_matches_finite_differences() {
        for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
            let mut rng = Rng::from_seed(7);
            let net = PolicyValueMlp::new_random(16, 11, &mut rng);
            let mut ep = self_play_episode(&net, ruleset, 5);
            // Move the old log-probs so both the active and the clipped surrogate branches occur.
            for (i, d) in ep.decisions.iter_mut().enumerate() {
                d.log_prob += [0.0, 0.5, -0.5][i % 3];
            }
            let episodes = [ep];
            let batch: Vec<(u32, u32)> = (0..episodes[0].decisions.len().min(40))
                .map(|d| (0, d as u32))
                .collect();
            let ent = 0.05f32;
            let loss = |params: Vec<f32>| -> f64 {
                let net = PolicyValueMlp {
                    layout: net.layout,
                    params,
                };
                let (_, s) = minibatch_grad(&net, &episodes, &batch, 0.2, ent, 1);
                s.mean(s.policy + s.value - ent as f64 * s.entropy)
            };
            let (grad, stats) = minibatch_grad(&net, &episodes, &batch, 0.2, ent, 1);
            assert!(stats.clipped > 0.0 && stats.clipped < stats.samples);
            assert!(grad.iter().all(|g| g.is_finite()));

            let l = net.layout;
            for block in [
                0..OBS_DIM * l.h,
                OBS_DIM * l.h..l.a_b1(),
                l.a_b1()..l.a_w2(),
                l.a_w2()..l.a_b2(),
                l.c_w1()..l.c_b1(),
                l.c_b1()..l.c_w2(),
                l.c_w2()..l.c_b2(),
                l.c_b2()..l.len(),
            ] {
                let norm = grad[block.clone()]
                    .iter()
                    .map(|&g| (g as f64).powi(2))
                    .sum::<f64>()
                    .sqrt();
                assert!(norm > 1e-6, "no gradient reached {block:?}");
                let step = 5e-4;
                let shifted = |sign: f64| {
                    let mut p = net.params.clone();
                    for i in block.clone() {
                        p[i] += (sign * step * grad[i] as f64 / norm) as f32;
                    }
                    loss(p)
                };
                let numeric = (shifted(1.0) - shifted(-1.0)) / (2.0 * step);
                assert!(
                    (numeric - norm).abs() < 0.03 * norm + 1e-4,
                    "{ruleset:?} {block:?}: numeric {numeric} vs analytic {norm}"
                );
            }
        }
    }

    #[test]
    fn shaped_returns_telescope_to_outcome_minus_potential() {
        let net = PolicyValueMlp::new_random(8, 8, &mut Rng::from_seed(1));
        let mut ep = self_play_episode(&net, Ruleset::NoMercy, 11);
        let winner = ep.winner;
        compute_gae(&mut ep.decisions, winner, 1.0, 1.0, 0.3);
        for d in &ep.decisions {
            let outcome = winner.map_or(0.0, |w| if w == d.seat as usize { 1.0 } else { -1.0 });
            assert!((d.ret - (outcome - 0.3 * d.phi)).abs() < 1e-4);
        }
    }

    #[test]
    fn mdn1_round_trip_is_bit_exact_and_plays_identically() {
        let dir = TempDir::new("mdn1");
        let mut rng = Rng::from_seed(3);
        let net = PolicyValueMlp::new_random(20, 8, &mut rng);
        let path = dir.0.join("net.mdn1");
        net.save_mdn1(&path).unwrap();
        let loaded = PolicyValueMlp::load_mdn1(&path, 8, &mut rng).unwrap();
        let actor = net.layout.c_w1();
        assert_eq!(bits(&net.params[..actor]), bits(&loaded.params[..actor]));
        let again = dir.0.join("again.mdn1");
        loaded.save_mdn1(&again).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), std::fs::read(&again).unwrap());

        let bot = MlpPolicyBot::load_bin("bot", &path).unwrap();
        let mut state = GameState::new(Ruleset::NoMercy, 3, 9);
        let mut scratch = Scratch::default();
        let mut compared = 0;
        while !state.is_terminal() && compared < 60 {
            let legal = state.legal_actions();
            let p = state.decision_player();
            let mut store = SparseStore::default();
            if let Encoded::Rows(row) = store.encode(&state, p, &legal) {
                net.forward_actor(&store, row, legal.len(), &mut scratch);
                let mut obs = [0.0; OBS_DIM];
                let mut act = [0.0; ACT_DIM];
                encode_obs(&state, p, &mut obs);
                for (i, &a) in legal.iter().enumerate() {
                    encode_action(&state, p, a, &mut act);
                    assert!((bot.score(&obs, &act) - scratch.logits[i]).abs() < 1e-5);
                }
                compared += 1;
            }
            state.step(legal[rng.gen_range(legal.len())]);
        }
        assert!(compared > 10);
    }

    #[test]
    fn ppo_trains_checkpoints_and_resumes_for_both_rulesets() {
        for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
            let dir = TempDir::new(&format!("ppo_{}", ruleset.name()));
            let cfg = tiny_ppo(ruleset, &dir);
            let start = PpoState::fresh(&cfg).unwrap().net;
            let out = train_ppo_rust(&cfg).unwrap();
            assert!(out.latest.params.iter().all(|p| p.is_finite()));
            let actor = start.layout.c_w1();
            assert_ne!(start.params[..actor], out.latest.params[..actor]);
            assert_ne!(start.params[actor..], out.latest.params[actor..]);
            assert_eq!(out.history.len(), 2);

            let saved = MlpPolicyBot::load_bin("x", &cfg.path("latest.mdn1")).unwrap();
            assert_eq!(bits(&saved.w1), bits(&out.latest.to_bot("x").w1));
            assert!(cfg.path("best.mdn1").exists());
            let log = std::fs::read_to_string(cfg.path("history.json")).unwrap();
            assert!(log.contains("\"iter\": 2") && log.contains("snapshot_2"));

            let same = train_ppo_rust(&cfg).unwrap();
            assert_eq!(same.latest, out.latest);
            assert_eq!(same.history, out.history);
            let more = PpoConfig {
                iterations: 3,
                ..cfg.clone()
            };
            let longer = train_ppo_rust(&more).unwrap();
            assert_eq!(longer.history.len(), 3);
            assert_ne!(longer.latest, out.latest);
        }
    }

    #[test]
    fn ppo_is_independent_of_thread_count() {
        let (a, b) = (TempDir::new("threads1"), TempDir::new("threads3"));
        let run = |dir: &TempDir, num_threads| {
            let cfg = PpoConfig {
                num_threads,
                iterations: 1,
                ..tiny_ppo(Ruleset::Classic, dir)
            };
            train_ppo_rust(&cfg).unwrap().latest
        };
        assert_eq!(bits(&run(&a, 1).params), bits(&run(&b, 3).params));
    }

    #[test]
    fn league_favors_opponents_that_beat_the_learner() {
        let mut league = League::new(2.0, 2);
        for _ in 0..20 {
            league.record(&[None, Some(0)], Some(0));
            league.record(&[None, Some(1)], Some(1));
        }
        let mut rng = Rng::from_seed(1);
        let mut hits = [0; 2];
        for _ in 0..2000 {
            let i = league.sample(&mut rng);
            if i < 2 {
                hits[i] += 1;
            }
        }
        assert!(hits[0] > 0 && hits[1] > 5 * hits[0], "{hits:?}");
    }

    #[test]
    fn linear_es_updates_and_round_trips() {
        for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
            let dir = TempDir::new(&format!("linear_{}", ruleset.name()));
            let cfg = tiny_es(EsConfig::linear(ruleset, 2, &dir.0));
            let out = train_linear_es(&cfg, None).unwrap();
            assert_ne!(out.latest.weights, LinearPolicyBot::greedy_prior("p").weights);
            let loaded = LinearPolicyBot::load_bin("x", &cfg.path("latest.mdl1")).unwrap();
            assert_eq!(bits(&loaded.weights), bits(&out.latest.weights));
            let imp = std::fs::read_to_string(cfg.path("importance.json")).unwrap();
            assert_eq!(imp.matches("\"feature\"").count(), 20);
        }
    }

    #[test]
    fn genome_league_es_checkpoints_and_reloads() {
        let dir = TempDir::new("genome");
        let cfg = tiny_es(EsConfig::genome(Ruleset::NoMercy, 3, &dir.0));
        let out = train_genome_league_es(&cfg, None).unwrap();
        assert_ne!(out.latest.to_vec(), StrategyGenome::no_mercy_predator().to_vec());
        for (which, genome) in [("best", &out.best), ("latest", &out.latest)] {
            let loaded = load_genome_json(&cfg.path("genome.json"), which).unwrap();
            assert_eq!(loaded.to_vec(), genome.to_vec());
        }
        let text = std::fs::read_to_string(cfg.path("genome.json")).unwrap();
        assert!(text.contains("\"name\": \"gen_2\""));
    }

    #[test]
    fn ppo_strong_pool_and_warm_start_work_cleanly() {
        let dir = TempDir::new("ppo_strong");
        let init_path = dir.0.join("init_v1.mdn1");
        let init_net = PolicyValueMlp::new_random(12, 12, &mut Rng::from_seed(99));
        init_net.save_mdn1(&init_path).unwrap();

        let cfg = PpoConfig {
            iterations: 2,
            episodes_per_iter: 4,
            hidden: 12,
            critic_hidden: 16,
            epochs: 2,
            minibatch: 128,
            strong_pool: true,
            init_actor: Some(init_path),
            critic_warmup_iters: 1,
            snapshot_every: 1,
            eval_every: 1,
            eval_games: 2,
            checkpoint_every: 1,
            num_threads: 2,
            ..PpoConfig::new(Ruleset::NoMercy, 2, &dir.0)
        };
        let out = train_ppo_rust(&cfg).unwrap();
        assert!(out.latest.params.iter().all(|p| p.is_finite()));
        assert_eq!(out.latest.hidden(), 12);
        assert_eq!(out.latest.critic_hidden(), 16);
        assert!(out.best_heldout.iter().any(|(n, _)| n == "turn_beam_3"));
        assert!(out.best_heldout.iter().any(|(n, _)| n == "grandmaster_fast"));
        let log = std::fs::read_to_string(cfg.path("history.json")).unwrap();
        assert!(log.contains("\"name\": \"turn_beam_3\""));
        assert!(log.contains("\"name\": \"grandmaster_fast\""));
        assert!(log.contains("\"name\": \"init_actor\""));
    }

    #[test]
    fn centered_ranks_average_ties() {
        assert_eq!(centered_ranks(&[1.0, 0.0, 1.0]), vec![0.25, -0.5, 0.25]);
    }
}
