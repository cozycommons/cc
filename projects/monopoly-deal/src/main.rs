//! CLI arena for verifying rules, benchmarking throughput, running leagues, and evolving bots.

use monopoly_deal::arena::{play_game, run_league, train_genome_es};
use monopoly_deal::bots::{
    Bot, GenomeBot, GreedyBot, IsMctsBot, MlpPolicyBot, RandomBot, StrategyGenome, TurnBeamBot,
};
use monopoly_deal::cards::{Color, Ruleset};
use monopoly_deal::rng::Rng;
use monopoly_deal::state::GameState;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let cmd = args.get(1).map(|s| s.as_str()).unwrap_or("help");

    match cmd {
        "verify" => cmd_verify(),
        "bench" => cmd_bench(),
        "tournament" => cmd_tournament(&args[2..]),
        "train-es" => cmd_train_es(&args[2..]),
        _ => {
            eprintln!("Usage: md-arena <verify|bench|tournament|train-es> [options]");
            eprintln!("  verify                                        Run exhaustive rule & invariant fuzzing");
            eprintln!("  bench                                         Measure engine games/sec throughput");
            eprintln!("  tournament <classic|no_mercy> <2..5> <games> [--mlp path]  Run multi-bot league");
            eprintln!("  train-es <classic|no_mercy> <2..5> <gens> <pop> <eval_g>   Evolve StrategyGenome");
        }
    }
}

fn cmd_verify() {
    let start = Instant::now();
    let mut total_games = 0u32;
    let mut total_steps = 0u64;
    for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
        for num_players in 2..=5 {
            for seed in 0..250u64 {
                let mut state = GameState::new(ruleset, num_players, seed * 37 + num_players as u64);
                let mut rng = Rng::from_seed(seed ^ 0xDEAD_BEEF);
                state
                    .verify_invariants()
                    .unwrap_or_else(|e| panic!("Initial invariant failed ({ruleset:?} {num_players}P seed={seed}): {e}"));
                let mut steps = 0u32;
                while !state.is_terminal() && steps < 2500 {
                    let legal = state.legal_actions();
                    assert!(
                        !legal.is_empty(),
                        "No legal actions in non-terminal state ({ruleset:?} {num_players}P seed={seed} dec={:?})",
                        state.decision
                    );
                    let a = legal[rng.gen_range(legal.len())];
                    state.step(a);
                    steps += 1;
                    if steps % 15 == 0 || state.is_terminal() {
                        state.verify_invariants().unwrap_or_else(|e| {
                            panic!(
                                "Invariant failed ({ruleset:?} {num_players}P seed={seed} step={steps}): {e}"
                            )
                        });
                    }
                }
                total_games += 1;
                total_steps += steps as u64;
            }
        }
    }
    println!(
        "VERIFIED OK: {total_games} fuzz games ({total_steps} steps, Classic + NoMercy, 2P-5P) in {:.2}s — 0 invariant violations!",
        start.elapsed().as_secs_f64()
    );
}

fn cmd_bench() {
    for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
        let b1 = GreedyBot;
        let b2 = GreedyBot;
        let start = Instant::now();
        let n = 2000usize;
        let mut total_turns = 0u64;
        for i in 0..n {
            let mo = play_game(ruleset, &[&b1, &b2], 1000 + i as u64);
            total_turns += mo.turns as u64;
        }
        let dt = start.elapsed().as_secs_f64();
        println!(
            "BENCH {:?} 2P (Greedy vs Greedy, 1-thread): {} games in {:.2}s = {:.0} games/sec (avg {:.1} turns)",
            ruleset,
            n,
            dt,
            n as f64 / dt,
            total_turns as f64 / n as f64
        );
    }
}

