//! Multi-threaded tournament arena, duplicate-deal seat rotation, Elo/win-rate stats,
//! strategic telemetry aggregation, and native Rust Evolution Strategies (ES) trainer.

use crate::bots::{Bot, GenomeBot, StrategyGenome};
use crate::cards::{CardKind, Color, Ruleset};
use crate::rng::Rng;
use crate::state::GameState;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Clone, Debug)]
pub struct MatchOutcome {
    pub winner: Option<usize>,
    pub turns: u32,
    pub total_actions: u32,
    pub jsn_played: u32,
    pub debt_chips_given: u32,
    pub debt_chips_settled: u32,
    pub deal_breakers_landed: u32,
    pub super_sly_landed: u32,
    pub market_crash_landed: u32,
    pub repossession_landed: u32,
    pub tough_luck_landed: u32,
    pub go_again_played: u32,
    pub double_rents_played: u32,
    pub winning_colors: Vec<Color>,
    pub winner_bank: u32,
    pub avg_loser_bank: f64,
    pub cards_played_by_winner: Vec<CardKind>,
    pub cards_played_by_losers: Vec<CardKind>,
}

/// Plays a single game with the given bots at seats `0..bots.len()`.
pub fn play_game(ruleset: Ruleset, bots: &[&dyn Bot], seed: u64) -> MatchOutcome {
    let n = bots.len();
    let mut state = GameState::new(ruleset, n, seed);
    let mut bot_rngs: Vec<Rng> = (0..n)
        .map(|i| Rng::from_seed(seed ^ ((i as u64 + 1).wrapping_mul(0x9E37_79B9_7F4A_7C15))))
        .collect();

    let mut steps = 0u32;
    while !state.is_terminal() && steps < 4000 {
        steps += 1;
        let p = state.decision_player();
        let legal = state.legal_actions();
        if legal.is_empty() {
            state.is_draw = true;
            break;
        }
        let action = bots[p].choose_action(&state, &legal, &mut bot_rngs[p]);
        state.step(action);
    }

    let mut winning_colors = Vec::new();
    let mut winner_bank = 0u32;
    let mut loser_bank_sum = 0u32;
    let mut loser_cnt = 0u32;
    let mut cards_w = Vec::new();
    let mut cards_l = Vec::new();

    if let Some(w) = state.winner {
        for c in Color::ALL {
            if state.players[w].is_complete_set(c, &state.catalog) {
                winning_colors.push(c);
            }
        }
        winner_bank = state.players[w].bank_value(&state.catalog);
        for p in 0..n {
            if p != w {
                loser_bank_sum += state.players[p].bank_value(&state.catalog);
                loser_cnt += 1;
            }
        }
        for &(pl, kind) in &state.telemetry.card_played_by_player {
            if pl as usize == w {
                cards_w.push(kind);
            } else {
                cards_l.push(kind);
            }
        }
    }

    MatchOutcome {
        winner: state.winner,
        turns: state.turn_number,
        total_actions: state.telemetry.total_actions_played,
        jsn_played: state.telemetry.jsn_played,
        debt_chips_given: state.telemetry.debt_chips_given,
        debt_chips_settled: state.telemetry.debt_chips_settled,
        deal_breakers_landed: state.telemetry.deal_breakers_landed,
        super_sly_landed: state.telemetry.super_sly_landed,
        market_crash_landed: state.telemetry.market_crash_landed,
        repossession_landed: state.telemetry.repossession_landed,
        tough_luck_landed: state.telemetry.tough_luck_landed,
        go_again_played: state.telemetry.go_again_played,
        double_rents_played: state.telemetry.double_rents_played,
        winning_colors,
        winner_bank,
        avg_loser_bank: if loser_cnt > 0 {
            loser_bank_sum as f64 / loser_cnt as f64
        } else {
            0.0
        },
        cards_played_by_winner: cards_w,
        cards_played_by_losers: cards_l,
    }
}

#[derive(Clone, Debug)]
pub struct PairwiseResult {
    pub bot_a: String,
    pub bot_b: String,
    pub wins_a: u32,
    pub wins_b: u32,
    pub draws: u32,
    pub avg_turns: f64,
    pub seat0_wins: u32,
    pub avg_debt_chips: f64,
}

