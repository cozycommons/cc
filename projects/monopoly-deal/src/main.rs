//! Unified CLI arena for Monopoly Deal (Classic "With Mercy" + No Mercy G3071):
//! verification, benchmarking, pairwise matrix reports, strategy ablations,
//! pure-Rust PPO/PFSP/Linear-ES/Genome-ES training, and Grand Championship evaluation.

// The browser calls the library through wasm_api. The CLI needs native files, sockets and threads.
#![cfg_attr(target_arch = "wasm32", no_main)]
#![cfg(not(target_arch = "wasm32"))]

use monopoly_deal::analytics::{
    run_full_matrix_report, run_strategy_ablations, AblationConfig, MatrixConfig,
};
use monopoly_deal::analyzer::{run_disagreement_analysis, AnalyzerConfig};
use monopoly_deal::apex::{ApexBot, APEX_PROFILE_FIELD_NAMES};
use monopoly_deal::apex_tune::{train_apex_es, ApexTuneConfig};
use monopoly_deal::arena::{play_game, run_league, train_genome_es};
use monopoly_deal::bots::{
    Bot, GenomeBot, GreedyBot, IsMctsBot, MlpPolicyBot, RandomBot, StrategyGenome, TurnBeamBot,
};
use monopoly_deal::cards::{Color, Ruleset};
use monopoly_deal::cfr_micro::{CfrReactionBot, CfrStudyReport};
use monopoly_deal::cli_play::{run_interactive_cli, PlayConfig};
use monopoly_deal::distill::{train_distill_pipeline, DistillConfig};
use monopoly_deal::rl_trainer::{
    load_genome_json, train_genome_league_es, train_linear_es, train_ppo_rust, EsConfig,
    LinearPolicyBot, PpoConfig,
};
use monopoly_deal::rng::Rng;
use monopoly_deal::search_pro::{AlphaDealMctsBot, GrandmasterBot};
use monopoly_deal::state::GameState;
use monopoly_deal::web_server;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let cmd = args.get(1).map(|s| s.as_str()).unwrap_or("help");

    match cmd {
        "dealfish-bench" | "dealfish-explain" | "h2h" | "mine-alpha" | "audit" => {
            if let Err(message) = monopoly_deal::suphx_net::experiments::run(cmd, &args[2..]) {
                eprintln!("{message}");
                std::process::exit(2);
            }
        }
        "verify" => cmd_verify(),
        "bench" => cmd_bench(),
        "tournament" => cmd_tournament(&args[2..]),
        "matrix" => cmd_matrix(&args[2..]),
        "ablations" => cmd_ablations(&args[2..]),
        "train-es" => cmd_train_es(&args[2..]),
        "train-ppo" => cmd_train_ppo(&args[2..], false),
        "train-ppo-pro" => cmd_train_ppo(&args[2..], true),
        "train-distill" => cmd_train_distill(&args[2..]),
        "train-linear" => cmd_train_linear(&args[2..]),
        "train-genome" => cmd_train_genome(&args[2..]),
        "train-apex" => cmd_train_apex(&args[2..]),
        "study" => {
            if let Err(message) = monopoly_deal::study::run_cli(&args[2..]) {
                eprintln!("{message}");
                std::process::exit(2);
            }
        }
        "trace" => {
            if let Err(message) = monopoly_deal::trace::run_cli(&args[2..]) {
                eprintln!("{message}");
                std::process::exit(2);
            }
        }
        "export-suphx" => {
            if let Err(message) = monopoly_deal::suphx::run_export_cli(&args[2..]) {
                eprintln!("{message}");
                std::process::exit(2);
            }
        }
        "export-gen2" => {
            if let Err(message) = monopoly_deal::suphx_net::experiments::run_export(&args[2..]) {
                eprintln!("{message}");
                std::process::exit(2);
            }
        }
        "play" => cmd_play(&args[2..]),
        "serve" => cmd_serve(&args[2..]),
        "cfr-study" => cmd_cfr_study(&args[2..]),
        "analyze" => cmd_analyze(&args[2..]),
        _ => {
            eprintln!("Usage: md-arena <command> [args]");
            eprintln!("  dealfish-bench <classic|no_mercy> <players> <deals> <threads> --model FILE [--seed N] [--opponent apex|previous] [--baseline]");
            eprintln!("  h2h <classic|no_mercy> <players> <deals> <threads> --model FILE --champ ENGINE [--champ ENGINE ...] [--base gen0] [--seed N] [--out DEALS.csv]");
            eprintln!("  mine-alpha <classic|no_mercy> <players> <games> <threads> --model FILE --champ ENGINE [--base gen0] [--seed N] [--worlds 64] [--out FILE.jsonl]");
            eprintln!("      ENGINE is gen0, gen1, or endgame and payments joined with +, then an optional @FILE network");
            eprintln!("  dealfish-explain <classic|no_mercy> <players> <games> --model FILE [--seed N] [--out FILE]");
            eprintln!("  play <classic|no_mercy> [players=2] [bot=apex_rl]            Interactive terminal tabletop & Apex Coach");
            eprintln!("  serve [port=8787] [--checkpoints <dir>]                      Interactive playable web table & Apex Coach");
            eprintln!("  verify                                                       Exhaustive rule & invariant fuzzing");
            eprintln!("  bench                                                        Engine & GrandmasterBot speed benchmark");
            eprintln!("  tournament <classic|no_mercy> <2..5> <games> [bot flags...]  Multi-bot league");
            eprintln!("  matrix <classic|no_mercy> <2..5> <pairs> <threads> <out.json> [bot flags...]");
            eprintln!("  ablations <pairs> <threads> <out.json> [players=2]");
            eprintln!("  cfr-study <out.json> [iterations=20000]                      Exact CFR+ micro-game Nash equilibria");
            eprintln!("  analyze <classic|no_mercy> <games> <out.json> [--threads N] [--sims N] [--rollouts N] [--seed S]");
            eprintln!("  train-ppo <classic|no_mercy> <2..5> <iters> <eps> <hidden> <threads> <out_dir> [tag] [--strong-pool] [--init <mdn1>]");
            eprintln!("  train-ppo-pro <classic|no_mercy> <2..5> <iters> <eps> <hidden> <threads> <out_dir> [tag] [--init <mdn1>]");
            eprintln!("  train-distill <classic|no_mercy> <2..5> <teacher_games> <epochs> <ppo_iters> <hidden> <threads> <out_dir> [tag]");
            eprintln!("  train-linear <classic|no_mercy> <2..5> <gens> <pop> <games> <threads> <out_dir> [tag]");
            eprintln!("  train-genome <classic|no_mercy> <2..5> <gens> <pop> <games> <threads> <out_dir> [tag]");
            eprintln!("  train-apex <classic|no_mercy> <2..5> <gens> <pop> <games> <threads> <out.json> [ppo.mdn1] [eval_games]");
            eprintln!("  study <format|rules|challenge|salvage-challenge|situations|matrix|power|remove-one|remove-all> <classic|no_mercy> <2..5> <deals> <threads> <out.jsonl> [--profile p.json] [--budget plays] [--rollouts n] [--seed n] [--without Kind,...] [--only name,... | p.json,... | name=p.json,...]");
            eprintln!("  trace <classic|no_mercy> <2..5> <games> <seed> <out.jsonl>   Record games for an outside rules check");
            eprintln!("  export-suphx <classic|no_mercy> <2..5> <games> <threads> <out.suphx> [--profile p.json] [--budget 40] [--rollouts 0] [--seed 20261226] [--eps 0.05] [--max-actions 64]");
            eprintln!("  export-gen2 <classic|no_mercy> <2..4> <games> <threads> <out.mdsx2> --model m.mdsw [--engine gen2] [--seed 20261228] [--first-game 0] [--eps 0.05] [--max-actions 128]");
            eprintln!("\nOptional bot flags for tournament/matrix:");
            eprintln!("  --no-base                 Skip default baseline bots");
            eprintln!("  --gm                      Include GrandmasterBot");
            eprintln!("  --cfr-gm                  Include CfrReactionBot(GrandmasterBot)");
            eprintln!("  --cfr-apex <sims>         Include CfrReactionBot(ApexBot(sims))");
            eprintln!("  --alphadeal <sims>        Include AlphaDealMctsBot(sims, 3)");
            eprintln!("  --alphadeal-mlp <sims>:<label>:<path>  AlphaDealMctsBot guided by MDN1 MLP");
            eprintln!("  --apex <sims>             Include baseline ApexBot(sims)");
            eprintln!("  --apex-budget <plays>     ApexBot(0) with this many simulated plays per decision (default 360)");
            eprintln!("  --apex-mlp <sims>:<label>:<path>  Baseline ApexBot guided by MDN1 MLP");
            eprintln!("  --apex-profile <path|sims:label:path>  ApexBot loaded with evolved profile JSON");
            eprintln!("  --apex-profile-mlp <sims>:<label>:<profile.json>:<mlp.mdn1>  Evolved ApexBot + MDN1 MLP");
            eprintln!("  --mlp <label>:<path>      Load MlpPolicyBot (.mdn1)");
            eprintln!("  --linear <label>:<path>   Load LinearPolicyBot (.mdl1)");
            eprintln!("  --genome <label>:<path>   Load GenomeBot from genome.json (best)");
            eprintln!("  --beam-genome <label>:<path>  TurnBeamBot using genome.json (best)");
        }
    }
}

