//! Writes whole games as JSON lines, so a separate program can check every step against the rules.

use crate::apex::ApexBot;
use crate::apex_tune::mix_seed;
use crate::bots::Bot;
use crate::cards::{CardKind, Color, Ruleset};
use crate::rng::Rng;
use crate::state::{Action, GameState};
use std::fmt::Debug;
use std::io::{BufWriter, Write};

/// JSON for a derived `Debug` value. Enum variants become objects with a `type` field.
fn json(value: &impl Debug) -> String {
    let text = format!("{value:?}");
    let mut out = String::new();
    convert(&mut text.as_str(), true, &mut out);
    out
}

fn convert(rest: &mut &str, variant: bool, out: &mut String) {
    *rest = rest.trim_start();
    if let Some(close) = match rest.as_bytes().first() {
        Some(b'[') => Some(']'),
        Some(b'(') => Some(')'),
        _ => None,
    } {
        *rest = &rest[1..];
        out.push('[');
        while !rest.trim_start().starts_with(close) {
            convert(rest, false, out);
            *rest = rest.trim_start();
            if let Some(tail) = rest.strip_prefix(',') {
                *rest = tail;
                if !rest.trim_start().starts_with(close) {
                    out.push(',');
                }
            }
        }
        *rest = &rest.trim_start()[1..];
        out.push(']');
        return;
    }
    let end = rest.find(|c: char| !c.is_alphanumeric() && c != '_').unwrap_or(rest.len());
    let word = &rest[..end];
    *rest = &rest[end..];
    if let Some(inner) = rest.strip_prefix('(').filter(|_| word == "Some") {
        *rest = inner;
        convert(rest, variant, out);
        *rest = &rest.trim_start()[1..];
    } else if let Some(fields) = rest.strip_prefix(" {") {
        *rest = fields;
        out.push_str(&format!("{{\"type\":\"{word}\""));
        loop {
            *rest = rest.trim_start_matches([' ', ',']);
            if let Some(tail) = rest.strip_prefix('}') {
                *rest = tail;
                break;
            }
            let (key, tail) = rest.split_once(": ").expect("a field");
            *rest = tail;
            out.push_str(&format!(",\"{key}\":"));
            convert(rest, key == "effect", out);
        }
        out.push('}');
    } else if word == "None" {
        out.push_str("null");
    } else if matches!(word, "true" | "false") || word.starts_with(|c: char| c.is_ascii_digit()) {
        out.push_str(word);
    } else if variant {
        out.push_str(&format!("{{\"type\":\"{word}\"}}"));
    } else {
        out.push_str(&format!("\"{word}\""));
    }
}

/// Lays most of the deck out at random, in positions the rules allow.
fn crowd_table(s: &mut GameState, rng: &mut Rng) {
    let catalog = s.catalog.clone();
    let mut cards = std::mem::take(&mut s.draw_pile);
    let keep = cards.len() / 4;
    let is_building = |id: &u16| matches!(catalog[*id as usize].kind, CardKind::House | CardKind::Hotel | CardKind::Shack);
    let laid = cards.split_off(keep);
    let (buildings, others): (Vec<u16>, Vec<u16>) = laid.into_iter().partition(is_building);
    s.draw_pile = cards;
    for id in others.into_iter().chain(buildings) {
        let p = rng.gen_range(s.num_players);
        let kind = catalog[id as usize].kind;
        let ps = &mut s.players[p];
        let colors: Vec<Color> = Color::ALL
            .into_iter()
            .filter(|&c| match kind {
                CardKind::Property(_) | CardKind::DualWild(_, _) | CardKind::RainbowWild => kind.can_sit_on_color(c),
                CardKind::House | CardKind::Hotel => {
                    let houses = ps.count_buildings(c, CardKind::House, &catalog);
                    c.allows_classic_buildings()
                        && ps.has_room_for(c, kind, &catalog)
                        && (kind == CardKind::House || ps.count_buildings(c, kind, &catalog) < houses)
                }
                CardKind::Shack => ps.has_room_for(c, kind, &catalog),
                _ => false,
            })
            .collect();
        if is_building(&id) && !colors.is_empty() {
            ps.buildings[colors[rng.gen_range(colors.len())].idx()].push(id);
        } else if !colors.is_empty() {
            let color = colors[rng.gen_range(colors.len())];
            ps.sets[color.idx()].push(id);
            if ps.complete_sets_count(&catalog) > 2 {
                ps.sets[color.idx()].pop();
                s.discard_pile.push(id);
            }
        } else if rng.gen_range(3) == 0 {
            ps.hand.push(id);
        } else {
            ps.bank.push(id);
        }
    }
    if s.ruleset == Ruleset::NoMercy {
        for p in 0..s.num_players {
            for _ in 0..rng.gen_range(4) {
                let creditor = (p + 1 + rng.gen_range(s.num_players - 1)) % s.num_players;
                s.players[p].debt_owed_to.push(creditor as u8);
                s.players[p].debt_chips_available -= 1;
            }
        }
        s.debts_due = s.players[s.active_player].debt_owed_to.len() as u8;
    }
}

