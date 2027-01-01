pub use super::export::run_export;
use super::head_to_head::{self, contender};
use super::*;
use crate::apex::action_kind;
use crate::suphx::is_wild;
use std::{collections::BTreeMap, fmt::Write, fs, time::Instant};

pub fn run(cmd: &str, args: &[String]) -> Result<(), String> {
    let bench = cmd == "dealfish-bench";
    let mining = cmd == "mine-alpha";
    let auditing = cmd == "audit";
    let duel = cmd == "h2h" || mining || auditing;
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
    let games = count(args.next(), "deals or games")?;
    let threads = if bench || duel { count(args.next(), "threads")?.min(8) } else { 1 };
    let mut model = None;
    let (mut out, mut odds) = (None, None);
    let mut seed = 20261226;
    let (mut champs, mut base) = (Vec::new(), "gen0");
    let mut worlds = 64;
    let mut plan = mine::forks::Plan { judge: mine::forks::Judge::Apex, worlds: 0, quota: 0, topics: Vec::new(), only: None };
    let mut scout = false;
    let mut at = None;
    let (mut hero, mut field) = (Player::Fish(Mode::Search), Player::Apex);
    while let Some(flag) = args.next() {
        let mut value = || args.next().ok_or_else(|| format!("missing value for {flag}"));
        match flag {
            "--model" => model = Some(value()?),
            "--seed" => seed = value()?.parse().map_err(|_| "invalid seed")?,
            "--champ" if duel => champs.push(value()?),
            "--base" if duel => base = value()?,
            "--at" if auditing => at = Some(value()?),
            "--odds" if cmd == "h2h" => odds = Some(value()?),
            "--worlds" if mining || auditing => worlds = count(Some(value()?), "worlds")?.max(2),
            "--forks" if mining => plan.quota = count(Some(value()?), "positions per topic")?,
            "--blend" if mining => plan.judge = mine::forks::Judge::Blend,
            "--scout" if mining => scout = true,
            "--topics" if mining => plan.topics = value()?.split(',').map(String::from).collect(),
            "--only" if mining => {
                let file = value()?;
                plan.only = Some(mine::forks::parse_only(&fs::read_to_string(file).map_err(|e| format!("{file}: {e}"))?)?);
            }
            "--baseline" if bench => hero = Player::Fish(Mode::Baseline),
            "--opponent" if bench => {
                field = match value()? {
                    "apex" => Player::Apex,
                    "previous" => Player::Fish(Mode::Previous),
                    _ => return Err("expected --opponent apex or previous".into()),
                }
            }
            "--out" if !bench => out = Some(value()?),
            _ => return Err(format!("unexpected argument {flag}")),
        }
    }
    let path = model.ok_or("--model FILE is required")?;
    let net = SuphxNet::from_bytes(&fs::read(path).map_err(|e| e.to_string())?)?;
    if (net.ruleset, net.num_players) != (ruleset, players) {
        return Err("model ruleset or seat count does not match".into());
    }
    let net = Arc::new(net);
    if duel {
        if champs.is_empty() {
            return Err("--champ ENGINE is required".into());
        }
        let champs = champs.into_iter().map(|spec| contender(spec, &net)).collect::<Result<Vec<_>, _>>()?;
        if (auditing || mining) && champs.iter().any(|c| !c.habits.is_empty()) {
            return Err("habits only work in h2h".into());
        }
        if auditing {
            let lines = audit::report(&champs, &net, games, threads, seed, worlds, at);
            return out.map_or(Ok(()), |file| fs::write(file, lines).map_err(|e| e.to_string()));
        }
        let base = contender(base, &net)?;
        if !base.habits.is_empty() {
            return Err("--base cannot have habits".into());
        }
        if plan.quota > 0 {
            plan.worlds = if scout { 0 } else { worlds };
            let lines = mine::forks::explore(&champs[0], &net, games, threads, seed, &plan);
            return out.map_or(Ok(()), |file| fs::write(file, lines).map_err(|e| e.to_string()));
        }
        if mining {
            let (table, lines) = mine::report(&champs[0], &base, &net, games, threads, seed, worlds);
            println!("{table}");
            return out.map_or(Ok(()), |file| fs::write(file, lines).map_err(|e| e.to_string()));
        }
        let (table, rows, forecasts) = head_to_head::report(&champs, &base, &net, games, threads, seed);
        println!("{table}");
        if let Some(file) = odds {
            fs::write(file, forecasts).map_err(|e| e.to_string())?;
        }
        return out.map_or(Ok(()), |file| fs::write(file, rows).map_err(|e| e.to_string()));
    }
    let fish = DealFishBot::new("DealFish", Some(net), ApexBot::new("Apex Champion", 0));
    let report =
        if bench { benchmark(&fish, games, threads, seed, hero, field) } else { explain(&fish, games, seed) };
    match out {
        Some(file) => fs::write(file, report).map_err(|e| e.to_string())?,
        None => println!("{report}"),
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Player {
    Apex,
    Fish(Mode),
}

impl Player {
    fn name(self) -> &'static str {
        match self {
            Player::Apex => "Apex Champion",
            Player::Fish(Mode::Baseline) => "DealFish policy blend",
            Player::Fish(Mode::Previous) => "previous DealFish",
            Player::Fish(Mode::Search | Mode::Roam) => "DealFish",
        }
    }

    fn choose(self, fish: &DealFishBot, state: &GameState, legal: &[Action], rng: &mut Rng) -> (Action, Option<f64>) {
        match self {
            Player::Apex => (fish.apex.choose_action(state, legal, rng), None),
            Player::Fish(mode) => {
                let rating = fish.rate_inner(state, legal, &[], mode);
                (legal[rating.best], Some(rating.win_prob))
            }
        }
    }
}

/// One deal, with the hero in every seat in turn.
#[derive(Default)]
struct Results {
    wins: usize,
    draws: usize,
    behind: usize,
    saved: usize,
    brier: f64,
    /// Brier sum and count over the first look at each position, so repeated wild flips do not pile up.
    fresh: (f64, usize),
    ms: Vec<f64>,
}

fn deal(fish: &DealFishBot, seed: u64, hero: Player, field: Player) -> Results {
    let net = fish.net.as_ref().unwrap();
    let mut result = Results::default();
    for hero_seat in 0..net.num_players {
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
            } else if hero_seat == seat {
                behind |= Phase::of(&state, seat).behind;
                let start = Instant::now();
                let (action, win_prob) = hero.choose(fish, &state, &legal, &mut rng);
                result.ms.push(start.elapsed().as_secs_f64() * 1000.0);
                odds.extend(win_prob.map(|p| (p, state.flips_left == MAX_FLIPS_PER_TURN)));
                action
            } else {
                field.choose(fish, &state, &legal, &mut rng).0
            };
            state.step(action);
        }
        let won = state.winner == Some(hero_seat);
        result.wins += won as usize;
        result.draws += state.winner.is_none() as usize;
        result.behind += behind as usize;
        result.saved += (won && behind) as usize;
        for (p, fresh) in odds {
            let miss = (p - won as u8 as f64).powi(2);
            result.brier += miss;
            if fresh {
                result.fresh = (result.fresh.0 + miss, result.fresh.1 + 1);
            }
        }
    }
    result
}

