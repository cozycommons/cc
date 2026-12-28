//! Pure-Rust AlphaZero Teacher-Distillation -> PPO Self-Play pipeline.
//!
//! - Stage 1: Generates a deterministic teacher dataset by playing `ApexBot(sims)` and
//!   `GrandmasterBot` against each other and against mixed strong heuristic/beam opponents,
//!   recording `(obs, legal_action_feats, teacher_action_idx, outcome)` at every decision point.
//! - Stage 2: Trains a `PolicyValueMlp` (`MDN1`-compatible) with AdamW using label-smoothed
//!   cross-entropy policy distillation + value MSE, tracking train/val CE, MSE, and top-1
//!   agreement with `ApexBot` and `GrandmasterBot`.
//! - Stage 3: Warm-starts `train_ppo_rust` from the distilled `.mdn1` checkpoint via
//!   `PpoConfig::init_actor` so self-play + PFSP RL improves beyond the teacher.

use crate::apex::ApexBot;
use crate::bots::{Bot, GenomeBot, GreedyBot, StrategyGenome, TurnBeamBot};
use crate::cards::Ruleset;
use crate::features::OBS_DIM;
use crate::rl_trainer::{
    argmax, axpy, clip_grad_norm, cosine, evaluate_vs_fixed, invalid, json_num, json_round,
    json_rows, json_scores, json_str, log_softmax, mean_score, mix_seed, parallel_map,
    train_ppo_rust, write_bytes, AdamW, Encoded, PolicyValueMlp, PpoConfig, PpoOutcome, Scratch,
    SparseStore, GRAD_SHARD, MAX_GAME_STEPS,
};
use crate::rng::Rng;
use crate::search_pro::GrandmasterBot;
use crate::state::{GameState, MAX_PLAYERS};
use std::io;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

const TEACHER_STREAM: u64 = 0x5445_4143;
const DISTILL_STREAM: u64 = 0x4449_5354;
const DISTILL_EVAL_STREAM: u64 = 0x4445_564C;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TeacherKind {
    Apex,
    Grandmaster,
}

#[derive(Clone, Debug)]
pub struct DistillConfig {
    pub ruleset: Ruleset,
    pub num_players: usize,
    pub teacher_games: usize,
    pub apex_sims: usize,
    pub distill_epochs: usize,
    pub minibatch: usize,
    pub hidden: usize,
    pub critic_hidden: usize,
    pub lr: f64,
    pub lr_min: f64,
    pub weight_decay: f64,
    pub max_grad_norm: f64,
    pub label_smoothing: f64,
    pub value_coef: f64,
    pub val_frac: f64,
    pub ppo_iterations: usize,
    pub ppo_episodes_per_iter: usize,
    pub ppo_lr: f64,
    pub ppo_lr_min: f64,
    pub ppo_shaping: f64,
    pub ppo_eval_games: usize,
    pub num_threads: usize,
    pub seed: u64,
    pub out_dir: PathBuf,
    pub tag: String,
}

impl DistillConfig {
    pub fn new(ruleset: Ruleset, num_players: usize, out_dir: impl Into<PathBuf>) -> Self {
        Self {
            ruleset,
            num_players,
            teacher_games: 800,
            apex_sims: 24,
            distill_epochs: 20,
            minibatch: 256,
            hidden: 192,
            critic_hidden: 192,
            lr: 2.2e-3,
            lr_min: 1.5e-4,
            weight_decay: 2e-3,
            max_grad_norm: 1.0,
            label_smoothing: 0.08,
            value_coef: 0.5,
            val_frac: 0.1,
            ppo_iterations: 140,
            ppo_episodes_per_iter: 256,
            ppo_lr: 3.5e-4,
            ppo_lr_min: 3.5e-5,
            ppo_shaping: 0.25,
            ppo_eval_games: 80,
            num_threads: 4,
            seed: 20_261_225,
            out_dir: out_dir.into(),
            tag: format!("az_distill_{}_{}p", ruleset.name(), num_players),
        }
    }

    fn validate(&self) -> io::Result<()> {
        let ok = (2..=MAX_PLAYERS).contains(&self.num_players)
            && self.teacher_games > 0
            && self.distill_epochs > 0
            && self.minibatch > 0
            && self.hidden > 0
            && self.critic_hidden > 0
            && (0.0..0.5).contains(&self.label_smoothing);
        if ok {
            Ok(())
        } else {
            Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid DistillConfig",
            ))
        }
    }

    pub fn path(&self, suffix: &str) -> PathBuf {
        self.out_dir.join(format!("{}_{suffix}", self.tag))
    }
}

#[derive(Clone, Copy, Debug)]
pub struct TeacherSample {
    pub obs_row: u32,
    pub n_actions: u32,
    pub teacher_action_idx: u32,
    pub outcome: f32,
    pub teacher: TeacherKind,
}

#[derive(Default)]
pub struct TeacherEpisode {
    pub(crate) store: SparseStore,
    pub samples: Vec<TeacherSample>,
    pub winner: Option<usize>,
    pub turns: u32,
    pub is_val: bool,
}

pub struct TeacherDataset {
    pub episodes: Vec<TeacherEpisode>,
    pub train_indices: Vec<(u32, u32)>,
    pub val_indices: Vec<(u32, u32)>,
    pub apex_samples: usize,
    pub gm_samples: usize,
    pub generation_secs: f64,
}

impl TeacherDataset {
    pub fn total_samples(&self) -> usize {
        self.train_indices.len() + self.val_indices.len()
    }
}

