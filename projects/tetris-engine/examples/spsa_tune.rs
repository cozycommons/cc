//! Tunes the evaluation weights and prints a JSON summary:
//! `cargo run --release --example spsa_tune -- --steps 50 --eval_games 1000 --threads 4`.
//! Every field of `TuneConfig` is an option. `--baseline file.json` starts from other weights, and
//! `--candidate file.json` skips tuning and only compares that file with the baseline, on the same
//! held-out games as a tuning run with these options. The summary is always the same for the same
//! options. A short report with the speed of this run goes to stderr.

use std::time::Instant;

use serde_json::{json, Map, Value};
use tetris_engine::tune::{compare, spsa, Comparison, TuneConfig};
use tetris_engine::{Weights, WEIGHTS};

fn load(path: &str) -> Result<Weights, String> {
    let text = std::fs::read_to_string(path).map_err(|error| format!("{path}: {error}"))?;
    serde_json::from_str(&text).map_err(|error| format!("{path}: {error}"))
}

fn report(found: &Comparison, config: &TuneConfig, placements: u64, seconds: f64) {
    let Comparison { first_game, games, wins, ties, losses, score, .. } = found;
    let last = first_game + games - 1;
    eprintln!("Held-out games {first_game} to {last} at depth {}, the same for both", config.depth);
    eprintln!("  candidate: {wins} wins, {losses} losses, {ties} ties");
    match found.win_rate.map(|share| [share.rate, share.low, share.high].map(|x| 100.0 * x)) {
        Some([rate, low, high]) => {
            eprintln!("  win rate without ties: {rate:.1}% (95% Wilson {low:.1}% to {high:.1}%)")
        }
        None => eprintln!("  win rate without ties: none, every pair tied"),
    }
    let (low, high) = (score.low, score.high);
    eprintln!("  score: {:+.2} per pair (95% normal {low:+.2} to {high:+.2})", score.delta);
    let speed = placements as f64 / seconds;
    let threads = config.threads;
    eprintln!("  {placements} pieces in {seconds:.1} s: {speed:.1} pieces/s, {threads} threads");
}

fn main() -> Result<(), String> {
    let (mut options, mut baseline, mut candidate) = (Map::new(), WEIGHTS, None);
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        let name = arg.strip_prefix("--").ok_or(format!("expected an option, not {arg}"))?;
        let value = args.next().ok_or(format!("{arg} needs a value"))?;
        match name {
            "baseline" => baseline = load(&value)?,
            "candidate" => candidate = Some(load(&value)?),
            _ => {
                let value = serde_json::from_str(&value).unwrap_or(Value::String(value));
                options.insert(name.into(), value);
            }
        }
    }
    let config: TuneConfig =
        serde_json::from_value(options.into()).map_err(|error| error.to_string())?;
    let start = Instant::now();
    let (summary, found, tuning) = match candidate {
        None => {
            let run = spsa(&baseline, &config)?;
            let tuning = run.steps.iter().map(|step| step.pieces).sum();
            (json!(run), run.comparison, tuning)
        }
        Some(new) => {
            let first = u32::try_from(config.held_out()).map_err(|error| error.to_string())?;
            let found = compare(first, [&baseline, &new], &config)?;
            let summary = json!({
                "config": config, "baseline": baseline, "candidate": new, "comparison": found
            });
            (summary, found, 0)
        }
    };
    println!("{summary:#}");
    report(&found, &config, tuning + found.pieces, start.elapsed().as_secs_f64());
    Ok(())
}