fn deals(fish: &DealFishBot, count: usize, threads: usize, seed: u64, hero: Player, field: Player) -> Vec<Results> {
    let next = std::sync::atomic::AtomicUsize::new(0);
    let mut rows = Vec::new();
    std::thread::scope(|scope| {
        let workers: Vec<_> = (0..threads.min(count))
            .map(|_| {
                scope.spawn(|| {
                    let mut rows = Vec::new();
                    loop {
                        let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        if i >= count {
                            return rows;
                        }
                        rows.push((i, deal(fish, seed.wrapping_add(i as u64), hero, field)));
                    }
                })
            })
            .collect();
        for w in workers {
            rows.extend(w.join().unwrap());
        }
    });
    rows.sort_by_key(|r| r.0);
    rows.into_iter().map(|(_, r)| r).collect()
}

/// Mean and 95% half-width in percentage points, one observation per deal.
pub(super) fn interval(values: &[f64]) -> (f64, f64) {
    let n = values.len() as f64;
    let mean = values.iter().sum::<f64>() / n;
    let ss = values.iter().map(|v| (v - mean).powi(2)).sum::<f64>();
    (100.0 * mean, 196.0 * (ss / (n * (n - 1.0).max(1.0))).sqrt())
}

/// Brier score over every decision, and over the first look at each position.
fn brier(rows: &[Results]) -> (f64, f64) {
    let sum = |f: fn(&Results) -> f64| rows.iter().map(f).sum::<f64>();
    (sum(|r| r.brier) / sum(|r| r.ms.len() as f64), sum(|r| r.fresh.0) / sum(|r| r.fresh.1 as f64))
}

