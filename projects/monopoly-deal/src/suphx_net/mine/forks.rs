use super::*;
use crate::describe::describe_effect;
use crate::state::PendingEffect;
use std::collections::HashMap;

/// Who plays a measured position out.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::suphx_net) enum Judge {
    /// The Apex planner, with the champion settling the current turn's debts. This is what Gen 1 was mined with.
    Apex,
    /// Planner and network together, without the reply search.
    Blend,
}

/// What to measure. `only` lists positions as (seed, ply) with the options to play out in each.
pub(in crate::suphx_net) struct Plan {
    pub judge: Judge,
    /// Zero worlds writes the positions down without playing them out.
    pub worlds: usize,
    pub quota: usize,
    /// Empty for every topic.
    pub topics: Vec<String>,
    pub only: Option<HashMap<(u64, usize), Vec<usize>>>,
}

/// Reads one position per line: seed, ply, then the options to play out.
pub(in crate::suphx_net) fn parse_only(text: &str) -> Result<HashMap<(u64, usize), Vec<usize>>, String> {
    let row = |line: &str| {
        let mut parts = line.split_whitespace();
        let seed = parts.next()?.parse().ok()?;
        let ply = parts.next()?.parse().ok()?;
        Some(((seed, ply), parts.map(|p| p.parse().ok()).collect::<Option<Vec<usize>>>()?))
    };
    text.lines().map(|line| row(line).ok_or_else(|| format!("bad position: {line}"))).collect()
}

struct Lab<'a> {
    champ: &'a DealFishBot,
    apex: ApexBot,
    plan: &'a Plan,
}

impl Lab<'_> {
    fn outcome(&self, world: &GameState, first: Action, me: usize, seed: u64) -> bool {
        if self.plan.judge == Judge::Apex {
            return wins(&self.apex, self.champ, world.clone(), first, me, seed) > 0.5;
        }
        let mut s = world.clone();
        s.step(first);
        for _ in 0..2000 {
            if s.is_terminal() {
                break;
            }
            let legal = s.legal_actions();
            s.step(match legal.len() {
                1 => legal[0],
                _ => legal[self.champ.rate_inner(&s, &legal, &[], Mode::Baseline).best],
            });
        }
        s.winner == Some(me)
    }

    /// One row per move, one win or loss per shared world.
    fn play(&self, s: &GameState, moves: &[Action], key: u64) -> Vec<Vec<f64>> {
        let me = s.decision_player();
        let sampled = self.apex.sample_worlds(s, self.plan.worlds, key);
        let row = |&a: &Action| {
            sampled.iter().enumerate().map(|(w, world)| self.outcome(world, a, me, key ^ w as u64) as u8 as f64).collect()
        };
        moves.iter().map(row).collect()
    }
}

fn topic(s: &GameState) -> &'static str {
    match &s.decision {
        PendingDecision::MainTurn if s.legal_actions().iter().any(|a| matches!(a, Action::SettleDebt { .. })) => "settle",
        PendingDecision::MainTurn => "main",
        PendingDecision::RespondJsn { jsn_count: 0, .. } => "jsn",
        PendingDecision::RespondJsn { .. } => "counter",
        PendingDecision::PayDebt { .. } => "pay",
        PendingDecision::DebtCardPlay { .. } => "gift",
        PendingDecision::Discard { .. } => "discard",
        _ => "pick",
    }
}

/// The best rated move of every kind at every target, so the choice of moves never looks at how the games end.
fn options(s: &GameState, legal: &[Action], rating: &Rating, limit: usize) -> Vec<usize> {
    let main = topic(s) == "main";
    let mut order: Vec<usize> = (0..legal.len()).filter(|&i| rating.twin[i] == i).collect();
    order.sort_by(|&a, &b| (b == rating.best).cmp(&(a == rating.best)).then(rating.scores[b].total_cmp(&rating.scores[a])));
    let mut seen = Vec::new();
    order.retain(|&i| {
        if main && is_flip(legal[i]) && i != rating.best {
            return false;
        }
        let key = (move_class(s, legal[i]), action_kind(s, legal[i]), attack_targets(s, legal[i]));
        !main || (!seen.contains(&key) && { seen.push(key); true })
    });
    order.truncate(limit);
    order
}

fn effect_json(s: &GameState) -> String {
    match &s.decision {
        PendingDecision::RespondJsn { attacker, defender, jsn_count, effect, .. } => {
            let amount = match effect {
                PendingEffect::ChargeRent { amount }
                | PendingEffect::DebtCollector { amount }
                | PendingEffect::Birthday { amount }
                | PendingEffect::Yoink { amount } => *amount,
                _ => 0,
            };
            format!(
                "{{\"name\":{},\"amount\":{amount},\"attacker\":{attacker},\"defender\":{defender},\"stack\":{jsn_count}}}",
                json_str(&describe_effect(effect, &s.catalog))
            )
        }
        PendingDecision::PayDebt { creditor, .. } => format!("{{\"creditor\":{creditor}}}"),
        _ => "null".into(),
    }
}