fn parse_bots(ruleset: Ruleset, flags: &[String]) -> Vec<Arc<dyn Bot>> {
    let skip_base = flags.iter().any(|f| f == "--no-base");
    let mut bots: Vec<Arc<dyn Bot>> = Vec::new();
    if !skip_base {
        bots.push(Arc::new(GreedyBot));
        bots.push(Arc::new(GenomeBot::new("balanced", StrategyGenome::balanced())));
        bots.push(Arc::new(GenomeBot::new("rush_builder", StrategyGenome::rush_builder())));
        bots.push(Arc::new(GenomeBot::new("fortress_banker", StrategyGenome::fortress_banker())));
        bots.push(Arc::new(GenomeBot::new(
            "no_mercy_predator",
            StrategyGenome::no_mercy_predator(),
        )));
        bots.push(Arc::new(GenomeBot::new("stealth_ambush", StrategyGenome::stealth_ambush())));
        bots.push(Arc::new(TurnBeamBot::new(
            "turn_beam_4",
            if ruleset == Ruleset::NoMercy {
                StrategyGenome::no_mercy_predator()
            } else {
                StrategyGenome::balanced()
            },
            4,
        )));
    }

    let mut i = 0;
    while i < flags.len() {
        match flags[i].as_str() {
            "--random" => {
                bots.push(Arc::new(RandomBot));
                i += 1;
            }
            "--greedy" => {
                bots.push(Arc::new(GreedyBot));
                i += 1;
            }
            "--balanced" => {
                bots.push(Arc::new(GenomeBot::new("balanced", StrategyGenome::balanced())));
                i += 1;
            }
            "--predator" => {
                bots.push(Arc::new(GenomeBot::new(
                    "no_mercy_predator",
                    StrategyGenome::no_mercy_predator(),
                )));
                i += 1;
            }
            "--beam4" => {
                bots.push(Arc::new(TurnBeamBot::new(
                    "turn_beam_4",
                    if ruleset == Ruleset::NoMercy {
                        StrategyGenome::no_mercy_predator()
                    } else {
                        StrategyGenome::balanced()
                    },
                    4,
                )));
                i += 1;
            }
            "--mcts" if i + 1 < flags.len() => {
                let sims: usize = flags[i + 1].parse().unwrap_or(24);
                bots.push(Arc::new(IsMctsBot::new(
                    format!("is_mcts_{sims}"),
                    if ruleset == Ruleset::NoMercy {
                        StrategyGenome::no_mercy_predator()
                    } else {
                        StrategyGenome::balanced()
                    },
                    sims,
                    16,
                )));
                i += 2;
            }
            "--gm" => {
                bots.push(Arc::new(GrandmasterBot::new("grandmaster")));
                i += 1;
            }
            "--cfr-gm" => {
                bots.push(Arc::new(CfrReactionBot::new(
                    "cfr_grandmaster",
                    GrandmasterBot::new("grandmaster"),
                )));
                i += 1;
            }
            "--cfr-apex" if i + 1 < flags.len() => {
                let sims: usize = flags[i + 1].parse().unwrap_or(48);
                bots.push(Arc::new(CfrReactionBot::new(
                    format!("cfr_apex_{sims}"),
                    ApexBot::new(format!("apex_{sims}"), sims),
                )));
                i += 2;
            }
            "--alphadeal" if i + 1 < flags.len() => {
                let sims: usize = flags[i + 1].parse().unwrap_or(64);
                bots.push(Arc::new(AlphaDealMctsBot::new(
                    format!("alphadeal_{sims}"),
                    sims,
                    3,
                )));
                i += 2;
            }
            "--alphadeal-mlp" if i + 1 < flags.len() => {
                let parts: Vec<&str> = flags[i + 1].splitn(3, ':').collect();
                if parts.len() == 3 {
                    let sims: usize = parts[0].parse().unwrap_or(64);
                    match MlpPolicyBot::load_bin(parts[1], Path::new(parts[2])) {
                        Ok(mlp) => {
                            bots.push(Arc::new(
                                AlphaDealMctsBot::new(parts[1], sims, 3).with_policy(mlp),
                            ));
                        }
                        Err(e) => eprintln!("Failed to load alphadeal-mlp {}: {e}", flags[i + 1]),
                    }
                }
                i += 2;
            }
            "--apex" if i + 1 < flags.len() => {
                let sims: usize = flags[i + 1].parse().unwrap_or(64);
                bots.push(Arc::new(ApexBot::new(format!("apex_{sims}"), sims)));
                i += 2;
            }
            "--apex-budget" if i + 1 < flags.len() => {
                let budget: usize = flags[i + 1].parse().unwrap_or(360);
                bots.push(Arc::new(ApexBot::new(format!("apex_b{budget}"), 0).with_plan_budget(budget)));
                i += 2;
            }
            "--apex-v1" if i + 1 < flags.len() => {
                let sims: usize = flags[i + 1].parse().unwrap_or(48);
                bots.push(Arc::new(
                    ApexBot::new("apex_v1", sims).with_public_memory(false),
                ));
                i += 2;
            }
            "--apex-belief-v2" if i + 1 < flags.len() => {
                let sims: usize = flags[i + 1].parse().unwrap_or(48);
                bots.push(Arc::new(
                    ApexBot::new("apex_belief_v2", sims).with_public_memory(true),
                ));
                i += 2;
            }
            "--apex-mlp" if i + 1 < flags.len() => {
                let parts: Vec<&str> = flags[i + 1].splitn(3, ':').collect();
                if parts.len() == 3 {
                    let sims: usize = parts[0].parse().unwrap_or(64);
                    match MlpPolicyBot::load_bin(parts[1], Path::new(parts[2])) {
                        Ok(mlp) => {
                            bots.push(Arc::new(ApexBot::new(parts[1], sims).with_mlp(mlp)));
                        }
                        Err(e) => eprintln!("Failed to load apex-mlp {}: {e}", flags[i + 1]),
                    }
                }
                i += 2;
            }
            "--apex-hybrid" if i + 1 < flags.len() => {
                let parts: Vec<&str> = flags[i + 1].splitn(4, ':').collect();
                if parts.len() == 4 {
                    let sims: usize = parts[0].parse().unwrap_or(64);
                    match (
                        MlpPolicyBot::load_bin(parts[1], Path::new(parts[2])),
                        LinearPolicyBot::load_bin(parts[1], Path::new(parts[3])),
                    ) {
                        (Ok(mlp), Ok(lin)) => {
                            bots.push(Arc::new(ApexBot::new(parts[1], sims).with_hybrid(mlp, lin)));
                        }
                        (Err(e), _) | (_, Err(e)) => {
                            eprintln!("Failed to load apex-hybrid {}: {e}", flags[i + 1])
                        }
                    }
                }
                i += 2;
            }
            "--apex-profile-hybrid" if i + 1 < flags.len() => {
                let parts: Vec<&str> = flags[i + 1].splitn(5, ':').collect();
                if parts.len() == 5 {
                    let sims: usize = parts[0].parse().unwrap_or(48);
                    match (
                        ApexBot::new(parts[1], sims).with_profile_file(Path::new(parts[2])),
                        MlpPolicyBot::load_bin(parts[1], Path::new(parts[3])),
                        LinearPolicyBot::load_bin(parts[1], Path::new(parts[4])),
                    ) {
                        (Ok(b), Ok(mlp), Ok(lin)) => {
                            bots.push(Arc::new(b.with_hybrid(mlp, lin)));
                        }
                        (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => {
                            eprintln!("Failed to load apex-profile-hybrid {}: {e}", flags[i + 1]);
                        }
                    }
                }
                i += 2;
            }
            "--apex-profile" if i + 1 < flags.len() => {
                let raw = &flags[i + 1];
                let parts: Vec<&str> = raw.splitn(3, ':').collect();
                let (sims, label, path) = if parts.len() == 3 && parts[0].parse::<usize>().is_ok() {
                    (parts[0].parse::<usize>().unwrap(), parts[1].to_string(), Path::new(parts[2]))
                } else {
                    (48usize, "apex_v2_48".to_string(), Path::new(raw.as_str()))
                };
                match ApexBot::new(label, sims).with_profile_file(path) {
                    Ok(b) => bots.push(Arc::new(b)),
                    Err(e) => eprintln!("Failed to load apex-profile {raw}: {e}"),
                }
                i += 2;
            }
            "--apex-profile-mlp" if i + 1 < flags.len() => {
                let raw = &flags[i + 1];
                let parts: Vec<&str> = raw.splitn(4, ':').collect();
                if parts.len() == 4 {
                    let sims: usize = parts[0].parse().unwrap_or(48);
                    match (
                        ApexBot::new(parts[1], sims).with_profile_file(Path::new(parts[2])),
                        MlpPolicyBot::load_bin(parts[1], Path::new(parts[3])),
                    ) {
                        (Ok(apex), Ok(mlp)) => bots.push(Arc::new(apex.with_mlp(mlp))),
                        (Err(e), _) | (_, Err(e)) => {
                            eprintln!("Failed to load apex-profile-mlp {raw}: {e}")
                        }
                    }
                }
                i += 2;
            }
            "--mlp" if i + 1 < flags.len() => {
                let (label, pstr) = flags[i + 1].split_once(':').unwrap_or(("mlp_rl", &flags[i + 1]));
                match MlpPolicyBot::load_bin(label, Path::new(pstr)) {
                    Ok(b) => bots.push(Arc::new(b)),
                    Err(e) => eprintln!("Failed to load MLP {}: {e}", flags[i + 1]),
                }
                i += 2;
            }
            "--linear" if i + 1 < flags.len() => {
                let (label, pstr) = flags[i + 1].split_once(':').unwrap_or(("linear_es", &flags[i + 1]));
                match LinearPolicyBot::load_bin(label, Path::new(pstr)) {
                    Ok(b) => bots.push(Arc::new(b)),
                    Err(e) => eprintln!("Failed to load LinearPolicyBot {}: {e}", flags[i + 1]),
                }
                i += 2;
            }
            "--genome" if i + 1 < flags.len() => {
                let (label, pstr) = flags[i + 1].split_once(':').unwrap_or(("evolved_genome", &flags[i + 1]));
                match load_genome_json(Path::new(pstr), "best") {
                    Ok(g) => bots.push(Arc::new(GenomeBot::new(label, g))),
                    Err(e) => eprintln!("Failed to load genome {}: {e}", flags[i + 1]),
                }
                i += 2;
            }
            "--beam-genome" if i + 1 < flags.len() => {
                let (label, pstr) = flags[i + 1].split_once(':').unwrap_or(("evolved_beam", &flags[i + 1]));
                match load_genome_json(Path::new(pstr), "best") {
                    Ok(g) => bots.push(Arc::new(TurnBeamBot::new(label, g, 4))),
                    Err(e) => eprintln!("Failed to load beam-genome {}: {e}", flags[i + 1]),
                }
                i += 2;
            }
            _ => {
                i += 1;
            }
        }
    }
    bots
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
                state.verify_invariants().unwrap_or_else(|e| {
                    panic!("Initial invariant failed ({ruleset:?} {num_players}P seed={seed}): {e}")
                });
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
        let n = 1000usize;
        let mut total_turns = 0u64;
        for i in 0..n {
            let mo = play_game(ruleset, &[&b1, &b2], 1000 + i as u64);
            total_turns += mo.turns as u64;
        }
        let dt = start.elapsed().as_secs_f64();
        println!(
            "BENCH {:?} 2P Greedy: {} games in {:.2}s = {:.0} games/sec (avg {:.1} turns)",
            ruleset,
            n,
            dt,
            n as f64 / dt,
            total_turns as f64 / n as f64
        );

        let gm = GrandmasterBot::new("gm");
        let pred = GenomeBot::new("pred", StrategyGenome::no_mercy_predator());
        let gstart = Instant::now();
        let gn = 40usize;
        let mut gm_wins = 0u32;
        for i in 0..gn {
            let mo = if i % 2 == 0 {
                play_game(ruleset, &[&gm, &pred], 5000 + (i / 2) as u64)
            } else {
                play_game(ruleset, &[&pred, &gm], 5000 + (i / 2) as u64)
            };
            if mo.winner == Some(i % 2) {
                gm_wins += 1;
            }
        }
        let gdt = gstart.elapsed().as_secs_f64();
        println!(
            "BENCH {:?} 2P Grandmaster vs Predator: {gm_wins}/{gn} wins ({:.1}%) in {:.2}s ({:.1} ms/game)",
            ruleset,
            gm_wins as f64 * 100.0 / gn as f64,
            gdt,
            gdt * 1000.0 / gn as f64
        );
    }
}

