//! Times the search on the frozen corpus: `cargo run --release --example bench`.

#[path = "../tests/corpus/mod.rs"]
mod corpus;

use std::time::{Duration, Instant};

use corpus::{position, REGIMES};
use tetris_engine::{search, SearchConfig};

const POSITIONS: u32 = 16;

fn main() {
    let deadline = Duration::from_millis(50);
    for (label, limit, repeats) in [("depth 5", Duration::MAX, 4), ("50 ms", deadline, 4)] {
        println!("\n| {label} | p50 ms | p95 ms | p99 ms | depth min/p50 | nodes p50 | nodes/s |");
        println!("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
        for regime in REGIMES {
            let config = SearchConfig::default();
            let (mut times, mut depths, mut nodes) = (Vec::new(), Vec::new(), Vec::new());
            for seed in (0..repeats).flat_map(|_| 0..POSITIONS) {
                let state = position(regime, seed);
                let start = Instant::now();
                let report = search(&state, &config, &mut || start.elapsed() >= limit);
                times.push(start.elapsed().as_secs_f64() * 1e3);
                depths.push(report.as_ref().map_or(0, |report| report.depth));
                nodes.push(report.map_or(0, |report| report.nodes));
            }
            let rate = nodes.iter().sum::<u64>() as f64 / times.iter().sum::<f64>() * 1e3;
            times.sort_by(f64::total_cmp);
            depths.sort_unstable();
            nodes.sort_unstable();
            let at = |percent: usize| (times.len() * percent).div_ceil(100) - 1;
            println!(
                "| {regime} | {:.1} | {:.1} | {:.1} | {}/{} | {} | {rate:.0} |",
                times[at(50)],
                times[at(95)],
                times[at(99)],
                depths[0],
                depths[at(50)],
                nodes[at(50)],
            );
        }
    }
}