/// Samples up to `quota` decisions of every topic in one game and measures the best move of every kind.
fn explore_game(lab: &Lab, net: &SuphxNet, seed: u64) -> String {
    let Plan { quota, topics, only, .. } = lab.plan;
    let quota = if only.is_some() { usize::MAX } else { *quota };
    if only.as_ref().is_some_and(|o| !o.keys().any(|k| k.0 == seed)) {
        return String::new();
    }
    let mut s = GameState::new(net.ruleset, net.num_players, seed);
    let mut pick = Rng::from_seed(!seed);
    let mut kept: BTreeMap<String, (usize, Vec<(GameState, usize, Vec<Action>, Vec<f64>, Action, f64)>)> = BTreeMap::new();
    for ply in 0..4000 {
        if s.is_terminal() {
            break;
        }
        let legal = s.legal_actions();
        if legal.len() == 1 {
            s.step(legal[0]);
            continue;
        }
        let rating = lab.champ.rate(&s, &legal, &[]);
        let fresh = s.flips_left == crate::state::MAX_FLIPS_PER_TURN || topic(&s) != "main";
        let mut picks = options(&s, &legal, &rating, 12);
        let mut wanted = topics.is_empty() || topics.iter().any(|t| t == topic(&s));
        if let Some(only) = only {
            let listed = only.get(&(seed, ply));
            wanted &= listed.is_some();
            let mut i = 0;
            picks.retain(|_| (listed.is_some_and(|l| l.contains(&i)), i += 1).0);
        }
        if fresh && wanted && picks.len() > 1 {
            let entry = kept.entry(topic(&s).into()).or_default();
            entry.0 += 1;
            let slot = if entry.1.len() < quota { entry.1.len() } else { pick.gen_range(entry.0) };
            if slot < quota {
                let row = (
                    s.clone(),
                    ply,
                    picks.iter().map(|&i| legal[i]).collect(),
                    picks.iter().map(|&i| rating.scores[i]).collect(),
                    legal[rating.best],
                    rating.win_prob,
                );
                match entry.1.get_mut(slot) {
                    Some(old) => *old = row,
                    None => entry.1.push(row),
                }
            }
        }
        s.step(legal[rating.best]);
    }
    let mut out = String::new();
    for (topic, (seen, rows)) in kept {
        for (s, ply, moves, scores, played, odds) in rows {
            let results = lab.play(&s, &moves, seed ^ (ply as u64) << 40);
            let acts: Vec<String> = moves
                .iter()
                .zip(&scores)
                .zip(&results)
                .map(|((&a, score), wins)| {
                    let hit = attack_targets(&s, a);
                    let targets: Vec<String> = (0..s.num_players).filter(|&o| hit[o]).map(|o| o.to_string()).collect();
                    let bits: String = wins.iter().map(|&w| if w > 0.5 { '1' } else { '0' }).collect();
                    format!(
                        "{{\"label\":{},\"class\":{},\"card\":{},\"debug\":{},\"targets\":[{}],\"score\":{score:.3},\"wins\":\"{bits}\"}}",
                        json_str(&describe_action(&s, a).label),
                        json_str(move_class(&s, a)),
                        action_kind(&s, a).map_or("null".into(), |k| json_str(&card_display_name(k))),
                        json_str(&format!("{a:?}")),
                        targets.join(",")
                    )
                })
                .collect();
            writeln!(
                out,
                "{{\"topic\":\"{topic}\",\"seen\":{seen},\"ruleset\":{},\"players\":{},\"seed\":{seed},\"ply\":{ply},\"seat\":{},\"active\":{},\"phase\":{},\"forecast\":{odds:.4},\"played\":{},\"effect\":{},\"acts\":[{}],\"position\":{}}}",
                json_str(s.ruleset.name()), s.num_players, s.decision_player(), s.active_player, json_str(phase(&s, s.decision_player())),
                json_str(&format!("{played:?}")), effect_json(&s), acts.join(","), position(&s)
            )
            .unwrap();
        }
    }
    out
}

pub(in crate::suphx_net) fn explore(champ: &Contender, net: &SuphxNet, games: usize, threads: usize, seed: u64, plan: &Plan) -> String {
    let start = std::time::Instant::now();
    let lab = Lab { champ: &champ.bot, apex: ApexBot::new("judge", 0), plan };
    let rows = spread(games, threads, |i| explore_game(&lab, net, seed.wrapping_add(i as u64)));
    let text = rows.concat();
    eprintln!("{} positions from {games} games in {:.0} s", text.lines().count(), start.elapsed().as_secs_f64());
    text
}
