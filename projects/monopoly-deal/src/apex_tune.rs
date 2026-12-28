//! Antithetic OpenAI-ES co-evolution for `ApexProfile` weights.
//!
//! Evolves `ApexProfile` using fast planner-only (`simulations = 0`) `ApexBot` evaluation against
//! a strong opponent pool (`ApexBot(0)` baseline, `GrandmasterBot`, `TurnBeamBot`, optional
//! `ppo_pfsp`, plus co-evolving snapshots of the evolving profile itself).
//!
//! Deterministic for a given seed, independent of `num_threads`.

use crate::apex::{ApexBot, ApexProfile, APEX_PROFILE_DIM, APEX_PROFILE_FIELD_NAMES};
use crate::arena::play_game;
use crate::bots::{Bot, MlpPolicyBot, StrategyGenome, TurnBeamBot};
use crate::cards::Ruleset;
use crate::rng::Rng;
use crate::search_pro::GrandmasterBot;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;

const VALIDATION_STREAM: u64 = 0x4150_5856;
const HELDOUT_STREAM: u64 = 0x4150_5848;
const TRAIN_STREAM: u64 = 0x4150_5854;

/// Characteristic perturbation scale for each `ApexProfile::to_vec` coordinate.
pub const APEX_PARAM_SCALES: [f64; APEX_PROFILE_DIM] = [
    2.0,  // bank_limit_0
    0.40, // bank_slope_0
    3.5,  // bank_limit_1
    0.35, // bank_slope_1
    4.5,  // bank_limit_2
    0.25, // bank_slope_2
    0.12, // bank_tail
    3.0,  // jsn_hold
    3.5,  // jsn_reserve
    3.5,  // debt_held
    3.5,  // debt_held_leader
    3.5,  // debt_owed
    0.30, // second_set_exposure
    2.5,  // duo_bonus
    0.15, // leader_focus
    5.0,  // second_set_bonus
    6.0,  // burst_bonus
    0.25, // opp_table_weight
    5.0,  // opp_two_sets_alarm
    0.25, // hand_value_scale
    0.35, // hold_money
    0.25, // hold_property
    0.35, // hold_deal_breaker
    0.35, // hold_steal
    0.35, // hold_draw
    0.35, // hold_color_rent
    0.35, // hold_wild_rent
    0.35, // hold_charge
    0.35, // hold_booster
    4.0,  // empty_hand_bonus
    0.25, // near_empty
];

#[derive(Clone, Debug)]
pub struct ApexTuneConfig {
    pub ruleset: Ruleset,
    pub num_players: usize,
    pub generations: usize,
    /// Rounded up to an even number of antithetic candidates.
    pub population: usize,
    /// Games per candidate per generation (rounded up to a multiple of `num_players`).
    pub games_per_eval: usize,
    pub sigma: f64,
    pub sigma_min: f64,
    pub lr: f64,
    pub lr_min: f64,
    /// Momentum factor for rank-weighted ES updates.
    pub momentum: f64,
    /// L2 pull toward `theta = 0` (the baseline profile) to prevent drift on noisy dimensions.
    pub weight_decay: f64,
    /// Fraction of training tables played against the strong fixed pool (rest vs co-evolving HOF/mean).
    pub pool_frac: f64,
    pub hall_of_fame_every: usize,
    pub hall_of_fame_size: usize,
    pub eval_every: usize,
    /// Validation / held-out games per opponent (rounded up to a multiple of `num_players`).
    pub eval_games: usize,
    pub num_threads: usize,
    /// Simulated plays per decision for every `ApexBot` in training and evaluation.
    pub plan_budget: usize,
    pub seed: u64,
    pub ppo_path: Option<PathBuf>,
    pub out_path: PathBuf,
}

impl ApexTuneConfig {
    pub fn new(ruleset: Ruleset, num_players: usize, out_path: impl Into<PathBuf>) -> Self {
        Self {
            ruleset,
            num_players,
            generations: 20,
            population: 16,
            games_per_eval: if num_players == 2 { 32 } else { 24 },
            sigma: 0.45,
            sigma_min: 0.18,
            lr: 0.16,
            lr_min: 0.03,
            momentum: 0.5,
            weight_decay: 0.02,
            pool_frac: 0.85,
            hall_of_fame_every: 4,
            hall_of_fame_size: 6,
            eval_every: 4,
            eval_games: if num_players == 2 { 80 } else { 48 },
            num_threads: 2,
            plan_budget: 40,
            seed: 20_261_225,
            ppo_path: None,
            out_path: out_path.into(),
        }
    }