// ---------------------------------------------------------------------------
// Stage 1: Teacher data generation
// ---------------------------------------------------------------------------

fn strong_opponent_pool(ruleset: Ruleset) -> Vec<Arc<dyn Bot>> {
    let strong_genome = if ruleset == Ruleset::NoMercy {
        StrategyGenome::no_mercy_predator()
    } else {
        StrategyGenome::balanced()
    };
    vec![
        Arc::new(TurnBeamBot::new("beam_strong", strong_genome, 4)),
        Arc::new(TurnBeamBot::new(
            "beam_rush",
            StrategyGenome::rush_builder(),
            4,
        )),
        Arc::new(GenomeBot::new(
            "no_mercy_predator",
            StrategyGenome::no_mercy_predator(),
        )),
        Arc::new(GenomeBot::new("balanced", StrategyGenome::balanced())),
        Arc::new(GenomeBot::new(
            "rush_builder",
            StrategyGenome::rush_builder(),
        )),
        Arc::new(GenomeBot::new(
            "fortress_banker",
            StrategyGenome::fortress_banker(),
        )),
        Arc::new(GenomeBot::new(
            "stealth_ambush",
            StrategyGenome::stealth_ambush(),
        )),
        Arc::new(GreedyBot),
    ]
}

#[derive(Clone, Copy)]
enum SeatRole {
    Teacher(TeacherKind),
    Opponent(usize),
}

fn plan_teacher_seats(
    game_idx: usize,
    num_players: usize,
    num_opponents: usize,
    rng: &mut Rng,
) -> Vec<SeatRole> {
    let mut seats = vec![SeatRole::Opponent(0); num_players];
    let cycle = game_idx % 5;
    let rot = (game_idx / 5) % num_players;
    match cycle {
        0 => {
            // Pure Apex teacher self-play (all seats recorded).
            for s in &mut seats {
                *s = SeatRole::Teacher(TeacherKind::Apex);
            }
        }
        1 => {
            // Apex vs Grandmaster teacher showdown (all seats recorded).
            for (s, role) in seats.iter_mut().enumerate() {
                let is_apex = (s + rot) % 2 == 0;
                *role = SeatRole::Teacher(if is_apex {
                    TeacherKind::Apex
                } else {
                    TeacherKind::Grandmaster
                });
            }
        }
        2 => {
            // Grandmaster self-play (all seats recorded).
            for s in &mut seats {
                *s = SeatRole::Teacher(TeacherKind::Grandmaster);
            }
        }
        3 => {
            // Apex vs mixed strong opponents.
            for (s, role) in seats.iter_mut().enumerate() {
                *role = if s == rot {
                    SeatRole::Teacher(TeacherKind::Apex)
                } else {
                    SeatRole::Opponent(rng.gen_range(num_opponents))
                };
            }
        }
        _ => {
            // Grandmaster vs mixed strong opponents.
            for (s, role) in seats.iter_mut().enumerate() {
                *role = if s == rot {
                    SeatRole::Teacher(TeacherKind::Grandmaster)
                } else {
                    SeatRole::Opponent(rng.gen_range(num_opponents))
                };
            }
        }
    }
    seats
}

fn play_teacher_game(
    ruleset: Ruleset,
    seats: &[SeatRole],
    apex: &ApexBot,
    gm: &GrandmasterBot,
    opponents: &[Arc<dyn Bot>],
    deal_seed: u64,
    is_val: bool,
) -> TeacherEpisode {
    let num_players = seats.len();
    let mut state = GameState::new(ruleset, num_players, deal_seed);
    let mut rngs: Vec<Rng> = (0..num_players)
        .map(|s| Rng::from_seed(mix_seed(deal_seed, 1, s as u64)))
        .collect();
    let mut ep = TeacherEpisode {
        is_val,
        ..TeacherEpisode::default()
    };
    let mut sample_seats: Vec<u8> = Vec::new();
    let mut env_steps = 0u32;

    while !state.is_terminal() && env_steps < MAX_GAME_STEPS {
        let legal = state.legal_actions();
        if legal.is_empty() {
            break;
        }
        env_steps += 1;
        let p = state.decision_player();
        let action = if legal.len() == 1 {
            legal[0]
        } else {
            match seats[p] {
                SeatRole::Opponent(o) => opponents[o].choose_action(&state, &legal, &mut rngs[p]),
                SeatRole::Teacher(kind) => {
                    let chosen = match kind {
                        TeacherKind::Apex => apex.choose_action(&state, &legal, &mut rngs[p]),
                        TeacherKind::Grandmaster => gm.choose_action(&state, &legal, &mut rngs[p]),
                    };
                    if let Encoded::Rows(obs_row) = ep.store.encode(&state, p, &legal) {
                        if let Some(idx) = legal.iter().position(|&a| a == chosen) {
                            ep.samples.push(TeacherSample {
                                obs_row: obs_row as u32,
                                n_actions: legal.len() as u32,
                                teacher_action_idx: idx as u32,
                                outcome: 0.0,
                                teacher: kind,
                            });
                            sample_seats.push(p as u8);
                        }
                    }
                    chosen
                }
            }
        };
        state.step(action);
    }

    ep.winner = state.winner;
    ep.turns = state.turn_number;
    for (sample, seat) in ep.samples.iter_mut().zip(sample_seats) {
        sample.outcome = match ep.winner {
            Some(w) if w == seat as usize => 1.0,
            Some(_) => -1.0,
            None => 0.0,
        };
    }
    ep
}

