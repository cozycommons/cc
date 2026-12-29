use super::*;
use std::{fmt::Write, fs, time::Instant};

/// One version of DealFish: its upgrades and its network.
pub(super) struct Contender {
    pub name: String,
    pub bot: DealFishBot,
}

/// Reads an engine preset and settings joined with `+`, then an optional `@FILE` for another network.
pub(super) fn contender(spec: &str, shared: &Arc<SuphxNet>) -> Result<Contender, String> {
    let (parts, file) = spec.split_once('@').map_or((spec, None), |(a, b)| (a, Some(b)));
    let mut up = Upgrades::GEN0;
    for part in parts.split('+') {
        let (name, value) = part.split_once('=').unwrap_or((part, ""));
        let number = || value.parse::<f64>().map_err(|_| format!("bad value in {part}"));
        match name {
            "gen0" => up = Upgrades::GEN0,
            "gen1" => up = Upgrades::GEN1,
            "gen2" => up = Upgrades::GEN2,
            "gen3" => up = Upgrades { gumbel_halving: true, ..Upgrades::GEN2 },
            "halving" => up.gumbel_halving = true,
            "payments" => up.payments = true,
            "replace" => up.endgame = Endgame::Replace,
            "pool" => up.endgame = Endgame::Pool,
            "gap" => up.bar = Bar { margin: 0.0, errors: 0.0, gap: number()?, in_odds: true },
            "debt-gap" => up.debt_bar = Bar { margin: 0.0, errors: 0.0, gap: number()?, in_odds: true },
            "window" => up.window = number()?,
            "pass" => up.worlds.0 = number()? as usize,
            "drop" => up.drop = number()?,
            "worlds" => up.worlds.1 = number()? as usize,
            _ => return Err(format!("unknown engine {part}")),
        }
    }
    if up.worlds.0 < 2 || up.worlds.1 < up.worlds.0 {
        return Err(format!("{spec} deals too few worlds"));
    }
    let net = match file {
        Some(path) => {
            let net = SuphxNet::from_bytes(&fs::read(path).map_err(|e| format!("{path}: {e}"))?)?;
            if (net.ruleset, net.num_players) != (shared.ruleset, shared.num_players) {
                return Err(format!("{path} is for another table"));
            }
            Arc::new(net)
        }
        None => shared.clone(),
    };
    let mut bot = DealFishBot::new(spec, Some(net), ApexBot::new("planner", 0));
    bot.up = up;
    Ok(Contender { name: spec.into(), bot })
}

/// Forecasts of the final result, and the time each took.
#[derive(Default, Clone)]
struct Tally {
    miss: f64,
    ms: Vec<f32>,
}

impl Tally {
    fn choose(&mut self, bot: &DealFishBot, state: &GameState, legal: &[Action]) -> (Action, f64) {
        let start = Instant::now();
        let rating = bot.rate(state, legal, &[]);
        self.ms.push(start.elapsed().as_secs_f32() * 1000.0);
        (legal[rating.best], rating.win_prob)
    }

    fn settle(&mut self, odds: &[f64], won: bool) {
        self.miss += odds.iter().map(|p| (p - won as u8 as f64).powi(2)).sum::<f64>();
    }

    fn absorb(&mut self, other: Tally) {
        self.miss += other.miss;
        self.ms.extend(other.ms);
    }

    fn brier(&self) -> f64 {
        self.miss / self.ms.len() as f64
    }

    fn speed(&self) -> String {
        let mut ms = self.ms.clone();
        ms.sort_unstable_by(f32::total_cmp);
        let mean = ms.iter().map(|&t| t as f64).sum::<f64>() / ms.len() as f64;
        format!("{mean:.2} ms/decision, p95 {:.2}", ms[ms.len() * 95 / 100])
    }
}

const LONGEST: usize = 4000;

/// A game in which the base holds every seat. A challenger's games share it up to their first other move.
struct Line {
    actions: Vec<Action>,
    winner: Option<usize>,
    tally: Tally,
}