fn cmd_tournament(args: &[String]) {
    let ruleset = args
        .first()
        .and_then(|s| Ruleset::from_str(s))
        .unwrap_or(Ruleset::NoMercy);
    let num_players: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(2);
    let games: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(200);
    let bots = parse_bots(ruleset, if args.len() > 3 { &args[3..] } else { &[] });

    let start = Instant::now();
    let (standings, _pairwise, tel) = run_league(ruleset, num_players, &bots, games, 20261225);
    println!(
        "\n=== MONOPOLY DEAL LEAGUE: {:?} ({}P) | {} games in {:.2}s ===",
        ruleset,
        num_players,
        tel.total_games,
        start.elapsed().as_secs_f64()
    );
    println!("{:<24} {:>7} {:>7} {:>8} {:>7}", "Bot", "Wins", "Games", "WinRate", "Elo");
    for s in &standings {
        println!(
            "{:<24} {:>7} {:>7} {:>7.1}% {:>7.1}",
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
    let mut cv: Vec<(Color, u32)> = Color::ALL
        .iter()
        .map(|&c| (c, tel.color_win_counts[c.idx()]))
        .collect();
    cv.sort_by(|a, b| b.1.cmp(&a.1));
    println!("Top Winning Set Colors:");
    for (c, cnt) in cv.iter().take(6) {
        println!("  {:<12}: {}", c.name(), cnt);
    }
}

fn cmd_matrix(args: &[String]) {
    let ruleset = args
        .first()
        .and_then(|s| Ruleset::from_str(s))
        .unwrap_or(Ruleset::NoMercy);
    let num_players: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(2);
    let pairs: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(60);
    let num_threads: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(4);
    let out_path = PathBuf::from(args.get(4).map(|s| s.as_str()).unwrap_or("results/matrix.json"));
    let bots = parse_bots(ruleset, if args.len() > 5 { &args[5..] } else { &[] });

    let start = Instant::now();
    let report = run_full_matrix_report(
        &bots,
        MatrixConfig {
            ruleset,
            num_players,
            pairs,
            base_seed: 20_261_225,
            num_threads,
        },
    );
    if let Some(parent) = out_path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(&out_path, report.to_json()).unwrap();
    println!(
        "\n=== MATRIX REPORT: {:?} ({}P, {} pairs/matchup, {} threads) in {:.2}s -> {} ===",
        ruleset,
        num_players,
        pairs,
        num_threads,
        start.elapsed().as_secs_f64(),
        out_path.display()
    );
    println!("{:<24} {:>7} {:>7} {:>8} {:>7}  95% CI", "Bot", "Wins", "Games", "WinRate", "BT-Elo");
    for s in &report.standings {
        println!(
            "{:<24} {:>7} {:>7} {:>7.1}% {:>7.1}  [{:.1}%, {:.1}%]",
            s.name,
            s.wins,
            s.games,
            s.win_rate * 100.0,
            s.elo,
            s.ci95.0 * 100.0,
            s.ci95.1 * 100.0
        );
    }
}

fn cmd_ablations(args: &[String]) {
    let pairs: usize = args.first().and_then(|s| s.parse().ok()).unwrap_or(100);
    let threads: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(4);
    let out_path = PathBuf::from(args.get(2).map(|s| s.as_str()).unwrap_or("results/ablations.json"));
    let num_players: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(2);

    let mut cfg = AblationConfig::new(pairs, threads);
    cfg.num_players = num_players;
    let start = Instant::now();
    let report = run_strategy_ablations(&cfg);
    if let Some(parent) = out_path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(&out_path, report.to_json()).unwrap();
    println!(
        "ABLATIONS COMPLETE ({} pairs/arm, {}P, {} threads) in {:.2}s -> {}",
        pairs,
        num_players,
        threads,
        start.elapsed().as_secs_f64(),
        out_path.display()
    );
    for c in &report.curves {
        if let Some(best) = c.best() {
            println!(
                "  [{:<8}] {:<24} best={:<6} delta={:+.1}% (CI [{:+.1}%, {:+.1}%]) sig={}",
                c.ruleset.name(),
                c.id,
                best.value,
                best.delta * 100.0,
                best.delta_ci95.map(|x| x.0 * 100.0).unwrap_or(0.0),
                best.delta_ci95.map(|x| x.1 * 100.0).unwrap_or(0.0),
                best.significant
            );
        }
    }
}

fn cmd_train_es(args: &[String]) {
    let ruleset = args.first().and_then(|s| Ruleset::from_str(s)).unwrap_or(Ruleset::NoMercy);
    let num_players: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(2);
    let gens: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(15);
    let pop: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(16);
    let eval_g: usize = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(40);
    let best = train_genome_es(ruleset, num_players, gens, pop, eval_g, 424242);
    println!("EVOLVED GENOME ({:?} {}P): {:?}", ruleset, num_players, best.to_vec());
}

fn cmd_train_ppo(args: &[String], pro_mode: bool) {
    let mut positional: Vec<&str> = Vec::new();
    let mut strong_pool = pro_mode;
    let mut init_actor: Option<PathBuf> = None;
    let mut resume = true;
    let mut lr_override: Option<f64> = None;
    let mut lr_min_override: Option<f64> = None;
    let mut shaping_override: Option<f64> = None;
    let mut entropy_start_override: Option<f64> = None;
    let mut entropy_end_override: Option<f64> = None;
    let mut self_play_override: Option<f64> = None;
    let mut critic_warmup_override: Option<usize> = None;
    let mut eval_games_override: Option<usize> = None;
    let mut eval_every_override: Option<usize> = None;
    let mut seed_override: Option<u64> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--strong-pool" => {
                strong_pool = true;
                i += 1;
            }
            "--no-resume" => {
                resume = false;
                i += 1;
            }
            "--init" if i + 1 < args.len() => {
                init_actor = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--lr" if i + 1 < args.len() => {
                lr_override = args[i + 1].parse().ok();
                i += 2;
            }
            "--lr-min" if i + 1 < args.len() => {
                lr_min_override = args[i + 1].parse().ok();
                i += 2;
            }
            "--shaping" if i + 1 < args.len() => {
                shaping_override = args[i + 1].parse().ok();
                i += 2;
            }
            "--entropy-start" if i + 1 < args.len() => {
                entropy_start_override = args[i + 1].parse().ok();
                i += 2;
            }
            "--entropy-end" if i + 1 < args.len() => {
                entropy_end_override = args[i + 1].parse().ok();
                i += 2;
            }
            "--self-play" if i + 1 < args.len() => {
                self_play_override = args[i + 1].parse().ok();
                i += 2;
            }
            "--critic-warmup" if i + 1 < args.len() => {
                critic_warmup_override = args[i + 1].parse().ok();
                i += 2;
            }
            "--eval-games" if i + 1 < args.len() => {
                eval_games_override = args[i + 1].parse().ok();
                i += 2;
            }
            "--eval-every" if i + 1 < args.len() => {
                eval_every_override = args[i + 1].parse().ok();
                i += 2;
            }
            "--seed" if i + 1 < args.len() => {
                seed_override = args[i + 1].parse().ok();
                i += 2;
            }
            other => {
                positional.push(other);
                i += 1;
            }
        }
    }

    let ruleset = positional
        .first()
        .and_then(|s| Ruleset::from_str(s))
        .unwrap_or(Ruleset::NoMercy);
    let num_players: usize = positional.get(1).and_then(|s| s.parse().ok()).unwrap_or(2);
    let iters: usize = positional.get(2).and_then(|s| s.parse().ok()).unwrap_or(80);
    let eps: usize = positional.get(3).and_then(|s| s.parse().ok()).unwrap_or(128);
    let default_hidden = if pro_mode && init_actor.is_none() { 192 } else { 128 };
    let hidden: usize = positional
        .get(4)
        .and_then(|s| s.parse().ok())
        .unwrap_or(default_hidden);
    let threads: usize = positional.get(5).and_then(|s| s.parse().ok()).unwrap_or(4);
    let out_dir = PathBuf::from(positional.get(6).copied().unwrap_or("checkpoints"));
    let default_prefix = if pro_mode { "ppo_v2" } else { "ppo" };
    let tag = positional
        .get(7)
        .map(|s| (*s).to_string())
        .unwrap_or_else(|| format!("{default_prefix}_{}_{}p", ruleset.name(), num_players));

    let mut cfg = PpoConfig::new(ruleset, num_players, out_dir);
    cfg.iterations = iters;
    cfg.episodes_per_iter = eps;
    cfg.hidden = hidden;
    cfg.critic_hidden = hidden;
    cfg.num_threads = threads;
    cfg.tag = tag;
    cfg.strong_pool = strong_pool;
    cfg.init_actor = init_actor;
    cfg.resume = resume;
    cfg.eval_every = (iters / 10).max(5);
    cfg.checkpoint_every = (iters / 10).max(5);
    cfg.eval_games = 40;

    if strong_pool {
        cfg.self_play_frac = 0.20;
        cfg.pfsp_power = 3.0;
        cfg.max_snapshots = 6;
        if cfg.init_actor.is_some() {
            cfg.lr = 1.5e-4;
            cfg.lr_min = 1.5e-5;
            cfg.entropy_start = 0.008;
            cfg.entropy_end = 0.0015;
            cfg.shaping = 0.05;
            cfg.shaping_anneal_frac = 0.4;
            cfg.critic_warmup_iters = 4;
        } else {
            cfg.shaping = 0.25;
            cfg.shaping_anneal_frac = 0.6;
        }
    }

    if let Some(v) = lr_override {
        cfg.lr = v;
    }
    if let Some(v) = lr_min_override {
        cfg.lr_min = v;
    }
    if let Some(v) = shaping_override {
        cfg.shaping = v;
    }
    if let Some(v) = entropy_start_override {
        cfg.entropy_start = v;
    }
    if let Some(v) = entropy_end_override {
        cfg.entropy_end = v;
    }
    if let Some(v) = self_play_override {
        cfg.self_play_frac = v;
    }
    if let Some(v) = critic_warmup_override {
        cfg.critic_warmup_iters = v;
    }
    if let Some(v) = eval_games_override {
        cfg.eval_games = v;
    }
    if let Some(v) = eval_every_override {
        cfg.eval_every = v;
    }
    if let Some(v) = seed_override {
        cfg.seed = v;
    }

    let start = Instant::now();
    let res = train_ppo_rust(&cfg).expect("train_ppo_rust failed");
    let mean_best = res.best_heldout.iter().map(|(_, v)| *v).sum::<f64>()
        / res.best_heldout.len().max(1) as f64;
    let mean_latest = res.latest_heldout.iter().map(|(_, v)| *v).sum::<f64>()
        / res.latest_heldout.len().max(1) as f64;
    println!(
        "PPO DONE ({:?} {}P strong_pool={} init={:?}) in {:.1}s | heldout_best={:.1}% | heldout_latest={:.1}% | out_dir={}",
        ruleset,
        num_players,
        cfg.strong_pool,
        cfg.init_actor,
        start.elapsed().as_secs_f64(),
        mean_best * 100.0,
        mean_latest * 100.0,
        cfg.out_dir.display()
    );
    for (opp, wr) in &res.best_heldout {
        println!("  vs {:<20}: {:.1}%", opp, wr * 100.0);
    }
}