fn benchmark(fish: &DealFishBot, count: usize, threads: usize, seed: u64, hero: Player, field: Player) -> String {
    let net = fish.net.as_ref().unwrap();
    let n = net.num_players;
    let seats = n as f64;
    let rows = deals(fish, count, threads, seed, hero, field);
    let games = count * n;
    let sum = |f: fn(&Results) -> usize| rows.iter().map(f).sum::<usize>();
    let (wins, draws) = (sum(|r| r.wins), sum(|r| r.draws));
    // Were the field to play the hero's seat too, it would win every deal once, bar draws.
    let paired = |r: &Results| r.wins as f64 / seats - (seats - r.draws as f64) / (seats * seats);
    let edge: Vec<f64> = rows.iter().map(paired).collect();
    let (gain, half) = interval(&edge);
    let elo = |rate: f64| 400.0 * ((seats - 1.0) * rate / (1.0 - rate)).log10();
    let rate = wins as f64 / games as f64;
    let mut ms: Vec<f64> = rows.iter().flat_map(|r| r.ms.iter().copied()).collect();
    ms.sort_unstable_by(f64::total_cmp);
    let (behind, saved) = (sum(|r| r.behind), sum(|r| r.saved));
    let mut out = format!(
        "{:?} {n}p seed={seed} deals={count}: {} against {}: {wins}/{games} wins ({:.2}%), {draws} draws, paired {gain:+.2} pp, 95% CI [{:+.2}, {:+.2}], ΔElo {:+.1}, salvage {saved}/{behind}, Brier {:.5} ({:.5} fresh), {:.2} ms/decision, p95 {:.2} ({})",
        net.ruleset, hero.name(), field.name(), 100.0 * rate, gain - half, gain + half, elo(rate),
        brier(&rows).0, brier(&rows).1,
        ms.iter().sum::<f64>() / ms.len() as f64, ms[ms.len() * 95 / 100], ms.len()
    );
    let previous = Player::Fish(Mode::Previous);
    if hero != previous && field != previous {
        let old = deals(fish, count, threads, seed, previous, field);
        let lift: Vec<f64> = rows.iter().zip(&old).map(|(a, b)| (a.wins as f64 - b.wins as f64) / seats).collect();
        let (gain, half) = interval(&lift);
        write!(
            out,
            "\n  same deals, previous DealFish in the hero seat: {}/{games} wins, lift {gain:+.2} pp, 95% CI [{:+.2}, {:+.2}], Brier {:.5} ({:.5} fresh)",
            old.iter().map(|r| r.wins).sum::<usize>(), gain - half, gain + half,
            brier(&old).0, brier(&old).1
        ).unwrap();
    }
    out
}

#[derive(Default, Clone, Copy)]
struct Change {
    wp: f64,
    flips: usize,
    variation: f64,
}

fn top(p: &[f32]) -> usize {
    (1..p.len()).fold(0, |best, i| if p[i] > p[best] { i } else { best })
}