/// Stage 1: Plays `cfg.teacher_games` games on `cfg.num_threads` threads and records all
/// non-forced, non-trivial teacher decisions along with exact terminal outcomes.
pub fn generate_teacher_dataset(cfg: &DistillConfig) -> TeacherDataset {
    let started = Instant::now();
    let apex = ApexBot::new(format!("teacher_apex_{}", cfg.apex_sims), cfg.apex_sims);
    let gm = GrandmasterBot::new("teacher_gm");
    let opponents = strong_opponent_pool(cfg.ruleset);
    let val_block_stride = if cfg.val_frac > 0.0 && cfg.teacher_games >= 10 {
        let total_blocks = (cfg.teacher_games / 5).max(2);
        ((1.0 / cfg.val_frac.clamp(0.01, 0.5)).round() as usize).clamp(2, total_blocks)
    } else {
        usize::MAX
    };

    let episodes = parallel_map(cfg.teacher_games, cfg.num_threads, |g| {
        let mut rng = Rng::from_seed(mix_seed(cfg.seed, TEACHER_STREAM, g as u64));
        let seats = plan_teacher_seats(g, cfg.num_players, opponents.len(), &mut rng);
        let deal_seed = rng.next_u64();
        let is_val = if val_block_stride != usize::MAX {
            (g / 5) % val_block_stride == val_block_stride - 1
        } else {
            cfg.val_frac > 0.0 && cfg.teacher_games >= 2 && g == 1
        };
        play_teacher_game(
            cfg.ruleset,
            &seats,
            &apex,
            &gm,
            &opponents,
            deal_seed,
            is_val,
        )
    });

    let mut train_indices = Vec::new();
    let mut val_indices = Vec::new();
    let mut apex_samples = 0usize;
    let mut gm_samples = 0usize;
    for (e, ep) in episodes.iter().enumerate() {
        let target = if ep.is_val {
            &mut val_indices
        } else {
            &mut train_indices
        };
        for (s, sample) in ep.samples.iter().enumerate() {
            target.push((e as u32, s as u32));
            match sample.teacher {
                TeacherKind::Apex => apex_samples += 1,
                TeacherKind::Grandmaster => gm_samples += 1,
            }
        }
    }

    TeacherDataset {
        episodes,
        train_indices,
        val_indices,
        apex_samples,
        gm_samples,
        generation_secs: started.elapsed().as_secs_f64(),
    }
}

// ---------------------------------------------------------------------------
// Stage 2: Supervised cross-entropy + value MSE distillation
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default)]
pub struct DistillMetrics {
    pub ce_loss: f64,
    pub value_mse: f64,
    pub total_loss: f64,
    pub top1_acc: f64,
    pub top1_apex: f64,
    pub top1_gm: f64,
    pub entropy: f64,
    pub samples: usize,
}

#[derive(Clone, Copy, Debug, Default)]
struct DistillAccum {
    ce_sum: f64,
    value_sq_sum: f64,
    entropy_sum: f64,
    top1_hits: usize,
    apex_hits: usize,
    apex_total: usize,
    gm_hits: usize,
    gm_total: usize,
    samples: usize,
}

impl DistillAccum {
    fn add(&mut self, o: &Self) {
        self.ce_sum += o.ce_sum;
        self.value_sq_sum += o.value_sq_sum;
        self.entropy_sum += o.entropy_sum;
        self.top1_hits += o.top1_hits;
        self.apex_hits += o.apex_hits;
        self.apex_total += o.apex_total;
        self.gm_hits += o.gm_hits;
        self.gm_total += o.gm_total;
        self.samples += o.samples;
    }

    fn finish(self, value_coef: f64) -> DistillMetrics {
        let n = self.samples.max(1) as f64;
        let ce = self.ce_sum / n;
        let mse = self.value_sq_sum / n;
        DistillMetrics {
            ce_loss: ce,
            value_mse: mse,
            total_loss: ce + 0.5 * value_coef * mse,
            top1_acc: self.top1_hits as f64 / n,
            top1_apex: if self.apex_total > 0 {
                self.apex_hits as f64 / self.apex_total as f64
            } else {
                0.0
            },
            top1_gm: if self.gm_total > 0 {
                self.gm_hits as f64 / self.gm_total as f64
            } else {
                0.0
            },
            entropy: self.entropy_sum / n,
            samples: self.samples,
        }
    }
}