fn cmd_train_distill(args: &[String]) {
    let ruleset = args.first().and_then(|s| Ruleset::from_str(s)).unwrap_or(Ruleset::NoMercy);
    let num_players: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(2);
    let teacher_games: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(800);
    let distill_epochs: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(20);
    let ppo_iters: usize = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(140);
    let hidden: usize = args.get(5).and_then(|s| s.parse().ok()).unwrap_or(192);
    let threads: usize = args.get(6).and_then(|s| s.parse().ok()).unwrap_or(4);
    let out_dir = PathBuf::from(args.get(7).map(|s| s.as_str()).unwrap_or("checkpoints"));
    let tag = args
        .get(8)
        .cloned()
        .unwrap_or_else(|| format!("az_distill_{}_{}p", ruleset.name(), num_players));

    let mut cfg = DistillConfig::new(ruleset, num_players, out_dir);
    cfg.teacher_games = teacher_games;
    cfg.distill_epochs = distill_epochs;
    cfg.ppo_iterations = ppo_iters;
    cfg.hidden = hidden;
    cfg.critic_hidden = hidden;
    cfg.num_threads = threads;
    cfg.tag = tag;

    let res = train_distill_pipeline(&cfg).expect("train_distill_pipeline failed");
    let distilled_mean = res.distill.fixed_win_rates.iter().map(|(_, v)| *v).sum::<f64>()
        / res.distill.fixed_win_rates.len().max(1) as f64;
    println!(
        "AZ-DISTILL DONE ({:?} {}P) in {:.1}s | samples={} (apex={}, gm={}, gen={:.1}s) | \
         val_ce {:.4}->{:.4} | val_top1 {:.1}%->{:.1}% (apex={:.1}%, gm={:.1}%) | \
         distilled_fixed={:.1}% | best={}",
        ruleset,
        num_players,
        res.total_secs,
        res.teacher_samples,
        res.apex_samples,
        res.gm_samples,
        res.generation_secs,
        res.distill.initial_val.ce_loss,
        res.distill.best_val.ce_loss,
        res.distill.initial_val.top1_acc * 100.0,
        res.distill.best_val.top1_acc * 100.0,
        res.distill.best_val.top1_apex * 100.0,
        res.distill.best_val.top1_gm * 100.0,
        distilled_mean * 100.0,
        res.best_mdn1_path.display(),
    );
    if let Some(ppo) = &res.ppo {
        let mean_best = ppo.best_heldout.iter().map(|(_, v)| *v).sum::<f64>()
            / ppo.best_heldout.len().max(1) as f64;
        let mean_latest = ppo.latest_heldout.iter().map(|(_, v)| *v).sum::<f64>()
            / ppo.latest_heldout.len().max(1) as f64;
        println!(
            "  PPO Stage 3 heldout_best={:.1}% | heldout_latest={:.1}%",
            mean_best * 100.0,
            mean_latest * 100.0,
        );
        for (opp, wr) in &ppo.best_heldout {
            println!("    vs {:<20}: {:.1}%", opp, wr * 100.0);
        }
    }
}