/// Runs `pairs` duplicate-deal pairs (= `2 * pairs` games, rotating seats on the exact same deal)
/// in parallel across CPU cores for a 2-player head-to-head match.
pub fn run_h2h_2p(
    ruleset: Ruleset,
    bot_a: Arc<dyn Bot>,
    bot_b: Arc<dyn Bot>,
    pairs: usize,
    base_seed: u64,
) -> PairwiseResult {
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(pairs.max(1));

    let chunk = (pairs + threads - 1) / threads;
    let results: Vec<(u32, u32, u32, u64, u32, u64)> = std::thread::scope(|s| {
        let mut handles = Vec::new();
        for t in 0..threads {
            let start = t * chunk;
            let end = ((t + 1) * chunk).min(pairs);
            if start >= end {
                continue;
            }
            let a = Arc::clone(&bot_a);
            let b = Arc::clone(&bot_b);
            handles.push(s.spawn(move || {
                let mut wa = 0u32;
                let mut wb = 0u32;
                let mut dr = 0u32;
                let mut turns_sum = 0u64;
                let mut s0 = 0u32;
                let mut debt_sum = 0u64;
                for i in start..end {
                    let seed = base_seed.wrapping_add((i as u64).wrapping_mul(104729));
                    // Game 1: A at seat 0, B at seat 1
                    let r1 = play_game(ruleset, &[a.as_ref(), b.as_ref()], seed);
                    turns_sum += r1.turns as u64;
                    debt_sum += r1.debt_chips_given as u64;
                    match r1.winner {
                        Some(0) => {
                            wa += 1;
                            s0 += 1;
                        }
                        Some(1) => wb += 1,
                        _ => dr += 1,
                    }
                    // Game 2: exact same deal, B at seat 0, A at seat 1
                    let r2 = play_game(ruleset, &[b.as_ref(), a.as_ref()], seed);
                    turns_sum += r2.turns as u64;
                    debt_sum += r2.debt_chips_given as u64;
                    match r2.winner {
                        Some(0) => {
                            wb += 1;
                            s0 += 1;
                        }
                        Some(1) => wa += 1,
                        _ => dr += 1,
                    }
                }
                (wa, wb, dr, turns_sum, s0, debt_sum)
            }));
        }
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });

    let mut wa = 0u32;
    let mut wb = 0u32;
    let mut dr = 0u32;
    let mut turns = 0u64;
    let mut s0 = 0u32;
    let mut debt = 0u64;
    for r in results {
        wa += r.0;
        wb += r.1;
        dr += r.2;
        turns += r.3;
        s0 += r.4;
        debt += r.5;
    }
    let total = (wa + wb + dr).max(1) as f64;
    PairwiseResult {
        bot_a: bot_a.name().to_string(),
        bot_b: bot_b.name().to_string(),
        wins_a: wa,
        wins_b: wb,
        draws: dr,
        avg_turns: turns as f64 / total,
        seat0_wins: s0,
        avg_debt_chips: debt as f64 / total,
    }
}

#[derive(Clone, Debug)]
pub struct Standing {
    pub name: String,
    pub wins: u32,
    pub games: u32,
    pub win_rate: f64,
    pub elo: f64,
}

#[derive(Clone, Debug)]
pub struct LeagueTelemetry {
    pub total_games: u32,
    pub avg_turns: f64,
    pub seat0_win_rate: f64,
    pub avg_jsn_per_game: f64,
    pub avg_debt_given_per_game: f64,
    pub avg_winner_bank: f64,
    pub avg_loser_bank: f64,
    pub color_win_counts: [u32; 10],
    pub card_win_lift: Vec<(String, f64, u32)>,
}