fn base_line(base: &DealFishBot, net: &SuphxNet, seed: u64) -> Line {
    let mut state = GameState::new(net.ruleset, net.num_players, seed);
    let mut line = Line { actions: Vec::new(), winner: None, tally: Tally::default() };
    let mut odds = vec![Vec::new(); net.num_players];
    while !state.is_terminal() && line.actions.len() < LONGEST {
        let legal = state.legal_actions();
        let action = if legal.len() == 1 {
            legal[0]
        } else {
            let (action, p) = line.tally.choose(base, &state, &legal);
            odds[state.decision_player()].push(p);
            action
        };
        line.actions.push(action);
        state.step(action);
    }
    line.winner = state.winner;
    odds.iter().enumerate().for_each(|(seat, odds)| line.tally.settle(odds, state.winner == Some(seat)));
    line
}

#[derive(Default)]
struct Score {
    wins: usize,
    draws: usize,
    changed: usize,
    tally: Tally,
    /// Each game's forecasts and whether they came true.
    odds: Vec<(Vec<f64>, bool)>,
}

fn challenge(hero: &DealFishBot, base: &DealFishBot, net: &SuphxNet, seed: u64, line: &Line) -> Score {
    let mut score = Score::default();
    for seat in 0..net.num_players {
        let mut state = GameState::new(net.ruleset, net.num_players, seed);
        let mut odds = Vec::new();
        let mut shared = true;
        for ply in 0..LONGEST {
            if state.is_terminal() {
                break;
            }
            let legal = state.legal_actions();
            let action = if legal.len() == 1 {
                legal[0]
            } else if state.decision_player() == seat {
                let (action, p) = score.tally.choose(hero, &state, &legal);
                odds.push(p);
                shared &= action == line.actions[ply.min(line.actions.len() - 1)];
                action
            } else if shared {
                line.actions[ply]
            } else {
                legal[base.rate(&state, &legal, &[]).best]
            };
            state.step(action);
        }
        score.wins += (state.winner == Some(seat)) as usize;
        score.draws += state.winner.is_none() as usize;
        score.changed += !shared as usize;
        score.tally.settle(&odds, state.winner == Some(seat));
        score.odds.push((odds, state.winner == Some(seat)));
    }
    score
}

/// Runs `job` for every index below `count` on `threads` threads, in order.
pub(super) fn spread<T: Send>(count: usize, threads: usize, job: impl Fn(usize) -> T + Sync) -> Vec<T> {
    let next = std::sync::atomic::AtomicUsize::new(0);
    let mut rows: Vec<(usize, T)> = std::thread::scope(|scope| {
        let worker = || {
            let mut rows = Vec::new();
            loop {
                let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if i >= count {
                    return rows;
                }
                rows.push((i, job(i)));
            }
        };
        let workers: Vec<_> = (0..threads.min(count)).map(|_| scope.spawn(worker)).collect();
        workers.into_iter().flat_map(|w| w.join().unwrap()).collect()
    });
    rows.sort_by_key(|r| r.0);
    rows.into_iter().map(|r| r.1).collect()
}