    pub fn validate(&self) -> io::Result<()> {
        let ok = (2..=crate::state::MAX_PLAYERS).contains(&self.num_players)
            && self.population > 0
            && self.games_per_eval > 0
            && self.sigma > 0.0;
        if ok {
            Ok(())
        } else {
            Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid ApexTuneConfig",
            ))
        }
    }
}

#[derive(Clone, Debug)]
pub struct ApexTuneOutcome {
    pub baseline: ApexProfile,
    pub best: ApexProfile,
    pub latest: ApexProfile,
    pub baseline_val_score: f64,
    pub best_val_score: f64,
    pub baseline_heldout: Vec<(String, f64)>,
    pub best_heldout: Vec<(String, f64)>,
    pub history: Vec<String>,
}

fn active_mask(ruleset: Ruleset, num_players: usize) -> [f32; APEX_PROFILE_DIM] {
    let mut mask = [1.0f32; APEX_PROFILE_DIM];
    if ruleset == Ruleset::Classic {
        // Debt chips do not exist in Classic rules.
        mask[9] = 0.0;
        mask[10] = 0.0;
        mask[11] = 0.0;
    }
    if num_players == 2 {
        // Only one rival exists in 2P, so leader_focus has no effect.
        mask[14] = 0.0;
    }
    mask
}

pub(crate) fn mix_seed(seed: u64, stream: u64, index: u64) -> u64 {
    Rng::from_seed(
        seed ^ stream.wrapping_mul(0x9E37_79B9_7F4A_7C15)
            ^ index.wrapping_mul(0xD1B5_4A32_D192_ED03).rotate_left(23),
    )
    .next_u64()
}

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

fn cosine(start: f64, end: f64, progress: f64) -> f64 {
    let p = progress.clamp(0.0, 1.0);
    end + 0.5 * (start - end) * (1.0 + (std::f64::consts::PI * p).cos())
}

fn match_score(winner: Option<usize>, seat: usize, num_players: usize) -> f64 {
    match winner {
        Some(w) if w == seat => 1.0,
        Some(_) => 0.0,
        None => 1.0 / num_players as f64,
    }
}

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

fn build_strong_pool(
    ruleset: Ruleset,
    num_players: usize,
    plan_budget: usize,
    ppo_path: Option<&Path>,
) -> Vec<(String, Arc<dyn Bot>)> {
    let baseline = ApexProfile::for_table(ruleset, num_players);
    let mut pool: Vec<(String, Arc<dyn Bot>)> = vec![
        (
            "apex_base_0".into(),
            Arc::new(ApexBot::new("apex_base_0", 0).with_plan_budget(plan_budget).with_profile(baseline)),
        ),
        (
            "grandmaster".into(),
            Arc::new(GrandmasterBot::new("grandmaster")),
        ),
        (
            "turn_beam_4".into(),
            Arc::new(TurnBeamBot::new(
                "turn_beam_4",
                if ruleset == Ruleset::NoMercy {
                    StrategyGenome::no_mercy_predator()
                } else {
                    StrategyGenome::balanced()
                },
                4,
            )),
        ),
    ];
    if let Some(path) = ppo_path {
        if path.exists() {
            match MlpPolicyBot::load_bin("ppo_pfsp", path) {
                Ok(mlp) => pool.push(("ppo_pfsp".into(), Arc::new(mlp))),
                Err(e) => eprintln!("[APEX-ES] Warning: could not load PPO {}: {e}", path.display()),
            }
        }
    }
    pool
}