fn cmd_train_linear(args: &[String]) {
    let ruleset = args.first().and_then(|s| Ruleset::from_str(s)).unwrap_or(Ruleset::NoMercy);
    let num_players: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(2);
    let gens: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(60);
    let pop: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(48);
    let games: usize = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(48);
    let threads: usize = args.get(5).and_then(|s| s.parse().ok()).unwrap_or(4);
    let out_dir = PathBuf::from(args.get(6).map(|s| s.as_str()).unwrap_or("checkpoints"));
    let tag = args
        .get(7)
        .cloned()
        .unwrap_or_else(|| format!("linear_{}_{}p", ruleset.name(), num_players));

    let mut cfg = EsConfig::linear(ruleset, num_players, out_dir);
    cfg.generations = gens;
    cfg.population = pop;
    cfg.games_per_eval = games;
    cfg.num_threads = threads;
    cfg.tag = tag;
    cfg.eval_every = (gens / 10).max(5);
    cfg.checkpoint_every = (gens / 10).max(5);

    let start = Instant::now();
    let res = train_linear_es(&cfg, None).expect("train_linear_es failed");
    let mean_best = res.best_heldout.iter().map(|(_, v)| *v).sum::<f64>()
        / res.best_heldout.len().max(1) as f64;
    println!(
        "LINEAR-ES DONE ({:?} {}P) in {:.1}s | heldout_best={:.1}% | out_dir={}",
        ruleset,
        num_players,
        start.elapsed().as_secs_f64(),
        mean_best * 100.0,
        cfg.out_dir.display()
    );
    for (opp, wr) in &res.best_heldout {
        println!("  vs {:<20}: {:.1}%", opp, wr * 100.0);
    }
}