/// Accumulates one supervised sample's gradient of
/// `CE_smooth(logits, target) + 0.5 * value_coef * (V - outcome)^2`, scaled by `scale`.
#[allow(clippy::too_many_arguments)]
fn accumulate_supervised_sample(
    net: &PolicyValueMlp,
    store: &SparseStore,
    sample: &TeacherSample,
    label_smoothing: f32,
    value_coef: f32,
    scale: f32,
    s: &mut Scratch,
    grad: Option<&mut [f32]>,
    acc: &mut DistillAccum,
) {
    let l = net.layout;
    let row = sample.obs_row as usize;
    let n = sample.n_actions as usize;
    let target = sample.teacher_action_idx as usize;

    net.forward_actor(store, row, n, s);
    log_softmax(&s.logits, &mut s.log_probs);

    let pred = argmax(&s.logits);
    let hit = pred == target;
    let eps = if n > 1 { label_smoothing } else { 0.0 };
    let smooth_uniform = eps / n as f32;
    let pi_weight = if grad.is_some() {
        if sample.outcome > 0.5 {
            1.25f64
        } else if sample.outcome < -0.5 {
            0.75f64
        } else {
            1.0f64
        }
    } else {
        1.0f64
    };
    let mut ce = 0.0f64;
    let mut ent = 0.0f64;
    for a in 0..n {
        let lp = s.log_probs[a];
        let prob = lp.exp();
        let q = smooth_uniform + if a == target { 1.0 - eps } else { 0.0 };
        ce -= pi_weight * q as f64 * lp as f64;
        ent -= prob as f64 * lp as f64;
    }

    let v = net.forward_critic(store, row, s);
    let err = v - sample.outcome;

    acc.ce_sum += ce;
    acc.value_sq_sum += (err as f64).powi(2);
    acc.entropy_sum += ent;
    acc.samples += 1;
    if hit {
        acc.top1_hits += 1;
    }
    match sample.teacher {
        TeacherKind::Apex => {
            acc.apex_total += 1;
            if hit {
                acc.apex_hits += 1;
            }
        }
        TeacherKind::Grandmaster => {
            acc.gm_total += 1;
            if hit {
                acc.gm_hits += 1;
            }
        }
    }

    let Some(grad) = grad else {
        return;
    };

    // Actor backprop: outcome-weighted dCE/dlogit[a] = weight * (prob[a] - q[a]).
    // Winning teacher trajectories get 1.25x weight, losing get 0.75x (1.0 when unweighted).
    let pi_weight = if sample.outcome > 0.5 {
        1.25f32
    } else if sample.outcome < -0.5 {
        0.75f32
    } else {
        1.0f32
    };
    let w2 = &net.params[l.a_w2()..l.a_b2()];
    s.obs_delta.clear();
    s.obs_delta.resize(l.h, 0.0);
    s.delta.resize(l.h, 0.0);
    for a in 0..n {
        let prob = s.log_probs[a].exp();
        let q = smooth_uniform + if a == target { 1.0 - eps } else { 0.0 };
        let d_logit = scale * pi_weight * (prob - q);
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
        for (j, val) in store.row(row + 1 + a) {
            let i = OBS_DIM + j;
            axpy(&mut grad[i * l.h..(i + 1) * l.h], val, &s.delta);
        }
        axpy(&mut s.obs_delta, 1.0, &s.delta);
    }
    for (i, val) in store.row(row) {
        axpy(&mut grad[i * l.h..(i + 1) * l.h], val, &s.obs_delta);
    }
    axpy(&mut grad[l.a_b1()..l.a_w2()], 1.0, &s.obs_delta);

    // Critic backprop: d(0.5 * value_coef * (v - outcome)^2)/dv = value_coef * err.
    let d_v = scale * value_coef * err;
    let cw2 = &net.params[l.c_w2()..l.c_b2()];
    s.delta.resize(l.hc, 0.0);
    for ((g, &z), (dl, &w)) in grad[l.c_w2()..l.c_b2()]
        .iter_mut()
        .zip(&s.z_critic)
        .zip(s.delta.iter_mut().zip(cw2))
    {
        *g += d_v * z.max(0.0);
        *dl = if z > 0.0 { d_v * w } else { 0.0 };
    }
    grad[l.c_b2()] += d_v;
    for (i, val) in store.row(row) {
        let o = l.c_w1() + i * l.hc;
        axpy(&mut grad[o..o + l.hc], val, &s.delta);
    }
    axpy(&mut grad[l.c_b1()..l.c_w2()], 1.0, &s.delta);
}

fn supervised_minibatch_grad(
    net: &PolicyValueMlp,
    episodes: &[TeacherEpisode],
    batch: &[(u32, u32)],
    label_smoothing: f32,
    value_coef: f32,
    threads: usize,
) -> (Vec<f32>, DistillAccum) {
    let scale = 1.0 / batch.len().max(1) as f32;
    let shards = parallel_map(batch.len().div_ceil(GRAD_SHARD), threads, |i| {
        let end = ((i + 1) * GRAD_SHARD).min(batch.len());
        let mut grad = vec![0.0f32; net.params.len()];
        let mut acc = DistillAccum::default();
        let mut scratch = Scratch::default();
        for &(e, s) in &batch[i * GRAD_SHARD..end] {
            let ep = &episodes[e as usize];
            accumulate_supervised_sample(
                net,
                &ep.store,
                &ep.samples[s as usize],
                label_smoothing,
                value_coef,
                scale,
                &mut scratch,
                Some(&mut grad),
                &mut acc,
            );
        }
        (grad, acc)
    });
    let mut grad = vec![0.0f32; net.params.len()];
    let mut acc = DistillAccum::default();
    for (g, a) in &shards {
        axpy(&mut grad, 1.0, g);
        acc.add(a);
    }
    (grad, acc)
}

pub fn evaluate_distill_split(
    net: &PolicyValueMlp,
    episodes: &[TeacherEpisode],
    indices: &[(u32, u32)],
    label_smoothing: f64,
    value_coef: f64,
    threads: usize,
) -> DistillMetrics {
    if indices.is_empty() {
        return DistillMetrics::default();
    }
    let shards = parallel_map(indices.len().div_ceil(GRAD_SHARD), threads, |i| {
        let end = ((i + 1) * GRAD_SHARD).min(indices.len());
        let mut acc = DistillAccum::default();
        let mut scratch = Scratch::default();
        for &(e, s) in &indices[i * GRAD_SHARD..end] {
            let ep = &episodes[e as usize];
            accumulate_supervised_sample(
                net,
                &ep.store,
                &ep.samples[s as usize],
                label_smoothing as f32,
                value_coef as f32,
                0.0,
                &mut scratch,
                None,
                &mut acc,
            );
        }
        acc
    });
    let mut total = DistillAccum::default();
    for a in &shards {
        total.add(a);
    }
    total.finish(value_coef)
}

