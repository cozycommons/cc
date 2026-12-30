use super::habits::{bend, style, Habit};
use super::*;
use crate::apex::ApexProfile;
use std::{fmt::Write, fs, time::Instant};

/// One version of DealFish: its upgrades and its network.
pub(super) struct Contender {
    pub name: String,
    pub bot: DealFishBot,
    /// Bends the engine's choices, in order.
    pub habits: Vec<Habit>,
}

/// Reads an engine preset and settings joined with `+`, then an optional `@FILE` for another network.
/// `adaptive` is short for `gen2+adaptive`. Place all flags before any optional `@FILE` suffix.
pub(super) fn contender(spec: &str, shared: &Arc<SuphxNet>) -> Result<Contender, String> {
    let (parts, file) = spec.split_once('@').map_or((spec, None), |(a, b)| (a, Some(b)));
    let mut up = if parts.split('+').next() == Some("adaptive") { Upgrades::GEN2 } else { Upgrades::GEN0 };
    let mut fast_rollout: Option<Arc<FastRolloutNet>> = None;
    let mut rollout_temp: f32 = 0.0;
    let mut habits = Vec::new();
    let mut profile = ApexProfile::for_table(shared.ruleset, shared.num_players);
    for part in parts.split('+') {
        let (name, value) = part.split_once('=').unwrap_or((part, ""));
        let number = || value.parse::<f64>().map_err(|_| format!("bad value in {part}"));
        match name {
            "adaptive" if part == "adaptive" && !up.adaptive_search => up.adaptive_search = true,
            "gen3" if up.adaptive_search => return Err(format!("{spec} cannot combine adaptive with halving or gen3")),
            "gen0" | "gen1" | "gen2" if up.adaptive_search => return Err("place the preset before +adaptive".into()),
            "live" => up = Upgrades::for_net(Some(shared)),
            "gen0" => up = Upgrades::GEN0,
            "gen1" => up = Upgrades::GEN1,
            "gen2" => up = Upgrades::GEN2,
            "gen3" => up = Upgrades { gumbel_halving: true, ..Upgrades::GEN2 },
            "halving" => up.gumbel_halving = true,
            "cfr" if part == "cfr" => up.cfr_subgame = true,
            "a4" if part == "a4" => up.a4_go_again_guard = true,
            "j7big4" if part == "j7big4" => up.j7_big4_guard = true,
            "pw" => {
                let w = number()?;
                if !w.is_finite() || w < 0.0 {
                    return Err(format!("bad value in {part}: pw must be finite and >= 0"));
                }
                up.policy_weight_override = Some(w);
            }
            "rollout" => {
                if value.is_empty() {
                    return Err(format!("missing path in {part}"));
                }
                let fr = FastRolloutNet::from_file(value)?;
                if !fr.matches_game(shared.ruleset, shared.num_players) {
                    return Err(format!(
                        "{value} is for {:?} {}p, expected {:?} {}p",
                        fr.ruleset, fr.num_players, shared.ruleset, shared.num_players
                    ));
                }
                fast_rollout = Some(Arc::new(fr));
            }
            "rollout-temp" => {
                let t = value.parse::<f32>().map_err(|_| format!("bad value in {part}"))?;
                if !t.is_finite() || t < 0.0 {
                    return Err(format!("bad value in {part}: rollout-temp must be finite and >= 0"));
                }
                rollout_temp = t;
            }
            "style" => profile = style(value, &profile).ok_or(format!("unknown {part}"))?,
            // `tune=FIELD*TIMES` scales one planner weight.
            "tune" => {
                let (field, times) = value.split_once('*').ok_or(format!("bad value in {part}"))?;
                let times = times.parse::<f64>().ok().filter(|t| t.is_finite()).ok_or(format!("bad value in {part}"))?;
                profile = bend(&profile, field, times, 0.0).ok_or(format!("unknown weight in {part}"))?;
            }
            "payments" => up.payments = true,
            "replace" => up.endgame = Endgame::Replace,
            "pool" => up.endgame = Endgame::Pool,
            "gap" => up.bar = Bar { margin: 0.0, errors: 0.0, gap: number()?, in_odds: true },
            "debt-gap" => up.debt_bar = Bar { margin: 0.0, errors: 0.0, gap: number()?, in_odds: true },
            "window" => up.window = number()?,
            "pass" => up.worlds.0 = number()? as usize,
            "drop" => up.drop = number()?,
            "worlds" => up.worlds.1 = number()? as usize,
            _ => match Habit::parse(name, value) {
                Some(habit) => habits.push(habit?),
                None => return Err(format!("unknown engine {part}")),
            },
        }
    }
    if up.adaptive_search && up.gumbel_halving {
        return Err(format!("{spec} cannot combine adaptive with halving or gen3"));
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
    let mut bot = DealFishBot::new(spec, Some(net), ApexBot::new("planner", 0).with_profile(profile));
    bot.up = up;
    bot.set_fast_rollout(fast_rollout, rollout_temp);
    Ok(Contender { name: spec.into(), bot, habits })
}

/// Forecasts of the final result, and the time each took.
#[derive(Default, Clone)]
struct Tally {
    miss: f64,
    ms: Vec<f32>,
}

impl Tally {
    fn choose(&mut self, bot: &DealFishBot, habits: &[Habit], state: &GameState, legal: &[Action]) -> (Action, f64) {
        let start = Instant::now();
        let mut rating = bot.rate(state, legal, &[]);
        self.ms.push(start.elapsed().as_secs_f32() * 1000.0);
        for habit in habits {
            rating.best = habit.bend(state, legal, &rating);
        }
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

    fn speed(&self, include_p99: bool) -> String {
        let mut ms = self.ms.clone();
        ms.sort_unstable_by(f32::total_cmp);
        let mean = ms.iter().map(|&t| t as f64).sum::<f64>() / ms.len() as f64;
        let mut speed = format!("{mean:.2} ms/decision, p95 {:.2}", ms[ms.len() * 95 / 100]);
        if include_p99 {
            write!(speed, ", p99 {:.2}", ms[ms.len() * 99 / 100]).unwrap();
        }
        speed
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
            let (action, p) = line.tally.choose(base, &[], &state, &legal);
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

fn challenge(hero: &DealFishBot, habits: &[Habit], base: &DealFishBot, net: &SuphxNet, seed: u64, line: &Line) -> Score {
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
                let (action, p) = score.tally.choose(hero, habits, &state, &legal);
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
        let scores: Vec<Score> = champs.iter().map(|c| challenge(&c.bot, &c.habits, &base.bot, net, seed, &line)).collect();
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
    let include_p99 = base.bot.up.adaptive_search || champs.iter().any(|c| c.bot.up.adaptive_search);
    let mut out = format!(
        "{:?} {n}p, {deals} deals from {seed}, against {} ({base_draws} drawn deals, Brier {:.5}, {})",
        net.ruleset, base.name, own.brier(), own.speed(include_p99)
    );
    for ((champ, edge), total) in champs.iter().zip(&edges).zip(&totals) {
        let (gain, half) = super::experiments::interval(edge);
        write!(
            out,
            "\n  {}: {}/{games} wins ({:.2}%), {} draws, paired {gain:+.2} pp, 95% CI [{:+.2}, {:+.2}], {:.1}% of games changed, Brier {:.5} ({:+.5}), {}",
            champ.name, total.wins, 100.0 * total.wins as f64 / games as f64, total.draws, gain - half, gain + half,
            100.0 * total.changed as f64 / games as f64, total.tally.brier(), total.tally.brier() - own.brier(), total.tally.speed(include_p99)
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
    fn adaptive_timings_include_the_tail_without_changing_fixed_reports() {
        let tally = Tally { ms: (1..=100).rev().map(|i| i as f32).collect(), ..Tally::default() };
        assert_eq!(tally.speed(false), "50.50 ms/decision, p95 96.00");
        assert_eq!(tally.speed(true), "50.50 ms/decision, p95 96.00, p99 100.00");
    }

    #[test]
    fn adaptive_is_opt_in_and_takes_no_value() {
        let bytes = synthetic_model(Ruleset::NoMercy, 2, Quant::F32, 3);
        let net = Arc::new(SuphxNet::from_bytes(&bytes).unwrap());
        let path = std::env::temp_dir().join(format!("md-adaptive-{}", std::process::id()));
        fs::write(&path, bytes).unwrap();
        for spec in ["adaptive", "gen2+adaptive"] {
            let loaded = contender(&format!("{spec}@{}", path.display()), &net).unwrap();
            assert_eq!(loaded.bot.up, Upgrades { adaptive_search: true, ..Upgrades::GEN2 });
        }
        fs::remove_file(path).unwrap();
        for spec in ["gen2", "gen3", "gen3+halving"] {
            assert!(!contender(spec, &net).unwrap().bot.up.adaptive_search);
        }
        for bad in [
            "adaptive=", "gen2+adaptive=1", "adaptive+adaptive", "adaptive+gen2", "gen2+adapt", "gen2+adaptive+",
            "gen3+adaptive", "adaptive+gen3", "adaptive+halving", "gen2+adaptive+halving", "gen2+halving+adaptive",
        ] {
            assert!(contender(bad, &net).is_err(), "{bad}");
        }
    }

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
            let score = challenge(&base.bot, &[], &base.bot, &net, seed, &line);
            assert_eq!((score.wins, score.changed), (line.winner.is_some() as usize, 0));
            assert!((score.tally.miss - line.tally.miss).abs() < 1e-9);
        }
        assert!(contender("gen1", &net).unwrap().bot.up == Upgrades::GEN1);
        let parts = "gen1+gap=0.38+debt-gap=0.38";
        assert!(contender(parts, &net).unwrap().bot.up == Upgrades::GEN2);
        assert!(DealFishBot::new("", None, ApexBot::new("", 0)).up == Upgrades::GEN2);
        assert!(!Upgrades::GEN2.gumbel_halving);
        assert!(!Upgrades::GEN0.cfr_subgame && !Upgrades::GEN1.cfr_subgame && !Upgrades::GEN2.cfr_subgame);
        for spec in ["gen2+halving", "gen3+halving"] {
            assert_eq!(contender(spec, &net).unwrap().bot.up, Upgrades { gumbel_halving: true, ..Upgrades::GEN2 });
        }
        assert_eq!(
            contender("gen3+cfr", &net).unwrap().bot.up,
            Upgrades { gumbel_halving: true, cfr_subgame: true, ..Upgrades::GEN2 }
        );
        assert!(contender("gen3+cfr=1", &net).is_err());
        assert!(contender("nonsense", &net).is_err() && contender("gen1+pass=1", &net).is_err());
    }

    #[test]
    fn a_habit_bends_only_its_own_kind_of_choice() {
        let net = Arc::new(SuphxNet::from_bytes(&synthetic_model(Ruleset::NoMercy, 2, Quant::F32, 3)).unwrap());
        let live = contender("live", &net).unwrap();
        assert_eq!((live.bot.up, live.habits.len()), (Upgrades::for_net(Some(&net)), 0));
        let ambush = contender("live+ambush", &net).unwrap();
        assert_eq!(ambush.habits, [Habit::Ambush]);
        let lazy = contender("live+unblocked=0+strip=0+pounce=0+hide=9", &net).unwrap();
        let styled = |spec: &str| contender(spec, &net).unwrap().bot.apex.profile.unwrap();
        assert_eq!(styled("live+style=solo"), styled("live+tune=opp_table_weight*0.65"));
        for bad in ["live+style=", "live+tune=duo_bonus", "live+tune=nothing*2", "live+tune=duo_bonus*x", "live+hide=", "live+strip=-1", "live+pounce=nan", "live+bluff="] {
            assert!(contender(bad, &net).is_err(), "{bad}");
        }
        let mut held = 0;
        for seed in 1..=3 {
            let mut s = GameState::new(Ruleset::NoMercy, 2, seed);
            for _ in 0..60 {
                if s.is_terminal() {
                    break;
                }
                let legal = s.legal_actions();
                let rating = live.bot.rate(&s, &legal, &[]);
                // No lean and an unreachable set count leave the engine alone.
                assert!(lazy.habits.iter().all(|h| h.bend(&s, &legal, &rating) == rating.best));
                let kept = ambush.habits[0].bend(&s, &legal, &rating);
                if kept != rating.best {
                    assert!(matches!(legal[rating.best], Action::PlayProperty { .. }));
                    assert!(!matches!(legal[kept], Action::PlayProperty { .. } | Action::FlipWild { .. }));
                    held += 1;
                }
                s.step(legal[rating.best]);
            }
        }
        assert!(held > 0);
    }

    fn minimal_mdfr1_bytes(ruleset: Ruleset, num_players: usize) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(crate::fast_rollout::MAGIC);
        out.push(crate::fast_rollout::VERSION);
        out.push(ruleset as u8);
        out.push(num_players as u8);
        out.push(0); // fp32
        for field in [
            OBS_DIM as u16,
            1u16, // fast_obs_dim
            ACT_DIM as u16,
            1u16, // state_hidden
            1u16, // emb_dim
            1u16, // num_hit_counts
            1u16, // num_color_codes
            1u16, // num_card_buckets
            1u16, // num_flag_bits
            0u16, // flags
        ] {
            out.extend_from_slice(&field.to_le_bytes());
        }
        out.extend_from_slice(&0u16.to_le_bytes()); // obs_indices = [0]
        // Total f32 weights for (fast_obs_dim=1, state_hidden=1, emb_dim=1, tables=1, flags=1):
        // fc1_w(1) + fc1_b(1) + fc2_w(1) + fc2_b(1) + act_w(ACT_DIM) + act_b(1)
        // + hit(1) + cf(1) + ct(1) + cb(1) + flags_proj(1) + act_bias(ACT_DIM)
        let n_floats = 1 + 1 + 1 + 1 + ACT_DIM + 1 + 1 + 1 + 1 + 1 + 1 + ACT_DIM;
        for i in 0..n_floats {
            let v = ((i % 7) as f32 - 3.0) * 0.05;
            out.extend_from_slice(&v.to_le_bytes());
        }
        out
    }

    #[test]
    fn gen3_default_matches_bit_for_bit_without_cfr_or_rollout() {
        let bits = |v: &[f64]| v.iter().map(|x| x.to_bits()).collect::<Vec<_>>();
        for rules in [Ruleset::Classic, Ruleset::NoMercy] {
            for players in 2..=4 {
                let mut baseline = fish(rules, players);
                baseline.up = Upgrades { gumbel_halving: true, ..Upgrades::GEN2 };
                let parsed = contender("gen3", baseline.net.as_ref().unwrap()).unwrap().bot;
                assert!(!parsed.up.cfr_subgame);
                assert!(parsed.fast_rollout.is_none());
                assert_eq!(parsed.rollout_temp, 0.0);
                for seed in [5, 31] {
                    let s = GameState::new(rules, players, seed);
                    let legal = s.legal_actions();
                    let a = baseline.rate(&s, &legal, &[]);
                    let b = parsed.rate(&s, &legal, &[]);
                    assert_eq!(legal[a.best], legal[b.best]);
                    assert_eq!(bits(&a.scores), bits(&b.scores));
                    assert_eq!(bits(&a.move_wp), bits(&b.move_wp));
                    assert_eq!(a.win_prob.to_bits(), b.win_prob.to_bits());
                }
            }
        }
    }

    #[test]
    fn contender_parses_rollout_and_rejects_mismatches() {
        let net = Arc::new(SuphxNet::from_bytes(&synthetic_model(Ruleset::Classic, 2, Quant::F32, 11)).unwrap());
        let dir = std::env::temp_dir();
        let pid = std::process::id();
        let good_path = dir.join(format!("md_test_good_{pid}.mdfr"));
        let bad_rules_path = dir.join(format!("md_test_rules_{pid}.mdfr"));
        let bad_players_path = dir.join(format!("md_test_players_{pid}.mdfr"));

        fs::write(&good_path, minimal_mdfr1_bytes(Ruleset::Classic, 2)).unwrap();
        fs::write(&bad_rules_path, minimal_mdfr1_bytes(Ruleset::NoMercy, 2)).unwrap();
        fs::write(&bad_players_path, minimal_mdfr1_bytes(Ruleset::Classic, 3)).unwrap();

        let good_str = good_path.to_string_lossy();
        let spec = format!("gen3+rollout={good_str}+rollout-temp=0.5");
        let c = contender(&spec, &net).expect("valid rollout spec should parse");
        assert!(c.bot.fast_rollout.is_some());
        assert!((c.bot.rollout_temp - 0.5).abs() < 1e-6);
        assert!(c.bot.up.gumbel_halving && !c.bot.up.cfr_subgame);

        let state = GameState::new(Ruleset::Classic, 2, 13);
        let legal = state.legal_actions();
        let rating = c.bot.rate(&state, &legal, &[]);
        assert!(rating.best < legal.len() && rating.win_prob.is_finite());

        let combo_spec = format!("gen3+cfr+rollout={good_str}");
        let combo = contender(&combo_spec, &net).expect("valid cfr + rollout spec should parse");
        assert!(combo.bot.up.cfr_subgame && combo.bot.fast_rollout.is_some() && combo.bot.rollout_temp == 0.0);
        let combo_rating = combo.bot.rate(&state, &legal, &[]);
        assert!(combo_rating.best < legal.len() && combo_rating.win_prob.is_finite());

        // Mismatched ruleset or player count must be rejected cleanly.
        assert!(contender(&format!("gen3+rollout={}", bad_rules_path.to_string_lossy()), &net).is_err());
        assert!(contender(&format!("gen3+rollout={}", bad_players_path.to_string_lossy()), &net).is_err());

        // Missing files, empty paths, and invalid temperatures must be rejected cleanly.
        assert!(contender("gen3+rollout=", &net).is_err());
        assert!(contender("gen3+rollout=/definitely/missing/file.mdfr", &net).is_err());
        assert!(contender("gen3+rollout-temp=-0.1", &net).is_err());
        assert!(contender("gen3+rollout-temp=nan", &net).is_err());
        assert!(contender("gen3+rollout-temp=inf", &net).is_err());
        assert!(contender("gen3+rollout-temp=abc", &net).is_err());

        let _ = fs::remove_file(&good_path);
        let _ = fs::remove_file(&bad_rules_path);
        let _ = fs::remove_file(&bad_players_path);
    }

    #[test]
    fn contender_parses_pw_a4_and_j7big4_opt_in_flags() {
        let bits = |v: &[f64]| v.iter().map(|x| x.to_bits()).collect::<Vec<_>>();
        let net = Arc::new(SuphxNet::from_bytes(&synthetic_model(Ruleset::NoMercy, 2, Quant::F32, 3)).unwrap());
        let plain = contender("gen2", &net).unwrap();
        assert_eq!(plain.bot.up, Upgrades::GEN2);
        assert_eq!(plain.bot.up.policy_weight_override, None);
        assert!(!plain.bot.up.a4_go_again_guard);
        assert!(!plain.bot.up.j7_big4_guard);

        let pw14 = contender("gen2+pw=0.14", &net).unwrap();
        assert_eq!(pw14.bot.up, Upgrades { policy_weight_override: Some(0.14), ..Upgrades::GEN2 });
        let pw28_a4_j7 = contender("gen2+pw=0.28+a4+j7big4", &net).unwrap();
        assert_eq!(pw28_a4_j7.bot.up, Upgrades::NM2_V3);
        let j7_only = contender("gen2+j7big4", &net).unwrap();
        assert_eq!(j7_only.bot.up, Upgrades { j7_big4_guard: true, ..Upgrades::GEN2 });

        // Even with an MDSW3 No Mercy 2P network, explicit `contender("gen2", ...)` stays pure GEN2,
        // while `contender("gen2+pw=0.28+a4+j7big4", ...)` matches `DealFishBot::new` bit-for-bit.
        let v3_net = Arc::new(SuphxNet::from_bytes(&crate::suphx_net::tests::synthetic_v3(Ruleset::NoMercy, 2, Quant::F32, 3)).unwrap());
        let explicit_v3_gen2 = contender("gen2", &v3_net).unwrap();
        assert_eq!(explicit_v3_gen2.bot.up, Upgrades::GEN2);
        let explicit_v3_cand = contender("gen2+pw=0.28+a4+j7big4", &v3_net).unwrap();
        let auto_v3 = DealFishBot::new("auto", Some(v3_net.clone()), ApexBot::new("planner", 0));
        assert_eq!(explicit_v3_cand.bot.up, auto_v3.up);

        let pw07 = contender("gen2+pw=0.07", &net).unwrap();
        for seed in [3, 29, 97] {
            let s = GameState::new(Ruleset::NoMercy, 2, seed);
            let legal = s.legal_actions();
            let a = plain.bot.rate(&s, &legal, &[]);
            let b = pw07.bot.rate(&s, &legal, &[]);
            assert_eq!(a.best, b.best);
            assert_eq!(bits(&a.scores), bits(&b.scores));
            assert_eq!(bits(&a.move_wp), bits(&b.move_wp));
            assert_eq!(a.win_prob.to_bits(), b.win_prob.to_bits());

            let c = explicit_v3_cand.bot.rate(&s, &legal, &[]);
            let d = auto_v3.rate(&s, &legal, &[]);
            assert_eq!(c.best, d.best);
            assert_eq!(bits(&c.scores), bits(&d.scores));
            assert_eq!(bits(&c.move_wp), bits(&d.move_wp));
            assert_eq!(c.win_prob.to_bits(), d.win_prob.to_bits());
        }

        for bad in [
            "gen2+pw=",
            "gen2+pw=-0.1",
            "gen2+pw=nan",
            "gen2+pw=inf",
            "gen2+pw=abc",
            "gen2+a4=1",
            "gen2+j7big4=1",
        ] {
            assert!(contender(bad, &net).is_err(), "{bad}");
        }
    }
}