fn cmd_train_genome(args: &[String]) {
    let ruleset = args.first().and_then(|s| Ruleset::from_str(s)).unwrap_or(Ruleset::NoMercy);
    let num_players: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(2);
    let gens: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(40);
    let pop: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(32);
    let games: usize = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(48);
    let threads: usize = args.get(5).and_then(|s| s.parse().ok()).unwrap_or(4);
    let out_dir = PathBuf::from(args.get(6).map(|s| s.as_str()).unwrap_or("checkpoints"));
    let tag = args
        .get(7)
        .cloned()
        .unwrap_or_else(|| format!("genome_{}_{}p", ruleset.name(), num_players));

    let mut cfg = EsConfig::genome(ruleset, num_players, out_dir);
    cfg.generations = gens;
    cfg.population = pop;
    cfg.games_per_eval = games;
    cfg.num_threads = threads;
    cfg.tag = tag;
    cfg.eval_every = (gens / 8).max(4);
    cfg.checkpoint_every = (gens / 8).max(4);

    let start = Instant::now();
    let res = train_genome_league_es(&cfg, None).expect("train_genome_league_es failed");
    let mean_best = res.best_heldout.iter().map(|(_, v)| *v).sum::<f64>()
        / res.best_heldout.len().max(1) as f64;
    println!(
        "GENOME-ES DONE ({:?} {}P) in {:.1}s | heldout_best={:.1}% | out_dir={}",
        ruleset,
        num_players,
        start.elapsed().as_secs_f64(),
        mean_best * 100.0,
        cfg.out_dir.display()
    );
    for (opp, wr) in &res.best_heldout {
        println!("  vs {:<20}: {:.1}%", opp, wr * 100.0);
    }
}