#[derive(Clone, Debug)]
pub struct DistillEpochRow {
    pub epoch: usize,
    pub lr: f64,
    pub train: DistillMetrics,
    pub val: DistillMetrics,
    pub secs: f64,
}

#[derive(Clone, Debug)]
pub struct DistillOutcome {
    pub best_net: PolicyValueMlp,
    pub latest_net: PolicyValueMlp,
    pub initial_train: DistillMetrics,
    pub initial_val: DistillMetrics,
    pub best_epoch: usize,
    pub best_val: DistillMetrics,
    pub final_train: DistillMetrics,
    pub epochs: Vec<DistillEpochRow>,
    pub distilled_path: PathBuf,
    pub fixed_win_rates: Vec<(String, f64)>,
    pub distill_secs: f64,
}

fn epoch_row_json(row: &DistillEpochRow) -> String {
    format!(
        "{{\"epoch\": {}, \"lr\": {}, \"train_ce\": {}, \"train_value_mse\": {}, \
         \"train_top1\": {}, \"val_ce\": {}, \"val_value_mse\": {}, \"val_top1\": {}, \
         \"val_top1_apex\": {}, \"val_top1_gm\": {}, \"val_entropy\": {}, \"secs\": {}}}",
        row.epoch,
        json_num(row.lr),
        json_round(row.train.ce_loss),
        json_round(row.train.value_mse),
        json_round(row.train.top1_acc),
        json_round(row.val.ce_loss),
        json_round(row.val.value_mse),
        json_round(row.val.top1_acc),
        json_round(row.val.top1_apex),
        json_round(row.val.top1_gm),
        json_round(row.val.entropy),
        json_round(row.secs),
    )
}

/// Stage 2: Supervised cross-entropy + value MSE distillation of `PolicyValueMlp`.
pub fn distill_policy_value(
    cfg: &DistillConfig,
    dataset: &TeacherDataset,
) -> io::Result<DistillOutcome> {
    cfg.validate()?;
    if dataset.train_indices.is_empty() {
        return Err(invalid("teacher dataset has zero training samples"));
    }
    let started = Instant::now();
    let mut rng = Rng::from_seed(mix_seed(cfg.seed, DISTILL_STREAM, 0));
    let mut net = PolicyValueMlp::new_random(cfg.hidden, cfg.critic_hidden, &mut rng);
    let mut opt = AdamW::new(net.params.len(), cfg.weight_decay as f32);
    let actor_len = net.layout.c_w1();
    let decayed = net.layout.decayed();

    let initial_train = evaluate_distill_split(
        &net,
        &dataset.episodes,
        &dataset.train_indices,
        cfg.label_smoothing,
        cfg.value_coef,
        cfg.num_threads,
    );
    let initial_val = if dataset.val_indices.is_empty() {
        initial_train
    } else {
        evaluate_distill_split(
            &net,
            &dataset.episodes,
            &dataset.val_indices,
            cfg.label_smoothing,
            cfg.value_coef,
            cfg.num_threads,
        )
    };

    let mut order = dataset.train_indices.clone();
    let mut best_net = net.clone();
    let mut best_epoch = 0usize;
    let mut best_val = initial_val;
    let mut best_metric = initial_val.ce_loss;
    let mut epochs = Vec::with_capacity(cfg.distill_epochs);
    let mut final_train = initial_train;

    for ep in 0..cfg.distill_epochs {
        let ep_start = Instant::now();
        let progress = ep as f64 / cfg.distill_epochs.max(1) as f64;
        let lr = cosine(cfg.lr, cfg.lr_min, progress);
        rng.shuffle(&mut order);

        let mut train_acc = DistillAccum::default();
        for batch in order.chunks(cfg.minibatch) {
            let (mut grad, acc) = supervised_minibatch_grad(
                &net,
                &dataset.episodes,
                batch,
                cfg.label_smoothing as f32,
                cfg.value_coef as f32,
                cfg.num_threads,
            );
            let (actor, critic) = grad.split_at_mut(actor_len);
            let a_norm = clip_grad_norm(actor, cfg.max_grad_norm);
            let c_norm = clip_grad_norm(critic, cfg.max_grad_norm);
            if !(a_norm.is_finite() && c_norm.is_finite()) {
                return Err(invalid("non-finite distillation gradient"));
            }
            opt.step(&mut net.params, &grad, lr as f32, &decayed);
            train_acc.add(&acc);
        }

        let train_metrics = train_acc.finish(cfg.value_coef);
        let val_metrics = if dataset.val_indices.is_empty() {
            train_metrics
        } else {
            evaluate_distill_split(
                &net,
                &dataset.episodes,
                &dataset.val_indices,
                cfg.label_smoothing,
                cfg.value_coef,
                cfg.num_threads,
            )
        };
        final_train = train_metrics;

        if val_metrics.ce_loss < best_metric {
            best_metric = val_metrics.ce_loss;
            best_net = net.clone();
            best_epoch = ep + 1;
            best_val = val_metrics;
        }

        let row = DistillEpochRow {
            epoch: ep + 1,
            lr,
            train: train_metrics,
            val: val_metrics,
            secs: ep_start.elapsed().as_secs_f64(),
        };
        eprintln!("[DISTILL {}] {}", cfg.tag, epoch_row_json(&row));
        epochs.push(row);
    }

    let distilled_path = cfg.path("distilled.mdn1");
    best_net.save_mdn1(&distilled_path)?;

    let fixed_win_rates = if cfg.ppo_eval_games > 0 {
        evaluate_vs_fixed(
            cfg.ruleset,
            cfg.num_players,
            &best_net,
            cfg.ppo_eval_games,
            mix_seed(cfg.seed, DISTILL_EVAL_STREAM, 0),
            cfg.num_threads,
        )
    } else {
        Vec::new()
    };

    let distill_secs = started.elapsed().as_secs_f64();
    let history_rows: Vec<String> = epochs.iter().map(epoch_row_json).collect();
    let json = format!(
        "{{\n  \"ruleset\": {},\n  \"num_players\": {},\n  \"hidden\": {},\n  \
         \"teacher_games\": {},\n  \"apex_sims\": {},\n  \"total_samples\": {},\n  \
         \"train_samples\": {},\n  \"val_samples\": {},\n  \"apex_samples\": {},\n  \
         \"gm_samples\": {},\n  \"generation_secs\": {},\n  \"distill_secs\": {},\n  \
         \"initial_val_ce\": {},\n  \"initial_val_top1\": {},\n  \
         \"best_epoch\": {},\n  \"best_val_ce\": {},\n  \"best_val_value_mse\": {},\n  \
         \"best_val_top1\": {},\n  \"best_val_top1_apex\": {},\n  \"best_val_top1_gm\": {},\n  \
         \"best_val_entropy\": {},\n  \"distilled_vs_fixed_mean\": {},\n  \
         \"distilled_vs_fixed\": {},\n  \"epochs\": {}\n}}\n",
        json_str(cfg.ruleset.name()),
        cfg.num_players,
        cfg.hidden,
        cfg.teacher_games,
        cfg.apex_sims,
        dataset.total_samples(),
        dataset.train_indices.len(),
        dataset.val_indices.len(),
        dataset.apex_samples,
        dataset.gm_samples,
        json_round(dataset.generation_secs),
        json_round(distill_secs),
        json_round(initial_val.ce_loss),
        json_round(initial_val.top1_acc),
        best_epoch,
        json_round(best_val.ce_loss),
        json_round(best_val.value_mse),
        json_round(best_val.top1_acc),
        json_round(best_val.top1_apex),
        json_round(best_val.top1_gm),
        json_round(best_val.entropy),
        json_round(mean_score(&fixed_win_rates)),
        json_scores(&fixed_win_rates),
        json_rows(&history_rows),
    );
    write_bytes(&cfg.path("distill_history.json"), json.as_bytes())?;

    Ok(DistillOutcome {
        best_net,
        latest_net: net,
        initial_train,
        initial_val,
        best_epoch,
        best_val,
        final_train,
        epochs,
        distilled_path,
        fixed_win_rates,
        distill_secs,
    })
}