fn eval_against_pool(
    ruleset: Ruleset,
    num_players: usize,
    candidate: &ApexBot,
    pool: &[(String, Arc<dyn Bot>)],
    games_per_opp: usize,
    seed: u64,
    num_threads: usize,
) -> Vec<(String, f64)> {
    let games = games_per_opp.div_ceil(num_players) * num_players;
    let total = pool.len() * games;
    let results = parallel_map(total, num_threads, |job| {
        let (opp_idx, g) = (job / games, job % games);
        let deal = mix_seed(seed, opp_idx as u64 + 1, (g / num_players) as u64);
        let seat = g % num_players;
        let opp = pool[opp_idx].1.as_ref();
        let mut seats: Vec<&dyn Bot> = vec![opp; num_players];
        seats[seat] = candidate;
        let winner = play_game(ruleset, &seats, deal).winner;
        match_score(winner, seat, num_players)
    });
    pool.iter()
        .enumerate()
        .map(|(i, (name, _))| {
            let slice = &results[i * games..(i + 1) * games];
            let mean = slice.iter().sum::<f64>() / games as f64;
            (name.clone(), mean)
        })
        .collect()
}

fn mean_score(scores: &[(String, f64)]) -> f64 {
    scores.iter().map(|(_, s)| *s).sum::<f64>() / scores.len().max(1) as f64
}

fn json_round(x: f64) -> String {
    if x.is_finite() {
        format!("{}", (x * 1e5).round() / 1e5)
    } else {
        "null".into()
    }
}

fn json_scores(scores: &[(String, f64)]) -> String {
    let items: Vec<String> = scores
        .iter()
        .map(|(k, v)| format!("\"{k}\": {}", json_round(*v)))
        .collect();
    format!("{{{}}}", items.join(", "))
}

fn write_profile_checkpoint(
    path: &Path,
    cfg: &ApexTuneConfig,
    baseline: &ApexProfile,
    best: &ApexProfile,
    generation: usize,
    baseline_val: f64,
    best_val: f64,
    baseline_heldout: Option<&[(String, f64)]>,
    best_heldout: Option<&[(String, f64)]>,
) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let base_vec = baseline.to_vec();
    let best_vec = best.to_vec();
    let deltas: Vec<String> = APEX_PROFILE_FIELD_NAMES
        .iter()
        .enumerate()
        .filter(|&(i, _)| (best_vec[i] - base_vec[i]).abs() > 1e-4)
        .map(|(i, name)| {
            format!(
                "\"{name}\": {{\"before\": {}, \"after\": {}, \"delta\": {}}}",
                json_round(base_vec[i]),
                json_round(best_vec[i]),
                json_round(best_vec[i] - base_vec[i]),
            )
        })
        .collect();
    let text = format!(
        "{{\n{},\n  \"meta\": {{\n    \"ruleset\": \"{}\",\n    \"num_players\": {},\n    \"generation\": {},\n    \"generations\": {},\n    \"population\": {},\n    \"games_per_eval\": {},\n    \"seed\": {},\n    \"baseline_validation_wr\": {},\n    \"best_validation_wr\": {},\n    \"baseline_heldout_wr\": {},\n    \"best_heldout_wr\": {},\n    \"shifts\": {{{}}}\n  }}\n}}\n",
        best.to_json_fields(),
        cfg.ruleset.name(),
        cfg.num_players,
        generation,
        cfg.generations,
        cfg.population,
        cfg.games_per_eval,
        cfg.seed,
        json_round(baseline_val),
        json_round(best_val),
        baseline_heldout.map_or("null".into(), json_scores),
        best_heldout.map_or("null".into(), json_scores),
        deltas.join(", "),
    );
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    std::fs::write(&tmp, text.as_bytes())?;
    std::fs::rename(&tmp, path)
}

