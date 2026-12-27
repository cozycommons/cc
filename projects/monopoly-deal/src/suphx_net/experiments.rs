use super::*;
use crate::apex::action_kind;
use crate::suphx::is_wild;
use std::{collections::BTreeMap, fmt::Write, fs, time::Instant};

pub fn run(cmd: &str, args: &[String]) -> Result<(), String> {
    let bench = cmd == "dealfish-bench";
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
    let threads = if bench { count(args.next(), "threads")?.min(4) } else { 1 };
    let mut model = None;
    let mut out = None;
    let mut seed = 20261226;
    let mut baseline = false;
    while let Some(flag) = args.next() {
        let mut value = || args.next().ok_or_else(|| format!("missing value for {flag}"));
        match flag {
            "--model" => model = Some(value()?),
            "--seed" => seed = value()?.parse().map_err(|_| "invalid seed")?,
            "--baseline" if bench => baseline = true,
            "--out" if !bench => out = Some(value()?),
            _ => return Err(format!("unexpected argument {flag}")),
        }
    }
    let path = model.ok_or("--model FILE is required")?;
    let net = SuphxNet::from_bytes(&fs::read(path).map_err(|e| e.to_string())?)?;
    if (net.ruleset, net.num_players) != (ruleset, players) {
        return Err("model ruleset or seat count does not match".into());
    }
    let fish = DealFishBot::new("DealFish", Some(Arc::new(net)), ApexBot::new("Apex Champion", 0));
    let report =
        if bench { benchmark(&fish, games, threads, seed, baseline) } else { explain(&fish, games, seed) };
    match out {
        Some(file) => fs::write(file, report).map_err(|e| e.to_string())?,
        None => println!("{report}"),
    }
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
    ms: f64,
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
                result.ms += start.elapsed().as_secs_f64() * 1000.0;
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
    let avg = |f: fn(&Results) -> f64| rows.iter().map(|(_, r)| f(r)).sum::<f64>() / decisions as f64;
    format!("{:?} {n}p {} seed={seed} deals={deals} vs Apex Champion: {wins}/{games} wins ({:.2}%, 95% CI {ci}), {} draws, ΔElo {elo}, salvage {saved}/{behind} ({salvage}), Brier {:.5}, {:.3} ms/decision ({decisions})",
        net.ruleset, if baseline {"baseline"} else {"hybrid"}, wr*100.0, sum(|r| r.draws), avg(|r| r.brier), avg(|r| r.ms))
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
