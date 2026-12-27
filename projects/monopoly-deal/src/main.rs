//! `md-arena`: rules fuzzer and DealFish benchmark.

use monopoly_deal::cards::Ruleset;
use monopoly_deal::rng::Rng;
use monopoly_deal::state::GameState;
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("verify") => cmd_verify(),
        Some("dealfish-bench") => {
            if let Err(message) = monopoly_deal::suphx_net::bench::run(&args[1..]) {
                eprintln!("{message}");
                std::process::exit(2);
            }
        }
        _ => {
            eprintln!("Usage: md-arena <command> [args]");
            eprintln!("  verify    Play 2,000 random games and check the rules invariants");
            eprintln!("  dealfish-bench <classic|no_mercy> <players> <deals> <threads> --model FILE [--seed N] [--baseline]");
            std::process::exit(2);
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
                    if steps.is_multiple_of(15) || state.is_terminal() {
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