// ---------------------------------------------------------------------------
// Full 3-stage pipeline: Teacher Gen -> Supervised Distillation -> PPO+PFSP
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct DistillPipelineOutcome {
    pub teacher_samples: usize,
    pub apex_samples: usize,
    pub gm_samples: usize,
    pub generation_secs: f64,
    pub distill: DistillOutcome,
    pub ppo: Option<PpoOutcome>,
    pub best_mdn1_path: PathBuf,
    pub total_secs: f64,
}

/// Evaluates Stage 3 candidates (`ppo_best`, `ppo_latest`, and `distilled`) against
/// `GrandmasterBot` and head-to-head so early shaping-era validation noise against weak fixed
/// bots cannot hide a stronger late self-play checkpoint.
fn select_stage3_champion(
    cfg: &DistillConfig,
    distilled: &PolicyValueMlp,
    ppo_best: &PolicyValueMlp,
    ppo_latest: &PolicyValueMlp,
) -> (&'static str, PolicyValueMlp, f64, f64, f64) {
    let pairs = (cfg.ppo_eval_games / 2).clamp(2, 40);
    let gm = GrandmasterBot::new("eval_gm");
    let vs_gm = |bot: &PolicyValueMlp, stream: u64| -> f64 {
        let total_games = pairs * cfg.num_players;
        let scores = parallel_map(total_games, cfg.num_threads, |g| {
            let deal = mix_seed(cfg.seed, stream, (g / cfg.num_players) as u64);
            let seat = g % cfg.num_players;
            let mut table: Vec<&dyn Bot> = vec![&gm; cfg.num_players];
            table[seat] = bot;
            let winner = crate::arena::play_game(cfg.ruleset, &table, deal).winner;
            match winner {
                Some(w) if w == seat => 1.0,
                Some(_) => 0.0,
                None => 1.0 / cfg.num_players as f64,
            }
        });
        scores.iter().sum::<f64>() / total_games as f64
    };
    let h2h_latest_vs_best = {
        let total_games = pairs * cfg.num_players;
        let scores = parallel_map(total_games, cfg.num_threads, |g| {
            let deal = mix_seed(cfg.seed, 0x4832_4833, (g / cfg.num_players) as u64);
            let seat = g % cfg.num_players;
            let mut table: Vec<&dyn Bot> = vec![ppo_best; cfg.num_players];
            table[seat] = ppo_latest;
            let winner = crate::arena::play_game(cfg.ruleset, &table, deal).winner;
            match winner {
                Some(w) if w == seat => 1.0,
                Some(_) => 0.0,
                None => 1.0 / cfg.num_players as f64,
            }
        });
        scores.iter().sum::<f64>() / total_games as f64
    };

    let dist_gm = vs_gm(distilled, 0x474D_3031);
    let best_gm = vs_gm(ppo_best, 0x474D_3031);
    let latest_gm = vs_gm(ppo_latest, 0x474D_3031);
    let best_score = 0.5 * best_gm + 0.5 * (1.0 - h2h_latest_vs_best);
    let latest_score = 0.5 * latest_gm + 0.5 * h2h_latest_vs_best;

    if latest_score >= best_score && latest_gm >= dist_gm - 0.02 {
        ("ppo_latest", ppo_latest.clone(), dist_gm, best_gm, latest_gm)
    } else if best_gm >= dist_gm - 0.02 {
        ("ppo_best", ppo_best.clone(), dist_gm, best_gm, latest_gm)
    } else {
        ("distilled", distilled.clone(), dist_gm, best_gm, latest_gm)
    }
}