fn build_first(legal: &[Action], rng: &mut Rng) -> Action {
    let rank = |a: &Action| match a {
        Action::PlayHotel { .. } | Action::PlayHouse { .. } | Action::PlayShack { .. } => 0,
        Action::PlayProperty { .. } | Action::PlayPassGo { .. } => 1,
        Action::EndTurn | Action::FlipWild { .. } | Action::BankCard { .. } => 3,
        _ => 2,
    };
    let first = legal.iter().map(rank).min().unwrap_or(0);
    let pool: Vec<Action> = legal.iter().copied().filter(|a| rank(a) == first).collect();
    let from = if rng.gen_range(5) == 0 { legal } else { &pool[..] };
    from[rng.gen_range(from.len())]
}

/// `double_count` means Double The Rent cards, which a printed Double Rent card does not use.
fn without_builtin_double(s: &GameState, action: Action) -> Action {
    match action {
        Action::PlayRent { hand_idx, color, target, .. }
            if matches!(
                s.catalog[s.players[s.active_player].hand.get(hand_idx as usize).map_or(0, |&id| id) as usize].kind,
                CardKind::DualDoubleRent(_, _) | CardKind::WildDoubleRent
            ) || s.ruleset == Ruleset::NoMercy =>
        {
            Action::PlayRent { hand_idx, color, target, double_count: 0 }
        }
        other => other,
    }
}

fn state_json(s: &GameState) -> String {
    let players: Vec<String> = s
        .players
        .iter()
        .map(|ps| {
            let zones = |lists: &dyn Fn(usize) -> Vec<u16>| {
                Color::ALL
                    .iter()
                    .map(|c| format!("\"{c:?}\":{:?}", lists(c.idx())))
                    .collect::<Vec<_>>()
                    .join(",")
            };
            format!(
                "{{\"hand\":{:?},\"bank\":{:?},\"sets\":{{{}}},\"buildings\":{{{}}},\"chips\":{},\"owes\":{}}}",
                ps.hand,
                ps.bank,
                zones(&|c| ps.sets[c].iter().copied().collect()),
                zones(&|c| ps.buildings[c].iter().copied().collect()),
                ps.debt_chips_available,
                json(&ps.debt_owed_to),
            )
        })
        .collect();
    let continuations: Vec<String> = s.continuations.iter().map(json).collect();
    format!(
        "{{\"players\":[{}],\"draw\":{:?},\"discard\":{:?},\"active\":{},\"plays_left\":{},\"flips_left\":{},\"winner\":{},\"draw_game\":{},\"decision\":{},\"continuations\":[{}]}}",
        players.join(","),
        s.draw_pile,
        s.discard_pile,
        s.active_player,
        s.plays_left,
        s.flips_left,
        json(&s.winner),
        s.is_draw,
        json(&s.decision),
        continuations.join(","),
    )
}

