use super::head_to_head::spread;
use super::mine::{move_class, phase, wins};
use super::*;
use crate::describe::describe_action;
use crate::json::json_str;
use std::collections::BTreeMap;

const DEEP_WORLDS: usize = 64;
const STYLES: [(&str, Style); 4] = [
    ("", Style::STREAM),
    ("s", Style { noise: 2.5, shared: true }),
    ("q", Style { noise: 1.0, shared: true }),
    ("z", Style { noise: 0.0, shared: true }),
];

fn list(values: impl IntoIterator<Item = f64>) -> String {
    let texts: Vec<String> = values.into_iter().map(|v| format!("{v:.4}")).collect();
    format!("[{}]", texts.join(","))
}

fn kind(s: &GameState) -> &'static str {
    match &s.decision {
        PendingDecision::MainTurn if s.legal_actions().iter().any(|a| matches!(a, Action::SettleDebt { .. })) => "SettleDebt",
        PendingDecision::MainTurn => "MainTurn",
        PendingDecision::RespondJsn { .. } => "RespondJsn",
        PendingDecision::PayDebt { .. } => "PayDebt",
        PendingDecision::DebtCardPlay { .. } => "DebtCardPlay",
        PendingDecision::Discard { .. } => "Discard",
        _ => "Pick",
    }
}

/// What the prior, the search and long playouts make of one position.
fn examine(bot: &DealFishBot, net: &SuphxNet, s: &GameState, seed: u64, ply: usize, truth: usize) -> String {
    let legal = s.legal_actions();
    let me = s.decision_player();
    let prior = bot.rate_inner(s, &legal, &[], Mode::Baseline);
    let chosen = prior.twin[bot.rate(s, &legal, &[]).best];
    let mut picks: Vec<usize> = (0..legal.len()).filter(|&i| i != prior.best && prior.deep[i] && prior.twin[i] == i).collect();
    picks.sort_by(|&a, &b| prior.scores[b].total_cmp(&prior.scores[a]));
    picks.truncate(3);
    picks.insert(0, prior.best);
    if !picks.contains(&chosen) {
        picks.push(chosen);
    }
    let all: Vec<usize> = (0..picks.len()).collect();
    let judge = ApexBot::new("judge", 0).with_plan_budget(48);
    let key = seed ^ (ply as u64) << 40 ^ 0xA0D1;
    let sampled = judge.sample_worlds(s, truth, key);
    let mut text = format!(
        "{{\"seed\":{seed},\"ply\":{ply},\"kind\":\"{}\",\"phase\":{},\"tight\":{},\"ruleset\":{},\"players\":{},\"mine\":{},\"chosen\":{}",
        kind(s), json_str(phase(s, me)), DealFishBot::tight_race(s, me), json_str(s.ruleset.name()), s.num_players,
        s.active_player == me, picks.iter().position(|&p| p == chosen).unwrap()
    );
    text += &format!(",\"moves\":[{}]", picks.iter().map(|&i| json_str(&describe_action(s, legal[i]).label)).collect::<Vec<_>>().join(","));
    text += &format!(",\"class\":[{}]", picks.iter().map(|&i| json_str(move_class(s, legal[i]))).collect::<Vec<_>>().join(","));
    text += &format!(",\"score\":{}", list(picks.iter().map(|&i| prior.scores[i])));
    for worlds in [WORLDS, DEEP_WORLDS] {
        for (tag, style) in STYLES {
            let mut games = bot.apex.playouts(s, &legal, &picks, worlds, style);
            for rounds in [1, 2] {
                let mut study = Study::new(picks.clone());
                study.add(&all, games.advance(Some(net), &all, 0..worlds));
                let v = study.values;
                let mean = |v: &Vec<f64>| v.iter().sum::<f64>() / v.len() as f64;
                text += &format!(",\"v{worlds}r{rounds}{tag}\":{}", list(v.iter().map(mean)));
                text += &format!(",\"e{worlds}r{rounds}{tag}\":{}", list(v.iter().map(|x| paired(x, &v[0]).1)));
            }
        }
    }
    let ends: Vec<Vec<f64>> = picks
        .iter()
        .map(|&i| sampled.iter().enumerate().map(|(w, world)| wins(&judge, bot, world.clone(), legal[i], me, key ^ w as u64)).collect())
        .collect();
    text += &format!(",\"truth\":{}", list(ends.iter().map(|v| v.iter().sum::<f64>() / v.len() as f64)));
    text += &format!(",\"error\":{}}}\n", list(ends.iter().map(|v| paired(v, &ends[0]).1)));
    text
}

/// Examines the `seed:ply` positions in `at`, or one random contested decision of every kind per game.
pub(super) fn report(bot: &DealFishBot, net: &SuphxNet, games: usize, threads: usize, seed: u64, truth: usize, at: Option<&str>) -> String {
    let spots: Vec<(u64, usize)> = at
        .into_iter()
        .flat_map(|t| t.split(','))
        .filter_map(|t| t.split_once(':').and_then(|(s, p)| Some((s.parse().ok()?, p.parse().ok()?))))
        .collect();
    let count = if at.is_some() { spots.len() } else { games };
    spread(count, threads, |i| {
        let (deal, stop) = spots.get(i).map_or((seed + i as u64, None), |&(s, p)| (s, Some(p)));
        let mut s = GameState::new(net.ruleset, net.num_players, deal);
        let mut pick = Rng::from_seed(!deal);
        let mut kept: BTreeMap<&str, (usize, usize, GameState)> = BTreeMap::new();
        for ply in 0..4000 {
            let legal = s.legal_actions();
            if stop == Some(ply) {
                return examine(bot, net, &s, deal, ply, truth);
            }
            match legal.len() {
                0 => break,
                1 => s.step(legal[0]),
                _ => {
                    let r = bot.rate(&s, &legal, &[]);
                    if stop.is_none() && (0..legal.len()).filter(|&j| r.deep[j] && r.twin[j] == j).count() > 1 {
                        let seen = kept.get(kind(&s)).map_or(0, |k| k.0) + 1;
                        if pick.gen_range(seen) == 0 {
                            kept.insert(kind(&s), (seen, ply, s.clone()));
                        } else if let Some(k) = kept.get_mut(kind(&s)) {
                            k.0 = seen;
                        }
                    }
                    s.step(legal[r.best]);
                }
            }
        }
        kept.into_values().map(|(_, ply, s)| examine(bot, net, &s, deal, ply, truth)).collect()
    })
    .concat()
}
