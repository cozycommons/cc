//! Writes whole games as JSON lines, so a separate program can check every step against the rules.

use crate::apex::ApexBot;
use crate::apex_tune::mix_seed;
use crate::bots::Bot;
use crate::cards::{Color, Ruleset};
use crate::rng::Rng;
use crate::state::GameState;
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

/// Records `games` games. Odd games are uniformly random play, even games use the strong bot.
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
        for _ in 0..1500 {
            let legal = s.legal_actions();
            if s.is_terminal() || legal.is_empty() {
                break;
            }
            let action = if game % 2 == 0 {
                bot.choose_action(&s, &legal, &mut rng)
            } else {
                legal[rng.gen_range(legal.len())]
            };
            let before = state_json(&s);
            let offered: Vec<String> = legal.iter().map(json).collect();
            s.step(action);
            writeln!(
                file,
                "{{\"before\":{before},\"legal\":[{}],\"action\":{},\"after\":{}}}",
                offered.join(","),
                json(&action),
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
    use crate::state::{Action, PendingDecision, PendingEffect};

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