fn cmd_train_apex(args: &[String]) {
    let ruleset = args.first().and_then(|s| Ruleset::from_str(s)).unwrap_or(Ruleset::NoMercy);
    let num_players: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(2);
    let gens: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(20);
    let pop: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(16);
    let games: usize = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(24);
    let threads: usize = args.get(5).and_then(|s| s.parse().ok()).unwrap_or(2);
    let out_path = PathBuf::from(
        args.get(6)
            .cloned()
            .unwrap_or_else(|| format!("checkpoints/apex_profile_{}_{}p.json", ruleset.name(), num_players)),
    );
    let ppo_path = args.get(7).and_then(|s| {
        if s.is_empty() || s == "-" || s == "none" {
            None
        } else {
            Some(PathBuf::from(s))
        }
    });
    let eval_games: usize = args
        .get(8)
        .and_then(|s| s.parse().ok())
        .unwrap_or(if num_players == 2 { 80 } else { 48 });

    let mut cfg = ApexTuneConfig::new(ruleset, num_players, out_path);
    cfg.generations = gens;
    cfg.population = pop;
    cfg.games_per_eval = games;
    cfg.num_threads = threads;
    cfg.ppo_path = ppo_path;
    cfg.eval_games = eval_games;
    cfg.eval_every = (gens / 5).max(3);

    let start = Instant::now();
    let res = train_apex_es(&cfg).expect("train_apex_es failed");
    let mean = |xs: &[(String, f64)]| xs.iter().map(|(_, v)| *v).sum::<f64>() / xs.len().max(1) as f64;
    let base_ho = mean(&res.baseline_heldout);
    let best_ho = mean(&res.best_heldout);
    println!(
        "\nAPEX-ES DONE ({:?} {}P) in {:.1}s | val: {:.2}% -> {:.2}% | heldout: {:.2}% -> {:.2}% ({:+.2}%) | out={}",
        ruleset,
        num_players,
        start.elapsed().as_secs_f64(),
        res.baseline_val_score * 100.0,
        res.best_val_score * 100.0,
        base_ho * 100.0,
        best_ho * 100.0,
        (best_ho - base_ho) * 100.0,
        cfg.out_path.display()
    );
    for ((opp, b), (_, e)) in res.baseline_heldout.iter().zip(&res.best_heldout) {
        println!(
            "  vs {:<16}: {:.1}% -> {:.1}% ({:+.1}%)",
            opp,
            b * 100.0,
            e * 100.0,
            (e - b) * 100.0
        );
    }
    let bv = res.baseline.to_vec();
    let ev = res.best.to_vec();
    println!("  Key parameter shifts:");
    for (i, &name) in APEX_PROFILE_FIELD_NAMES.iter().enumerate() {
        let d = ev[i] - bv[i];
        if d.abs() > 1e-3 {
            println!("    {:<22}: {:7.3} -> {:7.3} ({:+7.3})", name, bv[i], ev[i], d);
        }
    }
}

fn cmd_play(args: &[String]) {
    let mut positional: Vec<&str> = Vec::new();
    let mut seed: Option<u64> = None;
    let mut bot_sims: Option<usize> = None;
    let mut coach_sims: Option<usize> = None;
    let mut checkpoints_dir: Option<PathBuf> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--seed" if i + 1 < args.len() => {
                seed = args[i + 1].parse().ok();
                i += 2;
            }
            "--sims" if i + 1 < args.len() => {
                bot_sims = args[i + 1].parse().ok();
                i += 2;
            }
            "--coach-sims" if i + 1 < args.len() => {
                coach_sims = args[i + 1].parse().ok();
                i += 2;
            }
            "--checkpoints" if i + 1 < args.len() => {
                checkpoints_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            other => {
                positional.push(other);
                i += 1;
            }
        }
    }

    let ruleset = positional
        .first()
        .and_then(|s| Ruleset::from_str(s))
        .unwrap_or(Ruleset::NoMercy);
    let num_players: usize = positional
        .get(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(2);
    let bot_spec = positional
        .get(2)
        .copied()
        .unwrap_or("apex_rl");

    let mut cfg = PlayConfig::new(ruleset, num_players, bot_spec);
    if let Some(s) = seed {
        cfg.seed = s;
    }
    if let Some(s) = bot_sims {
        cfg.bot_simulations = s;
    }
    if let Some(s) = coach_sims {
        cfg.coach_simulations = s;
    }
    cfg.checkpoints_dir = checkpoints_dir;

    if let Err(e) = run_interactive_cli(&cfg) {
        eprintln!("md-arena play failed: {e}");
        std::process::exit(1);
    }
}