/// Seat-rotated matches of each challenger against the base on the same deals. A deal is one observation.
/// Returns a summary, one CSV row per deal and engine, and one line of forecasts per game.
pub(super) fn report(champs: &[Contender], base: &Contender, net: &SuphxNet, deals: usize, threads: usize, seed: u64) -> (String, String, String) {
    let n = net.num_players;
    let rows = spread(deals, threads, |i| {
        let seed = seed.wrapping_add(i as u64);
        let line = base_line(&base.bot, net, seed);
        let scores: Vec<Score> = champs.iter().map(|c| challenge(&c.bot, &base.bot, net, seed, &line)).collect();
        (line, scores)
    });
    let mut own = Tally::default();
    let base_draws = rows.iter().filter(|(line, _)| line.winner.is_none()).count();
    let mut edges = vec![Vec::new(); champs.len()];
    let mut totals: Vec<Score> = champs.iter().map(|_| Score::default()).collect();
    let mut csv = String::from("seed,engine,edge,changed,miss,looks,ms,base_miss,base_looks,base_ms\n");
    let mut forecasts = String::new();
    for (i, (line, scores)) in rows.into_iter().enumerate() {
        for (score, champ) in scores.iter().zip(champs) {
            for (seat, (odds, won)) in score.odds.iter().enumerate() {
                let odds: Vec<String> = odds.iter().map(|p| format!("{p:.4}")).collect();
                writeln!(forecasts, "{},{},{seat},{},{}", seed.wrapping_add(i as u64), champ.name, *won as u8, odds.join(" ")).unwrap();
            }
            writeln!(
                csv,
                "{},{},{},{},{},{},{},{},{},{}",
                seed.wrapping_add(i as u64), champ.name,
                (score.wins as f64 - line.winner.is_some() as u8 as f64) / n as f64, score.changed,
                score.tally.miss, score.tally.ms.len(), score.tally.ms.iter().sum::<f32>(),
                line.tally.miss, line.tally.ms.len(), line.tally.ms.iter().sum::<f32>()
            )
            .unwrap();
        }
        let even = line.winner.is_some() as u8 as f64;
        own.absorb(line.tally);
        for ((score, edge), total) in scores.into_iter().zip(&mut edges).zip(&mut totals) {
            edge.push((score.wins as f64 - even) / n as f64);
            total.wins += score.wins;
            total.draws += score.draws;
            total.changed += score.changed;
            total.tally.absorb(score.tally);
        }
    }
    let games = deals * n;
    let mut out = format!(
        "{:?} {n}p, {deals} deals from {seed}, against {} ({base_draws} drawn deals, Brier {:.5}, {})",
        net.ruleset, base.name, own.brier(), own.speed()
    );
    for ((champ, edge), total) in champs.iter().zip(&edges).zip(&totals) {
        let (gain, half) = super::experiments::interval(edge);
        write!(
            out,
            "\n  {}: {}/{games} wins ({:.2}%), {} draws, paired {gain:+.2} pp, 95% CI [{:+.2}, {:+.2}], {:.1}% of games changed, Brier {:.5} ({:+.5}), {}",
            champ.name, total.wins, 100.0 * total.wins as f64 / games as f64, total.draws, gain - half, gain + half,
            100.0 * total.changed as f64 / games as f64, total.tally.brier(), total.tally.brier() - own.brier(), total.tally.speed()
        )
        .unwrap();
    }
    (out, csv, forecasts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::suphx_net::tests::{fish, synthetic_model};

    #[test]
    fn default_matches_the_fixed_gen2_settings_bit_for_bit() {
        let bits = |v: &[f64]| v.iter().map(|x| x.to_bits()).collect::<Vec<_>>();
        for rules in [Ruleset::Classic, Ruleset::NoMercy] {
            for players in 2..=4 {
                let bot = fish(rules, players);
                let settings = "gen1+gap=0.38+debt-gap=0.38+pass=16+worlds=16";
                let fixed = contender(settings, bot.net.as_ref().unwrap()).unwrap().bot;
                for seed in [3, 29, 97] {
                    let s = GameState::new(rules, players, seed);
                    let legal = s.legal_actions();
                    let a = bot.rate(&s, &legal, &[]);
                    let b = fixed.rate(&s, &legal, &[]);
                    assert_eq!(legal[a.best], legal[b.best]);
                    assert_eq!(bits(&a.scores), bits(&b.scores));
                    assert_eq!(bits(&a.move_wp), bits(&b.move_wp));
                    assert_eq!(a.win_prob.to_bits(), b.win_prob.to_bits());
                    if let Some(study) = a.study {
                        assert!(study.picks.len() <= 4 && study.shared.iter().all(|&n| n == 16));
                    }
                }
            }
        }
    }

    #[test]
    fn an_engine_never_beats_itself() {
        let net = Arc::new(SuphxNet::from_bytes(&synthetic_model(Ruleset::Classic, 3, Quant::F32, 3)).unwrap());
        let base = contender("gen0", &net).unwrap();
        for seed in 1..=2 {
            let line = base_line(&base.bot, &net, seed);
            let score = challenge(&base.bot, &base.bot, &net, seed, &line);
            assert_eq!((score.wins, score.changed), (line.winner.is_some() as usize, 0));
            assert!((score.tally.miss - line.tally.miss).abs() < 1e-9);
        }
        assert!(contender("gen1", &net).unwrap().bot.up == Upgrades::GEN1);
        let parts = "gen1+gap=0.38+debt-gap=0.38";
        assert!(contender(parts, &net).unwrap().bot.up == Upgrades::GEN2);
        assert!(DealFishBot::new("", None, ApexBot::new("", 0)).up == Upgrades::GEN2);
        assert!(!Upgrades::GEN2.gumbel_halving);
        for spec in ["gen2+halving", "gen3+halving"] {
            assert_eq!(contender(spec, &net).unwrap().bot.up, Upgrades { gumbel_halving: true, ..Upgrades::GEN2 });
        }
        assert!(contender("nonsense", &net).is_err() && contender("gen1+pass=1", &net).is_err());
    }
}
