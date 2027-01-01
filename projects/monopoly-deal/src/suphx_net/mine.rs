use super::head_to_head::{spread, Contender};
use super::*;
use crate::apex::action_kind;
use crate::cards::{CardKind, Color};
use crate::describe::{card_display_name, describe_action, describe_decision};
use crate::json::json_str;
use crate::suphx::is_wild;
use std::{collections::BTreeMap, fmt::Write};

pub(super) mod forks;

/// One position where the two engines part ways, with every outcome of both moves in shared worlds.
pub(super) struct Find {
    motif: String,
    json: String,
    lift: f64,
    error: f64,
}

pub(super) fn move_class(s: &GameState, a: Action) -> &'static str {
    use Action::*;
    let me = &s.players[s.decision_player()];
    let cat = &s.catalog;
    let kind = action_kind(s, a);
    let kind_of = |id: u16| is_wild(cat[id as usize].kind);
    match a {
        EndTurn => "end the turn",
        BankCard { .. } if matches!(kind, Some(CardKind::Money(_))) => "bank money",
        BankCard { .. } => "bank an action card",
        PlayProperty { color, .. } => {
            let mut after = s.clone();
            after.step(a);
            let done = after.winner.is_some()
                || after.players[s.decision_player()].complete_sets_count(cat) > me.complete_sets_count(cat);
            match (done, kind.is_some_and(is_wild), me.sets[color.idx()].is_empty()) {
                (true, ..) => "finish a set",
                (_, true, _) => "lay a wild",
                (_, _, true) => "open a new color",
                _ => "grow a set",
            }
        }
        FlipWild { .. } => "move a wild",
        PlayPassGo { .. } => "draw cards",
        PlayGoAgain { .. } => "play Go Again",
        PlayHouse { .. } | PlayHotel { .. } | PlayShack { .. } => "build",
        PlayRent { double_count: 0, .. } => "charge rent",
        PlayRent { .. } => "charge doubled rent",
        PlayDebtCollector { .. } | PlayBirthday { .. } | PlayYoink { .. } | PlayHeist { .. } | PlayTaxCollector { .. } => {
            "collect cash"
        }
        PlayUnfairTrade { .. } => "swap banks",
        PlayForcedDebt { .. } => "hand out a debt chip",
        PlaySlyDeal { .. } | PlayForcedDeal { .. } => "take one property",
        PlayDealBreaker { .. } => "take a full set",
        PlayMarketCrash { .. } | PlaySuperSlyDeal { .. } | PlayRepossession { .. } => "sweep properties",
        PlayToughLuck { .. } => "strip a hand",
        SettleDebt { .. } => "settle a debt",
        AcceptEffect => "let it through",
        PlayJsn { .. } => "say no",
        PayBank { .. } => "pay cash",
        PayBuilding { .. } => "give up a building",
        PayProp { color, prop_idx } => {
            let cards = &me.sets[color.idx()];
            match (me.breaks_set(color, prop_idx as usize, cat), kind_of(cards[prop_idx as usize]), cards.len()) {
                (true, ..) => "break a full set",
                (_, true, _) => "give up a wild",
                (_, _, 1) => "give up a lone property",
                _ if me.is_complete_set(color, cat) => "give up a spare property",
                _ => "break a growing set",
            }
        }
        DiscardCard { .. } => "discard",
        _ => "pick a card",
    }
}

fn motif(s: &GameState, a: Action, b: Action) -> String {
    let (one, two) = (move_class(s, a), move_class(s, b));
    let bill = |a: Action| match a {
        Action::PayBank { bank_idx } => {
            Some(s.catalog[s.players[s.decision_player()].bank[bank_idx as usize] as usize].bank_value)
        }
        _ => None,
    };
    if let (Some(x), Some(y)) = (bill(a), bill(b)) {
        return if x > y { "pay with a bigger bill" } else { "pay with a smaller bill" }.into();
    }
    if one == two {
        format!("{one}: another choice")
    } else {
        format!("{one} over {two}")
    }
}