fn measure(change: &mut Change, base: &SuphxEval, masked: &SuphxEval, twins: &[usize]) {
    change.wp += (base.win_prob - masked.win_prob).abs() as f64;
    change.flips += (twins[top(&base.action_probs)] != twins[top(&masked.action_probs)]) as usize;
    change.variation +=
        0.5 * base.action_probs.iter().zip(&masked.action_probs).map(|(a, b)| (a - b).abs() as f64).sum::<f64>();
}

fn motif(s: &GameState, a: Action, b: Action, eval: &SuphxEval) -> &'static str {
    use Action::*;
    let me = s.decision_player();
    let hits = attack_targets(s, a);
    let exposed = opponent_radar(s, me, Some(eval)).iter().any(|r| hits[r.seat] && r.jsn >= 0.2);
    let laid_wild = |act| matches!(act, PlayProperty { .. }) && action_kind(s, act).is_some_and(is_wild);
    match (a, b) {
        (SettleDebt { .. }, _) | (_, SettleDebt { .. }) => "Debt settlement",
        (BankCard { .. }, PlayProperty { .. }) => "Bank instead of lay",
        (PlayProperty { .. }, BankCard { .. }) => "Lay instead of bank",
        _ if laid_wild(b) && !laid_wild(a) => "Hold a wild",
        _ if exposed
            && s.plays_left > 1
            && matches!(a, PlayBirthday { .. } | PlayRent { .. } | PlayDebtCollector { .. })
            && matches!(
                b,
                PlayDealBreaker { .. } | PlaySlyDeal { .. } | PlaySuperSlyDeal { .. } | PlayRepossession { .. }
            ) =>
        {
            "Possible JSN bait"
        }
        _ if exposed => "Attack into JSN risk",
        _ if crate::coach::empties_hand(s, a) && !crate::coach::empties_hand(s, b) => "Push for draw five",
        (FlipWild { .. }, _) | (_, FlipWild { .. }) => "Wild flip",
        _ => crate::analyzer::classify_disagreement(s, a, b).title(),
    }
}

fn continuation(s: &GameState, first: Action, apex: &ApexBot, seed: u64) -> bool {
    let hero = s.decision_player();
    let mut next = s.clone();
    let mut rng = Rng::from_seed(seed);
    next.step(first);
    for _ in 0..4000 {
        if next.is_terminal() {
            break;
        }
        let legal = next.legal_actions();
        next.step(apex.choose_action(&next, &legal, &mut rng));
    }
    next.winner == Some(hero)
}

#[derive(Default)]
struct Pair {
    disagreements: usize,
    samples: usize,
    fish_only: usize,
    apex_only: usize,
    both: usize,
}