fn cmd_tournament(args: &[String]) {
    let ruleset = args
        .get(0)
        .and_then(|s| Ruleset::from_str(s))
        .unwrap_or(Ruleset::NoMercy);
    let num_players: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(2);
    let games: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(200);

    let mut bots: Vec<Arc<dyn Bot>> = vec![
        Arc::new(RandomBot),
        Arc::new(GreedyBot),
        Arc::new(GenomeBot::new("balanced", StrategyGenome::balanced())),
        Arc::new(GenomeBot::new("rush_builder", StrategyGenome::rush_builder())),
        Arc::new(GenomeBot::new("fortress_banker", StrategyGenome::fortress_banker())),
        Arc::new(GenomeBot::new("no_mercy_predator", StrategyGenome::no_mercy_predator())),
        Arc::new(GenomeBot::new("stealth_ambush", StrategyGenome::stealth_ambush())),
        Arc::new(TurnBeamBot::new(
            "turn_beam_4",
            if ruleset == Ruleset::NoMercy {
                StrategyGenome::no_mercy_predator()
            } else {
                StrategyGenome::balanced()
            },
            4,
        )),
        Arc::new(IsMctsBot::new(
            "is_mcts_24",
            if ruleset == Ruleset::NoMercy {
                StrategyGenome::no_mercy_predator()
            } else {
                StrategyGenome::balanced()
            },
            24,
            18,
        )),
    ];

    // Optional --mlp <label>:<path> arguments
    let mut i = 3;
    while i + 1 < args.len() {
        if args[i] == "--mlp" {
            let spec = &args[i + 1];
            let (label, pstr) = spec.split_once(':').unwrap_or(("mlp_rl", spec));
            match MlpPolicyBot::load_bin(label, &PathBuf::from(pstr)) {
                Ok(b) => bots.push(Arc::new(b)),
                Err(e) => eprintln!("Failed to load MLP {spec}: {e}"),
            }
            i += 2;
        } else {
            i += 1;
        }
    }

    let start = Instant::now();
    let (standings, _pairwise, tel) = run_league(ruleset, num_players, &bots, games, 20261225);
    println!(
        "\n=== MONOPOLY DEAL LEAGUE: {:?} ({}P) | {} games in {:.2}s ===",
        ruleset,
        num_players,
        tel.total_games,
        start.elapsed().as_secs_f64()
    );
    println!("{:<22} {:>7} {:>7} {:>8} {:>7}", "Bot", "Wins", "Games", "WinRate", "Elo");
    for s in &standings {
        println!(
            "{:<22} {:>7} {:>7} {:>7.1}% {:>7.1}",
            s.name,
            s.wins,
            s.games,
            s.win_rate * 100.0,
            s.elo
        );
    }
    println!(
        "\nTelemetry: avg_turns={:.1} | seat0_wr={:.1}% | avg_jsn={:.2} | avg_debt_chips={:.2} | winner_bank=${:.1}M vs loser_bank=${:.1}M",
        tel.avg_turns,
        tel.seat0_win_rate * 100.0,
        tel.avg_jsn_per_game,
        tel.avg_debt_given_per_game,
        tel.avg_winner_bank,
        tel.avg_loser_bank
    );
    println!("Top Winning Set Colors:");
    let mut cv: Vec<(Color, u32)> = Color::ALL
        .iter()
        .map(|&c| (c, tel.color_win_counts[c.idx()]))
        .collect();
    cv.sort_by(|a, b| b.1.cmp(&a.1));
    for (c, cnt) in cv.iter().take(6) {
        println!("  {:<12}: {}", c.name(), cnt);
    }
    println!("Top Card Win-Rate Lift (played by winner vs baseline):");
    for (name, lift, cnt) in tel.card_win_lift.iter().take(8) {
        println!("  {:<14}: {:+.1}% (n={})", name, lift * 100.0, cnt);
    }
}

fn cmd_train_es(args: &[String]) {
    let ruleset = args
        .get(0)
        .and_then(|s| Ruleset::from_str(s))
        .unwrap_or(Ruleset::NoMercy);
    let num_players: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(2);
    let gens: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(15);
    let pop: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(24);
    let eval_g: usize = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(40);

    let best = train_genome_es(ruleset, num_players, gens, pop, eval_g, 424242);
    println!("EVOLVED GENOME ({:?} {}P): {:?}", ruleset, num_players, best.to_vec());
}