/// What everyone at the table can see, plus the hand of the player deciding.
fn position(s: &GameState) -> String {
    let cat = &s.catalog;
    let me = s.decision_player();
    let names = |ids: &[u16]| {
        let names: Vec<String> = ids.iter().map(|&id| json_str(&card_display_name(cat[id as usize].kind))).collect();
        format!("[{}]", names.join(","))
    };
    let seats: Vec<String> = s
        .players
        .iter()
        .map(|ps| {
            let sets: Vec<String> = Color::ALL
                .into_iter()
                .filter(|c| !ps.sets[c.idx()].is_empty())
                .map(|c| {
                    let cards = &ps.sets[c.idx()];
                    format!(
                        "{{\"color\":{},\"need\":{},\"full\":{},\"cards\":{},\"buildings\":{}}}",
                        json_str(c.name()), c.set_size(), ps.is_complete_set(c, cat), names(cards), names(&ps.buildings[c.idx()])
                    )
                })
                .collect();
            format!(
                "{{\"hand_size\":{},\"bank\":{},\"bank_cards\":{},\"full_sets\":{},\"debts\":{},\"sets\":[{}]}}",
                ps.hand.len(), ps.bank_value(cat), names(&ps.bank), ps.complete_sets_count(cat), ps.debt_owed_to.len(), sets.join(",")
            )
        })
        .collect();
    let owed = match s.decision {
        PendingDecision::PayDebt { amount, paid, .. } => amount.saturating_sub(paid),
        _ => 0,
    };
    format!(
        "{{\"decision\":{},\"owed\":{owed},\"turn\":{},\"plays_left\":{},\"draw_pile\":{},\"hand\":{},\"seats\":[{}]}}",
        json_str(describe_decision(s).0), s.turn_number, s.plays_left, s.draw_pile.len(), names(&s.players[me].hand), seats.join(",")
    )
}

pub(super) fn phase(s: &GameState, me: usize) -> &'static str {
    let sets = |p: usize| s.players[p].complete_sets_count(&s.catalog).min(2);
    let rival = (0..s.num_players).filter(|&o| o != me).map(sets).max().unwrap_or(0);
    match (sets(me), rival) {
        (2, 2) => "two sets each",
        (2, _) => "ahead",
        (_, 2) => "behind",
        _ => "open",
    }
}

/// The champion settles what the player still owes this turn, because the planner can pay in parts and hand over the game.
pub(super) fn wins(judge: &ApexBot, champ: &DealFishBot, mut s: GameState, first: Action, me: usize, seed: u64) -> f64 {
    let mut rng = Rng::from_seed(seed);
    let turn = s.turn_number;
    s.step(first);
    for _ in 0..2000 {
        if s.is_terminal() {
            break;
        }
        let legal = s.legal_actions();
        let owing = s.turn_number == turn && s.decision_player() == me && matches!(s.decision, PendingDecision::PayDebt { .. });
        s.step(match owing {
            true if legal.len() > 1 => legal[champ.rate(&s, &legal, &[]).best],
            _ => judge.choose_action(&s, &legal, &mut rng),
        });
    }
    (s.winner == Some(me)) as u8 as f64
}

/// The planner that finishes measured games. A small budget changes both sides alike.
pub(super) fn judge() -> ApexBot {
    ApexBot::new("judge", 0).with_plan_budget(48)
}

/// Positions measured per game, so one long game cannot crowd out the others.
const PER_GAME: usize = 4;

struct Split {
    state: GameState,
    ply: usize,
    champ: Action,
    base: Action,
    odds: f64,
}

