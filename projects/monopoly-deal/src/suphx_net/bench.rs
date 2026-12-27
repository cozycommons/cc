//! DealFish against ApexBot, the strongest bot without a network, on seat-rotated deals.

use super::*;
use std::{fs, time::Instant};

pub fn run(args: &[String]) -> Result<(), String> {
    let mut args = args.iter().map(String::as_str);
    let ruleset = match args.next() {
        Some("classic") => Ruleset::Classic,
        Some("no_mercy") => Ruleset::NoMercy,
        _ => return Err("expected classic or no_mercy".into()),
    };
    let count = |arg: Option<&str>, name| {
        arg.and_then(|s| s.parse::<usize>().ok())
            .filter(|&n| n > 0)
            .ok_or_else(|| format!("expected positive {name}"))
    };
    let players = count(args.next(), "players")?;
    let games = count(args.next(), "deals")?;
    let threads = count(args.next(), "threads")?.min(4);
    let mut model = None;
    let mut seed = 20261226;
    let mut baseline = false;
    while let Some(flag) = args.next() {
        let mut value = || args.next().ok_or_else(|| format!("missing value for {flag}"));
        match flag {
            "--model" => model = Some(value()?),
            "--seed" => seed = value()?.parse().map_err(|_| "invalid seed")?,
            "--baseline" => baseline = true,
            _ => return Err(format!("unexpected argument {flag}")),
        }
    }
    let path = model.ok_or("--model FILE is required")?;
    let net = SuphxNet::from_bytes(&fs::read(path).map_err(|e| e.to_string())?)?;
    if (net.ruleset, net.num_players) != (ruleset, players) {
        return Err("model ruleset or seat count does not match".into());
    }
    let fish = DealFishBot::new("DealFish", Some(Arc::new(net)), ApexBot::new("Apex Champion", 0));
    println!("{}", benchmark(&fish, games, threads, seed, baseline));
    Ok(())
}

#[derive(Default)]
struct Results {
    wins: usize,
    draws: usize,
    behind: usize,
    saved: usize,
    decisions: usize,
    brier: f64,
    ms: Vec<f64>,
}

fn deal(fish: &DealFishBot, seed: u64, baseline: bool) -> Results {
    let net = fish.net.as_ref().unwrap();
    let mut result = Results::default();
    for hero in 0..net.num_players {
        let mut state = GameState::new(net.ruleset, net.num_players, seed);
        let mut rng = Rng::from_seed(seed);
        let mut odds = Vec::new();
        let mut behind = false;
        for _ in 0..4000 {
            if state.is_terminal() {
                break;
            }
            let legal = state.legal_actions();
            let seat = state.decision_player();
            let action = if legal.len() == 1 {
                legal[0]
            } else if hero == seat {
                behind |= Phase::of(&state, seat).behind;
                let start = Instant::now();
                let rating = fish.rate_inner(&state, &legal, &[], baseline);
                result.ms.push(start.elapsed().as_secs_f64() * 1000.0);
                odds.push(rating.win_prob);
                legal[rating.best]
            } else {
                fish.apex.choose_action(&state, &legal, &mut rng)
            };
            state.step(action);
        }
        let won = state.winner == Some(hero);
        result.wins += won as usize;
        result.draws += state.winner.is_none() as usize;
        result.behind += behind as usize;
        result.saved += (won && behind) as usize;
        result.decisions += odds.len();
        result.brier += odds.iter().map(|p| (p - won as u8 as f64).powi(2)).sum::<f64>();
    }
    result
}

fn benchmark(fish: &DealFishBot, deals: usize, threads: usize, seed: u64, baseline: bool) -> String {
    let net = fish.net.as_ref().unwrap();
    let n = net.num_players;
    let mut rows = Vec::new();
    std::thread::scope(|scope| {
        let workers: Vec<_> = (0..threads.min(deals))
            .map(|t| {
                scope.spawn(move || {
                    (t..deals)
                        .step_by(threads)
                        .map(|i| (i, deal(fish, seed.wrapping_add(i as u64), baseline)))
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        for w in workers {
            rows.extend(w.join().unwrap());
        }
    });
    rows.sort_by_key(|r| r.0);
    let sum = |f: fn(&Results) -> usize| rows.iter().map(|(_, r)| f(r)).sum::<usize>();
    let wins = sum(|r| r.wins);
    let games = deals * n;
    let wr = wins as f64 / games as f64;
    let ss = rows.iter().map(|(_, r)| (r.wins as f64 / n as f64 - wr).powi(2)).sum::<f64>();
    let ci = if deals > 1 {
        format!("± {:.2} pp", 196.0 * (ss / (deals as f64 * (deals - 1) as f64)).sqrt())
    } else {
        "unavailable".into()
    };
    let elo = if wins == 0 || wins == games {
        "unbounded".to_string()
    } else {
        format!("{:+.1}", 400.0 * ((n - 1) as f64 * wr / (1.0 - wr)).log10())
    };
    let (behind, saved) = (sum(|r| r.behind), sum(|r| r.saved));
    let salvage = if behind > 0 { format!("{:.2}%", 100.0 * saved as f64 / behind as f64) } else { "n/a".into() };
    let decisions = sum(|r| r.decisions);
    let brier = rows.iter().map(|(_, r)| r.brier).sum::<f64>() / decisions as f64;
    let mut ms: Vec<f64> = rows.iter().flat_map(|(_, r)| r.ms.iter().copied()).collect();
    ms.sort_by(f64::total_cmp);
    let mean = ms.iter().sum::<f64>() / ms.len() as f64;
    let p95 = ms[(ms.len() - 1) * 95 / 100];
    format!("{:?} {n}p {} seed={seed} deals={deals} vs Apex Champion: {wins}/{games} wins ({:.2}%, 95% CI {ci}), {} draws, ΔElo {elo}, salvage {saved}/{behind} ({salvage}), Brier {brier:.5}, {mean:.3} ms/move (p95 {p95:.3}, {decisions} moves)",
        net.ruleset, if baseline {"baseline"} else {"hybrid"}, wr*100.0, sum(|r| r.draws))
}
