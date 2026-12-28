//! Times the search on the frozen corpus: `cargo run --release --example bench -- --depth 5`.
//! The first table completes that depth. The second also stops after 50 ms. `--preset live` or
//! `--preset review` searches as the Arcade coach does, and `--width` keeps that many lines of play.

#[path = "../tests/corpus/mod.rs"]
mod corpus;

use std::time::{Duration, Instant};

use corpus::{position, REGIMES};
use tetris_engine::{search, SearchConfig};

const POSITIONS: u32 = 16;
const REPEATS: u32 = 4;

fn main() -> Result<(), String> {
    let mut config = SearchConfig::default();
    let (mut depth, mut width) = (None, None);
    let mut args = std::env::args().skip(1);
    while let Some(option) = args.next() {
        let value = args.next().ok_or(format!("{option} needs a value"))?;
        let number =
            || value.parse::<usize>().map_err(|error| format!("{option} {value}: {error}"));
        match &*option {
            "--preset" => {
                config = SearchConfig::preset(&value).ok_or("--preset is live or review")?;
            }
            "--depth" => depth = Some(number()?),
            "--width" => width = Some(number()?),
            _ => return Err("the options are --preset live|review, --depth N and --width N".into()),
        }
    }
    let depth = depth.unwrap_or(config.depth.into());
    config.width = width.unwrap_or(config.width);
    if !(1..=32).contains(&depth) || config.width == 0 {
        return Err("depth must be 1 to 32 and width at least 1".into());
    }
    config.depth = depth as u8;
    let full = format!("depth {}, width {}", config.depth, config.width);
    for (label, limit) in [(&*full, Duration::MAX), ("50 ms", Duration::from_millis(50))] {
        println!(
            "\n| {label} | p50 ms | p95 ms | p99 ms | depth min/p50 | nodes p50 | nodes/s | \
             pieces/s |"
        );
        println!("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
        for regime in REGIMES {
            let (mut times, mut depths, mut nodes) = (Vec::new(), Vec::new(), Vec::new());
            for seed in (0..REPEATS).flat_map(|_| 0..POSITIONS) {
                let state = position(regime, seed);
                let start = Instant::now();
                let report = search(&state, &config, &mut || start.elapsed() >= limit);
                times.push(start.elapsed().as_secs_f64() * 1e3);
                depths.push(report.as_ref().map_or(0, |report| report.depth));
                nodes.push(report.map_or(0, |report| report.nodes));
            }
            let seconds = times.iter().sum::<f64>() / 1e3;
            let rate = nodes.iter().sum::<u64>() as f64 / seconds;
            let pieces = times.len() as f64 / seconds;
            times.sort_by(f64::total_cmp);
            depths.sort_unstable();
            nodes.sort_unstable();
            let at = |percent: usize| (times.len() * percent).div_ceil(100) - 1;
            println!(
                "| {regime} | {:.1} | {:.1} | {:.1} | {}/{} | {} | {rate:.0} | {pieces:.1} |",
                times[at(50)],
                times[at(95)],
                times[at(99)],
                depths[0],
                depths[at(50)],
                nodes[at(50)],
            );
        }
    }
    Ok(())
}