fn cmd_serve(args: &[String]) {
    let mut port: u16 = 8787;
    let mut checkpoints_dir: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--port" | "-p" if i + 1 < args.len() => {
                if let Ok(p) = args[i + 1].parse::<u16>() {
                    port = p;
                }
                i += 2;
            }
            "--checkpoints" if i + 1 < args.len() => {
                checkpoints_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            s => {
                if let Ok(p) = s.parse::<u16>() {
                    port = p;
                }
                i += 1;
            }
        }
    }
    if let Err(e) = web_server::run_server(port, checkpoints_dir) {
        eprintln!("md-arena serve failed: {e}");
        std::process::exit(1);
    }
}

fn cmd_cfr_study(args: &[String]) {
    let out_path = PathBuf::from(
        args.first()
            .map(|s| s.as_str())
            .unwrap_or("results/cfr_equilibria.json"),
    );
    let iterations: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(20_000);

    let start = Instant::now();
    let report = CfrStudyReport::run(iterations);
    if let Some(parent) = out_path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(&out_path, report.to_json()).unwrap();

    println!(
        "\n=== CFR+ MICRO-GAME NASH EQUILIBRIUM STUDY ({} iters) in {:.2}s -> {} ===",
        iterations,
        start.elapsed().as_secs_f64(),
        out_path.display()
    );
    println!("Max exploitability across all 8 subgame solves: {:.6}", report.max_exploitability());

    println!("\n[Subgame 1: JSN Stack & Baiting Equilibrium]");
    for (label, j) in [("Classic ", &report.jsn_classic), ("No Mercy", &report.jsn_no_mercy)] {
        println!(
            "  {label} | val={:+.3} | exp={:.6} | A_bait(aJSN=0/1/2)=[{:.1}%, {:.1}%, {:.1}%] | D_jsn_bait(dJSN=1/2)=[{:.1}%, {:.1}%] | D_jsn_bomb(1/2)=[{:.1}%, {:.1}%] | A_counter(1/2)=[{:.1}%, {:.1}%]",
            j.solution.game_value_p0,
            j.solution.exploitability,
            j.p_attacker_bait_first[0] * 100.0,
            j.p_attacker_bait_first[1] * 100.0,
            j.p_attacker_bait_first[2] * 100.0,
            j.p_defender_jsn_bait[0] * 100.0,
            j.p_defender_jsn_bait[1] * 100.0,
            j.p_defender_jsn_bomb_immediate[0] * 100.0,
            j.p_defender_jsn_bomb_immediate[1] * 100.0,
            j.p_attacker_counter_bomb_immediate[0] * 100.0,
            j.p_attacker_counter_bomb_immediate[1] * 100.0,
        );
    }

    println!("\n[Subgame 2: No Mercy Tough Luck Category Nash]");
    for tl in [
        &report.tough_luck_early,
        &report.tough_luck_mid,
        &report.tough_luck_late,
    ] {
        println!(
            "  {:<5} | val={:+.3} | exp={:.6} | Call(Act/Prop/Mon)=[{:.1}%, {:.1}%, {:.1}%] | DefShape(KeepAct/KeepProp/Div/KeepMon)=[{:.1}%, {:.1}%, {:.1}%, {:.1}%] | E[stolen]={:.2}",
            tl.phase.name(),
            tl.solution.game_value_p0,
            tl.solution.exploitability,
            tl.attacker_call_probs[0] * 100.0,
            tl.attacker_call_probs[1] * 100.0,
            tl.attacker_call_probs[2] * 100.0,
            tl.defender_shaping_avg[0] * 100.0,
            tl.defender_shaping_avg[1] * 100.0,
            tl.defender_shaping_avg[2] * 100.0,
            tl.defender_shaping_avg[3] * 100.0,
            tl.expected_cards_stolen,
        );
    }

    println!("\n[Subgame 3: No Mercy Debt-Chip Poison-Gift & Leverage]");
    for d in [&report.debt_1_chip, &report.debt_2_chips, &report.debt_3_chips] {
        println!(
            "  {} chip(s) | EV_cost={:.2} (tempo={:.1} + gift={:.2}) | exp={:.6} | C_press(Low/High)=[{:.1}%, {:.1}%] | D_jsn(Rich/Border)=[{:.1}%, {:.1}%] | BorderGift(Shield/Prop/Act)=[{:.1}%, {:.1}%, {:.1}%]",
            d.chips,
            d.ev_cost_debtor,
            d.tempo_loss_component,
            d.gift_swing_component,
            d.solution.exploitability,
            d.p_creditor_press_low_synergy * 100.0,
            d.p_creditor_press_high_synergy * 100.0,
            d.p_debtor_jsn_when_poison_rich * 100.0,
            d.p_debtor_jsn_when_borderline * 100.0,
            d.p_borderline_gift_mix[0] * 100.0,
            d.p_borderline_gift_mix[1] * 100.0,
            d.p_borderline_gift_mix[2] * 100.0,
        );
    }
}

fn cmd_analyze(args: &[String]) {
    let ruleset = args
        .first()
        .and_then(|s| Ruleset::from_str(s))
        .unwrap_or(Ruleset::NoMercy);
    let games: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(40);
    let out_path = PathBuf::from(
        args.get(2)
            .cloned()
            .unwrap_or_else(|| format!("results/disagreements_{}.json", ruleset.name())),
    );

    let mut cfg = AnalyzerConfig::new(ruleset, games);
    let mut i = 3;
    while i < args.len() {
        match args[i].as_str() {
            "--threads" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<usize>() {
                    cfg.threads = v.max(1);
                }
                i += 2;
            }
            "--sims" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<usize>() {
                    cfg.apex_sims = v.max(4);
                }
                i += 2;
            }
            "--rollouts" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<usize>() {
                    cfg.counterfactual_rollouts = v.max(1);
                }
                i += 2;
            }
            "--seed" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<u64>() {
                    cfg.base_seed = v;
                }
                i += 2;
            }
            "--checkpoints" if i + 1 < args.len() => {
                cfg.checkpoints_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            _ => {
                i += 1;
            }
        }
    }

    let start = Instant::now();
    let report = run_disagreement_analysis(&cfg);
    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).unwrap();
        }
    }
    std::fs::write(&out_path, report.to_json()).unwrap();
    print!("{}", report.format_summary());
    println!(
        "\nSaved disagreement report in {:.2}s -> {}",
        start.elapsed().as_secs_f64(),
        out_path.display()
    );
}