/// Records `games` games. Games take turns between the strong bot, random play,
/// building-first random play, and random play from a crowded table, so rare cases come up too.
pub fn run_cli(args: &[String]) -> Result<(), String> {
    let usage = "trace <classic|no_mercy> <2..5> <games> <seed> <out.jsonl>";
    let [ruleset, players, games, seed, out] = args else {
        return Err(usage.into());
    };
    let ruleset = Ruleset::from_str(ruleset).ok_or(usage)?;
    let number = |text: &String| text.parse::<u64>().map_err(|_| usage.to_string());
    let (players, games, seed) = (number(players)? as usize, number(games)?, number(seed)?);
    if !(2..=5).contains(&players) {
        return Err(usage.into());
    }
    let fail = |e: std::io::Error| format!("{out}: {e}");
    let mut file = BufWriter::new(std::fs::File::create(out).map_err(fail)?);
    let bot = ApexBot::new("apex", 0).with_plan_budget(40);
    for game in 0..games {
        let mut s = GameState::new(ruleset, players, mix_seed(seed, 1, game));
        let mut rng = Rng::from_seed(mix_seed(seed, 2, game));
        let catalog: Vec<String> = s
            .catalog
            .iter()
            .map(|d| format!("{{\"id\":{},\"kind\":\"{:?}\",\"value\":{}}}", d.id, d.kind, d.bank_value))
            .collect();
        writeln!(
            file,
            "{{\"ruleset\":\"{}\",\"players\":{players},\"catalog\":[{}]}}",
            ruleset.name(),
            catalog.join(",")
        )
        .map_err(fail)?;
        if game % 4 == 3 {
            crowd_table(&mut s, &mut rng);
        }
        for _ in 0..1500 {
            let legal = s.legal_actions();
            if s.is_terminal() || legal.is_empty() {
                break;
            }
            let action = match game % 4 {
                0 => bot.choose_action(&s, &legal, &mut rng),
                1 => legal[rng.gen_range(legal.len())],
                _ => build_first(&legal, &mut rng),
            };
            let before = state_json(&s);
            let plain = |a: &Action| json(&without_builtin_double(&s, *a));
            let offered: Vec<String> = legal.iter().map(plain).collect();
            let played = plain(&action);
            s.step(action);
            writeln!(
                file,
                "{{\"before\":{before},\"legal\":[{}],\"action\":{},\"after\":{}}}",
                offered.join(","),
                played,
                state_json(&s)
            )
            .map_err(fail)?;
        }
    }
    file.flush().map_err(fail)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{PendingDecision, PendingEffect};

    #[test]
    fn debug_values_become_json() {
        assert_eq!(json(&Action::EndTurn), r#"{"type":"EndTurn"}"#);
        let rent = Action::PlayRent { hand_idx: 2, color: Color::Red, target: Some(1), double_count: 0 };
        assert_eq!(
            json(&rent),
            r#"{"type":"PlayRent","hand_idx":2,"color":"Red","target":1,"double_count":0}"#
        );
        let ask = PendingDecision::RespondJsn {
            attacker: 0,
            defender: 1,
            whose_turn: 1,
            jsn_count: 0,
            passed: 0,
            effect: PendingEffect::Heist,
        };
        assert!(json(&ask).ends_with(r#""effect":{"type":"Heist"}}"#));
        let tax = PendingDecision::AssignRepossessionCard {
            victim: 0,
            card_id: 3,
            from_color: Color::Red,
            remaining: vec![(Color::Red, 4), (Color::Brown, 5)],
            shacks: Vec::new(),
        };
        assert!(json(&tax).contains(r#""remaining":[["Red",4],["Brown",5]],"shacks":[]"#));
        assert_eq!(json(&None::<usize>), "null");
    }
}