/// Runs a full multiplayer or 2P round-robin tournament and computes Elo + deep strategy telemetry!
pub fn run_league(
    ruleset: Ruleset,
    num_players: usize,
    bots: &[Arc<dyn Bot>],
    games_per_combo: usize,
    base_seed: u64,
) -> (Vec<Standing>, Vec<PairwiseResult>, LeagueTelemetry) {
    let n_bots = bots.len();
    let mut wins = vec![0u32; n_bots];
    let mut games = vec![0u32; n_bots];
    let mut pw_wins = vec![vec![0.0f64; n_bots]; n_bots];
    let mut pw_games = vec![vec![0.0f64; n_bots]; n_bots];
    let mut pairwise = Vec::new();

    let mut total_games = 0u32;
    let mut sum_turns = 0u64;
    let mut sum_s0 = 0u32;
    let mut sum_jsn = 0u64;
    let mut sum_debt = 0u64;
    let mut sum_w_bank = 0u64;
    let mut sum_l_bank = 0.0f64;
    let mut color_wins = [0u32; 10];
    let mut card_w_map: HashMap<&'static str, u32> = HashMap::new();
    let mut card_l_map: HashMap<&'static str, u32> = HashMap::new();

    if num_players == 2 {
        for i in 0..n_bots {
            for j in (i + 1)..n_bots {
                let seed = base_seed ^ (((i * 31 + j) as u64 + 1) * 0x517C_C1B7_2722_0A95);
                let pr = run_h2h_2p(
                    ruleset,
                    Arc::clone(&bots[i]),
                    Arc::clone(&bots[j]),
                    games_per_combo / 2,
                    seed,
                );
                wins[i] += pr.wins_a;
                wins[j] += pr.wins_b;
                let g = pr.wins_a + pr.wins_b + pr.draws;
                games[i] += g;
                games[j] += g;
                total_games += g;
                sum_turns += (pr.avg_turns * g as f64) as u64;
                sum_s0 += pr.seat0_wins;
                sum_debt += (pr.avg_debt_chips * g as f64) as u64;

                pw_wins[i][j] += pr.wins_a as f64 + 0.5 * pr.draws as f64;
                pw_wins[j][i] += pr.wins_b as f64 + 0.5 * pr.draws as f64;
                pw_games[i][j] += g as f64;
                pw_games[j][i] += g as f64;
                pairwise.push(pr);
            }
        }
    }

    // Also run rich telemetry sample across random balanced seatings for N-player stats
    let tel_games = if num_players == 2 {
        games_per_combo.min(200)
    } else {
        games_per_combo
    };
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let chunk = (tel_games + threads - 1) / threads;
    let outcomes: Vec<(Vec<usize>, MatchOutcome)> = std::thread::scope(|s| {
        let mut hs = Vec::new();
        for t in 0..threads {
            let start = t * chunk;
            let end = ((t + 1) * chunk).min(tel_games);
            if start >= end {
                continue;
            }
            hs.push(s.spawn(move || {
                let mut local = Vec::with_capacity(end - start);
                for g_idx in start..end {
                    let seed = base_seed
                        .wrapping_add(7_000_000)
                        .wrapping_add((g_idx as u64).wrapping_mul(65537));
                    let mut r = Rng::from_seed(seed);
                    let mut idxs: Vec<usize> = (0..n_bots).collect();
                    r.shuffle(&mut idxs);
                    let seat_bots: Vec<usize> = (0..num_players)
                        .map(|k| idxs[k % n_bots])
                        .collect();
                    let refs: Vec<&dyn Bot> = seat_bots.iter().map(|&bi| bots[bi].as_ref()).collect();
                    let mo = play_game(ruleset, &refs, seed);
                    local.push((seat_bots, mo));
                }
                local
            }));
        }
        hs.into_iter().flat_map(|h| h.join().unwrap()).collect()
    });

    for (seats, mo) in &outcomes {
        if num_players > 2 {
            total_games += 1;
            sum_turns += mo.turns as u64;
            sum_debt += mo.debt_chips_given as u64;
            for &bi in seats {
                games[bi] += 1;
            }
            if let Some(w_seat) = mo.winner {
                if w_seat == 0 {
                    sum_s0 += 1;
                }
                let wi = seats[w_seat];
                wins[wi] += 1;
                // Pairwise win record vs each table opponent for Bradley-Terry MLE
                for (os, &oi) in seats.iter().enumerate() {
                    if os == w_seat || oi == wi {
                        continue;
                    }
                    pw_wins[wi][oi] += 1.0;
                    pw_games[wi][oi] += 1.0;
                    pw_games[oi][wi] += 1.0;
                }
            }
        }
        sum_jsn += mo.jsn_played as u64;
        sum_w_bank += mo.winner_bank as u64;
        sum_l_bank += mo.avg_loser_bank;
        for &c in &mo.winning_colors {
            color_wins[c.idx()] += 1;
        }
        for &k in &mo.cards_played_by_winner {
            *card_w_map.entry(k.short_name()).or_insert(0) += 1;
        }
        for &k in &mo.cards_played_by_losers {
            *card_l_map.entry(k.short_name()).or_insert(0) += 1;
        }
    }

    // Exact order-invariant Bradley-Terry MLE Elo ratings (with tiny Laplace smoothing 0.25)
    let mut r = vec![1.0f64; n_bots];
    for _ in 0..400 {
        let mut next_r = r.clone();
        for i in 0..n_bots {
            let mut wi = 0.0;
            let mut denom = 0.0;
            for j in 0..n_bots {
                if i == j {
                    continue;
                }
                let gij = pw_games[i][j];
                if gij > 0.0 {
                    wi += pw_wins[i][j] + 0.25;
                    denom += (gij + 0.5) / (r[i] + r[j]);
                }
            }
            if denom > 0.0 {
                next_r[i] = (wi / denom).clamp(1e-4, 1e4);
            }
        }
        let log_mean: f64 = next_r.iter().map(|x| x.ln()).sum::<f64>() / n_bots as f64;
        let norm = log_mean.exp();
        for x in &mut next_r {
            *x /= norm;
        }
        r = next_r;
    }
    let elo: Vec<f64> = r.iter().map(|&x| 1500.0 + 400.0 * x.log10()).collect();

    let mut standings: Vec<Standing> = (0..n_bots)
        .map(|i| Standing {
            name: bots[i].name().to_string(),
            wins: wins[i],
            games: games[i],
            win_rate: if games[i] > 0 {
                wins[i] as f64 / games[i] as f64
            } else {
                0.0
            },
            elo: elo[i],
        })
        .collect();
    standings.sort_by(|a, b| b.elo.partial_cmp(&a.elo).unwrap());

    let n_tel = outcomes.len().max(1) as f64;
    let baseline_share = 1.0 / num_players as f64;
    let mut card_lift: Vec<(String, f64, u32)> = card_w_map
        .iter()
        .map(|(&name, &wc)| {
            let lc = *card_l_map.get(name).unwrap_or(&0);
            let tot = wc + lc;
            let share = wc as f64 / tot.max(1) as f64;
            (name.to_string(), share - baseline_share, tot)
        })
        .filter(|x| x.2 >= 20)
        .collect();
    card_lift.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap());

    let tel = LeagueTelemetry {
        total_games,
        avg_turns: sum_turns as f64 / total_games.max(1) as f64,
        seat0_win_rate: sum_s0 as f64 / total_games.max(1) as f64,
        avg_jsn_per_game: sum_jsn as f64 / n_tel,
        avg_debt_given_per_game: sum_debt as f64 / total_games.max(1) as f64,
        avg_winner_bank: sum_w_bank as f64 / n_tel,
        avg_loser_bank: sum_l_bank / n_tel,
        color_win_counts: color_wins,
        card_win_lift: card_lift,
    };
    (standings, pairwise, tel)
}