/// Runs the complete AlphaZero Teacher-Distillation -> PPO+PFSP Fine-Tuning loop.
pub fn train_distill_pipeline(cfg: &DistillConfig) -> io::Result<DistillPipelineOutcome> {
    cfg.validate()?;
    let total_start = Instant::now();

    eprintln!(
        "[AZ-DISTILL {}] Stage 1: generating {} teacher games (ApexBot({}) + GrandmasterBot, {} threads)...",
        cfg.tag, cfg.teacher_games, cfg.apex_sims, cfg.num_threads
    );
    let dataset = generate_teacher_dataset(cfg);
    eprintln!(
        "[AZ-DISTILL {}] Stage 1 done in {:.2}s: {} samples (train={}, val={}, apex={}, gm={}, {:.0} samples/sec)",
        cfg.tag,
        dataset.generation_secs,
        dataset.total_samples(),
        dataset.train_indices.len(),
        dataset.val_indices.len(),
        dataset.apex_samples,
        dataset.gm_samples,
        dataset.total_samples() as f64 / dataset.generation_secs.max(1e-6),
    );

    eprintln!(
        "[AZ-DISTILL {}] Stage 2: distilling PolicyValueMlp(hidden={}) for {} epochs...",
        cfg.tag, cfg.hidden, cfg.distill_epochs
    );
    let distill = distill_policy_value(cfg, &dataset)?;
    let teacher_samples = dataset.total_samples();
    let apex_samples = dataset.apex_samples;
    let gm_samples = dataset.gm_samples;
    let generation_secs = dataset.generation_secs;
    drop(dataset);

    eprintln!(
        "[AZ-DISTILL {}] Stage 2 done in {:.2}s: val_ce {:.4} -> {:.4}, val_top1 {:.1}% -> {:.1}% (apex={:.1}%, gm={:.1}%), vs_fixed={:.1}%",
        cfg.tag,
        distill.distill_secs,
        distill.initial_val.ce_loss,
        distill.best_val.ce_loss,
        distill.initial_val.top1_acc * 100.0,
        distill.best_val.top1_acc * 100.0,
        distill.best_val.top1_apex * 100.0,
        distill.best_val.top1_gm * 100.0,
        mean_score(&distill.fixed_win_rates) * 100.0,
    );

    let best_mdn1_path = cfg.path("best.mdn1");
    let ppo = if cfg.ppo_iterations > 0 {
        eprintln!(
            "[AZ-DISTILL {}] Stage 3: PPO+PFSP fine-tuning from {} for {} iters ({} eps/iter)...",
            cfg.tag,
            distill.distilled_path.display(),
            cfg.ppo_iterations,
            cfg.ppo_episodes_per_iter,
        );
        let mut ppo_cfg = PpoConfig::new(cfg.ruleset, cfg.num_players, &cfg.out_dir);
        ppo_cfg.iterations = cfg.ppo_iterations;
        ppo_cfg.episodes_per_iter = cfg.ppo_episodes_per_iter;
        ppo_cfg.hidden = cfg.hidden;
        ppo_cfg.critic_hidden = cfg.critic_hidden;
        ppo_cfg.lr = cfg.ppo_lr;
        ppo_cfg.lr_min = cfg.ppo_lr_min;
        ppo_cfg.entropy_start = 0.022;
        ppo_cfg.entropy_end = 0.004;
        ppo_cfg.shaping = cfg.ppo_shaping;
        ppo_cfg.shaping_anneal_frac = 0.65;
        ppo_cfg.self_play_frac = 0.45;
        ppo_cfg.pfsp_power = 2.0;
        ppo_cfg.snapshot_every = (cfg.ppo_iterations / 12).max(5);
        ppo_cfg.max_snapshots = 12;
        ppo_cfg.eval_every = (cfg.ppo_iterations / 10).max(5);
        ppo_cfg.eval_games = cfg.ppo_eval_games.max(2);
        ppo_cfg.checkpoint_every = (cfg.ppo_iterations / 5).max(10);
        ppo_cfg.num_threads = cfg.num_threads;
        ppo_cfg.seed = cfg.seed ^ 0x5050_4F32;
        ppo_cfg.init_actor = Some(distill.distilled_path.clone());
        ppo_cfg.resume = false;
        ppo_cfg.tag = cfg.tag.clone();

        let mut outcome = train_ppo_rust(&ppo_cfg)?;
        let (picked, champ, dist_gm, best_gm, latest_gm) =
            select_stage3_champion(cfg, &distill.best_net, &outcome.best, &outcome.latest);
        eprintln!(
            "[AZ-DISTILL {}] Stage 3 champion selection vs GrandmasterBot: distilled={:.1}%, ppo_best={:.1}%, ppo_latest={:.1}% -> selected {}",
            cfg.tag,
            dist_gm * 100.0,
            best_gm * 100.0,
            latest_gm * 100.0,
            picked,
        );
        champ.save_mdn1(&best_mdn1_path)?;
        outcome.best = champ;
        Some(outcome)
    } else {
        distill.best_net.save_mdn1(&best_mdn1_path)?;
        None
    };

    Ok(DistillPipelineOutcome {
        teacher_samples,
        apex_samples,
        gm_samples,
        generation_secs,
        distill,
        ppo,
        best_mdn1_path,
        total_secs: total_start.elapsed().as_secs_f64(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::arena::play_game;
    use crate::bots::MlpPolicyBot;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("md_distill_{}_{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn supervised_backprop_matches_finite_differences() {
        for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
            let dir = TempDir::new(&format!("fd_{}", ruleset.name()));
            let mut cfg = DistillConfig::new(ruleset, 2, &dir.0);
            cfg.teacher_games = 2;
            cfg.apex_sims = 2;
            cfg.val_frac = 0.0;
            cfg.num_threads = 1;
            let ds = generate_teacher_dataset(&cfg);
            assert!(ds.train_indices.len() >= 10);

            let mut rng = Rng::from_seed(42);
            let mut net = PolicyValueMlp::new_random(16, 12, &mut rng);
            // Scale actor output weights to unit scale so W1_obs gradient is well above f32 noise.
            let l = net.layout;
            for w in &mut net.params[l.a_w2()..l.a_b2()] {
                *w *= 5.0;
            }
            let batch: Vec<(u32, u32)> = ds.train_indices.iter().copied().take(16).collect();
            let ls = 0.05f32;
            let vc = 0.5f32;
            let loss = |params: Vec<f32>| -> f64 {
                let n = PolicyValueMlp {
                    layout: net.layout,
                    params,
                };
                let (_, acc) = supervised_minibatch_grad(&n, &ds.episodes, &batch, ls, vc, 1);
                acc.finish(vc as f64).total_loss
            };
            let (grad, _) = supervised_minibatch_grad(&net, &ds.episodes, &batch, ls, vc, 1);
            assert!(grad.iter().all(|g| g.is_finite()));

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
    fn distillation_reduces_loss_and_exports_valid_mdn1() {
        let dir = TempDir::new("mini_distill");
        let mut cfg = DistillConfig::new(Ruleset::NoMercy, 2, &dir.0);
        cfg.teacher_games = 6;
        cfg.apex_sims = 4;
        cfg.distill_epochs = 24;
        cfg.minibatch = 32;
        cfg.hidden = 32;
        cfg.critic_hidden = 32;
        cfg.lr = 6e-3;
        cfg.lr_min = 6e-4;
        cfg.ppo_eval_games = 0;
        cfg.num_threads = 2;

        let ds = generate_teacher_dataset(&cfg);
        assert!(ds.total_samples() >= 30);
        assert!(ds.apex_samples > 0 && ds.gm_samples > 0);

        let out = distill_policy_value(&cfg, &ds).unwrap();
        assert!(
            out.final_train.ce_loss < out.initial_train.ce_loss * 0.75,
            "expected CE drop: {:.4} -> {:.4}",
            out.initial_train.ce_loss,
            out.final_train.ce_loss
        );
        assert!(
            out.final_train.value_mse < out.initial_train.value_mse,
            "expected value MSE drop: {:.4} -> {:.4}",
            out.initial_train.value_mse,
            out.final_train.value_mse
        );
        assert!(
            out.final_train.top1_acc > out.initial_train.top1_acc + 0.15,
            "expected top-1 jump: {:.3} -> {:.3}",
            out.initial_train.top1_acc,
            out.final_train.top1_acc
        );
        assert!(out.distilled_path.exists());
        assert!(cfg.path("distill_history.json").exists());

        let bot = MlpPolicyBot::load_bin("distilled_test", &out.distilled_path).unwrap();
        assert_eq!(bot.hidden, 32);
        let opp = GreedyBot;
        let mo = play_game(Ruleset::NoMercy, &[&bot, &opp], 12345);
        assert!(mo.turns > 0);
    }

    #[test]
    fn distill_then_ppo_pipeline_smoke() {
        let dir = TempDir::new("pipeline_smoke");
        let mut cfg = DistillConfig::new(Ruleset::Classic, 2, &dir.0);
        cfg.teacher_games = 4;
        cfg.apex_sims = 2;
        cfg.distill_epochs = 3;
        cfg.minibatch = 64;
        cfg.hidden = 24;
        cfg.critic_hidden = 24;
        cfg.ppo_iterations = 2;
        cfg.ppo_episodes_per_iter = 4;
        cfg.ppo_eval_games = 2;
        cfg.num_threads = 2;

        let res = train_distill_pipeline(&cfg).unwrap();
        assert!(res.ppo.is_some());
        assert!(res.best_mdn1_path.exists());
        let bot = MlpPolicyBot::load_bin("az_smoke", &res.best_mdn1_path).unwrap();
        assert_eq!(bot.hidden, 24);
    }
}