/// Plays one game between copies of the champion and measures up to `PER_GAME` of its disagreements, each of another kind.
fn mine_game(champ: &DealFishBot, base: &DealFishBot, net: &SuphxNet, seed: u64, worlds: usize) -> (Vec<Find>, BTreeMap<String, usize>) {
    let mut s = GameState::new(net.ruleset, net.num_players, seed);
    let mut pick = Rng::from_seed(!seed);
    let mut seen: BTreeMap<String, usize> = BTreeMap::new();
    let mut kept: BTreeMap<String, Split> = BTreeMap::new();
    for ply in 0..4000 {
        if s.is_terminal() {
            break;
        }
        let legal = s.legal_actions();
        if legal.len() == 1 {
            s.step(legal[0]);
            continue;
        }
        let rating = champ.rate(&s, &legal, &[]);
        let ours = rating.best;
        let theirs = rating.twin[base.rate(&s, &legal, &[]).best];
        if rating.twin[ours] != theirs {
            let key = motif(&s, legal[ours], legal[theirs]);
            let count = seen.entry(key.clone()).or_default();
            *count += 1;
            if pick.gen_range(*count) == 0 {
                kept.insert(key, Split { state: s.clone(), ply, champ: legal[ours], base: legal[theirs], odds: rating.win_prob });
            }
        }
        s.step(legal[ours]);
    }
    while kept.len() > PER_GAME {
        let drop = kept.keys().nth(pick.gen_range(kept.len())).unwrap().clone();
        kept.remove(&drop);
    }
    let judge = judge();
    let finds = kept
        .into_iter()
        .map(|(motif, split)| {
            let s = &split.state;
            let me = s.decision_player();
            let key = seed ^ (split.ply as u64) << 40;
            let sampled = judge.sample_worlds(s, worlds, key);
            let play = |a: Action| -> Vec<f64> {
                sampled.iter().enumerate().map(|(w, world)| wins(&judge, champ, world.clone(), a, me, key ^ w as u64)).collect()
            };
            let (ours, theirs) = (play(split.champ), play(split.base));
            let (lift, error) = paired(&ours, &theirs);
            let mean = |v: &[f64]| v.iter().sum::<f64>() / v.len() as f64;
            let json = format!(
                "{{\"motif\":{},\"ruleset\":{},\"players\":{},\"seed\":{seed},\"ply\":{},\"seat\":{me},\"phase\":{},\"champion\":{},\"base\":{},\"forecast\":{:.4},\"champion_wins\":{:.4},\"base_wins\":{:.4},\"lift\":{lift:.4},\"ci\":[{:.4},{:.4}],\"worlds\":{worlds},\"position\":{}}}",
                json_str(&motif), json_str(s.ruleset.name()), s.num_players, split.ply, json_str(phase(s, me)),
                json_str(&describe_action(s, split.champ).label), json_str(&describe_action(s, split.base).label),
                split.odds, mean(&ours), mean(&theirs), lift - 1.96 * error, lift + 1.96 * error, position(s)
            );
            Find { motif, json, lift, error }
        })
        .collect();
    (finds, seen)
}

/// Motifs by how many wins per hundred games they are worth, and one JSON line per measured position.
pub(super) fn report(champ: &Contender, base: &Contender, net: &SuphxNet, games: usize, threads: usize, seed: u64, worlds: usize) -> (String, String) {
    let rows = spread(games, threads, |i| mine_game(&champ.bot, &base.bot, net, seed.wrapping_add(i as u64), worlds));
    let mut seen: BTreeMap<String, usize> = BTreeMap::new();
    let mut lifts: BTreeMap<String, Vec<(f64, f64)>> = BTreeMap::new();
    let mut lines = String::new();
    for (finds, counts) in rows {
        counts.into_iter().for_each(|(k, n)| *seen.entry(k).or_default() += n);
        for f in finds {
            lines.push_str(&f.json);
            lines.push('\n');
            lifts.entry(f.motif).or_default().push((f.lift, f.error));
        }
    }
    let mut table: Vec<(String, usize, usize, f64, f64, f64)> = lifts
        .into_iter()
        .map(|(motif, found)| {
            let n = found.len() as f64;
            let mean = found.iter().map(|f| f.0).sum::<f64>() / n;
            // Few positions make their spread unreliable, so the sampling error of each is a floor.
            let spread = found.iter().map(|f| (f.0 - mean).powi(2)).sum::<f64>() / (n * (n - 1.0).max(1.0));
            let floor = found.iter().map(|f| f.1 * f.1).sum::<f64>() / (n * n);
            let count = seen[&motif];
            (motif, count, found.len(), mean, 1.96 * spread.max(floor).sqrt(), count as f64 / games as f64 * mean)
        })
        .collect();
    table.sort_by(|a, b| b.5.total_cmp(&a.5));
    let mut out = format!(
        "{:?} {}p, {games} games from {seed}, {} against {}, {worlds} worlds each\n\n| Motif | Seen per 100 games | Positions | Lift, pp [95% CI] | Wins per 100 games |\n|---|---:|---:|---:|---:|\n",
        net.ruleset, net.num_players, champ.name, base.name
    );
    for (motif, count, n, mean, half, worth) in table {
        writeln!(
            out,
            "| {motif} | {:.1} | {n} | {:+.2} [{:+.2}, {:+.2}] | {:+.2} |",
            100.0 * count as f64 / games as f64, 100.0 * mean, 100.0 * (mean - half), 100.0 * (mean + half), 100.0 * worth
        )
        .unwrap();
    }
    (out, lines)
}
