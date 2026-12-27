//! Tunes the evaluation weights and prints a JSON summary:
//! `cargo run --release --example spsa_tune -- --steps 50 --eval_games 1000 --threads 4`.
//! Every field of `TuneConfig` is an option. `--baseline file.json` starts from other weights, and
//! `--candidate file.json` skips tuning and only compares that file with the baseline.

use serde_json::{json, Map, Value};
use tetris_engine::tune::{compare, spsa, TuneConfig};
use tetris_engine::{Weights, WEIGHTS};

fn load(path: &str) -> Result<Weights, String> {
    let text = std::fs::read_to_string(path).map_err(|error| format!("{path}: {error}"))?;
    serde_json::from_str(&text).map_err(|error| format!("{path}: {error}"))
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
    let summary = match candidate {
        None => json!(spsa(&baseline, &config)?),
        Some(new) => {
            let found = compare(config.first_game, [&baseline, &new], &config)?;
            json!({"config": config, "baseline": baseline, "candidate": new, "comparison": found})
        }
    };
    println!("{summary:#}");
    Ok(())
}