/// Fast multi-threaded Natural Evolution Strategies (OpenAI-ES) optimizer over `StrategyGenome`!
/// Evolves a population of genomes against a fixed + self-play opponent pool.
pub fn train_genome_es(
    ruleset: Ruleset,
    num_players: usize,
    generations: usize,
    pop_size: usize,
    games_per_eval: usize,
    seed: u64,
) -> StrategyGenome {
    let init = match ruleset {
        Ruleset::Classic => StrategyGenome::balanced(),
        Ruleset::NoMercy => StrategyGenome::no_mercy_predator(),
    };
    let mut mu = init.to_vec();
    let dim = mu.len();
    let sigma = 0.20;
    let lr = 0.15;
    let mut rng = Rng::from_seed(seed);

    let baseline_pool: Vec<Arc<dyn Bot>> = vec![
        Arc::new(GenomeBot::new("bal", StrategyGenome::balanced())),
        Arc::new(GenomeBot::new("rush", StrategyGenome::rush_builder())),
        Arc::new(GenomeBot::new("fort", StrategyGenome::fortress_banker())),
        Arc::new(GenomeBot::new("pred", StrategyGenome::no_mercy_predator())),
        Arc::new(GenomeBot::new("ambush", StrategyGenome::stealth_ambush())),
    ];

    for gen in 0..generations {
        // Antithetic perturbations for low-variance gradient estimate
        let half = (pop_size / 2).max(2);
        let mut eps_list: Vec<Vec<f64>> = Vec::with_capacity(half * 2);
        for _ in 0..half {
            let e: Vec<f64> = (0..dim).map(|_| rng.next_normal()).collect();
            let neg_e: Vec<f64> = e.iter().map(|&x| -x).collect();
            eps_list.push(e);
            eps_list.push(neg_e);
        }

        let cur_mu = mu.clone();
        let champion_bot: Arc<dyn Bot> = Arc::new(GenomeBot::new(
            "cur_mu",
            StrategyGenome::from_vec(&cur_mu),
        ));
        let gen_seed = seed.wrapping_add((gen as u64) * 99991);

        let fitness: Vec<f64> = std::thread::scope(|s| {
            let mut hs = Vec::new();
            for (idx, eps) in eps_list.iter().enumerate() {
                let mut cand = cur_mu.clone();
                for d in 0..dim {
                    let scale = cur_mu[d].abs().max(0.5);
                    cand[d] += sigma * scale * eps[d];
                }
                let cand_bot: Arc<dyn Bot> =
                    Arc::new(GenomeBot::new("cand", StrategyGenome::from_vec(&cand)));
                let pool = baseline_pool.clone();
                let champ = Arc::clone(&champion_bot);
                hs.push(s.spawn(move || {
                    let mut w = 0.0f64;
                    let mut tot = 0.0f64;
                    for g in 0..games_per_eval {
                        let gseed = gen_seed
                            .wrapping_add((idx as u64) * 131 + (g as u64) * 7919);
                        let opp_idx = g % (pool.len() + 1);
                        let opp: &dyn Bot = if opp_idx < pool.len() {
                            pool[opp_idx].as_ref()
                        } else {
                            champ.as_ref()
                        };
                        let mut seats: Vec<&dyn Bot> = Vec::with_capacity(num_players);
                        let my_seat = g % num_players;
                        for st in 0..num_players {
                            if st == my_seat {
                                seats.push(cand_bot.as_ref());
                            } else {
                                seats.push(opp);
                            }
                        }
                        let mo = play_game(ruleset, &seats, gseed);
                        tot += 1.0;
                        if mo.winner == Some(my_seat) {
                            w += 1.0;
                        } else if mo.winner.is_none() {
                            w += 1.0 / num_players as f64;
                        }
                    }
                    w / tot.max(1.0)
                }));
            }
            hs.into_iter().map(|h| h.join().unwrap()).collect()
        });

        // Rank-normalized fitness update
        let mean_f: f64 = fitness.iter().sum::<f64>() / fitness.len() as f64;
        let std_f: f64 = (fitness
            .iter()
            .map(|&f| (f - mean_f).powi(2))
            .sum::<f64>()
            / fitness.len() as f64)
            .sqrt()
            .max(1e-6);

        for d in 0..dim {
            let mut grad = 0.0;
            for (idx, eps) in eps_list.iter().enumerate() {
                grad += ((fitness[idx] - mean_f) / std_f) * eps[d];
            }
            grad /= eps_list.len() as f64;
            let scale = mu[d].abs().max(0.5);
            mu[d] += lr * scale * grad;
        }
        eprintln!(
            "[ES {ruleset:?} {num_players}P] gen {}/{generations} mean_wr={:.3} max_wr={:.3}",
            gen + 1,
            mean_f,
            fitness.iter().cloned().fold(0.0f64, f64::max)
        );
    }

    StrategyGenome::from_vec(&mu)
}