/// Optimizes `ApexProfile` for `(cfg.ruleset, cfg.num_players)` using antithetic OpenAI-ES.
pub fn train_apex_es(cfg: &ApexTuneConfig) -> io::Result<ApexTuneOutcome> {
    cfg.validate()?;
    let n = cfg.num_players;
    let baseline = ApexProfile::for_table(cfg.ruleset, n);
    let origin = baseline.to_vec();
    let mask = active_mask(cfg.ruleset, n);
    let half = cfg.population.div_ceil(2);
    let games = cfg.games_per_eval.div_ceil(n) * n;

    let decode = |theta: &[f32]| -> ApexProfile {
        let vals: Vec<f64> = (0..APEX_PROFILE_DIM)
            .map(|i| origin[i] + APEX_PARAM_SCALES[i] * (theta[i] * mask[i]) as f64)
            .collect();
        baseline.with_vec(&vals)
    };
    let project = |theta: &mut [f32]| {
        let clamped = decode(theta).to_vec();
        for i in 0..APEX_PROFILE_DIM {
            if mask[i] == 0.0 {
                theta[i] = 0.0;
            } else {
                theta[i] = ((clamped[i] - origin[i]) / APEX_PARAM_SCALES[i]) as f32;
            }
        }
    };

    let pool = build_strong_pool(cfg.ruleset, n, cfg.plan_budget, cfg.ppo_path.as_deref());
    let mut hof: Vec<Arc<dyn Bot>> = vec![Arc::new(
        ApexBot::new("apex_gen_0", 0).with_plan_budget(cfg.plan_budget).with_profile(baseline.clone()),
    )];

    let mut theta = vec![0.0f32; APEX_PROFILE_DIM];
    let mut velocity = vec![0.0f32; APEX_PROFILE_DIM];

    // Evaluate gen-0 baseline on the fixed validation stream so `best` never regresses.
    let base_bot = ApexBot::new("apex_base_0", 0).with_plan_budget(cfg.plan_budget).with_profile(baseline.clone());
    let base_val_scores = eval_against_pool(
        cfg.ruleset,
        n,
        &base_bot,
        &pool,
        cfg.eval_games,
        mix_seed(cfg.seed, VALIDATION_STREAM, 0),
        cfg.num_threads,
    );
    let baseline_val_score = mean_score(&base_val_scores);
    let mut best_theta = theta.clone();
    let mut best_val_score = baseline_val_score;
    let mut history = Vec::new();

    eprintln!(
        "[APEX-ES {} {}P] baseline val_wr={:.2}% {}",
        cfg.ruleset.name(),
        n,
        baseline_val_score * 100.0,
        json_scores(&base_val_scores)
    );

    // Pre-save baseline checkpoint so output path always exists cleanly.
    write_profile_checkpoint(
        &cfg.out_path,
        cfg,
        &baseline,
        &baseline,
        0,
        baseline_val_score,
        best_val_score,
        None,
        None,
    )?;

    for gen in 0..cfg.generations {
        let started = Instant::now();
        let progress = gen as f64 / cfg.generations.max(1) as f64;
        let lr = cosine(cfg.lr, cfg.lr_min, progress);
        let sigma = cosine(cfg.sigma, cfg.sigma_min.min(cfg.sigma), progress);
        let mut rng = Rng::from_seed(mix_seed(cfg.seed, TRAIN_STREAM, gen as u64));

        let noise: Vec<Vec<f32>> = (0..half)
            .map(|_| {
                (0..APEX_PROFILE_DIM)
                    .map(|i| (rng.next_normal() as f32) * mask[i])
                    .collect()
            })
            .collect();

        let candidate_thetas: Vec<Vec<f32>> = (0..half * 2)
            .map(|c| {
                let sign = if c % 2 == 0 { 1.0f32 } else { -1.0f32 };
                let mut x = theta.clone();
                for i in 0..APEX_PROFILE_DIM {
                    x[i] += sign * (sigma as f32) * noise[c / 2][i];
                }
                project(&mut x);
                x
            })
            .collect();
        let candidates: Vec<ApexBot> = candidate_thetas
            .iter()
            .map(|x| ApexBot::new("cand", 0).with_plan_budget(cfg.plan_budget).with_profile(decode(x)))
            .collect();
        let mean_bot = ApexBot::new("mean", 0).with_plan_budget(cfg.plan_budget).with_profile(decode(&theta));

        // Common Random Numbers: every candidate in this generation plays the exact same
        // deals, opponent lineups, and seat rotations.
        #[derive(Clone, Copy)]
        enum OppRef {
            Pool(usize),
            Hof(usize),
            Mean,
        }
        let tables: Vec<(u64, Vec<OppRef>)> = (0..games / n)
            .map(|t| {
                let deal = rng.next_u64();
                let use_pool = rng.next_f64() < cfg.pool_frac;
                let opps: Vec<OppRef> = if use_pool {
                    // Cycle cleanly across strong pool bots so every pool bot is well-represented.
                    let primary = (t + gen) % pool.len();
                    (1..n)
                        .map(|seat_off| {
                            if n == 2 || seat_off == 1 {
                                OppRef::Pool(primary)
                            } else {
                                OppRef::Pool(rng.gen_range(pool.len()))
                            }
                        })
                        .collect()
                } else {
                    (1..n)
                        .map(|_| {
                            if rng.next_f64() < 0.5 {
                                OppRef::Mean
                            } else {
                                OppRef::Hof(rng.gen_range(hof.len()))
                            }
                        })
                        .collect()
                };
                (deal, opps)
            })
            .collect();

        let winners = parallel_map(candidates.len() * games, cfg.num_threads, |job| {
            let (c, g) = (job / games, job % games);
            let (deal, opps) = &tables[g / n];
            let mut seats: Vec<&dyn Bot> = opps
                .iter()
                .map(|o| match *o {
                    OppRef::Pool(i) => pool[i].1.as_ref(),
                    OppRef::Hof(i) => hof[i].as_ref(),
                    OppRef::Mean => &mean_bot as &dyn Bot,
                })
                .collect();
            seats.insert(g % n, &candidates[c]);
            play_game(cfg.ruleset, &seats, *deal).winner
        });

        let fitness: Vec<f64> = winners
            .chunks(games)
            .map(|ws| {
                ws.iter()
                    .enumerate()
                    .map(|(g, &w)| match_score(w, g % n, n))
                    .sum::<f64>()
                    / games as f64
            })
            .collect();

        let ranks = centered_ranks(&fitness);
        let mut grad = vec![0.0f64; APEX_PROFILE_DIM];
        for (k, eps) in noise.iter().enumerate() {
            let adv = (ranks[2 * k] - ranks[2 * k + 1]) / (2.0 * half as f64);
            for i in 0..APEX_PROFILE_DIM {
                grad[i] += adv * eps[i] as f64;
            }
        }
        let gnorm = grad.iter().map(|g| g * g).sum::<f64>().sqrt();
        let clip = if gnorm > 1.0 { 1.0 / gnorm } else { 1.0 };
        let mom = cfg.momentum as f32;
        let wd = cfg.weight_decay as f32;
        for i in 0..APEX_PROFILE_DIM {
            if mask[i] == 0.0 {
                continue;
            }
            let step_g = (grad[i] * clip) as f32 - wd * theta[i];
            velocity[i] = mom * velocity[i] + step_g;
            theta[i] += (lr as f32) * velocity[i];
        }
        project(&mut theta);

        let elite_idx = (0..fitness.len())
            .max_by(|&a, &b| fitness[a].total_cmp(&fitness[b]))
            .unwrap_or(0);

        let done = gen + 1;
        let last = done == cfg.generations;
        if done % cfg.hall_of_fame_every.max(1) == 0 {
            let snap = Arc::new(ApexBot::new(format!("apex_gen_{done}"), 0).with_plan_budget(cfg.plan_budget).with_profile(decode(&theta)));
            if hof.len() >= cfg.hall_of_fame_size.max(1) {
                hof.remove(0);
            }
            hof.push(snap);
        }

        let mut eval_json = "null".to_string();
        if last || done % cfg.eval_every.max(1) == 0 {
            let eval_bot = ApexBot::new("eval", 0).with_plan_budget(cfg.plan_budget).with_profile(decode(&theta));
            let scores = eval_against_pool(
                cfg.ruleset,
                n,
                &eval_bot,
                &pool,
                cfg.eval_games,
                mix_seed(cfg.seed, VALIDATION_STREAM, 0),
                cfg.num_threads,
            );
            let mut best_here = mean_score(&scores);
            let mut best_here_theta = &theta;
            eval_json = json_scores(&scores);

            // Also validate the generation's top candidate so sharp improvements are captured.
            let elite_bot = ApexBot::new("elite", 0).with_plan_budget(cfg.plan_budget).with_profile(decode(&candidate_thetas[elite_idx]));
            let elite_scores = eval_against_pool(
                cfg.ruleset,
                n,
                &elite_bot,
                &pool,
                cfg.eval_games,
                mix_seed(cfg.seed, VALIDATION_STREAM, 0),
                cfg.num_threads,
            );
            let elite_m = mean_score(&elite_scores);
            if elite_m > best_here + 1e-9 {
                best_here = elite_m;
                best_here_theta = &candidate_thetas[elite_idx];
                eval_json = json_scores(&elite_scores);
            }

            if best_here > best_val_score + 1e-9 {
                best_val_score = best_here;
                best_theta.clone_from(best_here_theta);
                // Gently anchor the search mean toward the newly validated best.
                for i in 0..APEX_PROFILE_DIM {
                    theta[i] = 0.65 * theta[i] + 0.35 * best_theta[i];
                }
                project(&mut theta);
            }
            write_profile_checkpoint(
                &cfg.out_path,
                cfg,
                &baseline,
                &decode(&best_theta),
                done,
                baseline_val_score,
                best_val_score,
                None,
                None,
            )?;
        }

        let row = format!(
            "{{\"gen\": {done}, \"mean_fit\": {}, \"max_fit\": {}, \"best_val\": {}, \"lr\": {}, \"sigma\": {}, \"games\": {}, \"secs\": {}, \"eval\": {eval_json}}}",
            json_round(fitness.iter().sum::<f64>() / fitness.len() as f64),
            json_round(fitness.iter().copied().fold(0.0, f64::max)),
            json_round(best_val_score),
            json_round(lr),
            json_round(sigma),
            winners.len(),
            json_round(started.elapsed().as_secs_f64()),
        );
        eprintln!("[APEX-ES {} {}P] {row}", cfg.ruleset.name(), n);
        history.push(row);
    }

    let best = decode(&best_theta);
    let latest = decode(&theta);
    let best_bot = ApexBot::new("apex_v2_0", 0).with_plan_budget(cfg.plan_budget).with_profile(best.clone());
    let baseline_heldout = eval_against_pool(
        cfg.ruleset,
        n,
        &base_bot,
        &pool,
        cfg.eval_games,
        mix_seed(cfg.seed, HELDOUT_STREAM, 0),
        cfg.num_threads,
    );
    let best_heldout = eval_against_pool(
        cfg.ruleset,
        n,
        &best_bot,
        &pool,
        cfg.eval_games,
        mix_seed(cfg.seed, HELDOUT_STREAM, 0),
        cfg.num_threads,
    );

    write_profile_checkpoint(
        &cfg.out_path,
        cfg,
        &baseline,
        &best,
        cfg.generations,
        baseline_val_score,
        best_val_score,
        Some(&baseline_heldout),
        Some(&best_heldout),
    )?;

    Ok(ApexTuneOutcome {
        baseline,
        best,
        latest,
        baseline_val_score,
        best_val_score,
        baseline_heldout,
        best_heldout,
        history,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apex_es_tuner_runs_deterministically_and_saves_loadable_profile() {
        let dir = std::env::temp_dir().join(format!("md_apex_tune_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let p1 = dir.join("p1.json");
        let p2 = dir.join("p2.json");

        let mut cfg1 = ApexTuneConfig::new(Ruleset::NoMercy, 2, &p1);
        cfg1.generations = 2;
        cfg1.population = 4;
        cfg1.games_per_eval = 6;
        cfg1.sigma = 0.8;
        cfg1.eval_every = 1;
        cfg1.eval_games = 4;
        cfg1.num_threads = 1;

        let mut cfg2 = cfg1.clone();
        cfg2.out_path = p2.clone();
        cfg2.num_threads = 2;

        let out1 = train_apex_es(&cfg1).unwrap();
        let out2 = train_apex_es(&cfg2).unwrap();
        assert_eq!(out1.best.to_vec(), out2.best.to_vec());
        assert_eq!(out1.latest.to_vec(), out2.latest.to_vec());
        assert_ne!(out1.latest.to_vec(), out1.baseline.to_vec());

        let loaded = ApexProfile::load_json(&p1).unwrap();
        assert_eq!(loaded.rollout_turns, out1.best.rollout_turns);
        for (a, b) in loaded.to_vec().iter().zip(out1.best.to_vec()) {
            assert!((a - b).abs() < 1e-4, "{a} vs {b}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