fn explain(fish: &DealFishBot, games: usize, seed: u64) -> String {
    let net = fish.net.as_ref().unwrap();
    let mut counts = [0usize; 3];
    let mut changes = [[Change::default(); 3]; Concept::ALL.len()];
    let mut pairs = BTreeMap::<_, Pair>::new();
    let mut raw_diff = 0;
    let mut coach_ms = 0.0;
    let names: Vec<_> = (1..=net.num_players).map(|i| format!("Seat {i}")).collect();
    for g in 0..games {
        let deal = seed.wrapping_add(g as u64);
        let mut s = GameState::new(net.ruleset, net.num_players, deal);
        let mut rng = Rng::from_seed(deal);
        let mut sample = Rng::from_seed(!deal);
        let mut selected = BTreeMap::new();
        for _ in 0..4000 {
            if s.is_terminal() {
                break;
            }
            let legal = s.legal_actions();
            let me = s.decision_player();
            if legal.len() == 1 {
                s.step(legal[0]);
                continue;
            }
            let champion = fish.apex.choose_action(&s, &legal, &mut rng);
            let hero = me == g % net.num_players;
            if matches!(s.decision, PendingDecision::MainTurn) && s.flips_left < MAX_FLIPS_PER_TURN {
                let a = if hero { fish.choose_action(&s, &legal, &mut rng) } else { champion };
                s.step(a);
                continue;
            }
            let r = fish.rate(&s, &legal, &[]);
            let start = Instant::now();
            std::hint::black_box(crate::coach::CoachReport::new(&s, &legal, &r, &names));
            coach_ms += start.elapsed().as_secs_f64() * 1000.0;
            let base = r.eval.as_ref().unwrap();
            let phase = Phase::of(&s, me);
            let bin = if phase.ahead {
                0
            } else if phase.behind {
                1
            } else {
                2
            };
            counts[bin] += 1;
            let probe = Probe::new(net, &s, &legal);
            for (group, row) in Concept::ALL.into_iter().zip(&mut changes) {
                measure(&mut row[bin], base, &probe.without(group), &r.twin);
            }
            let choice = legal[r.best];
            let other = r.twin[legal.iter().position(|&a| a == champion).unwrap()];
            raw_diff += (r.twin[top(&base.action_probs)] != other) as usize;
            if r.best != other {
                let key = motif(&s, choice, champion, base);
                pairs.entry(key).or_default().disagreements += 1;
                let entry = selected.entry(key).or_insert_with(|| (0, s.clone(), choice, champion));
                entry.0 += 1;
                if sample.gen_range(entry.0) == 0 {
                    *entry = (entry.0, s.clone(), choice, champion);
                }
            }
            s.step(if hero { choice } else { champion });
        }
        for (key, (_, state, a, b)) in selected {
            let pair = pairs.get_mut(key).unwrap();
            pair.samples += 1;
            match (continuation(&state, a, &fish.apex, deal), continuation(&state, b, &fish.apex, deal)) {
                (true, false) => pair.fish_only += 1,
                (false, true) => pair.apex_only += 1,
                (true, true) => pair.both += 1,
                _ => {}
            }
        }
    }
    let n = counts.iter().sum::<usize>();
    let diff: usize = pairs.values().map(|p| p.disagreements).sum();
    let mut report = format!("# {} {}p, seed {seed}, {games} games\n\n{n} non-forced decisions (ahead {}, behind {}, other {}). Excludes follow-up free flips. Raw policy differed from Apex {raw_diff} times, hybrid {diff}. Mean coach construction {:.3} ms.\n\n",
        net.ruleset.name(), net.num_players, counts[0], counts[1], counts[2], coach_ms/n as f64);
    report.push_str("Each cell gives mean absolute win shift (pp), changed top choice (%) and mean policy total variation (%) after zeroing a group. Belief and action masks bypass the win head. Ahead means only you have two sets. Behind means a rival has two and you have fewer.\n\n| Group | Ahead | Behind | Other |\n|---|---:|---:|---:|\n");
    for (group, row) in Concept::ALL.into_iter().zip(changes) {
        write!(report, "| {} |", group.name()).unwrap();
        for (c, num) in row.into_iter().zip(counts) {
            if num == 0 {
                report.push_str(" n/a |");
                continue;
            }
            let k = 100.0 / num as f64;
            write!(report, " {:.3} / {:.2} / {:.3} |", c.wp * k, c.flips as f64 * k, c.variation * k).unwrap();
        }
        report.push('\n');
    }
    report.push_str("\nOne random disagreement per type per game. Both branches use the same deal and Apex for all subsequent decisions. Only the first move differs.\n\n| Hybrid choice vs Apex | Disagreements | Pairs | Hybrid only wins | Apex only wins | Both win |\n|---|---:|---:|---:|---:|---:|\n");
    let mut total = Pair::default();
    for (key, p) in pairs {
        total.samples += p.samples;
        total.fish_only += p.fish_only;
        total.apex_only += p.apex_only;
        total.both += p.both;
        writeln!(
            report,
            "| {key} | {} | {} | {} | {} | {} |",
            p.disagreements, p.samples, p.fish_only, p.apex_only, p.both
        )
        .unwrap();
    }
    if total.samples > 0 {
        let pct = |only| 100.0 * (only + total.both) as f64 / total.samples as f64;
        writeln!(report, "\nAcross {} pairs, the hybrid move won {:.2}% and Apex won {:.2}%. Only the hybrid won in {} pairs and only Apex in {}.",
            total.samples, pct(total.fish_only), pct(total.apex_only), total.fish_only, total.apex_only).unwrap();
    }
    report
}
